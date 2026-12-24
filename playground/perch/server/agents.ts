// The agents a Perch before this one kept in a file of its own, given to Nest, which keeps the
// providers now (`nest.providers`): the ACP agents that were added, and the harnesses taken away.
import { readFile, rename } from "node:fs/promises";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";
import type { Nest } from "nest";

const Saved = Schema.fromJsonString(
  Schema.Struct({
    agents: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        label: Schema.String,
        command: Schema.String,
        args: Schema.Array(Schema.String),
        env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
    removed: Schema.optional(Schema.Array(Schema.String)),
  }),
);

/** Moves them once: the file is then `agents.json.moved`. */
export const moveAgents = async (dataDir: string, nest: Nest): Promise<void> => {
  const file = NodePath.join(dataDir, "agents.json");
  const text = await readFile(file, "utf8").catch(() => undefined);
  if (text === undefined) {
    return;
  }
  const { agents, removed = [] } = Schema.decodeUnknownSync(Saved)(text);
  const known = new Set((await nest.providers.list()).map(({ id }) => id));
  for (const { id, ...settings } of agents) {
    // There already where an earlier start stopped half way.
    if (!known.has(id)) {
      await nest.providers.add(id, { kind: "acp", ...settings });
    }
  }
  for (const id of removed) {
    if (known.has(id)) {
      await nest.providers.disable(id);
    }
  }
  await rename(file, `${file}.moved`);
};
