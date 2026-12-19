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

test('inline publisher deduplicates owned findings and marks cleared findings only on a comparable head', () => {
  const root = makeTempRepo('review-threads')
  const workflow = Bun.YAML.parse(readFileSync('.github/workflows/code-spider-review.yml', 'utf8')) as {
    jobs: { comment: { steps: Array<{ name?: string; run?: string }> } }
  }
  const script = workflow.jobs.comment.steps.find(step => step.name === 'Reconcile inline review threads')!.run!
  const artifact = join(root, 'advisory-review')
  mkdirSync(artifact)
  const reportPath = join(artifact, 'threads.json')
  const state = join(root, 'state.log')
  const previous = '1111111111111111'
  const fixed = '2222222222222222'
  const newFinding = '3333333333333333'
  const modelFinding = '4444444444444444'
  writeFileSync(join(root, 'gh'), `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('.head.sha')) console.log(process.env.MOCK_HEAD)
else if (args.includes('--paginate')) console.log(process.env.MOCK_THREADS)
else if (args.includes('--input')) appendFileSync(process.env.MOCK_STATE, JSON.stringify({
  method: args[2], endpoint: args[3], payload: JSON.parse(readFileSync(args[args.indexOf('--input') + 1], 'utf8')),
}) + '\\n')
`, { mode: 0o755 })

  const thread = (id: string, fingerprint: string, actor: string, base = 'abcdef') => ({
    isResolved: false, comments: { nodes: [{ fullDatabaseId: id, author: { login: actor }, body: `<!-- code-spider-finding:${fingerprint}:${base} -->` }] },
  })
  const list = [
    thread('11', previous, 'github-actions'),
    thread('4984550599', fixed, 'github-actions'),
    thread('13', fixed, 'reviewer'),
    thread('14', fixed, 'github-actions', '123abc'),
    {
      isResolved: false, comments: { nodes: [{ fullDatabaseId: '15', author: { login: 'github-actions' },
        body: '<!-- code-spider-behavior:5555555555555555:abcdef -->' }] },
    },
  ].map(item => JSON.stringify(item)).join('\n')
  const publish = (comparable: boolean, actualHead: string, withModel = false) => {
    writeFileSync(reportPath, JSON.stringify({
      comparable, base: 'abcdef', head: 'second', present: [previous, newFinding],
      candidates: [previous, newFinding].map(fingerprint => ({
        fingerprint, title: 'Layer violation', summary: 'Use the sanctioned dependency', path: 'src/main.ts', line: 4,
      })),
      ...(withModel ? {
        candidates: [],
        modelCandidates: [{ fingerprint: modelFinding, title: 'Reversed guard', summary: 'See @reviewer',
          path: 'src/main.ts', line: 4 }],
      } : {}),
    }))
    return Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', script], {
      env: {
        ...process.env, PATH: `${root}:${process.env.PATH}`, MOCK_STATE: state, MOCK_HEAD: actualHead,
        MOCK_THREADS: list, RUNNER_TEMP: root, GITHUB_REPOSITORY: 'example/code-spider',
        PR_NUMBER: '6', PR_HEAD: 'second', TMPDIR: root,
      },
    })
  }
  expect(publish(true, 'second').exitCode).toBe(0)
  const output = readFileSync(state, 'utf8').trim().split('\n')
  expect(JSON.parse(output[0]!).payload).toMatchObject({
    commit_id: 'second', event: 'COMMENT', comments: [
      { path: 'src/main.ts', line: 4, side: 'RIGHT', body: expect.stringContaining(newFinding) },
    ],
  })
  expect(output.slice(1).map(line => JSON.parse(line))).toEqual([expect.objectContaining({
    method: 'PATCH', endpoint: 'repos/example/code-spider/pulls/comments/4984550599',
    payload: expect.objectContaining({ body: expect.stringContaining('No longer reported') }),
  })])
  expect(publish(false, 'second').exitCode).toBe(0)
  expect(publish(true, 'third').exitCode).toBe(0)
  expect(readFileSync(state, 'utf8').trim().split('\n')).toEqual(output)
  expect(publish(false, 'second', true).exitCode).toBe(0)
  const withModel = readFileSync(state, 'utf8').trim().split('\n')
  expect(withModel).toHaveLength(output.length + 1)
  const modelComment = JSON.parse(withModel.at(-1)!).payload.comments[0]
  expect(modelComment.body).toContain(`<!-- code-spider-behavior:${modelFinding}:abcdef -->`)
  expect(modelComment.body).toContain('model-generated')
  expect(modelComment.body).not.toContain('@reviewer')
})

test('PR review requests dispatch only for open same-repository pull requests', () => {
  const root = makeTempRepo('review-request')
  const workflow = Bun.YAML.parse(readFileSync('.github/workflows/code-spider-review-request.yml', 'utf8')) as {
    jobs: { request: { steps: Array<{ run: string }> } }
  }
  writeFileSync(join(root, 'gh'), `#!/usr/bin/env bash
if [[ "$1" == api ]]; then
  printf '%s\\n' "$MOCK_PR"
else
  printf '%s\\n' "$*"
fi
`, { mode: 0o755 })

  const request = (state: string, repo: string) => {
    const result = Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', workflow.jobs.request.steps[0]!.run], {
      env: {
        ...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: 'example/code-spider',
        PR_NUMBER: '12', DEFAULT_BRANCH: 'main', MOCK_PR: JSON.stringify({ state, head: { repo: { full_name: repo } } }),
      },
    })
    expect(result.exitCode).toBe(0)
    return result.stdout.toString()
  }
  expect(request('open', 'example/code-spider')).toContain('workflow run code-spider-review.yml --repo example/code-spider --ref main -f pull_request=12')
  expect(request('closed', 'example/code-spider')).not.toContain('workflow run')
  expect(request('open', 'fork/code-spider')).not.toContain('workflow run')
})

test('opt-in review gate requires comparable results for the requested head and no new errors', () => {
  const root = makeTempRepo('review-gate')
  const workflow = Bun.YAML.parse(readFileSync('.github/workflows/code-spider-review.yml', 'utf8')) as {
    jobs: { gate: { steps: Array<{ run?: string }> } }
  }
  const artifact = join(root, 'advisory-review')
  mkdirSync(artifact)
  const script = workflow.jobs.gate.steps.find(step => step.run)!.run!
  const check = (head: string, comparable: boolean, blockingErrors: number) => {
    writeFileSync(join(artifact, 'threads.json'), JSON.stringify({ head, comparable, blockingErrors }))
    return Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', script], {
      env: { ...process.env, RUNNER_TEMP: root, EXPECTED_HEAD: 'head' },
    }).exitCode
  }
  expect(check('head', true, 0)).toBe(0)
  expect(check('stale', true, 0)).toBe(1)
  expect(check('head', false, 0)).toBe(1)
  expect(check('head', true, 1)).toBe(1)
})
