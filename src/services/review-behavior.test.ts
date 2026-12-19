import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../db/init'
import { cleanupTempDirs, makeTempRepo } from '../test-helpers'
import { analyzeReviewBehavior } from './review-behavior'
import { linkedReviewIssues, loadReviewContext } from './review-context'
import { reviewChanges } from './review'

afterEach(cleanupTempDirs)

test('extracts explicit Beads references and ignores examples in fenced code', () => {
  expect(linkedReviewIssues([
    'Mentions code-spider-aaa in prose',
    '- Fixes code-spider-bbb',
    '```',
    'Closes code-spider-ccc',
    '```',
    'Refs `code-spider-ddd.2`',
  ].join('\n'))).toEqual(['code-spider-bbb', 'code-spider-ddd.2'])
})

test('reviews a planted reversed guard and rejects fabricated anchors and patches outside changed lines', async () => {
  const root = makeTempRepo('behavior-review')
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'unrelated'))
  writeFileSync(join(root, 'AGENTS.md'), 'Use explicit guards.\n')
  writeFileSync(join(root, 'src/AGENTS.md'), 'Check inventory before decrementing it.\n')
  writeFileSync(join(root, 'unrelated/AGENTS.md'), 'Unrelated rules.\n')
  const source = join(root, 'src/inventory.ts')
  writeFileSync(source, 'export function buy(stock: number, count: number) {\n  if (stock < count) throw Error("low stock")\n  return stock - count\n}\n')
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
  git('init')
  git('add', '.')
  git('-c', 'user.name=Code Spider Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-m', 'Base')
  writeFileSync(source, 'export function buy(stock: number, count: number) {\n  if (stock > count) throw Error("low stock")\n  return stock - count\n}\n')
  const db = openDb(join(root, '.code-spider', 'index.db'))
  try {
    const review = reviewChanges(db, root, 'HEAD')
    const context = loadReviewContext(root, review, [], true)
    expect(context.rules.map(rule => rule.path).sort()).toEqual(['AGENTS.md', 'src/AGENTS.md'])
    context.issues.push({
      id: 'code-spider-demo', available: true, title: 'Guard purchase quantity', description: '',
      criteria: [{ id: 1, text: 'Reject purchases greater than available stock' }, { id: 2, text: 'Handle expiration' }],
    })
    const anchor = { path: 'src/inventory.ts', line: 2, quote: 'stock > count' }
    const analysis = await analyzeReviewBehavior(root, review, context, 'fixture', async (_model, _system, input) => {
      expect(JSON.parse(input).patch).toContain('+  if (stock > count)')
      return {
        findings: [
          { title: 'Reversed guard', summary: 'Rejects valid purchases and allows overselling', evidence: anchor,
            suggestion: { startLine: 2, endLine: 2, replacement: '  if (stock < count) throw Error("low stock")' } },
          { title: 'Fabricated', summary: 'Should be rejected', evidence: { ...anchor, quote: 'never in file' } },
          { title: 'Wrong patch range', summary: 'Keep finding but omit invalid fix', evidence: anchor,
            suggestion: { startLine: 1, endLine: 2, replacement: 'unrelated replacement' } },
        ],
        criteria: [
          { id: 1, status: 'missing', reason: 'The guard is reversed', evidence: anchor },
          { id: 2, status: 'addressed', reason: 'Missing evidence does not establish this' },
        ],
      }
    })
    expect(analysis.status).toBe('completed')
    expect(analysis.metrics).toMatchObject({
      requestMs: expect.any(Number), submittedFindings: 3, rejectedFindingEvidence: 1, rejectedFindingFormat: 0,
    })
    expect(analysis.findings).toHaveLength(2)
    expect(analysis.findings[0]?.suggestion).toMatchObject({ startLine: 2, original: '  if (stock > count) throw Error("low stock")' })
    expect(analysis.findings[1]?.suggestion).toBeUndefined()
    expect(analysis.criteria.map(item => item.status)).toEqual(['missing', 'unclear'])
    expect((await analyzeReviewBehavior(root, review, context)).criteria.map(item => item.status)).toEqual(['unclear', 'unclear'])
    const unavailable = await analyzeReviewBehavior(root, review, context, 'fixture', async () => {
      throw new Error('timed out')
    })
    expect(unavailable).toMatchObject({ status: 'unavailable', note: 'timed out', metrics: { requestMs: expect.any(Number) } })
    expect(unavailable.metrics?.submittedFindings).toBeUndefined()
  } finally {
    db.close()
  }
})
