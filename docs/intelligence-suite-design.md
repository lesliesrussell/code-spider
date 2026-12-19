# Intelligence Analyzer Suite — Design

<!-- code-spider-qsb -->

Status: **implemented** (2026-06-04, ~23 beads; design accepted same day).
All four phases shipped, plus discovered work the design assumed existed:
unit-level import edge extraction (code-spider-89w), symbol_edges population
via pooled LSP sessions (code-spider-0pi, code-spider-0pa), tested-by edges
(code-spider-sgm), and symbol-level unused rules (code-spider-9cg). Two
deltas from the text below: finding ids are run-scoped
(`fnd_r<run>_<fingerprint>`) because fingerprints are stable across runs by
design and collided with a global primary key, and a sixth finding category
`suppressions` carries stale-suppression findings.
Origin: adapted from a Fallow-inspired "intelligence plugin" spec, rewritten to fit
code-spider's actual architecture. Fallow references: unused files/exports/deps,
circular dependencies, duplication modes, complexity hotspots, architecture issues,
structured CI/agent output.

## Decision: not a plugin

The original spec proposed a standalone plugin (`CodeSpiderPlugin` contract, its own
`IntelligenceGraph` IR, its own config file). Rejected. Code-spider already has:

- A graph IR: `nodes`/`edges` tables, 8 node kinds, 17 edge kinds (`src/types.ts`)
- An evidence model: `evidence` + `diagnostics` tables, evidence-per-claim as a core constraint
- An analyzer registry: `config/analyzers.yaml` (embedded in binary), kinds
  `structural | heuristic | semantic | quality`
- Services that already do partial intelligence work: risk scoring in
  `src/services/exporter.ts` (`getRiskAssessment`), flow inference in `FlowDetector`
- Config: `.code-spider/config.yaml`
- `--json` on every command

A parallel plugin contract and parallel IR would duplicate all of this for no gain.
Instead the five analysis families land as **new in-process analyzers + services**
over the existing SQLite graph, surfaced through a new `intelligence` command family.

## What's genuinely new

| Capability | Status today | Work |
|---|---|---|
| Cycle/SCC detection | none | Tarjan over `edges`; new findings |
| Entrypoints | not modeled | new node metadata + config + inference |
| Reachability/unused | ref chains exist, no solver | BFS from entrypoints, set-difference |
| Duplication | none | token-window hashing, 2 modes |
| Hotspot scoring | partial (`getRiskAssessment`) | fold in cycle membership, duplication, centrality |
| Architecture rules | heuristic only (`FlowDetector`) | declarative rules in config |
| Findings schema | none (diagnostics only) | new `findings` table, stable fingerprints |
| SARIF/markdown findings export | md/json node export only | Exporter formats |
| Edge confidence | not in schema | migration: `confidence REAL` on `edges` |

## Schema extensions

```sql
-- migration: edge confidence (default 1.0 = certain)
ALTER TABLE edges ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0;

CREATE TABLE findings (
  id TEXT PRIMARY KEY,            -- fnd_<ulid>
  run_id INTEGER NOT NULL REFERENCES runs(id),
  rule_id TEXT NOT NULL,          -- stable once released
  category TEXT NOT NULL,         -- reachability|cycles|duplication|hotspots|architecture
  severity TEXT NOT NULL,         -- info|warning|error
  confidence TEXT NOT NULL,       -- low|medium|high
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  fingerprint TEXT NOT NULL,      -- stable across runs; CI/agent tracking key
  node_key TEXT,                  -- primary node ref (kind:key)
  locations TEXT NOT NULL,        -- json [{path,line,column}]
  metrics TEXT,                   -- json {name:number}
  tags TEXT                       -- json [string]
);
CREATE INDEX idx_findings_fingerprint ON findings(fingerprint);
CREATE INDEX idx_findings_rule ON findings(run_id, rule_id);
```

Findings link to existing `evidence` rows (evidence-over-assertion constraint holds).
Fingerprint = hash(rule_id + normalized node path + structural anchor), stable across
line drift. Schema versions independently of the CLI.

Entrypoints: stored as node metadata (`entrypoint: true` on unit/atom nodes), sourced
from config first, framework inference later.

## Analyzer families

All five register in `analyzers.yaml` and follow the existing contract: declare name,
kind, languages, prerequisites; fail soft; record `analyzer_runs` telemetry.

### 1. Cycles (`kind: structural`) — Phase 1

Tarjan SCC over projections of `edges` (imports/depends-on at unit level; optionally
calls at atom level). No new extraction needed — pure graph algorithm.

Rules: `circular-dependency`, `package-cycle`, `cycle-risk-hotspot`.
Rank SCCs by size, fan-in/out centrality, churn of members. Ignore self-loops unless
configured.

### 2. Reachability (`kind: structural`) — Phase 2

BFS from entrypoint set across `imports`/`references`/`depends-on` edges with
confidence propagation (min along path; dynamic-import edges get confidence < 1).
Unreached = candidate findings, gated by confidence and suppression rules.

Rules: `unused-file`, `unused-export`, `unused-symbol`, `unused-dependency`,
`orphan-test`.

Depends on entrypoint modeling. v1: explicit globs in config. v2: inference providers
reusing `FlowDetector`'s route/CLI/queue pattern detection.

Honesty requirement: reflection, dynamic import, convention wiring → lower confidence,
never silent false positives. Missing symbol resolution lowers confidence, never aborts.

### 3. Duplication (`kind: quality`) — Phase 3

Token-stream normalization + windowed fingerprint hashing, merged into clone classes.

Modes: `strict` (exact tokens), `normalized` (whitespace/comments/literals normalized).
`semantic-lite` (identifier normalization) deferred until the first two prove out.

Rules: `duplicate-file`, `duplicate-region`, `clone-class`, `cross-package-duplication`.
Bounded by configurable `minTokens` window and memory budget.

### 4. Hotspots (upgrade existing Ranker/risk) — Phase 3

Not a new analyzer — extend `getRiskAssessment` signals (score, churn, edgeCount,
diagnosticCount) with: cycle membership, duplicate-region count, entrypoint centrality.
Configurable weights. Emits `hotspot`, `complexity-outlier`, `high-centrality-risk`
findings alongside the existing risk levels.

### 5. Architecture rules (`kind: quality`) — Phase 4

Declarative policies evaluated over edges:

- layer ordering (`app -> domain -> infra`, never reverse)
- path restrictions (`src/ui/**` may not import `src/db/**`)
- visibility (internal symbols must not leak through public modules)

Rules: `boundary-violation`, `layering-violation`, `forbidden-dependency`,
`private-api-leak`.

## Config

Extends `.code-spider/config.yaml` (no new config file):

```yaml
intelligence:
  entrypoints:
    - src/index.ts
  external-entrypoints:
    - "../dotfiles/**/*.sh"
    - "~/.zshrc"
  cycles:
    enabled: true
  reachability:
    dynamic-import-confidence: 0.5
  duplication:
    mode: normalized
    min-tokens: 40
  hotspots:
    weights: { complexity: 0.3, centrality: 0.2, churn: 0.2, duplication: 0.15, cycles: 0.15 }
  quality:
    min-loc: 100
  architecture:
    layers: [[app, domain, infra]]
    rules:
      - { from: "src/ui/**", to: "src/db/**", kind: forbid-import }
  suppressions:
    - { rule: unused-file, path: "src/legacy/**", expires: 2026-12-31, owner: platform, reason: migration fallback }
```

Suppressions are analyzable objects: expired or unmatched suppressions emit their own
`stale-suppression` finding.

`intelligence.external-entrypoints` accepts file paths and globs relative to
the indexed repository, absolute paths, and paths beginning with `~/`. Run
`index` to refresh external caller relationships. Code Spider reads matching
files outside the repository for literal JS/TS import paths and shell `source`
or `.` paths. Absolute shell paths can use `~/`, `$HOME/`, or `${HOME}/`
with normal shell quoting. Relative shell paths are resolved from the caller's
directory as a lower-confidence convention. Source files are never executed.
External callers appear under `related <unit> --kind external`, and supported
imports seed reachability. Only callers that reference an indexed file are
recorded as external nodes.

`intelligence scan --category quality` reports `large-file-without-functions`
when a source file exceeds `intelligence.quality.min-loc` and analysis finds
no function definitions. The rule uses indexed symbols and source heuristics
where available. Findings carry low confidence and include the indexed LOC.

## CLI surface

```
code-spider intelligence scan [--category <c>] [--format table|json|sarif|md]
code-spider intelligence cycles
code-spider intelligence unused
code-spider intelligence dupes
code-spider intelligence hotspots
code-spider intelligence arch
code-spider intelligence explain <finding-id>
code-spider review [--base <ref>] [--model <model>] [--issue <ids>] [--run-tests] [--json | --format md]
```

All honor global `--json`, `--repo`, `--db`. `explain` surfaces evidence rows for a
finding (existing evidence-over-assertion pattern).

Agent access = same JSON/SARIF output + `explain`; no separate agent API in v1.

## Review local changes

`code-spider review --base HEAD` compares the current Git worktree, including
untracked files, with `HEAD`. Pass a different commit or branch to review
against it. The review includes changed paths, detectable JS/TS export changes,
indexed symbols intersecting changed lines, unchanged callers, and related
tests. Exact LSP references are one-based; older indexes may only identify
the enclosing symbol. File-level importers are identified separately.

For graph context and finding comparisons, index and run a full intelligence
scan on the clean base and the worktree. To prepare a base without switching
branches in the working checkout, use a detached Git worktree for that commit
and point both runs at the same absolute `--db` path. Use `index --semantic`
for caller and symbol coverage. A scan against a different worktree state or a
category-only scan does not qualify as a full comparison. Comparisons report
introduced, existing, and resolved finding fingerprints, or an unknown status
if either scan is missing or the runs disagree on whether semantic analysis is
available. The snapshot covers Git-visible changes and local Code Spider
configuration. Other Git-ignored files and external inputs are outside that
snapshot.

The repository's **Code Spider review** GitHub Actions workflow compares a
pull request's head with its merge base and publishes a Markdown report in
the run summary. New findings are listed alongside impacted callers and tests.
Manual runs can target an open same-repository PR by number. A manual run
without a PR number compares the selected branch tip with its first parent. The
analysis job uses read-only repository permissions. On same-repository PRs,
a separate publisher creates or updates one advisory comment with links to
the reviewed commit. Fork PRs still receive the Actions summary.
When both snapshots have comparable scans, the publisher can add up to five
inline comments for new high-confidence warnings or errors on added or modified
lines. Finding fingerprints prevent duplicate threads. If a later comparable
scan against the same base clears a finding, Code Spider updates its original
comment. The default integration token keeps the GitHub thread open for a
reviewer to resolve. Existing debt and evidence outside the diff stay out of
inline comments.

Behavioral review can use Ollama or Gemini through the CLI and MCP. The
bundled GitHub workflow uses Ollama for its opt-in behavioral review. See the
[current review guide](pull-request-review.md) for setup and data handling.

Use `--run-tests` to execute impacted tests via repository-configured commands.
Code Spider assigns each test to the first matching runner and appends the
matched paths as separate arguments to its command. Each runner reports passed,
failed, skipped, or blocked results. The advisory workflow enables the option.

```yaml
review:
  test-runners:
    - files: ['**/*.test.ts']
      command: [bun, test]
```
It scans base and head concurrently with two semantic file workers each and
logs file and reference pass durations. Symbol queries and diagnostic reports
share a language-server session during indexing, with standalone fallback for
unavailable reports. Local indexing defaults to one worker and
accepts `index --semantic --jobs <n>` to use more.
Stable fingerprints make findings trackable by CI and agents across runs.

## Constraints carried forward

- Read-only: no source mutation, ever, in this suite. Autofix is out of scope.
- Fail soft: an analyzer crash records the failure, degrades, never poisons the run.
- Local-first: SQLite only, no network.
- Determinism: same input → same findings, same fingerprints. Snapshot-tested.
- Incremental indexing is a separate concern (full re-index today; embeddings
  carry-forward is the existing pattern to extend later). Intelligence analyzers run
  per-run over the indexed graph and are cheap relative to extraction.

## Phases

1. **Findings infrastructure + cycles** — `findings` table, fingerprints, edge
   confidence migration, cycle analyzer, `intelligence scan|cycles|explain`, JSON output.
   Cheapest win: the graph already exists.
2. **Entrypoints + reachability** — config entrypoints, BFS solver, unused-* rules,
   suppressions.
3. **Duplication + hotspot upgrade** — strict/normalized clone detection, Ranker
   signal fold-in, markdown findings report.
4. **Architecture rules + SARIF** — declarative boundary policies, SARIF emitter,
   stale-suppression findings, framework entrypoint inference.

## Test plan

- Golden fixture repos: known unused files/exports, synthetic SCCs (trivial through
  multi-zone), clone fixtures per mode, rule repos with allowed/forbidden edges.
- Determinism snapshots for JSON and SARIF (fingerprint stability is the contract).
- Hermetic — no network, fixtures in-repo, same pattern as embedding tests.

## Acceptance

- Cycles reproducible: same repo state → identical SCC membership and fingerprints.
- Unused-* findings carry confidence semantics and honor suppressions.
- Duplication works in strict and normalized modes with bounded memory.
- Hotspot ranking deterministic under documented weights.
- `--format json` findings round-trip with stable fingerprints across line-shift edits.
