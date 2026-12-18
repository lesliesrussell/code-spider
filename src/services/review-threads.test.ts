import { expect, test } from 'bun:test'
import type { Finding } from './findings'
import { buildThreadReport } from './review-threads'

test('only new high-confidence findings on changed lines become inline candidates', () => {
  const finding = (fingerprint: string, line: number, confidence: Finding['confidence'] = 'high'): Finding => ({
    id: fingerprint, fingerprint, ruleId: 'layering-violation', category: 'architecture', severity: 'warning',
    confidence, title: 'Layer violation', summary: 'Import crosses a boundary', locations: [{ path: 'src/main.ts', line }],
  })
  const snapshot = { base: { commit: 'abc' }, worktree: { head: 'def' } }
  const files = [{ path: 'src/main.ts', changedLines: [[4, 2], [9, 0]] as Array<[number, number]> }]
  const run = { id: 1, commit: 'abc', semantic: 1 }
  const report = buildThreadReport({
    ...snapshot, files, findings: {
      status: 'compared', baseRun: run, currentRun: { ...run, id: 2 },
      introduced: [finding('eligible', 5), finding('context', 6), finding('deletion', 9), finding('weak', 4, 'low')],
      existing: [finding('existing', 4)], resolved: [finding('old', 4)],
    },
  })
  expect(report).toMatchObject({
    comparable: true,
    candidates: [{ fingerprint: 'eligible', path: 'src/main.ts', line: 5 }],
    present: ['eligible', 'context', 'deletion', 'weak', 'existing'],
  })
  expect(buildThreadReport({
    ...snapshot, files, findings: {
      status: 'unknown', reason: 'base-not-scanned', baseRun: null, currentRun: run, currentFindings: [],
    },
  })).toEqual({ base: 'abc', head: 'def', comparable: false })
})
