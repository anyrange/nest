import { useState } from "react";

import { IssuesList } from "@/components/nestcn/issues-list";
import type { IssueStatus } from "@/components/nestcn/issues-list";

import { issues as all } from "./telemetry.ts";

function Issues() {
  const [issues, setIssues] = useState(all);
  const [selected, setSelected] = useState<string>();
  const set = (status: IssueStatus) => (issue: { readonly id: string }) =>
    setIssues(issues.map((each) => (each.id === issue.id ? { ...each, status } : each)));
  return (
    <IssuesList
      issues={issues}
      selectedId={selected}
      onSelect={({ id }) => setSelected(id)}
      onResolve={set("resolved")}
      onReopen={set("open")}
      onIgnore={set("ignored")}
    />
  );
}

const Loading = () => <IssuesList issues={[]} loading />;
const Empty = () => <IssuesList issues={[]} empty="No open issues in the last 7 days." />;

export default { "Every status": Issues, Loading, "No issues": Empty };
