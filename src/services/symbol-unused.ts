// code-spider-9cg
// Symbol-level unused detection over the LSP reference data populated by
// the enricher (code-spider-0pi). Only symbols whose references were
// actually queried can be judged — refQuery metadata distinguishes "zero
// references" from "never asked", so the query budget can't manufacture
// false positives. Exportedness is a source-line check at the declaration:
// exported dead symbols are API debt (unused-export, medium confidence —
// LSP can miss dynamic access); internal ones are local dead code
// (unused-symbol, low). See docs/intelligence-suite-design.md.
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import type { Database } from 'bun:sqlite'
import { FindingsStore, purgeFindings } from './findings'
import { debugLog } from '../utils/debug'

const TEST_OR_FIXTURE = /(\.test\.|\.spec\.)|(^|\/)(test|tests|__tests__|fixtures)\//
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

interface SymbolRow {
  id: number
  symbol_key: string
  name: string
  path: string
  range_json: string | null
  selection_range_json: string | null
  metadata_json: string | null
}

export class SymbolUnusedAnalyzer {
  analyze(db: Database, runId: number): { findings: number } {
    purgeFindings(db, runId, { ruleId: 'unused-export' })
    purgeFindings(db, runId, { ruleId: 'unused-symbol' })

    const run = db.query('SELECT repo_root FROM runs WHERE id = ?').get(runId) as { repo_root: string } | null
    if (run === null) return { findings: 0 }

    const rows = db
      .query(
        `SELECT s.id, s.symbol_key, s.name, n.path, s.range_json, s.selection_range_json, s.metadata_json
         FROM symbols s JOIN nodes n ON s.node_id = n.id
         WHERE s.run_id = ? AND n.path IS NOT NULL
         ORDER BY n.path, s.name`
      )
      .all(runId) as SymbolRow[]

    const store = new FindingsStore(db, runId)
    const sourceCache = new Map<string, string[] | null>()
    const readLines = (path: string): string[] | null => {
      if (sourceCache.has(path)) return sourceCache.get(path)!
      let lines: string[] | null = null
      try {
        lines = readFileSync(join(run.repo_root, path), 'utf8').split('\n')
      } catch (err) {
        debugLog('symbol-unused', `cannot read ${path}`, err)
      }
      sourceCache.set(path, lines)
      return lines
    }

    const referencedTypes = new Map<string, Set<string>>()
    const rowsByPath = Map.groupBy(rows, row => row.path)
    let count = 0
    for (const row of rows) {
      if (TEST_OR_FIXTURE.test(row.path)) continue
      if (!IDENTIFIER.test(row.name)) continue
      const refQuery = parseRefQuery(row.metadata_json)
      if (refQuery === null || refQuery.externalRefs > 0) continue

      if (/\.[ch]$/.test(row.path)) {
        if (!referencedTypes.has(row.path)) {
          const lines = readLines(row.path)
          referencedTypes.set(row.path, lines === null
            ? new Set() : referencedTypedefs(lines.join('\n'), rowsByPath.get(row.path) ?? []))
        }
        if (referencedTypes.get(row.path)?.has(row.symbol_key)) continue
      }

      const startLine = declarationLine(row)
      const lineText = startLine !== null ? (readLines(row.path)?.[startLine] ?? '') : ''
      const exported = /\bexport\b/.test(lineText)

      store.add({
        ruleId: exported ? 'unused-export' : 'unused-symbol',
        category: 'reachability',
        severity: exported ? 'warning' : 'info',
        confidence: exported ? 'medium' : 'low',
        title: exported ? `Unused export: ${row.name}` : `Unused symbol: ${row.name}`,
        summary: `${row.name} in ${row.path} has no references beyond its declaration (LSP-verified)`,
        anchor: row.symbol_key,
        nodeKey: `unit:${row.path}`,
        locations: [{ path: row.path, ...(startLine !== null ? { line: startLine + 1 } : {}) }],
        metrics: { externalRefs: 0 },
        tags: ['symbols'],
      })
      count++
    }
    return { findings: count }
  }
}

function parseRefQuery(metadataJson: string | null): { externalRefs: number } | null {
  if (metadataJson === null) return null
  try {
    const metadata = JSON.parse(metadataJson) as { refQuery?: { externalRefs?: unknown } }
    const externalRefs = metadata.refQuery?.externalRefs
    return typeof externalRefs === 'number' ? { externalRefs } : null
  } catch {
    return null
  }
}

function declarationLine(row: SymbolRow): number | null {
  for (const json of [row.selection_range_json, row.range_json]) {
    if (json === null) continue
    try {
      const range = JSON.parse(json) as { start?: { line?: number } }
      if (typeof range.start?.line === 'number') return range.start.line
    } catch {
      // fall through
    }
  }
  return null
}

// Match file-scope aliases by declaration, so a same-named symbol in
// another file or scope cannot supply reference evidence.
function referencedTypedefs(source: string, rows: SymbolRow[]): Set<string> {
  const tokens: Array<{ text: string; line: number }> = []
  let line = 0
  let previousEnd = 0
  for (const match of source.matchAll(/^[ \t]*#(?:\\\r?\n|[^\n])*|\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\w+|[^\s]/gm)) {
    line += source.slice(previousEnd, match.index).split('\n').length - 1
    const text = match[0]
    if (!text.trimStart().startsWith('#') && !text.startsWith('//') && !text.startsWith('/*')) {
      tokens.push({ text, line })
    }
    line += text.split('\n').length - 1
    previousEnd = match.index + text.length
  }

  const tags = new Map<string, Set<number>>()
  const aliases = new Map<string, Array<{ text: string; line: number }>>()
  const tagKinds = new Set(['struct', 'union', 'enum'])
  let depth = 0
  for (const [index, token] of tokens.entries()) {
    if (token.text === '{') depth++
    if (token.text === '}') depth--
    if (depth !== 0 || !tagKinds.has(token.text)) continue
    const tag = tokens[index + 1]
    if (tag === undefined || !IDENTIFIER.test(tag.text)) continue

    const key = `${token.text} ${tag.text}`
    let end = index + 2
    const following = tokens[end]?.text
    const isTypedef = tokens[index - 1]?.text === 'typedef'
    if (isTypedef || following === '{' || following === ';') {
      const lines = tags.get(key) ?? new Set<number>()
      lines.add(tag.line)
      tags.set(key, lines)
    }
    if (!isTypedef) continue

    if (following === '{') {
      let braces = 1
      while (++end < tokens.length && braces > 0) {
        if (tokens[end]?.text === '{') braces++
        if (tokens[end]?.text === '}') braces--
      }
    }
    const alias = tokens[end]
    if (alias === undefined || !IDENTIFIER.test(alias.text) || tokens[end + 1]?.text !== ';') continue
    const group = aliases.get(key) ?? []
    group.push(alias)
    aliases.set(key, group)
  }

  const declarations = Map.groupBy(rows, row => `${row.name}:${declarationLine(row)}`)
  const used = new Set<string>()
  for (const [key, names] of aliases) {
    const tag = key.split(' ')[1]
    const members = [...(tags.get(key) ?? [])].flatMap(tagLine => declarations.get(`${tag}:${tagLine}`) ?? [])
    for (const alias of names) members.push(...(declarations.get(`${alias.text}:${alias.line}`) ?? []))
    if (members.some(row => (parseRefQuery(row.metadata_json)?.externalRefs ?? 0) > 0)) {
      for (const row of members) used.add(row.symbol_key)
    }
  }
  return used
}
