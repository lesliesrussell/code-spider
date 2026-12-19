# Pull request review

Run `code-spider review --base origin/main` from your checkout. Use your target
branch in place of `origin/main`, or use `HEAD` to review uncommitted changes.
Code Spider reports affected callers and tests from matching indexes and
compares findings when both snapshots have full scans. In this repository,
VS Code exposes the same local command through **Tasks: Run Task** →
**Code Spider: Review local changes**.

## Behavioral review and acceptance criteria

```sh
code-spider review --base origin/main --model qwen3.5:4b --issue code-spider-abc --format md
```

The model name must be available on your Ollama server. Code Spider sends the
selected patch, indexed caller and test context, applicable ancestor
`AGENTS.md` guides, and linked criteria to the configured Ollama endpoint.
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

## GitHub

On an open same-repository PR, a repository owner, organization member, or
collaborator can request a fresh advisory review with `/code-spider review`.
The review workflow also accepts a PR number when started manually from
the default branch.

Set the repository Actions variable `CODE_SPIDER_REVIEW_GATE` to `true` to
enable the **Code Spider regression gate** check on same-repository PR events.
It fails on newly introduced high-confidence errors or when the full scans
cannot be compared. To block merges, require the check in your branch rules.
