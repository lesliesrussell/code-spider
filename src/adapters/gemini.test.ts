import { expect, spyOn, test } from 'bun:test'
import { requestGeminiReview } from './gemini'

test('sends the key in a header and extracts only structured answer parts', async () => {
  const previousApiKey = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'test-key'
  const request = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    candidates: [{ finishReason: 'STOP', content: { parts: [
      { text: 'thought text', thought: true },
      { text: '{"findings":[],"criteria":[]}' },
    ] } }],
  })))
  try {
    expect(await requestGeminiReview('gemini-3.8-flash', 'Review this change.', 'Patch')).toEqual({ findings: [], criteria: [] })
    const [url, options] = request.mock.calls[0]!
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent')
    expect(new Headers(options?.headers).get('x-goog-api-key')).toBe('test-key')
    expect(options?.redirect).toBe('error')
    expect(options?.body).not.toContain('test-key')
  } finally {
    request.mockRestore()
    if (previousApiKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = previousApiKey
  }
})
