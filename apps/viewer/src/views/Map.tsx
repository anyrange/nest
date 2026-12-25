// Who calls whom: services, and the models and tools they use.
import { ServiceMap } from "@/components/nestcn/service-map";
import type { ServiceMap as Calls } from "@nest/observability/Schemas";

import { filterOf, viewOf } from "../place.ts";
import type { Place } from "../place.ts";
import { useAsk, useBeats, useLink, useSession } from "../session.tsx";
import { Problem, Totals, Waiting } from "../ui.tsx";

/** What the spans of a node have. A model is called `provider/model`, and may have a slash itself. */
const spansOf = ({
  kind,
  label,
}: Pick<Calls["nodes"][number], "kind" | "label">): Partial<Place> => {
  if (kind !== "model") {
    return kind === "tool" ? { tool: label } : { service: label };
  }
  const at = label.indexOf("/");
  return at === -1
    ? { model: label }
    : { provider: label.slice(0, at), model: label.slice(at + 1) };
};

export const MapView = () => {
  const { place, go, reload } = useSession();
  const link = useLink();
  const filter = filterOf(place);
  const { from: _from, to: _to, ...live } = filter;
  const beats = useBeats(live, ["span"]);
  const map = useAsk(
    JSON.stringify(filter),
    (client, signal) => client.map(filter, { signal }),
    beats.later,
  );
  const rows = (map.data?.nodes ?? [])
    .toSorted((left, right) => right.calls - left.calls)
    .map((node) => ({
      id: node.id,
      name: spansOf(node).model ?? node.label,
      note: spansOf(node).provider ?? node.kind,
      calls: node.calls,
      errors: node.errors,
      p95: node.p95,
      ...link(viewOf(place, "traces", spansOf(node))),
    }));
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Problem error={map.error} onRetry={reload} />
      {map.data === undefined ? (
        map.error === undefined ? (
          <Waiting className="h-80" />
        ) : null
      ) : (
        <>
          <ServiceMap
            nodes={map.data.nodes.map((node) => ({
              ...node,
              // Its icon says that it is a model: the room there is goes to which.
              label: spansOf(node).model ?? node.label,
            }))}
            edges={map.data.edges}
            onSelect={({ id }) => {
              const node = map.data?.nodes.find((each) => each.id === id);
              if (node !== undefined) {
                go(viewOf(place, "traces", spansOf(node)));
              }
            }}
            className={map.loading ? "opacity-50" : ""}
          />
          {/* The same as a table, which on a phone says more than the part of the map there is room for. */}
          {rows.length === 0 ? null : (
            <div className="max-sm:order-first">
              <Totals heading="Name" rows={rows} empty="" />
            </div>
          )}
        </>
      )}
    </div>
  );
};
