// code-spider-0pi
import { afterEach, describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Indexer } from './indexer'
import { SemanticEnricher } from './semantic-enricher'
import { AnalyzerRunner } from './analyzer-runner'
import { openDb } from '../db/init'
import { runCommand } from '../mcp/run-command'
import { SemanticQueryService } from './semantic-query'
import type { AnalyzerRegistryDocument } from '../analyzer-registry'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function copyFixture(name: string): string {
  const target = mkdtempSync(join(tmpdir(), `symbol-edges-${name}-`))
  tempDirs.push(target)
  const source = resolve('test', 'fixtures', name)
  for (const entry of readdirSync(source)) {
    cpSync(join(source, entry), join(target, entry), { recursive: true })
  }
  return target
}

// Fake LSP: service.ts declares ExampleService (symbol range starting 0:0);
// consumer.ts declares consumeExample (lines 0-3) and references
// ExampleService at 0:9. references for ExampleService also include its own
// declaration — the analyzer must not emit a self-edge for it.
function writeFakeServer(): string {
  const dir = mkdtempSync(join(tmpdir(), 'symbol-edges-lsp-'))
  tempDirs.push(dir)
  const serverPath = join(dir, 'server.js')
  writeFileSync(serverPath, `
let buf = ''
function send(msg) {
  const body = JSON.stringify(msg)
  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body)
}
process.stdin.on('data', chunk => {
  buf += chunk.toString()
  while (true) {
    const headerEnd = buf.indexOf('\\r\\n\\r\\n')
    if (headerEnd === -1) break
    const lenMatch = /Content-Length:\\s*(\\d+)/i.exec(buf.slice(0, headerEnd))
    if (!lenMatch) { buf = buf.slice(headerEnd + 4); continue }
    const len = Number(lenMatch[1])
    if (buf.length < headerEnd + 4 + len) break
    const body = buf.slice(headerEnd + 4, headerEnd + 4 + len)
    buf = buf.slice(headerEnd + 4 + len)
    let msg
    try { msg = JSON.parse(body) } catch { continue }

    if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }); continue }
    if (msg.method === 'initialized') continue
    if (msg.method === 'textDocument/documentSymbol') {
      const uri = msg.params?.textDocument?.uri ?? ''
      let result = []
      if (uri.endsWith('/src/service.ts')) {
        result = [{ name: 'ExampleService', kind: 5, location: { uri, range: { start: { line: 0, character: 0 }, end: { line: 4, character: 1 } } } }]
      } else if (uri.endsWith('/src/consumer.ts')) {
        result = [{ name: 'consumeExample', kind: 12, location: { uri, range: { start: { line: 0, character: 0 }, end: { line: 3, character: 1 } } } }]
      }
      send({ jsonrpc: '2.0', id: msg.id, result })
      continue
    }
    if (msg.method === 'textDocument/references') {
      const uri = msg.params?.textDocument?.uri ?? ''
      const pos = msg.params?.position ?? {}
      let result = []
      // The TS plugin synthesizes a selectionRange at the symbol name, so
      // the edge pass queries at the name position (0:13), not range start.
      if (uri.endsWith('/src/service.ts') && pos.line === 0 && pos.character === 13) {
        const base = uri.replace(/\\/src\\/service\\.ts$/, '') + '/src'
        result = [
          { uri: base + '/service.ts', range: { start: { line: 0, character: 13 }, end: { line: 0, character: 27 } } },
          { uri: base + '/consumer.ts', range: { start: { line: 0, character: 9 }, end: { line: 0, character: 23 } } },
          { uri: base + '/consumer.ts', range: { start: { line: 1, character: 12 }, end: { line: 1, character: 26 } } },
        ]
      }
      send({ jsonrpc: '2.0', id: msg.id, result })
      continue
    }
    if (msg.method === 'shutdown') { send({ jsonrpc: '2.0', id: msg.id, result: null }); continue }
    if (msg.method === 'exit') process.exit(0)
  }
})
`)
  return serverPath
}

function makeRegistry(serverPath: string): AnalyzerRegistryDocument {
  return {
    version: 1,
    capabilities: ['symbols', 'defs', 'refs', 'diagnostics'],
    languages: [
      {
        id: 'typescript',
        display_name: 'TypeScript',
        aliases: ['ts'],
        detect: { extensions: ['.ts'], manifests: ['package.json', 'tsconfig.json'] },
        analyzers: [
          {
            id: 'fixture-lsp',
            kind: 'lsp',
            tool: 'node',
            command: [process.execPath, serverPath],
            capabilities: ['symbols', 'refs'],
            priority: 100,
          },
        ],
      },
    ],
  }
}

describe('symbol edge population', () => {
  test('review finds an unchanged caller and related test after an export rename', async () => {
    const repoRoot = copyFixture('typescript-cross-file')
    const dbPath = join(repoRoot, '.code-spider', 'index.db')
    const git = (...args: string[]) => execFileSync('git', ['-C', repoRoot, ...args], { stdio: 'ignore' })
    git('init')
    git('add', '.')
    git('-c', 'user.name=Code Spider Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-m', 'Base')

    const { runId } = await new Indexer().run({ repoRoot, dbPath })
    await new SemanticEnricher(
      new AnalyzerRunner({ registry: makeRegistry(writeFakeServer()), commandExists: () => true })
    ).run({ repoRoot, dbPath, runId, jobs: 4 })

    const path = join(repoRoot, 'src/service.ts')
    writeFileSync(path, readFileSync(path, 'utf8').replace('ExampleService', 'ReplacementService'))
    const review = JSON.parse(await runCommand({ command: 'review', flags: { base: 'HEAD' }, repoRoot, dbPath }))

    expect(review.base.indexRun.id).toBe(runId)
    expect(review.worktree.indexRun).toBeNull()
    expect(review.files).toEqual([expect.objectContaining({
      path: 'src/service.ts', exports: { removed: ['ExampleService'], added: ['ReplacementService'] },
    })])
    expect(review.callers).toContainEqual(expect.objectContaining({
      path: 'src/consumer.ts', line: 1, column: 10, symbol: 'ExampleService', precision: 'reference',
    }))
    expect(review.tests).toContainEqual(expect.objectContaining({ path: 'src/consumer.test.ts', subject: 'src/consumer.ts' }))
    expect(review.findings).toMatchObject({ status: 'unknown', reason: 'base-not-scanned' })
    const markdown = await runCommand({
      command: 'review', flags: { base: 'HEAD', format: 'md' }, repoRoot, dbPath, json: false,
    })
    expect(markdown).toContain('src/consumer.ts:1:10 → ExampleService')
    expect(markdown).toContain('src/consumer.test.ts covers src/consumer.ts')
    const linked = await runCommand({
      command: 'review', flags: { format: 'md', 'source-url': 'https://github.com/example/repo/blob/snapshot' },
      repoRoot, dbPath, json: false,
    })
    expect(linked).toContain('[src/consumer.ts:1:10](<https://github.com/example/repo/blob/snapshot/src/consumer.ts#L1>)')
    const tested = JSON.parse(await runCommand({ command: 'review', flags: { 'run-tests': true }, repoRoot, dbPath }))
    expect(tested.testResults).toContainEqual(expect.objectContaining({
      paths: ['src/consumer.test.ts'], status: 'skipped',
    }))
  })

  test('--semantic enrichment writes references edges between symbols', async () => {
    const repoRoot = copyFixture('typescript-cross-file')
    const dbPath = join(repoRoot, '.code-spider', 'index.db')
    const indexResult = await new Indexer().run({ repoRoot, dbPath })

    const enrich = await new SemanticEnricher(
      new AnalyzerRunner({ registry: makeRegistry(writeFakeServer()), commandExists: () => true })
    ).run({ repoRoot, runId: indexResult.runId, dbPath })
    expect(enrich.symbolsAdded).toBeGreaterThan(0)
    expect(enrich.symbolEdgesAdded).toBe(1)

    const db = openDb(dbPath)
    const edges = db
      .query(
        `SELECT sf.symbol_key AS fromKey, st.symbol_key AS toKey, se.kind
         FROM symbol_edges se
         JOIN symbols sf ON se.from_symbol_id = sf.id
         JOIN symbols st ON se.to_symbol_id = st.id
         WHERE se.run_id = ?`
      )
      .all(indexResult.runId) as Array<{ fromKey: string; toKey: string; kind: string }>
    const query = new SemanticQueryService(db, indexResult.runId)
    const [definition] = query.findReferenceSeedDefinitions('ExampleService')
    expect(query.getReferenceCoverage(definition!.symbolId)).toEqual({ status: 'completed', externalRefs: 2 })

    expect(edges).toEqual([
      { fromKey: 'src/consumer.ts:consumeExample', toKey: 'src/service.ts:ExampleService', kind: 'references' },
    ])

    for (const [source, target] of [
      ['unit:src/service.ts', 'unit:src/consumer.ts'],
      ['unit:src/consumer.ts', 'unit:src/service.ts'],
    ] as const) {
      const output = await runCommand({ command: 'related', args: [source], repoRoot, dbPath })
      const related = JSON.parse(output) as Array<{
        key: string
        reasons: string[]
        signals: string[]
        referenceLocations?: Array<{ symbol: string; path: string; line: number; column: number }>
      }>
      const match = related.find(item => item.key === target)
      expect(match?.signals).toContain('lsp-refs')
      expect(match?.reasons).toContain('1 LSP symbol link involving ExampleService')
      expect(match?.referenceLocations).toEqual([
        { symbol: 'ExampleService', path: 'src/consumer.ts', line: 0, column: 9 },
        { symbol: 'ExampleService', path: 'src/consumer.ts', line: 1, column: 12 },
      ])
    }

    const text = await runCommand({ command: 'related', args: ['unit:src/service.ts'], repoRoot, dbPath, json: false })
    expect(text).toContain('src/consumer.ts:2:13 · ExampleService')

    db.query("UPDATE symbol_edges SET metadata_json = json_remove(metadata_json, '$.locations') WHERE run_id = ?").run(indexResult.runId)
    db.close()
    const legacy = await runCommand({ command: 'related', args: ['unit:src/service.ts'], repoRoot, dbPath })
    expect(legacy).toContain('1 LSP symbol link involving ExampleService')
    expect(legacy).not.toContain('referenceLocations')
  })

  test('a fresh re-index produces the identical edge set', async () => {
    const repoRoot = copyFixture('typescript-cross-file')
    const dbPath = join(repoRoot, '.code-spider', 'index.db')
    const registry = makeRegistry(writeFakeServer())

    const indexAndEnrich = async () => {
      const indexResult = await new Indexer().run({ repoRoot, dbPath })
      await new SemanticEnricher(new AnalyzerRunner({ registry, commandExists: () => true })).run({
        repoRoot,
        runId: indexResult.runId,
        dbPath,
      })
      const db = openDb(dbPath)
      const edges = db
        .query(
          `SELECT sf.symbol_key AS fromKey, st.symbol_key AS toKey, se.kind
           FROM symbol_edges se
           JOIN symbols sf ON se.from_symbol_id = sf.id
           JOIN symbols st ON se.to_symbol_id = st.id
           WHERE se.run_id = ? ORDER BY fromKey, toKey`
        )
        .all(indexResult.runId)
      db.close()
      return edges
    }

    const first = await indexAndEnrich()
    const second = await indexAndEnrich()
    expect(first).toHaveLength(1)
    expect(second).toEqual(first)
  })

  test('reference failures degrade per symbol without aborting enrichment', async () => {
    const repoRoot = copyFixture('typescript-cross-file')
    const dbPath = join(repoRoot, '.code-spider', 'index.db')
    const indexResult = await new Indexer().run({ repoRoot, dbPath })

    // Heuristic-only registry: symbols come from the builtin fallback, refs
    // capability is absent entirely — enrichment must still succeed.
    const registry: AnalyzerRegistryDocument = {
      version: 1,
      capabilities: ['symbols', 'defs', 'refs', 'diagnostics'],
      languages: [
        {
          id: 'typescript',
          display_name: 'TypeScript',
          aliases: ['ts'],
          detect: { extensions: ['.ts'], manifests: ['package.json'] },
          analyzers: [
            {
              id: 'ts-basic-heuristic',
              kind: 'heuristic',
              tool: 'builtin',
              command: ['heuristic-symbols'],
              capabilities: ['symbols'],
              priority: 10,
            },
          ],
        },
      ],
    }
    const enrich = await new SemanticEnricher(
      new AnalyzerRunner({ registry, commandExists: () => false })
    ).run({ repoRoot, runId: indexResult.runId, dbPath })
    expect(enrich.symbolsAdded).toBeGreaterThan(0)
    expect(enrich.symbolEdgesAdded).toBe(0)
  })
})
