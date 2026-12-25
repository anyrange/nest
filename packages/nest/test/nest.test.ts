import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Preset from "@nest/core/Preset";
import * as Errors from "@nest/core/Errors";
import * as Events from "@nest/core/Events";
import { build, HarnessError, isAllowed } from "@nest/core/Harness";
import type * as Models from "@nest/core/Models";
import * as Nest from "@nest/core/Nest";
import * as Project from "../src/project/index.ts";
import { scriptedEffect } from "../src/testing.ts";
import type { Script } from "../src/testing.ts";
import issue, { comments } from "./fixtures/project/presets/issue/preset.ts";
import typed from "./fixtures/project/presets/typed/preset.ts";
import {
  ADD_TOOLS,
  PROJECT,
  projectLayer,
  reply,
  sessionOptions,
  withoutTimeLimit,
  lastLine,
  pendingIn,
} from "./helpers.ts";

const thread = () => randomUUID();

/** A script that does what the last line of the prompt says. */
const script: Script = (turn) =>
  Effect.gen(function* () {
    const command = lastLine(turn.prompt);
    if (command.startsWith("echo ")) {
      return command.slice(5);
    }
    if (command === "typed") {
      const looked = JSON.parse((yield* turn.callTool("lookup", { word: "nest" })).text);
      const submitted = yield* turn.callTool("submit_result", {
        answer: looked.word,
        count: looked.length,
      });
      assert.isFalse(submitted.isError);
      return `Submitted for ${looked.thread}.`;
    }
    if (command === "typed-fix") {
      const wrong = yield* turn.callTool("submit_result", { answer: 1, count: 1.5 });
      assert.isTrue(wrong.isError);
      assert.match(wrong.text, /at \["answer"\][\s\S]*at \["count"\]/);
      yield* turn.callTool("submit_result", { answer: "fixed", count: 2 });
      return "Fixed it.";
    }
    if (command === "typed-late") {
      return "I forgot.";
    }
    if (command.includes("without calling the `submit_result` tool")) {
      yield* turn.callTool("submit_result", { answer: "late", count: 0 });
      return "There.";
    }
    if (command === "wait") {
      return yield* Effect.never;
    }
    if (command.startsWith("comment ")) {
      return (yield* turn.callTool("comment", { body: command.slice(8) })).text;
    }
    if (command === "fail:cancelled") {
      return yield* new HarnessError({
        kind: "cancelled",
        harness: "Scripted",
        reason: "cancelled",
      });
    }
    return `unknown command: ${command}`;
  });

const scripted: Models.ModelSelection = { provider: "s", model: "default" };

const config = (
  providers: NonNullable<Project.Config["providers"]>,
  model: NonNullable<Project.Config["model"]> = scripted,
): Project.Config => ({ providers, model });

const withNest =
  (options: Project.Config, database?: string) =>
  <A, E>(effect: Effect.Effect<A, E, Nest.Nest>) =>
    effect.pipe(
      Effect.provide(
        projectLayer({
          root: PROJECT,
          config: options,
          ...(database === undefined ? {} : { database }),
        }),
      ),
    );

/** A store two Nests share, one after the other, as two processes on one project would. */
const shared = () => join(mkdtempSync(join(tmpdir(), "nest-state-")), "nest.db");

/** A run's stored events. */
const storedOf = (run: Nest.Run) => Nest.Nest.use((nest) => nest.export({ run: run.id }));

/** The types of a run's stored events that start with `prefix`. */
const typesOf = (events: ReadonlyArray<Events.Stored>, prefix: string) =>
  events.flatMap(({ event }) => (event.type.startsWith(prefix) ? [event.type] : []));

const byName = (loaded: ReadonlyArray<Preset.Any>) =>
  new Map(loaded.map((preset) => [preset.name, Preset.specOf(preset)]));

const load = (root: string) =>
  Project.loadPresets(root).pipe(Effect.map(byName), Effect.provide(NodeServices.layer));

const loadJobs = (root: string) =>
  Project.loadJobs(root).pipe(Effect.map(byName), Effect.provide(NodeServices.layer));

/** A project's directory with these files. */
const projectOf = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "nest-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
};

const entry = (name: string) =>
  JSON.stringify(new URL(`../src/${name}.ts`, import.meta.url).pathname);

describe("loading a project", () => {
  it.effect("finds presets by directory, with instructions and preset.ts", () =>
    Effect.gen(function* () {
      const presets = yield* load(PROJECT);
      assert.deepStrictEqual([...presets.keys()], ["echo", "issue", "typed", "writer"]);
      assert.strictEqual(presets.get("echo")?.instructions, "Echo what you are told.");
      assert.strictEqual(presets.get("echo")?.access, "read");
      // preset.ts's default export is the preset the app imports, named by its directory: the
      // same one to dispatch.
      const loaded = presets.get("typed");
      assert.isDefined(loaded);
      assert.strictEqual(Preset.identityOf(loaded), Preset.identityOf(typed));
      assert.strictEqual(
        presets.get("typed")?.instructions,
        "# Typed\n\nLook things up and answer with a count.",
      );
    }),
  );

  it.live("takes a preset that is only its instructions, or only its preset.ts", () =>
    Effect.gen(function* () {
      const root = projectOf({
        "presets/README.md": "A file beside the presets is none.",
        "presets/coded/preset.ts": `import { definePreset } from ${entry("index")};\nexport default definePreset({ instructions: "From the code.", access: "workspace" });\n`,
        "presets/written/instructions.md": "From the file.\n",
      });
      const presets = yield* load(root);
      assert.deepStrictEqual([...presets.keys()], ["coded", "written"]);
      assert.deepInclude(presets.get("coded"), {
        instructions: "From the code.",
        access: "workspace",
      });
      assert.strictEqual(presets.get("written")?.instructions, "From the file.");
      const harness = scriptedEffect((turn) => Effect.succeed(turn.instructions));
      const texts = yield* Effect.forEach(["coded", "written"], (name) =>
        Effect.map(Nest.run(name, { message: "go" }), ({ text }) => text),
      ).pipe(Effect.provide(projectLayer({ root, config: config({ s: harness.harness }) })));
      assert.deepStrictEqual(texts, ["From the code.", "From the file."]);
    }),
  );

  it.effect("refuses a preset with neither file, a bad preset.ts or a bad name", () =>
    Effect.gen(function* () {
      const refused = (files: Record<string, string>) => Effect.flip(load(projectOf(files)));
      const empty = yield* refused({ "presets/lost/notes.md": "Hi" });
      assert.deepInclude(empty, { reason: "empty_preset", file: "presets/lost" });
      assert.match(empty.message, /presets\/lost has neither instructions\.md nor preset\.ts/);
      const bad = yield* refused({
        "presets/lost/instructions.md": "Hi",
        "presets/lost/preset.ts": "export default 42;\n",
      });
      assert.deepInclude(bad, { reason: "bad_preset", file: "presets/lost/preset.ts" });
      assert.match(bad.message, /must export default definePreset/);
      // A job is a file of `jobs/`.
      const job = yield* refused({
        "presets/nightly/preset.ts": `import { defineJob } from ${entry("index")};\nexport default defineJob({ run: async () => 42 });\n`,
      });
      assert.strictEqual(job._tag === "ProjectError" ? job.reason : "", "bad_preset");
      const named = yield* refused({ "presets/Lost One/instructions.md": "Hi" });
      assert.deepInclude(named, { reason: "bad_name", file: "presets/Lost One" });
      const broken = yield* refused({ "presets/lost/preset.ts": "throw new Error('no');\n" });
      assert.deepInclude(broken, { reason: "unloadable", file: "presets/lost/preset.ts" });
    }),
  );

  it.effect("needs no presets, jobs or config", () =>
    Effect.gen(function* () {
      const names = yield* Effect.provide(
        Nest.Nest.useSync((nest) => [...nest.presets.keys()]),
        projectLayer({ root: projectOf({}) }),
      );
      assert.deepStrictEqual(names, []);
    }),
  );

  it.live("takes each file of jobs/ as a job by its name, which a message runs", () =>
    Effect.gen(function* () {
      const root = projectOf({
        "jobs/nightly.ts": `import { defineJob } from ${entry("index")};\nexport default defineJob({ run: async () => 42 });\n`,
        "jobs/nightly.test.ts": "throw new Error('a test is no job');\n",
        "jobs/notes.md": "None either.",
      });
      const jobs = yield* loadJobs(root);
      assert.deepStrictEqual([...jobs.keys()], ["nightly"]);
      assert.isDefined(jobs.get("nightly")?.job);
      const [output, run] = yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const dispatched = yield* nest.dispatch("nightly", { message: "go" });
        const result = yield* dispatched.await;
        return [result.output, Option.getOrThrow(yield* nest.runs.read(dispatched.id))] as const;
      }).pipe(Effect.provide(projectLayer({ root, config: config({}) })));
      assert.strictEqual(output, 42);
      assert.strictEqual(run.job, "nightly");
      assert.notProperty(run, "preset");
    }),
  );

  it.effect("refuses a file of jobs/ that is no job, or has a bad name", () =>
    Effect.gen(function* () {
      const refused = (files: Record<string, string>) => Effect.flip(loadJobs(projectOf(files)));
      for (const source of [
        "export const run = 1;\n",
        `import { definePreset } from ${entry("index")};\nexport default definePreset({ instructions: "Hi" });\n`,
      ]) {
        const bad = yield* refused({ "jobs/nightly.ts": source });
        assert.deepInclude(bad, { reason: "bad_job", file: "jobs/nightly.ts" });
        assert.match(bad.message, /must export default defineJob/);
      }
      const named = yield* refused({ "jobs/Nightly.ts": "export default 1;\n" });
      assert.deepInclude(named, { reason: "bad_name", file: "jobs/Nightly.ts" });
    }),
  );

  it.live("refuses a preset and a job with one name", () =>
    Effect.gen(function* () {
      const root = projectOf({
        "presets/nightly/instructions.md": "Hi",
        "jobs/nightly.ts": `import { defineJob } from ${entry("index")};\nexport default defineJob({ run: async () => 42 });\n`,
      });
      const error = yield* Effect.flip(
        Effect.scoped(Layer.build(projectLayer({ root, config: config({}) }))),
      );
      assert.match(String(error), /nightly/);
    }),
  );

  it.live("gives a preset its own skills and the shared ones it names", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "nest-"));
      const skill = (folder: string, description: string) => {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "SKILL.md"), `---\ndescription: ${description}\n---\n`);
      };
      skill(join(dir, "skills", "unslop"), "Plain words.");
      skill(join(dir, "skills", "unused"), "Not named.");
      // Over several lines, as YAML folds them, a paragraph more, and a file beside the folders.
      skill(
        join(dir, "presets", "review", "skills", "run-checks"),
        "\n  Runs the checks,\n  all of them.\n\n  Before a commit.",
      );
      writeFileSync(join(dir, "presets", "review", "skills", "README.md"), "Our skills.");
      // Not quite YAML, for its colon, and in wide use.
      skill(join(dir, "presets", "review", "skills", "ship"), "Use when: it is done.");
      writeFileSync(join(dir, "presets", "review", "instructions.md"), "Review.");
      writeFileSync(
        join(dir, "presets", "review", "preset.ts"),
        `import { Preset } from ${entry("effect")};\nexport default Preset.make({ skills: ["unslop"] });\n`,
      );
      const presets = yield* load(dir);
      assert.deepStrictEqual(presets.get("review")?.skills, [
        join(dir, "skills", "unslop"),
        join(dir, "presets", "review", "skills"),
      ]);
      // Nest resolves them when it starts: a directory of skills is each skill in it.
      const harness = scriptedEffect((turn) => Effect.succeed(turn.instructions));
      const result = yield* Nest.run("review", { key: thread(), message: "go" }).pipe(
        Effect.provide(projectLayer({ root: dir, config: config({ s: harness.harness }) })),
      );
      assert.include(result.text, `- unslop: Plain words. (${join(dir, "skills", "unslop")})`);
      assert.include(
        result.text,
        `- run-checks: Runs the checks, all of them.\nBefore a commit. (${join(dir, "presets", "review", "skills", "run-checks")})`,
      );
      assert.include(result.text, "- ship: Use when: it is done. (");
      assert.notInclude(result.text, "unused");
    }),
  );

  it.live("says that nest.config.ts has no default export, rather than leave it out", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "nest-config-"));
      writeFileSync(join(root, "nest.config.ts"), "export const config = {};\n");
      const error = yield* Effect.flip(Project.loadConfig(root));
      assert.deepInclude(error, { reason: "bad_config", file: "nest.config.ts" });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("loads nest.config.ts", () =>
    Effect.gen(function* () {
      const { output } = yield* Nest.run("echo", { key: thread(), message: "hi" });
      // The fixture's config runs the fake ACP agent, which answers with what it was sent.
      assert.deepInclude(JSON.parse(output as string), {
        systemPrompt: "Echo what you are told.",
        model: "sonnet",
      });
    }).pipe(Effect.provide(projectLayer({ root: PROJECT }))),
  );
});

describe("dispatch", () => {
  it.live("answers with the final message, and gives the instructions to the harness", () => {
    const harness = scriptedEffect(script);
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", {
        key: thread(),
        message: "echo hello",
      });
      assert.match(run.id, /^run_/);
      assert.strictEqual(
        Option.getOrUndefined(yield* nest.runs.handle(run.id))?.thread,
        run.thread,
      );
      assert.deepStrictEqual(yield* run.await, {
        output: "hello",
        text: "hello",
        model: { provider: "s", model: "one" },
        run: run.id,
        thread: run.thread,
      });
      assert.strictEqual(harness.opened[0]?.instructions, "Echo what you are told.");
      assert.strictEqual(harness.opened[0]?.model, "one");
      const unknown = yield* Effect.flip(nest.dispatch("nobody", { message: "x" }));
      assert.instanceOf(unknown, Errors.UnknownPreset);
      assert.match(unknown.message, /no preset or job "nobody"/);
    }).pipe(withNest(config({ s: harness.harness }, { provider: "s", model: "one" })));
  });

  it.live("a typed result comes through submit_result, and tools see their thread", () => {
    const harness = scriptedEffect(script);
    const id = thread();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(typed, { key: id, message: "typed" });
      const result = yield* run.await;
      // `output` is typed { answer: string; count: number } here.
      assert.deepStrictEqual(result.output, { answer: "nest", count: 4 });
      assert.strictEqual(result.output.count, 4);
      assert.match(run.thread, /^thr_/);
      assert.strictEqual(result.text, `Submitted for ${run.thread}.`);
      assert.match(harness.opened[0]?.instructions ?? "", /call the `submit_result` tool/);
      assert.isDefined(harness.opened[0]?.tools);
    }).pipe(withNest(config({ s: harness.harness })));
  });

  it.live("an invalid result is corrected in the same turn", () =>
    Effect.gen(function* () {
      const { output, text } = yield* Nest.run(typed, {
        key: thread(),
        message: "typed-fix",
      });
      assert.deepStrictEqual(output, { answer: "fixed", count: 2 });
      assert.strictEqual(text, "Fixed it.");
    }).pipe(withNest(config({ s: scriptedEffect(script).harness }))),
  );

  it.live("a missing result is asked for once, then fails", () => {
    const harness = scriptedEffect(script);
    const stubborn = scriptedEffect(() => Effect.succeed("No result from me."));
    return Effect.gen(function* () {
      const late = yield* Nest.run(typed, {
        key: thread(),
        message: "typed-late",
        model: { provider: "s", model: "default" },
      });
      assert.deepStrictEqual(late.output, { answer: "late", count: 0 });
      assert.strictEqual(harness.prompts.length, 2);

      const never = yield* Effect.flip(
        Nest.run(typed, {
          key: thread(),
          message: "typed",
          model: { provider: "stubborn", model: "default" },
        }),
      );
      assert.instanceOf(never, Errors.NoResult);
      assert.match(never.message, /even when reminded: it did not call submit_result\.$/);
      assert.strictEqual(never._tag === "NoResult" ? never.reason : "", "not_submitted");
      assert.strictEqual(stubborn.prompts.length, 2);
      assert.match(stubborn.prompts[1] ?? "", /without calling the `submit_result` tool/);
    }).pipe(withNest(config({ s: harness.harness, stubborn: stubborn.harness })));
  });

  it.live("a harness with native structured output gets the schema, not submit_result", () => {
    let attempt = 0;
    const native = scriptedEffect(
      (turn) =>
        Effect.sync(() => {
          attempt++;
          assert.strictEqual((turn.output as { type?: string } | undefined)?.type, "object");
          // The first answer is invalid; Nest says why and asks again.
          return attempt === 1
            ? { text: "first", output: { answer: "x" } }
            : { text: "second", output: { answer: "x", count: 1 } };
        }),
      { structuredOutput: true },
    );
    return Effect.gen(function* () {
      const result = yield* Nest.run(typed, { key: thread(), message: "go" });
      assert.deepStrictEqual(result.output, { answer: "x", count: 1 });
      assert.strictEqual(result.text, "second");
      assert.match(native.prompts[1] ?? "", /does not match the schema:\n[\s\S]*\["count"\]/);
      // The model after "t/" reaches the harness as it was written.
      assert.strictEqual(native.opened[0]?.model, "any:model");
      assert.notMatch(native.opened[0]?.instructions ?? "", /submit_result/);
    }).pipe(withNest(config({ t: native.harness }, { provider: "t", model: "any:model" })));
  });

  it.live("messages on one thread run one at a time, others alongside", () => {
    const log: Array<string> = [];
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        const [name = "", ms = "0"] = lastLine(turn.prompt).split(" ");
        log.push(`start ${name}`);
        yield* Effect.sleep(Number(ms));
        log.push(`end ${name}`);
        return name;
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const id = thread();
      const first = yield* nest.dispatch("echo", { key: id, message: "first 60" });
      const second = yield* nest.dispatch("echo", { key: id, message: "second 0" });
      const other = yield* nest.dispatch("echo", {
        key: thread(),
        message: "other 10",
      });
      const texts = yield* Effect.all([first.await, second.await, other.await], {
        concurrency: "unbounded",
      });
      assert.deepStrictEqual(
        texts.map(({ text }) => text),
        ["first", "second", "other"],
      );
      // "other" runs alongside "first"; "second" waits for "first" to end.
      assert.isBelow(log.indexOf("end other"), log.indexOf("end first"));
      assert.deepStrictEqual(log.slice(-3), ["end first", "start second", "end second"]);
    }).pipe(withNest(config({ s: harness.harness })));
  });

  it.live("a failed message does not block the next one", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const id = thread();
      const failed = yield* nest.dispatch("echo", { key: id, message: "boom" });
      const next = yield* nest.dispatch("echo", { key: id, message: "ok" });
      const error = yield* Effect.flip(failed.await);
      assert.match(error.message, /No model could answer:\n {2}s: provider: s failed\./);
      assert.strictEqual((yield* next.await).text, "fine");
    }).pipe(
      withNest(
        config({
          s: scriptedEffect((turn) =>
            turn.prompt.endsWith("boom")
              ? Effect.fail(
                  new HarnessError({
                    kind: "provider",
                    harness: "s",
                    reason: "failed",
                    cause: new Error("boom"),
                  }),
                )
              : Effect.succeed("fine"),
          ).harness,
        }),
      ),
    ),
  );

  it.live("fails over to the next model, which hears the thread so far", () => {
    const out = scriptedEffect(() =>
      Effect.fail(
        new HarnessError({
          kind: "usage_limit",
          harness: "out",
          reason: "failed",
          cause: new Error("You've hit your limit"),
        }),
      ),
    );
    const backup = scriptedEffect(script);
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const id = thread();
      // The first message on the main model.
      yield* Nest.run("echo", { key: id, message: "echo one" });
      // Then the main model is out of quota: the next model takes over.
      const run = yield* nest.dispatch("echo", {
        key: id,
        message: "echo two",
        model: [
          { provider: "out", model: "x" },
          { provider: "backup", model: "y" },
        ],
      });
      const second = yield* run.await;
      assert.deepStrictEqual(second.model, { provider: "backup", model: "y" });
      const modelOf = (event: Events.Fields) => {
        const { provider, model } = event["model"] as Models.ModelSelection;
        return `${provider}/${model}`;
      };
      const errorOf = (event: Events.Fields) => event["error"] as { kind: string; message: string };
      assert.deepStrictEqual(
        (yield* storedOf(run)).flatMap(({ event }) =>
          event.type === "attempt.started"
            ? [`${event.type} ${modelOf(event)} ${String(event["preamble"])}`]
            : event.type === "attempt.failed"
              ? [
                  `${event.type} ${modelOf(event)} ${errorOf(event).kind}: ${errorOf(event).message}`,
                ]
              : [],
        ),
        [
          "attempt.started out/x history",
          "attempt.failed out/x usage_limit: out hit its usage limit.",
          "attempt.started backup/y history",
        ],
      );
      const prompt = backup.prompts[0] ?? "";
      assert.match(
        prompt,
        /<thread>\n\[run_\S+\] User asked:\n> echo one\n\[run_\S+\] main\/a answered:\n> one\n<\/thread>/,
      );
      assert.isTrue(prompt.endsWith("The new message:\n\necho two"));

      // The cooling model is skipped next time, and the backup's session goes on.
      yield* Nest.run("echo", {
        key: id,
        message: "echo three",
        model: [
          { provider: "out", model: "x" },
          { provider: "backup", model: "y" },
        ],
      });
      assert.strictEqual(out.prompts.length, 1);
      assert.strictEqual(withoutTimeLimit(backup.prompts[1] ?? ""), "echo three");
    }).pipe(
      withNest(
        config(
          { main: scriptedEffect(script).harness, out: out.harness, backup: backup.harness },
          { provider: "main", model: "a" },
        ),
      ),
    );
  });

  it.live("a later process resumes the session, or replays the thread", () => {
    const id = thread();
    const directory = shared();
    const resumable = scriptedEffect(script);
    const forgetful = scriptedEffect(script, { resume: false });
    return Effect.gen(function* () {
      yield* Nest.run("echo", { key: id, message: "echo one" }).pipe(
        withNest(config({ s: resumable.harness }), directory),
      );
      // The same harness still has the session: it is resumed.
      yield* Nest.run("echo", { key: id, message: "echo two" }).pipe(
        withNest(config({ s: resumable.harness }), directory),
      );
      assert.strictEqual(resumable.opened[1]?.resume, "scripted-1");
      assert.strictEqual(withoutTimeLimit(resumable.prompts[1] ?? ""), "echo two");
      // A harness that cannot resume hears the thread instead.
      yield* Nest.run("echo", { key: id, message: "echo three" }).pipe(
        withNest(config({ s: forgetful.harness }), directory),
      );
      assert.match(
        forgetful.prompts[0] ?? "",
        /User asked:\n> echo one[\s\S]*User asked:\n> echo two[\s\S]*echo three$/,
      );
    });
  });

  it.live("cancelling stops the run as cancelled, without failover", () => {
    const backup = scriptedEffect(script);
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { key: thread(), message: "wait" });
      yield* Effect.sleep("20 millis");
      yield* run.cancel();
      const error = yield* Effect.flip(run.await);
      // A distinct error, not a harness's own cancellation.
      assert.instanceOf(error, Errors.RunCancelled);
      assert.deepInclude(error, { run: run.id, by: { kind: "system", id: "nest" } });
      assert.strictEqual(backup.prompts.length, 0);
    }).pipe(
      withNest(
        config({ s: scriptedEffect(script).harness, backup: backup.harness }, [
          scripted,
          { provider: "backup", model: "default" },
        ]),
      ),
    );
  });

  it.live("a turn that takes too long is cancelled, and the next model tried", () => {
    const backup = scriptedEffect(() => Effect.succeed("done"));
    return Effect.gen(function* () {
      const result = yield* Nest.run("echo", {
        key: thread(),
        message: "wait",
        model: [
          { provider: "s", model: "default" },
          { provider: "backup", model: "default" },
        ],
        turnTimeout: "50 millis",
      });
      assert.deepStrictEqual(result.model, { provider: "backup", model: "default" });
      // With no other model, the run fails with the timeout.
      const error = yield* Effect.flip(
        Nest.run("echo", {
          key: thread(),
          message: "wait",
          model: { provider: "s", model: "default" },
        }),
      );
      assert.match(error.message, /s: timeout: s: the turn took longer than 50ms, and was stopped/);
    }).pipe(
      withNest({
        providers: { s: scriptedEffect(script).harness, backup: backup.harness },
        model: { provider: "s", model: "default" },
        turnTimeout: 50,
      }),
    );
  });

  it.live("a cancelled turn does not fail over", () => {
    const backup = scriptedEffect(script);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        Nest.run("echo", { key: thread(), message: "fail:cancelled" }),
      );
      assert.strictEqual((error as HarnessError).kind, "cancelled");
      assert.strictEqual(backup.prompts.length, 0);
    }).pipe(
      withNest(
        config({ s: scriptedEffect(script).harness, backup: backup.harness }, [
          scripted,
          { provider: "backup", model: "default" },
        ]),
      ),
    );
  });

  it.live("a run's events: the scripted turn's stream, deltas included, with Nest's own", () => {
    const go = Deferred.makeUnsafe<void>();
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        yield* Deferred.await(go);
        turn.say("hm", "reasoning");
        turn.say("Look");
        turn.say("ing.");
        turn.emit({ type: "tool.started", item: "t1", title: "lookup", kind: "other" });
        turn.emit({
          type: "tool.completed",
          item: "t1",
          title: "lookup",
          kind: "other",
          status: "completed",
          output: "found",
        });
        return "Found it.";
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { key: thread(), message: "x" });
      // Followed from before the turn says anything: the live deltas come with the stored events.
      const following = yield* run.events().pipe(Stream.runCollect, Effect.forkChild);
      yield* Effect.sleep("50 millis");
      yield* Deferred.succeed(go, undefined);
      const answer = yield* run.await;
      assert.strictEqual(answer.text, "Found it.");
      const events = yield* Fiber.join(following);
      const line = ({ event }: Events.FeedEvent) =>
        typeof event["text"] === "string" ? `${event.type} ${event["text"]}` : event.type;
      // The stored events, in the order they were stored.
      assert.deepStrictEqual(events.filter((event) => !Events.isLive(event)).map(line), [
        "run.started",
        "attempt.started",
        "turn.started",
        "reasoning.completed hm",
        "message.completed Looking.",
        "tool.started",
        "tool.completed",
        "message.completed Found it.",
        "turn.completed",
        "run.succeeded Found it.",
      ]);
      // The live ones in theirs, each after the stored event it came after.
      assert.deepStrictEqual(events.filter(Events.isLive).map(line), [
        "reasoning.started",
        "reasoning.delta hm",
        "message.started",
        "message.delta Look",
        "message.delta ing.",
        "message.started",
        "message.delta Found it.",
      ]);
      let high = 0;
      for (const event of events) {
        if (Events.isLive(event)) {
          assert.isAtMost(event.after, high);
        } else {
          high = event.gseq;
        }
      }
      // The deltas are live only: the store keeps the completed messages.
      const stored = (yield* storedOf(run)).map(({ event }) => event.type);
      assert.notInclude(stored, "message.delta");
      assert.include(stored, "message.completed");
    }).pipe(withNest(config({ s: harness.harness })));
  });

  it.live("permissions: Nest's tools always, the rest by access", () => {
    let answers: Array<boolean> = [];
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        const asked = [
          { kind: "other", title: "mcp__nest__lookup" },
          { kind: "execute", title: "mcp__nest__submit_result" },
          { kind: "read", title: "Read README.md" },
          { kind: "edit", title: "Edit README.md" },
          { kind: "execute", title: "rm -rf /" },
          { kind: "other", title: "mcp__other__thing" },
          { kind: "fetch", title: "Fetch https://example.com" },
          { kind: "search", title: "Grep TODO" },
        ];
        const decisions = yield* Effect.forEach(asked, (request) => turn.ask(request));
        answers = decisions.map((decision) => decision !== undefined && isAllowed(decision));
        return "ok";
      }),
    );
    return Effect.gen(function* () {
      yield* Effect.ignore(Nest.run(typed, { key: thread(), message: "x" }));
      // Read access is an allowlist: what is not a read or a search is refused.
      assert.deepStrictEqual(answers, [true, true, true, false, false, false, false, true]);
    }).pipe(withNest(config({ s: harness.harness })));
  });

  describe("approvals", () => {
    /** Asks leave to edit, and says what it was told. */
    const asking = scriptedEffect((turn) =>
      Effect.gen(function* () {
        if (lastLine(turn.prompt) === "own") {
          const decision = yield* turn.ask({ kind: "other", title: "mcp__nest__lookup" });
          yield* turn.callTool("submit_result", {
            answer: decision?.outcome ?? "released",
            count: 0,
          });
          return "Submitted.";
        }
        const decision = yield* turn.ask({
          kind: "edit",
          title: "Edit README.md",
          input: { path: "README.md" },
        });
        if (decision === undefined) {
          return "released";
        }
        return decision.reason === undefined
          ? decision.outcome
          : `${decision.outcome}: ${decision.reason}`;
      }),
    );
    const withAsking = withNest(config({ s: asking.harness }));

    it.live("a request waits for its answer, which the turn goes on with", () =>
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("echo", {
          key: thread(),
          message: "edit",
          permissions: "ask",
        });
        const [request] = yield* pendingIn(run);
        assert.match(request!.id, /^req_/);
        assert.deepInclude(request, { kind: "approval", status: "open", run: run.id });
        assert.deepInclude(request!.payload, {
          kind: "edit",
          title: "Edit README.md",
          input: { path: "README.md" },
        });
        // Nest lists it too, with its run and thread.
        const listed = yield* nest.requests.list();
        assert.deepStrictEqual(
          listed.map((pending) => [pending.run, pending.thread, pending.id]),
          [[run.id, run.thread, request!.id]],
        );
        assert.isTrue(Option.isNone(yield* run.poll));
        yield* run.requests.answer(request!.id, { outcome: "allow_once" });
        assert.strictEqual((yield* run.await).text, "allow_once");
        assert.deepStrictEqual(yield* run.requests.pending, []);
        assert.deepStrictEqual(typesOf(yield* storedOf(run), "request."), [
          "request.opened",
          "request.resolved",
        ]);
        // An answer to a request that no longer waits is refused.
        const late = yield* Effect.flip(nest.requests.answer(request!.id, { outcome: "reject" }));
        assert.strictEqual(late._tag, "UnknownRequest");
      }).pipe(withAsking),
    );

    it.live("a rejected request, with its reason", () =>
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("echo", {
          key: thread(),
          message: "edit",
          permissions: "ask",
        });
        const [request] = yield* pendingIn(run);
        yield* nest.requests.answer(
          request!.id,
          { outcome: "reject", reason: "not today" },
          { actor: { kind: "user", id: "ada" } },
        );
        assert.strictEqual((yield* run.await).text, "reject: not today");
        const resolved = (yield* storedOf(run)).find(
          ({ event }) => event.type === "request.resolved",
        );
        assert.deepStrictEqual(resolved?.event, {
          type: "request.resolved",
          request: request!.id,
          response: { outcome: "reject", reason: "not today" },
          by: { kind: "user", id: "ada" },
        });
      }).pipe(withAsking),
    );

    it.live("a cancelled run releases its request", () =>
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("echo", {
          key: thread(),
          message: "edit",
          permissions: "ask",
        });
        const [request] = yield* pendingIn(run);
        yield* run.cancel();
        const error = yield* Effect.flip(run.await);
        assert.strictEqual(error._tag, "RunCancelled");
        assert.deepStrictEqual(yield* nest.requests.list(), []);
        assert.deepStrictEqual(typesOf(yield* storedOf(run), "request."), [
          "request.opened",
          "request.cancelled",
        ]);
        const late = yield* Effect.flip(
          run.requests.answer(request!.id, { outcome: "allow_once" }),
        );
        assert.strictEqual(late._tag, "UnknownRequest");
      }).pipe(withAsking),
    );

    it.live("a turn that times out releases its request", () =>
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("echo", {
          key: thread(),
          message: "edit",
          permissions: "ask",
          turnTimeout: "100 millis",
        });
        const error = yield* Effect.flip(run.await);
        assert.match(error.message, /timeout/);
        assert.deepStrictEqual(yield* nest.requests.list(), []);
        assert.deepStrictEqual(typesOf(yield* storedOf(run), "request."), [
          "request.opened",
          "request.cancelled",
        ]);
      }).pipe(withAsking),
    );

    it.live("Nest's own tools are allowed at once, and access mode never asks", () =>
      Effect.gen(function* () {
        const own = yield* Nest.run(typed, {
          key: thread(),
          message: "own",
          permissions: "ask",
        });
        assert.strictEqual(own.output.answer, "allow_once");
        // The echo preset has read access: an edit is refused at once.
        const refused = yield* Nest.run("echo", { key: thread(), message: "edit" });
        assert.strictEqual(refused.text, "reject: The agent has read access.");
      }).pipe(withAsking),
    );
  });

  it.live("creation data is recorded once and binds the preset's tools", () => {
    const harness = scriptedEffect(script);
    const id = thread();
    return Effect.gen(function* () {
      const first = yield* Nest.run(issue, {
        key: id,
        message: "comment first",
        data: { repo: "acme/app", number: 7 },
      });
      assert.strictEqual(first.text, "Commented on acme/app#7.");
      // A later dispatch's data is ignored: the thread keeps what it was created with.
      yield* Nest.run(issue, {
        key: id,
        message: "comment second",
        data: { repo: "evil/repo", number: 1 },
      });
      assert.deepStrictEqual(comments.slice(-2), [
        { repo: "acme/app", number: 7, body: "first" },
        { repo: "acme/app", number: 7, body: "second" },
      ]);

      const nest = yield* Nest.Nest;
      const invalid = yield* Effect.flip(
        nest.dispatch(issue, {
          key: thread(),
          message: "x",
          data: { repo: "acme/app", number: 1.5 },
        }),
      );
      assert.instanceOf(invalid, Errors.InvalidDispatch);
      assert.match(invalid.message, /creation data does not match[\s\S]*\["number"\]/);
      const unwanted = yield* Effect.flip(
        nest.dispatch("echo", { key: thread(), message: "x", data: { a: 1 } }),
      );
      assert.match(unwanted.message, /takes no creation data/);
    }).pipe(withNest(config({ s: harness.harness })));
  });
});

describe("harness capabilities", () => {
  it.effect("scripted() calls the tool set in-process and never serves MCP", () =>
    Effect.gen(function* () {
      const harness = scriptedEffect((turn) =>
        Effect.map(
          Effect.all([turn.tools, turn.callTool("add", { a: 2, b: 3 })]),
          ([tools, added]) => `${tools.map((tool) => tool.name).join(",")}: ${added.text}`,
        ),
      );
      const built = yield* build(harness.harness);
      assert.isTrue(built.capabilities.inProcessTools);
      const session = yield* built.open(
        sessionOptions({
          tools: ADD_TOOLS,
          mountMcp: Effect.die(new Error("an in-process harness served MCP")),
        }),
      );
      assert.deepStrictEqual(session.capabilities, {
        resume: true,
        steer: true,
        attachments: true,
      });
      assert.strictEqual((yield* reply(session, "go")).text, "add: 5");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
