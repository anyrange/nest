// The live tail: which of what is written a follower asked for, as a filter of the lists has it,
// but for its times.
import * as Struct from "effect/Struct";

import { severityNumber } from "./Records.ts";
import type { Attributes, LiveEvent } from "./Schemas.ts";
import type { Filter, Written } from "./TelemetryStore.ts";

/** Whether each thing asked for is so; what is not asked for is. */
const same = (asked: Filter, has: Filter): boolean =>
  Struct.keys(has).every((key) => asked[key] === undefined || asked[key] === has[key]);

const says = (text: string, q: string | undefined): boolean => {
  const lower = text.toLowerCase();
  return (q ?? "")
    .toLowerCase()
    .split(/\s+/)
    .every((word) => lower.includes(word));
};

const holds = (attributes: Attributes, { attr = [] }: Filter): boolean =>
  attr.every(([key, value]) => {
    const has = attributes[key];
    return has !== undefined && (typeof has === "string" ? has : JSON.stringify(has)) === value;
  });

/** What only a span has, only a log, and what an issue has not. */
const OF_SPANS = ["name", "status", "operation", "provider", "model", "tool", "minNs", "maxNs"];
const OF_LOGS = ["severity"];
const NOT_OF_ISSUES = [...OF_SPANS, ...OF_LOGS, "traceId", "run", "thread", "project", "attr"];

const asks = (filter: Filter, keys: ReadonlyArray<string>): boolean =>
  Object.entries(filter).some(([key, value]) => value !== undefined && keys.includes(key));

/** Whether a follower asked for it. */
export const matches = (filter: Filter, written: Written): boolean => {
  switch (written.type) {
    case "span": {
      const { span, attributes } = written;
      return (
        !asks(filter, OF_LOGS) &&
        same(filter, {
          service: span.service,
          name: span.name,
          status: span.status,
          run: span.run,
          thread: span.thread,
          project: span.project,
          operation: span.operation,
          provider: span.provider,
          model: span.model,
          tool: span.tool,
          issue: span.issue,
        }) &&
        (filter.traceId === undefined || filter.traceId.toLowerCase() === span.traceId) &&
        span.durationNs >= (filter.minNs ?? 0) &&
        span.durationNs <= (filter.maxNs ?? Number.POSITIVE_INFINITY) &&
        says(span.name, filter.q) &&
        holds(attributes, filter)
      );
    }
    case "log": {
      const { log, thread, project } = written;
      return (
        !asks(filter, OF_SPANS) &&
        same(filter, { service: log.service, run: log.run, thread, project, issue: log.issue }) &&
        (filter.traceId === undefined || filter.traceId.toLowerCase() === log.traceId) &&
        severityNumber(log.severity) >= severityNumber(filter.severity ?? "trace") &&
        says(log.body, filter.q) &&
        holds(log.attributes, filter)
      );
    }
    case "issue": {
      const { issue } = written;
      return (
        !asks(filter, NOT_OF_ISSUES) &&
        same(filter, { service: issue.service, issue: issue.id, state: issue.status }) &&
        says(`${issue.type} ${issue.message}`, filter.q)
      );
    }
  }
};

/** What a follower is sent of it. */
export const eventOf = (written: Written): LiveEvent => {
  switch (written.type) {
    case "span": {
      return { type: "span", span: written.span };
    }
    case "log": {
      return { type: "log", log: written.log };
    }
    case "issue": {
      return { type: "issue", issue: written.issue };
    }
  }
};
