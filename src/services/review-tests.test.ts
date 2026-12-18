import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanupTempDirs, makeTempRepo } from '../test-helpers'
import { runReviewTests } from './review-tests'

afterEach(cleanupTempDirs)

test('runs configured impacted tests and distinguishes failures, missing runners, and skipped files', async () => {
  const root = makeTempRepo('review-test-runners')
  mkdirSync(join(root, '.code-spider'))
  writeFileSync(join(root, '.code-spider', 'config.yaml'), [
    'review:',
    '  test-runners:',
    '    - files: ["pass *.test.ts"]',
    '      command: [bun, test]',
    '    - files: ["fail.test.ts"]',
    '      command: [bun, test]',
    '    - files: ["blocked.test.ts"]',
    '      command: [./missing-runner]',
  ].join('\n'))
  writeFileSync(join(root, 'pass test.test.ts'), "import { test, expect } from 'bun:test'; test('passes', () => expect(1).toBe(1))")
  writeFileSync(join(root, 'fail.test.ts'), "import { test, expect } from 'bun:test'; test('fails', () => expect(1).toBe(2))")
  writeFileSync(join(root, 'blocked.test.ts'), '')
  writeFileSync(join(root, 'unconfigured.test.ts'), '')

  const result = await runReviewTests(root, [
    'pass test.test.ts', 'pass test.test.ts', 'fail.test.ts', 'blocked.test.ts', 'unconfigured.test.ts', 'deleted.test.ts',
  ])
  expect(result).toHaveLength(5)
  expect(result).toEqual(expect.arrayContaining([
    expect.objectContaining({ paths: ['pass test.test.ts'], status: 'passed' }),
    expect.objectContaining({ paths: ['fail.test.ts'], status: 'failed', details: expect.stringContaining('fails') }),
    expect.objectContaining({ paths: ['blocked.test.ts'], status: 'blocked' }),
    expect.objectContaining({ paths: ['unconfigured.test.ts'], status: 'skipped', details: expect.stringContaining('No configured runner') }),
    expect.objectContaining({ paths: ['deleted.test.ts'], status: 'skipped', details: expect.stringContaining('unavailable') }),
  ]))
})
