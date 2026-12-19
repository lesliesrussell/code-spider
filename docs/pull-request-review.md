# Pull request review

Run `code-spider review --base origin/main` from your checkout. Use your target
branch in place of `origin/main`, or use `HEAD` to review uncommitted changes.
Code Spider reports affected callers and tests from matching indexes and
compares findings when both snapshots have full scans. In this repository,
VS Code exposes the same local command through **Tasks: Run Task** →
**Code Spider: Review local changes**.

## Behavioral review and acceptance criteria

Behavioral review is opt-in through `--model`. An Ollama tag uses the configured
Ollama server. A `gemini/<id>` selector uses the Gemini API.

```sh
code-spider review --base origin/main --model qwen3.5:4b --issue code-spider-abc --format md
```

Code Spider sends the selected patch, indexed caller and test context, applicable
ancestor `AGENTS.md` guides, and linked criteria to the selected model endpoint.
If the patch exceeds the review budget, the report indicates that it was
truncated. Findings must cite current source lines. Review any suggested
replacement before applying it yourself.

Pass `--issue` with comma-separated Beads IDs or use `--description-file`
with a PR description containing a line such as `Fixes code-spider-abc`.
Code Spider reads the structured acceptance criteria field or a Markdown
`## Acceptance criteria` section. Criteria are marked addressed, missing, or
unclear. Addressed and missing verdicts require source evidence. Reviews
without a model mark available criteria unclear. Linked issues require access
to the repository's Beads store, including on GitHub Actions.

### Gemini

Use the `gemini/` prefix to opt into Google-hosted behavioral review. Set
`GEMINI_API_KEY` or point `GEMINI_API_KEY_FILE` at a plain-text key file. The
process executing the CLI or MCP server needs access to the credential.

```sh
GEMINI_API_KEY_FILE=~/.config/gemini/api-key \
  code-spider review --base origin/main --model gemini/gemini-3.8-flash --format md
```

Gemini receives the same bounded patch, repository guidance, linked issue text,
and graph context used for behavioral review. Google says it may use free-tier
inputs and outputs to improve its products. Use public, non-sensitive changes
with the free tier. [Gemini API terms](https://aistudio.google.com/docs/terms#data-use-unpaid)

## GitHub

On an open same-repository PR, a repository owner, organization member, or
collaborator can request a fresh advisory review with `/code-spider review`.
The review workflow also accepts a PR number when started manually from
the default branch.

Set the repository Actions variable `CODE_SPIDER_REVIEW_GATE` to `true` to
enable the **Code Spider regression gate** check on same-repository PR events.
It fails on newly introduced high-confidence errors or when the full scans
cannot be compared. To block merges, require the check in your branch rules.

### Behavioral findings on pull requests

Set the Actions variable `CODE_SPIDER_REVIEW_MODEL` to a local Ollama model
tag such as `qwen3.5:4b` to enable behavioral review for same-repository PRs.
Gemini is available through the CLI and MCP. The bundled Actions workflow
uses Ollama for model-based review.

A manual run can override the tag through its `model` input. The GitHub-hosted
runner starts a loopback-only Ollama container for that job and downloads the
model. Keep the variable unset for deterministic reviews only.

Validated behavioral findings appear in the walkthrough. Up to three findings
on changed diff lines also get model-labeled inline comments. Suggested
replacements are shown in the walkthrough for manual review. The regression
gate still uses the deterministic scan. Model startup or analysis failures
leave the deterministic report available.

Use 👍 or 👎 on a behavioral inline comment to indicate whether it was useful.
To summarize those reactions, run:

```sh
bun scripts/review-feedback.ts owner/repo 123
```

The script needs an authenticated GitHub CLI with read access to the PR. It
reports vote counts and how many published findings received feedback. The
counts reflect voluntary feedback and measure perceived usefulness.

### Benchmark review quality

Save a JSON report from `code-spider review --json --model <tag> --base <ref>`
for each fixed base and head you want to evaluate. Record the known bugs before
reading the output. Then label every reported behavioral finding in a manifest:

```json
[
  {
    "name": "inventory guard regression",
    "report": "inventory-report.json",
    "expected": ["reversed-guard"],
    "verdicts": [{ "finding": 0, "matches": "reversed-guard" }]
  }
]
```

Finding indices are zero-based in `behavior.findings`. Use
`{"finding": 1, "noise": true}` for irrelevant or incorrect findings. Include
clean changes with an empty `expected` array to measure unnecessary comments.
Run `bun scripts/review-benchmark.ts manifest.json` to report precision, recall,
missed expected bugs, noise, and duplicate reports. Keep the same cases and
labeling standard when comparing models or prompt revisions.

For a repeatable comparison on public changes, use the
[versioned review benchmark](../benchmarks/review/README.md).
