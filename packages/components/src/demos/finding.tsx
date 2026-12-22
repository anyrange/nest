import { useState } from "react";

import { DiffLines } from "@/components/nestcn/diff";
import { Finding } from "@/components/nestcn/finding";
import type { FindingState } from "@/components/nestcn/finding";
import { Button } from "@/components/ui/button";
import { diffTexts } from "@/lib/patch";

const { lines } = diffTexts(
  'const base = options.base ?? "HEAD";\nawait git("worktree", "add", path, base);',
  'const base = await resolveRef(options.base ?? "HEAD");\nawait git("worktree", "add", path, base);',
);

function Review() {
  const [state, setState] = useState<FindingState>("open");
  return (
    <div className="flex flex-col gap-3">
      <Finding
        severity={1}
        title="A tag wins over the branch of the same name"
        path="packages/core/src/Workspace.ts"
        line={214}
        href="https://github.com"
        meta="2 replies"
        preview="git takes the tag and only warns, so the thread works on last month's release."
        state={state}
        outcome={
          state === "open"
            ? undefined
            : state === "fixed"
              ? "Fixed in 5c4060c."
              : "Not a case we support."
        }
        actions={
          <>
            <Button size="sm" onClick={() => setState("fixed")}>
              Fix it
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setState("dismissed")}>
              Dismiss
            </Button>
          </>
        }
      >
        <p className="text-pretty text-muted-foreground">
          Git resolves a short name to a tag before a branch, so a thread asked for the branch v2
          starts from the release.
        </p>
        <DiffLines lang="ts" lines={lines} className="rounded-lg border border-border" />
      </Finding>
      <Finding
        severity={2}
        title="The worktree is left behind when the run is cancelled"
        path="packages/core/src/Workspace.ts"
        line={268}
        defaultOpen={false}
      >
        <p className="text-muted-foreground">Nothing removes it once the scope has closed.</p>
      </Finding>
      <Finding
        severity={3}
        title="Say which ref was used in the log"
        state="dismissed"
        outcome="The event has it."
      />
    </div>
  );
}

export default { "A review": Review };
