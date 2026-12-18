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

test('an indexed forbidden import supplies the exact added line to an inline report', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { runCommand } = await import('../mcp/run-command')
  const { Indexer } = await import('./indexer')
  const { cleanupTempDirs, makeTempRepo } = await import('../test-helpers')
  const repoRoot = makeTempRepo('inline-architecture')
  const threadPath = join(makeTempRepo('inline-output'), 'threads.json')
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repoRoot, ...args], { stdio: 'ignore' })
    git('init')
    mkdirSync(join(repoRoot, '.code-spider'))
    writeFileSync(join(repoRoot, '.code-spider', 'config.yaml'),
      'intelligence:\n  architecture:\n    rules:\n      - { kind: forbid-import, from: main.ts, to: internal.ts }\n')
    writeFileSync(join(repoRoot, 'main.ts'), 'console.log(1)\n')
    writeFileSync(join(repoRoot, 'internal.ts'), 'export const value = 1\n')
    git('add', '.')
    git('-c', 'user.name=Code Spider Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-m', 'Base')
    const dbPath = join(repoRoot, '.code-spider', 'index.db')
    const scan = async () => {
      await new Indexer().run({ repoRoot, dbPath })
      await runCommand({ command: 'intelligence', args: ['scan'], repoRoot, dbPath })
    }
    await scan()
    writeFileSync(join(repoRoot, 'main.ts'), "console.log(1)\n// import './internal'\nimport './internal'\n")
    await scan()
    await runCommand({ command: 'review', flags: { 'thread-data': threadPath }, repoRoot, dbPath })
    const result = JSON.parse(readFileSync(threadPath, 'utf8'))
    expect(result.comparable).toBe(true)
    expect(result.candidates).toEqual([expect.objectContaining({ path: 'main.ts', line: 3 })])
  } finally {
    cleanupTempDirs()
  }
})
