# Review example

A read-only agent that reviews a change in a git repository between two commits, for defects,
and answers with typed findings. Its instructions are adapted from Kesha's `kesha-review`
skill (`apps/server/skills/kesha-review/SKILL.md` on Kesha's `kesha-v2` branch), its `unslop`
and `run-checks` skills from Kesha's `apps/server/src/agent/skills/`, and its quote grounding
from Kesha's `apps/server/src/review/grounding.ts`.

What it shows:

- `nest/project` with an Effect agent (`agents/review/agent.ts`): a typed result
  `{ summary, findings: [{ path, line, quote, severity, title, body }], resolved }`.
- A result `check` that grounds each finding: kept when its quote is on a line of the file at
  the reviewed commit, and moved to the nearest such line; the rest are sent back to the agent
  once, and dropped from its last answer.
- Skills: the shared `skills/unslop/` it names, and its own `agents/review/skills/trace-a-claim/`.
  They are listed in its instructions with their folders, which it may read with read access.
- A worktree of the repository in the thread's creation data (a path or a clone URL), put at
  the head each dispatch names (`ref`) and removed when the run ends (`retain: "run"`).
- Read access without a shell (`access: "read", shell: false`): the harness's file tools, and no
  shell, so a change under review cannot get the agent to read outside the worktree or run what
  the change adds. In its place, a `git` tool the host runs in the worktree (`diff`, `show`,
  `log`), and the host-side `check` reads the reviewed commit with `workspace.exec`. Claude Code
  and Pi hold this access; Codex cannot take its shell away, so under `best` it runs with its
  shell in its sandbox (`nest catalog` shows each harness's).
- No `nest.config.ts`: Claude Code and Codex are built in.
- One thread per change, by a key of the change (`key`): a review supersedes the one still
  running on the same change (`supersede: "head"`); a reply about a finding is the next turn of
  the same thread, by its id.
- Its models are a plain list, `["claude/claude-opus-5-5", "codex/gpt-6.1-sol"]`: Codex takes over when
  Claude is out of quota, and when both are, the run pauses until the first reset.

From the repository root, with Claude Code signed in:

```sh
pnpm install
node examples/review/review.ts ~/code/app main my-branch
node examples/review/review.ts ~/code/app main my-branch --model claude/claude-haiku-5-5
node examples/review/review.ts --thread thr_wkAA4wP6F0Hb --reply "pageCount is only called with a multiple of size."
```

```
[review] thread thr_6f3e1a0c9b2d
[review] run run_wkAA4wP6F0Hb
[tool] nest: git
[tool] nest: submit_result

The change adds pageCount and hasPage to pagination.ts. pageCount uses Math.floor, so it returns
one page too few whenever the item total is not a multiple of the page size, ...

P2 pagination.ts:6  pageCount floors, dropping the last partial page
    export const pageCount = (total: number, size: number): number => Math.floor(total / size);
  For a list of 11 items with size 5, pageCount returns 2, but page(items, 3, 5) returns the ...

[review] claude/haiku, 283227 tokens, 0.0090 USD
```

The worktrees go under `$NEST_HOME/worktrees` (default `~/.nest/worktrees`) and mirrors of clone
URLs under `$NEST_HOME/repos`. A clone URL's credentials come from git's credential helper or
the environment; a URL with a token in it is refused.

`pnpm --filter review-example test` runs it on a scripted harness, with no model.
