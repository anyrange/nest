# Perch

A desktop app for coding agents, built on [Nest](../../README.md). Claude Code, Codex, Pi and any [ACP](https://agentclientprotocol.com) agent work behind one composer, on your machine.

![Perch: a thread where Claude added a --json flag, with its diff open beside it](assets/screenshot.png)

> [!NOTE]
> A playground, not a product. It exists to put Nest under a real app's load; [FINDINGS.md](FINDINGS.md) records where Nest was awkward to build it on.

## What you get

- **Every agent in one place.** Pick any model from any harness in the composer, star the ones you use, and change models mid-thread.
- **Your subscriptions.** Perch drives the CLIs you are already signed in to. Settings shows each one's models, access and plan usage.
- **Threads by project.** A sidebar of projects and their threads, child threads nested under the one that started them, and archived threads folded away. Drag a thread into the composer to give it as context.
- **Answers in place.** Approvals, questions and plans appear in the transcript as the run streams.
- **Git built in.** A thread works in the project's checkout or in its own worktree. Its changes, runs and checkpoints sit beside it, and you can fork or roll back from any reply.
- **Add agents.** Add any agent from the ACP registry, or a local command, from Settings.

## Run it

```sh
pnpm install
pnpm --filter perch dev      # the window, with the page reloading as you edit
pnpm --filter perch serve    # the backend alone; open the URL it prints in a browser
```

The machine needs Node.js 22.18+ and at least one harness CLI signed in. Without one, the built-in `demo` harness answers with scripted runs. Put `/edit`, `/plan`, `/run`, `/ask`, `/children 2` or `/slow` in a message to see each kind of run.

Data lives in Electron's user data folder (`PERCH_DATA` overrides it; `serve` uses `.perch/`).

## How it is built

Everything a thread is (its runs, timeline, workspace, checkpoints, requests and children) is Nest's record, read over Nest's HTTP routes and event feed. Perch keeps only its projects and the agents added in Settings.

- `electron/`: the window. It starts the backend as a child process and opens the page with its token.
- `server/`: the backend. It makes the Nest (SQLite store, the harnesses, the `coder` agent) and answers `/api/*` (projects, git, files, agents) and `/nest/*` (Nest's own routes).
- `web/`: the page, in React and plain CSS. It decodes every answer with `nest/schemas` and folds the event feed into timelines with Nest's `applyEvent`.

`pnpm --filter perch test` runs the backend over HTTP on the demo harness.
