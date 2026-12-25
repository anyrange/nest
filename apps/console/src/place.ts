// Where the reader is: the view, its time and all it is narrowed to, as the address's parameters
// have it, so that a link shows another reader the same and Back goes to what was there before.
import * as Schema from "effect/Schema";

import { definedOf } from "@nest/core/definedOf";
import { IssueStatus, Severity, SpanStatus } from "@nest/observability/Schemas";
import type { Filter } from "@nest/observability/Schemas";

import { DEFAULT_RANGE, readRange } from "./range.ts";
import type { Range } from "./range.ts";

export const VIEWS = [
  "overview",
  "traces",
  "trace",
  "issues",
  "issue",
  "logs",
  "metrics",
  "live",
  "map",
] as const;
export type View = (typeof VIEWS)[number];

/** An area of the latency chart. */
export interface Area {
  readonly from: string;
  readonly to: string;
  readonly minMs: number;
  readonly maxMs?: number;
}

/** What is taken from the address as it is: any text may be there. */
const TEXTS = [
  "id",
  "span",
  "metric",
  "service",
  "project",
  "q",
  "name",
  "operation",
  "provider",
  "model",
  "tool",
  "run",
  "thread",
  "issue",
] as const;
type Texts = { readonly [Key in (typeof TEXTS)[number]]?: string };

export interface Place extends Texts {
  readonly view: View;
  readonly range: Range;
  readonly status?: SpanStatus;
  readonly severity?: Severity;
  /** An issue's. */
  readonly state?: IssueStatus;
  /** `key=value`. */
  readonly attr: ReadonlyArray<string>;
  readonly area?: Area;
}

const isView = Schema.is(Schema.Literals(VIEWS));
const isStatus = Schema.is(SpanStatus);
const isSeverity = Schema.is(Severity);
const isState = Schema.is(IssueStatus);

const oneOf = <A extends string>(is: (value: unknown) => value is A, text: string | null) =>
  is(text) ? text : undefined;

const isoOf = (text: string | null) => {
  const at = Date.parse(text ?? "");
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
};

const millisOf = (text: string | null) => {
  const value = text === null || text.trim() === "" ? Number.NaN : Number(text);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

const areaOf = (query: URLSearchParams): Area | undefined => {
  const from = isoOf(query.get("areaFrom"));
  const to = isoOf(query.get("areaTo"));
  if (from === undefined || to === undefined || from >= to) {
    return undefined;
  }
  const maxMs = millisOf(query.get("maxMs"));
  return {
    from,
    to,
    minMs: millisOf(query.get("minMs")) ?? 0,
    ...(maxMs === undefined ? {} : { maxMs }),
  };
};

/** What the address says. What cannot be is left out, and never an error. */
export const readPlace = (search: string): Place => {
  const query = new URLSearchParams(search);
  const texts: Texts = Object.fromEntries(
    TEXTS.flatMap((key) => {
      const value = query.get(key);
      return value === null || value === "" ? [] : [[key, value]];
    }),
  );
  return {
    ...texts,
    ...definedOf({
      status: oneOf(isStatus, query.get("status")),
      severity: oneOf(isSeverity, query.get("severity")),
      state: oneOf(isState, query.get("state")),
      area: areaOf(query),
    }),
    view: oneOf(isView, query.get("view")) ?? "overview",
    range: readRange(query.get("from"), query.get("to")),
    attr: query.getAll("attr").filter((pair) => pair.indexOf("=") > 0),
  };
};

/** The address of a place: `?view=trace&id=…`. The same place has the same one always. */
export const writePlace = (place: Place): string => {
  const query = new URLSearchParams();
  const set = (key: string, value: string | number | undefined) => {
    if (value !== undefined && value !== "") {
      query.set(key, String(value));
    }
  };
  set("view", place.view);
  for (const key of TEXTS) {
    set(key, place[key]);
  }
  set("status", place.status);
  set("severity", place.severity);
  set("state", place.state);
  for (const pair of place.attr) {
    query.append("attr", pair);
  }
  if (place.range.from !== DEFAULT_RANGE.from || place.range.to !== undefined) {
    set("from", place.range.from);
    set("to", place.range.to);
  }
  set("areaFrom", place.area?.from);
  set("areaTo", place.area?.to);
  set("minMs", place.area?.minMs);
  set("maxMs", place.area?.maxMs);
  return `?${query.toString()}`;
};

/** Another view, of the same time, service and project, and of nothing else that was narrowed to. */
export const viewOf = (
  { range, service, project }: Place,
  view: View,
  more: Partial<Place> = {},
): Place => ({ range, attr: [], ...definedOf({ service, project }), view, ...more });

/** The place with some of it changed: an `undefined` is taken out. */
export const changed = (
  place: Place,
  changes: { readonly [Key in keyof Place]?: Place[Key] | undefined },
): Place => {
  const { view, range, attr, ...rest } = { ...place, ...changes };
  return {
    ...definedOf(rest),
    view: view ?? place.view,
    range: range ?? place.range,
    attr: attr ?? place.attr,
  };
};

/** What spans, logs and charts are asked with for it, whatever area of the chart is selected. */
export const filterOf = (place: Place): Filter => ({
  ...definedOf({
    from: place.range.from,
    to: place.range.to,
    service: place.service,
    project: place.project,
    q: place.q,
    name: place.name,
    operation: place.operation,
    provider: place.provider,
    model: place.model,
    tool: place.tool,
    run: place.run,
    thread: place.thread,
    issue: place.issue,
    status: place.status,
  }),
  ...(place.attr.length === 0 ? {} : { attr: place.attr }),
});
