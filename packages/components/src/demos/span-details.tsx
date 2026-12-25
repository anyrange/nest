import { XIcon } from "lucide-react";

import { SpanDetails } from "@/components/nestcn/span-details";
import { Button } from "@/components/ui/button";
import type { SpanDetail } from "@/lib/telemetry";

import { trace, workflow } from "./telemetry.ts";

const named = (spans: ReadonlyArray<SpanDetail>, id: string) =>
  spans.find(({ spanId }) => spanId.slice(8) === id);

const Example = ({ span }: { readonly span: SpanDetail | undefined }) =>
  span === undefined ? null : (
    <SpanDetails
      span={span}
      traceStartNs={(span.traceId === trace[0]?.traceId ? trace : workflow)[0]?.startNs}
      hrefOfLink={({ traceId }) => `#trace/${traceId}`}
      actions={
        <Button type="button" size="icon-xs" variant="ghost" aria-label="Close">
          <XIcon />
        </Button>
      }
      className="mx-auto max-w-xl"
    />
  );

const Failed = () => <Example span={named(trace, "c2")} />;
const Done = () => <Example span={named(trace, "c4")} />;
const Running = () => <Example span={named(workflow, "v1b")} />;

export default { "A model call that failed": Failed, "One that went well": Done, Running };
