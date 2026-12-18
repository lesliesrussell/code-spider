import type { Database } from 'bun:sqlite'
import { extname } from 'node:path'
import {
  captureReviewSnapshot, readReviewSource, resolveReviewCommit, reviewChangedLines, reviewChangedPaths,
  type ChangedPath,
} from '../adapters/review-git'
import { FindingsStore } from './findings'
import { Navigator } from './navigator'
import { SemanticQueryService } from './semantic-query'

interface ReviewRun {
  id: number
  commit: string
  semantic: number
}

interface SymbolRow {
  id: number
  node_id: number
  name: string
  kind: string
  start: number | null
  end: number | null
}

const JS_LOADERS: Record<string, 'ts' | 'tsx' | 'js' | 'jsx'> = {
  '.ts': 'ts', '.tsx': 'tsx', '.mts': 'ts', '.cts': 'ts',
  '.js': 'js', '.jsx': 'jsx', '.mjs': 'js', '.cjs': 'js',
}

function exportedNames(source: string | null, path: string): string[] | null {
  const loader = JS_LOADERS[extname(path)]
  if (source === null || loader === undefined) return null
  try {
    return new Bun.Transpiler({ loader }).scan(source.replace(/^#![^\n]*/, '')).exports.sort()
  } catch {
    return null
  }
}

function exportsChanged(repoRoot: string, base: string, change: ChangedPath) {
  const oldPath = change.previousPath ?? change.path
  if (JS_LOADERS[extname(oldPath)] === undefined || JS_LOADERS[extname(change.path)] === undefined) return null
  const before = change.status === '?' || change.status === 'A'
    ? [] : exportedNames(readReviewSource(repoRoot, oldPath, base), oldPath)
  const after = change.status === 'D'
    ? [] : exportedNames(readReviewSource(repoRoot, change.path), change.path)
  if (before === null || after === null) return null

  const oldNames = new Set(before)
  const newNames = new Set(after)
  return {
    removed: before.filter(name => !newNames.has(name)),
    added: after.filter(name => !oldNames.has(name)),
  }
}

function selectRun(db: Database, where: string, params: Array<string | number>, scanned = false): ReviewRun | null {
  return db.query<ReviewRun, Array<string | number>>(
    `SELECT r.id, r.repo_commit AS "commit", EXISTS (
       SELECT 1 FROM symbol_analysis a JOIN nodes n ON n.id = a.node_id
       WHERE n.run_id = r.id AND a.status IN ('parsed', 'empty', 'heuristic', 'uncertain')
     ) AS semantic
     FROM review_snapshots rs JOIN runs r ON r.id = rs.run_id
     WHERE r.completed_at IS NOT NULL AND (${where}) ${scanned ? 'AND rs.scan_complete = 1' : ''}
     ORDER BY semantic DESC, r.id DESC LIMIT 1`
  ).get(...params) ?? null
}

function findingComparison(db: Database, base: ReviewRun | null, current: ReviewRun | null) {
  const currentFindings = current === null ? [] : new FindingsStore(db, current.id).list()
  const reason = base === null ? 'base-not-scanned' : current === null ? 'worktree-not-scanned'
    : base.semantic !== current.semantic ? 'different-semantic-coverage' : null
  if (reason !== null || base === null || current === null) {
    return { status: 'unknown' as const, reason, baseRun: base, currentRun: current, currentFindings }
  }

  const baseline = new FindingsStore(db, base.id).list()
  const baseIds = new Set(baseline.map(finding => finding.fingerprint))
  const currentIds = new Set(currentFindings.map(finding => finding.fingerprint))
  return {
    status: 'compared' as const, baseRun: base, currentRun: current,
    introduced: currentFindings.filter(finding => !baseIds.has(finding.fingerprint)),
    existing: currentFindings.filter(finding => baseIds.has(finding.fingerprint)),
    resolved: baseline.filter(finding => !currentIds.has(finding.fingerprint)),
  }
}

function reviewSymbols(db: Database, run: ReviewRun | null, path: string, ranges: Array<[number, number]>,
  changedNames: string[], all: boolean) {
  if (run === null) return null
  const node = new Navigator(db, run.id).getNode(`unit:${path}`)
  if (node === null) return null
  const query = new SemanticQueryService(db, run.id)
  const rows = db.query<SymbolRow, [number, number]>(
    `SELECT id, node_id, name, kind,
       json_extract(range_json, '$.start.line') + 1 AS start,
       json_extract(range_json, '$.end.line') + 1 AS end
     FROM symbols WHERE run_id = ? AND node_id = ? ORDER BY start, name, id`
  ).all(run.id, node.id)
  const analysis = query.getSymbolAnalysis(node.id)
  const names = new Set(changedNames)
  const symbols = rows.filter(symbol => all || names.has(symbol.name) ||
    (analysis.status !== 'heuristic' && symbol.start !== null && ranges.some(([start, count]) =>
      count > 0 && symbol.start! < start + count && (symbol.end ?? symbol.start!) >= start
    )))
  return {
    runId: run.id,
    analysis,
    symbols: symbols.map(({ id, name, kind, start }) => ({
      id, name, kind, line: analysis.status === 'heuristic' ? null : start,
      references: query.getReferenceCoverage(id),
    })),
  }
}

interface Caller {
  path: string
  line: number | null
  column: number | null
  symbol: string
  targetPath: string
  runId: number
  precision: 'reference' | 'enclosing-symbol'
}

function findCallers(db: Database, side: NonNullable<ReturnType<typeof reviewSymbols>>, targetPath: string,
  changedPaths: Set<string>): Caller[] {
  const refs = db.query<{
    path: string; metadata: string | null; line: number | null; column: number | null
  }, [number, number]>(
    `SELECT n.path, e.metadata_json AS metadata,
       json_extract(COALESCE(s.selection_range_json, s.range_json), '$.start.line') + 1 AS line,
       json_extract(COALESCE(s.selection_range_json, s.range_json), '$.start.character') + 1 AS column
     FROM symbol_edges e JOIN symbols s ON s.id = e.from_symbol_id
     JOIN nodes n ON n.id = s.node_id
     WHERE e.run_id = ? AND e.to_symbol_id = ? AND n.path IS NOT NULL
     ORDER BY n.path, line, column`
  )
  const results: Caller[] = []
  for (const symbol of side.symbols) {
    for (const ref of refs.all(side.runId, symbol.id)) {
      if (changedPaths.has(ref.path)) continue
      const common = { path: ref.path, symbol: symbol.name, targetPath, runId: side.runId }
      let locations: Array<{ line: number; column: number }> | undefined
      try {
        const metadata = JSON.parse(ref.metadata ?? '{}') as { locations?: Array<{ line: number; column: number }> } | null
        locations = metadata?.locations
      } catch {
        // Older indexes can still report an enclosing symbol.
      }
      if (Array.isArray(locations) && locations.length > 0) {
        for (const location of locations) {
          results.push({ ...common, line: location.line + 1, column: location.column + 1, precision: 'reference' })
        }
      } else {
        results.push({ ...common, line: ref.line, column: ref.column, precision: 'enclosing-symbol' })
      }
    }
  }
  return results
}

function findTests(db: Database, run: ReviewRun | null, paths: Set<string>) {
  if (run === null) return []
  const tests = db.query<{ path: string; confidence: number }, [number, string]>(
    `SELECT test.path, e.confidence
     FROM nodes unit JOIN edges e ON e.run_id = unit.run_id AND e.from_node_id = unit.id
     JOIN nodes test ON test.id = e.to_node_id
     WHERE unit.run_id = ? AND unit.key = ? AND e.kind = 'tested-by' AND test.path IS NOT NULL
     ORDER BY test.path`
  )
  return [...paths].flatMap(subject => tests.all(run.id, `unit:${subject}`)
    .map(test => ({ ...test, subject, runId: run.id })))
}

function findImporters(db: Database, run: ReviewRun, targetPath: string, changedPaths: Set<string>) {
  return db.query<{ path: string; confidence: number }, [number, string]>(
    `SELECT caller.path, e.confidence
     FROM nodes target JOIN edges e ON e.run_id = target.run_id AND e.to_node_id = target.id
     JOIN nodes caller ON caller.id = e.from_node_id
     WHERE target.run_id = ? AND target.key = ? AND e.kind IN ('imports', 'external-import')
       AND caller.path IS NOT NULL ORDER BY caller.path`
  ).all(run.id, `unit:${targetPath}`).filter(row => !changedPaths.has(row.path))
    .map(row => ({ ...row, targetPath, runId: run.id }))
}

export function reviewChanges(db: Database, repoRoot: string, baseRef: string) {
  const baseCommit = resolveReviewCommit(repoRoot, baseRef)
  const snapshot = captureReviewSnapshot(repoRoot)
  if (snapshot === null) throw new Error('Unable to capture the current Git worktree snapshot')
  const baseWhere = 'rs.repository = ? AND r.repo_commit = ? AND rs.clean = 1'
  const baseParams = [snapshot.repository, baseCommit]
  const currentWhere = 'rs.repository = ? AND r.repo_root = ? AND rs.fingerprint = ?'
  const currentParams = [snapshot.repository, repoRoot, snapshot.fingerprint]
  const baseRun = selectRun(db, baseWhere, baseParams)
  const currentRun = selectRun(db, currentWhere, currentParams)
  const latestRunId = Navigator.latestRunId(db, repoRoot)
  const latestRun = latestRunId === null ? null : Navigator.describeQueryRun(db, latestRunId, null)
  const changes = reviewChangedPaths(repoRoot, baseCommit)
  const changedPaths = new Set(changes.flatMap(change => [change.path, ...(change.previousPath ? [change.previousPath] : [])]))

  const callers = new Map<string, Caller>()
  const importers = new Map<string, ReturnType<typeof findImporters>[number]>()
  const baseSubjects = new Set<string>()
  const currentSubjects = new Set<string>()
  const files = changes.map(change => {
    const oldPath = change.previousPath ?? change.path
    const ranges = baseRun === null && currentRun === null ? [] : reviewChangedLines(repoRoot, baseCommit, change)
    const exports = exportsChanged(repoRoot, baseCommit, change)
    const before = reviewSymbols(db, baseRun, oldPath, ranges.map(range => range.before), exports?.removed ?? [],
      change.status === 'D' || change.status.startsWith('R'))
    const after = reviewSymbols(db, currentRun, change.path, ranges.map(range => range.after), exports?.added ?? [],
      change.status === '?' || change.status === 'A' || change.status.startsWith('R'))
    baseSubjects.add(oldPath)
    currentSubjects.add(change.path)
    for (const [run, path, subjects] of [[baseRun, oldPath, baseSubjects], [currentRun, change.path, currentSubjects]] as const) {
      if (run === null) continue
      for (const importer of findImporters(db, run, path, changedPaths)) {
        const key = JSON.stringify([importer.path, importer.targetPath])
        if ((importers.get(key)?.confidence ?? 0) <= importer.confidence) importers.set(key, importer)
        subjects.add(importer.path)
      }
    }
    for (const [side, path, subjects] of [[before, oldPath, baseSubjects], [after, change.path, currentSubjects]] as const) {
      if (side === null) continue
      for (const caller of findCallers(db, side, path, changedPaths)) {
        const key = JSON.stringify([caller.path, caller.line, caller.column, caller.symbol, caller.targetPath])
        if (!callers.has(key)) callers.set(key, caller)
        subjects.add(caller.path)
      }
    }
    return { ...change, exports, before, after, changedLines: change.status === '?' ? [] : ranges.map(range => range.after) }
  })

  const tests = new Map<string, ReturnType<typeof findTests>[number]>()
  for (const test of [...findTests(db, baseRun, baseSubjects), ...findTests(db, currentRun, currentSubjects)]) {
    const key = JSON.stringify([test.path, test.subject])
    if ((tests.get(key)?.confidence ?? 0) <= test.confidence) tests.set(key, test)
  }
  const findings = findingComparison(
    db, selectRun(db, baseWhere, baseParams, true), selectRun(db, currentWhere, currentParams, true)
  )
  if (captureReviewSnapshot(repoRoot)?.fingerprint !== snapshot.fingerprint) {
    throw new Error('The worktree changed during review. Run the review again.')
  }
  return {
    base: { ref: baseRef, commit: baseCommit, indexRun: baseRun },
    worktree: { head: snapshot.commit, indexRun: currentRun, latestIndexRun: latestRun },
    files,
    callers: [...callers.values()].sort((a, b) => a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0)),
    importers: [...importers.values()],
    tests: [...tests.values()].map(test => ({ ...test, changed: changedPaths.has(test.path) })),
    findings,
  }
}
