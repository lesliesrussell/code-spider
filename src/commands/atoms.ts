import type { CliContext } from '../types'
import { openDb } from '../db/init'
import { Navigator } from '../services/navigator'
import { describeSymbolAnalysis, SemanticQueryService } from '../services/semantic-query'
// code-spider-ab9
import { recordIngestedNodes } from '../services/token-ledger'

export default async function run(ctx: CliContext): Promise<void> {
  const unitRef = ctx.args[0]
  if (!unitRef) {
    console.error('Usage: code-spider atoms <unit-ref>')
    process.exit(1)
  }

  const db = openDb(ctx.dbPath)
  const latestRunId = Navigator.latestRunId(db, ctx.repoRoot)
  if (latestRunId === null) {
    console.error('No index found. Run: code-spider index')
    process.exit(1)
  }
  const latestNode = new Navigator(db, latestRunId).getNode(unitRef)
  const latestAnalysis = latestNode === null ? null
    : new SemanticQueryService(db, latestRunId).getSymbolAnalysis(latestNode.id)
  const runId = latestAnalysis !== null && latestAnalysis.status !== 'not-recorded'
    ? latestRunId : Navigator.resolveSemanticRunId(db, ctx.repoRoot).runId ?? latestRunId
  const fallbackFrom = runId === latestRunId ? null : latestRunId
  if (fallbackFrom !== null && !ctx.json) {
    console.error(`Note: latest run #${fallbackFrom} has no semantic data; using run #${runId}. Refresh with: code-spider index --semantic`)
  }

  const node = runId === latestRunId ? latestNode : new Navigator(db, runId).getNode(unitRef)
  if (node === null || node.kind !== 'unit') {
    console.error(`Unit not found: ${unitRef}`)
    process.exit(1)
  }

  const query = new SemanticQueryService(db, runId)
  const atoms = query.findAtoms(unitRef)
  const symbolAnalysis = query.getSymbolAnalysis(node.id)
  // code-spider-ab9
  recordIngestedNodes(db, runId, [node.key])

  if (ctx.json) {
    const output = ctx.flags['with-status'] === true
      ? { atoms, symbolAnalysis, indexRun: Navigator.describeQueryRun(db, runId, fallbackFrom) }
      : atoms
    console.log(JSON.stringify(output, null, 2))
    return
  }

  console.log(`Atoms in ${unitRef}`)
  console.log(`  ${describeSymbolAnalysis(symbolAnalysis)}`)
  console.log()

  if (atoms.length === 0) {
    return
  }

  for (const atom of atoms) {
    const line = atom.anchorLine !== null ? atom.anchorLine + 1 : '?'
    const column = atom.anchorColumn !== null ? atom.anchorColumn + 1 : '?'
    const container = atom.containerName ? `  in ${atom.containerName}` : ''
    const flags = [
      atom.heuristic ? '[heuristic]' : null,
      atom.lowSignal ? '[low-signal]' : null,
    ].filter(flag => flag !== null).join('  ')
    const suffix = flags ? `  ${flags}` : ''
    console.log(`  ${String(line).padStart(4)}:${String(column).padEnd(4)}  ${atom.kind.padEnd(12)}  ${atom.name}${container}${suffix}`)
  }
}
