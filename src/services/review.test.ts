import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { runCommand } from '../mcp/run-command'
import { cleanupTempDirs, makeTempRepo } from '../test-helpers'
import { Indexer } from './indexer'

afterEach(cleanupTempDirs)

test('review compares findings only for fully scanned, matching snapshots', async () => {
  const repoRoot = makeTempRepo('review-findings')
  const dbPath = join(repoRoot, '.code-spider', 'index.db')
  const git = (...args: string[]) => execFileSync('git', ['-C', repoRoot, ...args], { stdio: 'ignore' })
  const script = (name: string) => writeFileSync(join(repoRoot, name), `console.log(${JSON.stringify(name)})\n`.repeat(101))
  git('init')
  script('existing.ts')
  script('resolved.ts')
  git('add', '.')
  git('-c', 'user.name=Code Spider Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-m', 'Base')
  const baseRoot = join(makeTempRepo('review-base-worktree'), 'base')
  git('worktree', 'add', '--detach', baseRoot, 'HEAD')
  const indexer = new Indexer()
  const scan = (flags = {}) => runCommand({ command: 'intelligence', args: ['scan'], flags, repoRoot, dbPath })
  const review = async () => JSON.parse(await runCommand({ command: 'review', repoRoot, dbPath }))
  const base = await indexer.run({ repoRoot: baseRoot, dbPath })
  await runCommand({ command: 'intelligence', args: ['scan'], repoRoot: baseRoot, dbPath })

  unlinkSync(join(repoRoot, 'resolved.ts'))
  script('new file.ts')
  expect((await review()).findings).toMatchObject({ status: 'unknown', reason: 'worktree-not-scanned' })
  const current = await indexer.run({ repoRoot, dbPath })
  await scan()
  const report = await review()
  expect(report.files.map((file: { path: string; status: string }) => [file.path, file.status])).toEqual([
    ['new file.ts', '?'], ['resolved.ts', 'D'],
  ])
  expect(report.findings).toMatchObject({ status: 'compared', baseRun: { id: base.runId }, currentRun: { id: current.runId } })
  for (const [group, path] of [
    ['introduced', 'new file.ts'], ['existing', 'existing.ts'], ['resolved', 'resolved.ts'],
  ] as const) {
    expect(report.findings[group].filter((finding: { category: string }) => finding.category === 'quality'))
      .toEqual([expect.objectContaining({ locations: [{ path }] })])
  }
  const markdown = await runCommand({
    command: 'review', repoRoot, dbPath, json: false, flags: { format: 'md' },
  })
  expect(markdown).toContain('## New findings')
  expect(markdown).toContain('new file.ts')
  expect(markdown).not.toContain('existing.ts')
  expect(markdown).toContain('semantic analysis unavailable')

  await scan({ category: 'quality' })
  expect((await review()).findings).toMatchObject({ status: 'unknown', reason: 'worktree-not-scanned' })
  expect(await runCommand({ command: 'review', repoRoot, dbPath, json: false, flags: { format: 'md' } }))
    .toContain('Comparison unavailable. The worktree has no matching full intelligence scan.')
  writeFileSync(join(repoRoot, 'new file.ts'), 'console.log(2)\n'.repeat(101))
  expect((await review()).worktree.indexRun).toBeNull()
})
