import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { debugLog } from '../utils/debug'

export interface ReviewSnapshot {
  commit: string
  repository: string
  fingerprint: string
  clean: boolean
}

export interface ChangedPath {
  status: string
  path: string
  previousPath?: string
}

function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', ['--literal-pathspecs', '-C', repoRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 64 * 1024 * 1024,
  })
}

export function resolveReviewCommit(repoRoot: string, ref: string): string {
  return git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim()
}

function untrackedPaths(repoRoot: string): string[] {
  // The index creates this cache helper in otherwise clean checkouts.
  return git(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0').filter(path => path !== '' && path !== '.code-spider/.gitignore')
}

function hashFile(path: string, buffer: Buffer): Buffer {
  const fd = openSync(path, 'r')
  const hash = createHash('sha256')
  try {
    let bytes: number
    while ((bytes = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, bytes))
    return hash.digest()
  } finally {
    closeSync(fd)
  }
}

export function captureReviewSnapshot(repoRoot: string): ReviewSnapshot | null {
  try {
    const commit = resolveReviewCommit(repoRoot, 'HEAD')
    const repository = git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()
    const tracked = git(repoRoot, ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', commit, '--'])
      .split('\0').filter(Boolean)
    const untracked = untrackedPaths(repoRoot)
    const paths = [...new Set([...tracked, ...untracked])].sort()
    const hash = createHash('sha256').update(commit)
    const buffer = Buffer.allocUnsafe(64 * 1024)
    for (const path of paths) {
      const fullPath = resolve(repoRoot, path)
      const stat = lstatSync(fullPath, { throwIfNoEntry: false })
      hash.update(JSON.stringify([path, stat?.mode ?? null]))
      if (stat?.isFile()) hash.update(hashFile(fullPath, buffer))
      if (stat?.isSymbolicLink()) hash.update(createHash('sha256').update(readlinkSync(fullPath)).digest())
    }
    // Config affects analysis even when it is ignored by Git.
    const config = resolve(repoRoot, '.code-spider', 'config.yaml')
    const configStat = lstatSync(config, { throwIfNoEntry: false })
    if (configStat?.isFile()) hash.update(hashFile(config, buffer))

    return { commit, repository, fingerprint: hash.digest('hex'), clean: paths.length === 0 }
  } catch (err) {
    debugLog('review', 'could not capture Git snapshot', err)
    return null
  }
}

export function reviewChangedPaths(repoRoot: string, base: string): ChangedPath[] {
  const fields = git(repoRoot, ['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', base, '--'])
    .split('\0')
  const changes: ChangedPath[] = []
  for (let i = 0; i < fields.length;) {
    const status = fields[i++]
    const path = fields[i++]
    if (!status || !path) break
    if (status.startsWith('R') || status.startsWith('C')) {
      const destination = fields[i++]
      if (destination) changes.push({ status, path: destination, previousPath: path })
    } else {
      changes.push({ status, path })
    }
  }
  const known = new Set(changes.map(change => change.path))
  for (const path of untrackedPaths(repoRoot)) {
    if (!known.has(path)) changes.push({ status: '?', path })
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path))
}

export function readReviewSource(repoRoot: string, path: string, commit?: string): string | null {
  try {
    if (commit !== undefined) return git(repoRoot, ['show', `${commit}:${path}`])
    const fullPath = resolve(repoRoot, path)
    if (!lstatSync(fullPath).isFile()) return null
    const source = realpathSync(fullPath)
    const local = relative(realpathSync(repoRoot), source)
    if (isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)) return null
    return readFileSync(source, 'utf8')
  } catch {
    return null
  }
}

export function reviewChangedLines(repoRoot: string, base: string, change: ChangedPath): Array<{
  before: [number, number]
  after: [number, number]
}> {
  if (change.status === '?') return [{ before: [0, 0], after: [1, Number.POSITIVE_INFINITY] }]
  const patch = git(repoRoot, [
    'diff', '--unified=0', '--find-renames', '--no-color', '--no-ext-diff', '--no-textconv', base, '--',
    ...(change.previousPath === undefined ? [change.path] : [change.previousPath, change.path]),
  ])
  return [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(match => ({
    before: [Number(match[1]), Number(match[2] ?? 1)],
    after: [Number(match[3]), Number(match[4] ?? 1)],
  }))
}

export function readReviewPatch(repoRoot: string, base: string, paths: string[]): string {
  if (paths.length === 0) return ''
  return git(repoRoot, ['diff', '--unified=3', '--find-renames', '--no-color', '--no-ext-diff', '--no-textconv', base, '--', ...paths])
}
