import { useEffect, useState } from "react";

import { Reasoning } from "@/components/nestcn/reasoning";

const thought = `A tag and a branch can share a name. Git resolves the short name to the tag first, so the worktree would start from whatever the tag points at.

The caller asked for a branch. If refs/heads/<name> exists, that is what they mean, and I can pass the full ref so git has nothing to guess.

What if only the tag exists? Then the short name still works and the behaviour stays as it was. I should add a test with both, and one with the tag alone.`;

function Live() {
  const [length, setLength] = useState(80);
  useEffect(() => {
    const timer = setInterval(
      () => setLength((was) => (was > thought.length + 60 ? 80 : was + 5)),
      70,
    );
    return () => clearInterval(timer);
  }, []);
  return <Reasoning live text={thought.slice(0, length)} />;
}

const Done = () => <Reasoning text={thought} durationMs={12_400} />;
const Preview = () => <Reasoning text={thought} durationMs={12_400} preview />;
const Open = () => <Reasoning text={thought} durationMs={12_400} defaultOpen />;

export default {
  "As it is had": Live,
  "Once it is done": Done,
  "With its first line": Preview,
  Opened: Open,
};
