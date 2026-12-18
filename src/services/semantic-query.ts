import type { Database } from 'bun:sqlite'
// code-spider-bik
import { debugLog } from '../utils/debug'

import type { SymbolAnalysisStatus } from '../language-plugin'

export interface SymbolAnalysis {
  status: SymbolAnalysisStatus | 'not-recorded'
  detail: string | null
}

export function describeSymbolAnalysis(analysis: SymbolAnalysis): string {
  const descriptions: Record<SymbolAnalysis['status'], string> = {
    parsed: 'Language server returned symbols',
    empty: 'Analysis completed with no symbols',
    heuristic: 'Symbols extracted by heuristics',
    uncertain: 'No symbols found; parsing may be incomplete',
    failed: 'Symbol analysis failed',
    unavailable: 'No symbol analyzer was available',
    'not-recorded': 'Symbol analysis status was not recorded for this run',
  }
  return analysis.detail === null ? descriptions[analysis.status] : `${descriptions[analysis.status]} (${analysis.detail})`
}

export interface DefinitionMatch {
  symbolId: number
  nodeId: number
  nodeKey: string
  path: string | null
  language: string | null
  name: string
  kind: string
  containerName: string | null
  signature: string | null
  line: number | null
  column: number | null
  endLine: number | null
  endColumn: number | null
  anchorLine: number | null
  anchorColumn: number | null
  heuristic: boolean
}

export interface ReferenceMatch {
  path: string
  line: number | null
  column: number | null
  endLine: number | null
  endColumn: number | null
}

export interface AtomMatch {
  symbolId: number
  nodeId: number
  nodeKey: string
  path: string | null
  language: string | null
  name: string
  kind: string
  containerName: string | null
  signature: string | null
  line: number | null
  column: number | null
  endLine: number | null
  endColumn: number | null
  anchorLine: number | null
  anchorColumn: number | null
  heuristic: boolean
  lowSignal: boolean
}

interface DefinitionRow {
  symbol_id: number
  node_id: number
  node_key: string
  path: string | null
  language: string | null
  name: string
  kind: string
  container_name: string | null
  signature: string | null
  range_json: string | null
  selection_range_json: string | null
  metadata_json: string | null
}

interface RangeShape {
  start?: { line?: number; character?: number }
  end?: { line?: number; character?: number }
}

function parseRange(rangeJson: string | null): RangeShape | null {
  if (!rangeJson) return null
  try {
    return JSON.parse(rangeJson) as RangeShape
  } catch (err) {
    // code-spider-bik
    debugLog('semantic-query', 'malformed range JSON in symbols table', err)
    return null
  }
}

function isHeuristic(metadataJson: string | null): boolean {
  if (!metadataJson) return false
  try {
    const metadata = JSON.parse(metadataJson) as { mode?: string }
    return metadata.mode === 'heuristic'
  } catch (err) {
    // code-spider-bik
    debugLog('semantic-query', 'malformed metadata JSON in symbols table', err)
    return false
  }
}

function isLowSignal(metadataJson: string | null): boolean {
  if (!metadataJson) return false
  try {
    const metadata = JSON.parse(metadataJson) as { signal?: string }
    return metadata.signal === 'low'
  } catch (err) {
    // code-spider-bik
    debugLog('semantic-query', 'malformed metadata JSON in symbols table', err)
    return false
  }
}

function definitionQuerySql(caseSensitive: boolean): string {
  return `SELECT
         s.id AS symbol_id,
         s.node_id,
         n.key AS node_key,
         n.path,
         n.language,
         s.name,
         s.kind,
         s.container_name,
         s.signature,
         s.range_json,
         s.selection_range_json,
         s.metadata_json
       FROM symbols s
       JOIN nodes n ON n.id = s.node_id
       WHERE s.run_id = ?
         AND ${caseSensitive ? 's.name = ?' : 'LOWER(s.name) = LOWER(?)'}
      ORDER BY
        CASE WHEN s.metadata_json LIKE '%"mode":"heuristic"%' THEN 1 ELSE 0 END,
        n.path ASC,
         s.name ASC`
}

export class SemanticQueryService {
  constructor(private readonly db: Database, private readonly runId: number) {}

  getSymbolAnalysis(nodeId: number): SymbolAnalysis {
    return this.db.query<SymbolAnalysis, [number, number]>(
      'SELECT a.status, a.detail FROM symbol_analysis a JOIN nodes n ON n.id = a.node_id WHERE n.run_id = ? AND n.id = ?'
    ).get(this.runId, nodeId) ?? { status: 'not-recorded', detail: null }
  }

  findDefinitions(symbolQuery: string): DefinitionMatch[] {
    const rows = this.db.query<DefinitionRow, [number, string]>(
      definitionQuerySql(false)
    ).all(this.runId, symbolQuery)

    return this.mapDefinitionRows(rows)
  }

  findReferenceSeedDefinitions(symbolQuery: string): DefinitionMatch[] {
    const exactRows = this.db.query<DefinitionRow, [number, string]>(
      definitionQuerySql(true)
    ).all(this.runId, symbolQuery)

    if (exactRows.length > 0) {
      return this.mapDefinitionRows(exactRows)
    }

    const fallbackRows = this.db.query<DefinitionRow, [number, string]>(
      definitionQuerySql(false)
    ).all(this.runId, symbolQuery)

    return this.mapDefinitionRows(fallbackRows)
  }

  private mapDefinitionRows(rows: DefinitionRow[]): DefinitionMatch[] {
    return rows.map(row => {
      const range = parseRange(row.range_json)
      const selectionRange = parseRange(row.selection_range_json)
      return {
        symbolId: row.symbol_id,
        nodeId: row.node_id,
        nodeKey: row.node_key,
        path: row.path,
        language: row.language,
        name: row.name,
        kind: row.kind,
        containerName: row.container_name,
        signature: row.signature,
        line: range?.start?.line ?? null,
        column: range?.start?.character ?? null,
        endLine: range?.end?.line ?? null,
        endColumn: range?.end?.character ?? null,
        anchorLine: selectionRange?.start?.line ?? range?.start?.line ?? null,
        anchorColumn: selectionRange?.start?.character ?? range?.start?.character ?? null,
        heuristic: isHeuristic(row.metadata_json),
      }
    })
  }

  getReferenceCoverage(symbolId: number): { status: string; externalRefs: number | null } {
    const row = this.db.query<{ status: string | null; externalRefs: number | null }, [number, number]>(
      `SELECT json_extract(metadata_json, '$.referenceCoverage') AS status,
              json_extract(metadata_json, '$.refQuery.externalRefs') AS externalRefs
       FROM symbols WHERE run_id = ? AND id = ? AND json_valid(metadata_json)`
    ).get(this.runId, symbolId)
    return { status: row?.status ?? 'unknown', externalRefs: row?.status === 'completed' ? row.externalRefs : null }
  }

  // code-spider-bl7
  // References persisted as symbol_edges at index time: the enclosing symbol
  // of each use site, anchored at that symbol's selection range. Coarser than
  // live LSP (symbol-level, not use-site-level) but instant and offline.
  findEdgeReferences(symbolIds: number[]): ReferenceMatch[] {
    if (symbolIds.length === 0) return []
    const placeholders = symbolIds.map(() => '?').join(',')
    const rows = this.db.query<{ path: string | null; range_json: string | null; selection_range_json: string | null }, [number, ...number[]]>(
      `SELECT n.path, s.range_json, s.selection_range_json
       FROM symbol_edges e
       JOIN symbols s ON s.id = e.from_symbol_id
       JOIN nodes n ON n.id = s.node_id
       WHERE e.run_id = ?
         AND e.to_symbol_id IN (${placeholders})
       ORDER BY n.path ASC`
    ).all(this.runId, ...symbolIds)

    return rows.flatMap(row => {
      if (row.path === null) return []
      const range = parseRange(row.selection_range_json) ?? parseRange(row.range_json)
      return [{
        path: row.path,
        line: range?.start?.line ?? null,
        column: range?.start?.character ?? null,
        endLine: range?.end?.line ?? null,
        endColumn: range?.end?.character ?? null,
      }]
    })
  }

  findIndexedReferences(symbolQuery: string): ReferenceMatch[] {
    const rows = this.db.query<{ path: string | null; range_json: string | null }, [number, string]>(
      `SELECT n.path, s.range_json
       FROM symbols s
       JOIN nodes n ON n.id = s.node_id
       WHERE s.run_id = ?
         AND LOWER(s.name) = LOWER(?)
       ORDER BY n.path ASC`
    ).all(this.runId, symbolQuery)

    return rows.flatMap(row => {
      if (row.path === null) return []
      const range = parseRange(row.range_json)
      return [{
        path: row.path,
        line: range?.start?.line ?? null,
        column: range?.start?.character ?? null,
        endLine: range?.end?.line ?? null,
        endColumn: range?.end?.character ?? null,
      }]
    })
  }

  findAtoms(unitRef: string): AtomMatch[] {
    const rows = this.db.query<DefinitionRow, [number, string]>(
      `SELECT
         s.id AS symbol_id,
         s.node_id,
         n.key AS node_key,
         n.path,
         n.language,
         s.name,
         s.kind,
         s.container_name,
         s.signature,
         s.range_json,
         s.selection_range_json,
         s.metadata_json
       FROM symbols s
       JOIN nodes n ON n.id = s.node_id
       WHERE s.run_id = ?
         AND n.key = ?
       ORDER BY
         COALESCE(json_extract(s.selection_range_json, '$.start.line'), json_extract(s.range_json, '$.start.line'), 999999),
         COALESCE(json_extract(s.selection_range_json, '$.start.character'), json_extract(s.range_json, '$.start.character'), 999999),
         s.name ASC,
         s.kind ASC`
    ).all(this.runId, unitRef)

    return rows.map(row => {
      const range = parseRange(row.range_json)
      const selectionRange = parseRange(row.selection_range_json)
      return {
        symbolId: row.symbol_id,
        nodeId: row.node_id,
        nodeKey: row.node_key,
        path: row.path,
        language: row.language,
        name: row.name,
        kind: row.kind,
        containerName: row.container_name,
        signature: row.signature,
        line: range?.start?.line ?? null,
        column: range?.start?.character ?? null,
        endLine: range?.end?.line ?? null,
        endColumn: range?.end?.character ?? null,
        anchorLine: selectionRange?.start?.line ?? range?.start?.line ?? null,
        anchorColumn: selectionRange?.start?.character ?? range?.start?.character ?? null,
        heuristic: isHeuristic(row.metadata_json),
        lowSignal: isLowSignal(row.metadata_json),
      }
    })
  }
}
