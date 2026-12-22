// What may be done with a thread between its runs: a copy of it (in the harness's own copy of the
// session, or told what was said), a smaller context, going back to an earlier run with its
// files, what its runs changed, the thread as a chat shows it, and another title.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as Agent from "@nest/core/Agent";
import type * as Events from "@nest/core/Events";
import * as Nest from "@nest/core/Nest";
import * as Timeline from "@nest/core/Timeline";
import { sqlite } from "@nest/core/storage/sqlite";
import * as Workspace from "@nest/core/Workspace";
import { pi } from "@nest/provider-pi/Pi";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Script, ScriptedOptions } from "../src/testing.ts";
import { FAKE_PI, withoutTimeLimit } from "./helpers.ts";

const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A repository with one commit, of `app.txt`. */
const repository = () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "nest-threads-")));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "nest@example.com");
  git(repo, "config", "user.name", "Nest");
  writeFileSync(join(repo, "app.txt"), "v0\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
};

const echo = Agent.make({ name: "echo", instructions: "Echo." });

/** Says its session, and what the session heard before: the last line of each message. */
const remembering: Script = (turn) =>
  Effect.succeed(
    `${turn.session}: ${[...turn.history, turn.prompt].map((prompt) => lastLine(prompt)).join(" | ")}`,
  );

const withNest =
  (
    harness: ReturnType<typeof scriptedEffect>,
    options: Partial<Nest.Options> = {},
    agents: ReadonlyArray<Agent.Any> = [],
  ) =>
  <A, E>(effect: Effect.Effect<A, E, Nest.Nest>) =>
    Effect.provide(
      effect,
      layer({
        agents: [echo, ...agents],
        harnesses: { s: harness.harness },
        models: ["s"],
        ...options,
      }),
    );

/** Dispatches, and waits for the answer: its text, and the run's ids. */
const answered = (nest: Nest.Nest["Service"], agent: string, options: Nest.DispatchOptions) =>
  Effect.gen(function* () {
    const run = yield* nest.dispatch(agent, options);
    const result = yield* run.await;
    return { text: result.text, thread: run.thread, run: run.id };
  });

const threadOf = (nest: Nest.Nest["Service"], id: string) =>
  Effect.map(nest.threads.read(id), (detail) => Option.getOrThrow(detail).thread);

const typesOf = (stored: ReadonlyArray<Events.Stored>) => stored.map(({ event }) => event.type);

describe("threads.fork", () => {
  const scripted = (options: ScriptedOptions) => scriptedEffect(remembering, options);

  it.live(
    "goes on in the harness's own copy of the session, while the thread goes on as it was",
    () => {
      const harness = scripted({ fork: true });
      return Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* answered(nest, "echo", { message: "one" });
        const copy = yield* nest.threads.fork(first.thread, { title: "Another way" });
        assert.notStrictEqual(copy.id, first.thread);
        assert.strictEqual(copy.title, "Another way");
        assert.deepInclude(copy.forkedFrom, { thread: first.thread, run: first.run });
        assert.deepStrictEqual(harness.forks, [{ from: "scripted-1", to: "scripted-2" }]);

        const there = yield* answered(nest, "echo", { thread: copy.id, message: "two" });
        assert.strictEqual(there.text, "scripted-2: one | two");
        const here = yield* answered(nest, "echo", { thread: first.thread, message: "three" });
        assert.strictEqual(here.text, "scripted-1: one | three");
        assert.include(typesOf(yield* nest.export({ thread: copy.id })), "thread.forked");
      }).pipe(withNest(harness));
    },
  );

  it.live("a harness that cannot copy a session tells the copy what was said", () => {
    const harness = scripted({ fork: false });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", { message: "one" });
      const copy = yield* nest.threads.fork(first.thread);
      assert.isUndefined(copy.forkedFrom?.session);
      assert.strictEqual(copy.title, (yield* threadOf(nest, first.thread)).title);
      const there = yield* answered(nest, "echo", { thread: copy.id, message: "two" });
      // A new session, which is told the thread it goes on.
      assert.match(there.text, /^scripted-2: two$/);
      const told = withoutTimeLimit(harness.prompts.at(-1) ?? "");
      assert.match(told, /one/);
      assert.match(told, /two$/);
    }).pipe(withNest(harness));
  });

  it.live("from an earlier run: the copy has what was said up to it", () => {
    const harness = scripted({ fork: true });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", { message: "one" });
      yield* answered(nest, "echo", { thread: first.thread, message: "two" });
      const copy = yield* nest.threads.fork(first.thread, { fromRun: first.run });
      // The session has heard more than the copy has: it is not copied.
      assert.deepStrictEqual(harness.forks, []);
      const there = yield* answered(nest, "echo", { thread: copy.id, message: "three" });
      assert.match(there.text, /^scripted-2: three$/);
      const told = withoutTimeLimit(harness.prompts.at(-1) ?? "");
      assert.match(told, /one/);
      assert.notMatch(told, /\btwo\b/);
      const unknown = yield* Effect.flip(nest.threads.fork(first.thread, { fromRun: "run_nope" }));
      assert.strictEqual(unknown._tag, "UnknownRun");
    }).pipe(withNest(harness));
  });
});

describe("threads.fork, while a run has not ended", () => {
  it.live("copies no further than the runs that ended before it, and refuses one after it", () => {
    let release: (() => void) | undefined;
    const harness = scriptedEffect((turn) =>
      lastLine(turn.prompt) === "hold"
        ? Effect.as(
            Effect.callback<void>((resume) => {
              release = () => resume(Effect.void);
            }),
            "held",
          )
        : Effect.succeed(lastLine(turn.prompt)),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", { message: "one" });
      const held = yield* nest.dispatch("echo", { thread: first.thread, message: "hold" });
      yield* nest
        .events({ run: held.id, types: ["turn.started"] })
        .pipe(Stream.runHead, Effect.timeout("5 seconds"));
      // Queued behind the held one, then cancelled: it has ended, after one that has not.
      const later = yield* nest.dispatch("echo", { thread: first.thread, message: "three" });
      yield* later.cancel();
      assert.strictEqual((yield* later.status).state, "cancelled");

      const copy = yield* nest.threads.fork(first.thread);
      assert.deepInclude(copy.forkedFrom, { thread: first.thread, run: first.run });
      for (const fromRun of [later.id, held.id]) {
        const refused = yield* Effect.flip(nest.threads.fork(first.thread, { fromRun }));
        assert.deepInclude(refused, { _tag: "ThreadError", reason: "busy" });
      }
      release?.();
      yield* held.await;
    }).pipe(withNest(harness));
  });
});

describe("threads.compact", () => {
  it.live("has the harness compact the thread's session, with what to keep", () => {
    const harness = scriptedEffect(remembering, {
      compaction: (session, instructions) => ({
        beforeTokens: 9000,
        afterTokens: 1000,
        summary: `${session} kept ${instructions ?? "all"}`,
      }),
    });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", { message: "one" });
      const result = yield* nest.threads.compact(first.thread, { instructions: "the tests" });
      assert.deepStrictEqual(result, {
        beforeTokens: 9000,
        afterTokens: 1000,
        summary: "scripted-1 kept the tests",
      });
      assert.deepStrictEqual(harness.compactions, [
        { session: "scripted-1", instructions: "the tests" },
      ]);
      const stored = yield* nest.export({ thread: first.thread });
      assert.strictEqual(
        typesOf(stored).filter((type) => type === "compaction.completed").length,
        1,
      );
      // The thread goes on in the same session.
      const next = yield* answered(nest, "echo", { thread: first.thread, message: "two" });
      assert.strictEqual(next.text, "scripted-1: one | two");
    }).pipe(withNest(harness));
  });

  it.live("shows on an ended run what the thread says of it after a timeline was read", () => {
    const harness = scriptedEffect(remembering, {
      compaction: () => ({ beforeTokens: 9000, afterTokens: 1000 }),
    });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const { thread, run } = yield* answered(nest, "echo", { message: "one" });
      const shown = Effect.map(nest.threads.timeline(thread), (timeline) =>
        timeline.runs.map((each) => [
          each.run === run ? "first" : "later",
          ...each.items.map(({ kind }) => kind),
        ]),
      );
      assert.deepStrictEqual(yield* shown, [["first", "message"]]);
      yield* nest.threads.compact(thread);
      assert.deepStrictEqual(yield* shown, [["first", "message", "compaction"]]);
      yield* answered(nest, "echo", { thread, message: "two" });
      const both = [
        ["first", "message", "compaction"],
        ["later", "message"],
      ];
      assert.deepStrictEqual(yield* shown, both);
      // The same objects' worth of work, and the same answer, for one page and for all of them.
      const [last] = (yield* nest.threads.timeline(thread, { limit: 1 })).runs;
      assert.deepStrictEqual(last, (yield* nest.threads.timeline(thread)).runs[1]);
      yield* nest.threads.rollback(thread);
      assert.deepStrictEqual(yield* shown, both.slice(0, 1));
    }).pipe(withNest(harness));
  });

  it.live("a harness that cannot compact says so", () => {
    const harness = scriptedEffect(remembering);
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", { message: "one" });
      const failed = yield* Effect.flip(nest.threads.compact(first.thread));
      assert.deepInclude(failed, { _tag: "UnsupportedCapability", capability: "compaction" });
      assert.match(failed.message, /cannot compact/);
      const missing = yield* Effect.flip(nest.threads.compact("thr_nope"));
      assert.deepInclude(missing, { _tag: "ThreadError", reason: "not_found" });
    }).pipe(withNest(harness));
  });

  it.live("a thread whose session is gone has nothing to compact", () => {
    const harness = scriptedEffect(remembering, { compaction: true, resume: false });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", { message: "one" });
      // Taken back: no run the thread still has had a session.
      yield* nest.threads.rollback(first.thread);
      assert.deepStrictEqual(yield* nest.threads.compact(first.thread), {});
      assert.deepStrictEqual(harness.compactions, []);
    }).pipe(withNest(harness));
  });

  it.live("Pi compacts the session once, and says so once", () => {
    const directory = mkdtempSync(join(tmpdir(), "nest-threads-pi-"));
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", { message: "hello" });
      const result = yield* nest.threads.compact(first.thread, { instructions: "keep it" });
      assert.deepStrictEqual(result, {
        beforeTokens: 9000,
        afterTokens: 1000,
        summary: "Summary (keep it).",
      });
      const stored = yield* nest.export({ thread: first.thread });
      // Pi tells of it with its events too: they are not told again.
      assert.strictEqual(
        typesOf(stored).filter((type) => type === "compaction.completed").length,
        1,
      );
      const next = yield* nest.dispatch("echo", { thread: first.thread, message: "again" });
      yield* next.await;
      assert.notInclude(typesOf(yield* nest.export({ run: next.id })), "compaction.completed");
    }).pipe(
      Effect.provide(
        layer({
          agents: [echo],
          harnesses: {
            pi: pi({ command: process.execPath, args: [FAKE_PI], env: { FAKE_PI_DIR: directory } }),
          },
          models: ["pi"],
        }),
      ),
    );
  });
});

// Checkpoints are git commits: the tests that make several are given longer under load.
describe("threads.rollback", () => {
  /** Writes its message to `app.txt`, in the directory it works in. */
  const writing = () =>
    scriptedEffect((turn) =>
      Effect.sync(() => {
        const line = lastLine(turn.prompt);
        writeFileSync(join(turn.cwd, "app.txt"), `${line}\n`);
        return `${turn.session} wrote ${line}`;
      }),
    );

  it.live(
    "takes the last run back, and its files with it; the next run begins anew",
    () => {
      const repo = repository();
      const harness = writing();
      const keeper = Agent.make({
        name: "keeper",
        instructions: "Write.",
        workspace: { path: repo },
        checkpoints: true,
      });
      return Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* answered(nest, "keeper", { message: "v1" });
        const second = yield* answered(nest, "keeper", { thread: first.thread, message: "v2" });
        assert.strictEqual(readFileSync(join(repo, "app.txt"), "utf8"), "v2\n");
        const checkpoints = (yield* threadOf(nest, first.thread)).checkpoints ?? [];
        assert.deepStrictEqual(
          checkpoints.map(({ run, when }) => [run, when]),
          [
            [first.run, "before"],
            [first.run, "after"],
            [second.run, "before"],
            [second.run, "after"],
          ],
        );
        assert.isAbove(git(repo, "for-each-ref", "refs/nest").split("\n").length, 1);

        // What each run changed, and the thread in all.
        const run2 = yield* nest.runs.diff(second.run);
        assert.deepStrictEqual(
          run2.files.map(({ path, status }) => [path, status]),
          [["app.txt", "modified"]],
        );
        assert.match(run2.patch, /-v1\n\+v2/);
        const all = yield* nest.threads.diff(first.thread);
        assert.match(all.patch, /-v0\n\+v2/);

        const back = yield* nest.threads.rollback(first.thread);
        assert.deepStrictEqual(back.runs, [second.run]);
        assert.strictEqual(back.run, first.run);
        assert.isString(back.checkpoint);
        assert.strictEqual(readFileSync(join(repo, "app.txt"), "utf8"), "v1\n");
        assert.deepStrictEqual(back.thread.rolledBackRuns, [second.run]);

        // The chat no longer has it.
        const timeline = yield* nest.threads.timeline(first.thread);
        assert.deepStrictEqual(
          timeline.runs.map(({ run }) => run),
          [first.run],
        );
        assert.strictEqual(timeline.totalRuns, 1);

        // A new session, told what the thread still has: not the run taken back.
        const third = yield* answered(nest, "keeper", { thread: first.thread, message: "v3" });
        assert.match(third.text, /^scripted-2 wrote v3$/);
        const told = withoutTimeLimit(harness.prompts.at(-1) ?? "");
        assert.match(told, /v1/);
        assert.notMatch(told, /\bv2\b/);

        // Deleting the thread lets its checkpoints go.
        yield* nest.threads.remove(first.thread);
        assert.strictEqual(git(repo, "for-each-ref", "refs/nest"), "");
      }).pipe(withNest(harness, {}, [keeper]));
    },
    60_000,
  );

  it.live(
    "to a run, or refuses one it does not know",
    () => {
      const repo = repository();
      const harness = writing();
      const keeper = Agent.make({
        name: "keeper",
        instructions: "Write.",
        workspace: { path: repo },
        checkpoints: true,
      });
      return Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* answered(nest, "keeper", { message: "v1" });
        const second = yield* answered(nest, "keeper", { thread: first.thread, message: "v2" });
        const third = yield* answered(nest, "keeper", { thread: first.thread, message: "v3" });
        const back = yield* nest.threads.rollback(first.thread, { toRun: first.run });
        assert.deepStrictEqual(back.runs, [second.run, third.run]);
        assert.strictEqual(readFileSync(join(repo, "app.txt"), "utf8"), "v1\n");
        const unknown = yield* Effect.flip(
          nest.threads.rollback(first.thread, { toRun: "run_nope" }),
        );
        assert.strictEqual(unknown._tag, "UnknownRun");
      }).pipe(withNest(harness, {}, [keeper]));
    },
    60_000,
  );

  it.live("without checkpoints, the conversation goes back and the files stay", () => {
    const repo = repository();
    const harness = writing();
    const plain = Agent.make({ name: "plain", instructions: "Write.", workspace: { path: repo } });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "plain", { message: "v1" });
      const back = yield* nest.threads.rollback(first.thread, { force: true });
      assert.deepStrictEqual(back.runs, [first.run]);
      assert.isUndefined(back.checkpoint);
      assert.strictEqual(readFileSync(join(repo, "app.txt"), "utf8"), "v1\n");
      // What is not committed, with nothing kept to compare to.
      const diff = yield* nest.threads.diff(first.thread);
      assert.deepStrictEqual(
        diff.files.map(({ path }) => path),
        ["app.txt"],
      );
    }).pipe(withNest(harness, {}, [plain]));
  });
});

describe("threads.rollback, beside other work", () => {
  it.live(
    "refuses while another thread works in the same directory, and holds the thread meanwhile",
    () => {
      const repo = repository();
      let release: (() => void) | undefined;
      const harness = scriptedEffect((turn) => {
        const line = lastLine(turn.prompt);
        writeFileSync(join(turn.cwd, "app.txt"), `${line}\n`);
        return line === "hold"
          ? Effect.as(
              Effect.callback<void>((resume) => {
                release = () => resume(Effect.void);
              }),
              "held",
            )
          : Effect.succeed(line);
      });
      const keeper = Agent.make({
        name: "keeper",
        instructions: "Write.",
        workspace: { path: repo },
        checkpoints: true,
      });
      return Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* answered(nest, "keeper", { message: "v1" });
        yield* answered(nest, "keeper", { thread: first.thread, message: "v2" });
        // Another thread at work in the same files: they are not put back under it.
        const other = yield* nest.dispatch("keeper", { message: "hold" });
        yield* nest
          .events({ run: other.id, types: ["turn.started"] })
          .pipe(Stream.runHead, Effect.timeout("5 seconds"));
        const refused = yield* Effect.flip(nest.threads.rollback(first.thread));
        assert.deepInclude(refused, { _tag: "ThreadError", reason: "busy" });
        // Even with force: another thread's run is not this one's to cancel.
        const forced = yield* Effect.flip(nest.threads.rollback(first.thread, { force: true }));
        assert.deepInclude(forced, { _tag: "ThreadError", reason: "busy" });
        assert.strictEqual((yield* other.status).state, "running");
        release?.();
        yield* other.await;
        const back = yield* nest.threads.rollback(first.thread);
        assert.strictEqual(readFileSync(join(repo, "app.txt"), "utf8"), "v1\n");
        assert.strictEqual(back.run, first.run);
        // Its hold is gone with it: the thread takes its next message.
        const next = yield* answered(nest, "keeper", { thread: first.thread, message: "v3" });
        assert.strictEqual(next.text, "v3");
      }).pipe(withNest(harness, {}, [keeper]));
    },
    60_000,
  );

  it.live(
    "a checkpoint says where it was taken, and never holds Nest's own files",
    () => {
      const repo = repository();
      mkdirSync(join(repo, ".nest"));
      const database = join(repo, ".nest", "nest.db");
      const harness = scriptedEffect((turn) =>
        Effect.sync(() => {
          const line = lastLine(turn.prompt);
          writeFileSync(join(turn.cwd, "app.txt"), `${line}\n`);
          return line;
        }),
      );
      const keeper = Agent.make({
        name: "keeper",
        instructions: "Write.",
        workspace: { path: repo },
        checkpoints: true,
      });
      return Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* answered(nest, "keeper", { message: "v1" });
        yield* answered(nest, "keeper", { thread: first.thread, message: "v2" });
        const captured = (yield* nest.export({ thread: first.thread }))
          .map(({ event }) => event)
          .filter((event) => event.type === "checkpoint.captured");
        assert.isAbove(captured.length, 0);
        for (const event of captured) {
          assert.deepInclude(event, { path: repo, repository: repo });
          const files = git(repo, "ls-tree", "-r", "--name-only", String(event["commit"]));
          assert.include(files.split("\n"), "app.txt");
          assert.notInclude(files, ".nest/");
        }
        yield* nest.threads.rollback(first.thread);
        assert.strictEqual(readFileSync(join(repo, "app.txt"), "utf8"), "v1\n");
        // The store is as it was: it still reads, and has the rollback.
        assert.deepStrictEqual((yield* threadOf(nest, first.thread)).rolledBackRuns?.length, 1);
        assert.isTrue(existsSync(database));
      }).pipe(withNest(harness, { storage: sqlite(database) }, [keeper]));
    },
    60_000,
  );
});

describe("workspaces.diff", () => {
  it.live(
    "what a worktree has that is not committed",
    () => {
      const repo = repository();
      const harness = scriptedEffect((turn) =>
        Effect.sync(() => {
          writeFileSync(join(turn.cwd, "app.txt"), "changed\n");
          writeFileSync(join(turn.cwd, "new.txt"), "new\n");
          return "Changed.";
        }),
      );
      const worker = Agent.make({
        name: "worker",
        instructions: "Change it.",
        workspace: Workspace.worktree({ repository: repo }),
      });
      return Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* answered(nest, "worker", { message: "go" });
        const [worktree] = yield* nest.workspaces.list();
        assert.isDefined(worktree);
        const diff = yield* nest.workspaces.diff(worktree.id);
        assert.sameDeepMembers(
          diff.files.map(({ path, status }) => [path, status]),
          [
            ["app.txt", "modified"],
            ["new.txt", "untracked"],
          ],
        );
        const tracked = yield* nest.workspaces.diff(worktree.id, { includeUntracked: false });
        assert.deepStrictEqual(
          tracked.files.map(({ path }) => path),
          ["app.txt"],
        );
        // The run worked in it: the same changes, from the commit it began at.
        const run = yield* nest.runs.diff(first.run);
        assert.includeMembers(
          run.files.map(({ path }) => path),
          ["app.txt"],
        );
        // The repository itself is as it was.
        assert.strictEqual(readFileSync(join(repo, "app.txt"), "utf8"), "v0\n");
      }).pipe(withNest(harness, {}, [worker]));
    },
    60_000,
  );
});

describe("what a run ran on", () => {
  it.live("is known of each run of an open session, whose harness says it once", () => {
    const said = { model: "opus", modelName: "Opus 5.6", effort: "medium", effortName: "Medium" };
    const harness = scriptedEffect((turn) =>
      Effect.sync(() => {
        const message = lastLine(turn.prompt);
        if (message === "one") {
          turn.emit({ type: "session.updated", ...said });
        }
        if (message === "three") {
          turn.emit({ type: "session.updated", effort: "high", effortName: "High" });
        }
        return message;
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const { thread } = yield* answered(nest, "echo", { message: "one" });
      const settings: Array<unknown> = [];
      for (const message of ["two", "three", "four"]) {
        const run = yield* nest.dispatch("echo", { thread, message });
        yield* run.await;
        settings.push((yield* run.status).settings);
      }
      const high = { ...said, effort: "high", effortName: "High" };
      assert.deepStrictEqual(settings, [said, high, high]);
      const { runs } = yield* nest.threads.timeline(thread);
      assert.deepStrictEqual(
        runs.map(({ effort }) => effort),
        ["medium", "medium", "high", "high"],
      );
    }).pipe(withNest(harness));
  });
});

describe("threads.timeline mid-turn", () => {
  it.live("has what the turn has said so far, and nothing of it once the turn ends", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          turn.emit({ type: "message.started", item: "m1" });
          turn.emit({ type: "message.delta", item: "m1", text: "Hel" });
          turn.emit({ type: "message.delta", item: "m1", text: "lo" });
          turn.emit({ type: "tool.started", item: "c1", title: "ls", kind: "execute" });
          turn.emit({ type: "tool.output.delta", item: "c1", text: "a.ts" });
          turn.emit({ type: "usage", inputTokens: 7 });
          yield* Deferred.await(release);
          return "Done.";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("echo", { message: "go" });
        const said = (timeline: Timeline.ThreadTimeline) => {
          const items = timeline.runs[0]?.items ?? [];
          const message = items.find((item) => item.kind === "message");
          const tool = items.find((item) => item.kind === "tool");
          return {
            message: message?.kind === "message" ? message.message.text : undefined,
            output: tool?.kind === "tool" ? tool.tool.outputStream : undefined,
            usage: timeline.runs[0]?.usage?.inputTokens,
          };
        };
        const midway = yield* nest.threads.timeline(run.thread).pipe(
          Effect.repeat({
            until: (timeline) => said(timeline).output !== undefined,
            schedule: Schedule.spaced("10 millis"),
          }),
        );
        assert.deepStrictEqual(said(midway), { message: "Hello", output: "a.ts", usage: 7 });
        // The same deltas again, as a feed that overlaps the read may give them, add nothing.
        const overlapped = [
          { type: "message.delta", item: "m1", text: "Hel", offset: 0 },
          { type: "message.delta", item: "m1", text: "lo", offset: 3 },
        ].reduce(
          (timeline, event) =>
            Timeline.applyEvent(timeline, {
              live: true,
              at: new Date().toISOString(),
              project: run.project,
              thread: run.thread,
              run: run.id,
              after: midway.after ?? 0,
              event,
            }),
          midway,
        );
        assert.strictEqual(said(overlapped).message, "Hello");

        yield* Deferred.succeed(release, undefined);
        yield* run.await;
        const ended = yield* nest.threads.timeline(run.thread);
        // That message was never completed: the store has none, and nothing was kept of it.
        assert.deepStrictEqual(
          ended.runs[0]?.items.flatMap((item) =>
            item.kind === "message" ? [item.message.text] : [],
          ),
          ["Done."],
        );
        assert.strictEqual(ended.runs[0]?.text, "Done.");
      }).pipe(withNest(harness));
    }),
  );
});

describe("threads.timeline and threads.rename", () => {
  it.live("a thread as a chat shows it, in pages, under its new title", () => {
    const harness = scriptedEffect((turn) =>
      Effect.sync(() => {
        turn.emit({ type: "plan.updated", steps: [{ text: "Answer", status: "completed" }] });
        return `said ${lastLine(turn.prompt)}`;
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", { message: "one", title: "First title" });
      const second = yield* answered(nest, "echo", { thread: first.thread, message: "two" });
      yield* nest.threads.rename(first.thread, "Better title");
      assert.strictEqual((yield* threadOf(nest, first.thread)).title, "Better title");

      const whole = yield* nest.threads.timeline(first.thread);
      assert.deepInclude(whole, { thread: first.thread, title: "Better title", totalRuns: 2 });
      assert.deepStrictEqual(
        whole.runs.map(({ run, state, prompt, text }) => ({ run, state, prompt, text })),
        [
          { run: first.run, state: "succeeded", prompt: "one", text: "said one" },
          { run: second.run, state: "succeeded", prompt: "two", text: "said two" },
        ],
      );
      const kinds = whole.runs[0]?.items.map((item) => item.kind) ?? [];
      assert.includeMembers(kinds, ["plan", "message"]);

      // The newest first, a page at a time.
      const page = yield* nest.threads.timeline(first.thread, { limit: 1 });
      assert.deepStrictEqual(
        page.runs.map(({ run }) => run),
        [second.run],
      );
      assert.isTrue(page.hasMore);
      const before = yield* nest.threads.timeline(first.thread, {
        limit: 1,
        beforeRun: page.nextCursor!,
      });
      assert.deepStrictEqual(
        before.runs.map(({ run }) => run),
        [first.run],
      );
      assert.isFalse(before.hasMore);

      const missing = yield* Effect.flip(nest.threads.rename("thr_nope", "x"));
      assert.deepInclude(missing, { _tag: "ThreadError", reason: "not_found" });
    }).pipe(withNest(harness));
  });
});
