import { GitForkIcon, RotateCcwIcon } from "lucide-react";

import { CopyButton } from "@/components/nestcn/copy-button";
import { RunFooter } from "@/components/nestcn/run-footer";

const action =
  "grid size-6 place-items-center rounded-md outline-none hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

const Full = () => (
  <RunFooter
    model={{ id: "claude/claude-opus-5-5", name: "Opus 5.5" }}
    effort="High"
    durationMs={78_000}
    tokens={48_210}
    cost={0.31}
  >
    <CopyButton text="A name that a branch and a tag share…" label="Copy reply" />
    <button type="button" className={action} title="Fork from here" aria-label="Fork from here">
      <GitForkIcon className="size-3.5" />
    </button>
    <button
      type="button"
      className={action}
      title="Roll back to here"
      aria-label="Roll back to here"
    >
      <RotateCcwIcon className="size-3.5" />
    </button>
  </RunFooter>
);

const Short = () => (
  <RunFooter
    model={{ id: "antigravity/gemini-4-carbon", name: "Gemini 4 Carbon" }}
    durationMs={4200}
  />
);

export default { "With actions": Full, "What is known": Short };
