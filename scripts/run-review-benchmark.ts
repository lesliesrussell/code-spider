import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
const indexed = args[0] === '--indexed'
const [output, ...models] = indexed ? args.slice(1) : args
if (!output || models.length === 0 || models.some(model => !/^[a-z0-9][\w./:-]*$/i.test(model))) {
  console.error('Usage: bun scripts/run-review-benchmark.ts [--indexed] <output-dir> <model> [<model> ...]')
  process.exit(1)
}

type Case = { id: string; remote: string; base: string; head: string; expected: string[]; directories?: string[]; indexedPaths?: string[] }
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
    const partial = cases.filter(entry => entry.remote === remote)
      .every(entry => (indexed && entry.indexedPaths?.length) || entry.directories?.length)
    if (partial) {
      git(repository, 'config', 'remote.origin.promisor', 'true')
      git(repository, 'config', 'remote.origin.partialclonefilter', 'blob:none')
    }
    git(repository, 'fetch', '--quiet', '--no-tags', '--depth=1', ...(partial ? ['--filter=blob:none'] : []), 'origin', ...revisions)
    repositories.set(remote, repository)
  }

  const checkouts = new Map<string, { head: string; db: string; indexMs?: number }>()
  for (const entry of cases) {
    const repository = repositories.get(entry.remote)!
    const directories = entry.directories ?? []
    const indexedPaths = indexed ? entry.indexedPaths ?? [] : []
    const changed = git(repository, 'diff', '--name-only', '--no-renames', '-z', entry.base, entry.head).split('\0').filter(Boolean)
    const checkout = (side: string, commit: string) => {
      const target = join(work, `${entry.id}-${side}`)
      git(repository, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--quiet', '--no-checkout', '--detach', target, commit)
      if (indexedPaths.length) git(target, 'sparse-checkout', 'set', '--no-cone', ...indexedPaths)
      else if (directories.length) git(target, 'sparse-checkout', 'set', '--cone', ...directories)
      git(target, '-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--detach', commit)
      if (changed.length && (indexedPaths.length || directories.length) &&
          git(target, '--literal-pathspecs', 'ls-files', '-t', '-z', '--', ...changed).split('\0')
            .some(file => file.startsWith('S '))) {
        throw new Error(`${entry.id}: a changed file is outside the sparse checkout`)
      }
      return target
    }
    const head = checkout('head', entry.head)
    const db = join(work, entry.id + '.db')
    if (indexed) {
      const base = checkout('base', entry.base)
      const started = performance.now()
      for (const path of [base, head]) {
        const result = Bun.spawnSync([process.execPath, join(root, 'src/index.ts'), 'index', path,
          '--db', db, '--semantic', '--jobs', '4', '--max-files', 'all'], { stdout: 'inherit', stderr: 'inherit' })
        if (result.exitCode !== 0) throw new Error(`Index command failed for ${path}`)
      }
      checkouts.set(entry.id, { head, db, indexMs: Math.round(performance.now() - started) })
    } else {
      checkouts.set(entry.id, { head, db })
    }
  }

  for (const model of models) {
    const dest = resolve(output, encodeURIComponent(model))
    mkdirSync(dest, { recursive: true })
    const manifest = []
    for (const entry of cases) {
      const { head, db, indexMs } = checkouts.get(entry.id)!
      const start = performance.now()
      const response = Bun.spawnSync([process.execPath, join(root, 'src/index.ts'), 'review',
        '--repo', head, '--db', db, '--base', entry.base, '--model', model, '--json'],
        { stderr: 'inherit', maxBuffer: 16 * 1024 * 1024 })
      if (response.exitCode !== 0) throw new Error(`Review command failed for ${entry.id} with ${model}`)
      const report = JSON.parse(response.stdout.toString())
      if (indexed && (!report.base.indexRun || !report.worktree.indexRun)) {
        throw new Error(`Review did not find both matching indexes for ${entry.id}`)
      }
      const elapsedMs = Math.round(performance.now() - start)
      const filename = entry.id + '.json'
      await Bun.write(join(dest, filename), JSON.stringify({ ...report, elapsedMs, indexMs }, null, 2) + '\n')
      manifest.push({ name: entry.id, report: filename, expected: entry.expected, verdicts: [] })
      console.log(`${model} ${entry.id} ${report.behavior.status} ${report.behavior.findings.length} findings ${elapsedMs} ms`)
    }
    await Bun.write(join(dest, 'manifest.template.json'), JSON.stringify(manifest, null, 2) + '\n')
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
