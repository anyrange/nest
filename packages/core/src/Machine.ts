// The other machines a Nest reaches for its clients, as they are told of: schemas alone, with
// nothing of Node's, as a client in a browser decodes them (`nest/remote`). `Machines.ts` keeps
// them and reaches them.
import * as Schema from "effect/Schema";

/**
 * What a token lets its holder do on Nest's routes:
 *
 * - `ingest`: send telemetry (`/otlp`), and nothing more: it reads nothing either.
 * - `read`: look, and nothing more: every request that changes something is refused.
 * - `use`: that, and work: dispatch, steer, answer, change threads and schedules.
 * - `full`: that, and what `http.manage` opens: providers, sign-ins and machines.
 */
export const Access = Schema.Literals(["ingest", "read", "use", "full"]);
export type Access = typeof Access.Type;

const ORDER: Readonly<Record<Access, number>> = { ingest: -1, read: 0, use: 1, full: 2 };

/** Whether `access` is enough for what needs `wanted`. */
export const allows = (access: Access, wanted: Access): boolean =>
  // To send telemetry is to write, which `read` may not.
  wanted === "ingest" ? access !== "read" : ORDER[access] >= ORDER[wanted];

/** The lesser of two. */
export const narrower = (a: Access, b: Access): Access => (ORDER[a] <= ORDER[b] ? a : b);

/** Another machine's Nest, as this one keeps it. */
export const Machine = Schema.Struct({
  /** Its environment's id (`env_...`): the Nest that must answer there. */
  id: Schema.String,
  /** What people call it. */
  name: Schema.String,
  /** How it is reached: `url`, or a kind the host gave (`ssh`). */
  kind: Schema.String,
  /**
   * What its kind reaches it by, such as its `url` or `host`; never a secret. Left out for a
   * client that may not manage machines.
   */
  settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  addedAt: Schema.String,
});
export type Machine = typeof Machine.Type;

/** How a machine is now. */
export const MachineStatus = Schema.Struct({
  /** `ready`, or why it cannot be asked: a `MachineError`'s reason. */
  state: Schema.String,
  /** What is wrong, in words. */
  detail: Schema.optionalKey(Schema.String),
});
export type MachineStatus = typeof MachineStatus.Type;

/**
 * The token of a machine's Nest, as it is given: `{ secretValue }` goes to the host's `secrets`, and
 * `{ secret }` is a reference to one that is there, or to a variable (`env:NAME`).
 */
export const TokenInput = Schema.Union([
  Schema.Struct({ secretValue: Schema.String }),
  Schema.Struct({ secret: Schema.String }),
]);
export type TokenInput = typeof TokenInput.Type;

/** What adding a machine takes, beside its name. */
export const MachineInput = Schema.Struct({
  /** Default `url`. */
  kind: Schema.optionalKey(Schema.String),
  /** What its kind asks for: `{ url }`, or `{ host }` for `ssh`. */
  settings: Schema.Record(Schema.String, Schema.String),
  /** The token its Nest takes, where the kind does not bring one. */
  token: Schema.optionalKey(TokenInput),
});
export type MachineInput = typeof MachineInput.Type;

/** `POST /machines`. */
export const MachineBody = Schema.Struct({ ...MachineInput.fields, name: Schema.String });

/** A kind as a client is told of it. */
export const KindInfo = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  fields: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      label: Schema.String,
      description: Schema.optionalKey(Schema.String),
      placeholder: Schema.optionalKey(Schema.String),
      required: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** Whether `update` does anything. */
  updatable: Schema.Boolean,
});
export type KindInfo = typeof KindInfo.Type;

/**
 * The header by which a Nest that passes a client's request on says whose it is. It is heeded
 * only beside a token that is good, and can only narrow what that token allows. A request that has
 * it is not passed on again.
 */
export const CALLER_HEADER = "nest-caller";

/** What `CALLER_HEADER` holds, as JSON in `encodeURIComponent`. */
export const Forwarded = Schema.Struct({
  /** The Nest it came through. */
  via: Schema.String,
  access: Access,
  /** The client's token there, and its label; none for the host's own. */
  id: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
});
export type Forwarded = typeof Forwarded.Type;

/** Who makes a request, for an app's own routes. */
export interface Caller {
  readonly access: Access;
  /** The client's token; none for the host's own. */
  readonly id?: string;
  readonly label?: string;
  /** The Nest that passed it on. */
  readonly via?: string;
}

/** Where a machine's routes are on the Nest that reaches it: Nest's own, and all its server has. */
export const pathsOf = (id: string) => ({
  nest: `machines/${encodeURIComponent(id)}/nest/`,
  app: `machines/${encodeURIComponent(id)}/app/`,
});
