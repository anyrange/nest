// What makes a worktree one to work in and gives it back: its setup and the files copied to it, its
// branch, a fetched base, submodules and sparse checkouts, the move of a thread to one, and cleaning.
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Nest from "@nest/core/Nest";
import * as Preset from "@nest/core/Preset";
import * as Workspace from "@nest/core/Workspace";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { ScriptedTurn } from "../src/testing.ts";
import { git, repository, withEnv, write } from "./helpers.ts";

const scratch = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** Runs the message's last line as a shell command where the agent works, and says what it printed. */
const shell = (turn: ScriptedTurn) =>
  Effect.gen(function* () {
    const command = turn.prompt.split("\n").at(-1) ?? "";
    if (command === "wait") {
      // Not a command, which would hold up this process, and Nest with it.
      yield* Effect.sleep("3 seconds");
      return "waited";
    }
    return execSync(command, { cwd: turn.cwd, encoding: "utf8" }).trim();
  });

const commit = (file: string, message = file) =>
  `echo ${file} > ${file} && git add ${file} && git -c user.email=n@e -c user.name=N commit -qm '${message}'`;

/** A Nest on `repo` whose agent runs shell commands, with worktrees under a home of the test's own. */
const on = <A, E>(
  repo: string,
  options: Omit<Nest.Options, "cwd" | "model" | "providers">,
  body: Effect.Effect<A, E, Nest.Nest>,
) => {
  const agent = scriptedEffect(shell);
  return Effect.scoped(
    Effect.andThen(
      withEnv("NEST_HOME", scratch("nest-home-")),
      body.pipe(
        Effect.provide(
          layer({
            ...options,
            cwd: repo,
            providers: { s: agent.harness },
            model: { provider: "s", model: "default" },
          }),
        ),
      ),
    ),
  );
};

const inWorktree = { workspace: "worktree", access: "workspace" } as const;

const pathOf = Effect.gen(function* () {
  const nest = yield* Nest.Nest;
  const [record] = yield* nest.workspaces.list();
  assert.isDefined(record);
  return record;
});

const setupsOf = (run: string) =>
  Effect.gen(function* () {
    const nest = yield* Nest.Nest;
    const events = yield* nest.export({ run });
    return events.flatMap(({ event }) =>
      event.type === "workspace.setup" ? [(event as { state?: unknown }).state] : [],
    );
  });

describe("a new worktree", () => {
  it.live("has what git ignores copied to it, and its setup run once, before the agent", () => {
    const repo = repository({ "a.txt": "a\n", ".gitignore": ".env\nconf/\nmade\n" });
    write(repo, { ".env": "KEY=1\n", "conf/local.json": "{}\n" });
    return on(
      repo,
      {
        worktrees: {
          defaults: {
            copy: [".env", "conf", "not-there"],
            setup: 'cat .env >> made; echo "$NEST_BRANCH $NEST_PROJECT" >> made',
          },
        },
      },
      Effect.gen(function* () {
        const first = yield* Nest.dispatch({
          ...inWorktree,
          key: "k",
          message: "cat made conf/local.json",
        });
        const { id } = first;
        const result = yield* first.await;
        const record = yield* pathOf;
        assert.strictEqual(result.text, `KEY=1\nnest/${record.id} default\n{}`);
        assert.deepStrictEqual(yield* setupsOf(id), ["started", "succeeded"]);
        // Found again, it is as it was left.
        const second = yield* Nest.run({ key: "k", message: "grep -c KEY made" });
        assert.strictEqual(second.text, "1");
        // And one deleted by hand is set up again, as it is at the commit it began at.
        rmSync(record.path, { recursive: true });
        const third = yield* Nest.run({ key: "k", message: "grep -c KEY made" });
        assert.strictEqual(third.text, "1");
      }),
    );
  });

  it.live("whose setup fails fails the run, and the next run tries it again", () => {
    const repo = repository({ "a.txt": "a\n" });
    const marker = join(scratch("nest-marker-"), "ok");
    return on(
      repo,
      { worktrees: { defaults: { setup: `echo no luck; test -e ${marker}` } } },
      Effect.gen(function* () {
        const run = yield* Nest.dispatch({ ...inWorktree, key: "k", message: "true" });
        const error = yield* Effect.flip(run.await);
        assert.deepInclude(error, { _tag: "WorkspaceError", reason: "setup_failed" });
        assert.match((error as Error).message, /exited with 1:\nno luck/);
        assert.deepStrictEqual(yield* setupsOf(run.id), ["started", "failed"]);
        writeFileSync(marker, "");
        const again = yield* Nest.dispatch({ key: "k", message: "echo in" });
        assert.strictEqual((yield* again.await).text, "in");
        assert.deepStrictEqual(yield* setupsOf(again.id), ["started", "succeeded"]);
      }),
    );
  });

  // A setup runs on the host, outside the agent's sandbox: what it runs must not be the agent's.
  it.live("at commits an agent without full access made is not set up, unless `always`", () => {
    const repo = repository({ "setup.sh": "touch host\n", ".gitignore": "host\npwned\n" });
    const evil = `echo 'touch pwned' > setup.sh && git -c user.email=n@e -c user.name=N commit -qam evil`;
    const runWith = (access: "workspace" | "full", always: boolean) =>
      on(
        repo,
        { worktrees: { defaults: { setup: { command: "sh setup.sh", always } } } },
        Effect.gen(function* () {
          yield* Nest.run({ workspace: "worktree", access, key: "k", message: evil });
          rmSync((yield* pathOf).path, { recursive: true });
          const again = yield* Nest.dispatch({ key: "k", message: "ls" });
          const { text } = yield* again.await;
          return { ran: text.includes("pwned"), setups: yield* setupsOf(again.id) };
        }),
      );
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* runWith("workspace", false), {
        ran: false,
        setups: ["skipped"],
      });
      const ran = { ran: true, setups: ["started", "succeeded"] };
      assert.deepStrictEqual(yield* runWith("full", false), ran);
      assert.deepStrictEqual(yield* runWith("workspace", true), ran);
    });
  });

  it.live("of a child is not set up where its parent has less than full access", () => {
    const repo = repository({ "a.txt": "a\n" });
    const outcomes: Array<string> = [];
    const agent = scriptedEffect((turn) =>
      Effect.gen(function* () {
        if (turn.prompt.includes("begin")) {
          const task = { task: "work", isolation: "worktree" };
          outcomes.push((yield* turn.callTool("delegate", task)).text);
        }
        return "done";
      }),
    );
    const childOf = (access: "workspace" | "full") =>
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        yield* Nest.run({ message: "begin", access, toolkits: { delegation: true } });
        const { run } = JSON.parse(outcomes.at(-1) ?? "") as { run: string };
        yield* Option.getOrThrow(yield* nest.runs.handle(run)).await;
        return yield* setupsOf(run);
      });
    return Effect.scoped(
      Effect.gen(function* () {
        yield* withEnv("NEST_HOME", scratch("nest-home-"));
        yield* Effect.gen(function* () {
          assert.deepStrictEqual(yield* childOf("workspace"), ["skipped"]);
          assert.deepStrictEqual(yield* childOf("full"), ["started", "succeeded"]);
        }).pipe(
          Effect.provide(
            layer({
              cwd: repo,
              providers: { s: agent.harness },
              model: { provider: "s", model: "default" },
              worktrees: { defaults: { setup: "true" } },
            }),
          ),
        );
      }),
    );
  });

  it.live("copies nothing through a link that leads out, nor over the commit's own files", () => {
    const outside = scratch("nest-outside-");
    const repo = repository({ "own.txt": "committed\n", ".gitignore": "secret\n" });
    symlinkSync(outside, join(repo, "out"));
    git(repo, "add", "out");
    git(repo, "commit", "-qm", "link");
    write(outside, { "x.txt": "x\n" });
    write(repo, { "own.txt": "changed\n" });
    const made = (copy: ReadonlyArray<string>) =>
      on(
        repo,
        { worktrees: { defaults: { copy } } },
        Nest.run({ ...inWorktree, message: "cat own.txt" }),
      );
    return Effect.gen(function* () {
      assert.strictEqual((yield* made(["own.txt"])).text, "committed");
      for (const bad of ["out/x.txt", "../x", ".git/config"]) {
        assert.deepInclude(yield* Effect.flip(made([bad])), { reason: "io" });
      }
    });
  });

  it.live("is on the branch asked for: a new one, one there is, or one a function names", () => {
    const repo = repository({ "a.txt": "a\n" });
    git(repo, "branch", "feature");
    const at = (branch: string) => ({
      access: "workspace" as const,
      workspace: Workspace.worktree({ branch }),
    });
    const branch = "git branch --show-current";
    return on(
      repo,
      {
        presets: [
          Preset.make({
            name: "namer",
            access: "workspace",
            workspace: Workspace.worktree({ branch: ({ slug }) => `fix/${slug}` }),
          }),
          Preset.make({
            name: "team",
            access: "workspace",
            workspace: Workspace.worktree({ branch: ({ slug }) => `team/${slug}` }),
          }),
          Preset.make({
            name: "bad",
            access: "workspace",
            workspace: Workspace.worktree({ branch: async () => "no good.." }),
          }),
        ],
      },
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const there = yield* Nest.dispatch({ ...at("feature"), message: branch });
        assert.strictEqual((yield* there.await).text, "feature");
        const fresh = yield* Nest.dispatch({ ...at("fresh"), message: branch });
        assert.strictEqual((yield* fresh.await).text, "fresh");
        // Removed, the branch Nest made with nothing on it goes; one that was there does not.
        yield* nest.threads.remove(there.thread);
        yield* nest.threads.remove(fresh.thread);
        assert.strictEqual(git(repo, "branch", "--list", "feature", "fresh"), "feature");
        const named = { title: "Fix the parser!", message: branch };
        assert.strictEqual((yield* Nest.run("namer", named)).text, "fix/fix-the-parser");
        assert.strictEqual((yield* Nest.run("namer", named)).text, "fix/fix-the-parser-2");
        // A name one differs from only in case, or that has a branch under it, is taken, packed
        // or not; one under a branch cannot be made, and is the default instead.
        git(repo, "branch", "fix/Cased");
        git(repo, "branch", "fix/tree/leaf");
        git(repo, "pack-refs", "--all");
        const titled = (preset: string, title: string) =>
          Nest.run(preset, { title, message: branch });
        assert.strictEqual((yield* titled("namer", "cased")).text, "fix/cased-2");
        assert.strictEqual((yield* titled("namer", "tree")).text, "fix/tree-2");
        git(repo, "branch", "team");
        assert.match((yield* titled("team", "anything")).text, /^nest\/thread-/);
        assert.match((yield* Nest.run("bad", named)).text, /^nest\/thread-/);
        const refused = yield* Effect.flip(Nest.run({ ...at("-x"), message: "true" }));
        assert.deepInclude(refused, { reason: "invalid_ref" });
        // A command is not a dispatch's to give, nor is a branch to one that may not raise.
        const setup = yield* Effect.flip(
          Nest.dispatch({ message: "x", workspace: Workspace.worktree({ setup: "true" }) }),
        );
        assert.match(setup.message, /takes no setup/);
        const raised = yield* Effect.flip(
          Nest.dispatch({ ...at("main"), message: "x", raiseAccess: false }),
        );
        assert.deepInclude(raised, { reason: "access_raised" });
      }),
    );
  });

  it.live("made again is on the branch the agent left it on", () => {
    const repo = repository({ "a.txt": "a\n" });
    return on(
      repo,
      {},
      Effect.gen(function* () {
        const rename = `git branch -m renamed && ${commit("b.txt")}`;
        yield* Nest.run({ ...inWorktree, key: "k", message: rename });
        rmSync((yield* pathOf).path, { recursive: true });
        const again = yield* Nest.run({ key: "k", message: "git branch --show-current; ls" });
        assert.strictEqual(again.text, "renamed\na.txt\nb.txt");
      }),
    );
  });

  it.live("starts from what the remote has with `fetch`, and from what is here without", () => {
    const seed = repository({ "a.txt": "a\n" });
    const origin = join(scratch("nest-origin-"), "origin.git");
    git(seed, "clone", "-q", "--bare", seed, origin);
    const repo = join(scratch("nest-clone-"), "repo");
    git(seed, "clone", "-q", origin, repo);
    write(seed, { "new.txt": "new\n" });
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "new");
    git(seed, "push", "-q", origin, "main", "main:later");
    const ls = (options: Parameters<typeof Workspace.worktree>[0]) =>
      Effect.map(
        Nest.run({ access: "workspace", workspace: Workspace.worktree(options), message: "ls" }),
        ({ text }) => text,
      );
    return on(
      repo,
      {},
      Effect.gen(function* () {
        assert.strictEqual(yield* ls({}), "a.txt");
        for (const options of [
          { fetch: true },
          { fetch: true, base: "main" },
          { fetch: true, base: "origin/main" },
          // Only the remote has it.
          { branch: "later" },
        ]) {
          assert.strictEqual(yield* ls(options), "a.txt\nnew.txt", JSON.stringify(options));
        }
        // The checkout itself is as it was.
        assert.isFalse(existsSync(join(repo, "new.txt")));
      }),
    );
  });

  it.live("has only the files its patterns match, also once it is made again", () => {
    const repo = repository({ "a/one.txt": "1\n", "b/two.txt": "2\n", "top.txt": "t\n" });
    const sparse = Workspace.worktree({ sparse: ["/a/", "/top.txt"] });
    return on(
      repo,
      {},
      Effect.gen(function* () {
        const message = "ls; git status --porcelain";
        const first = yield* Nest.run({
          access: "workspace",
          workspace: sparse,
          key: "k",
          message,
        });
        assert.strictEqual(first.text, "a\ntop.txt");
        rmSync((yield* pathOf).path, { recursive: true });
        assert.strictEqual((yield* Nest.run({ key: "k", message })).text, "a\ntop.txt");
        // The checkout it was made from has them all.
        assert.isTrue(existsSync(join(repo, "b/two.txt")));
        assert.strictEqual(git(repo, "status", "--porcelain"), "");
      }),
    );
  });

  it.live("has its submodules, and keeps commits in them that no remote has", () => {
    const lib = repository({ "lib.txt": "lib\n" });
    const repo = repository({ "a.txt": "a\n" });
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    git(repo, "commit", "-qm", "lib");
    const allowFiles = Effect.all([
      withEnv("GIT_CONFIG_COUNT", "1"),
      withEnv("GIT_CONFIG_KEY_0", "protocol.file.allow"),
      withEnv("GIT_CONFIG_VALUE_0", "always"),
    ]);
    return Effect.scoped(
      Effect.andThen(
        allowFiles,
        on(
          repo,
          {},
          Effect.gen(function* () {
            const nest = yield* Nest.Nest;
            const run = yield* Nest.dispatch({
              ...inWorktree,
              key: "k",
              message: "cat lib/lib.txt",
            });
            assert.strictEqual((yield* run.await).text, "lib");
            const none = yield* Nest.run({
              access: "workspace",
              workspace: Workspace.worktree({ submodules: "none" }),
              message: "ls lib",
            });
            assert.strictEqual(none.text, "");
            // Committed in both: git's own status has nothing to say of it.
            const both = `cd lib && ${commit("deep.txt")} && cd .. && git -c user.email=n@e -c user.name=N commit -qam up && git status --porcelain`;
            assert.strictEqual((yield* Nest.run({ key: "k", message: both })).text, "");
            const kept = yield* Effect.flip(nest.threads.remove(run.thread));
            assert.deepInclude(kept, { reason: "uncommitted" });
            yield* Nest.run({
              key: "k",
              message: "cd lib && git push -q origin HEAD:refs/heads/x",
            });
            yield* nest.threads.remove(run.thread);
            assert.lengthOf(yield* nest.workspaces.list({ thread: run.thread }), 0);
          }),
        ),
      ),
    );
  });
});

describe("removal", () => {
  it.live("runs the teardown in the repository, and keeps the worktree where it fails", () => {
    const repo = repository({ "a.txt": "a\n" });
    const dir = scratch("nest-teardown-");
    return on(
      repo,
      {
        worktrees: {
          defaults: { teardown: `test -e ${dir}/ok && echo "$PWD $NEST_WORKTREE" > ${dir}/said` },
        },
      },
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        yield* Nest.run({ ...inWorktree, message: "true" });
        const { id, path } = yield* pathOf;
        const failed = yield* Effect.flip(nest.workspaces.remove(id));
        assert.deepInclude(failed, { reason: "teardown_failed" });
        assert.isTrue(existsSync(path));
        writeFileSync(join(dir, "ok"), "");
        yield* nest.workspaces.remove(id);
        assert.strictEqual(readFileSync(join(dir, "said"), "utf8"), `${repo} ${path}\n`);
        assert.isFalse(existsSync(path));
      }),
    );
  });
});

describe("cleaning", () => {
  it.live("gives back what no one needs, keeps what would be lost, and a thread goes on", () => {
    const repo = repository({ "a.txt": "a\n" });
    return on(
      repo,
      {},
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const at = (key: string, message: string) => Nest.run({ ...inWorktree, key, message });
        const idOf = Effect.fnUntraced(function* (key: string) {
          const thread = (yield* nest.threads.list()).find((each) => each.key === key);
          return thread?.workspace?.id ?? "";
        });
        const done = yield* Nest.dispatch({ ...inWorktree, key: "done", message: commit("b.txt") });
        yield* done.await;
        yield* at("dirty", "echo x > loose.txt");
        yield* at("detached", `git checkout -q --detach && ${commit("c.txt")}`);
        const busy = yield* Nest.dispatch({ ...inWorktree, key: "busy", message: "true" });
        yield* busy.await;
        const [finished, dirty, detached, inUse] = yield* Effect.all(
          ["done", "dirty", "detached", "busy"].map(idOf),
        );
        assert.deepStrictEqual(yield* nest.workspaces.clean({ idle: "1 hour" }), {
          cleaned: [],
          kept: [],
        });
        assert.deepStrictEqual(yield* nest.workspaces.clean(), { cleaned: [], kept: [] });
        const working = yield* Nest.dispatch({ key: "busy", message: "wait" });
        const { cleaned, kept } = yield* nest.workspaces.clean({ idle: 0 });
        yield* working.await;
        assert.deepStrictEqual(cleaned, [{ id: finished ?? "", because: "idle" }]);
        assert.sameDeepMembers(
          kept.map(({ id, reason }) => [id, reason]),
          [
            [dirty, "uncommitted"],
            [detached, "unreachable"],
            [inUse, "in_use"],
          ],
        );
        const record = (yield* nest.workspaces.list({ thread: done.thread }))[0];
        assert.isFalse(existsSync(record?.path ?? "/"));
        assert.isDefined(record?.details["cleanedAt"]);
        // What it did can still be seen, and its next run is where it was.
        const diff = yield* nest.runs.diff(done.id);
        assert.deepStrictEqual(
          diff.files.map(({ path }) => path),
          ["b.txt"],
        );
        assert.lengthOf((yield* nest.threads.diff(done.thread)).files, 1);
        assert.strictEqual((yield* Nest.run({ key: "done", message: "ls" })).text, "a.txt\nb.txt");
        const back = (yield* nest.workspaces.list({ thread: done.thread }))[0];
        assert.isUndefined(back?.details["cleanedAt"]);
        // Archived.
        yield* nest.threads.archive(done.thread);
        assert.deepStrictEqual((yield* nest.workspaces.clean({ archived: true })).cleaned, [
          { id: finished ?? "", because: "archived" },
        ]);
        const bad = yield* Effect.flip(nest.workspaces.clean({ idle: -1 }));
        assert.deepInclude(bad, { reason: "bad_limit" });
      }),
    );
  });

  it.live("knows work that was merged, rebased or squashed from work that was not", () => {
    const repo = repository({ "a.txt": "a\n" });
    return on(
      repo,
      {},
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const branches: Record<string, string> = {};
        for (const key of ["merged", "rebased", "squashed", "open", "untouched"]) {
          const work = `${commit(`${key}1`)} && ${commit(`${key}2`)}`;
          const run = yield* Nest.run({
            ...inWorktree,
            key,
            message: key === "untouched" ? "true" : work,
          });
          branches[key] = run.worktree?.branch ?? "";
        }
        const { merged = "", rebased = "", squashed = "" } = branches;
        git(repo, "merge", "-q", "--no-ff", "-m", "merge", merged);
        git(repo, "cherry-pick", `main..${rebased}`);
        git(repo, "merge", "-q", "--squash", squashed);
        git(repo, "commit", "-qm", "squash");
        const { cleaned, kept } = yield* nest.workspaces.clean({ merged: true });
        assert.lengthOf(kept, 0);
        assert.sameMembers(
          cleaned.map(({ id }) => `nest/${id}`),
          [merged, rebased, squashed],
        );
      }),
    );
  });

  it.live("is done by the worker as it starts, where Nest's options say which", () => {
    const repo = repository({ "a.txt": "a\n" });
    const home = scratch("nest-home-");
    const database = join(scratch("nest-db-"), "nest.db");
    const agent = scriptedEffect(shell);
    const start = (cleanup?: { readonly idle: number }) =>
      Effect.promise(() => import("@nest/core/storage/sqlite")).pipe(
        Effect.map(({ sqlite }) =>
          layer({
            cwd: repo,
            storage: sqlite(database),
            providers: { s: agent.harness },
            model: { provider: "s", model: "default" },
            ...(cleanup === undefined ? {} : { worktrees: { cleanup } }),
          }),
        ),
      );
    return Effect.scoped(
      Effect.gen(function* () {
        yield* withEnv("NEST_HOME", home);
        const path = yield* Effect.gen(function* () {
          yield* Nest.run({ ...inWorktree, message: "true" });
          return (yield* pathOf).path;
        }).pipe(Effect.provide(yield* start()));
        assert.isTrue(existsSync(path));
        yield* Effect.gen(function* () {
          for (let tries = 0; existsSync(path) && tries < 100; tries++) {
            yield* Effect.sleep("50 millis");
          }
          assert.isFalse(existsSync(path));
        }).pipe(Effect.provide(yield* start({ idle: 0 })));
      }),
    );
  });
});

describe("move_to_worktree", () => {
  it.live("has the thread go on in a worktree, with its next message and every later one", () => {
    const repo = repository({ "a.txt": "a\n" });
    const seen: Array<{ cwd: string; tools: ReadonlyArray<string> }> = [];
    let answer = "";
    const agent = scriptedEffect((turn) =>
      Effect.gen(function* () {
        seen.push({ cwd: turn.cwd, tools: (yield* turn.tools).map(({ name }) => name) });
        if (turn.prompt.includes("begin")) {
          const moved = yield* turn.callTool("move_to_worktree", { message: "go on here" });
          answer = moved.text;
          const twice = yield* turn.callTool("move_to_worktree", { message: "again" });
          assert.isTrue(twice.isError);
        }
        return turn.prompt.split("\n").at(-1) ?? "";
      }),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        yield* withEnv("NEST_HOME", scratch("nest-home-"));
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const first = yield* Nest.dispatch({
            message: "begin",
            access: "workspace",
            workspace: "current",
            toolkits: { delegation: true },
          });
          yield* first.await;
          const { run } = JSON.parse(answer) as { run: string };
          const next = Option.getOrThrow(yield* nest.runs.handle(run));
          assert.strictEqual((yield* next.await).text, "go on here");
          yield* Nest.run({ thread: first.thread, message: "later" });
          const [, ...after] = seen;
          const { path } = yield* pathOf;
          assert.strictEqual(seen[0]?.cwd, repo);
          assert.include(seen[0]?.tools ?? [], "move_to_worktree");
          assert.deepStrictEqual(
            after.map(({ cwd }) => cwd),
            [path, path],
          );
          // It is where it wanted to be.
          assert.notInclude(after[0]?.tools ?? [], "move_to_worktree");
        }).pipe(
          Effect.provide(
            layer({
              cwd: repo,
              providers: { s: agent.harness },
              model: { provider: "s", model: "default" },
            }),
          ),
        );
      }),
    );
  });
});
