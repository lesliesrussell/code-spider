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

The runner fetches the pinned commits into temporary repositories. It calls the
ordinary Code Spider review command against each pair. It does not install
project dependencies, run third-party project code, or build an index. This
measures patch-based behavioral review and source citation validation. Graph
context and GitHub publication quality need separate evaluations.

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

Keep hosted behavioral review opt-in. Neither model detected a known regression
in this patch-only sample. The next comparison should include matching indexes
and isolate model latency from evidence validation and review accuracy.
