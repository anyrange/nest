// The `nest` CLI, on a project directory (`nest/project`), whose store is SQLite in
// `.nest/nest.db` unless its config says otherwise. `run`, `serve` and `mcp` work runs
// when no other process does (they are the store's worker); the rest are clients of the store,
// which change it through commands the worker reads. Activity goes to stderr, the result to
// stdout. Exit codes: 0 answered, 1 failed, 130 interrupted (a cancelled run counts as
// interrupted).
import { randomBytes } from "node:crypto";

import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { Argument, Command, Flag } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { withCauses } from "@nest/core/errorText";
import {
  RunCancelled,
  RunInterrupted,
  SteerError,
  storedErrorMessage,
  ThreadError,
  UnknownRun,
} from "@nest/core/Errors";
import type * as Access from "@nest/core/Access";
import type * as Events from "@nest/core/Events";
import * as Presets from "@nest/core/Presets";
import * as Catalog from "@nest/core/Catalog";
import { HarnessError } from "@nest/core/Harness";
import type * as Harness from "@nest/core/Harness";
import * as Http from "@nest/core/Http";
import type * as Limits from "@nest/core/Limits";
import * as Models from "@nest/core/Models";
import type * as Machine from "@nest/core/Machine";
import * as Nest from "@nest/core/Nest";
import * as Observability from "@nest/core/Observability";
import type * as ProviderRecord from "@nest/core/ProviderRecord";
import * as Schedules from "@nest/core/Schedules";
import type * as Store from "@nest/core/Store";
import * as Usage from "@nest/core/Usage";
import * as Workspace from "@nest/core/Workspace";
import * as Builtins from "./Builtins.ts";
import * as McpServer from "./McpServer.ts";
import * as Project from "./project/index.ts";

const isHarnessError = Schema.is(HarnessError);
const isRunCancelled = Schema.is(RunCancelled);
const isRunInterrupted = Schema.is(RunInterrupted);

const text = (event: Events.Fields, field: string): string | undefined => {
  const value = event[field];
  return typeof value === "string" ? value : undefined;
};

/** A text field of a value inside an event. */
const textIn = (value: unknown, field: string): string | undefined =>
  Predicate.hasProperty(value, field) && typeof value[field] === "string"
    ? value[field]
    : undefined;

const actorName = (actor: Events.Actor | undefined) =>
  actor === undefined ? "" : ` by ${actor.label ?? `${actor.kind} ${actor.id}`}`;

const isSelection = Schema.is(Models.ModelSelection);

/** A model as a person reads and types it: `claude/claude-opus-5-6@high`. */
const modelText = (model: Models.ModelSelection): string => {
  const effort = Models.effortOf(model.options);
  return `${Models.keyOf(model)}${effort === undefined ? "" : `@${effort}`}`;
};

/** The model an event names. */
const modelIn = (event: Events.Fields): string => {
  const model = event["model"];
  return isSelection(model) ? modelText(model) : "";
};

/**
 * Writes a run's activity as lines through the `Console` in context, so a test's `TestConsole`
 * takes them. The agent's text is written a line at a time.
 */
const activity = (console: Console.Console) => {
  let partial = "";
  /** The subagents it has told of, by their IDs, with their titles. */
  const subagents = new Map<string, string>();
  const flush = () => {
    if (partial !== "") {
      console.error(partial);
    }
    partial = "";
  };
  const line = (message: string) => {
    flush();
    console.error(message);
  };
  const onEvent = (feed: Events.FeedEvent) => {
    const event = feed.event;
    // A subagent's text is its own: the console follows the agent's.
    if (event["agent"] !== undefined && /^(message|reasoning)\./.test(event.type)) {
      return;
    }
    switch (event.type) {
      case "message.delta": {
        const lines = `${partial}${text(event, "text") ?? ""}`.split("\n");
        partial = lines.pop() ?? "";
        for (const each of lines) {
          console.error(each);
        }
        return;
      }
      case "message.completed":
        flush();
        return;
      case "attempt.started":
        return line(`[nest] model ${modelIn(event)}`);
      case "attempt.skipped":
        return line(`[nest] skipped ${modelIn(event)}: ${text(event, "reason") ?? ""}`);
      case "attempt.failed": {
        const message = textIn(event["error"], "message") ?? "";
        return line(`[nest] ${modelIn(event)} failed: ${message.split("\n")[0]}`);
      }
      case "subagent.updated": {
        const id = text(event, "agent") ?? "";
        const known = subagents.get(id);
        const title = text(event, "title") ?? known ?? "";
        subagents.set(id, title);
        if (known === undefined) {
          line(`[subagent] ${title}`);
        }
        const why = text(event, "stopReason");
        if (why !== undefined && why !== "end_turn") {
          line(`[subagent] ${title} (${text(event, "error") ?? why})`);
        }
        return;
      }
      case "workflow.updated": {
        const id = text(event, "workflow") ?? "";
        const known = subagents.get(id);
        const title = text(event, "title") ?? known ?? "";
        subagents.set(id, title);
        const state = text(event, "state");
        if (known === undefined || (state !== undefined && state !== "running")) {
          line(`[workflow] ${title}${known === undefined ? "" : ` (${state})`}`);
        }
        return;
      }
      case "tool.started":
        return line(`[tool] ${text(event, "title") ?? text(event, "tool") ?? ""}`);
      case "tool.completed":
        if (event["status"] === "failed") {
          line(`[tool] ${text(event, "title") ?? text(event, "tool") ?? ""} (failed)`);
        }
        return;
      case "step.started":
        return line(`[step] ${text(event, "step") ?? ""}`);
      case "step.progress":
        return line(`[step] ${text(event, "step") ?? ""}: ${text(event, "message") ?? ""}`);
      case "step.failed": {
        const message = textIn(event["error"], "message") ?? "";
        return line(`[step] ${text(event, "step") ?? ""} failed: ${message.split("\n")[0]}`);
      }
      case "request.opened":
        return line(
          `[nest] ${text(event, "request") ?? ""} asks: ${textIn(event["payload"], "title") ?? ""}`,
        );
      case "request.resolved":
        return line(
          `[nest] ${text(event, "request") ?? ""}: ${textIn(event["response"], "outcome") ?? "answered"}`,
        );
      case "session.updated": {
        const notice = text(event, "notice");
        const model = text(event, "modelName") ?? text(event, "model");
        const effort = text(event, "effortName") ?? text(event, "effort");
        if (notice !== undefined) {
          return line(`[nest] ${notice}`);
        }
        if (model !== undefined) {
          return line(`[nest] on ${model}${effort === undefined ? "" : `, effort ${effort}`}`);
        }
        if (effort !== undefined) {
          return line(`[nest] effort ${effort}`);
        }
        return;
      }
      case "result.rejected": {
        const failures = event["failures"];
        const list = Array.isArray(failures) ? failures.map(String) : [];
        return line(
          `[nest] result ${String(event["attempt"])} rejected (${String(event["by"])})${list.length === 0 ? "" : `: ${list.join("; ")}`}`,
        );
      }
      case "turn.steered":
        return line(`[nest] steered: ${textIn(event["input"], "text") ?? ""}`);
      case "problem.reported":
        return line(`[nest] problem: ${text(event, "problem") ?? ""}`);
      case "run.paused":
        return line(`[nest] paused for a usage limit until ${text(event, "until") ?? "its reset"}`);
      case "run.resumed":
        return line("[nest] resumed");
      default:
        return;
    }
  };
  return { onEvent, flush };
};

const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);
const optionalInt = (name: string, description: string) =>
  Flag.Int(name).pipe(Flag.withDescription(description), Flag.optional);

/** What a command's flags come to, by their names. */
type Given<F> = { readonly [K in keyof F]: F[K] extends Flag.Flag<infer A> ? A : never };

/** A flag as an option of that name, when it was given. */
const given = <K extends string, A>(name: K, flag: Option.Option<A>) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one key, whose name `K` is; a computed key's type is any string.
  (Option.isSome(flag) ? { [name]: flag.value } : {}) as { readonly [P in K]?: A };

const root = Flag.String("root").pipe(
  Flag.withDescription("The project's directory. Default: the working directory."),
  Flag.withDefault("."),
);

/** The variables of OpenTelemetry's that say where telemetry goes. */
const EXPORTS = /^OTEL_EXPORTER_OTLP_(?:[A-Z]+_)?ENDPOINT$/;

/**
 * Nest for `root`, on Node's services and `fetch`. `auto`: the store's worker when no other
 * process is; `client`: never, for a command that only reads or changes the store.
 */
const nestLayer = (root: string, role: Nest.Role, options: { readonly observed?: boolean } = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const project = yield* Project.load(root);
      const given = Observability.listOf(project.observability);
      const has = (kind: Observability.Kind) =>
        given.some((one) => Observability.backendOf(one)?.kind === kind);
      const more: Array<Observability.Observability> = [];
      // Each is loaded where it is asked for: no other command has a use for it.
      if (options.observed === true && !has("store")) {
        const { observability } = yield* Effect.promise(() => import("./observability/index.ts"));
        more.push(observability());
      }
      if (
        role === "auto" &&
        !has("exporter") &&
        Object.keys(process.env).some((name) => EXPORTS.test(name))
      ) {
        const { isConfigured, otlp } = yield* Effect.promise(() => import("./otlp.ts"));
        more.push(...(isConfigured() ? [otlp()] : []));
      }
      return Builtins.layer({ ...project, role, observability: [...given, ...more] });
    }),
  ).pipe(Layer.provideMerge(FetchHttpClient.layer));

const withNest = <A, E, R>(
  root: string,
  effect: Effect.Effect<A, E, R>,
  role: Nest.Role = "client",
) => report(effect.pipe(Effect.provide(nestLayer(root, role))));

/** Ends a command's handler: it works on the Nest of its `--root`. */
const onNest = <A, E, R>(effect: Effect.Effect<A, E, R>, input: { readonly root: string }) =>
  withNest(input.root, effect);

/**
 * Prints a failure as `[nest] message` with its causes (the operator's own terminal is where an
 * agent's stderr belongs), and stops a cancelled run as an interrupt.
 */
const report = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((error) => {
      if (
        isRunCancelled(error) ||
        isRunInterrupted(error) ||
        (isHarnessError(error) && error.kind === "cancelled")
      ) {
        return Effect.interrupt;
      }
      return Console.error(`\n[nest] ${withCauses(error)}`).pipe(
        Effect.andThen(Effect.fail(error)),
      );
    }),
  );

class BadData extends Schema.TaggedError<BadData>()("BadData", {
  flag: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `${this.flag} must be JSON.`;
  }
}

/** A command was given flags that do not go together, or a value it cannot take. */
class BadOptions extends Schema.TaggedError<BadOptions>()("BadOptions", {
  issue: Schema.String,
}) {
  override get message(): string {
    return this.issue;
  }
}

class BadExport extends Schema.TaggedError<BadExport>()("BadExport", {}) {
  override get message(): string {
    return "Give --thread or --run, one of them.";
  }
}

const parseData = (json: string, flag = "--data") =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(json).pipe(
    Effect.mapError((cause) => new BadData({ flag, cause })),
  );

/** `--attach`: a URL (`https://...`) or a path, from the agent's working directory. */
const attachmentOf = (value: string): Harness.Attachment =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? { url: value } : { path: value };

/** The access flags `run` and `schedule add` take: the shape every surface takes. */
const accessFlags = {
  access: Flag.Literals("access", ["none", "read", "workspace", "full"]).pipe(
    Flag.withDescription("What the agent's own tools may do, instead of the preset's."),
    Flag.optional,
  ),
  noShell: Flag.Boolean("no-shell").pipe(
    Flag.withDescription("Take the agent's own shell away (its file tools stay)."),
    Flag.withDefault(false),
  ),
  noNetwork: Flag.Boolean("no-network").pipe(
    Flag.withDescription("Take the network away from the agent's own tools."),
    Flag.withDefault(false),
  ),
  enforce: Flag.Literals("enforce", ["strict", "best"]).pipe(
    Flag.withDescription(
      "strict refuses a provider that cannot hold the access; best runs with a notice.",
    ),
    Flag.optional,
  ),
  permissions: Flag.Literals("permissions", ["auto", "ask"]).pipe(
    Flag.withDescription(
      "auto answers permission requests by the access; ask waits for `nest answer`.",
    ),
    Flag.optional,
  ),
};

/** The access flags as a dispatch's `access` (`{ level?, network?, shell?, enforce? }`) and `permissions`. */
const accessOfFlags = (
  input: Given<typeof accessFlags>,
): { readonly access?: Events.RunAccess; readonly permissions?: Access.Permissions } => {
  const limited =
    Option.isSome(input.access) || input.noShell || input.noNetwork || Option.isSome(input.enforce);
  return {
    ...(limited
      ? {
          access: {
            ...given("level", input.access),
            ...(input.noNetwork ? { network: false } : {}),
            ...(input.noShell ? { shell: false } : {}),
            ...given("enforce", input.enforce),
          },
        }
      : {}),
    ...given("permissions", input.permissions),
  };
};

const attach = Flag.String("attach").pipe(
  Flag.withDescription("A file (path) or resource (URL) the message refers to; repeat for more."),
  Flag.atLeast(0),
);

/** `--workspace`: `current`, `worktree`, or a directory. */
const workspaceOf = (value: string, directory: string): Workspace.Choice =>
  value === "current" || value === "worktree" ? value : { path: directory };

/**
 * The models typed, each `provider/model`, `provider/model@effort`, or a provider alone for its
 * default; with `--effort` for those that say none.
 */
const modelsOf = (typed: ReadonlyArray<string>, effort: string | undefined) =>
  Effect.gen(function* () {
    if (typed.length === 0 && effort !== undefined) {
      return yield* new BadOptions({ issue: "--effort goes with --model." });
    }
    return yield* Effect.forEach(typed, (text) => {
      const at = text.lastIndexOf("@");
      const model = Models.parse(at < 0 ? text : text.slice(0, at));
      const own = at < 0 ? effort : text.slice(at + 1);
      return model === undefined || own === ""
        ? Effect.fail(
            new BadOptions({
              issue: `"${text}" is not a model: it is provider/model, as nest catalog lists them.`,
            }),
          )
        : Effect.succeed({ ...model, ...(own === undefined ? {} : { options: { effort: own } }) });
    });
  });

/** `--model` and `--effort` as a dispatch's or a schedule's `model`. */
const modelOfFlags = (input: {
  readonly model: ReadonlyArray<string>;
  readonly effort: Option.Option<string>;
}) =>
  Effect.map(modelsOf(input.model, Option.getOrUndefined(input.effort)), (models) => {
    const [first, ...rest] = models;
    return first === undefined ? {} : { model: rest.length === 0 ? first : models };
  });

/**
 * `[preset] message`: `--preset` if given, else a first word that names a preset or a job (and is
 * not the whole message), else none.
 */
const presetAndWords = (
  nest: Nest.Nest["Service"],
  flag: Option.Option<string>,
  message: ReadonlyArray<string>,
): readonly [string | undefined, ReadonlyArray<string>] => {
  if (Option.isSome(flag)) {
    return [flag.value, message];
  }
  const [first, ...rest] = message;
  return first !== undefined && rest.length > 0 && nest.presets.has(first)
    ? [first, rest]
    : [undefined, message];
};

/** The `[preset] message` of `run` and `schedule add`. */
const presetMessage = Argument.String("message").pipe(
  Argument.withDescription(
    "[preset] message: the message, its words joined with spaces; a first word that names one of the project's presets or jobs (and is not the whole message) is that one. Default: none.",
  ),
  Argument.variadic({ min: 1 }),
);

const presetFlag = optional(
  "preset",
  "The preset or job, by name. Default: the first word, where it names one.",
);

/** What a run is of: its preset, its job, or `default`. */
const labelOf = Presets.labelOf;

const runCommand = Command.make(
  "run",
  {
    message: presetMessage,
    preset: presetFlag,
    thread: optional("thread", "Go on with this thread, by its id. Default: a new one."),
    key: optional("key", "Go on with the project's thread of this key, or start one with it."),
    project: optional(
      "project",
      "The project a new thread is in. Default: the config's, or default.",
    ),
    title: optional("title", "The thread's title, for a new thread. Default: the message."),
    supersede: optional(
      "supersede",
      "Cancel the thread's unfinished runs sent with this key before this one starts.",
    ),
    model: Flag.String("model").pipe(
      Flag.withDescription(
        "A model to run on, as provider/model or provider/model@effort (`nest catalog` lists them); repeat for a failover list. Default: the preset's, the config's, the one `nest model set` saved, else the first available provider's own.",
      ),
      Flag.atLeast(0),
    ),
    effort: optional("effort", "The effort of the --model given, one the catalog lists for it."),
    instructions: optional("instructions", "Instructions for the run, after the preset's own."),
    ...accessFlags,
    cwd: optional("cwd", "Where the agent works, from its workspace. Default: the workspace."),
    workspace: optional(
      "workspace",
      "Where the run works: current (the root), worktree (a worktree of the thread's own), or a directory.",
    ),
    worktree: optional("worktree", "Work in this worktree, by its id (`nest workspace ls`)."),
    branch: optional("branch", "Work in a worktree on this branch, made where there is none."),
    base: optional("base", "Work in a worktree started from this commit, branch or tag."),
    fetch: Flag.Boolean("fetch").pipe(
      Flag.withDescription("Fetch the remote first, for a new worktree to start from what it has."),
      Flag.withDefault(false),
    ),
    ref: optional("ref", "The commit, branch or tag the run's worktree is put at."),
    data: optional("data", "The thread's creation data, as JSON, for a new thread."),
    runData: optional("run-data", "This run's own data, as JSON, for its tools and its check."),
    attach,
    root,
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print the whole run as JSON."),
      Flag.withDefault(false),
    ),
  },
  Effect.fnUntraced(
    function* (input) {
      const path = yield* Path.Path;
      const nest = yield* Nest.Nest;
      const log = activity(yield* Console.Console);
      if (Option.isSome(input.worktree) && Option.isSome(input.workspace)) {
        return yield* new BadOptions({ issue: "Give --worktree or --workspace, not both." });
      }
      const isNew = Option.isSome(input.branch) || Option.isSome(input.base) || input.fetch;
      if (
        isNew &&
        (Option.isSome(input.worktree) ||
          Option.getOrElse(input.workspace, () => "worktree") !== "worktree")
      ) {
        return yield* new BadOptions({
          issue: "--branch, --base and --fetch are for a new worktree (--workspace worktree).",
        });
      }
      const workspace = Option.isSome(input.worktree)
        ? { worktree: input.worktree.value }
        : isNew
          ? Workspace.worktree({
              ...given("branch", input.branch),
              ...given("base", input.base),
              ...(input.fetch ? { fetch: true } : {}),
            })
          : Option.isSome(input.workspace)
            ? workspaceOf(input.workspace.value, path.resolve(input.workspace.value))
            : undefined;
      const [preset, words] = presetAndWords(nest, input.preset, input.message);
      const access = accessOfFlags(input);
      const started = yield* nest.dispatch(preset, {
        message: words.join(" "),
        ...(yield* modelOfFlags(input)),
        ...given("instructions", input.instructions),
        ...access,
        ...given("thread", input.thread),
        ...given("key", input.key),
        ...given("project", input.project),
        ...given("title", input.title),
        ...given("supersede", input.supersede),
        ...given("cwd", input.cwd),
        ...(workspace === undefined ? {} : { workspace }),
        ...given("ref", input.ref),
        ...(input.attach.length > 0 ? { attachments: input.attach.map(attachmentOf) } : {}),
        ...(Option.isSome(input.data) ? { data: yield* parseData(input.data.value) } : {}),
        ...(Option.isSome(input.runData)
          ? { runData: yield* parseData(input.runData.value, "--run-data") }
          : {}),
        actor: CLI,
      });
      yield* Console.error(
        `[nest] ${labelOf(started)}, thread ${started.thread}, run ${started.id}${(yield* nest.role) === "client" ? " (run by the store's worker)" : ""}`,
      );
      const printer = yield* started.events().pipe(
        Stream.runForEach((event) => Effect.sync(() => log.onEvent(event))),
        Effect.ignore,
        Effect.forkScoped,
      );
      // Interrupting the command (Ctrl-C) cancels the run before Nest closes.
      const result = yield* started.await.pipe(
        Effect.onInterrupt(() => Effect.ignore(started.cancel({ reason: "interrupted" }))),
        // The printer ends at the event that settles the run: it may be a little behind.
        Effect.ensuring(
          Fiber.await(printer).pipe(
            Effect.timeout("2 seconds"),
            Effect.ignore,
            Effect.andThen(Fiber.interrupt(printer)),
            Effect.andThen(Effect.sync(log.flush)),
          ),
        ),
        // Cancelled from elsewhere: by another process, or a later run with its supersede key.
        Effect.tapError((error) =>
          isRunCancelled(error)
            ? Console.error(
                error.supersededBy === undefined
                  ? `[nest] cancelled${actorName(error.by)}`
                  : `[nest] superseded by ${error.supersededBy}`,
              )
            : Effect.void,
        ),
      );
      const typed = typeof result.output !== "string" || result.output !== result.text;
      if (result.worktree !== undefined) {
        const { worktree, branch, commits, uncommitted } = result.worktree;
        yield* Console.error(
          `[nest] worktree ${worktree}${branch === undefined ? "" : ` on ${branch}`}: ${commits.length === 1 ? "1 commit" : `${commits.length} commits`}${uncommitted ? ", uncommitted changes left" : ""}`,
        );
        for (const { sha, subject } of commits) {
          yield* Console.error(`[nest]   ${sha.slice(0, 12)} ${subject}`);
        }
      }
      yield* Console.log(
        input.json
          ? JSON.stringify({ preset: started.preset, job: started.job, ...result }, null, 2)
          : typed
            ? JSON.stringify(result.output, null, 2)
            : result.text,
      );
    },
    (effect, input) => withNest(input.root, Effect.scoped(effect), "auto"),
  ),
).pipe(Command.withDescription("Send one message and print the answer."));

/** Whether a host the server binds is every address (`0.0.0.0`, `::`), not one name. */
const isWildcard = (host: string) => host === "0.0.0.0" || host === "::" || host === "[::]";

const serveCommand = Command.make(
  "serve",
  {
    port: optionalInt("port", "Default: $PORT, else 3000."),
    host: Flag.String("host").pipe(Flag.withDefault("127.0.0.1")),
    token: optional(
      "token",
      "The bearer token every request needs. Default: $NEST_TOKEN, else one generated and printed.",
    ),
    noAuth: Flag.Boolean("no-auth").pipe(
      Flag.withDescription("Take requests with no token: only on a loopback host."),
      Flag.withDefault(false),
    ),
    allowedHost: Flag.String("allowed-host").pipe(
      Flag.withDescription(
        "A Host requests may name besides the loopback ones and --host (name, or name:port); repeat for more.",
      ),
      Flag.atLeast(0),
    ),
    allowedOrigin: Flag.String("allowed-origin").pipe(
      Flag.withDescription(
        "A browser origin requests may come from (https://app.example); repeat for more. Default: none.",
      ),
      Flag.atLeast(0),
    ),
    raiseAccess: Flag.Boolean("raise-access").pipe(
      Flag.withDescription(
        "Let a dispatch ask for more access than its preset's own (read, without one), or auto where it asks.",
      ),
      Flag.withDefault(false),
    ),
    manage: Flag.Boolean("manage").pipe(
      Flag.withDescription(
        "Let requests set up providers and sign them in and out: who has the token may then run any program here.",
      ),
      Flag.withDefault(false),
    ),
    observability: Flag.Boolean("observability").pipe(
      Flag.withDescription(
        "Keep traces, logs, metrics and errors, of Nest and of what sends OTLP to /otlp, in .nest/telemetry.db. nest.config.ts may say how.",
      ),
      Flag.withDefault(false),
    ),
    root,
  },
  // Untraced: a span that lasts the whole process would parent everything the server does.
  Effect.fnUntraced(function* (input) {
    const path = yield* Path.Path;
    const directory = path.resolve(input.root);
    const port = Option.isSome(input.port)
      ? input.port.value
      : yield* report(Config.Port("PORT").pipe(Config.withDefault(3000)));
    const bound = input.host.toLowerCase();
    const loopback = Http.isLoopback(bound.replace(/^\[(.*)\]$/, "$1"));
    if (input.noAuth && Option.isSome(input.token)) {
      return yield* report(
        Effect.fail(new BadOptions({ issue: "Give --token or --no-auth, not both." })),
      );
    }
    if (input.noAuth && !loopback) {
      return yield* report(
        Effect.fail(
          new BadOptions({
            issue: `--no-auth serves only a loopback host (127.0.0.1, localhost, ::1), not ${input.host}: give a token instead.`,
          }),
        ),
      );
    }
    const fromEnv = yield* Config.option(McpServer.TOKEN);
    const given = Option.isSome(input.token)
      ? Option.some(Redacted.make(input.token.value))
      : fromEnv;
    if (!input.noAuth && Option.isSome(given) && Redacted.value(given.value) === "") {
      return yield* report(
        Effect.fail(
          new BadOptions({
            issue:
              "The configured bearer token is empty: give a non-empty token (--token / NEST_TOKEN) or unset it to generate one.",
          }),
        ),
      );
    }
    const token: Redacted.Redacted | false = input.noAuth
      ? false
      : Option.getOrElse(given, () => Redacted.make(randomBytes(32).toString("base64url")));
    const boundHost = bound.includes(":") && !bound.startsWith("[") ? `[${bound}]` : bound;
    const options: Http.Options = {
      token,
      allowedHosts: [...(loopback || isWildcard(bound) ? [] : [boundHost]), ...input.allowedHost],
      allowedOrigins: input.allowedOrigin,
      raiseAccess: input.raiseAccess,
      manage: input.manage,
    };
    // app.ts is the project's route layer, imported at run time: that it is a layer is all that
    // can be checked of it.
    // oxlint-disable-next-line quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- a layer imported at run time
    const app = (yield* report(Project.loadApp(directory))) as unknown as
      | ReturnType<typeof Http.routes>
      | undefined;
    const own = Layer.mergeAll(Http.routes(options), McpServer.route(token, options));
    // The app's routes authenticate themselves (a webhook checks its signature): they get the
    // Host and Origin checks, not the token.
    const routes =
      app === undefined
        ? own
        : Layer.mergeAll(own, app.pipe(Layer.provide(Http.guard(options, "boundary"))));
    const server = Http.serve(routes, { port, host: input.host }).pipe(
      Layer.provide(nestLayer(directory, "auto", { observed: input.observability })),
    );
    const url = `http://${input.host.includes(":") && !input.host.startsWith("[") ? `[${input.host}]` : input.host}:${port}`;
    yield* Console.error(
      `[nest] serving ${directory} on ${url}${app === undefined ? " (no app.ts: Nest's routes only)" : ""}, MCP at /mcp`,
    );
    if (token === false) {
      yield* Console.error(
        "[nest] no authentication (--no-auth): any process on this machine may call it.",
      );
    } else {
      if (Option.isNone(given)) {
        yield* Console.error(
          `[nest] token (generated; set NEST_TOKEN or --token to keep one): ${Redacted.value(token)}`,
        );
      }
      yield* Console.error(
        `[nest] call it with: curl -H "Authorization: Bearer $NEST_TOKEN" -H "content-type: application/json" -d '{"message":"hello"}' ${url}/dispatch`,
      );
    }
    if (isWildcard(bound) && input.allowedHost.length === 0) {
      yield* Console.error(
        "[nest] bound to every address: requests are taken by a loopback Host only; give --allowed-host for the names it is reached by.",
      );
    }
    return yield* report(Layer.launch(server));
  }),
).pipe(Command.withDescription("Serve Nest's routes and the project's app.ts until stopped."));

const mcpCommand = Command.make(
  "mcp",
  { root },
  Effect.fnUntraced(function* (input) {
    // stdout carries the protocol: logs go to stderr.
    return yield* report(McpServer.stdio.pipe(Effect.provide(nestLayer(input.root, "auto")))).pipe(
      Effect.provideService(References.LogToStderr, true),
    );
  }),
).pipe(
  Command.withDescription(
    "Serve Nest's MCP tools (list_providers, start_thread, wait_run, ...) over stdio, for a local agent.",
  ),
);

// --- workspaces --------------------------------------------------------------------------------

const json = Flag.Boolean("json").pipe(
  Flag.withDescription("Print it as JSON."),
  Flag.withDefault(false),
);

const workspaceList = Command.make(
  "ls",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const workspaces = yield* nest.workspaces.list();
    if (input.json) {
      return yield* Console.log(JSON.stringify(workspaces, null, 2));
    }
    if (workspaces.length === 0) {
      return yield* Console.error("[nest] no worktrees");
    }
    return yield* Console.log(
      workspaces
        .map((workspace) =>
          [
            workspace.id,
            workspace.kind,
            workspace.thread,
            workspace.retain === "run" ? "for a run" : "for the thread",
            workspace.path,
            ...(workspace.details["cleanedAt"] === undefined ? [] : ["cleaned"]),
          ].join("\t"),
        )
        .join("\n"),
    );
  }, onNest),
).pipe(Command.withDescription("List the worktrees Nest made: id, kind, thread, path."));

const workspaceRemove = Command.make(
  "rm",
  {
    ids: Argument.String("id").pipe(
      Argument.withDescription("A worktree's id, as `nest workspace ls` prints it."),
      Argument.variadic({ min: 1 }),
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Remove a worktree in use, or with uncommitted changes."),
      Flag.withDefault(false),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    for (const id of input.ids) {
      yield* nest.workspaces.remove(id, { force: input.force });
      yield* Console.error(`[nest] removed ${id}`);
    }
  }, onNest),
).pipe(Command.withDescription("Remove worktrees, and what Nest kept of them."));

const workspaceClean = Command.make(
  "clean",
  {
    idle: optional("idle", 'Those nothing happened in for this long: "7 days".'),
    archived: Flag.Boolean("archived").pipe(
      Flag.withDescription("Those of archived threads."),
      Flag.withDefault(false),
    ),
    merged: Flag.Boolean("merged").pipe(
      Flag.withDescription("Those whose commits are all in the branch they were started from."),
      Flag.withDefault(false),
    ),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what is no duration's words, `fromInput` gives none for.
    const idle = Option.map(input.idle, (text) => Duration.fromInput(text as Duration.Input));
    if (Option.isSome(idle) && Option.isNone(idle.value)) {
      return yield* new BadOptions({ issue: '--idle is a length of time, such as "7 days".' });
    }
    const rules = {
      ...given("idle", Option.flatten(idle)),
      ...(input.archived ? { archived: true } : {}),
      ...(input.merged ? { merged: true } : {}),
    };
    const { cleaned, kept } = yield* nest.workspaces.clean(
      Object.keys(rules).length === 0 ? undefined : rules,
    );
    if (input.json) {
      return yield* Console.log(JSON.stringify({ cleaned, kept }, null, 2));
    }
    for (const { id, because } of cleaned) {
      yield* Console.error(`[nest] cleaned ${id} (${because})`);
    }
    for (const { id, because, reason } of kept) {
      yield* Console.error(`[nest] kept ${id} (${because}): ${reason}`);
    }
    if (cleaned.length === 0 && kept.length === 0) {
      yield* Console.error("[nest] nothing to clean");
    }
  }, onNest),
).pipe(
  Command.withDescription(
    "Remove the directories of worktrees no one needs, by these rules or the config's. Their threads have them again when they go on.",
  ),
);

const workspaceCommand = Command.make("workspace").pipe(
  Command.withDescription("List, clean and remove the worktrees threads work in."),
  Command.withSubcommands([workspaceList, workspaceClean, workspaceRemove]),
);

// --- threads -----------------------------------------------------------------------------------

const threadArgument = Argument.String("thread").pipe(
  Argument.withDescription("The thread's id, as `nest thread ls` prints it."),
);

const firstLine = (value: string, length = 100) => {
  const line = value.split("\n").find((part) => part.trim() !== "") ?? "";
  return line.length <= length ? line : `${line.slice(0, length - 1)}…`;
};

const threadList = Command.make(
  "ls",
  {
    project: optional("project", "Only this project's."),
    archived: Flag.Boolean("archived").pipe(
      Flag.withDescription("Include archived threads."),
      Flag.withDefault(false),
    ),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const threads = yield* nest.threads.list({
      ...given("project", input.project),
      archived: input.archived,
    });
    if (input.json) {
      return yield* Console.log(JSON.stringify(threads, null, 2));
    }
    if (threads.length === 0) {
      return yield* Console.error("[nest] no threads");
    }
    const rows = threads.map((thread) =>
      [
        thread.id,
        thread.key ?? "-",
        `${thread.status}${thread.archived ? " (archived)" : ""}`,
        `${thread.runs} run${thread.runs === 1 ? "" : "s"}`,
        thread.updatedAt,
        thread.title,
      ].join("\t"),
    );
    return yield* Console.log(rows.join("\n"));
  }, onNest),
).pipe(
  Command.withDescription("List threads, most recently changed first: id, key, status, title."),
);

const describeRun = (run: Store.Run, requests: ReadonlyArray<Store.Request>): Array<string> => {
  const head = [
    run.id,
    run.state,
    run.preset ?? run.job ?? "",
    run.model === undefined ? "" : modelText(run.model),
    run.createdAt,
    run.ref === undefined ? "" : `at ${run.ref}`,
    run.pausedUntil === undefined ? "" : `until ${run.pausedUntil}`,
    run.supersededBy === undefined ? "" : `superseded by ${run.supersededBy}`,
    run.state === "failed" ? (storedErrorMessage(run.error).split("\n")[0] ?? "") : "",
  ]
    .filter((part) => part !== "")
    .join("  ");
  const answer =
    run.output !== undefined ? JSON.stringify(run.output) : run.text === undefined ? "" : run.text;
  const said = "text" in run.input ? run.input.text : run.input.kind;
  const asks = Schema.is(Schema.Struct({ title: Schema.String }));
  return [
    head,
    `  > ${firstLine(said)}`,
    ...(answer === "" ? [] : [`  < ${firstLine(answer, 200)}`]),
    ...requests.flatMap((request) =>
      request.run === run.id
        ? [`  ? ${request.id}: ${asks(request.payload) ? request.payload.title : request.kind}`]
        : [],
    ),
    ...run.problems.map(({ problem }) => `  ! ${firstLine(problem, 200)}`),
  ];
};

const threadShow = Command.make(
  "show",
  { thread: threadArgument, json, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const found = yield* nest.threads.read(input.thread);
    if (Option.isNone(found)) {
      return yield* new ThreadError({ thread: input.thread, reason: "not_found" });
    }
    const detail = found.value;
    if (input.json) {
      return yield* Console.log(JSON.stringify(detail, null, 2));
    }
    const { thread } = detail;
    const requests = yield* nest.requests.list({ thread: thread.id });
    yield* Console.log(
      `${thread.id}${thread.key === undefined ? "" : ` ${thread.key}`}: ${thread.title}\n${thread.status}${thread.archived ? ", archived" : ""}, ${thread.runs} run${thread.runs === 1 ? "" : "s"}, created ${thread.createdAt}${thread.workspace === undefined ? "" : `, worktree ${thread.workspace.id}`}`,
    );
    return yield* Console.log(
      detail.runs.map((run) => describeRun(run, requests).join("\n")).join("\n"),
    );
  }, onNest),
).pipe(Command.withDescription("Show a thread: its runs, each message and its answer."));

const threadArchive = Command.make(
  "archive",
  { thread: threadArgument, root },
  Effect.fnUntraced(function* (input) {
    yield* (yield* Nest.Nest).threads.archive(input.thread, { actor: CLI });
    yield* Console.error(`[nest] archived ${input.thread}`);
  }, onNest),
).pipe(Command.withDescription("Archive a thread: `thread ls` leaves it out."));

const threadUnarchive = Command.make(
  "unarchive",
  { thread: threadArgument, root },
  Effect.fnUntraced(function* (input) {
    yield* (yield* Nest.Nest).threads.unarchive(input.thread, { actor: CLI });
    yield* Console.error(`[nest] unarchived ${input.thread}`);
  }, onNest),
).pipe(Command.withDescription("Bring an archived thread back."));

const threadRemove = Command.make(
  "rm",
  {
    thread: threadArgument,
    force: Flag.Boolean("force").pipe(
      Flag.withDescription(
        "Cancel its unfinished runs, and remove its worktree even with uncommitted changes.",
      ),
      Flag.withDefault(false),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    yield* (yield* Nest.Nest).threads.remove(input.thread, { force: input.force, actor: CLI });
    yield* Console.error(`[nest] removed ${input.thread}`);
  }, onNest),
).pipe(Command.withDescription("Delete a thread: its key is free again, and its worktree goes."));

const threadCommand = Command.make("thread").pipe(
  Command.withDescription("List, show, archive and delete threads."),
  Command.withSubcommands([threadList, threadShow, threadArchive, threadUnarchive, threadRemove]),
);

// --- runs of any process -------------------------------------------------------------------------

/** Who the CLI's commands act as. */
const CLI: Events.Actor = { kind: "user", id: "cli" };

const runArgument = Argument.String("run").pipe(Argument.withDescription("The run's id."));

const findRun = (id: string) =>
  Effect.gen(function* () {
    const found = yield* (yield* Nest.Nest).runs.handle(id);
    if (Option.isNone(found)) {
      return yield* new UnknownRun({ run: id });
    }
    return found.value;
  });

const cancelCommand = Command.make(
  "cancel",
  {
    run: runArgument,
    reason: optional("reason", "Why, as the run keeps it."),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const run = yield* findRun(input.run);
    yield* run.cancel({
      actor: CLI,
      ...given("reason", input.reason),
    });
    const info = yield* run.status;
    yield* Console.error(`[nest] ${run.id}: ${info.state}`);
  }, onNest),
).pipe(
  Command.withDescription(
    "Cancel a run, whichever process runs it (through the store), and wait for it to end.",
  ),
);

const OUTCOMES = { allow: "allow_once", "allow-always": "allow_always", reject: "reject" } as const;

const answerCommand = Command.make(
  "answer",
  {
    request: Argument.String("request").pipe(
      Argument.withDescription("The request's id, as `nest thread show` prints it."),
    ),
    outcome: Argument.Literals("outcome", ["allow", "allow-always", "reject"]),
    reason: optional("reason", "Told to the agent."),
    root,
  },
  Effect.fnUntraced(function* (input) {
    yield* (yield* Nest.Nest).requests.answer(
      input.request,
      {
        outcome: OUTCOMES[input.outcome],
        ...given("reason", input.reason),
      },
      { actor: CLI },
    );
    yield* Console.error(`[nest] ${input.request}: ${OUTCOMES[input.outcome]}`);
  }, onNest),
).pipe(Command.withDescription("Answer a permission request a run waits on, in any process."));

const steerCommand = Command.make(
  "steer",
  {
    run: runArgument,
    message: Argument.String("message").pipe(
      Argument.withDescription("The message; several words are joined with spaces."),
      Argument.variadic({ min: 1 }),
    ),
    attach,
    idempotencyKey: optional(
      "idempotency-key",
      "A name for this message, one per run: given again, it is not sent again, and says what came of it.",
    ),
    nowOnly: Flag.Boolean("now-only").pipe(
      Flag.withDescription(
        "Drop the message when no turn takes it, and fail, instead of queueing it.",
      ),
      Flag.withDefault(false),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const run = yield* findRun(input.run);
    const outcome = yield* run.steer(input.message.join(" "), {
      actor: CLI,
      ...(input.attach.length > 0 ? { attachments: input.attach.map(attachmentOf) } : {}),
      ...given("idempotencyKey", input.idempotencyKey),
      ...(input.nowOnly ? { queue: false } : {}),
    });
    if (
      outcome.outcome === "uncertain" ||
      outcome.outcome === "cancelled" ||
      outcome.outcome === "not_taken"
    ) {
      // It did not reach the turn, or no one knows: an exit code other than 0, with why.
      return yield* new SteerError({
        steer: outcome.steer,
        run: run.id,
        reason: outcome.outcome,
      });
    }
    return yield* Console.error(
      outcome.outcome === "accepted"
        ? `[nest] ${run.id}: steered`
        : `[nest] ${run.id}: queued as run ${outcome.run.id}`,
    );
  }, onNest),
).pipe(
  Command.withDescription(
    "Add a message to a run's turn, or queue it as the thread's next message when the turn cannot take it.",
  ),
);

const exportCommand = Command.make(
  "export",
  {
    thread: optional("thread", "A thread's events, its own and its runs'."),
    run: optional("run", "A run's events."),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    if (Option.isSome(input.thread) === Option.isSome(input.run)) {
      return yield* new BadExport();
    }
    const events = yield* nest.export(
      Option.isSome(input.thread)
        ? { thread: input.thread.value }
        : { run: Option.getOrElse(input.run, () => "") },
    );
    return yield* Console.log(events.map((event) => JSON.stringify(event)).join("\n"));
  }, onNest),
).pipe(Command.withDescription("Print a thread's or a run's events as JSON lines, oldest first."));

// --- schedules ---------------------------------------------------------------------------------

/** A time as its row has it: one that is no date hides no other row. */
const timeOf = (millis: number): string => {
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? `invalid date (${millis})` : date.toISOString();
};

const whenOf = (schedule: Store.Schedule): string =>
  schedule.cron !== undefined
    ? `cron ${schedule.cron} (${schedule.timezone ?? "UTC"})`
    : schedule.every === undefined
      ? `at ${timeOf(schedule.runAt ?? 0)}`
      : `every ${Duration.format(Duration.millis(schedule.every))}`;

const stoppedOf = ({ stopped }: Store.Schedule): string =>
  stopped === undefined
    ? "disabled"
    : `${stopped.reason}${stopped.detail === undefined ? "" : `: ${stopped.detail}`}`;

const lastOf = ({ lastOutcome, consecutiveFailures = 0 }: Store.Schedule): string =>
  lastOutcome === undefined
    ? "not run yet"
    : `last ${lastOutcome.state} ${lastOutcome.at}${consecutiveFailures > 1 ? ` (${consecutiveFailures} failures in a row)` : ""}`;

const describeSchedule = (schedule: Store.Schedule): string =>
  [
    schedule.id,
    `${labelOf(schedule)}${schedule.thread === undefined ? "" : ` ${schedule.thread}`}${schedule.threadKey === undefined ? "" : ` key ${schedule.threadKey}`}`,
    whenOf(schedule),
    schedule.enabled && schedule.nextRunAt !== undefined
      ? `next ${timeOf(schedule.nextRunAt)}`
      : stoppedOf(schedule),
    lastOf(schedule),
    schedule.name ?? firstLine(schedule.message),
  ].join("\t");

const describeExecution = (execution: Store.ScheduleExecution): string =>
  [
    execution.id,
    timeOf(execution.scheduledFor),
    execution.trigger,
    `${execution.state}${execution.reason === undefined ? "" : ` (${execution.reason})`}`,
    execution.runs.join(" ") || "-",
    firstLine(execution.error ?? ""),
  ].join("\t");

/** Prints what a schedule command made or changed: as JSON, or on a line. */
const printSchedule = (schedule: Store.Schedule, asJson: boolean) =>
  Console.log(asJson ? JSON.stringify(schedule, null, 2) : describeSchedule(schedule));

const scheduleList = Command.make(
  "ls",
  {
    project: optional("project", "Only this project's."),
    thread: optional("thread", "Only this thread's."),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const schedules = yield* nest.schedules.list({
      ...given("project", input.project),
      ...given("thread", input.thread),
    });
    if (input.json) {
      return yield* Console.log(JSON.stringify(schedules, null, 2));
    }
    if (schedules.length === 0) {
      return yield* Console.error("[nest] no schedules");
    }
    return yield* Console.log(schedules.map(describeSchedule).join("\n"));
  }, onNest),
).pipe(
  Command.withDescription(
    "List the schedules: id, preset and thread, when, next, how it last went, name or message.",
  ),
);

class BadSchedule extends Schema.TaggedError<BadSchedule>()("BadSchedule", {
  problem: Schema.String,
}) {
  override get message(): string {
    return this.problem;
  }
}

/** The settings `schedule add` and `schedule update` take. */
const scheduleFlags = {
  name: optional("name", "What to call it; the title of the threads it starts."),
  at: optional("at", "Once, at this ISO time."),
  every: optional("every", 'Every so long: "30 minutes", "1 hour", "1 day". At least a second.'),
  cron: optional(
    "cron",
    'By a cron expression: "0 3 * * *" is 03:00 each day, on the clock of --timezone.',
  ),
  timezone: optional(
    "timezone",
    "The IANA time zone of --cron, such as Asia/Almaty. Default: this machine's.",
  ),
  context: Flag.Literals("context", ["current", "persistent", "fresh"]).pipe(
    Flag.withDescription(
      "The thread of its runs: current (--thread), persistent (one of its own, or --key's), fresh (a new one each time, the default).",
    ),
    Flag.optional,
  ),
  thread: optional("thread", "On this thread, by its id."),
  key: optional("key", "On the project's thread of this key."),
  until: optional("until", "It does not fire after this ISO time."),
  maxExecutions: optionalInt("max-executions", "It fires this many times at most."),
  overlap: Flag.Literals("overlap", ["skip", "queue", "allow"]).pipe(
    Flag.withDescription(
      "What a time that comes while an execution has not ended does. Default: allow.",
    ),
    Flag.optional,
  ),
  misfire: Flag.Literals("misfire", ["skip", "once", "catch-up"]).pipe(
    Flag.withDescription("What the times missed while no worker ran come to. Default: once."),
    Flag.optional,
  ),
  retries: optionalInt("retries", "How many more runs an execution gets while its run fails."),
  retryDelay: optional(
    "retry-delay",
    'The pause before the first retry, which then doubles. Default: "1 minute".',
  ),
  suspendAfter: optionalInt("suspend-after", "Stops it once this many executions in a row failed."),
  notify: optional("notify", "The thread, by its id, told how its executions end."),
  notifyOn: Flag.Literals("notify-on", ["always", "failure", "never"]).pipe(
    Flag.withDescription("Which ends --notify is told. Default: always."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription(
      "A model its runs are on, as provider/model or provider/model@effort; repeat for a failover list.",
    ),
    Flag.atLeast(0),
  ),
  effort: optional("effort", "The effort of the --model given, one the catalog lists for it."),
  instructions: optional("instructions", "Instructions for its runs, after the preset's own."),
  workspace: optional(
    "workspace",
    "Where its runs work: current (the root), worktree (a worktree of the thread's own), or a directory.",
  ),
  ref: optional("ref", "The commit, branch or tag its runs' worktree is put at."),
  timeout: optional("timeout", 'How long each run may take in all: "1 hour".'),
  ...accessFlags,
};

/** The flags as `Schedules` takes them, with only what was given. */
const settingsOfFlags = Effect.fnUntraced(function* (input: Given<typeof scheduleFlags>) {
  const path = yield* Path.Path;
  if (Option.isSome(input.retryDelay) && Option.isNone(input.retries)) {
    return yield* new BadSchedule({ problem: "--retry-delay goes with --retries." });
  }
  if (Option.isSome(input.notifyOn) && Option.isNone(input.notify)) {
    return yield* new BadSchedule({ problem: "--notify-on goes with --notify." });
  }
  return {
    ...given("name", input.name),
    ...given("at", input.at),
    ...given("every", input.every),
    ...given("cron", input.cron),
    ...given("timezone", input.timezone),
    ...given("context", input.context),
    ...given("thread", input.thread),
    ...given("key", input.key),
    ...given("until", input.until),
    ...given("maxExecutions", input.maxExecutions),
    ...given("overlap", input.overlap),
    ...given("misfire", input.misfire),
    ...given("suspendAfter", input.suspendAfter),
    ...given("instructions", input.instructions),
    ...given("ref", input.ref),
    ...given("timeout", input.timeout),
    ...(Option.isSome(input.retries)
      ? {
          retry: {
            max: input.retries.value,
            ...given("delay", input.retryDelay),
          },
        }
      : {}),
    ...(Option.isSome(input.notify)
      ? { notify: { thread: input.notify.value, ...given("on", input.notifyOn) } }
      : {}),
    ...(yield* modelOfFlags(input)),
    ...(Option.isSome(input.workspace)
      ? { workspace: workspaceOf(input.workspace.value, path.resolve(input.workspace.value)) }
      : {}),
    ...accessOfFlags(input),
  };
});

const scheduleAdd = Command.make(
  "add",
  {
    message: presetMessage,
    preset: presetFlag,
    project: optional("project", "The project, for a schedule with no thread."),
    ...scheduleFlags,
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    if ([input.at, input.every, input.cron].filter(Option.isSome).length !== 1) {
      return yield* new BadSchedule({ problem: "Give --at, --every or --cron, one of them." });
    }
    const nest = yield* Nest.Nest;
    const [preset, words] = presetAndWords(nest, input.preset, input.message);
    const schedule = yield* nest.schedules.create(
      Schedules.fromPlain({
        ...(yield* settingsOfFlags(input)),
        ...(preset === undefined ? {} : { preset }),
        message: words.join(" "),
        ...given("project", input.project),
      }),
    );
    return yield* printSchedule(schedule, input.json);
  }, onNest),
).pipe(
  Command.withDescription(
    "Schedule a message, once (--at) or repeating (--every, --cron). The store's worker (nest serve) fires it.",
  ),
);

/** What `--clear` takes away, by the flag that sets it. */
const CLEARS = {
  name: "name",
  model: "model",
  timezone: "timezone",
  until: "until",
  "max-executions": "maxExecutions",
  overlap: "overlap",
  misfire: "misfire",
  retries: "retry",
  "suspend-after": "suspendAfter",
  notify: "notify",
  instructions: "instructions",
  workspace: "workspace",
  ref: "ref",
  timeout: "timeout",
  access: "access",
  permissions: "permissions",
} as const;

const scheduleId = Argument.String("id").pipe(
  Argument.withDescription("A schedule's id, as `nest schedule ls` prints it."),
);

const scheduleUpdate = Command.make(
  "update",
  {
    id: scheduleId,
    message: optional("message", "The message, instead of the one it has."),
    clear: Flag.Literals("clear", Struct.keys(CLEARS)).pipe(
      Flag.withDescription("Takes a setting away, by its flag's name; repeat for more."),
      Flag.atLeast(0),
    ),
    ...scheduleFlags,
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const cleared = Object.fromEntries(input.clear.map((name) => [CLEARS[name], null]));
    const schedule = yield* nest.schedules.update(
      input.id,
      Schedules.fromPlain({
        ...cleared,
        ...(yield* settingsOfFlags(input)),
        ...given("message", input.message),
      }),
    );
    return yield* printSchedule(schedule, input.json);
  }, onNest),
).pipe(
  Command.withDescription(
    "Change a schedule: each flag given replaces that setting, and --clear takes one away.",
  ),
);

/** A command that does one thing to a schedule, and prints it. */
const scheduleChange = (name: "pause" | "resume", description: string) =>
  Command.make(
    name,
    { id: scheduleId, json, root },
    Effect.fnUntraced(function* (input) {
      const nest = yield* Nest.Nest;
      return yield* printSchedule(yield* nest.schedules[name](input.id), input.json);
    }, onNest),
  ).pipe(Command.withDescription(description));

const schedulePause = scheduleChange(
  "pause",
  "Stop a schedule until it is resumed; a run of it under way goes on.",
);
const scheduleResume = scheduleChange(
  "resume",
  "Start a schedule that stopped again: paused, suspended after failures, or ended.",
);

const scheduleTrigger = Command.make(
  "trigger",
  { id: scheduleId, json, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const execution = yield* nest.schedules.trigger(input.id);
    return yield* Console.log(
      input.json ? JSON.stringify(execution, null, 2) : describeExecution(execution),
    );
  }, onNest),
).pipe(
  Command.withDescription(
    "Run a schedule once now, beside its own times. The store's worker (nest serve) starts it.",
  ),
);

const scheduleHistory = Command.make(
  "history",
  {
    id: scheduleId,
    limit: optionalInt("limit", "How many, the latest first. Default: 50."),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const executions = yield* nest.schedules.history(input.id, {
      limit: Option.getOrUndefined(input.limit),
    });
    if (input.json) {
      return yield* Console.log(JSON.stringify(executions, null, 2));
    }
    return executions.length === 0
      ? yield* Console.error("[nest] no executions")
      : yield* Console.log(executions.map(describeExecution).join("\n"));
  }, onNest),
).pipe(
  Command.withDescription(
    "List a schedule's executions, the latest first: when due, how it ended, its runs.",
  ),
);

const scheduleRemove = Command.make(
  "rm",
  {
    ids: Argument.String("id").pipe(
      Argument.withDescription("A schedule's id, as `nest schedule ls` prints it."),
      Argument.variadic({ min: 1 }),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    for (const id of input.ids) {
      yield* nest.schedules.remove(id);
      yield* Console.error(`[nest] removed ${id}`);
    }
  }, onNest),
).pipe(Command.withDescription("Delete schedules."));

const scheduleCommand = Command.make("schedule").pipe(
  Command.withDescription("List, add, change, run and remove schedules."),
  Command.withSubcommands([
    scheduleList,
    scheduleAdd,
    scheduleUpdate,
    schedulePause,
    scheduleResume,
    scheduleTrigger,
    scheduleHistory,
    scheduleRemove,
  ]),
);

// --- signals -----------------------------------------------------------------------------------

const signalCommand = Command.make(
  "signal",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription("The signal's name, as the jobs and follows that wait for it use."),
    ),
    payload: Argument.String("payload").pipe(
      Argument.withDescription("What it carries, as JSON."),
      Argument.optional,
    ),
    project: optional("project", "The project whose jobs and threads hear it. Default: this one."),
    id: optional("id", "Your name for this one: sent again with it, it is the same signal."),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const payload = Option.isNone(input.payload)
      ? undefined
      : yield* parseData(input.payload.value, "The payload");
    const sent = yield* nest.signal(input.name, {
      ...(payload === undefined ? {} : { payload }),
      project: Option.getOrUndefined(input.project),
      id: Option.getOrUndefined(input.id),
    });
    return yield* input.json
      ? Console.log(JSON.stringify(sent, null, 2))
      : Console.error(`[nest] sent ${sent.name} (${sent.id})`);
  }, onNest),
).pipe(
  Command.withDescription(
    "Say that something happened outside Nest: jobs that wait for it go on, threads that follow it are told.",
  ),
);

// --- the catalog -------------------------------------------------------------------------------

/** A catalog entry in a few lines, for a person: availability, models, efforts, access. */
const describeEntry = (entry: Catalog.Entry): Array<string> => {
  const head = [
    `${entry.name} (${entry.label}${entry.version === undefined ? "" : ` ${entry.version}`})`,
    entry.available ? "available" : `unavailable: ${entry.unavailable?.message ?? ""}`,
  ].join("  ");
  if (!entry.available) {
    return [head];
  }
  const models = entry.models.map((model) => {
    const effort = model.options.find((option) => option.id === "effort");
    const marks = [
      model.hidden === true ? "hidden" : undefined,
      model.id === entry.defaultModel ? "default" : undefined,
      effort === undefined
        ? undefined
        : `effort ${effort.values.map((value) => value.id).join("|")}${effort.default === undefined ? "" : ` (${effort.default})`}`,
    ].filter((mark) => mark !== undefined);
    return `  ${entry.name}/${model.id}${model.label === model.id ? "" : `  ${model.label}`}${marks.length === 0 ? "" : `  [${marks.join("; ")}]`}`;
  });
  const holds = (level: string, shell: boolean) =>
    entry.access.find(
      (row) =>
        row.level === level &&
        row.permissions === "auto" &&
        row.network === (level === "full") &&
        row.shell === shell,
    )?.held === true;
  const access = [
    ["none", false],
    ["read", false],
    ["read", true],
    ["workspace", true],
    ["full", true],
  ] as const;
  return [
    head,
    `  auth ${entry.auth}${entry.account?.email === undefined ? "" : ` as ${entry.account.email}`}; default model ${entry.defaultModel === undefined ? `its own (${entry.name})` : modelText(Catalog.defaultOf(entry))}`,
    ...(models.length === 0
      ? ["  (it lists no models: any model it takes is passed to it)"]
      : models),
    `  holds: ${access
      .map(
        ([level, shell]) =>
          `${level}${level === "none" ? "" : shell ? "" : " (no shell)"} ${holds(level, shell) ? "yes" : "no"}`,
      )
      .join(", ")}`,
  ];
};

const catalogCommand = Command.make(
  "catalog",
  {
    refresh: Flag.Boolean("refresh").pipe(
      Flag.withDescription("Ask every provider again."),
      Flag.withDefault(false),
    ),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const entries = yield* nest.catalog({ refresh: input.refresh });
    if (input.json) {
      return yield* Console.log(JSON.stringify(entries, null, 2));
    }
    const saved = yield* nest.defaultModel.get;
    return yield* Console.log(
      [
        ...entries.flatMap(describeEntry),
        ...(Option.isSome(saved) ? [`saved default: ${modelText(saved.value)}`] : []),
      ].join("\n"),
    );
  }, onNest),
).pipe(
  Command.withDescription(
    "List the providers: installed and signed in or why not, their models with efforts, the access they hold.",
  ),
);

// --- the providers -----------------------------------------------------------------------------

/** A provider on a line: `claude-work (Claude Code)  home ~/.claude-work, env TOKEN`. */
const describeProvider = (provider: ProviderRecord.Provider): string => {
  const settings = [
    provider.command === undefined ? undefined : `command ${provider.command}`,
    provider.args === undefined ? undefined : `args ${provider.args.join(" ")}`,
    provider.home === undefined ? undefined : `home ${provider.home}`,
    provider.accountHome === undefined ? undefined : `account home ${provider.accountHome}`,
    provider.signInMethod === undefined ? undefined : `signs in by ${provider.signInMethod}`,
    // Their names alone: a value may be one that was not marked secret.
    Object.keys(provider.env).length === 0
      ? undefined
      : `env ${Object.keys(provider.env).join(", ")}`,
    provider.color === undefined ? undefined : `color ${provider.color}`,
    provider.modelOrder === undefined ? undefined : `models ${provider.modelOrder.join(", ")}`,
    provider.enabled ? undefined : "off",
    provider.problem,
  ].filter((setting) => setting !== undefined);
  return `${provider.id} (${provider.label})${settings.length === 0 ? "" : `  ${settings.join("; ")}`}`;
};

/** `NAME=value` flags as a record; a name alone, or with an empty name, is refused. */
const pairsOf = (flag: string, given: ReadonlyArray<string>) =>
  Effect.forEach(given, (pair) => {
    const at = pair.indexOf("=");
    return at <= 0
      ? Effect.fail(new BadOptions({ issue: `--${flag} takes NAME=value, not "${pair}".` }))
      : Effect.succeed([pair.slice(0, at), pair.slice(at + 1)] as const);
  });

const providerFlags = {
  label: optional("label", "What it is called."),
  command: optional("command", "The program it runs, by name or path."),
  arg: Flag.String("arg").pipe(
    Flag.withDescription("An argument of the program (--arg=--chrome); repeat for more."),
    Flag.atLeast(0),
  ),
  home: optional("home", "A home of its own, which keeps its account apart (~/.claude-work)."),
  accountHome: optional(
    "account-home",
    "Codex: a new folder for this account's sign-in alone, which shares all else with its home.",
  ),
  signInMethod: optional(
    "sign-in-method",
    "Antigravity: google, or on a key among its variables, gemini-api-key or agent-platform.",
  ),
  color: optional("color", "Its accent, to tell it by: #d97757."),
  modelOrder: Flag.String("model-order").pipe(
    Flag.withDescription("A model to list first, by its own name; repeat for the next ones."),
    Flag.atLeast(0),
  ),
  env: Flag.String("env").pipe(
    Flag.withDescription("A variable it runs with, NAME=value; repeat for more."),
    Flag.atLeast(0),
  ),
  secret: Flag.String("secret").pipe(
    Flag.withDescription(
      "A variable that is secret, NAME=env:VARIABLE of Nest's own environment, or a reference of the project's `secrets`. The value is not kept.",
    ),
    Flag.atLeast(0),
  ),
  unset: Flag.String("unset").pipe(
    Flag.withDescription(
      "A variable, or a setting by its flag's name (label, command, arg, home, account-home, sign-in-method, color, model-order), to take away.",
    ),
    Flag.atLeast(0),
  ),
};

/** What `--unset` takes away of a provider beside its variables: by a flag's name, or its own. */
const SETTINGS = new Map([
  ...[
    "label",
    "command",
    "args",
    "home",
    "accountHome",
    "signInMethod",
    "color",
    "modelOrder",
    "hiddenModels",
    "customModels",
  ].map((name) => [name, name] as const),
  ["arg", "args"],
  ["account-home", "accountHome"],
  ["sign-in-method", "signInMethod"],
  ["model-order", "modelOrder"],
]);

const changesOf = Effect.fnUntraced(function* (input: Given<typeof providerFlags>) {
  const env: Record<string, ProviderRecord.EnvInput | null> = {};
  for (const [name, value] of yield* pairsOf("env", input.env)) {
    env[name] = value;
  }
  for (const [name, reference] of yield* pairsOf("secret", input.secret)) {
    env[name] = { secret: reference };
  }
  for (const name of input.unset.filter((each) => !SETTINGS.has(each))) {
    env[name] = null;
  }
  const changes: ProviderRecord.Changes = {
    ...Object.fromEntries(
      input.unset.flatMap((each) => {
        const setting = SETTINGS.get(each);
        return setting === undefined ? [] : [[setting, null]];
      }),
    ),
    ...given("label", input.label),
    ...given("command", input.command),
    ...(input.arg.length > 0 ? { args: input.arg } : {}),
    ...given("home", input.home),
    ...given("accountHome", input.accountHome),
    ...given("signInMethod", input.signInMethod),
    ...given("color", input.color),
    ...(input.modelOrder.length > 0 ? { modelOrder: input.modelOrder } : {}),
    ...(Object.keys(env).length === 0 ? {} : { env }),
  };
  return changes;
});

const providerId = Argument.String("name").pipe(
  Argument.withDescription("The provider's name: what models name before the `/`."),
);

const providerList = Command.make(
  "list",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const providers = yield* nest.providers.list;
    yield* Console.log(
      input.json ? JSON.stringify(providers, null, 2) : providers.map(describeProvider).join("\n"),
    );
  }, onNest),
).pipe(Command.withDescription("Print the providers and how each is set up."));

const providerAdd = Command.make(
  "add",
  {
    name: providerId,
    kind: Flag.String("kind").pipe(
      Flag.withDescription(
        "What it is: claude, codex, antigravity, pi, or acp (any agent that speaks ACP).",
      ),
    ),
    ...providerFlags,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const changes = yield* changesOf(input);
    const added = yield* nest.providers.add(input.name, { ...changes, kind: input.kind });
    yield* Console.log(describeProvider(added));
  }, onNest),
).pipe(Command.withDescription("Add a provider: another account, or another agent."));

const providerSet = Command.make(
  "set",
  { name: providerId, ...providerFlags, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const changes = yield* changesOf(input);
    yield* Console.log(describeProvider(yield* nest.providers.update(input.name, changes)));
  }, onNest),
).pipe(Command.withDescription("Change how a provider is set up."));

const providerAgents = Command.make(
  "agents",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const agents = yield* nest.providers.registry;
    yield* Console.log(
      input.json
        ? JSON.stringify(agents, null, 2)
        : agents
            .map(({ id, name, version, by }) =>
              [`${id} (${name})`, version, by === undefined ? "not for this machine" : `by ${by}`]
                .filter((part) => part !== undefined)
                .join("  "),
            )
            .join("\n"),
    );
  }, onNest),
).pipe(Command.withDescription("Print the agents there are to add, from the registry of them."));

const providerAddAgent = Command.make(
  "add-agent",
  {
    agent: Argument.String("agent").pipe(
      Argument.withDescription("Its id in the registry: `nest provider agents` prints them."),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    yield* Console.log(describeProvider(yield* nest.providers.addFromRegistry(input.agent)));
  }, onNest),
).pipe(Command.withDescription("Add an agent of the registry."));

/** A command that does one thing to a provider by its name. */
const providerAct = <E>(
  name: string,
  description: string,
  act: (nest: Nest.Nest["Service"], id: string) => Effect.Effect<string, E>,
) =>
  Command.make(
    name,
    { name: providerId, root },
    Effect.fnUntraced(function* (input) {
      yield* Console.log(yield* act(yield* Nest.Nest, input.name));
    }, onNest),
  ).pipe(Command.withDescription(description));

const providerOrder = Command.make(
  "order",
  {
    names: Argument.String("name").pipe(
      Argument.withDescription("Their names, first to last; those left out come after."),
      Argument.variadic({ min: 1 }),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    yield* nest.providers.reorder(input.names);
    yield* Console.log((yield* nest.harnesses.names).join("\n"));
  }, onNest),
).pipe(Command.withDescription("Put the providers in order."));

const providerCommand = Command.make("provider").pipe(
  Command.withDescription(
    "The providers runs go to: Claude Code, Codex, more accounts of one, other agents.",
  ),
  Command.withSubcommands([
    providerList,
    providerAdd,
    providerSet,
    providerAct("enable", "Switch a provider on.", (nest, id) =>
      Effect.map(nest.providers.enable(id), describeProvider),
    ),
    providerAct("disable", "Switch a provider off: nothing runs on it.", (nest, id) =>
      Effect.map(nest.providers.disable(id), describeProvider),
    ),
    providerAct("remove", "Remove one that was added, or what was set of another.", (nest, id) =>
      Effect.as(nest.providers.remove(id), `removed ${id}`),
    ),
    providerAct("check", "Ask a provider what it is and can run.", (nest, id) =>
      Effect.gen(function* () {
        const entry = yield* nest.providers.check(id);
        if (Option.isSome(entry)) {
          return describeEntry(entry.value).join("\n");
        }
        const provider = (yield* nest.providers.list).find((each) => each.id === id);
        return provider === undefined ? id : describeProvider(provider);
      }),
    ),
    providerAct("install", "Install a provider's program, or update it.", (nest, id) =>
      Effect.map(nest.providers.install(id), describeProvider),
    ),
    providerAgents,
    providerAddAgent,
    providerOrder,
  ]),
);

// --- the default model -------------------------------------------------------------------------

const modelGet = Command.make(
  "get",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const saved = Option.getOrUndefined(yield* nest.defaultModel.get);
    if (input.json) {
      return yield* Console.log(JSON.stringify(saved ?? null, null, 2));
    }
    return yield* saved === undefined
      ? Console.error("[nest] no default model is saved: `nest model set <provider/model>`")
      : Console.log(modelText(saved));
  }, onNest),
).pipe(Command.withDescription("Print the saved default model."));

const modelSet = Command.make(
  "set",
  {
    model: Argument.String("model").pipe(
      Argument.withDescription(
        "The model, as provider/model or provider/model@effort (`nest catalog` lists them).",
      ),
    ),
    effort: optional("effort", "Its effort, one the catalog lists for it."),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const [model] = yield* modelsOf([input.model], Option.getOrUndefined(input.effort));
    if (model === undefined) {
      return;
    }
    const saved = yield* nest.defaultModel.set(model);
    yield* Console.log(modelText(saved));
    if ((yield* Project.load(input.root)).model !== undefined) {
      yield* Console.error("[nest] this project's config names a model, which goes before it");
    }
  }, onNest),
).pipe(Command.withDescription("Save the model runs go to when nothing else names one."));

const modelClear = Command.make(
  "clear",
  { root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    yield* nest.defaultModel.clear;
    yield* Console.error("[nest] no default model is saved now");
  }, onNest),
).pipe(Command.withDescription("Forget the saved default model."));

const modelCommand = Command.make("model").pipe(
  Command.withDescription("The default model: what a run goes to when nothing else names one."),
  Command.withSubcommands([modelGet, modelSet, modelClear]),
);

// --- saved lists of models, limits and usage ---------------------------------------------------

const describeModels = (models: ReadonlyArray<Models.ModelSelection>): string =>
  models.map(modelText).join(", ");

const modelsList = Command.make(
  "list",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const lists = yield* nest.models.list;
    if (input.json) {
      return yield* Console.log(JSON.stringify(lists, null, 2));
    }
    const saved = Object.entries(lists);
    return yield* saved.length === 0
      ? Console.error("[nest] no list is saved: `nest models set <name> <provider/model>...`")
      : Console.log(saved.map(([name, models]) => `${name}: ${describeModels(models)}`).join("\n"));
  }, onNest),
).pipe(Command.withDescription("Print the saved lists of models."));

const modelsSet = Command.make(
  "set",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription("The list's name; `default` is what runs go to otherwise."),
    ),
    models: Argument.String("model").pipe(
      Argument.withDescription(
        "Its models in the order they are tried, each provider/model or provider/model@effort.",
      ),
      Argument.variadic({ min: 1 }),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const saved = yield* nest.models.set(input.name, yield* modelsOf(input.models, undefined));
    yield* Console.log(`${input.name}: ${describeModels(saved)}`);
  }, onNest),
).pipe(Command.withDescription("Save a list of models by a name, for `model: { list }` to name."));

const modelsClear = Command.make(
  "clear",
  { name: Argument.String("name").pipe(Argument.withDescription("The list's name.")), root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    yield* nest.models.remove(input.name);
    yield* Console.error(`[nest] no list is saved as ${input.name} now`);
  }, onNest),
).pipe(Command.withDescription("Forget a saved list."));

const modelsCommand = Command.make("models").pipe(
  Command.withDescription("Lists of models saved by a name, each tried in order."),
  Command.withSubcommands([modelsList, modelsSet, modelsClear]),
);

const describeLimits = ({ provider, usage }: Limits.Limits): string => {
  if (!usage.available) {
    return `${provider}: ${usage.message}`;
  }
  const windows = usage.windows.map(
    ({ id, label, usedPercent, resetsAt }) =>
      `${label ?? id} ${Math.round(usedPercent)}%${resetsAt === undefined ? "" : `, resets ${resetsAt}`}`,
  );
  return `${provider}${usage.plan === undefined ? "" : ` (${usage.plan})`}: ${windows.join("; ") || "no limits"}`;
};

const limitsCommand = Command.make(
  "limits",
  {
    clear: optional(
      "clear",
      "Try a model again now, every one of a provider (its name), or `all`.",
    ),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    if (Option.isSome(input.clear)) {
      const [provider = "", ...model] = input.clear.value.split("/");
      const cleared = yield* nest.cooldowns.clear(
        provider === "all"
          ? undefined
          : { provider, ...(model.length === 0 ? {} : { model: model.join("/") }) },
      );
      return yield* Console.error(`[nest] ${cleared} cooldown(s) ended`);
    }
    const cooldowns = yield* nest.cooldowns.list;
    const limits = yield* nest.usage.limits({ refresh: true });
    return yield* Console.log(
      input.json
        ? JSON.stringify({ limits, cooldowns }, null, 2)
        : [
            ...limits.map(describeLimits),
            ...cooldowns.map(
              ({ provider, model, until }) =>
                `passed over: ${model === undefined ? `${provider} (every model)` : `${provider}/${model}`} until ${until}`,
            ),
          ].join("\n"),
    );
  }, onNest),
).pipe(
  Command.withDescription("How much of each plan is used, and the models passed over for a limit."),
);

const usageLine = (key: string, sum: Usage.Sum): string =>
  `${key}: ${sum.totalTokens.toLocaleString("en-US")} tokens in ${sum.runs} run(s)${
    sum.cost === undefined ? "" : `, $${sum.cost.toFixed(2)}${sum.partialCost ? " or more" : ""}`
  }`;

const usageCommand = Command.make(
  "usage",
  {
    by: Flag.Literals("by", Usage.Grouping.literals).pipe(
      Flag.withDescription("What a line is of."),
      Flag.withDefault("model"),
    ),
    since: optional("since", 'Runs since a time, or in the last while ("7 days").'),
    json,
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const totals = yield* nest.usage.totals({
      by: input.by,
      ...given("since", input.since),
    });
    return yield* Console.log(
      input.json
        ? JSON.stringify(totals, null, 2)
        : [
            ...totals.rows.map((row) => usageLine(row.key || "(no model)", row)),
            usageLine("total", totals.total),
          ].join("\n"),
    );
  }, onNest),
).pipe(Command.withDescription("What the runs in the store used: tokens, and cost where told."));

// --- tokens ------------------------------------------------------------------------------------

class UnknownToken extends Schema.TaggedError<UnknownToken>()("UnknownToken", {
  id: Schema.String,
}) {
  override get message(): string {
    return `There is no token ${this.id}: \`nest token ls\` lists them`;
  }
}

const tokenAdd = Command.make(
  "add",
  {
    label: Argument.String("label").pipe(
      Argument.withDescription("Whose token it is, to tell it from the others: laptop, ci."),
    ),
    access: Flag.Literals("access", ["ingest", "read", "use", "full"]).pipe(
      Flag.withDescription(
        "What it lets its holder do: ingest (send telemetry, nothing else), read, use (that, and dispatch, steer and answer), or full (that, and what --manage opens).",
      ),
      Flag.withDefault("full" as const),
    ),
    machine: Flag.String("machine").pipe(
      Flag.withDescription(
        "A machine it reaches through this Nest (`nest machine ls`), or `all`; repeatable.",
      ),
      Flag.atLeast(0),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const made = yield* nest.tokens.create({
      label: input.label,
      access: input.access,
      ...(input.machine.length === 0
        ? {}
        : { machines: input.machine.includes("all") ? "all" : input.machine }),
    });
    yield* Console.log(Redacted.value(made.token));
    yield* Console.error(`[nest] ${made.id} (${made.label}): it is not shown again`);
  }, onNest),
).pipe(Command.withDescription("Make a client's token, and print it this once."));

const tokenList = Command.make(
  "ls",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const tokens = yield* nest.tokens.list;
    if (input.json) {
      return yield* Console.log(JSON.stringify(tokens, null, 2));
    }
    const names = new Map((yield* nest.machines.list).map(({ id, name }) => [id, name]));
    for (const token of tokens) {
      const reached =
        token.machines === undefined || token.machines.length === 0
          ? ""
          : `  machines: ${
              token.machines === "all"
                ? "all"
                : token.machines.map((id) => names.get(id) ?? id).join(", ")
            }`;
      yield* Console.log(
        `${token.id}  ${token.createdAt}  ${token.access ?? "full"}  ${token.label}${reached}`,
      );
    }
  }, onNest),
).pipe(Command.withDescription("List the clients' tokens, without the tokens themselves."));

const tokenRemove = Command.make(
  "rm",
  {
    id: Argument.String("id").pipe(Argument.withDescription("The token's id (`nest token ls`).")),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const revoked = yield* nest.tokens.revoke(input.id);
    if (!revoked) {
      return yield* new UnknownToken({ id: input.id });
    }
    return yield* Console.error(`[nest] ${input.id} is revoked`);
  }, onNest),
).pipe(Command.withDescription("Revoke a client's token: a feed it has open ends."));

const tokenCommand = Command.make("token").pipe(
  Command.withDescription("The tokens of clients that call `nest serve`, one for each."),
  Command.withSubcommands([tokenAdd, tokenList, tokenRemove]),
);

// --- machines ----------------------------------------------------------------------------------

const machineName = Argument.String("name").pipe(
  Argument.withDescription("The machine's name, or its id (`nest machine ls`)."),
);

const describeMachine = ({ id, name, kind, settings = {} }: Machine.Machine) =>
  [name, id, kind, ...Object.values(settings)].join("  ");

const onProgress = (message: string) => void process.stderr.write(`[nest] ${message}\n`);

const machineAdd = Command.make(
  "add",
  {
    name: Argument.String("name").pipe(Argument.withDescription("What to call it: box, builds.")),
    ssh: optional(
      "ssh",
      "Reach it by this SSH host: `nest serve` is put there and started, if it is not.",
    ),
    directory: optional(
      "directory",
      "With --ssh, the folder its server works in, there (default: home).",
    ),
    url: optional("url", "Or where its `nest serve` answers, from this machine."),
    secret: optional(
      "secret",
      "The token its Nest takes: env:VARIABLE of Nest's own environment, or a reference of the project's `secrets`. The token is not kept.",
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    if (Option.isSome(input.url) === Option.isSome(input.ssh)) {
      return yield* new BadOptions({ issue: "Give --ssh or --url, one of them." });
    }
    if (Option.isSome(input.directory) && Option.isNone(input.ssh)) {
      return yield* new BadOptions({ issue: "--directory goes with --ssh." });
    }
    const added = yield* nest.machines.add(
      input.name,
      {
        ...(Option.isSome(input.ssh)
          ? {
              kind: "ssh",
              settings: {
                host: input.ssh.value,
                ...given("directory", input.directory),
              },
            }
          : { kind: "url", settings: { url: Option.getOrElse(input.url, () => "") } }),
        ...(Option.isSome(input.secret) ? { token: { secret: input.secret.value } } : {}),
      },
      { onProgress },
    );
    yield* Console.log(describeMachine(added));
  }, onNest),
).pipe(Command.withDescription("Reach another machine's Nest, and keep it by a name."));

const machineList = Command.make(
  "ls",
  { json, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const machines = yield* nest.machines.list;
    yield* input.json
      ? Console.log(JSON.stringify(machines, null, 2))
      : Effect.forEach(machines, (machine) => Console.log(describeMachine(machine)));
  }, onNest),
).pipe(Command.withDescription("List the machines this Nest reaches."));

const machineStatus = Command.make(
  "status",
  { name: machineName, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    const { state, detail } = yield* nest.machines.status(input.name);
    yield* Console.log(detail === undefined ? state : `${state}: ${detail}`);
  }, onNest),
).pipe(Command.withDescription("Ask a machine whether it is there: ready, or why not."));

const machineUpdate = Command.make(
  "update",
  {
    name: machineName,
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Though runs are at work there: they are interrupted."),
      Flag.withDefault(false),
    ),
    root,
  },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    yield* nest.machines.update(input.name, { force: input.force, onProgress });
    yield* Console.error(`[nest] ${input.name} is up to date`);
  }, onNest),
).pipe(Command.withDescription("Bring a machine reached by SSH to this version of Nest."));

const machineRemove = Command.make(
  "rm",
  { name: machineName, root },
  Effect.fnUntraced(function* (input) {
    const nest = yield* Nest.Nest;
    yield* nest.machines.remove(input.name);
    yield* Console.error(`[nest] ${input.name} is forgotten: what runs there goes on`);
  }, onNest),
).pipe(Command.withDescription("Forget a machine."));

const machineCommand = Command.make("machine").pipe(
  Command.withDescription("The other machines clients of `nest serve` reach through this one."),
  Command.withSubcommands([machineAdd, machineList, machineStatus, machineUpdate, machineRemove]),
);

export const cli = Command.make("nest").pipe(
  Command.withDescription(
    "Runs coding agents on any model: Claude Code, Codex, Antigravity, Pi and more.",
  ),
  Command.withSubcommands([
    runCommand,
    catalogCommand,
    modelCommand,
    modelsCommand,
    limitsCommand,
    usageCommand,
    providerCommand,
    serveCommand,
    tokenCommand,
    machineCommand,
    mcpCommand,
    threadCommand,
    cancelCommand,
    answerCommand,
    steerCommand,
    exportCommand,
    workspaceCommand,
    scheduleCommand,
    signalCommand,
  ]),
);
