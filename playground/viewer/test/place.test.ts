import { describe, expect, it } from "vite-plus/test";

import { changed, filterOf, readPlace, viewOf, writePlace } from "../src/place.ts";
import type { Place } from "../src/place.ts";

const full: Place = {
  view: "traces",
  range: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" },
  service: "nest & co",
  project: "a/b?c#d",
  q: "50% + more",
  model: "vendor/model",
  status: "error",
  severity: "warn",
  state: "regressed",
  attr: ["http.route=/a=b", "user=Ж"],
  area: {
    from: "2026-12-01T01:00:00.000Z",
    to: "2026-12-01T02:00:00.000Z",
    minMs: 0,
    maxMs: 1500.5,
  },
};

describe("the address of a place", () => {
  it("reads what it wrote", () => {
    expect(readPlace(writePlace(full))).toEqual(full);
  });

  it("opens a link someone wrote by hand, and what it cannot be is left out", () => {
    expect(readPlace("?view=trace&id=abc&from=6h&service=api")).toEqual({
      view: "trace",
      id: "abc",
      service: "api",
      range: { from: "6h" },
      attr: [],
    });
    expect(
      readPlace("?view=admin&status=bad&state=&attr==x&areaFrom=2026-12-02&areaTo=2026-12-01"),
    ).toEqual({ view: "overview", range: { from: "24h" }, attr: [] });
  });

  it("goes to another view with the shared filters and none of the view's own", () => {
    expect(viewOf(full, "logs")).toEqual({
      view: "logs",
      range: full.range,
      service: full.service,
      project: full.project,
      attr: [],
    });
  });

  it("takes out what is changed to nothing", () => {
    const place = changed(full, { area: undefined, q: undefined, attr: [] });
    expect(place).not.toHaveProperty("area");
    expect(writePlace(place)).not.toMatch(/areaFrom|minMs|[?&]q=|attr/);
  });

  it("asks for all it is narrowed to, but not for the area of the chart", () => {
    expect(filterOf(full)).toEqual({
      ...full.range,
      service: full.service,
      project: full.project,
      q: full.q,
      model: full.model,
      status: "error",
      attr: full.attr,
    });
  });
});
