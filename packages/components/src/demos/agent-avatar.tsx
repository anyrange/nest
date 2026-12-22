import { useState } from "react";

import { AgentAvatar } from "@/components/nestcn/agent-avatar";

const names = ["reviewer", "planner", "scout", "builder", "release", "triage", "docs", "tester"];

const Team = () => (
  <ul className="flex flex-wrap gap-4 text-xs text-muted-foreground">
    {names.map((name) => (
      <li key={name} className="flex w-14 flex-col items-center gap-1.5">
        <AgentAvatar name={name} className="size-10" />
        {name}
      </li>
    ))}
  </ul>
);

function Yours() {
  const [name, setName] = useState("Kestrel");
  return (
    <label className="flex items-center gap-3 text-[13px]">
      <AgentAvatar name={name} className="size-12" />
      <span className="sr-only">Name</span>
      <input
        value={name}
        onChange={(event) => setName(event.currentTarget.value)}
        className="h-9 w-48 rounded-lg border border-input bg-transparent px-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
    </label>
  );
}

export default { "Eight agents": Team, "Type a name": Yours };
