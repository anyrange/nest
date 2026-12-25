// What a Nest says of itself to one that reaches it over HTTP (`GET /environment`): which one it
// is, and the version of the routes it speaks. An environment is a store and the machine its
// worker runs on, by an id the store keeps: the id stays when the server restarts or its address
// changes, so a client tells the machine it meant from another that answers there now. Schemas
// alone, with nothing of Node's, as a client in a browser decodes them (`nest/remote`).
import * as Schema from "effect/Schema";

/**
 * The version of what a remote client and Nest's routes agree on. It goes up when a client of
 * the version before would misread an answer; a new route or field leaves it as it is.
 */
export const PROTOCOL = 2;

/**
 * The header a client names the environment in that a request is for. A Nest that is another one
 * refuses it (`421`) before it looks at anything else.
 */
export const HEADER = "nest-environment";

/** Which environment answers: what anyone who can reach it may read. */
export const Environment = Schema.Struct({
  /** Its id, `env_...`: made once, and kept in the store. */
  id: Schema.String,
  protocol: Schema.Int,
});
export type Environment = typeof Environment.Type;

/** The environment as a caller with a token reads it. */
export const EnvironmentDetails = Schema.Struct({
  ...Environment.fields,
  /** The project a dispatch is in when it names none. */
  project: Schema.String,
  /** The names of its presets and jobs. */
  presets: Schema.Array(Schema.String),
  /** Whether the process that answers is the store's worker now, or a client of it. */
  role: Schema.Literals(["worker", "client"]),
  /** The `gseq` of the last event it has. */
  head: Schema.Int,
});
export type EnvironmentDetails = typeof EnvironmentDetails.Type;
