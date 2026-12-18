import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { loadUserConfigSection } from '../adapters/filesystem'
import { debugLog } from '../utils/debug'
import { scanExternalSpecifiers, type ImportRecord } from './import-edges'

export async function scanExternalCallers(repoRoot: string, unitPaths: string[]): Promise<ImportRecord[]> {
  const patterns = loadUserConfigSection(repoRoot, 'intelligence')['external-entrypoints'] ?? []
  if (patterns.length === 0) return []

  const root = realpathSync(repoRoot)
  const callers = new Set<string>()
  for (const pattern of patterns) {
    const glob = pattern.startsWith('~/') ? resolve(homedir(), pattern.slice(2)) : pattern
    try {
      for await (const file of new Bun.Glob(glob).scan({ cwd: root, absolute: true, onlyFiles: true, dot: true })) {
        try {
          const path = realpathSync(file)
          const relPath = relative(root, path)
          if ((isAbsolute(relPath) || relPath.startsWith(`..${sep}`)) && statSync(path).isFile()) callers.add(path)
        } catch (err) {
          debugLog('external-callers', `cannot resolve ${file}`, err)
        }
      }
    } catch (err) {
      debugLog('external-callers', `cannot scan pattern ${pattern}`, err)
    }
  }

  const units = new Map(unitPaths.map(path => [resolve(root, path), path]))
  if (root !== repoRoot) for (const path of unitPaths) units.set(resolve(repoRoot, path), path)
  const records: ImportRecord[] = []
  for (const fromPath of [...callers].sort()) {
    try {
      const targets = new Map<string, number>()
      for (const { candidates, confidence } of await scanExternalSpecifiers(fromPath)) {
        for (const candidate of candidates) {
          const toPath = units.get(candidate)
          if (toPath === undefined) continue
          targets.set(toPath, Math.max(targets.get(toPath) ?? 0, confidence))
          break
        }
      }
      for (const [toPath, confidence] of targets) records.push({ fromPath, toPath, confidence })
    } catch (err) {
      debugLog('external-callers', `cannot read ${fromPath}`, err)
    }
  }
  return records
}
