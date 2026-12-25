# Project

The file convention, run by the CLI. The preset `triage` (`presets/triage/`: `instructions.md` and
`preset.ts`) labels an issue report, sets its priority and finds the issue it duplicates in
`issues.json`, through its `search_issues` tool. Its result is typed. It runs on Claude Code, then Codex when Claude is out of quota or signed out, then Pi; the
config also has OpenCode as an example of any ACP agent.

Sign in to Claude Code (`claude`) first. From the repository root:

```sh
pnpm example "nest run prints a stack trace when --root does not exist"
```

```
[nest] model claude/claude-sonnet-5-6
[tool] nest: search_issues
[tool] nest: submit_result
...
{
  "summary": "`nest run --root <missing dir>` fails with an ENOENT stack trace instead of a clear error message.",
  "labels": ["bug", "cli"],
  "priority": "medium",
  "duplicateOf": 101
}
```

Choose the model with `--model`, and go on with a thread from a new process with `--key` (a
key of yours, one thread per key) or `--thread` (the id it printed):

```sh
node packages/nest/bin/nest.js run triage --root examples/project --model claude/claude-haiku-5-5 --key live-1 "nest run --root missing prints ENOENT"
node packages/nest/bin/nest.js run triage --root examples/project --model claude/claude-haiku-5-5 --key live-1 "New detail: it also happens with --root pointing at a file. Triage again with that."
node packages/nest/bin/nest.js run triage --root examples/project --model codex/gpt-5.6-luna "..."
node packages/nest/bin/nest.js run triage --root examples/project --model pi/openrouter/anthropic/claude-haiku-4.5 "..."
```

The preset has a typed result, so every turn must end in `submit_result`: a follow-up that only
asks a question ("which issue did you say?") can end `NoResult`, because the agent will not
submit a result it already gave.

## Threads

The threads and their runs are in the project's store, `examples/project/.nest/nest.db`. From any
process:

```sh
nest=packages/nest/bin/nest.js
node $nest thread ls --root examples/project
node $nest thread show <thread> --root examples/project
node $nest export --thread <thread> --root examples/project   # its events, as JSON lines
node $nest cancel <run> --root examples/project               # a run another process is running
node $nest run triage --root examples/project --key live-2 --supersede head "..."
node $nest thread rm <thread> --root examples/project
```

A run sent with `--supersede head` cancels the thread's unfinished runs sent with the same key.
While a `nest serve` is running on the project, a `nest run` queues its run for the server's
worker and follows it. The triage agent reads only, so a run cut off by a crash is run again by
the next worker.

## In a worktree

`--workspace worktree` runs the thread in a git worktree of this repository of its own (on the
branch `nest/<id>`, under `~/.nest/worktrees`), so whatever the agent touches is not your
checkout. Later messages on the thread go on in the same worktree.

```sh
pnpm example --workspace worktree --key wt-1 "nest run prints a stack trace when --root does not exist"
node packages/nest/bin/nest.js workspace ls --root examples/project
node packages/nest/bin/nest.js workspace rm --root examples/project <id>
```

## Over HTTP

`app.ts` serves `POST /triage/:key` (waits for the result) and `POST /triage/:key/async`
(answers 202 with the run's and the thread's ids), one thread per key. Nest's own routes are
served beside them: `POST /dispatch` and `POST /runs`, which take `"preset": "triage"`,
`GET /runs/:id`, and the event feed at `GET /events`.

```sh
NEST_TOKEN=dev node packages/nest/bin/nest.js serve --root examples/project --port 4317
curl -X POST http://127.0.0.1:4317/triage/http-1 -H 'content-type: application/json' \
  -d '{"report":"nest serve returns an HTML 500 page when the body is not JSON"}'
curl -N -H 'authorization: Bearer dev' 'http://127.0.0.1:4317/events?types=run.succeeded'
```

## From GitHub

Set `GITHUB_WEBHOOK_SECRET` to also mount the GitHub channel at `/channels/github`
(`channels/github.ts`, and [docs/integrations/channels.md](../../docs/integrations/channels.md)). Each opened issue starts
a thread, keyed by the issue, whose creation data is the issue, so the agent also gets `comment_on_issue`
(`tools/comment.ts`), bound to that issue. With `GITHUB_TOKEN` set the comment is posted;
without it, it is appended to `examples/project/.nest/outbox.jsonl`.
