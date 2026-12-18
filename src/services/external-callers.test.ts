import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../db/init'
import { runCommand } from '../mcp/run-command'
import { cleanupTempDirs, makeTempRepo } from '../test-helpers'
import { FindingsStore } from './findings'
import { Indexer } from './indexer'
import { ReachabilityAnalyzer } from './reachability'

afterEach(cleanupTempDirs)

test('configured external callers become related nodes and seed module reachability', async () => {
  const workspace = realpathSync(makeTempRepo('external-callers'))
  const repoRoot = join(workspace, 'library')
  const configRoot = join(workspace, 'config files')
  const dbPath = join(repoRoot, '.code-spider', 'index.db')
  mkdirSync(join(repoRoot, 'src'), { recursive: true })
  mkdirSync(configRoot)

  const shellPath = join(repoRoot, 'src', 'shared script.sh')
  writeFileSync(shellPath, 'echo shared\n')
  writeFileSync(join(repoRoot, 'src', 'mod.ts'), "import './dependency'\n")
  writeFileSync(join(repoRoot, 'src', 'dependency.ts'), 'export const value = 1\n')
  writeFileSync(join(repoRoot, 'src', 'unused.ts'), 'export const unused = true\n')
  const shellCaller = join(configRoot, '.zshrc')
  const moduleCaller = join(configRoot, 'entry.ts')
  writeFileSync(shellCaller, `source "${shellPath}"\n. '../library/src/shared script.sh'\n`)
  writeFileSync(moduleCaller, "import('../library/src/mod')\nimport '../library/src/mod'\n")
  writeFileSync(join(configRoot, 'ignored.ts'), "import '../library/src/unused'\n")

  const indexer = new Indexer()
  const baseline = await indexer.run({ repoRoot, dbPath })
  expect(baseline.externalCallerEdgesAdded).toBe(0)
  writeFileSync(join(repoRoot, '.code-spider', 'config.yaml'), [
    'intelligence:',
    '  external-entrypoints:',
    '    - "../config files/.zshrc"',
    `    - "${configRoot}/entry.*"`,
    `    - "${moduleCaller}"`,
    '    - "src/*.ts"',
  ].join('\n'))

  const indexed = await indexer.run({ repoRoot, dbPath })
  expect(indexed.fileCount).toBe(baseline.fileCount)
  expect(indexed.externalCallerEdgesAdded).toBe(2)

  const related = async (ref: string) => JSON.parse(await runCommand({
    command: 'related', args: [ref], flags: { kind: 'external' }, repoRoot, dbPath,
  }))
  expect(await related('unit:src/shared script.sh')).toMatchObject([{ path: shellCaller, signals: ['external'] }])
  expect(await related('unit:src/mod.ts')).toMatchObject([{ path: moduleCaller, signals: ['external'] }])
  expect(await related(`external:${moduleCaller}`)).toMatchObject([{ key: 'unit:src/mod.ts', score: 1 }])
  const defaultRelated = JSON.parse(await runCommand({
    command: 'related', args: ['unit:src/mod.ts'], repoRoot, dbPath,
  }))
  expect(defaultRelated).toContainEqual(expect.objectContaining({ path: moduleCaller, signals: ['external'] }))

  const db = openDb(dbPath)
  try {
    expect(new ReachabilityAnalyzer().analyze(db, indexed.runId)).toEqual({ roots: 1, findings: 1 })
    expect(new FindingsStore(db, indexed.runId).list().map(finding => finding.nodeKey)).toEqual(['unit:src/unused.ts'])
  } finally {
    db.close()
  }
})
