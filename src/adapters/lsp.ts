import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { relative } from 'node:path'
// code-spider-c6v
import { buildIgnoreRules, shouldIgnoreFile } from './filesystem'
// code-spider-bik
import { debugLog } from '../utils/debug'

// code-spider-gqd
// Byte-correct JSON-RPC frame parser shared by every LSP session. The LSP
// Content-Length header counts BYTES; the previous per-function string loops
// compared it against JS string length (UTF-16 code units), so any multibyte
// UTF-8 in server output sliced bodies short and corrupted every following
// frame. This parser accumulates a Buffer and only decodes complete bodies.
export class JsonRpcFrameParser {
  private buf: Buffer = Buffer.alloc(0)

  // Feed a stdout chunk; returns every complete, well-formed message it ends.
  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])
    const messages: unknown[] = []

    while (true) {
      const headerEnd = this.buf.indexOf('\r\n\r\n')
      if (headerEnd === -1) break

      const header = this.buf.subarray(0, headerEnd).toString('utf8')
      const lenMatch = /Content-Length:\s*(\d+)/i.exec(header)
      if (!lenMatch) {
        debugLog('lsp', 'JSON-RPC header without Content-Length, skipping')
        this.buf = this.buf.subarray(headerEnd + 4)
        continue
      }

      const len = parseInt(lenMatch[1]!, 10)
      const bodyStart = headerEnd + 4
      if (this.buf.length < bodyStart + len) break

      const body = this.buf.subarray(bodyStart, bodyStart + len).toString('utf8')
      this.buf = this.buf.subarray(bodyStart + len)

      try {
        messages.push(JSON.parse(body))
      } catch (err) {
        debugLog('lsp', 'malformed JSON-RPC body', err)
      }
    }

    return messages
  }
}

export interface LspSymbol {
  name: string
  kind: number
  kindName: string
  containerName?: string
  range: { start: { line: number; character: number }; end: { line: number; character: number } }
  selectionRange?: { start: { line: number; character: number }; end: { line: number; character: number } }
  signal?: 'low'
}

export interface LspDiagnostic {
  severity: 1 | 2 | 3 | 4
  code?: string
  message: string
  range: { start: { line: number; character: number }; end: { line: number; character: number } }
}

export interface LspResult {
  filePath: string
  symbols: LspSymbol[]
  diagnostics: LspDiagnostic[]
  error?: string
}

export interface LspLocation {
  uri: string
  range: { start: { line: number; character: number }; end: { line: number; character: number } }
}

type LspRange = LspSymbol['range']

const LSP_SYMBOL_KIND_NAMES: Record<number, string> = {
  1: 'File', 2: 'Module', 3: 'Namespace', 4: 'Package', 5: 'Class',
  6: 'Method', 7: 'Property', 8: 'Field', 9: 'Constructor', 10: 'Enum',
  11: 'Interface', 12: 'Function', 13: 'Variable', 14: 'Constant',
  15: 'String', 16: 'Number', 17: 'Boolean', 18: 'Array', 19: 'Object',
  20: 'Key', 21: 'Null', 22: 'EnumMember', 23: 'Struct', 24: 'Event',
  25: 'Operator', 26: 'TypeParameter',
}

const LOW_SIGNAL_IDENTIFIER_NAMES = new Set([
  'arg',
  'args',
  'ctx',
  'data',
  'detail',
  'entry',
  'item',
  'node',
  'options',
  'opts',
  'param',
  'params',
  'result',
  'results',
  'row',
  'rows',
  'value',
  'values',
])

const LOW_SIGNAL_IDENTIFIER_KINDS = new Set(['Constant', 'Field', 'Property', 'Variable'])

function fileUri(filePath: string): string {
  return `file://${filePath}`
}

function uriToPath(uri: string): string {
  return uri.startsWith('file://') ? uri.slice('file://'.length) : uri
}

// code-spider-c6v
export function collectWorkspaceFiles(repoRoot: string, extensions: string[]): string[] {
  const results: string[] = []
  const rules = buildIgnoreRules(repoRoot)

  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (rules.dirNames.has(entry.name)) continue
        visit(fullPath)
        continue
      }
      if (extensions.some(ext => entry.name.endsWith(ext))) {
        if (shouldIgnoreFile(relative(repoRoot, fullPath), rules)) continue
        results.push(fullPath)
      }
    }
  }

  visit(repoRoot)
  return results
}

function isPosition(value: unknown): value is { line: number; character: number } {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate['line'] === 'number' && typeof candidate['character'] === 'number'
}

function isRange(value: unknown): value is LspRange {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return isPosition(candidate['start']) && isPosition(candidate['end'])
}

function defaultRange(): LspRange {
  return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
}

export function classifySymbolSignal(name: string, kindName: string): 'low' | undefined {
  if (!name) return undefined
  if (/[().\[\]\s]/.test(name)) return 'low'
  if (LOW_SIGNAL_IDENTIFIER_KINDS.has(kindName) && LOW_SIGNAL_IDENTIFIER_NAMES.has(name)) return 'low'
  return undefined
}

function extractSymbolRange(raw: Record<string, unknown>): LspRange {
  if (isRange(raw['range'])) return raw['range']

  const location = raw['location']
  if (typeof location === 'object' && location !== null) {
    const locationRange = (location as Record<string, unknown>)['range']
    if (isRange(locationRange)) return locationRange
  }

  return defaultRange()
}

function extractSelectionRange(raw: Record<string, unknown>): LspRange | undefined {
  return isRange(raw['selectionRange']) ? raw['selectionRange'] : undefined
}

export function normalizeDocumentSymbolResult(result: unknown): LspSymbol[] {
  if (!Array.isArray(result)) return []

  const symbols: LspSymbol[] = []

  const visit = (entry: unknown, containerName?: string): void => {
    if (typeof entry !== 'object' || entry === null) return

    const raw = entry as Record<string, unknown>
    const name = typeof raw['name'] === 'string' ? raw['name'] : ''
    const kind = typeof raw['kind'] === 'number' ? raw['kind'] : 13
    const kindName = LSP_SYMBOL_KIND_NAMES[kind] ?? 'Variable'
    const range = extractSymbolRange(raw)
    symbols.push({
      name,
      kind,
      kindName,
      containerName: typeof raw['containerName'] === 'string' ? raw['containerName'] : containerName,
      range,
      selectionRange: extractSelectionRange(raw),
      signal: classifySymbolSignal(name, kindName),
    })

    const children = raw['children']
    if (Array.isArray(children)) {
      for (const child of children) visit(child, name)
    }
  }

  for (const entry of result) visit(entry)
  return symbols
}

function inferSelectionRange(
  range: LspRange,
  name: string,
  sourceText?: string,
): LspRange | undefined {
  if (!sourceText || !name) return undefined

  const lines = sourceText.split('\n')
  const line = lines[range.start.line]
  if (line === undefined) return undefined

  const searchStart = Math.max(0, range.start.character)
  const matchIndex = line.indexOf(name, searchStart)
  if (matchIndex === -1) return undefined

  return {
    start: { line: range.start.line, character: matchIndex },
    end: { line: range.start.line, character: matchIndex + name.length },
  }
}

export function applyInferredSelectionRanges(symbols: LspSymbol[], sourceText?: string): LspSymbol[] {
  return symbols.map(symbol => {
    if (symbol.selectionRange !== undefined) return symbol
    const inferred = inferSelectionRange(symbol.range, symbol.name, sourceText)
    return inferred ? { ...symbol, selectionRange: inferred } : symbol
  })
}

// code-spider-e3d
// Registry of live LSP child processes. Each session kills its own child on
// completion/timeout/error, but nothing covered the parent dying — Ctrl-C
// mid-enrichment orphaned every in-flight language server. A single set of
// exit hooks reaps survivors.
const liveProcs = new Set<ReturnType<typeof spawn>>()
let exitHooksInstalled = false

function reapLiveProcs(): void {
  for (const proc of liveProcs) {
    try { proc.kill() } catch { /* ignore */ }
  }
  liveProcs.clear()
}

// code-spider-e3d
export function trackProc(proc: ReturnType<typeof spawn>): void {
  liveProcs.add(proc)
  proc.on('close', () => { liveProcs.delete(proc) })

  if (!exitHooksInstalled) {
    exitHooksInstalled = true
    process.on('exit', reapLiveProcs)
    process.on('SIGINT', () => { reapLiveProcs(); process.exit(130) })
    process.on('SIGTERM', () => { reapLiveProcs(); process.exit(143) })
  }
}

// code-spider-e3d (exposed for tests)
export function liveLspProcessCount(): number {
  return liveProcs.size
}

// code-spider-zex
// One LSP stdio session: spawn → initialize handshake → capability-specific
// requests → cleanup. The four capability functions used to hand-roll this
// (~100 lines each, four near-copies); they are now thin configurations of
// this runner. Per-server/per-capability tuning (timeouts, idle-finish for
// notification-driven flows, whether the target file must be readable) lives
// in the options — that is the quirk surface for differing server behavior.
interface LspSessionContext<T> {
  send: (msg: object) => void
  finish: (result: T) => void
  scheduleIdleFinish: () => void
  targetText: string
}

interface LspSessionOptions<T> {
  command: string[]
  filePath: string
  repoRoot: string
  capabilities: object
  // Overall deadline. Default 10s → resolve null. Sessions that can return
  // partial results on deadline (diagnostics) provide onTimeout.
  timeoutMs?: number
  onTimeout?: () => T
  // Debounced completion for notification-driven flows: each
  // scheduleIdleFinish() call re-arms the timer; when it fires the session
  // finishes with idleResult().
  idleFinishMs?: number
  idleResult?: () => T
  // Fail fast (with cleanup) when the target file is unreadable. Sessions
  // that send target content via other means may skip the read.
  readTargetFile?: boolean
  onInitialized: (ctx: LspSessionContext<T>) => void
  onMessage: (
    msg: { id?: number; result?: unknown; error?: unknown; method?: string; params?: unknown },
    ctx: LspSessionContext<T>,
  ) => void
  onClose?: (initialized: boolean) => T | null
}

function runLspSession<T>(opts: LspSessionOptions<T>): Promise<T | null> {
  return new Promise((resolve) => {
    const [bin, ...args] = opts.command
    if (bin === undefined) { resolve(null); return }

    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'] })
      // code-spider-e3d
      trackProc(proc)
    } catch (err) {
      // code-spider-bik
      debugLog('lsp', `failed to spawn ${bin}`, err)
      resolve(null)
      return
    }

    const timeoutMs = opts.timeoutMs ?? 10000
    let completed = false
    let initialized = false
    let idleTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimers = (): void => {
      clearTimeout(overallTimer)
      if (idleTimer !== undefined) clearTimeout(idleTimer)
    }

    // Single exit path: clears timers, optionally says goodbye politely,
    // always kills, resolves exactly once.
    const complete = (result: T | null, shutdown: boolean): void => {
      if (completed) return
      completed = true
      clearTimers()
      if (shutdown) {
        send({ jsonrpc: '2.0', id: 3, method: 'shutdown', params: null })
        send({ jsonrpc: '2.0', method: 'exit', params: null })
      }
      try { proc.kill() } catch { /* ignore */ }
      resolve(result)
    }

    const overallTimer = setTimeout(() => {
      if (opts.onTimeout !== undefined) {
        complete(opts.onTimeout(), true)
      } else {
        // code-spider-bik
        debugLog('lsp', `request timed out after ${timeoutMs}ms: ${opts.filePath}`)
        complete(null, false)
      }
    }, timeoutMs)

    const send = (msg: object): void => {
      const body = JSON.stringify(msg)
      proc.stdin?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    }
    proc.stdin?.on('error', err => {
      debugLog('lsp', `server input closed: ${opts.filePath}`, err)
      complete(null, false)
    })

    let targetText = ''
    if (opts.readTargetFile !== false) {
      try {
        targetText = readFileSync(opts.filePath, 'utf8')
      } catch (err) {
        // code-spider-bik
        // Clean up the spawned server and pending timers on this early exit.
        debugLog('lsp', `failed to read ${opts.filePath}`, err)
        complete(null, false)
        return
      }
    }

    const ctx: LspSessionContext<T> = {
      send,
      finish: (result: T) => complete(result, true),
      scheduleIdleFinish: () => {
        if (opts.idleFinishMs === undefined || opts.idleResult === undefined) return
        if (idleTimer !== undefined) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => complete(opts.idleResult!(), true), opts.idleFinishMs)
      },
      targetText,
    }

    // code-spider-gqd
    const parser = new JsonRpcFrameParser()
    proc.stdout?.on('data', (chunk: Buffer) => {
      for (const parsed of parser.push(chunk)) {
        const msg = parsed as { id?: number; result?: unknown; error?: unknown; method?: string; params?: unknown }
        if (!initialized && msg.id === 1 && msg.result !== undefined) {
          initialized = true
          send({ jsonrpc: '2.0', method: 'initialized', params: {} })
          opts.onInitialized(ctx)
          continue
        }
        opts.onMessage(msg, ctx)
      }
    })

    proc.on('error', (err: Error) => {
      // code-spider-bik
      debugLog('lsp', `server process error: ${opts.filePath}`, err)
      complete(null, false)
    })
    proc.on('close', () => {
      if (completed) return
      completed = true
      clearTimers()
      resolve(opts.onClose !== undefined ? opts.onClose(initialized) : null)
    })

    send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        processId: process.pid,
        rootUri: fileUri(opts.repoRoot),
        capabilities: opts.capabilities,
        initializationOptions: {},
      },
    })
  })
}

// code-spider-zex
// Shared didOpen for the workspace files reference/definition sessions feed.
function sendWorkspaceDidOpens(
  send: (msg: object) => void,
  workspaceFiles: Array<{ path: string; text: string }>,
  languageId: string,
): void {
  for (const workspaceFile of workspaceFiles) {
    send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: {
      textDocument: {
        uri: fileUri(workspaceFile.path),
        languageId,
        version: 1,
        text: workspaceFile.text,
      },
    }})
  }
}

// code-spider-0pa
// Pooled reference sessions: one long-lived LSP process per
// (command, repoRoot), reused across many textDocument/references queries.
// Per-call spawning costs ~1s of server cold start per query, which forced
// the enricher's symbol-edge budget down to 50 queries; a warm session is
// ~ms per query. Sessions fail soft: a dead session removes itself from the
// pool and the caller falls back to the per-call path.
const REQUEST_TIMEOUT_MS = 10_000
const DIAGNOSTIC_TIMEOUT_MS = 4_000
const DIAGNOSTIC_IDLE_MS = 350

class PooledLspSession {
  private pending = new Map<number, (response: { result?: unknown; error?: unknown } | null) => void>()
  private nextId = 100
  private openedUris = new Set<string>()
  private diagnosticReports = new Map<string, { items: LspDiagnostic[]; receivedAt: number }>()
  private diagnosticWaiters = new Map<string, Set<() => void>>()
  private diagnosticsUnavailable = false
  private dead = false

  private constructor(
    private proc: ReturnType<typeof spawn>,
    private languageId: string,
    private captureDiagnostics: boolean,
  ) {}

  static open(
    command: string[], repoRoot: string, languageId: string,
    capabilities: object = { textDocument: { references: { dynamicRegistration: false } } },
    captureDiagnostics = false,
  ): Promise<PooledLspSession | null> {
    return new Promise(resolve => {
      const [bin, ...args] = command
      if (bin === undefined) {
        resolve(null)
        return
      }
      let proc: ReturnType<typeof spawn>
      try {
        proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'] })
        trackProc(proc)
      } catch (err) {
        debugLog('lsp-pool', `failed to spawn ${bin}`, err)
        resolve(null)
        return
      }
      const session = new PooledLspSession(proc, languageId, captureDiagnostics)
      let resolved = false
      const settle = (value: PooledLspSession | null): void => {
        if (resolved) return
        resolved = true
        clearTimeout(initTimer)
        if (value === null) session.close()
        resolve(value)
      }
      const initTimer = setTimeout(() => settle(null), REQUEST_TIMEOUT_MS)
      proc.stdin?.on('error', err => {
        debugLog('lsp-pool', 'server input closed', err)
        session.markDead()
        session.close()
        settle(null)
      })

      const parser = new JsonRpcFrameParser()
      proc.stdout?.on('data', (chunk: Buffer) => {
        for (const parsed of parser.push(chunk)) {
          const msg = parsed as { id?: number; result?: unknown; error?: unknown; method?: string; params?: unknown }
          if (!resolved && msg.id === 1 && msg.result !== undefined) {
            clearTimeout(initTimer)
            session.send({ jsonrpc: '2.0', method: 'initialized', params: {} })
            settle(session)
            continue
          }
          session.dispatch(msg)
        }
      })
      proc.on('error', (err: Error) => {
        debugLog('lsp-pool', 'pooled server process error', err)
        session.markDead()
        settle(null)
      })
      proc.on('close', () => {
        session.markDead()
        settle(null)
      })

      session.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          processId: process.pid,
          rootUri: fileUri(repoRoot),
          capabilities,
          initializationOptions: {},
        },
      })
    })
  }

  get alive(): boolean {
    return !this.dead
  }

  // didOpen is incremental: only files the server has not seen yet.
  ensureOpen(workspaceFiles: Array<{ path: string; text: string }>): void {
    for (const file of workspaceFiles) {
      const uri = fileUri(file.path)
      if (this.openedUris.has(uri)) continue
      this.openedUris.add(uri)
      this.send({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: { textDocument: { uri, languageId: this.languageId, version: 1, text: file.text } },
      })
    }
  }

  async references(filePath: string, position: { line: number; character: number }): Promise<LspLocation[] | null> {
    const response = await this.request('textDocument/references', {
      textDocument: { uri: fileUri(filePath) },
      position,
      context: { includeDeclaration: true },
    })
    return response === null ? null : Array.isArray(response.result) ? normalizeLocations(response.result) : []
  }

  diagnostics(filePath: string): Promise<LspDiagnostic[] | null> {
    if (this.dead || this.diagnosticsUnavailable) return Promise.resolve(null)
    const uri = fileUri(filePath)
    return new Promise(resolve => {
      const waiters = this.diagnosticWaiters.get(uri) ?? new Set<() => void>()
      let idle: ReturnType<typeof setTimeout> | undefined
      const complete = (items: LspDiagnostic[] | null): void => {
        clearTimeout(deadline)
        clearTimeout(idle)
        waiters.delete(onReport)
        if (waiters.size === 0) this.diagnosticWaiters.delete(uri)
        resolve(items)
      }
      const onReport = (): void => {
        if (this.dead) {
          complete(null)
          return
        }
        const report = this.diagnosticReports.get(uri)
        if (report === undefined) return
        clearTimeout(idle)
        const remaining = DIAGNOSTIC_IDLE_MS - (performance.now() - report.receivedAt)
        if (remaining <= 0) complete(report.items)
        else idle = setTimeout(() => complete(report.items), remaining)
      }
      const deadline = setTimeout(() => {
        // A provider that has never published should not add a full wait
        // before every standalone fallback. A late report restores pooling.
        this.diagnosticsUnavailable = this.diagnosticReports.size === 0
        complete(this.diagnosticReports.get(uri)?.items ?? null)
      }, DIAGNOSTIC_TIMEOUT_MS)
      waiters.add(onReport)
      this.diagnosticWaiters.set(uri, waiters)
      onReport()
    })
  }

  request(method: string, params: object): Promise<{ result?: unknown; error?: unknown } | null> {
    if (this.dead) return Promise.resolve(null)
    const id = this.nextId++
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve(null)
      }, REQUEST_TIMEOUT_MS)
      this.pending.set(id, response => {
        clearTimeout(timer)
        resolve(response)
      })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  close(): void {
    const wasAlive = this.alive
    this.markDead()
    if (wasAlive) {
      this.send({ jsonrpc: '2.0', id: 99_999, method: 'shutdown', params: null })
      this.send({ jsonrpc: '2.0', method: 'exit', params: null })
    }
    try {
      this.proc.kill()
    } catch {
      // already gone
    }
  }

  private send(msg: object): void {
    const body = JSON.stringify(msg)
    try {
      this.proc.stdin?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    } catch (err) {
      debugLog('lsp-pool', 'write to pooled server failed', err)
      this.markDead()
    }
  }

  private dispatch(msg: { id?: number; result?: unknown; error?: unknown; method?: string; params?: unknown }): void {
    if (this.captureDiagnostics && msg.method === 'textDocument/publishDiagnostics') {
      const report = msg.params as { uri?: string; diagnostics?: LspDiagnostic[] } | undefined
      if (report?.uri && this.openedUris.has(report.uri) && Array.isArray(report.diagnostics)) {
        this.diagnosticsUnavailable = false
        this.diagnosticReports.set(report.uri, { items: report.diagnostics, receivedAt: performance.now() })
        for (const notify of this.diagnosticWaiters.get(report.uri) ?? []) notify()
      }
      return
    }
    if (msg.id === undefined) return
    const resolver = this.pending.get(msg.id)
    if (resolver === undefined) return
    this.pending.delete(msg.id)
    resolver(msg)
  }

  private markDead(): void {
    this.dead = true
    for (const [, resolver] of this.pending) resolver(null)
    this.pending.clear()
    for (const waiters of this.diagnosticWaiters.values()) for (const notify of waiters) notify()
    this.diagnosticReports.clear()
  }
}

// Owned by a single enrichment pass. Concurrent workers share startup and
// close every server before reference resolution begins.
export class LspFileSessionPool {
  private readonly sessions = new Map<string, Promise<PooledLspSession | null>>()

  async getSymbols(command: string[], repoRoot: string, languageId: string, filePath: string): Promise<LspSymbol[] | null> {
    const session = await this.getSession(command, repoRoot, languageId)
    if (!session?.alive) return null

    const text = readFileSync(filePath, 'utf8')
    session.ensureOpen([{ path: filePath, text }])
    const response = await session.request('textDocument/documentSymbol', { textDocument: { uri: fileUri(filePath) } })
    if (response === null || response.error !== undefined ||
        (response.result !== null && !Array.isArray(response.result))) return null
    return applyInferredSelectionRanges(normalizeDocumentSymbolResult(response.result), text)
  }

  async getDiagnostics(command: string[], repoRoot: string, languageId: string, filePath: string): Promise<LspDiagnostic[] | null> {
    const session = await this.getSession(command, repoRoot, languageId)
    if (!session?.alive) return null
    session.ensureOpen([{ path: filePath, text: readFileSync(filePath, 'utf8') }])
    return session.diagnostics(filePath)
  }

  private getSession(command: string[], repoRoot: string, languageId: string): Promise<PooledLspSession | null> {
    const key = JSON.stringify([command, repoRoot, languageId])
    let connection = this.sessions.get(key)
    if (connection === undefined) {
      connection = PooledLspSession.open(command, repoRoot, languageId, {
        textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true }, publishDiagnostics: {} },
      }, true)
      this.sessions.set(key, connection)
    }
    return connection
  }

  async close(): Promise<void> {
    for (const session of await Promise.all(this.sessions.values())) session?.close()
    this.sessions.clear()
  }
}

function normalizeLocations(result: unknown[]): LspLocation[] {
  return result.flatMap(item => {
    const raw = item as Record<string, unknown>
    const locationUri = typeof raw['uri'] === 'string' ? raw['uri'] : undefined
    const range = raw['range'] as LspLocation['range'] | undefined
    if (!locationUri || !range) return []
    return [{ uri: locationUri, range }]
  })
}

// Pool keyed by command + repoRoot — one server per language per repo.
// 'failed' poisons a key so a server that cannot start is not respawned for
// every query of a run.
const referenceSessionPool = new Map<string, PooledLspSession | 'failed'>()

export function closeLspReferenceSessions(): void {
  for (const session of referenceSessionPool.values()) {
    if (session !== 'failed') session.close()
  }
  referenceSessionPool.clear()
}

async function pooledLspReferences(
  command: string[],
  repoRoot: string,
  languageId: string,
  filePath: string,
  position: { line: number; character: number },
  workspaceFiles: Array<{ path: string; text: string }>
): Promise<LspLocation[] | null> {
  const key = `${command.join(' ')}|${repoRoot}`
  let session = referenceSessionPool.get(key)
  if (session === 'failed') return null
  if (session === undefined || !session.alive) {
    const opened = await PooledLspSession.open(command, repoRoot, languageId)
    if (opened === null) {
      referenceSessionPool.set(key, 'failed')
      return null
    }
    session = opened
    referenceSessionPool.set(key, session)
  }
  session.ensureOpen(workspaceFiles)
  return session.references(filePath, position)
}

// Attempt real LSP communication via stdio JSON-RPC
async function tryRealLspDocumentSymbols(
  filePath: string,
  command: string[],
  languageId: string,
  repoRoot: string,
): Promise<LspSymbol[] | null> {
  // code-spider-zex
  const uri = fileUri(filePath)
  return runLspSession<LspSymbol[] | null>({
    command,
    filePath,
    repoRoot,
    capabilities: { textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true } } },
    onInitialized: ({ send, targetText }) => {
      send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: {
        textDocument: { uri, languageId, version: 1, text: targetText }
      }})
      send({ jsonrpc: '2.0', id: 2, method: 'textDocument/documentSymbol', params: {
        textDocument: { uri }
      }})
    },
    onMessage: (msg, { finish, targetText }) => {
      if (msg.id === 2) {
        if (msg.error !== undefined || (msg.result !== null && !Array.isArray(msg.result))) {
          finish(null)
        } else {
          finish(applyInferredSelectionRanges(normalizeDocumentSymbolResult(msg.result), targetText))
        }
      }
    },
  })
}

async function tryRealLspReferences(
  filePath: string,
  command: string[],
  languageId: string,
  position: { line: number; character: number },
  repoRoot: string,
  workspaceFiles: Array<{ path: string; text: string }>,
): Promise<LspLocation[] | null> {
  // code-spider-zex
  const uri = fileUri(filePath)
  return runLspSession<LspLocation[]>({
    command,
    filePath,
    repoRoot,
    capabilities: { textDocument: { references: { dynamicRegistration: false } } },
    onInitialized: ({ send }) => {
      sendWorkspaceDidOpens(send, workspaceFiles, languageId)
      send({ jsonrpc: '2.0', id: 2, method: 'textDocument/references', params: {
        textDocument: { uri },
        position,
        context: { includeDeclaration: true },
      }})
    },
    onMessage: (msg, { finish }) => {
      if (msg.id !== 2) return
      const result = Array.isArray(msg.result) ? msg.result : []
      finish(result.flatMap(item => {
        const raw = item as Record<string, unknown>
        const locationUri = typeof raw['uri'] === 'string' ? raw['uri'] : undefined
        const range = raw['range'] as LspLocation['range'] | undefined
        if (!locationUri || !range) return []
        return [{ uri: locationUri, range }]
      }))
    },
  })
}

async function tryRealLspDefinitions(
  filePath: string,
  command: string[],
  languageId: string,
  position: { line: number; character: number },
  repoRoot: string,
  workspaceFiles: Array<{ path: string; text: string }>,
): Promise<LspLocation[] | null> {
  // code-spider-zex
  const uri = fileUri(filePath)
  return runLspSession<LspLocation[]>({
    command,
    filePath,
    repoRoot,
    capabilities: { textDocument: { definition: { dynamicRegistration: false } } },
    // Target content arrives via workspaceFiles; no direct read needed.
    readTargetFile: false,
    onInitialized: ({ send }) => {
      sendWorkspaceDidOpens(send, workspaceFiles, languageId)
      send({ jsonrpc: '2.0', id: 2, method: 'textDocument/definition', params: {
        textDocument: { uri },
        position,
      }})
    },
    onMessage: (msg, { finish }) => {
      if (msg.id !== 2) return
      const rawResult = Array.isArray(msg.result) ? msg.result : (msg.result ? [msg.result] : [])
      finish(rawResult.flatMap(item => {
        const raw = item as Record<string, unknown>
        const locationUri = typeof raw['uri'] === 'string'
          ? raw['uri']
          : (typeof raw['targetUri'] === 'string' ? raw['targetUri'] : undefined)
        const range = isRange(raw['range'])
          ? raw['range']
          : (isRange(raw['targetSelectionRange']) ? raw['targetSelectionRange'] : undefined)
        if (!locationUri || !range) return []
        return [{ uri: locationUri, range }]
      }))
    },
  })
}

async function tryRealLspDiagnostics(
  filePath: string,
  command: string[],
  languageId: string,
  repoRoot: string,
): Promise<LspDiagnostic[] | null> {
  // code-spider-zex
  // Diagnostics are notification-driven: open the document, then collect
  // publishDiagnostics until the server goes quiet (idle finish) or the
  // overall deadline lands — partial results still count.
  const uri = fileUri(filePath)
  const diagnostics: LspDiagnostic[] = []
  return runLspSession<LspDiagnostic[]>({
    command,
    filePath,
    repoRoot,
    capabilities: { textDocument: { publishDiagnostics: {} } },
    timeoutMs: DIAGNOSTIC_TIMEOUT_MS,
    onTimeout: () => diagnostics,
    idleFinishMs: DIAGNOSTIC_IDLE_MS,
    idleResult: () => diagnostics,
    onInitialized: ({ send, targetText, scheduleIdleFinish }) => {
      send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: {
        textDocument: { uri, languageId, version: 1, text: targetText }
      }})
      scheduleIdleFinish()
    },
    onMessage: (msg, { scheduleIdleFinish }) => {
      if (msg.method !== 'textDocument/publishDiagnostics') return
      const params = msg.params as {
        uri?: string
        diagnostics?: LspDiagnostic[]
      } | undefined
      if (params?.uri === uri && Array.isArray(params.diagnostics)) {
        diagnostics.length = 0
        diagnostics.push(...params.diagnostics)
        scheduleIdleFinish()
      }
    },
    onClose: (initialized) => (initialized ? diagnostics : null),
  })
}

export class LspAdapter {
  async getSymbols(
    filePath: string,
    language: string,
    repoRoot = process.cwd(),
    commandOverride?: string[],
    allowHeuristicFallback = false,
    fileSessions?: LspFileSessionPool,
  ): Promise<LspResult> {
    const langLower = language.toLowerCase()
    const selectedCommand = commandOverride

    if (selectedCommand !== undefined) {
      try {
        const realSymbols = await fileSessions?.getSymbols(selectedCommand, repoRoot, langLower, filePath)
          ?? await tryRealLspDocumentSymbols(filePath, selectedCommand, langLower, repoRoot)
        if (realSymbols !== null) {
          return { filePath, symbols: realSymbols, diagnostics: [] }
        }
      } catch (err) {
        // code-spider-bik
        debugLog('lsp', `request failed, degrading: ${filePath}`, err)
        // fall through
      }
    }

    if (allowHeuristicFallback) {
      return { filePath, symbols: [], diagnostics: [], error: 'heuristic-mode' }
    }

    return { filePath, symbols: [], diagnostics: [], error: 'symbol-request-failed' }
  }

  async getReferences(
    filePath: string,
    language: string,
    position: { line: number; character: number },
    repoRoot = process.cwd(),
    commandOverride?: string[],
    workspaceFilePaths?: string[],
  ): Promise<{ locations: Array<LspLocation & { path: string }>; error?: string }> {
    const langLower = language.toLowerCase()
    const selectedCommand = commandOverride

    if (selectedCommand === undefined) {
      return { locations: [], error: 'no-references-provider' }
    }

    try {
      const workspacePaths = workspaceFilePaths ?? [filePath]
      const workspaceFiles = workspacePaths.flatMap(path => {
        try {
          return [{ path, text: readFileSync(path, 'utf8') }]
        } catch (err) {
          // code-spider-bik
          debugLog('lsp', `failed to read workspace file ${path}`, err)
          return []
        }
      })
      const ensuredTarget = workspaceFiles.some(file => file.path === filePath)
        ? workspaceFiles
        : [{ path: filePath, text: readFileSync(filePath, 'utf8') }, ...workspaceFiles]

      // code-spider-0pa
      // Pooled session first (one warm server per command+repo); a dead or
      // unopenable pool falls back to the original per-call spawn.
      let locations = await pooledLspReferences(
        selectedCommand,
        repoRoot,
        langLower,
        filePath,
        position,
        ensuredTarget,
      )
      if (locations === null) {
        locations = await tryRealLspReferences(
          filePath,
          selectedCommand,
          langLower,
          position,
          repoRoot,
          ensuredTarget,
        )
      }
      if (locations !== null) {
        return {
          locations: locations.map(location => ({
            ...location,
            path: uriToPath(location.uri),
          })),
        }
      }
    } catch (err) {
      // code-spider-bik
      debugLog('lsp', `request failed, degrading: ${filePath}`, err)
      // fall through
    }

    return { locations: [], error: 'no-references' }
  }

  async getDefinitions(
    filePath: string,
    language: string,
    position: { line: number; character: number },
    repoRoot = process.cwd(),
    commandOverride?: string[],
    workspaceFilePaths?: string[],
  ): Promise<{ locations: Array<LspLocation & { path: string }>; error?: string }> {
    const langLower = language.toLowerCase()
    const selectedCommand = commandOverride

    if (selectedCommand === undefined) {
      return { locations: [], error: 'no-definitions-provider' }
    }

    try {
      const workspacePaths = workspaceFilePaths ?? [filePath]
      const workspaceFiles = workspacePaths.flatMap(path => {
        try {
          return [{ path, text: readFileSync(path, 'utf8') }]
        } catch (err) {
          // code-spider-bik
          debugLog('lsp', `failed to read workspace file ${path}`, err)
          return []
        }
      })
      const ensuredTarget = workspaceFiles.some(file => file.path === filePath)
        ? workspaceFiles
        : [{ path: filePath, text: readFileSync(filePath, 'utf8') }, ...workspaceFiles]
      const locations = await tryRealLspDefinitions(
        filePath,
        selectedCommand,
        langLower,
        position,
        repoRoot,
        ensuredTarget,
      )
      if (locations !== null) {
        return {
          locations: locations.map(location => ({
            ...location,
            path: uriToPath(location.uri),
          })),
        }
      }
    } catch (err) {
      // code-spider-bik
      debugLog('lsp', `request failed, degrading: ${filePath}`, err)
      // fall through
    }

    return { locations: [], error: 'no-definitions' }
  }

  async getDiagnostics(
    filePath: string,
    language: string,
    repoRoot = process.cwd(),
    commandOverride?: string[],
    fileSessions?: LspFileSessionPool,
  ): Promise<{ diagnostics: LspDiagnostic[]; error?: string }> {
    const langLower = language.toLowerCase()
    const selectedCommand = commandOverride

    if (selectedCommand === undefined) {
      return { diagnostics: [], error: 'no-diagnostics-provider' }
    }

    try {
      const diagnostics = await fileSessions?.getDiagnostics(selectedCommand, repoRoot, langLower, filePath)
        ?? await tryRealLspDiagnostics(filePath, selectedCommand, langLower, repoRoot)
      if (diagnostics !== null) {
        return { diagnostics }
      }
    } catch (err) {
      // code-spider-bik
      debugLog('lsp', `request failed, degrading: ${filePath}`, err)
      // fall through
    }

    return { diagnostics: [], error: 'no-diagnostics' }
  }
}
