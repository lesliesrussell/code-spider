import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanupTempDirs, makeTempRepo } from '../test-helpers'

afterEach(cleanupTempDirs)

test('PR publisher creates one comment, updates it for a new head, and skips stale runs', () => {
  const root = makeTempRepo('review-comment')
  const workflow = Bun.YAML.parse(readFileSync('.github/workflows/code-spider-review.yml', 'utf8')) as {
    jobs: { comment: { steps: Array<{ name?: string; run?: string }> } }
  }
  const script = workflow.jobs.comment.steps.find(step => step.name === 'Upsert the review comment')!.run!
  const artifact = join(root, 'advisory-review')
  mkdirSync(artifact)
  const report = join(artifact, 'review.md')
  const state = join(root, 'state.json')
  writeFileSync(join(root, 'gh'), `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('--paginate')) {
  if (Bun.file(process.env.MOCK_STATE).size > 0) console.log('42')
} else if (args.some(arg => arg.endsWith('/pulls/6'))) {
  console.log(process.env.MOCK_HEAD)
} else {
  const path = args.find(arg => arg.startsWith('body=@')).slice(6)
  writeFileSync(process.env.MOCK_STATE, JSON.stringify({
    method: args[2], endpoint: args[3], body: readFileSync(path, 'utf8'),
  }))
}
`, { mode: 0o755 })
  const publish = (wanted: string, actual: string) => Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', script], {
    env: {
      ...process.env, PATH: `${root}:${process.env.PATH}`, MOCK_STATE: state, MOCK_HEAD: actual,
      RUNNER_TEMP: root, GITHUB_REPOSITORY: 'example/code-spider', GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_RUN_ID: '123', PR_NUMBER: '6', PR_HEAD: wanted, TMPDIR: root,
    },
  })
  const comment = () => JSON.parse(readFileSync(state, 'utf8'))
  writeFileSync(report, 'Unchanged caller: src/use.ts:10\n')
  expect(publish('first', 'first').exitCode).toBe(0)
  expect(comment()).toMatchObject({ method: 'POST', endpoint: 'repos/example/code-spider/issues/6/comments' })
  expect(comment().body).toContain('Unchanged caller: src/use.ts:10')
  expect(comment().body).toContain('Reviewed commit `first`')

  writeFileSync(report, 'No unchanged callers reported.\n')
  expect(publish('second', 'second').exitCode).toBe(0)
  expect(comment()).toMatchObject({ method: 'PATCH', endpoint: 'repos/example/code-spider/issues/comments/42' })
  expect(comment().body).toContain('Reviewed commit `second`')
  expect(comment().body).not.toContain('src/use.ts')

  writeFileSync(report, 'Stale feedback\n')
  expect(publish('first', 'second').exitCode).toBe(0)
  expect(comment().body).not.toContain('Stale feedback')
})
