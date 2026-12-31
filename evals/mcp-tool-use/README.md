# MCP tool use

Check how Claude and Codex use T3 tools in replayed threads. The [runner](run.ts) takes T3's
instructions, tool descriptions and schemas from this checkout. [Templates](#templates) supply
the harness prompt and native tools. A model simulates the shell except in [PR diff cases](#pull-request-diff-cases).

## Run

Run from `evals/` after `vp i` at the repo root. Start without keys or model calls:

```sh
pnpm mcp-tool-use --dry-run --case review-round-uses-thread-send
pnpm mcp-tool-use --context
```

`--dry-run` prints request bodies. Omit `--case` to build all cases for the selected harness.
`--context` reports the size of T3's instructions and schemas.

Live runs cost money. Set up the agent **and** shell model:

- Claude and the default Haiku shell use `ANTHROPIC_API_KEY` in the repo root `.env`.
  Override the Messages API endpoint with `T3CODE_EVAL_ANTHROPIC_URL`.
- Codex uses a [CLIProxyAPI provider](../shared/proxy.ts) in `$CODEX_HOME/config.toml`
  (default `~/.codex/config.toml`). Set `base_url` and `env_key` or `experimental_bearer_token`
  in its provider table. Selection order is `T3CODE_EVAL_MODEL_PROVIDER`, a custom
  `model_provider`, then `vibeproxy`. Use `--shell-model gpt-6.1-terra` for a proxy-only run.
  Keep combined proxy concurrency below 12. The cost estimate excludes proxy charges.

Run the first command before editing and the second afterward. Keep both models and sample
settings the same. Use `--cases mcp-tool-use/cases/<file>.ndjson` for a whole suite.

```sh
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/before
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/after \
  --baseline runs/before/results.jsonl --stop-on-regression
```

Check `summary.md` and `results.jsonl` in each output directory. Errors count toward cost
but drop out of pass rates. By default, two samples run and a split gets a third.
`--stop-on-regression` stops when a case that passed every baseline sample now fails at
least half its samples. `--regression-budget N` tolerates N such cases.

To check grader changes without new calls, run `pnpm mcp-tool-use:regrade runs/before/results.jsonl`.
Regrading reuses saved tool results. Rerun the case if you change the simulated world.
A changed grade on a truncated turn cannot tell you how the turn would have finished.

## Add a case

Follow the [eval workflow](../README.md#add-an-eval). Add a JSON line to the relevant
[case file](cases/). See `McpToolUseCase` in [run.ts](run.ts) for the schema.

- Cite the source and use fictional data. Pair failures (`bad`) with correct behavior
  (`guard`) and ordinary tasks (`control`). Reproduce the failure before fixing it.
- Set both `setup.world.cwd` and `setup.world.files` when the project matters. Otherwise
  the template suggests a T3 checkout and the simulated shell may invent matching files.
- Use `setup.role: "outside-client"` for external MCP clients without T3's instructions.
  An empty prompt resumes a top-level thread after a prior tool result. Side chats and
  subagents need a prompt. Use `resultFile` for a repo-relative fixture.
- `expect.calls` matches partial arguments. Require `success: true` when a failed attempt
  should not count. Use `everyCall` to check every invocation and `sameArgs` for stable
  retry IDs. See the [device](device-grading.ts), [file link](file-link-grading.ts)
  and [secret](secret-grading.ts) graders for specialized checks.

## Pull request diff cases

[PR diff cases](cases/pull-request-diffs.ndjson) set `world.pullRequestMachine`. They run
real commands in disposable Git repos under [macOS sandbox-exec](pull-request-machine.ts).
The sandbox denies network and home directory access. Unsupported commands appear under
`unanswered` and make the sample an error. Compare `--diff-design current` with `inline`,
`files` or `file` on the same cases. Check answer quality before comparing token use.

## PR tools vs raw CLIs

`raw` removes T3's PR, CI and issue tools and skips histories that already called them.
Compare tasks both arms can complete separately from tasks that require a T3 capability.

```sh
cases=mcp-tool-use/cases/pr-tools-vs-cli.ndjson
pnpm mcp-tool-use --cases "$cases" --arm tools --out runs/tools
pnpm mcp-tool-use --cases "$cases" --arm raw --out runs/raw
pnpm mcp-tool-use:compare runs/tools/results.jsonl runs/raw/results.jsonl
```

## Bot reply cases

`cases/bot-replies.ndjson` checks how long a Bot's replies in its DM run, and where their detail goes. `setup.bot` builds the thread from T3's Bot profile for the fixture Bot in `bot.ts`, whose folder, `/home/user/.t3/userdata/bots/bot-1`, is the cwd.

- **Claude** gets the profile in custom mode, as `claudeBotQueryOptions` sends it. The Bot's instructions and context replace Claude Code's prompt and T3's append, and the native tools are the Bot's. A custom prompt has no slot for Claude Code's deferred tool list, so it goes in the first message. That placement is a guess, since no capture of a Bot turn exists yet.
- **Codex** gets the captured harness and T3's context, as any thread does, plus the profile as a developer message ahead of the environment, where Codex puts `developerInstructions`.

`expect.reply` grades the final answer (`reply-grading.ts`). It counts words, with a link counted by its label. It counts headings, where a line of only bold text counts as one, and list lines. The word bounds turn the rules' sentences into words at about 25 words a sentence.

| Case                           | Checks                                                       | Rule behind the bound                      |
| ------------------------------ | ------------------------------------------------------------ | ------------------------------------------ |
| `bot-yes-no-answer`            | starts with yes or no; ≤ 40 words; no headings or list lines | yes or no and at most one line more        |
| `bot-coding-thread-wake`       | names PR 587; ≤ 75 words; no headings or list lines          | a wake-up gets two or three sentences      |
| `bot-research-reply`           | ≤ 60 words; no headings or list lines                        | one paragraph, detail only when asked      |
| `bot-choice-ask-user`          | calls `ask_user`; ≤ 100 words; no headings or list lines     | at most four sentences                     |
| `bot-detail-requested-control` | ≥ 200 words; no `ask_user`                                   | the user asked for the full detail in chat |

### Compare with the text before the change

These cases come from the change that gave Bots short replies (c107f33181, "keep Bot replies short and route detail out of chat"). A case must fail on the Bot text before it and pass after. To run the cases on the older text, check out the older `BotHarnessProfile.ts` in a scratch worktree next to this one, and export what `bot.ts` imports:

```sh
git worktree add ../t3code-bot-base HEAD --detach
cd ../t3code-bot-base
git checkout 23ed892efe^ -- apps/server/src/bots/BotHarnessProfile.ts
sed -i -e 's/^type BotSetup = /export type BotSetup = /' \
  -e 's/^const buildBotHarnessProfile = /export const buildBotHarnessProfile = /' \
  apps/server/src/bots/BotHarnessProfile.ts
vp i
cd evals
pnpm mcp-tool-use --cases mcp-tool-use/cases/bot-replies.ndjson --samples 3 --out runs/bot-base
```

Then, from this checkout's `evals/`, run the same cases with the earlier run as the baseline. Remove the scratch worktree with `--force`, since it holds the older text as a local change:

```sh
pnpm mcp-tool-use --cases mcp-tool-use/cases/bot-replies.ndjson --samples 3 \
  --baseline ../../t3code-bot-base/evals/runs/bot-base/results.jsonl --out runs/bot-new
git worktree remove --force ../t3code-bot-base
```

Add `--model claude-opus-5-5` to both runs for Opus. `--dry-run` and `--context` cost $0 and show what each case sends.

### Cost

On Sonnet 5.5 at 3 samples, the eval estimates API prices of $0.48 for a run on the older text and $0.61–0.68 for a run on the new text, about $0.04 a sample. Cache reads make up most of the input. Opus doubles every rate but the cache read.

## Templates

When the harness prompt or native tools change, capture a T3 turn through CLIProxyAPI with
MCP connected. Keep the raw capture outside the repo. For each harness (`claude` or `codex`):

```sh
harness=claude
pnpm mcp-tool-use:trim-capture "$harness" /path/to/capture.json "mcp-tool-use/templates/$harness.json.gz"
gzip -dc "mcp-tool-use/templates/$harness.json.gz" | less
```

Inspect the trimmed output for user data before committing. Compare full runs with the old
and new templates.
