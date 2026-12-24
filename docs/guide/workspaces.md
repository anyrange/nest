# Workspaces

A workspace is where a thread's runs work: the directory its harness is started in, that its
tools and its result check run commands in. It is not a sandbox. What the agent may do there is
its `access`, held by its harness's own sandbox and tool list ([agents.md](agents.md#access-and-permissions)).
Nest runs no command for an agent.

There are four choices, on an agent (`workspace`) or a dispatch (`workspace`):

| Choice                            | Where the run works                                                              |
| --------------------------------- | -------------------------------------------------------------------------------- |
| `"current"` (the default)         | Nest's own directory, its `cwd`                                                  |
| `{ path }`                        | Another directory, from Nest's `cwd` when relative                               |
| `"worktree"` or `worktree({...})` | A git worktree of the thread's own, which Nest makes, records and removes        |
| `{ worktree: id }`                | A worktree Nest made before (`nest.workspaces.list()`), continued by this thread |

```ts
import { createNest, defineAgent, worktree } from "@anyrange/nest";

const fixer = defineAgent({
  name: "fixer",
  instructions: "Fix the failing test.",
  access: "workspace",
  workspace: "worktree",
});

const nest = await createNest({ harnesses, agents: [fixer] });
const run = await nest.dispatch(fixer, { key: "issue-42", message: "The parser test fails." });
```

- An agent's `workspace` may be a function of the thread's creation data:
  `workspace: (data) => worktree({ repository: data.repository, retain: "run" })`.
- A dispatch's `workspace` is for this run, in place of the thread's or the agent's. A worktree
  choice from a dispatch takes no `auth`, `directory` or `mirrors`: those are the agent's to give,
  and the run's worktree gets them from the agent's own choice.
- A thread that has a worktree keeps it: later runs without a `workspace` go on in it, from any
  process. A thread that works in `current` or a path records nothing, and each run takes the
  agent's choice again.
- `{ worktree: id }` attaches the thread to a worktree another thread made, which its later runs
  go on in. The worktree stays recorded as the first thread's.
- From the CLI: `nest run --workspace current|worktree|<dir>`, and `--worktree <id>`.

## Worktrees

A worktree is made from `repository` (default: the repository Nest's `cwd` is in) at
`<directory>/<repository name>/<id>`, on a branch `nest/<id>` from `base`. Its id is
`<agent>-<thread slug>-<hash>`, readable and safe as a directory and branch name. Your own
checkout is untouched. A worktree of the repository Nest runs in has the agent work in the same
subdirectory of it as Nest's `cwd`.

| Option          | Type                                    | Default                                      | Description                                                                                                            |
| --------------- | --------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `repository`    | `string`                                | The repository of Nest's `cwd`               | A local path, or a URL, cloned once as a bare mirror and fetched before each run                                       |
| `base`          | `string`                                | `"HEAD"`                                     | The commit, branch or tag a new worktree starts from, when the run gives no `ref`                                      |
| `retain`        | `"thread" \| "run"`                     | `"thread"`                                   | `thread`: until it is removed. `run`: removed when each run settles, and made again for the next                       |
| `directory`     | `string`                                | `$NEST_HOME/worktrees` (`~/.nest/worktrees`) | Where worktrees go                                                                                                     |
| `mirrors`       | `string`                                | `$NEST_HOME/repos` (`~/.nest/repos`)         | Where mirrors of repositories by URL go                                                                                |
| `mirrorTimeout` | `number` (ms)                           | 30 minutes                                   | How long one clone or fetch of a mirror may take; a failed clone leaves no mirror behind                               |
| `auth`          | `() => Promise<{ username, password }>` | —                                            | The credential for an `http(s)` repository, asked for before each clone or fetch ([below](#private-repositories-auth)) |

A worktree removed by hand is made again on its branch (or at its commit) when the thread's next
run needs it. A run whose worker died keeps its worktree, `retain: "run"` included, for the run's
recovery.

## What a run did in its worktree

A run in a worktree reports, when it ends, what it did there: the commits made since it first
took the worktree (`sha` and `subject`, oldest first, the last 100 at most), the branch it was on
(none when detached at a ref), and whether it left changes it did not commit. It is on the run's
end event (`run.succeeded`, `run.failed`, `run.cancelled`) as `worktree`, and so on the run's
record (`run.status()`, `nest.runs.get`), its result (`await`, `wait()`), `GET /runs/:id` and the
dispatch route's answer, MCP's `read_run` and `wait_run`, and `nest run` (a line per commit on
stderr; in `--json`). An agent that waited for the run, or started it with `notify`, reads it in the
run's outcome:

```ts
const result = await run.wait();
// { status: "succeeded", ..., worktree: { worktree: "builder-...", branch: "nest/builder-...",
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
const review = defineAgent({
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
- A mirror an older Nest made with `clone --mirror` (whose `fetch --prune` deleted the worktrees'
  branches) is moved to this layout at its next fetch, keeping the `nest/*` branches it still has.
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
shell command there on the host. It is your process running a command, not the agent:

```ts
const readFileAt = defineTool({
  name: "read_file_at",
  description: "Reads a file as it was at a commit.",
  input: z.object({ commit: z.string(), path: z.string() }),
  run: async ({ commit, path }, { workspace }) => {
    // What the model chose goes in `env`, never in the command's text.
    const shown = await workspace.exec('git show "$COMMIT:$FILE"', {
      env: { COMMIT: commit, FILE: path },
    });

    if (shown.exitCode !== 0) {
      throw new Error(shown.output);
    }

    return shown.output;
  },
});
```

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

With `checkpoints: true` (on `createNest` or `layer`, an agent, or a dispatch; default `false`),
Nest keeps the files of a run's workspace before the run and after it, to see what it changed and
to go back to:

```ts
const fixer = defineAgent({
  name: "fixer",
  access: "workspace",
  workspace: "worktree",
  checkpoints: true,
});

const run = await nest.dispatch(fixer, { key: "issue-42", message: "Fix the parser." });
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
- What it will not lose without `force` is what no checkpoint holds: an ignored file, or a
  repository nested in this one, in the way of a file it must write or delete. Then it is refused
  (`CheckpointError`, `unsafe_restore`, naming them in its `cause`, with nothing changed);
  `force: true` deletes them. A path the checkpoint excluded is never deleted, forced or not: one
  in the way is `unsafe_restore` even with `force`. Over HTTP, `unsafe_restore` is `409`, and its
  message names no path.
- The refs are in the repository for good, so deleting the thread (`nest.threads.remove`) deletes
  its checkpoints too. A worktree's are in its repository's mirror, which its worktrees share.

`CheckpointError` has a `reason`: `not_a_repo`, `missing_checkpoint`, `git_failed` or
`unsafe_restore`.

## Listing and removing worktrees

`nest.workspaces` lists the worktrees Nest made and has not removed, from the store, removes one
for good, and diffs one ([above](#what-changed)):

```ts
const worktrees = await nest.workspaces.list({ thread }); // { id, thread, project, agent, path, retain, details, createdAt }
await nest.workspaces.remove(id, { force: false });
await nest.workspaces.diff(id);
```

```sh
nest workspace ls [--json]
nest workspace rm [--force] <id...>
```

- Removal is refused while a run of a thread that works in it has not ended (`in_use`), and when
  the worktree has uncommitted changes (`uncommitted`), unless `force`.
- The `nest/<id>` branch is deleted when nothing was committed on it, and kept otherwise.
- Deleting a thread (`nest.threads.remove`, `nest thread rm`) removes its worktree when no other
  thread works in it, with the same check.

> [!NOTE]
> A worktree separates your checkout from the agent's edits; it is not isolation. The harness
> runs on the host as your user, with its own logins, and what it can reach is what its
> sandbox and `access` allow. Real separation needs a container or another machine.
