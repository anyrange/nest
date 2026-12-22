import { Activity } from "@/components/nestcn/activity";
import type { ActivityCall } from "@/components/nestcn/activity";
import { ToolCall } from "@/components/nestcn/tool-call";

const calls: ReadonlyArray<ActivityCall> = [
  { kind: "read", target: "packages/core/src/Workspace.ts" },
  { kind: "read", target: "packages/core/src/Git.ts" },
  { kind: "read", target: "packages/core/test/workspace.test.ts" },
  { kind: "execute", target: "pnpm test workspace" },
  { kind: "edit", target: "packages/core/src/Workspace.ts" },
];

const verbs: Readonly<Record<string, string>> = { read: "Read", execute: "Ran", edit: "Edited" };

const Calls = ({ of }: { readonly of: ReadonlyArray<ActivityCall> }) =>
  of.map((call, index) => (
    <ToolCall
      key={index}
      kind={call.kind}
      title={verbs[call.kind] ?? "Used"}
      target={call.target}
      status={call.status}
      durationMs={call.status === "running" ? undefined : 40 + index * 137}
    />
  ));

function Done() {
  return (
    <Activity calls={calls} durationMs={41_200}>
      <Calls of={calls} />
    </Activity>
  );
}

const live: ReadonlyArray<ActivityCall> = [
  { kind: "search", target: "refs/heads" },
  { kind: "execute", target: "git show-ref v2", status: "failed" },
  { kind: "execute", target: "pnpm test workspace", status: "running" },
];

function Live() {
  return (
    <Activity calls={live} live defaultOpen>
      <Calls of={live} />
    </Activity>
  );
}

function Labelled() {
  return (
    <Activity calls={calls} label="Worked for 41s" meta="12:49 PM">
      <Calls of={calls} />
    </Activity>
  );
}

export default { Folded: Done, "Still going": Live, "With its own words": Labelled };
