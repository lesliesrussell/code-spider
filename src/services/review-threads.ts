import type { reviewChanges } from './review'

type Review = ReturnType<typeof reviewChanges>
type ThreadReview = Pick<Review, 'findings'> & {
  base: Pick<Review['base'], 'commit'>
  worktree: Pick<Review['worktree'], 'head'>
  files: Array<Pick<Review['files'][number], 'path' | 'changedLines'>>
}

export function buildThreadReport(review: ThreadReview) {
  const { findings, files } = review
  const snapshot = { base: review.base.commit, head: review.worktree.head }
  if (findings.status !== 'compared') return { ...snapshot, comparable: false }

  const changes = new Map(files.map(file => [file.path, file.changedLines]))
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
  }
}
