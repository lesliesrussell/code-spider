import type { LspSymbolSessionPool } from './adapters/lsp'
import type { AnalyzerCapability, AnalyzerKind } from './analyzer-registry'

export const LANGUAGE_PLUGIN_CAPABILITIES = [
  'symbols',
  'definitions',
  'references',
  'diagnostics',
  'health',
] as const

export type LanguagePluginCapability = typeof LANGUAGE_PLUGIN_CAPABILITIES[number]

export interface PluginPosition {
  line: number
  character: number
}

export interface PluginRange {
  start: PluginPosition
  end: PluginPosition
}

export type PluginSymbolSignal = 'low'

// code-spider-w8a
// Mirrors the shape plugins actually return at runtime (LspSymbol from the
// LSP adapter and the heuristic extractor): numeric LSP SymbolKind id plus a
// resolved kindName. The previous kind: string / kindId?: number fields were
// never constructed anywhere and made every plugin getSymbols a type error.
export interface PluginSymbol {
  name: string
  kind: number
  kindName: string
  containerName?: string
  range: PluginRange
  selectionRange?: PluginRange
  signal?: PluginSymbolSignal
  provenance?: 'semantic' | 'heuristic'
}

export interface PluginDefinition {
  name: string
  kind: string
  path: string
  range: PluginRange
  selectionRange?: PluginRange
  containerName?: string
  signature?: string
  provenance?: 'semantic' | 'heuristic'
}

export interface PluginReference {
  path: string
  range: PluginRange
}

export type PluginDiagnosticSeverity = 1 | 2 | 3 | 4

export interface PluginDiagnostic {
  severity: PluginDiagnosticSeverity
  message: string
  range: PluginRange
  code?: string
}

export interface PluginHealth {
  available: boolean
  toolName: string
  version?: string
  details?: string
}

export interface PluginCapabilityStatus {
  supported: boolean
  available: boolean
  degraded?: boolean
  reason?: string
}

export interface PluginDetectionResult {
  supported: boolean
  confidence: number
  languageId?: string
  reason?: string
}

export interface PluginContext {
  symbolSessions?: LspSymbolSessionPool
  repoRoot: string
  filePath: string
  languageId: string
}

export interface DefinitionsQuery extends PluginContext {
  symbol: string
  position?: PluginPosition
}

export interface ReferencesQuery extends PluginContext {
  position: PluginPosition
}

export type SymbolAnalysisStatus = 'parsed' | 'empty' | 'heuristic' | 'uncertain' | 'failed' | 'unavailable'

export interface PluginResult<T> {
  symbolAnalysisStatus?: SymbolAnalysisStatus
  items: T[]
  degraded?: boolean
  degradationReason?: string
  pluginId: string
  mode?: string
  attempts: PluginExecutionAttempt[]
  error?: string
  // code-spider-7be
  // Machine-readable classification of `error`. 'no-symbols' marks a benign
  // empty result (file has no extractable symbols) as opposed to a real
  // analyzer failure — consumers must check this, never match error strings.
  errorKind?: 'no-symbols'
}

export interface PluginExecutionAttempt {
  analyzerId: string
  analyzerKind: 'lsp' | 'quality' | 'heuristic'
  status: 'success' | 'no_result' | 'unavailable' | 'unsupported' | 'error'
  durationMs: number
  errorMessage?: string
  metadata?: Record<string, unknown>
}

export interface PluginAnalyzerDescriptor {
  analyzerId: string
  kind: AnalyzerKind
  tool: string
  command: string[]
  capabilities: AnalyzerCapability[]
  priority: number
  available: boolean
  notes?: string
}

export interface LanguagePlugin {
  id: string
  displayName: string
  languageIds: string[]
  capabilities: readonly LanguagePluginCapability[]

  detect(repoRoot: string, filePath: string): PluginDetectionResult
  health(repoRoot: string): PluginHealth
  capabilityStatus(repoRoot: string): Record<LanguagePluginCapability, PluginCapabilityStatus>
  describeAnalyzers(repoRoot: string, languageId: string): PluginAnalyzerDescriptor[]

  getSymbols(ctx: PluginContext): Promise<PluginResult<PluginSymbol>>
  getDefinitions(query: DefinitionsQuery): Promise<PluginResult<PluginDefinition>>
  getReferences(query: ReferencesQuery): Promise<PluginResult<PluginReference>>
  getDiagnostics(ctx: PluginContext): Promise<PluginResult<PluginDiagnostic>>
}
