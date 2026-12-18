// What the workbench measures of Nest as it runs: each run's time to its first event and its first
// text, its duration, its events, attempts, recoveries, steers and approvals, as the server follows
// Nest's feed. Most of it is in the store and is read again from the feed after a restart; what is
// only live (the deltas, so the first token) is kept in a file beside the store, as Nest has no
// place for it. It also keeps the text a turn is saying from the deltas, so that a page loaded in
// the middle of a message shows what was said so far: Nest stores a message only whole.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import * as NodePath from "node:path";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { FeedEvent } from "nest";

import type { Partial, RunMetric } from "../shared/api.ts";

/** Event types a harness reports: the first of them is the run's first event. */
const HARNESS_TYPES = new Set([
  "session.updated",
  "message.started",
  "message.delta",
  "message.completed",
  "reasoning.started",
  "reasoning.delta",
  "reasoning.completed",
  "tool.started",
  "tool.updated",
  "tool.completed",
  "permission.requested",
  "subagent.updated",
  "usage",
  "turn.completed",
]);
const END_TYPES = new Set(["run.succeeded", "run.failed", "run.cancelled", "run.interrupted"]);

/** What only the live feed showed of a run, kept across restarts. */
const LiveFacts = Schema.Struct({
  firstEventAt: Schema.optional(Schema.Number),
  firstTokenAt: Schema.optional(Schema.Number),
  liveEvents: Schema.Int,
});
type LiveFacts = typeof LiveFacts.Type;
const decodeLive = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, LiveFacts)),
);

interface Tally {
  run: string;
  thread: string;
  project: string;
  model?: string | undefined;
  origin: string;
  depth: number;
  state: string;
  createdAt: string;
  startedAt: number;
  endedAt?: string | undefined;
  firstEventAt?: number | undefined;
  firstTokenAt?: number | undefined;
  firstTokenApprox: boolean;
  storedEvents: number;
  liveEvents: number;
  tools: number;
  attempts: number;
  recovered: number;
  steers: number;
  requests: number;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cost?: number | undefined;
  error?: string | undefined;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** The parts of a run's origin, a usage's cost and an end's error that the bench reads. */
const Origin = Schema.Struct({
  kind: Schema.optional(Schema.String),
  depth: Schema.optional(Schema.Number),
});
const Cost = Schema.Struct({ amount: Schema.optional(Schema.Number) });
const Failure = Schema.Struct({ message: Schema.optional(Schema.String) });
const originOf = Schema.decodeUnknownOption(Origin);
const costOf = Schema.decodeUnknownOption(Cost);
const failureOf = Schema.decodeUnknownOption(Failure);

export interface Recorder {
  /** Takes one item of the feed, stored or live. */
  observe(item: FeedEvent): void;
  /** The last `gseq` seen. */
  readonly cursor: () => number;
  readonly metrics: () => Array<RunMetric>;
  readonly metric: (run: string) => RunMetric | undefined;
  /** What a thread's turns are saying now, from the deltas since their last stored message. */
  readonly partials: (thread: string) => Array<Partial>;
  /** Runs taken over from a worker that stopped, since `since` (epoch ms). */
  readonly recoveredSince: (since: number) => number;
  /** Writes what only the live feed showed. */
  readonly flush: () => Promise<void>;
}

/** A recorder whose live facts are kept in `file` (none: in memory only). */
export const openRecorder = async (file?: string): Promise<Recorder> => {
  let saved: Record<string, LiveFacts> = {};
  if (file !== undefined) {
    saved = await readFile(file, "utf8").then(
      (json) => ({ ...decodeLive(json) }),
      () => ({}),
    );
  }
  const runs = new Map<string, Tally>();
  const partials = new Map<string, Map<string, Partial & { thread: string }>>();
  const recoveries: Array<number> = [];
  let cursor = 0;
  let dirty = false;

  const remember = (tally: Tally) => {
    saved[tally.run] = {
      ...(tally.firstEventAt === undefined ? {} : { firstEventAt: tally.firstEventAt }),
      ...(tally.firstTokenAt === undefined || tally.firstTokenApprox
        ? {}
        : { firstTokenAt: tally.firstTokenAt }),
      liveEvents: tally.liveEvents,
    };
    dirty = true;
  };

  const observe = (item: FeedEvent) => {
    const event = item.event;
    const at = Date.parse(item.at);
    const live = "live" in item;
    if (!live) {
      cursor = Math.max(cursor, item.gseq);
    }
    const runId = item.run;
    if (runId === undefined) {
      return;
    }
    if (event.type === "run.started") {
      const origin = Option.getOrUndefined(originOf(event["origin"]));
      const known = saved[runId];
      runs.set(runId, {
        run: runId,
        thread: item.thread,
        project: item.project,
        origin: origin?.kind ?? "caller",
        depth: origin?.depth ?? 0,
        state: "queued",
        createdAt: item.at,
        startedAt: at,
        firstTokenApprox: false,
        storedEvents: 0,
        liveEvents: known?.liveEvents ?? 0,
        tools: 0,
        attempts: 0,
        recovered: 0,
        steers: 0,
        requests: 0,
        ...(known?.firstEventAt === undefined ? {} : { firstEventAt: known.firstEventAt }),
        ...(known?.firstTokenAt === undefined ? {} : { firstTokenAt: known.firstTokenAt }),
      });
    }
    const tally = runs.get(runId);
    if (tally === undefined) {
      return;
    }
    if (live) {
      tally.liveEvents++;
    } else {
      tally.storedEvents++;
    }
    if (HARNESS_TYPES.has(event.type) && tally.firstEventAt === undefined) {
      tally.firstEventAt = at;
      remember(tally);
    }
    if (event.type === "message.delta" && event["agent"] === undefined) {
      if (tally.firstTokenAt === undefined || tally.firstTokenApprox) {
        tally.firstTokenAt = tally.firstTokenApprox ? Math.min(at, tally.firstTokenAt ?? at) : at;
        tally.firstTokenApprox = false;
        remember(tally);
      }
    }
    if (event.type === "message.completed" && event["agent"] === undefined) {
      if (tally.firstTokenAt === undefined) {
        tally.firstTokenAt = at;
        tally.firstTokenApprox = true;
      }
    }
    if (live && (event.type === "message.delta" || event.type === "reasoning.delta")) {
      const item_ = text(event["item"]);
      if (item_ !== undefined && "after" in item) {
        const byItem = partials.get(runId) ?? new Map<string, Partial & { thread: string }>();
        partials.set(runId, byItem);
        const before = byItem.get(item_);
        const agent = text(event["agent"]);
        byItem.set(item_, {
          thread: item.thread,
          run: runId,
          item: item_,
          kind: event.type === "message.delta" ? "message" : "reasoning",
          ...(agent === undefined ? {} : { agent }),
          text: `${before?.text ?? ""}${text(event["text"]) ?? ""}`,
          after: item.after,
        });
      }
    }
    if (!live && (event.type === "message.completed" || event.type === "reasoning.completed")) {
      const item_ = text(event["item"]);
      if (item_ !== undefined) {
        partials.get(runId)?.delete(item_);
      }
    }
    switch (event.type) {
      case "attempt.started":
        tally.attempts++;
        tally.model = text(event["model"]) ?? tally.model;
        tally.state = "running";
        break;
      case "tool.completed":
        if (!live) {
          tally.tools++;
        }
        break;
      case "request.opened":
        tally.requests++;
        break;
      case "turn.steered":
        tally.steers++;
        break;
      case "run.waiting":
        tally.state = "waiting_children";
        break;
      case "run.paused":
        tally.state = "paused";
        break;
      case "run.resumed":
        tally.state = "running";
        if (event["reason"] === "recovery") {
          tally.recovered++;
          recoveries.push(at);
        }
        break;
      case "usage": {
        tally.inputTokens = number(event["inputTokens"]) ?? tally.inputTokens;
        tally.outputTokens = number(event["outputTokens"]) ?? tally.outputTokens;
        const cost = Option.getOrUndefined(costOf(event["cost"]));
        tally.cost = cost?.amount ?? tally.cost;
        break;
      }
    }
    if (!live && END_TYPES.has(event.type)) {
      tally.state = event.type.slice("run.".length);
      tally.endedAt = item.at;
      const failure = Option.getOrUndefined(failureOf(event["error"]));
      const message = failure?.message ?? text(event["message"]);
      if (message !== undefined) {
        tally.error = message;
      }
      partials.delete(runId);
    }
  };

  const metricOf = (tally: Tally): RunMetric => ({
    run: tally.run,
    thread: tally.thread,
    project: tally.project,
    ...(tally.model === undefined ? {} : { model: tally.model }),
    origin: tally.origin,
    depth: tally.depth,
    state: tally.state,
    createdAt: tally.createdAt,
    ...(tally.endedAt === undefined ? {} : { endedAt: tally.endedAt }),
    ...(tally.firstEventAt === undefined
      ? {}
      : { firstEventMs: Math.max(0, tally.firstEventAt - tally.startedAt) }),
    ...(tally.firstTokenAt === undefined
      ? {}
      : { firstTokenMs: Math.max(0, tally.firstTokenAt - tally.startedAt) }),
    firstTokenApprox: tally.firstTokenApprox,
    ...(tally.endedAt === undefined
      ? {}
      : { durationMs: Math.max(0, Date.parse(tally.endedAt) - tally.startedAt) }),
    storedEvents: tally.storedEvents,
    liveEvents: tally.liveEvents,
    tools: tally.tools,
    attempts: tally.attempts,
    recovered: tally.recovered,
    steers: tally.steers,
    requests: tally.requests,
    ...(tally.inputTokens === undefined ? {} : { inputTokens: tally.inputTokens }),
    ...(tally.outputTokens === undefined ? {} : { outputTokens: tally.outputTokens }),
    ...(tally.cost === undefined ? {} : { cost: tally.cost }),
    ...(tally.error === undefined ? {} : { error: tally.error }),
  });

  return {
    observe,
    cursor: () => cursor,
    metrics: () => [...runs.values()].map(metricOf).reverse(),
    metric: (run) => {
      const tally = runs.get(run);
      return tally === undefined ? undefined : metricOf(tally);
    },
    partials: (thread) =>
      [...partials.values()].flatMap((byItem) =>
        [...byItem.values()].flatMap(({ thread: of, ...partial }) =>
          of === thread ? [partial] : [],
        ),
      ),
    recoveredSince: (since) => recoveries.filter((at) => at >= since).length,
    flush: async () => {
      if (file === undefined || !dirty) {
        return;
      }
      dirty = false;
      await mkdir(NodePath.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(saved));
      await rename(temporary, file);
    },
  };
};
