import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "vite-plus/test";

import { openAgents } from "../server/agents.ts";

const REGISTRY = JSON.stringify({
  version: "1.0.0",
  agents: [
    {
      id: "gemini",
      name: "Gemini CLI",
      version: "1.0.0",
      description: "Google's agent",
      distribution: { npx: { package: "@google/gemini-cli@1.0.0", args: ["--acp"] } },
    },
    {
      id: "fast",
      name: "fast-agent",
      distribution: { uvx: { package: "fast-agent-acp==1", args: ["-x"], env: { A: "1" } } },
    },
    {
      id: "nowhere",
      name: "Nowhere",
      distribution: {
        binary: { "plan9-mips": { archive: "https://example.com/x.tar.gz", cmd: "./x" } },
      },
    },
    { id: "broken" },
  ],
});

/** The message a promise is rejected with. */
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => "",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

const dirs: Array<string> = [];
const open = async () => {
  const dir = await mkdtemp(NodePath.join(tmpdir(), "perch-agents-"));
  dirs.push(dir);
  return { dir, agents: await openAgents(dir, async () => REGISTRY) };
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ACP agents", () => {
  it("lists the registry, skipping what it cannot read", async () => {
    const { agents } = await open();
    const registry = await agents.registry();
    assert.deepEqual(
      registry.map((each) => [each.id, each.via, each.added]),
      [
        ["gemini", "npx", false],
        ["fast", "uvx", false],
        ["nowhere", undefined, false],
      ],
    );
  });

  it("adds a registry agent as its npx or uvx command, and keeps it", async () => {
    const { dir, agents } = await open();
    const gemini = await agents.addFromRegistry("gemini");
    assert.strictEqual(gemini.id, "gemini-cli");
    assert.strictEqual(gemini.command, "npx");
    assert.deepEqual(gemini.args, ["-y", "@google/gemini-cli@1.0.0", "--acp"]);
    const fast = await agents.addFromRegistry("fast");
    assert.strictEqual(fast.command, "uvx");
    assert.deepEqual(fast.args, ["fast-agent-acp==1", "-x"]);
    assert.deepEqual(fast.env, { A: "1" });
    assert.isTrue((await agents.registry()).find((each) => each.id === "gemini")?.added);
    const reopened = await openAgents(dir, async () => REGISTRY);
    assert.deepEqual(
      reopened.list().map((each) => each.id),
      ["gemini-cli", "fast-agent"],
    );
    assert.include(await readFile(NodePath.join(dir, "agents.json"), "utf8"), "gemini-cli");
  });

  it("refuses an agent twice, one with no build here, and one it does not know", async () => {
    const { agents } = await open();
    await agents.addFromRegistry("gemini");
    assert.match(await rejection(agents.addFromRegistry("gemini")), /added already/);
    assert.match(await rejection(agents.addFromRegistry("nowhere")), /no build/);
    assert.match(await rejection(agents.addFromRegistry("ghost")), /no such agent/);
  });

  it("adds a local command under a name no built-in has, and removes it", async () => {
    const { agents } = await open();
    const first = await agents.addCommand("Claude", "my-agent", ["acp"]);
    assert.strictEqual(first.id, "claude-2");
    const second = await agents.addCommand("Claude", "other", []);
    assert.strictEqual(second.id, "claude-3");
    await agents.remove(first.id);
    assert.deepEqual(
      agents.list().map((each) => each.id),
      ["claude-3"],
    );
    assert.match(await rejection(agents.addCommand(" ", "x", [])), /name and a command/);
  });

  it("removes a built-in harness by name, keeps it removed, and brings it back", async () => {
    const { dir, agents } = await open();
    await agents.remove("codex");
    assert.deepEqual(agents.removed(), ["codex"]);
    assert.match(await rejection(agents.remove("codex")), /no such agent/);
    assert.match(await rejection(agents.remove("nobody")), /no such agent/);
    const reopened = await openAgents(dir, async () => REGISTRY);
    assert.deepEqual(reopened.removed(), ["codex"]);
    await reopened.restore("codex");
    assert.deepEqual(reopened.removed(), []);
    assert.match(await rejection(reopened.restore("codex")), /not removed/);
  });
});
