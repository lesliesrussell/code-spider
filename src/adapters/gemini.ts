import { readFileSync } from 'node:fs'
import { reviewFormat } from './review-format'

export async function requestGeminiReview(model: string, system: string, input: string): Promise<unknown> {
  if (!/^gemini-[a-z0-9.-]+$/.test(model)) throw new Error('Expected a Gemini model ID after gemini/')
  const keyFile = process.env.GEMINI_API_KEY_FILE
  let key = process.env.GEMINI_API_KEY?.trim()
  if (!key && keyFile) {
    try {
      key = readFileSync(keyFile, 'utf8').trim()
    } catch {
      throw new Error('Could not read GEMINI_API_KEY_FILE')
    }
  }
  if (!key || /\s/.test(key)) throw new Error('Set GEMINI_API_KEY or point GEMINI_API_KEY_FILE to a file containing the key')

  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: `${system}\nReturn JSON matching this schema: ${JSON.stringify(reviewFormat)}` }] },
      contents: [{ role: 'user', parts: [{ text: input }] }],
      generationConfig: {
        maxOutputTokens: 4096,
        thinkingConfig: { thinkingLevel: 'LOW' },
        responseMimeType: 'application/json',
        responseJsonSchema: reviewFormat,
      },
    }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!response.ok) throw new Error(`Gemini returned HTTP ${response.status}`)
  const payload = await response.json() as {
    candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
  }
  const candidate = payload.candidates?.[0]
  if (candidate?.finishReason && candidate.finishReason !== 'STOP') {
    throw new Error('Gemini did not finish the structured review')
  }
  const content = candidate?.content?.parts?.filter(part => !part.thought).map(part => part.text ?? '').join('')
  if (!content) throw new Error('Gemini returned no review content')
  return JSON.parse(content)
}
