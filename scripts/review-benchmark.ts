import { dirname, resolve } from 'node:path'

type Finding = { title: string; evidence: { path: string; line: number } }
type Case = {
  name: string
  report: string
  expected: string[]
  verdicts: ({ finding: number; matches: string } | { finding: number; noise: true })[]
}

const [manifest, ...extra] = process.argv.slice(2)
if (!manifest || extra.length) {
  console.error('Usage: bun scripts/review-benchmark.ts <manifest.json>')
  process.exit(1)
}

const cases = await Bun.file(manifest).json() as Case[]
if (!Array.isArray(cases) || cases.length === 0) throw new Error('The manifest must contain at least one labeled case')
const results = await Promise.all(cases.map(async ({ name, report, expected, verdicts }) => {
  const input = await Bun.file(resolve(dirname(manifest), report)).json() as {
    behavior: { status: string; model?: string; findings: Finding[] }
  }
  const { status, model, findings } = input.behavior
  if (status !== 'completed') throw new Error(`${name}: behavioral review status is ${status}`)
  const expectedSet = new Set(expected)
  if (expectedSet.size !== expected.length) throw new Error(`${name}: duplicate expected IDs`)
  const labeled = new Set<number>()
  const caught = new Set<string>()
  let noise = 0
  let duplicates = 0
  for (const verdict of verdicts) {
    if (!Number.isInteger(verdict.finding) || !findings[verdict.finding] || labeled.has(verdict.finding)) {
      throw new Error(`${name}: invalid or repeated finding index ${verdict.finding}`)
    }
    labeled.add(verdict.finding)
    if ('matches' in verdict && expectedSet.has(verdict.matches)) {
      if (caught.has(verdict.matches)) duplicates++
      caught.add(verdict.matches)
    } else if ('noise' in verdict && verdict.noise === true) {
      noise++
    } else {
      throw new Error(`${name}: a verdict must match a known expected ID or mark a finding as noise`)
    }
  }
  if (labeled.size !== findings.length) throw new Error(`${name}: label every reported finding before scoring`)
  return { name, model, caught: caught.size, missed: expected.filter(id => !caught.has(id)), noise, duplicates }
}))

const caught = results.reduce((sum, item) => sum + item.caught, 0)
const missed = results.reduce((sum, item) => sum + item.missed.length, 0)
const noise = results.reduce((sum, item) => sum + item.noise, 0)
const duplicates = results.reduce((sum, item) => sum + item.duplicates, 0)
console.log(JSON.stringify({
  caught, missed, noise, duplicates,
  precision: caught + noise + duplicates === 0 ? null : caught / (caught + noise + duplicates),
  recall: caught + missed === 0 ? null : caught / (caught + missed),
  cases: results,
}, null, 2))
