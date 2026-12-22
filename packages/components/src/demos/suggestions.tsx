import { BugIcon, GitPullRequestArrowIcon, TelescopeIcon } from "lucide-react";
import { useState } from "react";

import { Suggestions } from "@/components/nestcn/suggestions";

const starters = [
  {
    id: "review",
    title: "Review what is open",
    detail: "Three pull requests wait, the oldest for two days.",
    icon: <GitPullRequestArrowIcon />,
  },
  {
    id: "flaky",
    title: "Find why the Linux job is flaky",
    detail: "It failed four of its last twenty runs.",
    icon: <BugIcon />,
  },
  {
    id: "tour",
    title: "Explain how a run is stored",
    detail: "Reads the store and the timeline, and changes nothing.",
    icon: <TelescopeIcon />,
  },
];

const next = ["Open a pull request", "Add a changeset", "Check Windows"].map((title) => ({
  id: title,
  title,
}));

function Rows() {
  const [picked, setPicked] = useState<string>();
  return (
    <div>
      <Suggestions suggestions={starters} onSelect={setPicked} />
      {picked === undefined ? null : (
        <p className="pt-2 pl-2 text-[13px] text-muted-foreground">Would send “{picked}”.</p>
      )}
    </div>
  );
}

const Chips = () => <Suggestions variant="chips" suggestions={next} onSelect={() => {}} />;

export default { "On an empty thread": Rows, "After an answer": Chips };
