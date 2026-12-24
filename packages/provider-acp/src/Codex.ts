// What the Codex preset adds to ACP: how it holds an access (the adapter's modes, each a sandbox
// and an approval policy), and how it tells its models and sign-in without a session (Codex's
// own app-server, the program the adapter runs).
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Access from "@nest/core/Access";
import type { Discovery, ModelInfo, ModelSetting } from "@nest/core/Harness";
import * as JsonLines from "@nest/core/JsonLines";

import * as JsonRpc from "./JsonRpc.ts";
import { effortLabel } from "./Paths.ts";

// --- access ------------------------------------------------------------------------------------

/**
 * The codex-acp mode a session at an access runs in, set with `session/set_mode`:
 *
 * - `read-only`: Codex's read-only sandbox, no network, asks before anything more;
 * - `workspace-write`: writes in the workspace, no network, asks before anything more;
 * - `agent-full-access`: no sandbox, never asks.
 *
 * `none` has no mode of its own: Codex cannot take its tools away, and runs read-only.
 */
export const modeFor = (access: Access.Settings): string => {
  switch (access.level) {
    case "none":
    case "read":
      return "read-only";
    case "workspace":
      return "workspace-write";
    case "full":
      return "agent-full-access";
  }
};

/** The standard modes, from the most held to the least. */
const MODES = ["read-only", "workspace-write", "agent-full-access"];

/**
 * Whether a session at `access` may be put in a mode: one no looser than its access's own
 * (`modeFor`). Any other (`agent`, in which Codex reviews its own requests, or a permission
 * profile of the machine's) decides in Nest's place, so it needs `full` without prompts.
 */
export const allowsMode = (mode: string, access: Access.Settings): boolean => {
  if (access.level === "full" && access.permissions === "auto") {
    return true;
  }
  const rank = MODES.indexOf(mode);
  return rank !== -1 && rank <= MODES.indexOf(modeFor(access));
};

// What its sandbox was seen to do (Codex 0.174.0 on macOS): a command in `read-only` could write
// neither in the workspace nor in the temporary directory, and could read a file outside the
// workspace and in the user's home.
const READ_REACH = "Its commands write nowhere, and read whatever the machine's user can.";
const WORKSPACE_REACH =
  "Its commands write only in the workspace, and read whatever the machine's user can.";

/** Codex's table, by what each mode does (`modeFor`). */
export const table: Access.Table = (access) => {
  if (access.level !== "none" && !access.shell) {
    return Access.notHeld(
      "Codex cannot take its shell away; under best, it runs with its shell, in its sandbox.",
    );
  }
  switch (access.level) {
    case "none":
      return Access.notHeld(
        "Codex cannot take its own tools away; under best, it runs in its read-only sandbox.",
      );
    case "read":
      return access.network
        ? Access.notHeld(
            "Its read-only sandbox keeps commands off the network; under best, it runs without it.",
          )
        : Access.held("sandbox", READ_REACH);
    case "workspace":
      if (access.network) {
        return Access.notHeld(
          "Its workspace sandbox keeps commands off the network; under best, it runs without it.",
        );
      }
      return access.permissions === "ask"
        ? Access.notHeld(
            "It writes in the workspace without asking; under best, it runs so, and asks for the rest.",
          )
        : Access.held("sandbox", WORKSPACE_REACH);
    case "full":
      if (access.permissions === "ask") {
        return Access.notHeld("At full access it never asks; under best, it runs so.");
      }
      return access.network
        ? Access.held("none")
        : Access.notHeld(
            "At full access its commands reach the network; under best, it runs with it on.",
          );
  }
};

/**
 * A checkout's own Codex config, which would loosen a session below `full`: codex-acp trusts the
 * session's directory, so Codex reads `.codex/config.toml` from it and each directory above, up
 * to the repository's root, after the host's settings, and no option turns that off. It may widen
 * the sandbox (`writable_roots`, `network_access`), start MCP servers or run a `notify` command.
 * The first one found, or none.
 */
export const projectConfig = (cwd: string): string | undefined => {
  const home = resolve(homedir());
  for (let directory = resolve(cwd); ; directory = dirname(directory)) {
    if (directory === home) {
      return undefined;
    }
    const config = join(directory, ".codex", "config.toml");
    if (existsSync(config)) {
      return config;
    }
    if (existsSync(join(directory, ".git")) || dirname(directory) === directory) {
      return undefined;
    }
  }
};

/** Why a session below `full` would not hold its access: a checkout's own Codex config. */
export const concern = (session: {
  readonly cwd: string;
  readonly access: Access.Settings;
}): string | undefined => {
  if (session.access.level === "full") {
    return undefined;
  }
  const config = projectConfig(session.cwd);
  return config === undefined
    ? undefined
    : `the checkout has its own Codex config, ${config}, which Codex reads after Nest's settings and may loosen its sandbox.`;
};

// --- discovery ---------------------------------------------------------------------------------

const Effort = Schema.Struct({
  reasoningEffort: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
});

/** What Nest reads of the app-server's `model/list`. */
const ModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      displayName: Schema.optional(Schema.NullOr(Schema.String)),
      description: Schema.optional(Schema.NullOr(Schema.String)),
      hidden: Schema.optional(Schema.NullOr(Schema.Boolean)),
      supportedReasoningEfforts: Schema.optional(Schema.NullOr(Schema.Array(Effort))),
      defaultReasoningEffort: Schema.optional(Schema.NullOr(Schema.String)),
      isDefault: Schema.optional(Schema.NullOr(Schema.Boolean)),
      /** The tiers faster than the default one. Newer Codexes list `serviceTiers` too. */
      additionalSpeedTiers: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    }),
  ),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
});
type ListedModel = (typeof ModelList.Type)["data"][number];

/** What Nest reads of `config/read`: the model the machine's config pins, and its effort. */
const ConfigAnswer = Schema.Struct({
  config: Schema.Struct({
    model: Schema.optional(Schema.NullOr(Schema.String)),
    model_reasoning_effort: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});

/** What Nest reads of `account/read`. */
const AccountAnswer = Schema.Struct({
  account: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        type: Schema.String,
        email: Schema.optional(Schema.NullOr(Schema.String)),
        planType: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  requiresOpenaiAuth: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const decodeModelList = Schema.decodeUnknownEffect(ModelList);
const decodeConfig = Schema.decodeUnknownOption(ConfigAnswer);
const decodeAccount = Schema.decodeUnknownOption(AccountAnswer);

/**
 * Codex's fast service tier, as a setting: what the adapter's `fast-mode` option sets. The adapter
 * reaches no other tier, so no other is offered.
 */
const FAST_MODE: ModelSetting = {
  id: "fastMode",
  label: "Fast mode",
  kind: "boolean",
  role: "speed",
  values: [],
};

/**
 * A listed model, its efforts, with its default (the config's effort where the model has it), and
 * fast mode where it has the tier.
 */
const modelOf =
  (configEffort: string | undefined) =>
  (model: ListedModel): ModelInfo => {
    const efforts = model.supportedReasoningEfforts ?? [];
    const fallback = Predicate.isNotNullish(model.defaultReasoningEffort)
      ? model.defaultReasoningEffort
      : undefined;
    const effortDefault = efforts.some((effort) => effort.reasoningEffort === configEffort)
      ? configEffort
      : fallback;
    return {
      id: model.id,
      label: model.displayName ?? model.id,
      ...(Predicate.isNotNullish(model.description) ? { description: model.description } : {}),
      options: [
        ...(efforts.length === 0
          ? []
          : [
              {
                id: "effort",
                label: "Reasoning effort",
                values: efforts.map((effort) => ({
                  id: effort.reasoningEffort,
                  label: effortLabel(effort.reasoningEffort),
                  ...(Predicate.isNotNullish(effort.description)
                    ? { description: effort.description }
                    : {}),
                })),
                ...(effortDefault === undefined ? {} : { default: effortDefault }),
              },
            ]),
        ...(model.additionalSpeedTiers?.includes("fast") === true ? [FAST_MODE] : []),
      ],
    };
  };

const failed = (message: string, version?: string): Discovery => ({
  installed: true,
  ...(version === undefined ? {} : { version }),
  auth: "unknown",
  unavailable: { reason: "failed", message },
  models: [],
  source: "none",
});

/** The `codex` to ask. */
export interface Program {
  readonly command: string;
  /** Put before Nest's arguments. */
  readonly args?: ReadonlyArray<string> | undefined;
  /** Put after `app-server`. */
  readonly serverArgs?: ReadonlyArray<string> | undefined;
  /** Added to Nest's own environment. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** For messages. Default: `Codex`. */
  readonly label?: string | undefined;
}

/**
 * Codex's app-server, started in a temporary directory in the caller's scope and ready for
 * requests. Nothing it asks of its client is offered.
 */
export const appServer = Effect.fnUntraced(function* (
  program: Program,
  onNotification: JsonRpc.Options["onNotification"] = () => Effect.void,
) {
  const peer = yield* JsonRpc.connect({
    label: program.label ?? "Codex",
    command: program.command,
    args: [...(program.args ?? []), "app-server", ...(program.serverArgs ?? [])],
    env: program.env ?? {},
    cwd: tmpdir(),
    onRequest: (method) =>
      Effect.fail(
        new JsonRpc.RpcError({
          code: JsonRpc.METHOD_NOT_FOUND,
          text: `${method} is not offered`,
        }),
      ),
    onNotification,
  });
  yield* peer.request("initialize", { clientInfo: { name: "nest", version: "0" } });
  yield* peer.notify("initialized", undefined);
  return peer;
});

/** Its plans by the names ChatGPT sells them by, where that is not the word itself. */
const PLANS: Readonly<Record<string, string>> = {
  prolite: "Pro Lite",
  edu: "Edu",
  education: "Edu",
  self_serve_business_usage_based: "Business",
  enterprise_cbp_usage_based: "Enterprise",
};

/** A plan as a person knows it: `plus` is `ChatGPT Plus`. `undefined` for what is not one. */
export const planName = (plan: string): string | undefined => {
  const word = plan.trim();
  return word === "" || word === "unknown"
    ? undefined
    : `ChatGPT ${PLANS[word] ?? `${word.charAt(0).toUpperCase()}${word.slice(1).replaceAll("_", " ")}`}`;
};

/** Codex's `account/read`: what it says of its account; `undefined` when Nest cannot read it. */
export const account = (peer: JsonRpc.Peer) =>
  peer.request("account/read", { refreshToken: false }).pipe(
    Effect.map((answer) => Option.getOrUndefined(decodeAccount(answer))),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * Asks the machine's `codex` what it is, without a model turn: `codex --version`, then its
 * app-server's `model/list` (each model's efforts and default), `config/read` (the model the
 * machine's config pins, which the adapter runs when a ref names none, listed or not) and
 * `account/read` (signed in, or not where it needs an OpenAI sign-in).
 */
export const discover = (
  options: Program,
): Effect.Effect<Discovery, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const label = options.label ?? "Codex";
    const version = JsonLines.versionOf(
      yield* JsonLines.output({
        command: options.command,
        args: [...(options.args ?? []), "--version"],
        env: options.env,
      }),
    );
    if (version === undefined) {
      return failed(`${label} did not start to say its version.`);
    }
    const answers = yield* Effect.gen(function* () {
      const peer = yield* appServer(options);
      const listed: Array<ListedModel> = [];
      let cursor: string | undefined;
      do {
        const page = yield* peer
          .request("model/list", cursor === undefined ? {} : { cursor })
          .pipe(Effect.flatMap(decodeModelList));
        listed.push(...page.data);
        cursor = Predicate.isNotNullish(page.nextCursor) ? page.nextCursor : undefined;
      } while (cursor !== undefined);
      // Either may be missing from an older Codex: then the default and sign-in are not known.
      const config = decodeConfig(
        yield* peer.request("config/read", {}).pipe(Effect.orElseSucceed(() => undefined)),
      );
      return { listed, config, signedIn: yield* account(peer) };
    }).pipe(Effect.scoped, Effect.option);
    if (Option.isNone(answers)) {
      const given = options.serverArgs ?? [];
      return failed(
        `${label}'s app-server did not answer with its models${given.length === 0 ? "" : `, started with ${given.join(" ")}`}.`,
        version,
      );
    }
    const { listed, config, signedIn } = answers.value;
    const pinned = Option.getOrUndefined(config)?.config;
    const configModel = Predicate.isNotNullish(pinned?.model) ? pinned.model : undefined;
    const configEffort = Predicate.isNotNullish(pinned?.model_reasoning_effort)
      ? pinned.model_reasoning_effort
      : undefined;
    const models = listed.filter((model) => model.hidden !== true).map(modelOf(configEffort));
    // A model the config pins that the listing leaves out: the adapter offers and runs it.
    if (configModel !== undefined && !models.some((model) => model.id === configModel)) {
      models.unshift({ id: configModel, label: configModel, options: [] });
    }
    const defaultModel = configModel ?? listed.find((model) => model.isDefault === true)?.id;
    const auth =
      signedIn === undefined
        ? ("unknown" as const)
        : Predicate.isNotNullish(signedIn.account)
          ? ("signed_in" as const)
          : signedIn.requiresOpenaiAuth === true
            ? ("signed_out" as const)
            : ("unknown" as const);
    const { email, planType } = signedIn?.account ?? {};
    const plan = Predicate.isNotNullish(planType) ? planName(planType) : undefined;
    const who = {
      ...(Predicate.isNotNullish(email) ? { email } : {}),
      ...(plan === undefined ? {} : { plan }),
    };
    return {
      installed: true,
      version,
      auth,
      ...(Object.keys(who).length === 0 ? {} : { account: who }),
      ...(auth === "signed_out"
        ? {
            unavailable: {
              reason: "signed_out" as const,
              message: `${label} is not signed in: run \`codex login\`, or set CODEX_API_KEY.`,
            },
          }
        : {}),
      models,
      ...(defaultModel === undefined ? {} : { defaultModel }),
      source: "listing",
    } satisfies Discovery;
  });
