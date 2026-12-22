import { useState } from "react";

import { VersionSwitcher } from "@/components/nestcn/version-switcher";

const answers = [
  "Git resolves v2 to the tag, so the worktree starts there.",
  "Both are named v2. Git prefers refs/tags over refs/heads, and only warns about it.",
  "The name is ambiguous: ask for refs/heads/v2 and it is not.",
];

function Answers() {
  const [version, setVersion] = useState(2);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm">{answers[version - 1]}</p>
      <VersionSwitcher
        version={version}
        count={answers.length}
        onVersionChange={setVersion}
        className="-ml-1"
      />
    </div>
  );
}

export default { "Three answers to one message": Answers };
