import type { CliContext } from '../types'
import { openDb } from '../db/init'
import { Navigator } from '../services/navigator'
import { SemanticQueryService } from '../services/semantic-query'
import { AnalyzerRunner } from '../services/analyzer-runner'
// code-spider-ab9
import { recordIngestedNodes } from '../services/token-ledger'
import { resolve, relative } from 'node:path'

interface ReferenceCoverage {
  symbolId: number
  path: string | null
  status: string
  externalRefs: number | null
}

function printCoverage(coverage: ReferenceOutput['coverage']): void {
  if (coverage.definitions.length === 0) {
    console.log('  Reference coverage unavailable: no indexed definition')
    return
  }
  for (const item of coverage.definitions) {
    const summary = item.externalRefs === null ? item.status : `${item.status}, ${item.externalRefs} uses found`
    console.log(`  ${coverage.source} coverage for ${item.path ?? 'unknown file'}: ${summary}`)
  }
}

interface ReferenceOutput {
  symbol: string
  indexRun: ReturnType<typeof Navigator.describeQueryRun>
  // code-spider-bl7: 'indexed-edges' = requested fast path over symbol_edges
  mode: 'lsp-references' | 'indexed-symbols' | 'indexed-edges'
  definitions: ReturnType<SemanticQueryService['findReferenceSeedDefinitions']>
  references: Array<{
    path: string
    line: number | null
    column: number | null
    endLine: number | null
    endColumn: number | null
  }>
  coverage: { source: 'indexed' | 'live'; definitions: ReferenceCoverage[] }
  errors: string[]
  degraded: boolean
  degradationReason?: string
}

export default async function run(ctx: CliContext): Promise<void> {
  const symbol = ctx.args[0]
  if (!symbol) {
    console.error('Usage: code-spider refs <symbol>')
    process.exit(1)
  }

  const db = openDb(ctx.dbPath)
  // code-spider-ag4
  const { runId, fallbackFrom } = Navigator.resolveSemanticRunId(db, ctx.repoRoot)
  if (runId === null) {
    console.error('No index found. Run: code-spider index')
    process.exit(1)
  }
  const indexRun = Navigator.describeQueryRun(db, runId, fallbackFrom)
  if (fallbackFrom !== null && !ctx.json) {
    console.error(`Note: latest run #${fallbackFrom} has no semantic data; using run #${runId}. Refresh with: code-spider index --semantic`)
  }

  const query = new SemanticQueryService(db, runId)
  const definitions = query.findReferenceSeedDefinitions(symbol)
  const indexedOnly = ctx.flags['indexed-only'] === true
  const coverage: ReferenceOutput['coverage'] = { source: indexedOnly ? 'indexed' : 'live', definitions: [] }
  if (definitions.length === 0) {
    const indexedMatches = query.findIndexedReferences(symbol)
    const response: ReferenceOutput = {
      symbol,
      indexRun,
      mode: 'indexed-symbols',
      definitions: [],
      coverage,
      references: indexedMatches,
      errors: [],
      degraded: true,
      degradationReason: `No definitions found for ${symbol}`,
    }
    if (ctx.json) {
      console.log(JSON.stringify(response, null, 2))
      return
    }
    console.log(Navigator.formatQueryRun(indexRun))
    console.log(`No definitions found for ${symbol}`)
    printCoverage(coverage)
    return
  }

  // code-spider-ab9
  recordIngestedNodes(db, runId, definitions.map(d => d.nodeKey))

  // code-spider-bl7
  // --indexed-only reads references persisted as symbol_edges at index time
  // (enclosing-symbol granularity) instead of spawning live LSP sessions.
  if (indexedOnly) {
    coverage.definitions = definitions.map(definition => {
      const stored = query.getReferenceCoverage(definition.symbolId)
      const status = definition.anchorLine === null || definition.anchorColumn === null
        ? 'missing-position' : stored.status
      return { symbolId: definition.symbolId, path: definition.path, ...stored, status }
    })
    const edgeRefs = query.findEdgeReferences(definitions.map(d => d.symbolId))
    const confirmedEmpty = coverage.definitions.every(item => item.status === 'completed' && item.externalRefs === 0)
    const useEdges = edgeRefs.length > 0 || confirmedEmpty
    const references = useEdges ? edgeRefs : query.findIndexedReferences(symbol)
    const response: ReferenceOutput = {
      symbol,
      indexRun,
      mode: useEdges ? 'indexed-edges' : 'indexed-symbols',
      definitions,
      references,
      coverage,
      errors: [],
      degraded: !useEdges,
      degradationReason: useEdges ? undefined : 'No reference edges available; using indexed symbol matches',
    }
    if (ctx.json) {
      console.log(JSON.stringify(response, null, 2))
      return
    }
    console.log(Navigator.formatQueryRun(indexRun))
    printCoverage(coverage)
    if (references.length === 0) {
      console.log(`No indexed references found for ${symbol}`)
      return
    }
    console.log(useEdges ? `Indexed references for ${symbol}` : `Fallback symbol matches for ${symbol}`)
    console.log()
    for (const reference of references) {
      const line = reference.line !== null ? reference.line + 1 : '?'
      const column = reference.column !== null ? reference.column + 1 : '?'
      console.log(`  ${reference.path}:${line}:${column}`)
    }
    return
  }

  const runner = new AnalyzerRunner()
  const references: Array<{
    path: string
    line: number | null
    column: number | null
    endLine: number | null
    endColumn: number | null
  }> = []
  const errors: string[] = []

  for (const definition of definitions) {
    if (definition.path === null || definition.anchorLine === null || definition.anchorColumn === null) {
      coverage.definitions.push({ symbolId: definition.symbolId, path: definition.path, status: 'missing-position', externalRefs: null })
      continue
    }

    const absolutePath = resolve(ctx.repoRoot, definition.path)
    const result = await runner.executeReferences({
      db,
      runId,
      nodeId: definition.nodeId,
      filePath: absolutePath,
      repoRoot: ctx.repoRoot,
      language: definition.language ?? '',
      target: definition.path,
      position: { line: definition.anchorLine, character: definition.anchorColumn },
    })

    const status = result.status ?? (result.error ? 'failed' : 'completed')
    if (result.error && status !== 'completed') errors.push(result.error)
    const uses = result.locations.filter(location =>
      resolve(location.path) !== absolutePath ||
      location.range.start.line !== definition.anchorLine ||
      location.range.start.character !== definition.anchorColumn
    )
    coverage.definitions.push({
      symbolId: definition.symbolId, path: definition.path, status,
      externalRefs: status === 'completed' ? uses.length : null,
    })
    for (const location of uses) {
      const path = relative(ctx.repoRoot, location.path)
      references.push({
        path,
        line: location.range.start.line,
        column: location.range.start.character,
        endLine: location.range.end.line,
        endColumn: location.range.end.character,
      })
    }
  }

  const deduped = references.filter((reference, index, all) =>
    all.findIndex(other =>
      other.path === reference.path &&
      other.line === reference.line &&
      other.column === reference.column &&
      other.endLine === reference.endLine &&
      other.endColumn === reference.endColumn
    ) === index
  )
  const completed = coverage.definitions.every(item => item.status === 'completed')
  const mode = deduped.length > 0 || completed ? 'lsp-references' : 'indexed-symbols'
  const fallbackReferences = mode === 'lsp-references' ? deduped : query.findIndexedReferences(symbol)
  const degraded = !completed
  const degradationReason = mode === 'indexed-symbols'
    ? errors.length > 0
      ? `Fell back to indexed symbol matches after LSP references returned no locations (${errors.join('; ')})`
      : 'Fell back to indexed symbol matches because LSP references returned no locations'
    : degraded ? 'Live reference coverage is incomplete' : undefined
  const response: ReferenceOutput = {
    symbol,
    indexRun,
    mode,
    definitions,
    references: fallbackReferences,
    coverage,
    errors,
    degraded,
    degradationReason,
  }

  if (ctx.json) {
    console.log(JSON.stringify(response, null, 2))
    return
  }

  if (fallbackReferences.length === 0) {
    console.log(Navigator.formatQueryRun(indexRun))
    console.log(`No references found for ${symbol}`)
    printCoverage(coverage)
    if (errors.length > 0) {
      console.log()
      for (const error of errors) console.log(`  ${error}`)
    }
    return
  }

  if (mode === 'indexed-symbols') {
    console.log(`Fallback references for ${symbol}`)
    console.log(`  ${degradationReason}`)
  } else {
    console.log(`References for ${symbol}`)
  }
  console.log(Navigator.formatQueryRun(indexRun))
  printCoverage(coverage)
  console.log()
  for (const reference of fallbackReferences) {
    const line = reference.line !== null ? reference.line + 1 : '?'
    const column = reference.column !== null ? reference.column + 1 : '?'
    console.log(`  ${reference.path}:${line}:${column}`)
  }
}
