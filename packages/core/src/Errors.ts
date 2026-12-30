// What can go wrong when Nest is started, dispatched to, or asked about a thread, a run or a
// request; and how a run's error is stored, so that another process reads it back as the same
// error.
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Models from "./Models.ts";
import * as Store from "./Store.ts";
import * as Workspace from "./Workspace.ts";

/**
 * What is wrong with what Nest was given: a preset without a name (`no_name`), a name that is not one
 * (`bad_preset_name`), two presets of one name (`duplicate_preset`), a model that is not one
 * (`bad_model`), tools that break a rule (`bad_tools`), a workspace that is not one
 * (`bad_workspace`), a skill that cannot be read (`bad_skill`), toolkits that are not valid
 * (`bad_toolkit`), a project's or a provider's name that is not one (`bad_project`,
 * `bad_provider_name`), a limit or a length of time that is not one (`bad_limit`), MCP servers
 * that are not ones (`bad_mcp_servers`), a question about usage or a price that is not one
 * (`bad_usage`), telemetry that could not be opened (`bad_observability`), something that is not a preset, a provider or a storage value
 * (`not_a_preset`, `not_a_provider`, `not_a_storage`), or an option there is not
 * (`unknown_option`).
 */
export class InvalidOptions extends Schema.TaggedError<InvalidOptions>()("InvalidOptions", {
  reason: Schema.Literals([
    "no_name",
    "bad_preset_name",
    "duplicate_preset",
    "bad_model",
    "bad_tools",
    "not_a_preset",
    "not_a_provider",
    "not_a_storage",
    "bad_skill",
    "bad_workspace",
    "bad_project",
    "bad_toolkit",
    "bad_provider_name",
    "bad_limit",
    "bad_mcp_servers",
    "bad_observability",
    "bad_usage",
    "unknown_option",
  ]),
  /** The preset, or the job, by its name. */
  preset: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  problem: Schema.optional(Schema.String),
}) {
  override get message(): string {
    const preset = `Preset ${this.preset ?? ""}`;
    switch (this.reason) {
      case "no_name":
        return 'A preset Nest is given needs a name, such as definePreset({ name: "review", ... }).';
      case "bad_preset_name":
        return this.preset === "default"
          ? "default is what Nest calls a run without a preset: give the preset another name."
          : `${preset}: a preset's name is lowercase letters, digits, - and _.`;
      case "duplicate_preset":
        return `Two presets or jobs are named ${this.preset ?? ""}: give one another name, or leave it out of a preset that is made for one dispatch.`;
      case "bad_model":
        return `${preset}: a model is { provider, model, options? }, a list of them, or { list: "name" }.`;
      case "bad_tools":
        return `${preset}: ${this.problem ?? "its tools are not valid."}`;
      case "not_a_preset":
        return "presets and jobs hold what definePreset and defineJob make, and one of these is not.";
      case "not_a_provider":
        return `Provider ${this.name ?? ""} is not one: make it with claude(), codex(), acp() or pi().`;
      case "bad_skill":
        return `${preset}: ${this.problem ?? "a skill could not be read."}`;
      case "bad_workspace":
        return `${preset}: its workspace is "current", { path }, "worktree", worktree({ ... }), or a function of the thread's data that gives one.`;
      case "bad_toolkit":
        return `${this.preset === undefined ? `Toolkit ${this.name ?? ""}` : preset}: ${this.problem ?? "its toolkits are not valid."}`;
      case "bad_observability":
        return `The telemetry (observability): ${this.problem ?? "it could not be opened."}`;
      case "bad_project":
        return `"${this.name ?? ""}" is not a project name: use letters, digits, ., _ and -.`;
      case "bad_provider_name":
        return `"${this.name ?? ""}" is not a provider's name: use letters, digits, ., _ and -.`;
      case "bad_mcp_servers":
        return `${this.preset === undefined ? "Nest's MCP servers" : preset}: ${this.problem ?? "the MCP servers are not valid."}`;
      case "unknown_option":
        return `Nest has no option ${this.name ?? ""}. Its options: ${this.problem ?? "see Options"}.`;
      case "bad_usage":
        return `${this.name ?? "The usage"}: ${this.problem ?? "it is not valid."}`;
      case "bad_limit":
        return `${this.name ?? "A limit"} ${this.problem ?? "is a whole number, 1 or more; leave it out for no limit."}`;
      default:
        return `The storage: ${this.problem ?? "it is not one: make it with memory() or sqlite(file)."}`;
    }
  }
}

export class UnknownPreset extends Schema.TaggedError<UnknownPreset>()("UnknownPreset", {
  preset: Schema.String,
  known: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `There is no preset or job "${this.preset}". There are: ${this.known.join(", ") || "none"}.`;
  }
}

/** A provider by a name Nest does not have: it was not given, or was removed. */
export class UnknownProvider extends Schema.TaggedError<UnknownProvider>()("UnknownProvider", {
  provider: Schema.String,
  known: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `There is no provider "${this.provider}". Providers: ${this.known.join(", ") || "none"}.`;
  }
}

/** An answer to a request that is not open. */
export class UnknownRequest extends Schema.TaggedError<UnknownRequest>()("UnknownRequest", {
  request: Schema.String,
}) {
  override get message(): string {
    return `No request ${this.request} is waiting for an answer.`;
  }
}

/**
 * An answer that does not fit its request: a decision for a question, answers for an approval, or
 * a question answered with what it does not offer (`issues`).
 */
export class InvalidAnswer extends Schema.TaggedError<InvalidAnswer>()("InvalidAnswer", {
  request: Schema.String,
  /** What the request asks. */
  kind: Events.RequestKind,
  issues: Schema.optional(Schema.String),
}) {
  override get message(): string {
    const wants =
      this.kind === "approval"
        ? "a decision ({ outcome })"
        : "answers to its questions ({ answers })";
    return `Request ${this.request} takes ${wants}${this.issues === undefined ? "." : `: ${this.issues}`}`;
  }
}

/** What a session is asked for that not every harness does (`Harness.SessionCapabilities`). */
const OptionalCapability = Schema.Literals([
  "compaction",
  "fork",
  "interrupt",
  "modes",
  "questions",
  "externalMcp",
]);
export type OptionalCapability = typeof OptionalCapability.Type;

const CAPABILITY_TEXT: Readonly<Record<OptionalCapability, string>> = {
  compaction: "compact a session's context",
  fork: "fork a session",
  interrupt: "end a turn early without cancelling it",
  modes: "change a session's mode",
  questions: "ask the user questions",
  externalMcp: "connect to other MCP servers",
};

/** A harness was asked for something it does not do. */
export class UnsupportedCapability extends Schema.TaggedError<UnsupportedCapability>()(
  "UnsupportedCapability",
  {
    /** The harness's label, such as `Claude Code`. */
    harness: Schema.String,
    capability: OptionalCapability,
  },
) {
  override get message(): string {
    return `${this.harness} cannot ${CAPABILITY_TEXT[this.capability]}.`;
  }
}

/**
 * Why a thread cannot be used or changed as asked: `not_found` (no such thread), `busy` (it has
 * runs that have not ended), `deleted` (it was deleted).
 */
export class ThreadError extends Schema.TaggedError<ThreadError>()("ThreadError", {
  thread: Schema.String,
  reason: Schema.Literals(["not_found", "busy", "deleted"]),
}) {
  override get message(): string {
    const name = `Thread ${this.thread}`;
    switch (this.reason) {
      case "not_found":
        return `${name} does not exist.`;
      case "busy":
        return `${name} has runs that have not ended: cancel them, or force it.`;
      default:
        return `${name} was deleted.`;
    }
  }
}

/**
 * Why a schedule cannot be made or changed: `not_found` (no such schedule), `invalid` (its
 * options, said in `issues`), `thread` (its thread is archived or deleted).
 */
export class ScheduleError extends Schema.TaggedError<ScheduleError>()("ScheduleError", {
  reason: Schema.Literals(["not_found", "invalid", "thread"]),
  schedule: Schema.optional(Schema.String),
  issues: Schema.optional(Schema.String),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not_found":
        return `There is no schedule ${this.schedule ?? ""}.`;
      case "thread":
        return `The schedule's thread cannot run it: ${this.issues ?? ""}`;
      default:
        return `The schedule is not valid: ${this.issues ?? ""}`;
    }
  }
}

/** Why a follow cannot be made or cancelled: `not_found`, or `invalid` (`issues` says how). */
export class FollowError extends Schema.TaggedError<FollowError>()("FollowError", {
  reason: Schema.Literals(["not_found", "invalid"]),
  follow: Schema.optional(Schema.String),
  issues: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.reason === "not_found"
      ? `There is no follow ${this.follow ?? ""}.`
      : `The follow is not valid: ${this.issues ?? ""}`;
  }
}

/** Why a signal was not taken: its name, id or payload is not one. */
export class SignalError extends Schema.TaggedError<SignalError>()("SignalError", {
  issues: Schema.String,
}) {
  override get message(): string {
    return `The signal is not valid: ${this.issues}`;
  }
}

/** No run by that id. */
export class UnknownRun extends Schema.TaggedError<UnknownRun>()("UnknownRun", {
  run: Schema.String,
}) {
  override get message(): string {
    return `There is no run ${this.run}.`;
  }
}

/**
 * A steer neither reached its run's turn for sure nor was queued: whether the turn took it is not
 * known (`uncertain`), its run was cancelled, or its thread deleted, first (`cancelled`), or no turn
 * took it and it was not to be queued (`not_taken`). `run.steer` gives each as an outcome; this is for a caller that has no such outcome to give.
 */
export class SteerError extends Schema.TaggedError<SteerError>()("SteerError", {
  steer: Schema.String,
  run: Schema.String,
  reason: Schema.Literals(["uncertain", "cancelled", "not_taken"]),
}) {
  override get message(): string {
    return this.reason === "cancelled"
      ? `Run ${this.run} was cancelled before the message reached it, so it was not sent (${this.steer}).`
      : this.reason === "not_taken"
        ? `No turn of run ${this.run} took the message, and it was not queued (${this.steer}).`
        : `Whether run ${this.run}'s turn took the message is not known, so it was not sent again (${this.steer}): read the run before you repeat it.`;
  }
}

/**
 * This Nest was told to be the store's worker (`role: "worker"`), and another process is: its
 * lease runs until `until`.
 */
export class WorkerUnavailable extends Schema.TaggedError<WorkerUnavailable>()(
  "WorkerUnavailable",
  {
    owner: Schema.String,
    until: Schema.String,
  },
) {
  override get message(): string {
    return `Another process is this store's worker (${this.owner}, until ${this.until}): start this one as a client, or stop that one.`;
  }
}

/**
 * Why a dispatch cannot run as asked.
 *
 * - `thread_and_key`: it named a thread by both its id and its key.
 * - `wrong_project`: the thread named is in another project.
 * - `invalid_preset`: what was given as a preset is not one, or not a valid one (`issues`).
 * - `no_models`, `invalid_model`, `unknown_provider`: the models (`model`, `provider`); a provider
 *   Nest was not given, or that was removed.
 * - `invalid_models_name`: `list` is a list's name that cannot be one.
 * - `no_provider`: no model was named, and no provider is available to take its default from
 *   (`issues` says why each is not).
 * - `unknown_model`: the catalog lists the provider's models, and none is the one named
 *   (`issues` lists them).
 * - `invalid_model_options`: a value the catalog says the model does not take (`issues`).
 * - `invalid_result`: a result's schema Nest cannot use (`issues`).
 * - `invalid_skills`: a skill that cannot be read (`issues`).
 * - `invalid_access`: an access that is not a level or
 *   `{ level?, network?, shell?, enforce?, subagents? }`.
 * - `access_raised`: over HTTP, more than the preset's own access, permissions or reach, which the
 *   server did not allow (`raiseAccess`).
 * - `tools_need_worker`: tools, or a check, given with the dispatch, in a process that is not the
 *   store's worker (they cannot travel to it).
 * - `code_gone`: the run has tools or a check that lived in a process that is no longer its worker.
 * - `no_data_schema`, `invalid_data`: creation data where no preset has a data schema for it, or
 *   data that does not match it (`issues`).
 * - `invalid_stored_data`: the thread's recorded creation data no longer matches.
 * - `no_run_data_schema`, `invalid_run_data`: run data where no preset has a schema for it, or
 *   run data that does not match it (`issues`).
 * - `invalid_stored_run_data`: the run's recorded data no longer matches.
 * - `invalid_tools`: the tools for this thread (`issues`).
 * - `invalid_workspace`: a workspace that is not one, or a worktree id Nest does not know.
 * - `invalid_ref`: a ref that starts with `-`, or one given for a run with no worktree.
 * - `invalid_attachments`: attachments that are not a list of `{ path }`, `{ url }`,
 *   `{ data, mediaType }` or `{ id }`.
 * - `invalid_mcp_servers`: MCP servers that are not ones, or two of one name, or one named `nest`.
 * - `invalid_mode`: a mode the provider does not have, or one for a provider that has none.
 * - `access_not_held`: under `enforce: "strict"`, no provider of the models can hold the access
 *   (`issues` says why for each).
 * - `invalid_notify`: the thread to tell when the run ends is not there, or is the run's own.
 * - `invalid_budget`: a budget that is not `{ cost?, tokens? }`, each more than 0.
 * - `invalid_time`: `turnTimeout`, `idleTimeout` or `maxPause` is no length of time, or one without
 *   end (`issues` names it); or `timeout` or `wrapUp` is not one, or not the longer of the two.
 * - `invalid_concurrency`: a group that Nest's `concurrency` does not have.
 * - `invalid_toolkits`: a toolkit the dispatch names that Nest does not have, or its options.
 * - `is_a_job`: something only a run of a model takes (a model, tools, a steer), for a job
 *   (`issues`).
 */
const DispatchProblem = Schema.Literals([
  "thread_and_key",
  "wrong_project",
  "invalid_preset",
  "no_models",
  "invalid_model",
  "invalid_models_name",
  "unknown_provider",
  "no_data_schema",
  "invalid_data",
  "invalid_stored_data",
  "no_run_data_schema",
  "invalid_run_data",
  "invalid_stored_run_data",
  "invalid_tools",
  "invalid_workspace",
  "invalid_ref",
  "invalid_attachments",
  "access_not_held",
  "invalid_toolkits",
  "invalid_notify",
  "invalid_budget",
  "invalid_time",
  "invalid_concurrency",
  "no_provider",
  "unknown_model",
  "invalid_model_options",
  "invalid_result",
  "invalid_skills",
  "tools_need_worker",
  "code_gone",
  "invalid_access",
  "access_raised",
  "invalid_mcp_servers",
  "invalid_mode",
  "is_a_job",
]);
export type DispatchProblem = typeof DispatchProblem.Type;

export class InvalidDispatch extends Schema.TaggedError<InvalidDispatch>()("InvalidDispatch", {
  reason: DispatchProblem,
  /** The preset, or the job, by its name; `default` for a dispatch without one. */
  preset: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  provider: Schema.optional(Schema.String),
  /** What is wrong with what the caller gave, for it to fix. */
  issues: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const named = this.preset === undefined || this.preset === "default" ? undefined : this.preset;
    const what = named ?? "The dispatch";
    switch (this.reason) {
      case "thread_and_key":
        return "Name a thread by its id or by its key, not both.";
      case "invalid_preset":
        return `The preset is not valid: ${this.issues ?? ""}`;
      case "wrong_project":
        return `Thread ${this.thread ?? ""} is in another project${this.issues === undefined ? "" : `: ${this.issues}`}.`;
      case "no_models":
        return `${what} has no models: name one in Nest's options, the preset, or the dispatch.`;
      case "no_provider":
        return `No model was named, and no provider is available to run one:\n${this.issues ?? ""}`;
      case "unknown_model":
        return `${this.provider ?? "The provider"} has no model "${this.model ?? ""}". ${this.issues ?? ""}`;
      case "invalid_model_options":
        return `${this.model === undefined ? "The model options" : `Model ${this.model}`}: ${this.issues ?? "the options are not valid."}`;
      case "invalid_result":
        return this.issues ?? "The result's schema is not one Nest can use.";
      case "invalid_skills":
        return `${what}: ${this.issues ?? "a skill could not be read."}`;
      case "code_gone":
        return `The run was given ${this.issues ?? "code"} in a process that is no longer its worker, and cannot go on without: put it on a preset with a name, which every process that may work the store is given.`;
      case "invalid_access":
        return `${what}: ${this.issues ?? "the access is not one."}`;
      case "access_raised":
        return `Refused: ${this.issues ?? `the dispatch asks for more access than ${what} has.`}`;
      case "tools_need_worker":
        return "Tools and a check given with a dispatch run in the process that is the store's worker, and this one is not: put them on a preset with a name, or in a toolkit, there.";
      case "invalid_model":
        return `"${this.model ?? ""}" is not a model: it is { provider, model, options? }.`;
      case "invalid_models_name":
        return `"${this.model ?? ""}" is not the name of a list of models: use letters, digits, ., _ and -. `;
      case "unknown_provider":
        return `Nest has no provider "${this.provider ?? ""}"${this.model === undefined || this.model === "default" ? "" : `, which model "${this.model}" is on`}. ${this.issues ?? ""}`.trimEnd();
      case "no_data_schema":
        return `${named ?? "A dispatch without a preset"} takes no creation data: give the preset a data schema.`;
      case "invalid_data":
        return `The creation data does not match ${what}'s data schema:\n${this.issues ?? ""}`;
      case "invalid_stored_data":
        return `Thread ${this.thread ?? ""} has creation data that ${what}'s data schema no longer accepts.`;
      case "no_run_data_schema":
        return `${named ?? "A dispatch without a preset"} takes no run data: give the preset a runData schema.`;
      case "invalid_run_data":
        return `The run data does not match ${what}'s runData schema:\n${this.issues ?? ""}`;
      case "invalid_stored_run_data":
        return `A run of thread ${this.thread ?? ""} has run data that ${what}'s runData schema no longer accepts.`;
      case "invalid_workspace":
        return `${what}: ${this.issues ?? "the workspace is not one."}`;
      case "invalid_ref":
        return `${what}: ${this.issues ?? "the ref is not valid."}`;
      case "invalid_attachments":
        return `The attachments are not valid:\n${this.issues ?? ""}`;
      case "invalid_toolkits":
        return `${what}: ${this.issues ?? "the toolkits are not valid."}`;
      case "invalid_notify":
        return `${what}: \`notify\` is not valid: ${this.issues ?? ""}`;
      case "invalid_budget":
        return `${what}: \`budget\` is not valid: ${this.issues ?? ""}`;
      case "invalid_time":
        return `${what}: ${this.issues ?? "a time limit is not valid."}`;
      case "invalid_mcp_servers":
        return `The MCP servers are not valid: ${this.issues ?? "each needs a name of its own, and a command or a url."}`;
      case "is_a_job":
        return `${what} is a job, whose work is the host's code: ${this.issues ?? "it takes no such thing"}.`;
      case "invalid_mode":
        return `${what}: ${this.issues ?? "the mode is not one its provider has."}`;
      case "access_not_held":
        return `${what}: no provider of its models can hold its access (${this.issues ?? ""}). Choose a model whose provider holds it, or set enforce: "best".`;
      default:
        return `${what}: ${this.issues ?? "its tools are not valid."}`;
    }
  }
}

/**
 * Why an agent gave no result: `not_submitted` (it never called `submit_result`), `no_output`
 * (a harness with structured output returned none), `invalid_output` (the result does not match
 * the schema), `rejected` (the agent's check rejected its last answer), `check_failed` (the check
 * itself failed), `invalid_stored` (a stored result no longer matches it).
 */
const NoResultReason = Schema.Literals([
  "not_submitted",
  "no_output",
  "invalid_output",
  "rejected",
  "check_failed",
  "invalid_stored",
]);

const NO_RESULT_TEXT = {
  not_submitted: "it did not call submit_result",
  no_output: "it returned no result",
  invalid_output: "its result does not match the schema",
  rejected: "its check rejected the result",
  check_failed: "its check failed",
} as const;

/** An agent ended its turn, even when reminded, without a valid result. */
export class NoResult extends Schema.TaggedError<NoResult>()("NoResult", {
  /** The preset, or the job, whose run it is; none for a run of neither. */
  preset: Schema.optional(Schema.String),
  reason: NoResultReason,
  /** For `rejected`: what the check said of the last result. */
  failures: Schema.optional(Schema.Array(Schema.String)),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason === "invalid_stored"
      ? `The stored result${this.preset === undefined ? "" : ` of ${this.preset}`} does not match its schema.`
      : `${this.preset ?? "The agent"} gave no valid result, even when reminded: ${NO_RESULT_TEXT[this.reason]}.${
          this.failures === undefined || this.failures.length === 0
            ? ""
            : ` ${this.failures.join(" ")}`
        }`;
  }
}

/**
 * Someone stopped the run (`by`), or a later dispatch with its `supersede` key replaced it
 * (`supersededBy`).
 */
export class RunCancelled extends Schema.TaggedError<RunCancelled>()("RunCancelled", {
  run: Schema.String,
  by: Schema.optional(Events.Actor),
  reason: Schema.optional(Schema.String),
  supersededBy: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.supersededBy === undefined
      ? this.reason === "timeout"
        ? `Run ${this.run} was cancelled: it took longer than its timeout.`
        : `Run ${this.run} was cancelled${this.by === undefined ? "" : ` by ${this.by.label ?? this.by.id}`}.`
      : `Run ${this.run} was superseded by ${this.supersededBy}.`;
  }
}

/** The run started no other turn: it and all its tree led to have used their budget. */
export class BudgetSpent extends Schema.TaggedError<BudgetSpent>()("BudgetSpent", {
  /** The root of the tree, whose budget it is. */
  rootRun: Schema.String,
  budget: Events.Budget,
  spent: Schema.Struct({ cost: Schema.Number, tokens: Schema.Number }),
}) {
  override get message(): string {
    const { budget, spent } = this;
    const of = [
      ...(budget.cost === undefined
        ? []
        : [`$${spent.cost.toFixed(2)} of $${budget.cost.toFixed(2)}`]),
      ...(budget.tokens === undefined ? [] : [`${spent.tokens} of ${budget.tokens} tokens`]),
    ];
    return `Its budget is used: ${of.join(", ")}, by run ${this.rootRun} and what it led to.`;
  }
}

/** The worker running the run died, and its `onInterrupted` says to report that. */
export class RunInterrupted extends Schema.TaggedError<RunInterrupted>()("RunInterrupted", {
  run: Schema.String,
}) {
  override get message(): string {
    return `Run ${this.run} was interrupted: the process running it stopped.`;
  }
}

/** An error as the store keeps it: its kind (`_tag`), its message, its reason, and its other fields. */
export const ErrorFacts = Schema.StructWithRest(
  Schema.Struct({
    _tag: Schema.String,
    message: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
export type ErrorFacts = typeof ErrorFacts.Type;

/**
 * Why a job, or a step of one, failed:
 *
 * - `failed`: its code threw, or the run of a `job.run` did not succeed (`detail` says how).
 * - `interrupted`: the process stopped in the middle of the step, which is not to be done again (or
 *   was cut off too often): it may have been done.
 * - `not_json`: what a step or the job gave cannot be kept, as it is not JSON.
 * - `duplicate_step`: two steps of the job have one name.
 * - `changed_step`: the job's code uses the name for another kind of step than it did before.
 *
 * `step` is the step's name; none for the job's own code. `cause` is what was thrown, in the
 * process that saw it: a step that failed is not done again, and later has only its message.
 *
 * Of a `job.delegate`, `run` is the run that did not succeed, where one was started, and `error` its
 * own error as `nest.runs` has it, or that of the dispatch that was refused. Both are kept with the
 * step, so they are there after a restart too.
 */
export class JobError extends Schema.TaggedError<JobError>()("JobError", {
  reason: Schema.Literals(["failed", "interrupted", "not_json", "duplicate_step", "changed_step"]),
  step: Schema.optional(Schema.String),
  detail: Schema.String,
  run: Schema.optional(Schema.String),
  error: Schema.optional(ErrorFacts),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const what = this.step === undefined ? "The job" : `Step "${this.step}"`;
    switch (this.reason) {
      case "failed":
        return `${what} failed: ${this.detail}`;
      case "interrupted":
        return `${what} was cut off, and may have been done: ${this.detail}`;
      default:
        return `${what}: ${this.detail}`;
    }
  }
}

export type DispatchError =
  | UnknownPreset
  | InvalidDispatch
  | ThreadError
  | Store.StoreError
  | Store.ThreadKeyTaken;

export type RunError =
  | UnknownPreset
  | RunCancelled
  | RunInterrupted
  | BudgetSpent
  | Harness.HarnessError
  | Models.ModelsExhausted
  | NoResult
  | JobError
  | InvalidDispatch
  | ThreadError
  | Workspace.WorkspaceError
  | Store.StoreError;

/** Why a thread's context was not compacted. */
export type CompactError =
  | ThreadError
  | UnsupportedCapability
  | UnknownProvider
  | InvalidDispatch
  | Harness.HarnessError
  | Store.StoreError;

/** How a run's error is stored. */
const StoredError = Schema.Union([
  UnknownPreset,
  BudgetSpent,
  Harness.HarnessError,
  Models.ModelsExhausted,
  NoResult,
  RunCancelled,
  RunInterrupted,
  JobError,
  InvalidDispatch,
  ThreadError,
  Workspace.WorkspaceError,
  Store.StoreError,
]);
const encodeError = Schema.encodeUnknownOption(StoredError);
const decodeError = Schema.decodeUnknownOption(StoredError);

/** An encoded value without its `cause` fields: what the store keeps of an error. */
// oxlint-disable-next-line quality/no-unknown-returns -- an encoded error is JSON of any shape; this only drops keys.
const withoutCauses = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(withoutCauses);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cause")
      .map(([key, field]) => [key, withoutCauses(field)]),
  );
};

/**
 * An encoded error with its message beside its fields, as its class builds it from them: a
 * client reads why without knowing every error's fields. Decoding takes no notice of it.
 */
// oxlint-disable-next-line quality/no-unknown-returns -- the encoded error, JSON, with one key more.
const withMessage = (error: unknown, encoded: unknown): unknown =>
  Predicate.isObject(encoded) &&
  Predicate.hasProperty(error, "message") &&
  Predicate.isString(error.message) &&
  error.message !== ""
    ? { ...encoded, message: error.message }
    : encoded;

/** A run's error as the store keeps it: its tag, its fields and its message, without causes. */
// oxlint-disable-next-line quality/no-unknown-returns -- the encoded error, JSON, for `run.failed`.
export const storeError = (error: unknown): unknown =>
  Option.match(encodeError(error), {
    onNone: () => ({ message: "The run failed with an error Nest cannot store." }),
    onSome: (encoded) => withMessage(error, withoutCauses(encoded)),
  });

/** A stored run error read back, or a generic one when it does not decode. */
export const readError = (stored: unknown): RunError =>
  Option.getOrElse(
    decodeError(stored),
    (): RunError =>
      new Harness.HarnessError({ kind: "provider", harness: "Nest", reason: "failed" }),
  );

/** How the error of a compaction is told to the process that asked for it. */
const StoredCompactError = Schema.Union([
  ThreadError,
  UnsupportedCapability,
  UnknownProvider,
  InvalidDispatch,
  Harness.HarnessError,
  Store.StoreError,
]);
const encodeCompactError = Schema.encodeSync(StoredCompactError);
const decodeCompactError = Schema.decodeUnknownOption(StoredCompactError);

// oxlint-disable-next-line quality/no-unknown-returns -- the encoded error, JSON, for `compaction.failed`.
export const storeCompactError = (error: CompactError): unknown =>
  withMessage(error, withoutCauses(encodeCompactError(error)));

export const readCompactError = (stored: unknown): CompactError =>
  Option.getOrElse(
    decodeCompactError(stored),
    () => new Harness.HarnessError({ kind: "provider", harness: "Nest", reason: "failed" }),
  );

/** A stored run error's message, as its class builds it from its fields. */
export const storedErrorMessage = (stored: unknown): string =>
  Option.match(decodeError(stored), {
    onNone: () => "The run failed.",
    onSome: (error) => error.message,
  });
