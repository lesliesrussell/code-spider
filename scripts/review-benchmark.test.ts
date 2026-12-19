import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { cleanupTempDirs, makeTempRepo } from '../src/test-helpers'

afterEach(cleanupTempDirs)

test('benchmark separates unavailable cases from misses and counts noise on controls', async () => {
  const root = makeTempRepo('review-benchmark')
  const finding = { title: 'Finding', evidence: { path: 'file.ts', line: 2 } }
  const report = (status: string, findings: typeof finding[]) =>
    JSON.stringify({ behavior: { status, findings, model: 'test-model', metrics: { requestMs: 100 } }, elapsedMs: 120 })
  await Bun.write(join(root, 'change.json'), report('completed', [finding]))
  await Bun.write(join(root, 'control.json'), report('completed', [finding]))
  await Bun.write(join(root, 'timeout.json'), report('unavailable', []))
  const manifest = join(root, 'manifest.json')
  await Bun.write(manifest, JSON.stringify([
    { name: 'change', report: 'change.json', expected: ['bug', 'miss'], verdicts: [{ finding: 0, matches: 'bug' }] },
    { name: 'control', report: 'control.json', expected: [], verdicts: [{ finding: 0, noise: true }] },
    { name: 'timeout', report: 'timeout.json', expected: ['unknown'], verdicts: [] },
  ]))
  const scored = Bun.spawnSync([process.execPath, join(import.meta.dir, 'review-benchmark.ts'), manifest])
  expect(scored.exitCode).toBe(0)
  expect(JSON.parse(scored.stdout.toString())).toMatchObject({
    completed: 2, unavailable: 1, caught: 1, missed: 1, unscored: 1, noise: 1,
    precision: 0.5, recall: 0.5, endToEndRecall: 1 / 3,
    cases: [
      expect.objectContaining({ name: 'change', metrics: { requestMs: 100 } }),
      expect.objectContaining({ name: 'control' }),
      expect.objectContaining({ name: 'timeout', metrics: { requestMs: 100 } }),
    ],
  })
})
