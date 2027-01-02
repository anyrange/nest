# Workspaces

A workspace is where a thread's runs work: the directory its agent is started in, that its
tools and its result check run commands in. It is not a sandbox. What the agent may do there is
its `access`, held by its provider's own sandbox and tool list ([presets.md](presets.md#access-and-permissions)).
Nest runs no command for an agent.

There are four choices, for a dispatch's `workspace` or a [preset's](presets.md):

| Choice                            | Where the run works                                                              |
| --------------------------------- | -------------------------------------------------------------------------------- |
| `"current"` (the default)         | Nest's own directory, its `cwd`                                                  |
| `{ path }`                        | Another directory, from Nest's `cwd` when relative                               |
| `"worktree"` or `worktree({...})` | A git worktree of the thread's own, which Nest makes, records and removes        |
| `{ worktree: id }`                | A worktree Nest made before (`nest.workspaces.list()`), continued by this thread |

```ts
const run = await nest.dispatch({
  key: "issue-42",
  message: "The parser test fails. Fix it.",
  access: "workspace",
  workspace: "worktree",
});
```

- `worktree` (`import { worktree } from "@anyrange/nest"`) gives a worktree with
  [options](#worktrees). A preset's `workspace` may be a function of the thread's creation data:
  `workspace: (data) => worktree({ repository: data.repository, retain: "run" })`.
- A dispatch's `workspace` is for this run, in place of the thread's or the preset's. A worktree
  choice from a dispatch takes no `auth`, `directory`, `mirrors`, `setup`, `copy` or `teardown`:
  those are the preset's to give, or [every worktree's](#for-every-worktree), and the run's
  worktree gets them from there.
- A thread that has a worktree keeps it: later runs without a `workspace` go on in it, from any
  process. A thread that works in `current` or a path records nothing: each run says where
  it works, or goes on where the last one did.
- `{ worktree: id }` attaches the thread to a worktree another thread made, which its later runs
  go on in. The worktree stays recorded as the first thread's.
- From the CLI: `nest run --workspace current|worktree|<dir>`, `--worktree <id>`, and for a new
  worktree `--branch <name>`, `--base <ref>` and `--fetch`.

## Worktrees

A worktree is made from `repository` (default: the repository Nest's `cwd` is in) at
`<directory>/<repository name>/<id>`, on a branch `nest/<id>` from `base`. Its id is
`thread-<thread slug>-<hash>`, readable and safe as a directory and branch name. Your own
checkout is untouched. A worktree of the repository Nest runs in has the agent work in the same
subdirectory of it as Nest's `cwd`.

| Option          | Type                                       | Default                                      | Description                                                                                                                           |
| --------------- | ------------------------------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `repository`    | `string`                                   | The repository of Nest's `cwd`               | A local path, or a URL, cloned once as a bare mirror and fetched before each run                                                      |
| `base`          | `string`                                   | `"HEAD"`                                     | The commit, branch or tag a new worktree starts from, when the run gives no `ref`                                                     |
| `branch`        | `string`, or a function                    | `nest/<id>`                                  | The branch to work on ([below](#branches))                                                                                            |
| `fetch`         | `boolean`                                  | `false`                                      | Fetch a local repository's remote first, and start from what it has of `base`, or of the branch `HEAD` is on. A URL is always fetched |
| `setup`         | `string \| { command, timeout?, always? }` | —                                            | A command run in it before the agent starts ([below](#setup))                                                                         |
| `copy`          | `string[]`                                 | —                                            | What git ignores and the work needs, copied from the repository's checkout                                                            |
| `teardown`      | `string`                                   | —                                            | A command run before it is removed                                                                                                    |
| `submodules`    | `"recursive" \| "top-level" \| "none"`     | `"recursive"`                                | Which submodules are checked out. One that cannot be had is logged; where the option is given, it fails the run                       |
| `sparse`        | `string[]`                                 | —                                            | Check out only what these patterns match, as a `.gitignore` has them                                                                  |
| `retain`        | `"thread" \| "run"`                        | `"thread"`                                   | `thread`: until it is removed. `run`: removed when each run settles, and made again for the next                                      |
| `directory`     | `string`                                   | `$NEST_HOME/worktrees` (`~/.nest/worktrees`) | Where worktrees go                                                                                                                    |
| `mirrors`       | `string`                                   | `$NEST_HOME/repos` (`~/.nest/repos`)         | Where mirrors of repositories by URL go                                                                                               |
| `mirrorTimeout` | `number` (ms)                              | 30 minutes                                   | How long one clone or fetch of a mirror may take; a failed clone leaves no mirror behind                                              |
| `auth`          | `() => Promise<{ username, password }>`    | —                                            | The credential for an `http(s)` repository, asked for before each clone or fetch ([below](#private-repositories-auth))                |

A worktree removed by hand is made again on its branch (or at its commit) when the thread's next
run needs it. A run whose worker died keeps its worktree, `retain: "run"` included, for the run's
recovery.

### Setup

A new worktree has what git tracks and nothing else: no `node_modules`, no `.env`. `copy` and
`setup` give it the rest before the agent starts:

```ts
worktree({
  copy: [".env", "config/local.json"],
  setup: "pnpm install --frozen-lockfile",
  teardown: 'docker compose -p "$NEST_WORKTREE_ID" down',
});
```

- `copy` takes files and directories by their paths from the repository's root. One that is not there
  is passed over, and none replaces a file of the commit. A repository by URL has no checkout to copy
  from.
- `setup` runs with `sh -c` in the directory the agent will work in, for at most 15 minutes
  (`timeout`). The run waits for it. Where it fails the run fails (`WorkspaceError`, `setup_failed`,
  with the end of what it printed), and the thread's next run tries again.
- It runs once for each time the worktree is made: again after it was deleted by hand or
  [cleaned](#cleaning), and for each run with `retain: "run"`.
- `teardown` runs in the repository, not in the worktree. Where it fails, the worktree is kept, unless
  removed with `force`.
- Both have `NEST_WORKTREE` (the worktree's root), `NEST_WORKTREE_ID`, `NEST_REPOSITORY` and
  `NEST_BRANCH`; a setup has `NEST_THREAD` and `NEST_PROJECT` too.
- The run's events have a `workspace.setup` for each `state`: `started`, `succeeded`, `failed` or
  `skipped`.

> [!IMPORTANT]
> A setup runs on the host, outside the agent's sandbox, and most run what is in the worktree
> (`pnpm install` runs its scripts). So it is **skipped** where an agent with less than `full` access
> may have committed what is there: in a child's worktree, and in one made again on a branch with
> commits. `setup: { command, always: true }` runs it there too; give it only where what the agent
> writes may run on the host. A run you dispatch at a `ref` or a `base` is set up, so do not name an
> untrusted commit (a fork's pull request) with a setup that runs its code.

### Branches

- `branch: "feature"` works on the branch of that name: the one in the repository, else the one on
  `origin`, else a new one from `base`. Git has a branch in one worktree at a time. One that was there
  is never deleted with the worktree.
- `branch: ({ slug }) => \`agent/${slug}\``names a new branch, from the thread's`title`, its `slug`
  (`fix-the-parser`), its `thread`, `project`and`id`, and the run's `message`. It may be async, and
  ask a model. A name that is taken (by a branch that differs only in case too, or that has branches
  under it) gets a number after it; where the function fails, or the name is under a branch git has
  (`agent/x`beside a branch`agent`), the branch is `nest/<id>`.
- An agent may rename its branch, or change to another: a worktree made again is on the one it was
  left on.

### For every worktree

`worktrees.defaults` has the options of every worktree Nest makes, a child's and one a dispatch asks
for by `"worktree"` alone too. What a preset or a dispatch says goes before them:

```ts
const nest = createNest({
  worktrees: {
    defaults: { copy: [".env"], setup: "pnpm install", fetch: true },
    cleanup: { idle: 7 * 24 * 60 * 60 * 1000, merged: true },
  },
});
```

`defaults` may be a function of `{ project, repository }`, for a host whose projects each have a setup
of their own.

### Moving a thread to one

A dispatch with `workspace: "worktree"` moves its thread there, and later runs stay. An agent with the
[`delegation` toolkit](delegation.md) moves its own thread with `move_to_worktree`. Changes that are
not committed do not move along.

## What a run did in its worktree

A run in a worktree reports, when it ends, what it did there: the commits made since it first
took the worktree (`sha` and `subject`, oldest first, the last 100 at most), the branch it was on
(none when detached at a ref), and whether it left changes it did not commit. It is on the run's
end event (`run.succeeded`, `run.failed`, `run.cancelled`) as `worktree`, and so on the run's
record (`run.status()`, `nest.runs.read`), its result (`await`, `wait()`), `GET /runs/:id` and the
dispatch route's answer, MCP's `read_run` and `wait_run`, and `nest run` (a line per commit on
stderr; in `--json`). The agent that delegated the run reads it in the
run's outcome:

```ts
const result = await run.wait();
// { status: "succeeded", ..., worktree: { worktree: "thread-...", branch: "nest/thread-...",
//   commits: [{ sha: "3f2a...", subject: "Fix the parser" }], uncommitted: false } }
```

A run of a worktree kept for the thread counts from the commit it began at, so the thread's next
run reports only its own. A run in the current checkout or a directory reports nothing. The
worktree is read before a worktree kept for the run is removed: `uncommitted: true` there means
the changes went with it.

## Refs

A dispatch's `ref` puts the run's worktree at a commit, branch or tag (detached), for looking at
that commit, as a reviewer does:

```ts
const review = definePreset({
  name: "review",
  instructions: "Review the diff from main to HEAD.",
  data: z.object({ repository: z.string() }),
  workspace: (data) => worktree({ repository: data.repository, retain: "run" }),
});

await nest.dispatch(review, {
  key: "acme/app#42",
  message: "Review the head commit.",
  data: { repository: "https://github.com/acme/app.git" },
  ref: headSha,
  supersede: "head",
});
```

- The run records its `ref` (`run.status().ref`). A later run of the thread without one goes on
  at the thread's last ref, resolved again after the mirror's fetch, and records it too.
- A ref that starts with `-` is refused at dispatch; one git does not know fails the run
  (`WorkspaceError`, `invalid_ref`). A ref for a run that works in no worktree is refused
  (`InvalidDispatch`, `invalid_ref`).
- The mirror is a bare clone that fetches the remote's branches into `refs/remotes/origin/*`,
  its tags, and `refs/pull/*` too: a fork's pull request head can be given by its SHA or
  `refs/pull/<n>/head`. A branch name (`main`) or `HEAD` is the remote's. The worktrees' own
  branches (`nest/<id>`) are the mirror's only `refs/heads/*`, which no fetch touches, so a
  thread's commits stay on its branch while other threads fetch the same URL.
- From the CLI: `nest run --ref <ref>`.

### Private repositories (`auth`)

A URL that carries a credential is refused (`invalid_repository`). Give it with `auth`, or let
git's credential helpers, the SSH agent or the environment give it. Git never prompts: a command
that would ask fails instead.

`auth` is asked for before each clone or fetch of the mirror and never kept, so a short-lived
token (a GitHub App installation token) is fresh on every run:

```ts
worktree({
  repository: "https://github.com/acme/app.git",
  retain: "run",
  auth: async () => ({ username: "x-access-token", password: await installationToken("acme/app") }),
});
```

In `@anyrange/nest/effect`, `auth` may also be an `Effect` (or a function returning one) of
`{ username, password }`, with `password` a `string` or a `Redacted<string>`, failing with a
`WorkspaceError`.

The credential reaches git only in the environment of that one `clone` or `fetch`, as an
`http.<origin>/.extraHeader` (`Authorization: Basic …`) set through `GIT_CONFIG_COUNT`,
`GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n` after any the environment has, with git's tracing
off for the command. It is never in an argument, the URL, the mirror's config, the worktree, a log
line, an error message or the store. A failed `auth` fails the run with a `WorkspaceError` whose
reason is `auth`; its message does not repeat what `auth` failed with (that is the error's
`cause`).

## Running commands from your code

Your own code, a tool or a result check, gets the run's workspace: its `path`, and `exec` to run a
shell command there on the host. It is your process running a command, not the agent. What a model
chose goes in `env`, never in the command's text: [tools.md](tools.md#the-runs-workspace) has an
example.

`exec(command, { cwd?, env?, timeoutMillis? })` runs `sh -c command` (2 minutes by default) and
resolves to `{ exitCode, output, truncated, timedOut }`, with the last 32,000 characters of its
output. It rejects only when the command could not be run; a command that fails resolves with its
exit code. Its environment is Nest's, less Nest's own credentials (`NEST_TOKEN`,
`NEST_MCP_TOKEN`, `NEST_MCP_URL`, `NEST_MCP_HEADERS`, `NEST_EXTRA_MCP_SERVERS`). In `@anyrange/nest/effect` the context is `Tool.ToolContext`, whose
`workspace.exec` is an Effect failing with `WorkspaceError`.

## What changed

A diff of a workspace's files is git's, from a commit to another or to the working tree, with each
file's lines counted and the patch:

```ts
await nest.runs.diff(runId); // what a run changed
await nest.threads.diff(threadId); // what a thread changed since it began
await nest.workspaces.diff(worktreeId); // what is not committed in a worktree
// { base?, head?, files: [{ path, oldPath?, status, additions, deletions, binary }], patch, truncated, totalAdditions, totalDeletions }
```

| Of         | From                                                                  | To                                                                           |
| ---------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| A run      | The checkpoint before it; without one, the commit its worktree was at | The checkpoint after it; else the commit the thread's next run found, or now |
| A thread   | Its first checkpoint; without one, the commit its worktree began at   | Now                                                                          |
| A worktree | `HEAD`                                                                | The working tree                                                             |

Where there is neither a checkpoint nor a worktree, a run's or a thread's diff is what is not
committed now. Each takes `DiffOptions`, over those:

| Option             | Default  | Description                                                                                      |
| ------------------ | -------- | ------------------------------------------------------------------------------------------------ |
| `fromRef`, `toRef` | as above | A commit, branch or tag; for a run or a thread, a checkpoint's id too                            |
| `ignoreWhitespace` | `false`  | Leave out changes of whitespace alone                                                            |
| `maxPatchBytes`    | `256000` | `patch` up to its last whole line within it; `truncated` says it was cut. `files` has every file |
| `includeUntracked` | `true`   | Count new files git does not track, in the working tree                                          |
| `excludePaths`     | —        | Files and directories to leave out, from the repository's root                                   |

A `status` is `added`, `modified`, `deleted`, `renamed`, `copied` or `untracked`. A directory in no
git repository is a `WorkspaceError`. In `@anyrange/nest/effect`, `Workspace.diff(dir, options)`
diffs any directory. `@anyrange/nest/schemas` has `DiffResult` and `DiffFile`.

## Checkpoints

With `checkpoints: true` (on `createNest` or `layer`, a preset, or a dispatch; default `false`),
Nest keeps the files of a run's workspace before the run and after it, to see what it changed and
to go back to:

```ts
const run = await nest.dispatch({
  key: "issue-42",
  message: "Fix the parser.",
  access: "workspace",
  workspace: "worktree",
  checkpoints: true,
});
await run.wait();
await nest.runs.diff(run.id); // from the checkpoint before it to the one after
await nest.threads.rollback(run.thread); // its files, and the thread, as before the run
```

- A checkpoint is a commit of the working tree under a hidden ref, `refs/nest/checkpoints/<id>`
  (`cp_...`), which no branch has. It is made through a copy of the index: your branch, your
  `HEAD` and what you staged do not change.
- It holds the files git tracks and the new ones it does not ignore. Ignored files, repositories
  nested in this one and what is inside a submodule are not in it, and a restore leaves them as
  they are, unless one is in the way of a file it writes, and then only with `force` (below).
- Each is a `checkpoint.captured` event on the thread (`checkpoint`, `run`, `when`: `before` or
  `after`, `commit`), so `thread.checkpoints` lists them, and the timeline shows them.
- A workspace in no git repository has none, and a checkpoint that cannot be made is logged and
  stops no run.
- `nest.threads.rollback` puts the files back to one ([runs-and-threads.md](runs-and-threads.md#rolling-a-thread-back)):
  to the checkpoint after `toRun` (or before the run after it), to a `checkpoint` by its id, or to
  the one before the last run.
- **A rollback discards, without `force`,** every edit made since to a file the checkpoint has,
  and deletes every file made since, tracked or untracked, that git does not ignore. Those were
  captured by the checkpoints after it, so they can be had back by rolling forward to one, but
  they are gone from the workspace. Diff first (`nest.threads.diff`) to see what would go.
- What no checkpoint holds (an ignored file, a repository nested in this one) is not lost without
  `force`: a rollback it is in the way of is refused
  ([the rules](runs-and-threads.md#rolling-a-thread-back)).
- The refs are in the repository for good, so deleting the thread (`nest.threads.remove`) deletes
  its checkpoints too. A worktree's are in its repository's mirror, which its worktrees share.

`CheckpointError` has a `reason`: `not_a_repo`, `missing_checkpoint`, `git_failed` or
`unsafe_restore`.

## Listing and removing worktrees

`nest.workspaces` lists the worktrees Nest made and has not removed, from the store, removes one
for good, and diffs one ([above](#what-changed)):

```ts
const worktrees = await nest.workspaces.list({ thread }); // { id, thread, project, kind, path, retain, details, createdAt }
await nest.workspaces.remove(id, { force: false });
await nest.workspaces.diff(id);
```

```sh
nest workspace ls [--json]
nest workspace clean [--idle <time>] [--archived] [--merged] [--json]
nest workspace rm [--force] <id...>
```

- Removal is refused while a run of a thread that works in it has not ended (`in_use`), when the
  worktree has uncommitted changes, or commits in a submodule that no remote has (`uncommitted`), and
  when its `teardown` fails (`teardown_failed`), unless `force`.
- The branch Nest made is deleted when nothing was committed on it, and kept otherwise.
- Deleting a thread (`nest.threads.remove`, `nest thread rm`) removes its worktree when no other
  thread works in it, with the same check.

### Cleaning

Worktrees kept for their threads fill a disk. Cleaning removes the directories of those no one needs,
and nothing else: the commits stay on their branch, Nest keeps the worktree's record, and the thread's
next run has it made and set up again.

```ts
const { cleaned, kept } = await nest.workspaces.clean({ idle: 7 * 24 * 60 * 60 * 1000 });
```

A worktree is cleaned when any rule given is true of it:

| Rule       | True of a worktree when                                                                              |
| ---------- | ---------------------------------------------------------------------------------------------------- |
| `idle`     | Nothing happened for this long on a thread that works in it (ms; a `Duration.Input` in Effect)       |
| `archived` | Every thread that works in it is archived or deleted                                                 |
| `merged`   | What was committed in it is all in its `base` branch, here or on `origin`: merged, rebased, squashed |

- `worktrees.cleanup` of `createNest` has the worker do it as it starts and every hour. Without it
  nothing is cleaned by itself. `clean()` without rules goes by it too.
- It never forces. A worktree is `kept`, with its `reason`, while a run is to work in it (`in_use`),
  with changes not committed (`uncommitted`), with commits on no branch (`unreachable`), or where it
  could not be removed (`failed`).
- Files git ignores go with the directory: build output, and a `.env` the agent changed.
- `merged` fetches a local repository's `origin` first; a repository by URL is as its last run fetched
  it.
- `runs.diff` and `threads.diff` go on telling what was changed, from the repository.

> [!NOTE]
> A worktree separates your checkout from the agent's edits; it is not isolation. The provider
> runs on the host as your user, with its own logins, and what it can reach is what its
> sandbox and `access` allow. Real separation needs a container or another machine.
