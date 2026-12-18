import { execFile } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

interface Runner {
  files: Bun.Glob[]
  command: string[]
}

export interface ReviewTestResult {
  paths: string[]
  status: 'passed' | 'failed' | 'skipped' | 'blocked'
  details?: string
}

function loadRunners(repoRoot: string): Runner[] {
  let source: string
  try {
    source = readFileSync(join(repoRoot, '.code-spider', 'config.yaml'), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const config = Bun.YAML.parse(source) as { review?: { 'test-runners'?: unknown } } | null
  const runners = config?.review?.['test-runners']
  if (runners === undefined) return []
  if (!Array.isArray(runners)) throw new Error('review.test-runners must be a list')
  return runners.map((entry, index) => {
    const { files, command } = (entry ?? {}) as { files?: unknown; command?: unknown }
    if (!Array.isArray(files) || files.length === 0 || !files.every(file => typeof file === 'string' && file !== '') ||
        !Array.isArray(command) || command.length === 0 || !command.every(arg => typeof arg === 'string' && arg !== '')) {
      throw new Error(`review.test-runners entry ${index + 1} needs files and command lists`)
    }
    return { files: files.map(file => new Bun.Glob(file)), command }
  })
}

function existsInWorktree(root: string, testPath: string): boolean {
  if (isAbsolute(testPath) || testPath.split('/').includes('..')) return false
  try {
    const path = realpathSync(join(root, testPath))
    const local = relative(root, path)
    return local !== '' && !isAbsolute(local) && !local.startsWith(`..${sep}`) && statSync(path).isFile()
  } catch {
    return false
  }
}

function runGroup(root: string, runner: Runner, paths: string[]): Promise<ReviewTestResult> {
  const [bin, ...args] = runner.command
  return new Promise(resolve => {
    execFile(bin!, [...args, ...paths.map(path => `./${path}`)], {
      cwd: root, timeout: 120_000, maxBuffer: 1024 * 1024, encoding: 'utf8',
    }, (err, stdout, stderr) => {
      const status = err === null ? 'passed' : typeof err.code === 'number' ? 'failed' : 'blocked'
      const output = [status === 'blocked' ? err?.message : undefined, stderr, stdout].filter(Boolean).join('\n').trim()
      resolve({ paths, status, ...(output ? { details: output.slice(-3000) } : {}) })
    })
  })
}

export async function runReviewTests(repoRoot: string, candidates: string[]): Promise<ReviewTestResult[]> {
  const paths = [...new Set(candidates)].sort()
  if (paths.length === 0) return []

  let runners: Runner[]
  try {
    runners = loadRunners(repoRoot)
  } catch (err) {
    return [{ paths, status: 'blocked', details: err instanceof Error ? err.message : String(err) }]
  }

  const root = realpathSync(repoRoot)
  const groups = new Map<Runner, string[]>()
  const results: ReviewTestResult[] = []
  for (const path of paths) {
    if (!existsInWorktree(root, path)) {
      results.push({ paths: [path], status: 'skipped', details: 'Test file is unavailable in the worktree' })
      continue
    }
    const runner = runners.find(candidate => candidate.files.some(glob => glob.match(path)))
    if (!runner) {
      results.push({ paths: [path], status: 'skipped', details: 'No configured runner matches this test' })
      continue
    }
    const group = groups.get(runner) ?? []
    group.push(path)
    groups.set(runner, group)
  }
  for (const [runner, tests] of groups) results.push(await runGroup(root, runner, tests))
  return results
}
