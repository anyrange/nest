// The bearer tokens the store keeps, one for each client that may call Nest's HTTP routes beside
// the host's own (`http.token`): made with a label, listed without the token, and revoked one at a
// time. The store has a token's SHA-256 alone, as the key of its setting. It is 32 random bytes, so its hash needs no salt,
// and finding a row by the hash tells nothing by its time.
import { createHash } from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Events from "./Events.ts";
import { Access } from "./Machine.ts";
import * as Settings from "./Settings.ts";
import type * as Store from "./Store.ts";

/** A token as it is listed: never the token itself, nor its hash. */
export const TokenInfo = Schema.Struct({
  /** `tok_...`, to revoke it by. */
  id: Schema.String,
  /** Whose it is, as it was made with. */
  label: Schema.String,
  createdAt: Schema.String,
  /** What it lets its holder do. Left out: `full`. */
  access: Schema.optionalKey(Access),
  /** The machines it reaches through this Nest, by id, or `all` of them. Left out: none. */
  machines: Schema.optionalKey(Schema.Union([Schema.Literal("all"), Schema.Array(Schema.String)])),
});
export type TokenInfo = typeof TokenInfo.Type;

/** A token just made. `token` is given this once: the store cannot give it again. */
export interface CreatedToken extends TokenInfo {
  readonly token: Redacted.Redacted;
}

const TOKEN_BYTES = 32;
const PREFIX = "tokens/";

const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

/** What a token is made with. */
export interface CreateOptions {
  /** Whose it is. */
  readonly label: string;
  /** What it lets its holder do: `ingest`, `read`, `use`, or `full` (the default). */
  readonly access?: Access | undefined;
  /**
   * The other machines it reaches through this Nest (`nest.machines`), by name or id, or `"all"`,
   * those added later too. Default: none.
   */
  readonly machines?: "all" | ReadonlyArray<string> | undefined;
}

/** Whether a token reaches a machine through this Nest. */
export const reaches = (token: TokenInfo, machine: string): boolean =>
  token.machines === "all" || (token.machines ?? []).includes(machine);

/** Makes a token for a client; `machines` by id. */
export const create = Effect.fn("Nest.tokens.create")(function* (
  store: Store.Store["Service"],
  options: CreateOptions,
) {
  const secret = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
  const token = `nest_${secret.toString("base64url")}`;
  const at = new Date(yield* Clock.currentTimeMillis).toISOString();
  const kept: TokenInfo = {
    id: Events.makeId("tok"),
    label: options.label,
    createdAt: at,
    ...(options.access === undefined ? {} : { access: options.access }),
    ...(options.machines === undefined ? {} : { machines: options.machines }),
  };
  yield* store.transaction((tx) => tx.settings.set(PREFIX + hashOf(token), kept));
  return { ...kept, token: Redacted.make(token) } satisfies CreatedToken;
});

export const list = (store: Store.Store["Service"]) =>
  Effect.map(Settings.all(store, PREFIX, TokenInfo), (tokens) =>
    [...tokens.values()].toSorted(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    ),
  );

/** Whether there was one to revoke. */
export const revoke = (store: Store.Store["Service"], id: string) =>
  store.transaction((tx) =>
    Effect.gen(function* () {
      for (const [hash, token] of yield* Settings.all(tx, PREFIX, TokenInfo)) {
        if (token.id === id) {
          yield* tx.settings.clear(PREFIX + hash);
          return true;
        }
      }
      return false;
    }),
  );

/** Whose token it is; none for one that was never made, or was revoked. */
export const verify = (store: Store.Store["Service"], token: string) =>
  token === ""
    ? Effect.succeed(Option.none<TokenInfo>())
    : Settings.get(store, PREFIX + hashOf(token), TokenInfo);
