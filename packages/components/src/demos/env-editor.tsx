import { useState } from "react";

import { EnvEditor } from "@/components/nestcn/env-editor";
import type { EnvChanges } from "@/components/nestcn/env-editor";
import type { EnvValue } from "@/lib/providers-page";

const kept = (name: string, change: EnvChanges[string]): ReadonlyArray<[string, EnvValue]> =>
  change === null || change === undefined
    ? []
    : [[name, typeof change === "string" ? { value: change } : { secret: name }]];

function Variables() {
  const [env, setEnv] = useState<Readonly<Record<string, EnvValue>>>({
    ANTHROPIC_API_KEY: { secret: "claude-work/ANTHROPIC_API_KEY" },
    GITHUB_TOKEN: { secret: "env:GITHUB_TOKEN" },
    REGION: { value: "eu-west-1" },
  });
  const save = (changes: EnvChanges) =>
    setEnv((was) => ({
      ...Object.fromEntries(Object.entries(was).filter(([name]) => !(name in changes))),
      ...Object.fromEntries(Object.entries(changes).flatMap(([name, value]) => kept(name, value))),
    }));
  return <EnvEditor env={env} onSave={save} />;
}

export default { "Plain ones, and secrets that never come back": Variables };
