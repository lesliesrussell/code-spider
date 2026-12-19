import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [output, ...models] = process.argv.slice(2)
if (!output || models.length === 0 || models.some(model => !/^[a-z0-9][\w./:-]*$/i.test(model))) {
  console.error('Usage: bun scripts/run-review-benchmark.ts <output-dir> <model> [<model> ...]')
  process.exit(1)
}

type Case = { id: string; remote: string; base: string; head: string; expected: string[]; directories?: string[] }
const root = resolve(import.meta.dir, '..')
const cases = await Bun.file(join(root, 'benchmarks/review/cases.json')).json() as Case[]
const work = mkdtempSync(join(tmpdir(), 'code-spider-review-benchmark-'))
const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })

try {
  const sources = new Map<string, Set<string>>()
  for (const entry of cases) {
    const revisions = sources.get(entry.remote) ?? new Set()
    revisions.add(entry.base).add(entry.head)
    sources.set(entry.remote, revisions)
  }
  const repositories = new Map<string, string>()
  for (const [remote, revisions] of sources) {
    const repository = join(work, `source-${repositories.size}`)
    mkdirSync(repository)
    git(repository, 'init', '--quiet', '--bare')
    git(repository, 'remote', 'add', 'origin', remote)
    const partial = cases.filter(entry => entry.remote === remote).every(entry => entry.directories?.length)
    if (partial) {
      git(repository, 'config', 'remote.origin.promisor', 'true')
      git(repository, 'config', 'remote.origin.partialclonefilter', 'blob:none')
    }
    git(repository, 'fetch', '--quiet', '--no-tags', '--depth=1', ...(partial ? ['--filter=blob:none'] : []), 'origin', ...revisions)
    repositories.set(remote, repository)
  }

  for (const model of models) {
    const dest = resolve(output, encodeURIComponent(model))
    mkdirSync(dest, { recursive: true })
    const manifest = []
    for (const entry of cases) {
      const repository = repositories.get(entry.remote)!
      const checkout = join(work, entry.id)
      const directories = entry.directories ?? []
      if (directories.length) {
        const changed = git(repository, 'diff', '--name-only', '--no-renames', '-z', entry.base, entry.head).split('\0')
        if (changed.some(path => path.includes('/') && !directories.some(dir => path.startsWith(dir + '/')))) {
          throw new Error(`${entry.id}: a changed file is outside the sparse checkout`)
        }
      }
      git(repository, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--quiet', '--no-checkout', '--detach', checkout, entry.head)
      if (directories.length) git(checkout, 'sparse-checkout', 'set', '--cone', ...directories)
      git(checkout, '-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--detach', entry.head)
      const start = performance.now()
      const response = Bun.spawnSync([process.execPath, join(root, 'src/index.ts'), 'review',
        '--repo', checkout, '--db', join(work, entry.id + '.db'), '--base', entry.base, '--model', model, '--json'],
        { stderr: 'inherit', maxBuffer: 16 * 1024 * 1024 })
      if (response.exitCode !== 0) throw new Error(`Review command failed for ${entry.id} with ${model}`)
      const report = JSON.parse(response.stdout.toString())
      const elapsedMs = Math.round(performance.now() - start)
      const filename = entry.id + '.json'
      await Bun.write(join(dest, filename), JSON.stringify({ ...report, elapsedMs }, null, 2) + '\n')
      manifest.push({ name: entry.id, report: filename, expected: entry.expected, verdicts: [] })
      console.log(`${model} ${entry.id} ${report.behavior.status} ${report.behavior.findings.length} findings ${elapsedMs} ms`)
      git(repository, 'worktree', 'remove', checkout)
    }
    await Bun.write(join(dest, 'manifest.template.json'), JSON.stringify(manifest, null, 2) + '\n')
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
