import type { CliContext } from '../types'
import { openDb } from '../db/init'
import { reviewChanges } from '../services/review'
import { findingComparisonMessage, renderReviewMarkdown } from '../services/review-report'
import { runReviewTests } from '../services/review-tests'
import { buildThreadReport } from '../services/review-threads'
import { writeFileSync } from 'node:fs'

export default async function run(ctx: CliContext): Promise<void> {
  const base = ctx.flags['base'] ?? 'HEAD'
  const format = ctx.flags['format']
  const threadPath = ctx.flags['thread-data']
  const source = ctx.flags['source-url']
  const sourceUrl = typeof source === 'string' ? URL.parse(source) : null
  if (typeof base !== 'string' || ctx.args.length > 0 || (format !== undefined && format !== 'md') ||
      (threadPath !== undefined && typeof threadPath !== 'string') ||
      (source !== undefined && (format !== 'md' || sourceUrl?.protocol !== 'https:' || sourceUrl.username || sourceUrl.password))) {
    console.error('Usage: code-spider review [--base <ref>] [--run-tests] [--json | --format md [--source-url <https-url>]]')
    process.exit(1)
  }
  const db = openDb(ctx.dbPath)
  try {
    const review = db.transaction(() => reviewChanges(db, ctx.repoRoot, base))()
    if (typeof threadPath === 'string') writeFileSync(threadPath, JSON.stringify(buildThreadReport(review)))
    const testResults = ctx.flags['run-tests'] === true
      ? await runReviewTests(ctx.repoRoot, review.tests.map(test => test.path)) : undefined
    if (ctx.json) {
      console.log(JSON.stringify({ ...review, ...(testResults === undefined ? {} : { testResults }) }, null, 2))
      return
    }
    if (format === 'md') {
      console.log(renderReviewMarkdown(review, sourceUrl ?? undefined, testResults).trimEnd())
      return
    }

    const describeRun = (index: { id: number; commit: string } | null) =>
      index ? `index #${index.id} at ${index.commit.slice(0, 12)}` : 'no matching index'
    console.log(`Review against ${review.base.ref} (${review.base.commit.slice(0, 12)})`)
    console.log(`  Base: ${describeRun(review.base.indexRun)}`)
    console.log(`  Worktree: ${describeRun(review.worktree.indexRun)}`)
    if (review.worktree.indexRun === null && review.worktree.latestIndexRun !== null) {
      console.log(`  Latest index #${review.worktree.latestIndexRun.id} describes a different snapshot.`)
    }

    console.log(`\nChanged files (${review.files.length})`)
    for (const file of review.files) {
      const path = file.previousPath === undefined ? file.path : `${file.previousPath} → ${file.path}`
      console.log(`  ${file.status} ${path}`)
      if (file.exports?.removed.length) console.log(`    Removed exports: ${file.exports.removed.join(', ')}`)
      if (file.exports?.added.length) console.log(`    Added exports: ${file.exports.added.join(', ')}`)
      for (const [label, side] of [['Base', file.before], ['Worktree', file.after]] as const) {
        if (side === null) continue
        const names = side.symbols.map(symbol => symbol.name)
        const incomplete = side.symbols.filter(symbol => symbol.references.status !== 'completed').length
        console.log(`    ${label} symbol analysis: ${side.analysis.status}${names.length > 0 ? ` · ${names.join(', ')}` : ''}`)
        if (incomplete > 0) console.log(`    ${label}: incomplete reference coverage for ${incomplete} changed symbols`)
      }
    }

    console.log(`\nUnchanged callers (${review.callers.length})`)
    for (const caller of review.callers) {
      const location = caller.line === null ? caller.path : `${caller.path}:${caller.line}:${caller.column ?? '?'}`
      const precision = caller.precision === 'reference' ? '' : ' (enclosing symbol)'
      console.log(`  ${location} → ${caller.targetPath} · ${caller.symbol}${precision} [index #${caller.runId}]`)
    }
    if (review.importers.length > 0) {
      console.log(`\nUnchanged file-level importers (${review.importers.length})`)
      for (const importer of review.importers) console.log(`  ${importer.path} → ${importer.targetPath} [index #${importer.runId}]`)
    }
    console.log(`\nRelated tests (${review.tests.length})`)
    for (const test of review.tests) {
      console.log(`  ${test.path} covers ${test.subject}${test.confidence < 1 ? ' (inferred)' : ''}`)
    }
    if (testResults !== undefined) {
      console.log('\nTest results')
      for (const result of testResults) {
        console.log(`  ${result.status}: ${result.paths.join(', ')}`)
        if (result.status !== 'passed' && result.details) console.log(result.details)
      }
      if (testResults.length === 0) console.log('  No related tests to run.')
    }

    const findings = review.findings
    if (findings.status === 'unknown') {
      console.log(`\nFinding comparison unavailable. ${findingComparisonMessage(findings.reason)}`)
    } else {
      console.log(`\nFindings: ${findings.introduced.length} new, ${findings.existing.length} existing, ${findings.resolved.length} resolved`)
      for (const finding of findings.introduced) console.log(`  [${finding.severity}] ${finding.title}`)
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    // The MCP bridge translates process.exit to a tool error.
    process.exit(1)
  } finally {
    db.close()
  }
}
