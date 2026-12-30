// How long a run may work, as its dispatch said (`timeout`, `wrapUp`): two rows of the outbox, written
// as the run first starts, so that they hold whichever worker has it by then. Time it waits for a
// usage limit does not count: a row that comes due looks at the run's events, and is put off by what
// they say it was paused.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Events from "./Events.ts";
import type * as Store from "./Store.ts";

/** Ends a run past its `timeout`. */
export const TIMEOUT = "run.timeout";
/** Tells the agent of a run past its `wrapUp.after` to finish. */
export const WRAP_UP = "run.wrap_up";

const Payload = Schema.Struct({
  run: Schema.String,
  /** When the run first started, in epoch milliseconds. */
  startedAt: Schema.Number,
});
const decode = Schema.decodeUnknownOption(Payload);

/** The keys of a run's rows, which go with it. */
export const keysOf = (run: string) => [`limit:${run}`, `wrap_up:${run}`];

/** A run leaves the queue: its limits count from now. */
export const onRunStart = Effect.fnUntraced(function* (tx: Store.Tx, run: Store.Run) {
  const payload = { run: run.id, startedAt: tx.now };
  const [limit = "", wrapUp = ""] = keysOf(run.id);
  if (run.timeout !== undefined) {
    yield* tx.outbox.add({
      kind: TIMEOUT,
      payload,
      runAt: tx.now + run.timeout,
      dedupeKey: limit,
    });
  }
  if (run.wrapUp !== undefined) {
    yield* tx.outbox.add({
      kind: WRAP_UP,
      payload,
      runAt: tx.now + run.wrapUp.after,
      dedupeKey: wrapUp,
    });
  }
});

/** How long a run was paused until `now`, by its events. */
const pausedFor = (events: ReadonlyArray<Events.Stored>, now: number): number => {
  let total = 0;
  let since: number | undefined;
  for (const { event, at } of events) {
    if (event.type === "run.paused") {
      since ??= Date.parse(at);
    } else if (event.type === "run.resumed" && since !== undefined) {
      total += Date.parse(at) - since;
      since = undefined;
    }
  }
  return total + (since === undefined ? 0 : Math.max(0, now - since));
};

/** What a row that came due is to do: end or tell `run`, wait until `later`, or nothing. */
export const look = Effect.fnUntraced(function* (
  reads: Pick<Store.Reads, "runs" | "stream">,
  item: Store.OutboxItem,
  now: number,
) {
  const payload = Option.getOrUndefined(decode(item.payload));
  const run =
    payload === undefined ? undefined : Option.getOrUndefined(yield* reads.runs.get(payload.run));
  const limit = item.kind === TIMEOUT ? run?.timeout : run?.wrapUp?.after;
  if (
    payload === undefined ||
    run === undefined ||
    limit === undefined ||
    Events.isSettled(run.state)
  ) {
    return undefined;
  }
  const worked =
    now - payload.startedAt - pausedFor(yield* reads.stream(Events.runStream(run.id)), now);
  if (worked >= limit) {
    return { run };
  }
  const until = run.pausedUntil === undefined ? now : Date.parse(run.pausedUntil);
  return { later: Math.max(now, until) + limit - worked };
});
