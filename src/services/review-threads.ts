import { createHash } from 'node:crypto'
import type { BehavioralReview } from './review-behavior'
import type { reviewChanges } from './review'

type Review = ReturnType<typeof reviewChanges>
type ThreadReview = Pick<Review, 'findings'> & {
  base: Pick<Review['base'], 'commit'>
  worktree: Pick<Review['worktree'], 'head'>
  files: Array<Pick<Review['files'][number], 'path' | 'changedLines'>>
}

export function buildThreadReport(review: ThreadReview, behavior?: BehavioralReview) {
  const { findings, files } = review
  const snapshot = { base: review.base.commit, head: review.worktree.head }
  const changes = new Map(files.map(file => [file.path, file.changedLines]))
  const behavioral = behavior?.status === 'completed' ? behavior.findings.flatMap(finding => {
    const { path, line, quote } = finding.evidence
    if (!changes.get(path)?.some(([start, count]) => line >= start && line < start + count)) return []
    const fingerprint = createHash('sha256').update(JSON.stringify([path, line, quote, finding.title])).digest('hex').slice(0, 16)
    return [{ fingerprint, path, line, title: finding.title, summary: finding.summary }]
  }) : []
  const modelCandidates = [...new Map(behavioral.map(item => [item.fingerprint, item])).values()].slice(0, 3)
  const modelReview = behavior && behavior.status !== 'not-requested' ? { modelStatus: behavior.status, modelCandidates } : {}
  if (findings.status !== 'compared') return { ...snapshot, comparable: false, ...modelReview }

  const candidates = findings.introduced.flatMap(finding => {
    if (finding.confidence !== 'high' || finding.severity === 'info') return []
    const location = finding.locations.find(({ path, line }) => line !== undefined &&
      changes.get(path)?.some(([start, count]) => count > 0 && line >= start && line < start + count))
    if (location?.line === undefined) return []
    return [{ fingerprint: finding.fingerprint, path: location.path, line: location.line,
      title: finding.title, summary: finding.summary }]
  })
  return {
    ...snapshot,
    comparable: true,
    blockingErrors: findings.introduced.filter(finding => finding.confidence === 'high' && finding.severity === 'error').length,
    present: [...findings.introduced, ...findings.existing].map(finding => finding.fingerprint),
    candidates: candidates.slice(0, 5),
    ...modelReview,
  }
}
