import { useEffect, useState } from "react";

import { Markdown } from "@/components/nestcn/markdown";

const reply = `A name that a branch and a tag share now starts the worktree from the **branch**.

Git resolves a short name to the tag first, so \`git worktree add\` never saw the branch. The fix asks for the branch by its full ref and falls back to the short name:

\`\`\`ts
const ref = (yield* git.hasRef(\`refs/heads/\${name}\`))
  ? \`refs/heads/\${name}\`
  : name;
\`\`\`

| Name | Before | Now |
| --- | --- | --- |
| branch and tag | tag | branch |
| tag only | tag | tag |

- Both cases have a test in \`workspace.test.ts\`.
- Commit ids are read as they were.`;

function Streaming() {
  const [length, setLength] = useState(0);
  useEffect(() => {
    const timer = setInterval(
      () => setLength((was) => (was > reply.length + 200 ? 0 : was + 6)),
      40,
    );
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="min-h-104">
      <Markdown streaming={length < reply.length}>{reply.slice(0, length)}</Markdown>
    </div>
  );
}

const Whole = () => <Markdown>{reply}</Markdown>;

export default { Whole, "As it streams": Streaming };
