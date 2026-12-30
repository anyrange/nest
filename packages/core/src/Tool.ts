// A tool is a function of the application's that the agent may call. It runs in the
// application's process, wherever the agent runs, and reaches the agent over MCP. `make` defines
// one whose `run` is an Effect; `define` one whose `run` is an async function. Both make the same
// value, which either API takes.
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Predicate from "effect/Predicate";

import type * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Schemas from "./Schemas.ts";
import type * as Workspace from "./Workspace.ts";

export { ContentBlock } from "./Harness.ts";

/** What a tool's run knows of the call it answers. */
export class ToolContext extends Context.Service<
  ToolContext,
  {
    /** The preset the run was dispatched with, by its name; none for one without. */
    readonly preset: string | undefined;
    readonly project: string;
    /** The thread's id. */
    readonly thread: string;
    /** The run the call is part of. */
    readonly run: string;
    /** The run's turn the call is part of, from 0. */
    readonly turn: number;
    /** Who dispatched the run, where the dispatch said. */
    readonly actor: Events.Actor | undefined;
    /**
     * The thread's creation data, as the preset's `data` schema decodes it. The model never chose
     * it: a trusted dispatch recorded it when the thread was created.
     */
    readonly data: unknown;
    /**
     * The run's own data, as the preset's `runData` schema decodes it: what the dispatch of this
     * run gave, `undefined` when it gave none. The model never chose it.
     */
    readonly runData: unknown;
    /**
     * The run's workspace: its `path`, and `exec` to run a command there from the application's
     * process (not the agent's). Give `exec` what the model chose through its `env`, never in the
     * command.
     */
    readonly workspace: Workspace.Workspace;
  }
>()("nest/Tool/ToolContext") {}

/** What a tool's run may use: the platform, an HTTP client, and its `ToolContext`. */
export type Services = Harness.Services | HttpClient.HttpClient | ToolContext;

/** A schema Nest can decode a model's input with: an Effect Schema, or any Standard Schema. */
export type InputSchema = Schemas.Any;

// --- rich answers --------------------------------------------------------------------------------

// A symbol, which no JSON has: a tool that returns what a model or a server gave it cannot be
// made to answer with blocks.
const ResultTypeId: unique symbol = Symbol.for("nest/Tool/RichResult");

/**
 * An answer of content blocks, as `Tool.result` makes one: what a tool returns to show the agent
 * an image, audio or a resource. Any other value a tool returns is told as text.
 */
export interface RichResult {
  readonly [ResultTypeId]: typeof ResultTypeId;
  readonly content: ReadonlyArray<Harness.ContentBlock>;
  /** The typed answer, for MCP's `structuredContent`: checked by the tool's `output`, if any. */
  readonly structured?: unknown;
  /** Whether the call failed: the agent is told so, and may correct it. */
  readonly isError: boolean;
}

/** An answer of content blocks: `Tool.result([Tool.text("Before:"), Tool.image(png, "image/png")])`. */
export const result = (
  blocks: ReadonlyArray<Harness.ContentBlock>,
  options: { readonly structured?: unknown; readonly isError?: boolean } = {},
): RichResult => ({
  [ResultTypeId]: ResultTypeId,
  content: blocks,
  isError: options.isError ?? false,
  ...(options.structured === undefined ? {} : { structured: options.structured }),
});

/** An answer of these blocks and nothing else: `return Tool.content(Tool.image(png, "image/png"))`. */
export const content = (...blocks: ReadonlyArray<Harness.ContentBlock>): RichResult =>
  result(blocks);

export const isRichResult = (value: unknown): value is RichResult =>
  Predicate.hasProperty(value, ResultTypeId);

/** A block of text, for `Tool.result`. */
export const text = (value: string): Harness.ContentBlock => ({ type: "text", text: value });

/** An image, its bytes in base64, for `Tool.result`. */
export const image = (data: string, mimeType: string): Harness.ContentBlock => ({
  type: "image",
  data,
  mimeType,
});

/** Audio, its bytes in base64, for `Tool.result`. */
export const audio = (data: string, mimeType: string): Harness.ContentBlock => ({
  type: "audio",
  data,
  mimeType,
});

/** A resource with its contents, `text` or (in base64) `blob`, for `Tool.result`. */
export const resource = (contents: {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly blob?: string;
}): Harness.ContentBlock => ({ type: "resource", resource: contents });

/** A link to a resource the agent may read, for `Tool.result`. */
export const resourceLink = (link: {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}): Harness.ContentBlock => ({ ...link, type: "resource_link" });

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "Done." : JSON.stringify(value);

/**
 * What an agent is told of the value a tool named `name` answered with: a `RichResult`'s blocks,
 * a string as it is, anything else as JSON. With an `output`, the value (or a rich one's
 * `structured`) is checked by it first; one that does not match is the tool's bug, and a defect.
 */
export const outcomeOf = (
  name: string,
  value: unknown,
  output: Schemas.Codec | undefined,
): Effect.Effect<Harness.Outcome> => {
  const rich = isRichResult(value) ? value : undefined;
  const isError = rich?.isError ?? false;
  // Without blocks, a rich answer is its structured one alone.
  const blocks =
    rich === undefined || rich.content.length === 0
      ? undefined
      : { text: Harness.contentText(rich.content), content: rich.content };
  const plain = rich === undefined ? value : rich.structured;
  // A failed call has no typed answer to check.
  if (output === undefined || isError) {
    return Effect.succeed({
      ...(blocks ?? { text: textOf(plain) }),
      isError,
      ...(rich?.structured === undefined ? {} : { structured: rich.structured }),
    });
  }
  return output.toJson(plain).pipe(
    Effect.mapError((issues) => new Error(`${name} answered with an invalid output:\n${issues}`)),
    Effect.orDie,
    Effect.map((structured) => ({
      ...(blocks ?? { text: JSON.stringify(structured, null, 2) }),
      isError,
      structured,
    })),
  );
};

// --- tools ---------------------------------------------------------------------------------------

const TypeId = "~nest/Tool";

/** A tool, as `Tool.make` or `defineTool` made it. `I` is its input. */
// oxlint-disable-next-line typescript/no-explicit-any -- a tool of any input: the phantom input type `make` gives is assignable both ways only with `any`.
export interface Tool<I = any> {
  readonly [TypeId]: { readonly input: I };
  /** snake_case: it is what the model calls. */
  readonly name: string;
  readonly description: string;
}

/** A tool as Nest runs it. */
export interface Spec extends Tool {
  /** Shown to the agent as JSON Schema; its input is decoded with it before `run` sees it. */
  readonly input: Schemas.Codec;
  /** The output's codec, for a tool whose answer is typed (MCP's `structuredContent`). */
  readonly output: Schemas.Codec | undefined;
  /** How long a call may take, in milliseconds. Default: as long as its turn. */
  readonly timeout: number | undefined;
  /**
   * Answers a call. What it succeeds with is what the agent is told: a string as it is, a
   * `RichResult` as its blocks, anything else as JSON. A failure is told to the agent as an error
   * it can correct.
   */
  readonly run: (input: unknown) => Effect.Effect<unknown, unknown, Services>;
}

export const isTool = (value: unknown): value is Tool => Predicate.hasProperty(value, TypeId);

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every tool is made by `build`, as a Spec.
export const specOf = (tool: Tool): Spec => tool as Spec;

const build = (
  name: string,
  description: string,
  input: Schemas.Any,
  output: Schemas.Any | undefined,
  timeout: Duration.Input | undefined,
  run: Spec["run"],
): Spec => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the input type is only a type: nothing is there at run time.
  [TypeId]: undefined as never,
  name,
  description,
  input: Schemas.inputCodecOf(input, `Tool ${name}'s input`),
  output: output === undefined ? undefined : Schemas.codecOf(output, `Tool ${name}'s output`),
  timeout: timeout === undefined ? undefined : Duration.toMillis(Duration.fromInputUnsafe(timeout)),
  run,
});

/**
 * Defines a tool whose `run` is an Effect:
 *
 * ```ts
 * const searchIssues = Tool.make("search_issues", {
 *   description: "Searches the issue tracker.",
 *   input: Schema.Struct({ query: Schema.String }),
 *   run: ({ query }) => Effect.succeed(search(query)),
 * });
 * ```
 */
export const make: {
  <S extends InputSchema, O extends InputSchema>(
    name: string,
    definition: {
      readonly description: string;
      readonly input: S;
      readonly output: O;
      /** How long a call may take before it is stopped. Default: as long as its turn. */
      readonly timeout?: Duration.Input;
      readonly run: (
        input: Schemas.TypeOf<S>,
      ) => Effect.Effect<Schemas.InputOf<O> | RichResult, unknown, Services>;
    },
  ): Tool<Schemas.TypeOf<S>>;
  <S extends InputSchema>(
    name: string,
    definition: {
      readonly description: string;
      readonly input: S;
      /** How long a call may take before it is stopped. Default: as long as its turn. */
      readonly timeout?: Duration.Input;
      readonly run: (input: Schemas.TypeOf<S>) => Effect.Effect<unknown, unknown, Services>;
    },
  ): Tool<Schemas.TypeOf<S>>;
} = (
  name: string,
  definition: {
    readonly description: string;
    readonly input: InputSchema;
    readonly output?: InputSchema;
    readonly timeout?: Duration.Input;
    readonly run: (input: unknown) => Effect.Effect<unknown, unknown, Services>;
  },
): Tool =>
  build(
    name,
    definition.description,
    definition.input,
    definition.output,
    definition.timeout,
    definition.run,
  );

/** The run's workspace as an async tool or check sees it: its `exec` a Promise. */
export interface PlainWorkspace {
  /** The directory the agent works in. */
  readonly path: string;
  /**
   * Runs a shell command (`sh -c`) in the workspace and waits for it. Pass values through `env`
   * (`"git show \"$REV:$FILE\""` with `env: { REV, FILE }`), never into the command's text.
   */
  exec(
    command: string,
    options?: {
      /** From the workspace. Default: the workspace. */
      readonly cwd?: string;
      readonly env?: Readonly<Record<string, string>>;
      /** Default 2 minutes. */
      readonly timeoutMillis?: number;
    },
  ): Promise<Workspace.ExecResult>;
}

/**
 * A workspace with its `exec` as a Promise. The command is its own closed Effect, run on its own
 * (it needs no service) and stopped when `signal` is.
 */
export const plainWorkspace = (
  workspace: Workspace.Workspace,
  signal?: AbortSignal,
): PlainWorkspace => ({
  path: workspace.path,
  exec: (command, options = {}) =>
    Effect.runPromiseExit(
      workspace.exec(command, {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMillis,
      }),
      signal === undefined ? {} : { signal },
    ).then((exit) => {
      if (exit._tag === "Success") {
        return exit.value;
      }
      throw Cause.squash(exit.cause);
    }),
});

/** What an async tool's `run` is given beside its input. */
export interface CallContext {
  /** The preset the run was dispatched with, by its name; none for one without. */
  readonly preset: string | undefined;
  readonly project: string;
  /** The thread's id. */
  readonly thread: string;
  /** The run the call is part of. */
  readonly run: string;
  /** The run's turn the call is part of, from 0. */
  readonly turn: number;
  /** Who dispatched the run, where the dispatch said. */
  readonly actor: Events.Actor | undefined;
  /** The thread's creation data, as the preset's `data` schema decodes it. */
  readonly data: unknown;
  /** The run's own data, as the preset's `runData` schema decodes it; `undefined` without any. */
  readonly runData: unknown;
  /** Aborted when the call is: its turn was cancelled or timed out. */
  readonly signal: AbortSignal;
  /** The run's workspace: its `path`, and `exec`. */
  readonly workspace: PlainWorkspace;
}

/** A tool whose `run` is an async function, as `defineTool` takes it. */
export interface Definition<S extends InputSchema, O extends InputSchema | undefined> {
  /** snake_case: it is what the model calls. */
  readonly name: string;
  readonly description: string;
  /** Shown to the agent as JSON Schema; the input is validated with it before `run` sees it. */
  readonly input: S;
  /** For a typed answer: the agent gets it as MCP's `structuredContent`, and as JSON text. */
  readonly output?: O;
  /**
   * How long a call may take, in milliseconds, before its `signal` is aborted and the agent is told
   * so. Default: as long as its turn.
   */
  readonly timeout?: number;
  /**
   * Answers a call. What it returns is what the agent is told: a string as it is, a `RichResult`
   * as its blocks, anything else as JSON. What it throws is told to the agent as an error it can
   * correct.
   */
  readonly run: (
    input: Schemas.TypeOf<S>,
    context: CallContext,
  ) => Promise<O extends InputSchema ? Schemas.InputOf<O> | RichResult : unknown>;
}

/** Defines a tool whose `run` is an async function. */
export const define = <S extends InputSchema, O extends InputSchema | undefined = undefined>(
  definition: Definition<S, O>,
): Tool<Schemas.TypeOf<S>> =>
  build(
    definition.name,
    definition.description,
    definition.input,
    definition.output,
    definition.timeout,
    Effect.fnUntraced(function* (input) {
      const context = yield* ToolContext;
      return yield* Effect.tryPromise({
        try: (signal) =>
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the input was decoded with `definition.input`.
          definition.run(input as Schemas.TypeOf<S>, {
            ...context,
            signal,
            workspace: plainWorkspace(context.workspace, signal),
          }),
        catch: (error) => error,
      });
    }),
  );

/** The tool an agent with a typed result answers through. */
export const SUBMIT_RESULT = "submit_result";

/** The tool an agent reports a problem with its task or environment through. */
export const REPORT_PROBLEM = "report_problem";

/** Why a tool cannot be offered; Nest checks when it loads the preset. */
export const problemOf = (tools: ReadonlyArray<Tool>): string | undefined => {
  const names = tools.map((tool) => tool.name);
  const invalid = names.find((name) => !/^[a-z][a-z0-9_]*$/.test(name));
  if (invalid !== undefined) {
    return `A tool's name is snake_case, and "${invalid}" is not.`;
  }
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    return `Two tools are named ${repeated}.`;
  }
  if (names.includes(SUBMIT_RESULT)) {
    return `${SUBMIT_RESULT} is the tool Nest takes results with.`;
  }
  if (names.includes(REPORT_PROBLEM)) {
    return `${REPORT_PROBLEM} is Nest's own tool.`;
  }
  return undefined;
};
