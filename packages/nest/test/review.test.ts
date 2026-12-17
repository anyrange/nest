// What a review agent needs, in the Effect API: result checks, skills, effort, problem
// reports, the time limit, usage totals, worktrees at a ref, and pauses until a usage limit
// resets.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Agent from "@nest/core/Agent";
import { build, define, HarnessError } from "@nest/core/Harness";
import type { PermissionRequest } from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import * as Policy from "@nest/core/Policy";
import * as Attempt from "@nest/core/Attempt";
import * as Tool from "@nest/core/Tool";
import * as Workspace from "@nest/core/Workspace";
import { memory } from "@nest/core/storage/memory";
import { sqlite } from "@nest/core/storage/sqlite";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Script } from "../src/testing.ts";
import { access, withEnv, withoutTimeLimit } from "./helpers.ts";

const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

const scratch = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

const nestOf = (options: Partial<Nest.Options> & Pick<Nest.Options, "agents" | "harnesses">) =>
  layer({ models: ["s"], storage: memory(), cwd: scratch("nest-cwd-"), ...options });

const Score = Schema.Struct({ score: Schema.Int });

/** A run's stored events, as the store has them once it has ended. */
const eventsOf = (run: Nest.Run<unknown>) =>
  Effect.gen(function* () {
    const stored = yield* (yield* Nest.Nest).export({ run: run.id });
    return stored.map(({ event }) => event);
  });

describe("result checks", () => {
  it.live("a rejected result goes back to the agent; an accepted one may be corrected", () => {
    const seen: Array<Agent.CheckContext<{ readonly repo: string }>> = [];
    const graded = Agent.make({
      name: "graded",
      instructions: "Grade it.",
      result: Score,
      data: Schema.Struct({ repo: Schema.String }),
      check: (value, context) =>
        Effect.sync(() => {
          seen.push(context);
          return value.score < 0
            ? Agent.reject(["score must not be negative", `it was ${value.score}`])
            : value.score > 100
              ? Agent.accept({ score: 100 })
              : Agent.accept();
        }),
    });
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        if (turn.prompt.includes("score must not be negative")) {
          assert.match(turn.prompt, /- it was -1/);
          yield* turn.callTool("submit_result", { score: 150 });
          return "Fixed.";
        }
        yield* turn.callTool("submit_result", { score: -1 });
        return "Done.";
      }),
    );
    return Effect.gen(function* () {
      const run = yield* Nest.dispatch(graded, { message: "grade", data: { repo: "acme/app" } });
      const result = yield* run.await;
      const events = yield* eventsOf(run);
      assert.deepStrictEqual(result.output, { score: 100 });
      assert.deepStrictEqual(
        seen.map(({ attempt, final, data }) => ({ attempt, final, repo: data.repo })),
        [
          { attempt: 1, final: false, repo: "acme/app" },
          { attempt: 2, final: true, repo: "acme/app" },
        ],
      );
      // The check runs where the run works: Nest's own directory here.
      assert.strictEqual(seen[0]?.workspace.kind, "current");
      const rejected = events.filter((event) => event.type === "result.rejected");
      assert.deepStrictEqual(rejected, [
        {
          type: "result.rejected",
          attempt: 1,
          by: "check",
          failures: ["score must not be negative", "it was -1"],
        },
      ]);
    }).pipe(Effect.provide(nestOf({ agents: [graded], harnesses: { s: harness.harness } })));
  });

  it.live("schema and check failures share the retries; the last rejection fails the run", () => {
    const strict = Agent.make({
      name: "strict",
      instructions: "Grade it.",
      result: Score,
      check: () => Effect.succeed(Agent.reject("never good enough")),
    });
    const once = Agent.make({
      name: "once",
      instructions: "Grade it.",
      result: Score,
      resultRetries: 0,
      check: () => Effect.succeed(Agent.reject("no")),
    });
    const throws = Agent.make({
      name: "throws",
      instructions: "Grade it.",
      result: Score,
      check: () => Effect.fail(new Error("the check broke")),
    });
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        // The first answer forgets to submit; the reminder gets a result the check rejects.
        if (lastLine(turn.prompt) === "forget") {
          return "I forgot.";
        }
        yield* turn.callTool("submit_result", { score: 1 });
        return "There.";
      }),
    );
    return Effect.gen(function* () {
      const run = yield* Nest.dispatch(strict, { message: "forget" });
      const failed = yield* Effect.flip(run.await);
      const events = yield* eventsOf(run);
      assert.strictEqual(failed._tag, "NoResult");
      assert.strictEqual(failed._tag === "NoResult" && failed.reason, "rejected");
      assert.match(failed.message, /never good enough/);
      assert.deepStrictEqual(
        events.flatMap((event) =>
          event.type === "result.rejected"
            ? [`${String(event["attempt"])} ${String(event["by"])}`]
            : [],
        ),
        ["1 missing", "2 check"],
      );

      const before = harness.prompts.length;
      const onlyOnce = yield* Effect.flip(Nest.run(once, { message: "submit" }));
      assert.strictEqual(onlyOnce._tag === "NoResult" && onlyOnce.reason, "rejected");
      // With no retries, the agent is not asked again.
      assert.strictEqual(harness.prompts.length - before, 1);

      const broke = yield* Effect.flip(Nest.run(throws, { message: "submit" }));
      assert.strictEqual(broke._tag === "NoResult" && broke.reason, "check_failed");
      assert.match(broke.message, /check/);
    }).pipe(
      Effect.provide(nestOf({ agents: [strict, once, throws], harnesses: { s: harness.harness } })),
    );
  });
});

describe("problem reports, the time limit and usage", () => {
  it.live("report_problem records a problem and the run goes on", () => {
    const reporting = Agent.make({ name: "reporting", instructions: "Work." });
    const quiet = Agent.make({ name: "quiet", instructions: "Work.", reportProblems: false });
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        const names = (yield* turn.tools).map(({ name }) => name);
        if (!names.includes("report_problem")) {
          return names.join(",");
        }
        const said = yield* turn.callTool("report_problem", {
          problem: "README.md is missing.",
          details: "The task says to summarise it.",
        });
        assert.isFalse(said.isError);
        turn.emit({ type: "usage", inputTokens: 10, outputTokens: 2, totalTokens: 12 });
        // A later usage event of the same turn says the turn so far.
        turn.emit({
          type: "usage",
          inputTokens: 20,
          outputTokens: 4,
          totalTokens: 24,
          cost: { amount: 0.5, currency: "USD" },
        });
        return "I could not summarise it.";
      }),
    );
    return Effect.gen(function* () {
      const run = yield* Nest.dispatch(reporting, { message: "summarise" });
      const result = yield* run.await;
      const events = yield* eventsOf(run);
      assert.strictEqual(result.text, "I could not summarise it.");
      assert.deepStrictEqual(result.usage, {
        inputTokens: 20,
        outputTokens: 4,
        totalTokens: 24,
        cost: { amount: 0.5, currency: "USD" },
      });
      assert.deepInclude(events, {
        type: "problem.reported",
        problem: "README.md is missing.",
        details: "The task says to summarise it.",
      });
      const status = yield* run.status;
      assert.strictEqual(status.state, "succeeded");
      assert.deepStrictEqual(
        status.problems.map(({ problem }) => problem),
        ["README.md is missing."],
      );
      assert.deepStrictEqual(status.usage?.totalTokens, 24);

      // The first message says the time limit, in a plain sentence before it.
      const first = harness.prompts[0] ?? "";
      assert.match(
        first,
        /^You have 10 minutes for this message: it started at \d{4}-\d\d-\d\dT[\d:.]+Z, and the turn is stopped at \d{4}-\d\d-\d\dT[\d:.]+Z\.\n\nsummarise$/,
      );
      assert.strictEqual(withoutTimeLimit(first), "summarise");

      const quietly = yield* Nest.run(quiet, { message: "tools" });
      assert.notInclude(quietly.text, "report_problem");
    }).pipe(
      Effect.provide(
        nestOf({
          agents: [reporting, quiet],
          harnesses: { s: harness.harness },
          turnTimeout: "10 minutes",
        }),
      ),
    );
  });

  it("the time limit reads in plain words", () => {
    const start = Date.parse("2026-12-10T09:00:00Z");
    assert.strictEqual(
      Attempt.timeLimitLine(start, 90 * 60_000),
      "You have 1 hour 30 minutes for this message: it started at 2026-12-10T09:00:00.000Z, and the turn is stopped at 2026-12-10T10:30:00.000Z.",
    );
    assert.match(Attempt.timeLimitLine(start, 45_000), /^You have 45 seconds /);
  });
});

describe("effort", () => {
  it.live("a model entry's effort reaches the harness and the run's log", () => {
    const thinker = Agent.make({
      name: "thinker",
      instructions: "Think.",
      models: [{ model: "s/deep", effort: "high" }, "s/fast"],
    });
    const harness = scriptedEffect((turn) => Effect.succeed(`${turn.model} ${turn.effort}`));
    return Effect.gen(function* () {
      const run = yield* Nest.dispatch(thinker, { message: "go" });
      const result = yield* run.await;
      assert.strictEqual(result.text, "deep high");
      const started = (yield* eventsOf(run)).find((event) => event.type === "run.started");
      assert.deepStrictEqual(started?.["models"], [{ model: "s/deep", effort: "high" }, "s/fast"]);
      // A dispatch's own models replace the agent's, effort and all.
      const plain = yield* Nest.run(thinker, {
        message: "go",
        models: ["s/fast"],
      });
      assert.strictEqual(plain.text, "fast undefined");
    }).pipe(Effect.provide(nestOf({ agents: [thinker], harnesses: { s: harness.harness } })));
  });
});

describe("skills", () => {
  const skillsDirectory = () => {
    const root = scratch("nest-skills-");
    for (const [name, description] of [
      ["unslop", "Rewrites prose in plain words."],
      ["run-checks", "Runs the repository's checks."],
    ] as const) {
      mkdirSync(join(root, name));
      writeFileSync(
        join(root, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
      );
    }
    return root;
  };

  it.live("are listed in the instructions, by folder, and a read-only agent may read them", () => {
    const root = skillsDirectory();
    const reader = Agent.make({
      name: "reader",
      instructions: "Review.",
      skills: [root],
      access: "read",
    });
    const asked: Array<string> = [];
    const request = (path: string): Omit<PermissionRequest, "id" | "allowAlways"> => ({
      kind: "other",
      title: `Read ${path}`,
      input: { file_path: path },
    });
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        for (const path of [join(root, "unslop", "SKILL.md"), "/etc/passwd"]) {
          asked.push((yield* turn.ask(request(path)))?.outcome ?? "none");
        }
        return turn.instructions;
      }),
    );
    return Effect.gen(function* () {
      const result = yield* Nest.run(reader, { message: "go" });
      assert.include(
        result.text,
        `- run-checks: Runs the repository's checks. (${join(root, "run-checks")})`,
      );
      assert.include(
        result.text,
        `- unslop: Rewrites prose in plain words. (${join(root, "unslop")})`,
      );
      assert.deepStrictEqual(asked, ["allow_once", "reject"]);
      assert.deepStrictEqual(
        harness.opened[0]?.skills.map(({ name }) => name),
        ["run-checks", "unslop"],
      );
    }).pipe(Effect.provide(nestOf({ agents: [reader], harnesses: { s: harness.harness } })));
  });

  it.live("a harness with skills of its own gets them, not a listing", () => {
    const root = skillsDirectory();
    const agent = Agent.make({
      name: "native",
      instructions: "Review.",
      skills: [join(root, "unslop")],
    });
    const scripted = scriptedEffect((turn) => Effect.succeed(turn.instructions));
    const native = define(
      Effect.map(build(scripted.harness), (harness) => ({
        ...harness,
        capabilities: { ...harness.capabilities, nativeSkills: true },
      })),
    );
    return Effect.gen(function* () {
      const result = yield* Nest.run(agent, { message: "go" });
      assert.notInclude(result.text, "unslop");
      assert.deepStrictEqual(scripted.opened[0]?.skills, [
        {
          name: "unslop",
          description: "Rewrites prose in plain words.",
          path: join(root, "unslop"),
        },
      ]);
    }).pipe(Effect.provide(nestOf({ agents: [agent], harnesses: { s: native } })));
  });

  it.effect("a path that is not a skill is refused when Nest starts", () =>
    Effect.gen(function* () {
      const agent = Agent.make({
        name: "broken",
        instructions: "x",
        skills: ["/nonexistent/skill"],
      });
      const exit = yield* Effect.exit(
        Layer.build(
          nestOf({
            agents: [agent],
            harnesses: { s: scriptedEffect(() => Effect.succeed("")).harness },
          }),
        ),
      ).pipe(Effect.scoped);
      assert.isTrue(Exit.isFailure(exit));
      assert.match(String(Exit.isFailure(exit) ? exit.cause : ""), /bad_skill|not a skill/);
    }),
  );
});

describe("a worktree at a ref", () => {
  /** A bare repository as the remote, with `main` and a `feature` branch one commit ahead. */
  const remote = () => {
    const work = scratch("nest-work-");
    git(work, "init", "-q", "-b", "main");
    git(work, "config", "user.email", "nest@example.com");
    git(work, "config", "user.name", "Nest");
    writeFileSync(join(work, "app.ts"), "export const answer = 41;\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "init");
    git(work, "checkout", "-q", "-b", "feature");
    writeFileSync(join(work, "app.ts"), "export const answer = 42;\n");
    git(work, "commit", "-q", "-am", "feature");
    const bare = join(scratch("nest-remote-"), "app.git");
    execFileSync("git", ["clone", "-q", "--bare", work, bare]);
    return { work, bare, url: `file://${bare}` };
  };

  it.live(
    "is made from the data's repository, at the dispatch's ref, and goes when the run ends",
    () => {
      const { work, bare, url } = remote();
      const directory = scratch("nest-trees-");
      const mirrors = scratch("nest-mirrors-");
      const review = Agent.make({
        name: "review",
        instructions: "Review.",
        access: "read",
        data: Schema.Struct({ url: Schema.String }),
        workspace: (data) =>
          Workspace.worktree({ repository: data.url, directory, mirrors, retain: "run" }),
      });
      const seen: Array<{ cwd: string; head: string; app: string }> = [];
      const harness = scriptedEffect((turn) =>
        Effect.sync(() => {
          seen.push({
            cwd: turn.cwd,
            head: git(turn.cwd, "rev-parse", "HEAD"),
            app: execFileSync("cat", ["app.ts"], { cwd: turn.cwd, encoding: "utf8" }).trim(),
          });
          return "Looked.";
        }),
      );
      const thread = randomUUID();
      return Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* Nest.dispatch(review, {
          key: thread,
          message: "review",
          data: { url },
          ref: "feature",
        });
        yield* first.await;
        assert.strictEqual(seen[0]?.app, "export const answer = 42;");
        assert.strictEqual(seen[0]?.head, git(bare, "rev-parse", "feature"));
        assert.isTrue(seen[0]?.cwd.startsWith(directory));
        // Removed when the run ended, and its record with it.
        assert.isFalse(existsSync(seen[0]?.cwd ?? ""));
        assert.deepStrictEqual(yield* nest.workspaces.list(), []);
        const started = (yield* eventsOf(first)).find((event) => event.type === "run.started");
        assert.strictEqual(started?.["ref"], "feature");

        // The remote moves on; the next run, with no ref, goes on at the thread's last one,
        // fetched again.
        writeFileSync(join(work, "app.ts"), "export const answer = 43;\n");
        git(work, "commit", "-q", "-am", "more");
        git(work, "push", "-q", bare, "feature");
        yield* Nest.run(review, { key: thread, message: "again" });
        assert.strictEqual(seen[1]?.app, "export const answer = 43;");
        assert.isFalse(existsSync(seen[1]?.cwd ?? ""));
        const detail = yield* nest.threads.read(first.thread);
        assert.deepStrictEqual(
          detail._tag === "Some" ? detail.value.runs.map(({ ref }) => ref) : [],
          ["feature", "feature"],
        );

        // A ref the repository does not have fails the run; an option-like one is refused.
        const missing = yield* Effect.flip(
          Nest.run(review, { key: thread, message: "x", ref: "nope" }),
        );
        assert.match(missing.message, /"nope" is not a ref/);
        const optionLike = yield* Effect.flip(
          nest.dispatch(review, { key: thread, message: "x", ref: "--upload-pack=x" }),
        );
        assert.strictEqual(optionLike._tag, "InvalidDispatch");
        // The mirror stays, for the next review of the repository.
        assert.lengthOf(readdirSync(mirrors), 1);
      }).pipe(
        Effect.provide(nestOf({ agents: [review], harnesses: { s: harness.harness } })),
        Effect.ensuring(Effect.sync(() => execFileSync("rm", ["-rf", directory, mirrors]))),
      );
    },
  );

  it.live("a second worktree of a URL leaves the first's commits on its branch", () => {
    const { bare, url } = remote();
    const directory = scratch("nest-trees-");
    const mirrors = scratch("nest-mirrors-");
    const writer = Agent.make({
      name: "writer",
      instructions: "Write.",
      access: "workspace",
      data: Schema.Struct({ url: Schema.String }),
      workspace: (data) => Workspace.worktree({ repository: data.url, directory, mirrors }),
    });
    const harness = scriptedEffect((turn) =>
      Effect.sync(() => {
        if (turn.prompt.endsWith("commit")) {
          writeFileSync(join(turn.cwd, "note.md"), "mine\n");
          git(turn.cwd, "add", "note.md");
          git(
            turn.cwd,
            "-c",
            "user.email=nest@example.com",
            "-c",
            "user.name=Nest",
            "commit",
            "-q",
            "-m",
            "a note",
          );
        }
        return git(turn.cwd, "rev-parse", "HEAD");
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* Nest.run(writer, { message: "commit", data: { url } });
      const [made] = yield* nest.workspaces.list();
      const branch = made?.details["branch"] ?? "";
      assert.match(branch, /^nest\//);
      // A second thread on the same URL fetches the mirror again.
      yield* Nest.run(writer, { message: "look", data: { url } });
      const mirror = join(mirrors, readdirSync(mirrors)[0] ?? "");
      assert.strictEqual(git(mirror, "rev-parse", `refs/heads/${branch}`), first.text);
      assert.strictEqual(git(mirror, "log", "-1", "--format=%s", branch), "a note");
      assert.strictEqual(git(bare, "rev-parse", "main"), git(mirror, "rev-parse", "origin/main"));

      // A mirror an older Nest made (`clone --mirror`) is moved to this layout at its next fetch,
      // keeping Nest's own branches.
      git(mirror, "config", "--unset", "nest.layout");
      git(mirror, "config", "remote.origin.mirror", "true");
      git(mirror, "config", "--replace-all", "remote.origin.fetch", "+refs/*:refs/*");
      git(mirror, "update-ref", "refs/heads/main", git(bare, "rev-parse", "main"));
      git(mirror, "update-ref", "refs/heads/nest/old", first.text);
      yield* Nest.run(writer, { message: "look", data: { url } });
      assert.strictEqual(git(mirror, "rev-parse", "refs/heads/nest/old"), first.text);
      assert.strictEqual(git(mirror, "rev-parse", `refs/heads/${branch}`), first.text);
      assert.strictEqual(git(mirror, "config", "nest.layout"), "2");
      assert.notInclude(git(mirror, "config", "--list"), "remote.origin.mirror");
      assert.notInclude(git(mirror, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
    }).pipe(
      Effect.provide(nestOf({ agents: [writer], harnesses: { s: harness.harness } })),
      Effect.ensuring(Effect.sync(() => execFileSync("rm", ["-rf", directory, mirrors]))),
    );
  });

  it.live("a URL with a credential in it is refused, before git sees it", () => {
    const directory = scratch("nest-trees-");
    const review = Agent.make({
      name: "review",
      instructions: "Review.",
      workspace: Workspace.worktree({
        repository: "https://x-access-token:secret@example.com/acme/app.git",
        directory,
        mirrors: directory,
      }),
    });
    const harness = scriptedEffect(() => Effect.succeed("never"));
    return Effect.gen(function* () {
      const failed = yield* Effect.flip(Nest.run(review, { message: "x", ref: "main" }));
      assert.match(failed.message, /must not carry a credential/);
      assert.notInclude(failed.message, "secret");
      assert.deepStrictEqual(harness.prompts, []);
    }).pipe(Effect.provide(nestOf({ agents: [review], harnesses: { s: harness.harness } })));
  });

  it("tells a URL from a path, and a credential in it", () => {
    assert.isTrue(Workspace.isUrl("https://github.com/acme/app.git"));
    assert.isTrue(Workspace.isUrl("git@github.com:acme/app.git"));
    assert.isTrue(Workspace.isUrl("file:///srv/app.git"));
    assert.isFalse(Workspace.isUrl("/srv/app"));
    assert.isFalse(Workspace.isUrl("../app"));
    assert.isTrue(Workspace.hasCredential("https://token@github.com/acme/app.git"));
    assert.isTrue(Workspace.hasCredential("https://user:pass@github.com/acme/app.git"));
    assert.isTrue(Workspace.hasCredential("ssh://git:pass@github.com/acme/app.git"));
    assert.isFalse(Workspace.hasCredential("ssh://git@github.com/acme/app.git"));
    assert.isFalse(Workspace.hasCredential("git@github.com:acme/app.git"));
    assert.isFalse(Workspace.hasCredential("https://github.com/acme/app.git"));
  });

  it.live("a ref needs a worktree", () => {
    const plain = Agent.make({ name: "plain", instructions: "x" });
    const harness = scriptedEffect(() => Effect.succeed("x"));
    return Effect.gen(function* () {
      const refused = yield* Effect.flip(Nest.dispatch(plain, { message: "x", ref: "main" }));
      assert.strictEqual(refused._tag, "InvalidDispatch");
    }).pipe(Effect.provide(nestOf({ agents: [plain], harnesses: { s: harness.harness } })));
  });
});

describe("a worktree of a private repository, by its URL", () => {
  /** A bare repository, as the remote, with `main` and a pull request's head in `refs/pull/7/head`. */
  const remote = () => {
    const work = scratch("nest-work-");
    git(work, "init", "-q", "-b", "main");
    git(work, "config", "user.email", "nest@example.com");
    git(work, "config", "user.name", "Nest");
    writeFileSync(join(work, "app.ts"), "export const answer = 41;\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "init");
    const bare = join(scratch("nest-remote-"), "app.git");
    execFileSync("git", ["clone", "-q", "--bare", work, bare]);
    git(work, "checkout", "-q", "-b", "fork");
    writeFileSync(join(work, "app.ts"), "export const answer = 42;\n");
    git(work, "commit", "-q", "-am", "fork");
    git(work, "push", "-q", bare, "fork:refs/pull/7/head");
    return { bare, head: git(work, "rev-parse", "HEAD") };
  };

  /**
   * A `git` first on the PATH that writes down its arguments and the credential git is given,
   * then runs the real one.
   */
  const recordingGit = () => {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = scratch("nest-git-");
    const log = join(bin, "git.log");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf 'argv %s\\n' "$*" >> ${JSON.stringify(log)}\nprintf 'env %s|%s|%s\\n' "\${GIT_CONFIG_COUNT-}" "\${GIT_CONFIG_KEY_1-}" "\${GIT_CONFIG_VALUE_1-}" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(real)} "$@"\n`,
      { mode: 0o755 },
    );
    return { bin, log };
  };

  const URL_ = "https://git.example.test/acme/app.git";
  const SECRET = "ghs_installation-token-1234";

  it.live("asks for the credential before each clone and fetch, and keeps it nowhere", () => {
    const { bare, head } = remote();
    const { bin, log } = recordingGit();
    const directory = scratch("nest-trees-");
    const mirrors = scratch("nest-mirrors-");
    let asked = 0;
    const review = Agent.make({
      name: "review",
      instructions: "Review.",
      access: "read",
      workspace: Workspace.worktree({
        repository: URL_,
        directory,
        mirrors,
        retain: "run",
        auth: async () => {
          asked++;
          return { username: "x-access-token", password: SECRET };
        },
      }),
    });
    const seen: Array<string> = [];
    const harness = scriptedEffect((turn) =>
      Effect.sync(() => {
        seen.push(
          execFileSync("cat", ["app.ts"], { cwd: turn.cwd, encoding: "utf8" }).trim(),
          // What the agent can see of git's config has no credential.
          git(turn.cwd, "config", "--list", "--show-origin"),
        );
        return "Looked.";
      }),
    );
    const thread = randomUUID();
    return Effect.gen(function* () {
      yield* withEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
      // The environment's own config comes first: the URL is the bare repository, here.
      yield* withEnv("GIT_CONFIG_COUNT", "1");
      yield* withEnv("GIT_CONFIG_KEY_0", `url.file://${bare}.insteadOf`);
      yield* withEnv("GIT_CONFIG_VALUE_0", URL_);
      const nest = yield* Nest.Nest;
      const first = yield* Nest.dispatch(review, { key: thread, message: "review", ref: head });
      yield* first.await;
      const stored = yield* nest.workspaces.list();
      const second = yield* Nest.dispatch(review, { key: thread, message: "again" });
      yield* second.await;
      const events = [...(yield* eventsOf(first)), ...(yield* eventsOf(second))];
      assert.strictEqual(seen[0], "export const answer = 42;");
      assert.strictEqual(asked, 2);

      const lines = readFileSync(log, "utf8").trim().split("\n");
      const header = `Authorization: Basic ${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}`;
      const withCredential = lines.flatMap((line, index) =>
        line.startsWith("env ") && line.endsWith(header) ? [lines[index - 1] ?? ""] : [],
      );
      // The clone and the fetch of its pull requests, then the next run's fetch: those
      // commands only, with the header for the host only.
      assert.lengthOf(withCredential, 3);
      assert.match(withCredential[0] ?? "", /^argv clone --bare/);
      assert.match(withCredential[1] ?? "", /fetch --prune/);
      assert.match(withCredential[2] ?? "", /fetch --prune/);
      assert.include(lines, `env 2|http.https://git.example.test/.extraHeader|${header}`);
      const everything = [
        lines.filter((line) => line.startsWith("argv ")).join("\n"),
        readFileSync(join(mirrors, readdirSync(mirrors)[0] ?? "", "config"), "utf8"),
        JSON.stringify(stored),
        JSON.stringify(events),
        JSON.stringify(yield* nest.threads.read(first.thread)),
        JSON.stringify(yield* nest.export({ thread: first.thread })),
        ...seen,
      ].join("\n");
      assert.notInclude(everything, SECRET);
      assert.notInclude(everything, Buffer.from(`x-access-token:${SECRET}`).toString("base64"));
      // The mirror keeps every ref, a pull request's head too.
      assert.strictEqual(
        git(join(mirrors, readdirSync(mirrors)[0] ?? ""), "rev-parse", "refs/pull/7/head"),
        head,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(nestOf({ agents: [review], harnesses: { s: harness.harness } })),
    );
  });

  it.live("a failed auth fails the run as a WorkspaceError, without its words", () => {
    const directory = scratch("nest-trees-");
    const review = (auth: Workspace.GitAuth, repository = URL_) =>
      Agent.make({
        name: "review",
        instructions: "Review.",
        access: "read",
        workspace: Workspace.worktree({ repository, directory, mirrors: directory, auth }),
      });
    const thrown = review(async () => {
      throw new Error(`token service said ${SECRET}`);
    });
    const failed = review(
      Effect.fail(new Workspace.WorkspaceError({ workspace: "kesha", reason: "command_failed" })),
    );
    const redacted = review(
      Effect.succeed({ username: "x", password: Redacted.make(SECRET) }),
      `file://${directory}/nowhere.git`,
    );
    const harness = scriptedEffect(() => Effect.succeed("never"));
    const runOf = (agent: Agent.Agent<string, undefined>) =>
      Effect.flip(
        Effect.provide(
          Nest.run(agent, { message: "x" }),
          nestOf({ agents: [agent], harnesses: { s: harness.harness } }),
        ),
      );
    return Effect.gen(function* () {
      for (const agent of [thrown, failed, redacted]) {
        const error = yield* runOf(agent);
        assert.instanceOf(error, Workspace.WorkspaceError);
        assert.strictEqual(error._tag === "WorkspaceError" && error.reason, "auth");
        assert.match(error.message, /auth failed/);
        assert.notInclude(error.message, SECRET);
      }
      assert.deepStrictEqual(harness.prompts, []);
    });
  });

  it.live("a clone that times out leaves no mirror; a later one with more time makes it", () => {
    const { bare, head } = remote();
    const url = `file://${bare}`;
    // A `git` whose clone finishes, then hangs while `slow` is there: the clone is on disk when
    // the time runs out.
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = scratch("nest-git-");
    const slow = join(bin, "slow");
    writeFileSync(slow, "");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = clone ] && [ -e ${JSON.stringify(slow)} ]; then ${JSON.stringify(real)} "$@"; sleep 30; exit 0; fi\nexec ${JSON.stringify(real)} "$@"\n`,
      { mode: 0o755 },
    );
    const directory = scratch("nest-trees-");
    const mirrors = scratch("nest-mirrors-");
    const review = (mirrorTimeout: Workspace.WorktreeOptions["mirrorTimeout"]) =>
      Agent.make({
        name: "review",
        instructions: "Review.",
        access: "read",
        workspace: Workspace.worktree({
          repository: url,
          directory,
          mirrors,
          retain: "run",
          mirrorTimeout,
        }),
      });
    const seen: Array<string> = [];
    const harness = scriptedEffect((turn) =>
      Effect.sync(() => {
        seen.push(git(turn.cwd, "rev-parse", "HEAD"));
        return "Looked.";
      }),
    );
    const runOf = (agent: Agent.Agent<string, undefined>) =>
      Effect.provide(
        Nest.run(agent, { message: "x", ref: head }),
        nestOf({ agents: [agent], harnesses: { s: harness.harness } }),
      );
    return Effect.gen(function* () {
      yield* withEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
      const failed = yield* Effect.flip(runOf(review("300 millis")));
      assert.instanceOf(failed, Workspace.WorkspaceError);
      // Read back from the store, without its cause (which says the clone timed out).
      assert.strictEqual(failed._tag === "WorkspaceError" && failed.reason, "command_failed");
      // Nothing is left in the mirrors' directory, not even the part that was cloned.
      assert.deepStrictEqual(readdirSync(mirrors), []);
      assert.deepStrictEqual(harness.prompts, []);

      execFileSync("rm", [slow]);
      yield* runOf(review(undefined));
      assert.deepStrictEqual(seen, [head]);
      assert.lengthOf(readdirSync(mirrors), 1);
      assert.notInclude(readdirSync(mirrors)[0] ?? "", "partial");
      assert.strictEqual(
        git(join(mirrors, readdirSync(mirrors)[0] ?? ""), "rev-parse", "refs/pull/7/head"),
        head,
      );
    }).pipe(
      Effect.scoped,
      Effect.ensuring(Effect.sync(() => execFileSync("rm", ["-rf", directory, mirrors, bin]))),
    );
  });

  it("puts the credential in one command's environment, after the environment's own config", () => {
    const env = Workspace.authEnv(
      "https://github.com/acme/app.git",
      { username: "x-access-token", password: Redacted.make("t") },
      { GIT_CONFIG_COUNT: "2" },
    );
    assert.deepInclude(env, {
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_2: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_2: `Authorization: Basic ${Buffer.from("x-access-token:t").toString("base64")}`,
      GIT_TRACE_CURL: undefined,
    });
  });
});

describe("tools in the run's workspace", () => {
  it.live("a trusted tool reads the worktree at its commit for a read-only agent", () => {
    const work = scratch("nest-work-");
    git(work, "init", "-q", "-b", "main");
    git(work, "config", "user.email", "nest@example.com");
    git(work, "config", "user.name", "Nest");
    writeFileSync(join(work, "app.ts"), "export const answer = 41;\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "init");
    const base = git(work, "rev-parse", "HEAD");
    writeFileSync(join(work, "app.ts"), "export const answer = 42;\n");
    git(work, "commit", "-q", "-am", "change");
    const directory = scratch("nest-trees-");
    const readFileAt = Tool.make("read_file_at", {
      description: "Reads a file at a commit.",
      input: Schema.Struct({ commit: Schema.String, path: Schema.String }),
      run: ({ commit, path }) =>
        Effect.gen(function* () {
          const { workspace } = yield* Tool.ToolContext;
          const shown = yield* workspace.exec('git show "$COMMIT:$FILE"', {
            env: { COMMIT: commit, FILE: path },
          });
          return shown.output;
        }),
    });
    const review = Agent.make({
      name: "review",
      instructions: "Review.",
      access: "read",
      tools: [readFileAt],
      workspace: Workspace.worktree({ repository: work, directory, retain: "run" }),
    });
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        return (yield* turn.callTool("read_file_at", { commit: base, path: "app.ts" })).text;
      }),
    );
    return Effect.gen(function* () {
      const result = yield* Nest.run(review, { message: "x", ref: "main" });
      assert.strictEqual(result.text.trim(), "export const answer = 41;");
    }).pipe(Effect.provide(nestOf({ agents: [review], harnesses: { s: harness.harness } })));
  });
});

describe("read access reads only where the agent works", () => {
  it.live("a read or search outside the working directory and the skills is refused", () => {
    const cwd = scratch("nest-cwd-");
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "app.ts"), "x\n");
    const outside = scratch("nest-secrets-");
    writeFileSync(join(outside, "app.pem"), "key\n");
    symlinkSync(outside, join(cwd, "linked"));
    const skills = scratch("nest-skills-");
    mkdirSync(join(skills, "unslop"));
    writeFileSync(join(skills, "unslop", "SKILL.md"), "---\ndescription: Plain.\n---\n");
    const reader = Agent.make({
      name: "reader",
      instructions: "Review.",
      access: "read",
      skills: [join(skills, "unslop")],
    });
    const asked: Array<[string, unknown, string]> = [
      ["read", { file_path: "src/app.ts" }, "allow_once"],
      ["read", { file_path: join(cwd, "src", "app.ts") }, "allow_once"],
      ["search", { pattern: "/api/", path: "src" }, "allow_once"],
      ["search", { pattern: "TODO" }, "allow_once"],
      ["read", undefined, "allow_once"],
      ["read", { file_path: join(skills, "unslop", "SKILL.md") }, "allow_once"],
      ["read", { file_path: join(outside, "app.pem") }, "reject"],
      ["read", { file_path: "../../etc/passwd" }, "reject"],
      ["read", { file_path: "src/../../x" }, "reject"],
      ["read", { file_path: "~/.ssh/id_rsa" }, "reject"],
      ["read", { file_path: "linked/app.pem" }, "reject"],
      ["search", { pattern: "key", path: homedir() }, "reject"],
      ["read", `${"x".repeat(9000)} [... 1 more characters]`, "reject"],
    ];
    const answers: Array<string> = [];
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        for (const [kind, input] of asked) {
          const decision = yield* turn.ask({
            kind,
            title: kind,
            ...(input === undefined ? {} : { input }),
          });
          answers.push(decision?.outcome ?? "none");
        }
        // Glob's pattern is a path where it is absolute.
        const glob = yield* turn.ask({
          kind: "search",
          title: "Find",
          tool: "Glob",
          input: { pattern: `${outside}/**` },
        });
        answers.push(glob?.outcome ?? "none");
        return "done";
      }),
    );
    return Effect.gen(function* () {
      yield* Nest.run(reader, { message: "go" });
      assert.deepStrictEqual(answers, [...asked.map(([, , expected]) => expected), "reject"]);
    }).pipe(
      Effect.provide(
        layer({
          models: ["s"],
          storage: memory(),
          cwd,
          agents: [reader],
          harnesses: { s: harness.harness },
        }),
      ),
    );
  });

  it("allows the workspace as well as the working directory", () => {
    const policy = Policy.accessPolicy([], access("read"), {
      cwd: "/work/tree/sub",
      roots: ["/work/tree/sub", "/work/tree"],
      skills: [],
    });
    assert.strictEqual(
      policy({
        id: "1",
        kind: "read",
        title: "r",
        allowAlways: false,
        input: { file_path: "../a.ts" },
      }).outcome,
      "allow_once",
    );
    assert.strictEqual(
      policy({
        id: "2",
        kind: "read",
        title: "r",
        allowAlways: false,
        input: { file_path: "/work/treehouse/a" },
      }).outcome,
      "reject",
    );
    assert.strictEqual(
      Policy.accessPolicy([], access("full"), { cwd: "/", roots: [], skills: [] })({
        id: "3",
        kind: "read",
        title: "r",
        allowAlways: false,
        input: { file_path: "/etc/passwd" },
      }).outcome,
      "allow_once",
    );
  });
});

describe("a pause until a usage limit resets", () => {
  /** Out of quota until `resetsAt` (Unix seconds) the first `times` turns, then answers. */
  const limited = (resetsAt: () => number, times = 1) => {
    let failures = 0;
    const script: Script = () =>
      failures++ < times
        ? Effect.fail(
            new HarnessError({
              kind: "usage_limit",
              harness: "s",
              reason: "failed",
              resetsAt: resetsAt(),
            }),
          )
        : Effect.succeed("Back.");
    return scriptedEffect(script);
  };
  const echo = Agent.make({ name: "echo", instructions: "Echo." });
  const soon = () => Math.ceil(Date.now() / 1000) + 1;

  it.live("waits for the reset when every model is cooling, and goes on", () => {
    const harness = limited(soon);
    return Effect.gen(function* () {
      const run = yield* Nest.dispatch(echo, { message: "go" });
      const result = yield* run.await;
      const events = yield* eventsOf(run);
      assert.strictEqual(result.text, "Back.");
      const types = events.map((event) => event.type);
      assert.includeMembers(types, ["attempt.failed", "run.paused", "run.resumed"]);
      const paused = events.find((event) => event.type === "run.paused");
      assert.strictEqual(paused?.["reason"], "usage_limit");
      assert.isTrue(Date.parse(String(paused?.["until"])) > 0);
    }).pipe(Effect.provide(nestOf({ agents: [echo], harnesses: { s: harness.harness } })));
  });

  it.live("past maxPause, the run fails for the usage limit", () => {
    const harness = limited(() => Math.ceil(Date.now() / 1000) + 3600);
    return Effect.gen(function* () {
      const failed = yield* Effect.flip(Nest.run(echo, { message: "go" }));
      assert.strictEqual(failed._tag, "ModelsExhausted");
      assert.match(failed.message, /usage_limit/);
    }).pipe(
      Effect.provide(
        nestOf({ agents: [echo], harnesses: { s: harness.harness }, maxPause: "1 minute" }),
      ),
    );
  });

  it.live("a paused run whose process stopped is taken up at its reset by the next", () => {
    const database = join(scratch("nest-state-"), "nest.db");
    let reset = 0;
    const harness = limited(() => reset);
    const on = (storage = sqlite(database)) =>
      nestOf({ agents: [echo], harnesses: { s: harness.harness }, storage });
    const thread = randomUUID();
    return Effect.gen(function* () {
      reset = Math.ceil(Date.now() / 1000) + 2;
      const id = yield* Effect.gen(function* () {
        const run = yield* Nest.dispatch(echo, { key: thread, message: "go" });
        // Wait for the pause, then stop this Nest.
        for (let tries = 0; tries < 100; tries++) {
          if ((yield* run.status).state === "paused") {
            break;
          }
          yield* Effect.sleep("20 millis");
        }
        assert.strictEqual((yield* run.status).state, "paused");
        return run.id;
      }).pipe(Effect.provide(on()));

      yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const found = yield* nest.run(id);
        assert.strictEqual(found._tag, "Some");
        if (found._tag !== "Some") {
          return;
        }
        // Still paused until its reset; then this process answers it.
        assert.strictEqual((yield* found.value.status).state, "paused");
        for (let tries = 0; tries < 300; tries++) {
          if ((yield* found.value.status).state === "succeeded") {
            break;
          }
          yield* Effect.sleep("20 millis");
        }
        const status = yield* found.value.status;
        assert.strictEqual(status.state, "succeeded");
        assert.strictEqual(status.text, "Back.");
      }).pipe(Effect.provide(on()));
    });
  });
});
