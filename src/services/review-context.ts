import { readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { BeadsAdapter } from '../adapters/beads'
import { readReviewPatch, readReviewSource } from '../adapters/review-git'
import type { reviewChanges } from './review'

type Review = ReturnType<typeof reviewChanges>
const MAX_DIFF_BYTES = 32_000
const MAX_RULE_BYTES = 12_000
const ISSUE_ID = /^[a-z][a-z0-9-]*-[a-z0-9]+(?:\.\d+)*$/i

export function linkedReviewIssues(description: string): string[] {
  const ids = new Set<string>()
  let fence: string | undefined
  for (const line of description.split(/\r?\n/)) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1]
    if (marker) {
      if (fence === marker) fence = undefined
      else if (fence === undefined) fence = marker
      continue
    }
    if (fence !== undefined) continue
    const id = /^\s*(?:[-*]\s+)?(?:closes|fixes|resolves|refs)\s+(`?[\w.-]+`?)/i.exec(line)?.[1]?.replaceAll('`', '')
    if (id && ISSUE_ID.test(id)) ids.add(id)
  }
  return [...ids].slice(0, 8)
}

function criteriaFrom(acceptance: string | undefined, description: string | undefined): string[] {
  const section = description?.match(/^#{1,6}\s+acceptance criteria\s*\r?\n([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/im)?.[1]
  const source = acceptance?.trim() || section?.trim() || ''
  const bullets = [...source.matchAll(/^\s*(?:[-*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.+)$/gm)]
  return (bullets.length ? bullets.map(item => item[1]!.trim()) : source ? [source] : [])
    .slice(0, 20).map(line => line.slice(0, 500))
}

export function loadReviewContext(repoRoot: string, review: Review, ids: string[], includePatch: boolean) {
  const root = realpathSync(repoRoot)
  const rules = new Map<string, { path: string; files: string[]; text: string; truncated: boolean }>()
  let ruleBudget = MAX_RULE_BYTES
  for (const { path } of review.files) {
    const ancestors = ['.']
    for (let dir = dirname(path); dir !== '.' && dir !== '/'; dir = dirname(dir)) ancestors.unshift(dir)
    for (const dir of ancestors) {
      const candidate = (dir === '.' ? 'AGENTS.md' : `${dir}/AGENTS.md`)
      const existing = rules.get(candidate)
      if (existing) {
        existing.files.push(path)
        continue
      }
      try {
        const fullPath = realpathSync(join(root, candidate))
        const local = relative(root, fullPath)
        if (isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)) continue
        const content = readFileSync(fullPath, 'utf8')
        const text = content.slice(0, Math.min(4_000, ruleBudget))
        ruleBudget -= text.length
        rules.set(candidate, { path: candidate, files: [path], text, truncated: content.length > text.length })
      } catch {
        // Most directories have no guide.
      }
    }
  }

  const requested = [...new Set(ids.filter(id => ISSUE_ID.test(id)))].slice(0, 8)
  const adapter = new BeadsAdapter(repoRoot)
  const known = new Map(adapter.showIssues(requested).map(issue => [issue.id, issue]))
  let criterionIndex = 0
  const issues = requested.map(id => {
    const issue = known.get(id)
    return issue === undefined ? { id, available: false as const, criteria: [] } : {
      id, available: true as const, title: issue.title.slice(0, 300),
      description: issue.description?.slice(0, 3_000),
      criteria: criteriaFrom(issue.acceptance_criteria, issue.description).map(text => ({ id: ++criterionIndex, text })),
    }
  })

  let patch = ''
  let patchTruncated = false
  if (includePatch) {
    for (const file of review.files) {
      if (patch.length >= MAX_DIFF_BYTES) {
        patchTruncated = true
        break
      }
      try {
        const chunk = file.status === '?'
          ? `\nUntracked file ${file.path}:\n${readReviewSource(repoRoot, file.path) ?? ''}`
          : readReviewPatch(repoRoot, review.base.commit, file.previousPath ? [file.previousPath, file.path] : [file.path])
        const section = chunk.slice(0, Math.min(MAX_DIFF_BYTES - patch.length, 8_000))
        if (section.length < chunk.length) patchTruncated = true
        patch += section
      } catch {
        patchTruncated = true
      }
    }
  }
  return { rules: [...rules.values()], issues, patch, patchTruncated }
}
