import { readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { Database } from 'bun:sqlite'
import { heuristicSymbols } from '../plugins/shared/heuristic-symbols'
import { debugLog } from '../utils/debug'
import { FindingsStore, purgeFindings } from './findings'

const DEFAULT_MIN_LOC = 100
const RULE_ID = 'large-file-without-functions'
const ECMASCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const CPP_EXTENSIONS = new Set(['.cpp', '.cc', '.cxx'])
const SHELL_EXTENSIONS = new Set(['.sh', '.bash', '.zsh', '.ksh'])
const CONTROL_STATEMENTS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with'])

function loadMinLoc(repoRoot: string): number {
  try {
    const config = Bun.YAML.parse(readFileSync(join(repoRoot, '.code-spider', 'config.yaml'), 'utf8')) as {
      intelligence?: { quality?: { 'min-loc'?: unknown } }
    } | null
    const value = config?.intelligence?.quality?.['min-loc']
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  } catch {
    // Missing or invalid config uses the default threshold.
  }
  return DEFAULT_MIN_LOC
}

// Returns null for languages without a source fallback. Indexed semantic
// results can still provide coverage for those files.
function hasFunction(source: string, path: string): boolean | null {
  const ext = extname(path).toLowerCase()
  if (ECMASCRIPT_EXTENSIONS.has(ext)) {
    if (/=>|\bfunction\s*\*?\s*(?:[\w$]+\s*)?\(/.test(source)) return true
    const methods = source.matchAll(/^\s*(?:(?:public|private|protected|static|override|async|get|set)\s+)*\*?([\w$]+)\s*\([^;{}]*\)\s*(?::[^\n{;]+)?\{/gm)
    return [...methods].some(match => !CONTROL_STATEMENTS.has(match[1]!))
  }
  if (ext === '.zig') return /\bfn\s+\w+\s*\(/.test(source)
  if (ext === '.c' || CPP_EXTENSIONS.has(ext)) {
    return heuristicSymbols(source, 'cpp').some(symbol => symbol.kindName === 'Function')
  }
  if (SHELL_EXTENSIONS.has(ext)) {
    return heuristicSymbols(source, 'shell').some(symbol => symbol.kindName === 'Function')
  }
  return null
}

export class StructuralQualityAnalyzer {
  analyze(db: Database, runId: number, repoRoot: string): void {
    const minLoc = loadMinLoc(repoRoot)
    const candidates = db.query<{
      path: string; key: string; loc: number; status: string | null; detail: string | null
    }, [number, number]>(
      `SELECT n.path, n.key, s.value AS loc, a.status, a.detail
       FROM stats s
       JOIN nodes n ON n.id = s.node_id AND n.run_id = s.run_id
       LEFT JOIN symbol_analysis a ON a.node_id = n.id
       WHERE s.run_id = ? AND s.metric = 'loc' AND s.value > ?
         AND n.kind = 'unit' AND n.path IS NOT NULL
         AND n.language NOT IN ('Markdown', 'YAML', 'JSON', 'TOML', 'Other')
         AND NOT EXISTS (
           SELECT 1 FROM symbols sym WHERE sym.node_id = n.id
             AND sym.kind IN ('Function', 'Method', 'Constructor')
         )
       ORDER BY n.path`
    ).all(runId, minLoc)

    purgeFindings(db, runId, { ruleId: RULE_ID })
    const store = new FindingsStore(db, runId)
    for (const { path, key, loc, status, detail } of candidates) {
      if (/\.(?:d\.[cm]?ts|h|hh|hpp|hxx)$/i.test(path)) continue
      if (status === 'failed' || (status === 'uncertain' && detail !== null)) continue
      try {
        const detected = hasFunction(readFileSync(join(repoRoot, path), 'utf8'), path)
        if (detected === true || (detected === null && status !== 'parsed' && status !== 'empty')) continue
      } catch (err) {
        debugLog('structural-quality', `cannot read ${path}`, err)
        continue
      }

      store.add({
        ruleId: RULE_ID,
        category: 'quality',
        severity: 'info',
        confidence: 'low',
        title: `No function definitions detected in ${loc}-line file`,
        summary: `${path} has ${loc} lines of code and no detected function definitions.`,
        anchor: key,
        nodeKey: key,
        locations: [{ path }],
        metrics: { loc, minLoc },
      })
    }
  }
}
