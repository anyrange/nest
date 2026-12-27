# Perch

A desktop app for coding with any model, built on [Nest](../../README.md). Claude Code, Codex, Antigravity, Pi and any other [ACP](https://agentclientprotocol.com) provider work behind one composer, on your machine and on the others you can `ssh` into.

> [!NOTE]
> A playground, not a product. It exists to put Nest under a real app's load.

## What you get

- **Every model in one place.** Pick any model of any provider in the composer, star the ones you use, and change models mid-thread.
- **Your subscriptions.** Perch drives the CLIs you are already signed in to. Settings shows each provider's account and models, signs it in and updates it.
- **What it costs.** A page of cost and tokens by day, provider and model, and what is left of each plan, with when it runs out at the pace it is used.
- **Threads by project.** A sidebar of projects and their threads, each marked Working, Waiting or Done, and settled threads folded away at the bottom. Drag a thread into the composer to give it as context.
- **Attachments that open.** An image opens in a viewer in the window, with the message's other images beside it; any other file opens in its default app.
- **Answers in place.** Approvals, questions and plans appear in the transcript as the run streams.
- **Git built in.** A thread works in the project's checkout or in its own worktree. Its changes, runs and checkpoints sit beside it, and you can fork or roll back from any reply.
- **Your other machines.** Add one by its SSH host and Perch puts its server there. Pick it at the top of the sidebar and everything in the window (projects, threads, sign-ins, usage) is that machine's; what runs there goes on with the window closed.
- **Threads that start threads.** Ask for one in the chat, on another model or in its own worktree. It appears in the sidebar, and in the transcript where it was started, with what it is doing and then what it answered.
- **Going on past a limit.** A turn at its plan's limit says when it resets and goes on by itself then. Pick another model and send to go on at once: the new model is told what was done.
- **Add providers.** Add a second account, anything in the ACP registry, or a local command, from Settings.

## Run it

```sh
pnpm install
pnpm --filter perch dev      # the window, with the page reloading as you edit
pnpm --filter perch serve    # the backend alone; open the URL it prints in a browser
```

The machine needs Node.js 22.18+ and at least one provider's CLI signed in. Without one, the built-in `demo` provider answers with scripted runs. Put `/edit`, `/plan`, `/run`, `/ask`, `/children 2`, `/thread`, `/workflow`, `/limit` or `/slow` in a message to see each kind of run.

Data lives in Electron's user data folder (`PERCH_DATA` overrides it; `serve` uses `.perch/`).

## How it is built

Everything a thread is (its runs, timeline, workspace, checkpoints, requests and children) is Nest's record, read over Nest's HTTP routes and event feed. So is what Settings sets up: the providers, the starred models and the ones a new thread runs on. Perch keeps only its projects.

- `electron/`: the window. It starts the backend as a child process and opens the page with its token.
- `server/`: the backend. It makes the Nest (SQLite store, the providers, one preset) and answers `/api/*` (projects, git, files) and `/nest/*` (Nest's own routes).
  Each message says what it runs with: its model and settings, access and mode. What they all share (where a thread works, what the model is told of the app, how it hands work on) is the preset `perch`, in `preset.ts`. It has a name because the window sends its messages over HTTP, and because the next process must find it to go on with a run that quitting cut off.
  The same backend runs on another machine: `bundle.ts` makes it into files a bare Node runs, `nest/remote/ssh` puts them there, and the window's requests go through this one (`/nest/machines/:id/app/*`). The window works on one machine at a time, and opens the page again when it changes.
- `web/`: the page, in React. The transcript, the composer, the pickers, the diffs and the context meter are [nestcn](../../packages/components)'s, run from its source; `nestcn.css` gives them Perch's colors. The palette, the sidebar (but for its hover card) and Settings (but for its providers screen) are Perch's own, in plain CSS. It decodes every answer with `nest/schemas` and folds the event feed into timelines with Nest's `applyEvent`.

`pnpm --filter perch test` runs the backend over HTTP on the demo provider.
