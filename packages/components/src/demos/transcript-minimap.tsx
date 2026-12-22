import { useRef } from "react";

import { UserMessage } from "@/components/nestcn/message";
import { TranscriptMinimap, useCurrentEntry } from "@/components/nestcn/transcript-minimap";

const turns = [
  ["Why did the worktree start from the tag?", "Both are called v2, and git takes the tag.", 0.3],
  ["Fix it, with a test.", "The branch is asked for by its full name first.", 1],
  ["Does Windows need anything?", "No. Refs have forward slashes there too.", 0.2],
  ["Open a pull request", "Opened #18 against main.", 0.6],
  ["The Linux job failed", "A test read the clock. It takes one as an argument now.", 0.8],
  ["Merge it", "Merged as 5c4060c, and the worktree is removed.", 0.1],
] as const;

const entries = turns.map(([label, detail, weight], index) => ({
  id: `minimap-${index}`,
  label,
  detail,
  weight,
}));
const ids = entries.map((entry) => entry.id);

function Beside() {
  const scroller = useRef<HTMLDivElement>(null);
  const current = useCurrentEntry(scroller, ids);
  return (
    <div className="flex gap-4">
      <TranscriptMinimap
        entries={entries}
        current={current}
        className="self-center"
        onSelect={({ id }) =>
          document.getElementById(id)?.scrollIntoView({ block: "nearest", behavior: "smooth" })
        }
      />
      <div
        ref={scroller}
        tabIndex={0}
        role="log"
        aria-label="A thread"
        className="flex h-64 min-w-0 flex-1 flex-col gap-4 overflow-y-auto rounded-xl border border-border p-4"
      >
        {entries.map((entry) => (
          <div key={entry.id} id={entry.id} className="flex flex-col gap-4">
            <UserMessage>{entry.label}</UserMessage>
            <p className="text-sm" style={{ paddingBottom: entry.weight * 90 }}>
              {entry.detail}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

export default { "Beside a thread": Beside };
