import { DataView } from "@/components/nestcn/data-view";

const value = {
  verdict: "request_changes",
  confidence: 0.92,
  findings: [
    { severity: 1, path: "packages/core/src/Workspace.ts", line: 214, fixed: false },
    { severity: 3, path: "docs/guides/workspaces.md", line: 40, fixed: true },
  ],
  labels: ["workspace", "git"],
  assignee: null,
};

const Result = () => <DataView label="Result" value={value} openTo={2} />;

const Input = () => (
  <DataView label="Input" value={{ pattern: "resolveBranch", path: "src", head_limit: 40 }} />
);

export default { "A typed result": Result, "Nothing to open": Input };
