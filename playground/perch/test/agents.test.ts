// What an older Perch kept of its agents in a file, moved to Nest's providers.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "vite-plus/test";

import { openPerch } from "../server/app.ts";

const dirs: Array<string> = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A program that is not there: Nest looks for it on the machine, and starts nothing. */
const NONE = "/no/such/program";

describe("the agents of an older Perch", () => {
  it("are Nest's providers after one start, and stay as they were set up since", async () => {
    const dir = await mkdtemp(NodePath.join(tmpdir(), "perch-agents-"));
    dirs.push(dir);
    const dataDir = NodePath.join(dir, "data");
    await mkdir(dataDir);
    await writeFile(
      NodePath.join(dataDir, "agents.json"),
      JSON.stringify({
        agents: [
          {
            id: "goose",
            label: "goose",
            command: NONE,
            args: ["acp"],
            env: { MODE: "x" },
            registryId: "goose",
          },
        ],
        removed: ["demo", "gone"],
      }),
    );
    const open = () =>
      openPerch({
        dataDir,
        harnesses: { claude: false, codex: false, antigravity: false, pi: false },
        providerRegistry: false,
      });

    const first = await open();
    const [goose, demo] = await first.nest.providers.list();
    assert.deepEqual([demo?.id, demo?.enabled], ["demo", false]);
    assert.deepInclude(goose, { id: "goose", kind: "acp", command: NONE, args: ["acp"] });
    assert.deepEqual(goose?.env, { MODE: { value: "x" } });
    assert.isFalse(existsSync(NodePath.join(dataDir, "agents.json")));
    await first.nest.providers.enable("demo");
    await first.close();

    const second = await open();
    const again = await second.nest.providers.list();
    assert.deepEqual(
      again.map(({ id, enabled }) => [id, enabled]),
      [
        ["goose", true],
        ["demo", true],
      ],
    );
    await second.close();
  });
});
