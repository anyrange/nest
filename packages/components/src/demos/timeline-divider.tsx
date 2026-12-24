import { Checkpoint, ContextCompacted, ModelSwitch } from "@/components/nestcn/timeline-divider";

const opus = { id: "claude/claude-opus-5-5", name: "Opus 5.5", effort: "High" };
const astra = { id: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", effort: "Medium" };

const carbon = { id: "antigravity/gemini-4-carbon", name: "Gemini 4 Carbon", effort: "Medium" };

const All = () => (
  <div className="flex flex-col gap-6">
    <ModelSwitch to={opus} />
    <ModelSwitch from={{ ...opus, effort: "Medium" }} to={opus} />
    <ModelSwitch handoff from={opus} to={astra} />
    <ModelSwitch handoff from={astra} to={carbon} />
    <ModelSwitch from={[opus, astra]} to={{ id: "claude/claude-sonnet-5-5", name: "Sonnet 5.5" }} />
    <ContextCompacted before={184_300} after={21_700} />
    <Checkpoint>
      <button
        type="button"
        className="rounded-sm text-foreground underline decoration-foreground/30 underline-offset-3 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        Restore these files
      </button>
    </Checkpoint>
  </div>
);

export default { "Every kind": All };
