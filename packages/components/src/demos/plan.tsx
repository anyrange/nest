import { useEffect, useState } from "react";

import { Markdown } from "@/components/nestcn/markdown";
import { Plan, ProposedPlan } from "@/components/nestcn/plan";
import { Button } from "@/components/ui/button";

const texts = [
  "Reproduce it with a branch and a tag of one name",
  "Ask git for the branch by its full ref",
  "Keep a tag's name working when no branch has it",
  "Add a test for each",
  "Write the changeset",
];

function Live() {
  const [at, setAt] = useState(1);
  useEffect(() => {
    const timer = setInterval(() => setAt((was) => (was + 1) % (texts.length + 2)), 1800);
    return () => clearInterval(timer);
  }, []);
  return (
    <Plan
      live
      steps={texts.map((text, index) => ({
        text,
        status: index < at ? "completed" : index === at ? "in_progress" : "pending",
      }))}
    />
  );
}

const Folded = () => (
  <Plan
    live
    defaultOpen={false}
    steps={texts.map((text, index) => ({
      text,
      status: index < 2 ? "completed" : index === 2 ? "in_progress" : "pending",
    }))}
  />
);

const Proposed = () => (
  <ProposedPlan
    actions={
      <>
        <Button size="sm">Go ahead</Button>
        <Button size="sm" variant="ghost">
          Change something
        </Button>
      </>
    }
  >
    <Markdown>{`Start a worktree from the branch when a branch and a tag share a name.

1. Add \`hasRef\` to \`Git.ts\`.
2. In \`Workspace.start\`, use \`refs/heads/<name>\` where it exists.
3. Test both cases against a real repository.

Not changed: commit ids, and names only a tag has.`}</Markdown>
  </ProposedPlan>
);

export default { "As it is worked through": Live, Folded, "Waiting for a word": Proposed };
