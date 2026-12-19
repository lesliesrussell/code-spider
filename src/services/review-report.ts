import type { reviewChanges } from './review'
import type { ReviewTestResult } from './review-tests'
import type { BehavioralReview } from './review-behavior'
import type { loadReviewContext } from './review-context'

type Review = ReturnType<typeof reviewChanges>

export function findingComparisonMessage(reason: string | null): string {
  switch (reason) {
    case 'base-not-scanned': return 'The clean base has no matching full intelligence scan.'
    case 'worktree-not-scanned': return 'The worktree has no matching full intelligence scan.'
    case 'different-semantic-coverage': return 'The base and worktree have different semantic coverage.'
    default: return 'A finding comparison is unavailable.'
  }
}

function inline(value: string): string {
  return value.replace(/[\r\n]/g, ' ').slice(0, 300)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/@/g, '@\u200b').replace(/[\\`*_{}\[\]()#!|~]/g, '\\$&')
}

export function renderReviewMarkdown(review: Review, sourceUrl?: URL, testResults?: ReviewTestResult[],
  evaluation?: { context: ReturnType<typeof loadReviewContext>; behavior: BehavioralReview }): string {
  const lines = [
    '# Code Spider review', '',
    `Base ${review.base.commit.slice(0, 12)} · Head ${review.worktree.head.slice(0, 12)} · ${review.files.length} changed ${review.files.length === 1 ? 'file' : 'files'}`,
  ]
  const sourceLink = (path: string, line?: number | null, column?: number | null): string => {
    const position = line == null ? '' : `:${line}${column == null ? '' : `:${column}`}`
    const label = `${inline(path)}${position}`
    if (sourceUrl === undefined || path.startsWith('/') || path.split('/').includes('..')) return label
    const url = new URL(sourceUrl)
    url.pathname = `${url.pathname.replace(/\/$/, '')}/${path.split('/').map(encodeURIComponent).join('/')}`
    url.hash = line == null ? '' : `L${line}`
    return `[${label}](<${url.href}>)`
  }
  const section = <T>(title: string, entries: T[], format: (entry: T) => string): void => {
    lines.push('', `## ${title}`)
    if (entries.length === 0) {
      lines.push('', 'None reported.')
      return
    }
    lines.push('', ...entries.slice(0, 10).map(entry => `- ${format(entry)}`))
    if (entries.length > 10) lines.push(`- ${entries.length - 10} more`)
  }

  const findings = review.findings
  if (findings.status === 'compared') {
    section(`New findings (${findings.introduced.length})`, findings.introduced, finding => {
      const location = finding.locations[0]
      const path = location === undefined ? '' : ` — ${inline(location.path)}${location.line === undefined ? '' : `:${location.line}`}`
      return `**${finding.severity}** · ${inline(finding.title)}${path}`
    })
  } else {
    lines.push('', '## New findings', '', `Comparison unavailable. ${findingComparisonMessage(findings.reason)}`)
  }

  const exportChanges = review.files.filter(file => file.exports && (file.exports.removed.length > 0 || file.exports.added.length > 0))
  if (exportChanges.length > 0) {
    section('Export changes', exportChanges, file => {
      const removed = file.exports?.removed ?? []
      const added = file.exports?.added ?? []
      const parts = []
      if (removed.length > 0) parts.push(`removed ${inline(removed.join(', '))}`)
      if (added.length > 0) parts.push(`added ${inline(added.join(', '))}`)
      return `${inline(file.path)} · ${parts.join(' · ')}`
    })
  }
  section('Unchanged callers', review.callers, caller => {
    const precision = caller.precision === 'reference' ? '' : ' (enclosing symbol)'
    return `${sourceLink(caller.path, caller.line, caller.column)} → ${inline(caller.symbol)} in ${inline(caller.targetPath)}${precision}`
  })
  if (review.importers.length > 0) {
    section('Unchanged file-level importers', review.importers, importer =>
      `${inline(importer.path)} → ${inline(importer.targetPath)}${importer.confidence < 1 ? ' (lower confidence)' : ''}`)
  }
  section('Related tests', review.tests, test =>
    `${test.changed ? inline(test.path) : sourceLink(test.path)} covers ${inline(test.subject)}${test.confidence < 1 ? ' (inferred)' : ''}`)
  if (testResults !== undefined) {
    section('Test results', testResults, result => {
      const details = result.status !== 'passed' && result.details ? ` · ${inline(result.details)}` : ''
      return `**${result.status}** · ${inline(result.paths.join(', '))}${details}`
    })
  }
  if (evaluation) {
    const { context, behavior } = evaluation
    if (context.rules.length > 0) section('Repository guidance', context.rules, rule =>
      `${sourceLink(rule.path)} · ${rule.files.length} changed ${rule.files.length === 1 ? 'file' : 'files'}`)
    if (context.issues.length > 0) {
      lines.push('', '## Linked Beads issues', '')
      for (const issue of context.issues) {
        lines.push(`- ${inline(issue.id)} · ${issue.available ? inline(issue.title) : 'issue data unavailable'}`)
        for (const criterion of issue.criteria) {
          const result = behavior.criteria.find(item => item.id === criterion.id)
          lines.push(`  - **${result?.status ?? 'unclear'}** · ${inline(criterion.text)}${result ? ` · ${inline(result.reason)}` : ''}`)
          if (result?.evidence) lines.push(`    ${sourceLink(result.evidence.path, result.evidence.line)} · ${inline(result.evidence.quote)}`)
        }
      }
    }
    if (behavior.status === 'completed') {
      section(`Behavioral review (${inline(behavior.model ?? '')})`, behavior.findings, finding => {
        const summary = `${sourceLink(finding.evidence.path, finding.evidence.line)} · **${inline(finding.title)}** · ${inline(finding.summary)}`
        if (!finding.suggestion) return summary
        const { startLine, endLine, replacement } = finding.suggestion
        if (replacement.length === 0) return `${summary} · Suggested deletion of lines ${startLine}–${endLine}`
        const fence = '`'.repeat(Math.max(3, ...[...replacement.matchAll(/`+/g)].map(match => match[0].length + 1)))
        return [summary, '', `  Suggested replacement on lines ${startLine}–${endLine}`, `  ${fence}`,
          ...replacement.split('\n').map(line => `  ${line}`), `  ${fence}`].join('\n')
      })
      if (context.patchTruncated) lines.push('', 'Model context used a truncated diff.')
    } else if (behavior.status === 'unavailable') {
      lines.push('', '## Behavioral review', '', inline(behavior.note ?? 'Model analysis unavailable.'))
    }
  }

  lines.push('', '## Coverage', '')
  for (const [label, snapshot, side] of [['Base', review.base, 'before'], ['Head', review.worktree, 'after']] as const) {
    const run = snapshot.indexRun
    if (run === null) {
      lines.push(`- ${label}: no matching index.`)
      continue
    }
    const analyses = review.files.flatMap(file => file[side] === null ? [] : [file[side]])
    const incomplete = analyses.flatMap(analysis => analysis.symbols).filter(symbol => symbol.references.status !== 'completed').length
    const withoutSemantic = analyses.filter(analysis => analysis.analysis.status !== 'parsed' && analysis.analysis.status !== 'empty').length
    const details = []
    if (run.semantic === 0) details.push('semantic analysis unavailable')
    if (withoutSemantic > 0) details.push(`${withoutSemantic} changed ${withoutSemantic === 1 ? 'file' : 'files'} without confirmed semantic analysis`)
    if (incomplete > 0) details.push(`${incomplete} changed ${incomplete === 1 ? 'symbol' : 'symbols'} with incomplete reference coverage`)
    lines.push(`- ${label}: index #${run.id}${details.length === 0 ? '' : ` · ${details.join(' · ')}`}.`)
  }
  return lines.join('\n') + '\n'
}
