# Behavioral review benchmark

The [case manifest](cases.json) pins exact base and head commits. The five cases
cover three documented regressions and two merged fix PRs used as controls.
The control labels describe the reviewed changes. They do not certify that an
entire revision is bug-free.

| Case | What counts as a hit |
| --- | --- |
| date-fns interval sort | The default JavaScript sort orders numeric timestamps lexicographically. A report must connect this to wrong interval ordering or an incorrect overlap result. [Report](https://github.com/date-fns/date-fns/issues/3614) |
| date-fns numeric sort control | No expected regression in the numeric comparator fix. [Merged PR](https://github.com/date-fns/date-fns/pull/3628) |
| Node.js String::ValueView migration | The changed hex-to-buffer path can return empty or wrong output for valid input. Generic warnings about C++ casts or encoding are insufficient. [Regression and bisection](https://github.com/nodejs/node/issues/55826) |
| Node.js revert control | No expected regression in the revert. [Merged PR](https://github.com/nodejs/node/pull/55828) |
| Code Spider pooled language-server sessions | A server that closes its input can make a later write fail without a stdin error handler, crashing or failing the review process. [Fix](https://github.com/lesliesrussell/code-spider/commit/bcc74f6) |

## Reproduce

With the models installed in Ollama, run from the Code Spider checkout:

```sh
bun scripts/run-review-benchmark.ts /tmp/spider-review qwen3.5:4b qwen2.5-coder:1.5b
```

The runner fetches the pinned commits into temporary repositories and calls the
ordinary Code Spider review command against each pair. It does not install
project dependencies or run third-party project tests. By default, it measures
patch-based review and source citation validation. For indexed review, run:

```sh
bun scripts/run-review-benchmark.ts --indexed /tmp/spider-review-indexed qwen3.5:4b qwen2.5-coder:1.5b
```

Indexed mode builds semantic indexes for both snapshots once per case and checks
that review selects both. The manifest scopes the date-fns and Node.js indexes
to changed files, selected dependencies, callers, and tests. The runner checks
that every changed file present in either revision is materialized. Symbol and
reference coverage depend on the language analyzers and checkout dependencies.
The reviewer sends up to 20 indexed caller records and 20 test relationships.
The benchmark records the number supplied, index time, total review time, time
spent waiting for the model response, and how many proposed findings the source
validator rejected. A failed request has a duration but no finding counts.

Each model directory contains JSON reports, runtime in milliseconds, and a
`manifest.template.json`. Copy that template to `manifest.json`. Label every
finding in completed reports using its zero-based index and a documented bug ID,
or mark it as noise with a reason in your benchmark notes. Record newly verified
regressions as new labels before rescoring every model. A duplicate hit only
counts once. Unavailable reports need no verdicts.

```sh
bun scripts/review-benchmark.ts /tmp/spider-review/qwen3.5%3A4b/manifest.json
```

Recall over completed reviews shows detection when the model runs. End-to-end
recall includes expected bugs in unavailable cases in the denominator. A timeout
appears separately from a missed bug. Precision includes noise and duplicate
reports in its denominator and is undefined when the model returned no findings.

## Baseline results

One pass per model with Ollama 0.40.18 on macOS arm64. Elapsed time includes the
review command and model loading. The [machine-readable results](results.json)
retain per-case status and timings.

| Model | Reviews completed | Known bugs caught | Missed on completed runs | Unavailable | Noise | Total time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `qwen3.5:4b` | 4/5 | 0/3 | 2 | 1 | 1 | 526 s |
| `qwen2.5-coder:1.5b` | 5/5 | 0/3 | 3 | 0 | 0 | 112 s |

The 4B review timed out on the date-fns regression. Its single report was an
unsupported null-dereference warning on the Node.js revert at
`src/string_bytes.cc:359`. It cited the restored code without establishing a
reachable failure. The 1.5B model returned no findings, so its precision is
undefined.

Neither model detected a known regression in the patch-only sample.

## Indexed evaluation

All five cases selected matching base and head indexes. The two date-fns cases
each supplied two caller records. The Code Spider case supplied 17 caller
records and the first 20 of 27 test relationships. The two focused Node.js
cases supplied neither caller nor test relationships. They measure the indexed
workflow but provide no graph-context comparison.

A positive-control replay of the known date-fns issue passed with the correct
citation at `src/areIntervalsOverlapping/index.ts:74`. The replay checks the
production validator on the same checkout. It does not count as a model hit.

| Model | Reviews completed | Known bugs caught | Citation rejects | Unsupported findings | Model request time |
| --- | ---: | ---: | ---: | ---: | ---: |
| `qwen3.5:4b` | 5/5 | 0/3 | 27/28 | 1 | 334 s |
| `qwen2.5-coder:1.5b` | 5/5 | 0/3 | 15/15 | 0 | 132 s |

The [indexed results](indexed-results.json) include per-case latencies, context
counts, and evidence rejects. Indexing took 132 seconds across the five pairs
and was reused for both models. The 4B model's one citation-validated finding
claimed a type mismatch in the Code Spider case. The cited parameter imports
the same type from the adapter, so the finding was scored as noise.

Both models missed all three known bugs in patch-only and indexed review.
The indexed run completed 10 of 10 requests. The patch-only run completed 9 of
10. These are single runs on a small corpus. They do not establish a latency
or availability effect from indexing. The citation rejection totals do not
establish which rejected proposals were semantically correct.

Keep hosted behavioral review opt-in. A stronger model can be compared on the
same pinned cases using the current prompt and citation validator.

## Gemini free-tier comparison

Run the same indexed cases with the explicit Gemini model selector:

```sh
GEMINI_API_KEY_FILE=~/.config/gemini/api-key \
  bun scripts/run-review-benchmark.ts --indexed /tmp/spider-review-gemini \
  gemini/gemini-3.8-flash gemini/gemini-3.5-flash-lite
```

The comparison uses the original review prompt, structured schema, and source
validator. Gemini uses low thinking and a 4,096-token output budget. Only the
pinned public cases were sent.

| Model | Reviews completed | Known bugs caught | Unscored bugs | Noise | Citation rejects |
| --- | ---: | ---: | ---: | ---: | ---: |
| Gemini 3.8 Flash | 2/5 | 1/3 | 2 | 0 | 0/1 |

Gemini caught the numeric interval sorting regression with a valid citation and
reported no issue on its fix. Those requests took 56 and 107 seconds. Google
returned HTTP 503 on both Node.js cases and the Code Spider case. HTTP 429 is
Gemini's documented quota response. The Flash-Lite run was stopped during index
preparation before sending any requests. [Benchmark data](gemini-results.json) ·
[Gemini troubleshooting](https://aistudio.google.com/docs/troubleshooting)
