import { execFileSync, execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Nest from "@nest/core/Nest";
import * as Workspace from "@nest/core/Workspace";
import type * as Project from "../src/project/index.ts";
import { scriptedEffect } from "../src/testing.ts";
import type { Script } from "../src/testing.ts";
import { projectLayer, withEnv } from "./helpers.ts";

const SRC = new URL("../src/effect.ts", import.meta.url).pathname;

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/**
 * A git repository with a Nest project in `project/`: a builder that works in a worktree of its
 * thread's own, and a reader that works where it is sent. `home` is for `NEST_HOME`.
 */
const repository = () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "nest-repo-")));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "nest@example.com");
  git(repo, "config", "user.name", "Nest");
  const project = join(repo, "project");
  for (const [name, options] of [
    ["builder", `{ access: "workspace", workspace: "worktree" }`],
    ["reader", `{ access: "read" }`],
  ] as const) {
    mkdirSync(join(project, "agents", name), { recursive: true });
    writeFileSync(join(project, "agents", name, "instructions.md"), `You are the ${name}.`);
    writeFileSync(
      join(project, "agents", name, "agent.ts"),
      `import { Agent } from ${JSON.stringify(SRC)};\nexport default Agent.make(${options});\n`,
    );
  }
  mkdirSync(join(project, "sub"));
  writeFileSync(join(project, "app.txt"), "base\n");
  writeFileSync(join(project, "sub", "note.txt"), "sub\n");
  writeFileSync(join(repo, ".gitignore"), ".nest\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return { repo, project, home: realpathSync(mkdtempSync(join(tmpdir(), "nest-home-"))) };
};

/**
 * Runs the prompt's last line as a shell command in the session's directory, as a harness's own
 * shell tool would, and answers with where it ran and what it printed.
 */
const shell = (): { harness: ReturnType<typeof scriptedEffect>; script: Script } => {
  const harness: { current?: ReturnType<typeof scriptedEffect> } = {};
  const script: Script = (turn) =>
    Effect.sync(() => {
      const cwd = harness.current?.opened.at(-1)?.cwd ?? "";
      const command = turn.prompt.split("\n").at(-1) ?? "";
      return JSON.stringify({ cwd, output: execSync(command, { cwd, encoding: "utf8" }).trim() });
    });
  harness.current = scriptedEffect(script);
  return { harness: harness.current, script };
};

const said = (text: string) => JSON.parse(text) as { cwd: string; output: string };

const configOf = (harness: ReturnType<typeof scriptedEffect>): Project.Config => ({
  harnesses: { s: harness.harness },
  models: ["s"],
});

describe("workspaces", () => {
  it.live("a worktree run reports its commits, its branch and what it left uncommitted", () => {
    const { project, home } = repository();
    const { harness } = shell();
    const key = randomUUID();
    const commit = (message: string) =>
      `echo ${message} >> app.txt && git -c user.email=n@e -c user.name=N commit -qam '${message}'`;
    return Effect.gen(function* () {
      yield* withEnv("NEST_HOME", home);
      const nest = yield* Nest.Nest;
      const first = yield* Nest.dispatch("builder", {
        key,
        message: `${commit("one")} && ${commit("two")} && echo left > loose.txt`,
      });
      const result = yield* first.await;
      const report = result.worktree;
      assert.isDefined(report);
      assert.match(report?.branch ?? "", /^nest\/builder-/);
      assert.deepStrictEqual(
        report?.commits.map(({ subject }) => subject),
        ["one", "two"],
      );
      assert.match(report?.commits[0]?.sha ?? "", /^[0-9a-f]{40}$/);
      assert.isTrue(report?.uncommitted);
      // The same on the run's record, and to an MCP client.
      assert.deepStrictEqual((yield* first.status).worktree, report);
      const read = yield* nest.tools({ actor: { kind: "user", id: "me" } }).call("read_run", {
        run: first.id,
        events: 0,
      });
      assert.deepStrictEqual(
        (read.structured as { worktree?: unknown } | undefined)?.worktree,
        report,
      );
      // The thread's next run counts from where it began: no commit of its own.
      const second = yield* Nest.run("builder", { key, message: "rm loose.txt" });
      assert.deepStrictEqual(second.worktree?.commits, []);
      assert.isFalse(second.worktree?.uncommitted);
      // A run in the current checkout reports nothing.
      const reader = yield* Nest.run("reader", { message: "true" });
      assert.isUndefined(reader.worktree);
    }).pipe(Effect.provide(projectLayer({ root: project, config: configOf(harness) })));
  });

  it.live("a worktree per thread: the agent works in it, the base is untouched", () => {
    const { repo, project, home } = repository();
    const { harness } = shell();
    const layer = () =>
      projectLayer({ root: project, config: configOf(harness), database: ".nest/nest.db" });
    const key = randomUUID();
    return Effect.gen(function* () {
      yield* withEnv("NEST_HOME", home);
      const first = yield* Effect.gen(function* () {
        const run = yield* Nest.dispatch("builder", {
          key,
          message: "echo changed > app.txt && pwd",
        });
        return { result: yield* run.await, thread: run.thread };
      }).pipe(Effect.provide(layer()));
      const { cwd, output } = said(first.result.text);
      // The agent works in the worktree's copy of the project.
      assert.match(
        cwd,
        new RegExp(`^${home}/worktrees/nest-repo-[^/]+/builder-[a-z0-9-]+/project$`),
      );
      assert.strictEqual(output, cwd);
      assert.strictEqual(readFileSync(join(cwd, "app.txt"), "utf8"), "changed\n");
      assert.strictEqual(readFileSync(join(project, "app.txt"), "utf8"), "base\n");
      assert.strictEqual(git(repo, "status", "--porcelain"), "");

      // A new process goes on in the same worktree, which the store records.
      yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const again = yield* Nest.run("builder", { key, message: "cat app.txt" });
        assert.deepStrictEqual(said(again.text), { cwd, output: "changed" });
        const [record] = yield* nest.workspaces.list();
        assert.strictEqual(record?.kind, "worktree");
        assert.strictEqual(record?.thread, first.thread);
        assert.strictEqual(record?.retain, "thread");
        assert.strictEqual(record?.details["branch"], `nest/${record?.id}`);
        const thread = Option.getOrThrow(yield* nest.threads.read(first.thread));
        assert.strictEqual(thread.thread.workspace?.id, record?.id);

        // Another thread continues in it by its id.
        const other = yield* Nest.dispatch("reader", {
          key: randomUUID(),
          message: "cat app.txt",
          workspace: { worktree: record?.id ?? "" },
        });
        assert.deepStrictEqual(said((yield* other.await).text), { cwd, output: "changed" });
        // A worktree Nest never made is refused at dispatch.
        const unknown = yield* Effect.flip(
          Nest.dispatch("reader", { message: "x", workspace: { worktree: "wt_nope" } }),
        );
        assert.match(unknown.message, /no worktree wt_nope/);

        // Removing one of its threads leaves it to the other.
        yield* nest.threads.remove(first.thread);
        assert.isTrue(existsSync(cwd));
        // Uncommitted work keeps it, and its thread, unless forced.
        const refused = yield* Effect.flip(nest.threads.remove(other.thread));
        assert.match(refused.message, /uncommitted changes/);
        // The files are in the cause: the message is built from the error's fields alone.
        assert.match(((refused as Workspace.WorkspaceError).cause as Error).message, /app.txt/);
        assert.isTrue(existsSync(cwd));
        assert.isTrue(Option.isSome(yield* nest.threads.read(other.thread)));
        yield* nest.threads.remove(other.thread, { force: true });
        assert.isFalse(existsSync(cwd));
        assert.deepStrictEqual(yield* nest.workspaces.list(), []);
        assert.deepStrictEqual(yield* nest.threads.list(), []);
        assert.strictEqual(git(repo, "branch", "--list", "nest/*"), "");
      }).pipe(Effect.provide(layer()));
    }).pipe(Effect.scoped);
  });

  it.live("a worktree kept for a run is removed when it settles; a ref detaches it", () => {
    const { repo, project, home } = repository();
    const { harness } = shell();
    const head = git(repo, "rev-parse", "HEAD");
    return Effect.gen(function* () {
      yield* withEnv("NEST_HOME", home);
      const nest = yield* Nest.Nest;
      const result = yield* Nest.run("reader", {
        message: "git rev-parse HEAD && git status --short --branch",
        workspace: Workspace.worktree({ retain: "run" }),
        ref: "main",
      });
      const { cwd, output } = said(result.text);
      assert.match(cwd, new RegExp(`^${home}/worktrees/`));
      const [commit, status] = output.split("\n");
      assert.strictEqual(commit, head);
      assert.match(status ?? "", /HEAD \(no branch\)/);
      assert.isFalse(existsSync(cwd));
      assert.deepStrictEqual(yield* nest.workspaces.list(), []);
      assert.strictEqual(git(repo, "worktree", "list").split("\n").length, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(projectLayer({ root: project, config: configOf(harness) })),
    );
  });

  it.live("a name a branch and a tag share is the branch's, as a base and as a ref", () => {
    const { repo, project, home } = repository();
    const { harness } = shell();
    // The tag `release` stays at the first commit; the branch `release` moves on.
    git(repo, "tag", "release");
    git(repo, "switch", "-q", "-c", "release");
    git(repo, "commit", "-q", "--allow-empty", "-m", "on the branch");
    const branch = git(repo, "rev-parse", "refs/heads/release");
    git(repo, "switch", "-q", "main");
    const headOf = (options: { base?: string; ref?: string }) =>
      Nest.run("reader", {
        message: "git rev-parse HEAD",
        workspace: Workspace.worktree({
          retain: "run",
          ...(options.base === undefined ? {} : { base: options.base }),
        }),
        ...(options.ref === undefined ? {} : { ref: options.ref }),
      }).pipe(Effect.map((result) => said(result.text).output));
    return Effect.gen(function* () {
      yield* withEnv("NEST_HOME", home);
      assert.strictEqual(yield* headOf({ base: "release" }), branch);
      assert.strictEqual(yield* headOf({ ref: "release" }), branch);
      // A full name still says which.
      assert.strictEqual(
        yield* headOf({ ref: "refs/tags/release" }),
        git(repo, "rev-parse", "refs/tags/release"),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(projectLayer({ root: project, config: configOf(harness) })),
    );
  });

  it.live("current and a path: Nest's own directory, or another", () => {
    const { project } = repository();
    const { harness } = shell();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const here = said((yield* Nest.run("reader", { message: "cat app.txt" })).text);
      assert.deepStrictEqual(here, { cwd: project, output: "base" });
      const there = said(
        (yield* Nest.run("reader", { message: "cat note.txt", workspace: { path: "sub" } })).text,
      );
      assert.deepStrictEqual(there, { cwd: join(project, "sub"), output: "sub" });
      // Neither is recorded: Nest makes nothing to remove.
      assert.deepStrictEqual(yield* nest.workspaces.list(), []);
    }).pipe(
      Effect.scoped,
      Effect.provide(projectLayer({ root: project, config: configOf(harness) })),
    );
  });

  it.live("a command run in a workspace does not inherit Nest's own credentials", () =>
    Effect.gen(function* () {
      yield* withEnv("NEST_MCP_TOKEN", "operator-secret");
      yield* withEnv("NEST_TOKEN", "operator-secret");
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const result = yield* Workspace.run(
        spawner,
        "env",
        ["sh", "-c", 'echo "${NEST_MCP_TOKEN-unset} ${NEST_TOKEN-unset} ${HOME:+home}"'],
        {},
      );
      assert.strictEqual(result.output.trim(), "unset unset home");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("git runs without prompts for a password or passphrase", () => {
    const { project, home } = repository();
    const { harness } = shell();
    // A `git` first on the PATH that writes down its environment, then runs the real one.
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = mkdtempSync(join(tmpdir(), "nest-git-"));
    const log = join(bin, "env.log");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf '%s|%s|%s\\n' "\${GIT_TERMINAL_PROMPT-unset}" "\${GIT_ASKPASS-unset}" "\${SSH_ASKPASS-unset}" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(real)} "$@"\n`,
      { mode: 0o755 },
    );
    return Effect.gen(function* () {
      yield* withEnv("NEST_HOME", home);
      const nest = yield* Nest.Nest;
      // The shell's own commands do not go through Nest: only Nest's git calls are logged.
      yield* withEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
      yield* Nest.run("builder", { message: "true" });
      for (const record of yield* nest.workspaces.list()) {
        yield* nest.workspaces.remove(record.id, { force: true });
      }
      const lines = readFileSync(log, "utf8").trim().split("\n");
      assert.isAbove(lines.length, 3);
      for (const line of lines) {
        assert.strictEqual(line, "0||");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(projectLayer({ root: project, config: configOf(harness) })),
    );
  });

  it("worktree ids are readable and safe", () => {
    assert.match(Workspace.idOf("triage", "thr_Issue42/acme"), /^triage-issue42-acme-[0-9a-f]{8}$/);
    assert.notStrictEqual(Workspace.idOf("a", "x"), Workspace.idOf("b", "x"));
  });

  it.live(
    "a mirror tracks default branch renames, resolves refs/heads/*, and is fetched safely across processes",
    () =>
      Effect.gen(function* () {
        const origin = realpathSync(mkdtempSync(join(tmpdir(), "nest-origin-")));
        git(origin, "init", "--bare", "-q", "-b", "main");
        const seed = realpathSync(mkdtempSync(join(tmpdir(), "nest-seed-")));
        git(seed, "init", "-q", "-b", "main");
        git(seed, "config", "user.email", "nest@example.com");
        git(seed, "config", "user.name", "Nest");
        writeFileSync(join(seed, "a.txt"), "one\n");
        git(seed, "add", ".");
        git(seed, "commit", "-q", "-m", "init");
        git(seed, "remote", "add", "origin", origin);
        git(seed, "push", "-q", "origin", "main");

        const url = `file://${origin}`;
        const home = realpathSync(mkdtempSync(join(tmpdir(), "nest-mirror-home-")));
        const mirrors = join(home, "repos");
        const worktreesDir = join(home, "worktrees");
        const worktrees = yield* Workspace.makeWorktrees;

        const first = yield* worktrees.acquire({
          id: "t1",
          root: seed,
          details: undefined,
          ref: undefined,
          options: { repository: url, mirrors, directory: worktreesDir },
        });
        assert.isTrue(existsSync(first.path));

        // Rename the remote default branch main -> trunk and delete main.
        git(origin, "branch", "-m", "main", "trunk");
        git(origin, "symbolic-ref", "HEAD", "refs/heads/trunk");

        // Default base: "HEAD" and ref: "refs/heads/trunk" must both resolve on the mirror.
        const second = yield* worktrees.acquire({
          id: "t2",
          root: seed,
          details: undefined,
          ref: undefined,
          options: { repository: url, mirrors, directory: worktreesDir },
        });
        assert.isTrue(existsSync(second.path));
        const third = yield* worktrees.acquire({
          id: "t3",
          root: seed,
          details: undefined,
          ref: "refs/heads/trunk",
          options: { repository: url, mirrors, directory: worktreesDir },
        });
        assert.isTrue(existsSync(third.path));

        // Three processes that need the mirror at once.
        const workspaceModule = new URL("../../core/src/Workspace.ts", import.meta.url).href;
        const script = `
        import * as NodeServices from "@effect/platform-node/NodeServices";
        import * as Effect from "effect/Effect";
        import * as Workspace from ${JSON.stringify(workspaceModule)};
        const id = process.argv[1];
        await Effect.runPromise(
          Workspace.makeWorktrees.pipe(
            Effect.flatMap((wt) =>
              wt.acquire({
                id,
                root: ${JSON.stringify(seed)},
                details: undefined,
                ref: undefined,
                options: {
                  repository: ${JSON.stringify(url)},
                  mirrors: ${JSON.stringify(mirrors)},
                  directory: ${JSON.stringify(worktreesDir)},
                },
              }),
            ),
            Effect.provide(NodeServices.layer),
          ),
        );
      `;
        const { spawn } = yield* Effect.promise(() => import("node:child_process"));
        const runChild = (id: string) =>
          Effect.promise(
            () =>
              new Promise<number>((resolve, reject) => {
                const child = spawn(process.execPath, ["--input-type=module", "-e", script, id], {
                  cwd: new URL("..", import.meta.url).pathname,
                  stdio: "pipe",
                });
                let stderr = "";
                child.stderr.on("data", (chunk: Buffer) => {
                  stderr += chunk.toString();
                });
                child.on("error", reject);
                child.on("close", (code) => {
                  if (code !== 0) {
                    reject(new Error(`child ${id} exited ${String(code)}: ${stderr}`));
                  } else {
                    resolve(0);
                  }
                });
              }),
          );
        yield* Effect.all([runChild("p1"), runChild("p2"), runChild("p3")], {
          concurrency: "unbounded",
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("a mirror is fetched while another process is making a worktree of it", () =>
    Effect.gen(function* () {
      const { repo, home } = repository();
      const worktrees = yield* Workspace.makeWorktrees;
      const acquire = (id: string) =>
        worktrees.acquire({
          id,
          root: repo,
          details: undefined,
          ref: undefined,
          options: {
            repository: `file://${repo}`,
            mirrors: join(home, "repos"),
            directory: join(home, "worktrees"),
          },
        });
      const mirror = (yield* acquire("t1")).details["repo"] ?? "";
      // What `git worktree add` has written before it knows the commit.
      const half = join(mirror, "worktrees", "half");
      cpSync(join(mirror, "worktrees", readdirSync(join(mirror, "worktrees"))[0] ?? ""), half, {
        recursive: true,
      });
      writeFileSync(join(half, "HEAD"), `${"0".repeat(40)}\n`);
      const second = yield* Effect.forkChild(acquire("t2"));
      yield* Effect.sleep("300 millis");
      rmSync(half, { recursive: true });
      assert.isTrue(existsSync((yield* Fiber.join(second)).path));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("a mirror handles repositories with more than 32 KB of branch refs", () =>
    Effect.gen(function* () {
      const origin = realpathSync(mkdtempSync(join(tmpdir(), "nest-many-origin-")));
      git(origin, "init", "--bare", "-q", "-b", "trunk");
      const seed = realpathSync(mkdtempSync(join(tmpdir(), "nest-many-seed-")));
      git(seed, "init", "-q", "-b", "trunk");
      git(seed, "config", "user.email", "nest@example.com");
      git(seed, "config", "user.name", "Nest");
      writeFileSync(join(seed, "a.txt"), "one\n");
      git(seed, "add", ".");
      git(seed, "commit", "-q", "-m", "init");
      git(seed, "remote", "add", "origin", origin);
      git(seed, "push", "-q", "origin", "trunk");
      const headSha = git(seed, "rev-parse", "HEAD");

      // Create >40 KB of branch ref names in the origin (exceeding Workspace's 32 KB MAX_OUTPUT).
      const updates = Array.from(
        { length: 900 },
        (_, i) =>
          `create refs/heads/feature/branch-with-long-name-${String(i).padStart(4, "0")} ${headSha}`,
      ).join("\n");
      execFileSync("git", ["-C", origin, "update-ref", "--stdin"], {
        input: `${updates}\n`,
        encoding: "utf8",
      });

      const url = `file://${origin}`;
      const home = realpathSync(mkdtempSync(join(tmpdir(), "nest-many-home-")));
      const mirrors = join(home, "repos");
      const worktreesDir = join(home, "worktrees");
      const worktrees = yield* Workspace.makeWorktrees;

      // Fresh mirror initializes cleanly without materializing remote branches under refs/heads/.
      const first = yield* worktrees.acquire({
        id: "many-1",
        root: seed,
        details: undefined,
        ref: headSha,
        options: { repository: url, mirrors, directory: worktreesDir },
      });
      assert.isTrue(existsSync(first.path));
      const mirrorPath = first.details["repo"]!;
      assert.strictEqual(git(mirrorPath, "for-each-ref", "--format=%(refname)", "refs/heads/"), "");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("makeWorktrees", () => {
    const trees = Effect.gen(function* () {
      const { repo, home } = repository();
      const worktrees = yield* Workspace.makeWorktrees;
      const options = { directory: join(home, "worktrees"), mirrors: join(home, "repos") };
      const acquire = (
        id: string,
        request: Partial<Pick<Workspace.AcquireRequest, "details" | "ref">> = {},
        repository?: string,
      ) =>
        worktrees.acquire({
          id,
          root: repo,
          details: request.details,
          ref: request.ref,
          options: { ...options, ...(repository === undefined ? {} : { repository }) },
        });
      return { repo, home, worktrees, acquire };
    });

    it.live("new files count as uncommitted whatever git's own settings hide, and are kept", () =>
      Effect.gen(function* () {
        const { repo, worktrees, acquire } = yield* trees;
        git(repo, "config", "status.showUntrackedFiles", "no");
        const made = yield* acquire("t1");
        const file = join(made.path, "new.txt");
        writeFileSync(file, "work\n");
        assert.include(yield* worktrees.uncommitted("t1", made.details), "new.txt");
        const start = git(repo, "rev-parse", "HEAD");
        assert.isTrue((yield* worktrees.report("t1", made.path, start)).uncommitted);
        const refused = yield* Effect.flip(worktrees.remove("t1", made.details, false));
        assert.strictEqual(refused.reason, "uncommitted");
        assert.isTrue(existsSync(file));
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("what git warns of or traces is not read as its answer", () =>
      Effect.gen(function* () {
        const { worktrees, acquire } = yield* trees;
        yield* withEnv("GIT_TRACE", "1");
        const made = yield* acquire("t1");
        assert.strictEqual(yield* worktrees.uncommitted("t1", made.details), "");
        yield* worktrees.remove("t1", made.details, false);
        assert.isFalse(existsSync(made.path));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live("a branch whose commits git cannot count is kept", () =>
      Effect.gen(function* () {
        const { repo, worktrees, acquire } = yield* trees;
        const made = yield* acquire("t1");
        yield* worktrees.remove("t1", { ...made.details, baseCommit: "0".repeat(40) }, false);
        assert.include(git(repo, "branch", "--list", "nest/*"), "nest/t1");
        // With nothing on it, for certain, it goes.
        const again = yield* acquire("t1");
        yield* worktrees.remove("t1", again.details, false);
        assert.strictEqual(git(repo, "branch", "--list", "nest/*"), "");
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("a worktree deleted by hand is made again at the run's ref", () =>
      Effect.gen(function* () {
        const { repo, acquire } = yield* trees;
        const made = yield* acquire("t1");
        git(repo, "commit", "-q", "--allow-empty", "-m", "later");
        const later = git(repo, "rev-parse", "HEAD");
        rmSync(made.path, { recursive: true });
        const again = yield* acquire("t1", { details: made.details, ref: "main" });
        assert.strictEqual(git(again.path, "rev-parse", "HEAD"), later);
        assert.strictEqual(again.details["commit"], later);
        // Without one it is on its branch again.
        rmSync(made.path, { recursive: true });
        const back = yield* acquire("t1", { details: made.details });
        assert.strictEqual(git(back.path, "symbolic-ref", "--short", "HEAD"), "nest/t1");
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("a diff's ref that a branch and a tag share is the branch's", () =>
      Effect.gen(function* () {
        const { repo } = yield* trees;
        git(repo, "tag", "release");
        git(repo, "branch", "release");
        git(repo, "switch", "-q", "release");
        git(repo, "commit", "-q", "--allow-empty", "-m", "on the branch");
        assert.strictEqual(
          yield* Workspace.commitAt(repo, "release"),
          git(repo, "rev-parse", "refs/heads/release"),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("a mirror's lock: a wait for it can be interrupted, and a dead holder's is taken", () =>
      Effect.gen(function* () {
        const { repo, home, acquire } = yield* trees;
        const url = `file://${repo}`;
        const mirror = (yield* acquire("t1", {}, url)).details["repo"] ?? "";
        const lock = `${mirror}.lock`;
        assert.isFalse(existsSync(lock));
        // Held by a live process: this one's parent.
        writeFileSync(lock, `${process.ppid}\nanother\n`);
        const waiting = yield* Effect.forkChild(acquire("t2", {}, url));
        yield* Effect.sleep("200 millis");
        assert.isTrue(
          Option.isSome(yield* Fiber.interrupt(waiting).pipe(Effect.timeoutOption("2 seconds"))),
        );
        assert.strictEqual(readFileSync(lock, "utf8"), `${process.ppid}\nanother\n`);
        const dead = Number(execSync("sh -c 'echo $$'", { encoding: "utf8" }));
        writeFileSync(lock, `${dead}\nanother\n`);
        assert.isTrue(existsSync((yield* acquire("t3", {}, url)).path));
        // Nothing of it is left behind.
        assert.deepStrictEqual(
          readdirSync(join(home, "repos")).filter((name) => name.includes(".lock")),
          [],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  });
});
