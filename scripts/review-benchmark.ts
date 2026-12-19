import { dirname, resolve } from 'node:path'
import type { BehavioralReview } from '../src/services/review-behavior'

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
    elapsedMs?: number
    indexMs?: number
    base?: { indexRun: unknown }
    worktree?: { indexRun: unknown }
    callers?: unknown[]
    tests?: unknown[]
    behavior: BehavioralReview
  }
  const { status, model, note, findings, metrics } = input.behavior
  if (!model || !['completed', 'unavailable'].includes(status)) throw new Error(`${name}: expected a model review report`)
  const run = {
    name, model, elapsedMs: input.elapsedMs, indexMs: input.indexMs, metrics,
    ...(input.base && input.worktree ? {
      matchingIndexes: Boolean(input.base.indexRun && input.worktree.indexRun),
      callerContext: Math.min(input.callers?.length ?? 0, 20),
      testContext: Math.min(input.tests?.length ?? 0, 20),
    } : {}),
  }
  const expectedSet = new Set(expected)
  if (expectedSet.size !== expected.length) throw new Error(`${name}: duplicate expected IDs`)
  if (status === 'unavailable') {
    if (verdicts.length > 0 || findings.length > 0) throw new Error(`${name}: unavailable reports cannot have verdicts or findings`)
    return { ...run, status, note, unscored: expected.length, caught: 0, missed: [], noise: 0, duplicates: 0 }
  }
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
  return { ...run, status, unscored: 0, caught: caught.size, missed: expected.filter(id => !caught.has(id)), noise, duplicates }
}))

const models = new Set(results.map(item => item.model))
if (models.size !== 1) throw new Error('Score one model per manifest')
const caught = results.reduce((sum, item) => sum + item.caught, 0)
const missed = results.reduce((sum, item) => sum + item.missed.length, 0)
const noise = results.reduce((sum, item) => sum + item.noise, 0)
const duplicates = results.reduce((sum, item) => sum + item.duplicates, 0)
const unscored = results.reduce((sum, item) => sum + item.unscored, 0)
const unavailable = results.filter(item => item.status === 'unavailable').length
console.log(JSON.stringify({
  model: results[0]!.model,
  completed: results.length - unavailable, unavailable, caught, missed, unscored, noise, duplicates,
  precision: caught + noise + duplicates === 0 ? null : caught / (caught + noise + duplicates),
  recall: caught + missed === 0 ? null : caught / (caught + missed),
  endToEndRecall: caught + missed + unscored === 0 ? null : caught / (caught + missed + unscored),
  cases: results,
}, null, 2))
