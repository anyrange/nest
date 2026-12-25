// An ACP agent without a model, for testing the ACP harness: the prompt says
// what to do. FAKE_ACP_CAPS (JSON) sets what it advertises. It takes steers by
// the `_session/steering` extension the Claude and Codex adapters share. With
// `options`, it answers `session/options`; with `auth`, `auth/status` with that state. With `login`
// it is signed in by `authenticate`, after a page it asks the client to open (at that address) and
// FAKE_ACP_STATE, a file, then holds whether it is; `logout` writes there too. With `prompts` it says
// which content blocks a prompt may have; with `fork`, `override`, `fast`, `plan` and `commands` it
// forks sessions, takes a system prompt in place of its own, has a fast mode, a plan mode, and
// announces its commands (`/compact` among them) as each session opens.
import { existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import * as acp from "@agentclientprotocol/sdk/unstable";

/** An agent of a workflow, as the Agent SDK tells of it. */
const workflowAgent = (index: number, state: string, more: Record<string, unknown> = {}) => ({
  type: "workflow_agent",
  index,
  label: ["", "two", "three", "sum"][index],
  phaseIndex: index === 3 ? 2 : 1,
  state,
  model: "claude-haiku-5-5",
  promptPreview: `Do ${index}`,
  ...more,
});

const caps = JSON.parse(process.env["FAKE_ACP_CAPS"] ?? "{}") as {
  systemPrompt?: boolean;
  http?: boolean;
  resume?: boolean;
  steer?: boolean;
  options?: boolean;
  auth?: string;
  login?: string;
  /** The modes it offers, comma-separated, instead of all five. */
  modes?: string;
  /** The mode `set_mode` leaves it in, whatever was asked, as an agent that clamps it does. */
  clamp?: string;
  /** The content blocks a prompt may have beside text and links. */
  prompts?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  /** Whether it forks sessions (`session/fork`). */
  fork?: boolean;
  /** Whether a system prompt may take the place of its own (`mode: override`). */
  override?: boolean;
  /** Whether its sessions have a fast mode, a `boolean` option. */
  fast?: boolean;
  /** Whether it has a `plan` mode beside the others. */
  plan?: boolean;
  /** Whether each session announces its commands, `/compact` among them. */
  commands?: boolean;
  /** Whether it declines a change of model, answering with the one it keeps. */
  keepModel?: boolean;
};

interface FakeSession {
  systemPrompt: string | undefined;
  /** How the system prompt was given: `append` or `override`. */
  systemPromptMode: string | undefined;
  /** Whether fast mode is on. */
  fast: boolean;
  /** The prompt's blocks that are neither text nor links: their type and what they are. */
  blocks: Array<string>;
  mcp: Array<acp.McpServer>;
  model: string;
  effort: string | undefined;
  /** What the session has cost so far: its usage updates say the total, as Claude's do. */
  spent: number;
  /** The turn it is in by itself, until it ends. */
  own?: Promise<void>;
  mode: string;
  prompts: Array<string>;
  /** The `_meta` the session was last opened or resumed with. */
  meta: unknown;
  cancelled: (() => void) | undefined;
  /** The prompt's resource links: name, URI and media type. */
  links: Array<string>;
  /** While an `await-steer` prompt waits: takes the steer's text. */
  steered: ((text: string) => void) | undefined;
}

const sessions = new Map<string, FakeSession>();
const sessionOf = (sessionId: string): FakeSession => {
  const session = sessions.get(sessionId);
  if (session === undefined) {
    throw acp.RequestError.sessionNotFound(sessionId);
  }
  return session;
};
let next = 0;
/** Whether the client takes subagents as sessions of their own. */
let subagents = false;
/** The sessions it was told to cancel, in order. */
const cancels: Array<string> = [];
/** The sessions it was told to close, in order. */
const closes: Array<string> = [];
/** How the client answered a permission asked after the client stopped waiting for its turn. */
let late: string | undefined;
let compactions = 0;

const MODELS = [
  { value: "default", name: "Default (recommended)" },
  { value: "sonnet", name: "Sonnet" },
  { value: "opus", name: "Opus" },
];

/** Opus has an effort setting; the others have none. With `caps.fast`, every model has fast mode. */
const configOptions = (session: { model: string; effort: string | undefined; fast?: boolean }) =>
  [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: MODELS,
    },
    ...(session.model === "opus"
      ? [
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: session.effort ?? "default",
            options: ["default", "low", "medium", "high"].map((value) => ({
              value,
              name:
                value === "default" ? "Default" : value.charAt(0).toUpperCase() + value.slice(1),
            })),
          },
        ]
      : []),
    ...(caps.fast === true
      ? [
          {
            id: "fast_mode",
            name: "Fast mode",
            category: "speed",
            type: "boolean",
            currentValue: session.fast ?? false,
          },
        ]
      : []),
  ] as Array<acp.SessionConfigOption>;

/** What a new session starts with. The modes are the Claude adapter's two and Codex's. */
const newSession = {
  configOptions: configOptions({ model: "default", effort: undefined }),
  modes: {
    currentModeId: "auto",
    availableModes: [
      { id: "auto", name: "Auto" },
      { id: "default", name: "Manual" },
      { id: "read-only", name: "Read-only" },
      { id: "workspace-write", name: "Workspace access" },
      { id: "agent-full-access", name: "Full access" },
      ...(caps.plan === true ? [{ id: "plan", name: "Plan" }] : []),
    ],
  },
};

/** A new session's modes, as `caps.modes` limits them. */
const offered = () => {
  const only = caps.modes?.split(",");
  return only === undefined
    ? newSession
    : {
        ...newSession,
        modes: {
          currentModeId: only[0] ?? "auto",
          availableModes: newSession.modes.availableModes.filter((mode) => only.includes(mode.id)),
        },
      };
};

const textOf = (prompt: Array<acp.ContentBlock>) =>
  prompt.map((block) => (block.type === "text" ? block.text : "")).join("");

/** The blocks that are neither text nor links: an image, a sound, a resource with its contents. */
const blocksOf = (prompt: Array<acp.ContentBlock>) =>
  prompt.flatMap((block) => {
    switch (block.type) {
      case "image":
      case "audio":
        return [`${block.type} ${block.mimeType} ${block.data.length}`];
      case "resource":
        return [
          `resource ${block.resource.uri} ${block.resource.mimeType ?? ""} ${
            "text" in block.resource ? `text:${block.resource.text}` : "blob"
          }`.trim(),
        ];
      default:
        return [];
    }
  });

/** The commands a session announces with `caps.commands`. */
const COMMANDS = [
  { name: "compact", description: "Compact the conversation", input: { hint: "<instructions>" } },
  { name: "review", description: "Review the changes" },
];

const linksOf = (prompt: Array<acp.ContentBlock>) =>
  prompt.flatMap((block) =>
    block.type === "resource_link"
      ? [`${block.name} ${block.uri}${block.mimeType ? ` ${block.mimeType}` : ""}`]
      : [],
  );

const callMcp = async (session: FakeSession, name: string, input: unknown) => {
  const server = session.mcp[0];

  if (server === undefined || !("url" in server)) {
    throw new Error("no http MCP server");
  }

  const rpc = async (method: string, params: unknown, id: number) => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });

    return (
      (await response.json()) as {
        result: { content: Array<{ type: string; text?: string; mimeType?: string }> };
      }
    ).result;
  };

  await rpc(
    "initialize",
    { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } },
    1,
  );
  const result = await rpc("tools/call", { name, arguments: input }, 2);

  // What is not text is told by its type, as a model is shown it.
  return result.content
    .map((block) =>
      block.type === "text" ? (block.text ?? "") : `[${block.type} ${block.mimeType ?? ""}]`,
    )
    .join("");
};

const signed = (how: string) => {
  const state = process.env["FAKE_ACP_STATE"];
  if (state !== undefined) {
    writeFileSync(state, how);
  }
};

acp
  .agent({ name: "fake" })
  .onRequest(acp.methods.agent.initialize, (context) => {
    subagents = "subagents" in (context.params.clientCapabilities ?? {});
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        mcpCapabilities: { http: caps.http ?? true },
        ...(caps.prompts === undefined ? {} : { promptCapabilities: caps.prompts }),
        sessionCapabilities: {
          ...(caps.systemPrompt === false
            ? {}
            : { systemPrompt: caps.override === true ? { mode: { override: {} } } : {} }),
          ...(caps.fork === true ? { fork: {} } : {}),
          ...(caps.resume === false ? {} : { resume: {} }),
          close: {},
          ...(caps.options === true ? { options: {} } : {}),
        },
        ...(caps.auth === undefined ? {} : { auth: { status: {} } }),
        ...(caps.login === undefined ? {} : { auth: { logout: {} } }),
      },
      agentInfo: { name: "fake", version: process.env["FAKE_ACP_VERSION"] ?? "1.2.3" },
      ...(caps.login === undefined
        ? {}
        : {
            authMethods: [
              { id: "terminal", name: "In a terminal", type: "terminal" as const },
              { id: "page", name: "Fake account", description: "In a browser." },
            ],
          }),
      ...(caps.steer === false ? {} : { _meta: { steering: { supported: true } } }),
    };
  })
  .onRequest(acp.methods.agent.authenticate, async (context) => {
    if (caps.login === undefined) {
      // Nothing to do: it has what it needs.
      return {};
    }
    const answer = await context.client.request(acp.methods.client.elicitation.create, {
      mode: "url",
      requestId: "sign-in",
      elicitationId: "page-1",
      url: caps.login,
      message: "Sign in there.",
    });
    if (answer.action !== "accept") {
      throw acp.RequestError.internalError(undefined, "secret-of-the-program");
    }
    await sleep(200);
    signed(context.params.methodId);
    return {};
  })
  .onRequest(acp.methods.agent.logout, () => {
    signed("out");
    return {};
  })
  .onRequest(acp.methods.agent.session.new, async (context) => {
    const state = process.env["FAKE_ACP_STATE"];
    if (caps.login !== undefined && state !== undefined) {
      if (!existsSync(state) || readFileSync(state, "utf8") === "out") {
        throw acp.RequestError.authRequired();
      }
    }
    const sessionId = `fake-${++next}`;

    sessions.set(sessionId, {
      systemPrompt: context.params.systemPrompt?.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join(""),
      systemPromptMode: context.params.systemPrompt?.mode,
      fast: false,
      blocks: [],
      mcp: context.params.mcpServers,
      model: "default",
      effort: undefined,
      spent: 0,
      mode: "auto",
      prompts: [],
      meta: context.params._meta ?? null,
      cancelled: undefined,
      links: [],
      steered: undefined,
    });
    if (caps.commands === true) {
      // As the adapters do: the commands come before the answer that opened the session.
      await context.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "available_commands_update", availableCommands: COMMANDS },
      });
    }

    return { sessionId, ...offered() };
  })
  // What a new session would offer, without opening one: no session ID is used.
  .onRequest(acp.methods.agent.session.options, () => newSession)
  .onRequest(acp.methods.agent.auth.status, () => ({ state: caps.auth ?? "unknown" }))
  .onRequest(acp.methods.agent.session.resume, (context) => {
    const session = sessions.get(context.params.sessionId);

    if (session === undefined) {
      throw acp.RequestError.sessionNotFound(context.params.sessionId);
    }

    session.mcp = context.params.mcpServers ?? [];
    session.meta = context.params._meta ?? null;

    return { configOptions: configOptions(session) };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, (context) => {
    const session = sessionOf(context.params.sessionId);

    if (context.params.configId === "effort") {
      session.effort = String(context.params.value);
    } else if (context.params.configId === "fast_mode") {
      session.fast = context.params.value === true;
    } else {
      // As the Claude adapter does: an id it does not list is found, or refused.
      const wanted = String(context.params.value);
      const value = wanted === "claude-opus-5-5" ? "opus" : wanted;
      if (!MODELS.some((model) => model.value === value)) {
        throw acp.RequestError.invalidParams(undefined, `Invalid value for model: ${wanted}`);
      }
      if (caps.keepModel !== true) {
        session.model = value;
        session.effort = undefined;
      }
    }

    return { configOptions: configOptions(session) };
  })
  .onRequest(acp.methods.agent.session.setMode, async (context) => {
    const mode = caps.clamp ?? context.params.modeId;
    sessionOf(context.params.sessionId).mode = mode;
    if (caps.clamp !== undefined) {
      // As the Claude adapter does: the mode it is in now, before its answer.
      await context.client.notify(acp.methods.client.session.update, {
        sessionId: context.params.sessionId,
        update: { sessionUpdate: "current_mode_update", currentModeId: mode },
      });
    }

    return {};
  })
  .onRequest(acp.methods.agent.session.close, (context) => {
    closes.push(context.params.sessionId);
    return {};
  })
  // A copy that goes on as the session is now, under an ID of its own.
  .onRequest(acp.methods.agent.session.fork, (context) => {
    const session = sessionOf(context.params.sessionId);
    const sessionId = `fake-${++next}`;
    sessions.set(sessionId, {
      ...session,
      prompts: [...session.prompts, `(forked from ${context.params.sessionId})`],
      cancelled: undefined,
      steered: undefined,
    });
    return { sessionId, configOptions: configOptions(session) };
  })
  .onRequest(
    "_session/steering",
    (params) =>
      params as {
        sessionId: string;
        prompt: Array<acp.ContentBlock>;
        _meta?: { steering?: { idleBehavior?: string } };
      },
    (context) => {
      const session = sessionOf(context.params.sessionId);
      if (session.steered === undefined) {
        return context.params._meta?.steering?.idleBehavior === "promptRequired"
          ? { outcome: "promptRequired", reason: "noRunningTurn" }
          : { outcome: "startedNewTurn" };
      }
      // `crash` ends the agent before it answers; `refuse` answers with an error.
      if (textOf(context.params.prompt) === "crash") {
        process.exit(1);
      }
      if (textOf(context.params.prompt) === "refuse") {
        throw new Error("This turn takes no steer.");
      }
      session.links.push(...linksOf(context.params.prompt));
      session.steered(textOf(context.params.prompt));
      return { outcome: "injected" };
    },
  )
  .onNotification(acp.methods.agent.session.cancel, (context) => {
    cancels.push(context.params.sessionId);
    sessions.get(context.params.sessionId)?.cancelled?.();
  })
  .onRequest(acp.methods.agent.session.prompt, async (context) => {
    const { sessionId } = context.params;
    const session = sessionOf(sessionId);
    // One turn at a time, as an agent has: a message waits for the end of its own.
    await session.own;
    const text = textOf(context.params.prompt);
    const say = (message: string) =>
      context.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } },
      });

    session.prompts.push(text);
    session.links = linksOf(context.params.prompt);
    session.blocks = blocksOf(context.params.prompt);
    const update = (value: Record<string, unknown>) =>
      context.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: value as acp.SessionUpdate,
      });

    // As the Claude adapter does with a command left running in the background (`background 50`,
    // milliseconds): its call completes, and when it ends its terminal does, and the agent goes on
    // by itself, in a turn no prompt asked for, whose last usage says where it came from.
    // `background 50 ask` asks for a permission in it; `background 50 never` never ends.
    const background = /(?:^|\n)background (\d+) ?(\w*)$/.exec(text);
    if (background !== null) {
      const toolCallId = `call-bg-${++next}`;
      await update({
        sessionUpdate: "tool_call",
        toolCallId,
        title: "make build",
        kind: "execute",
      });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId,
        _meta: { claudeCode: { toolName: "Bash", toolResponse: { backgroundTaskId: "bg" } } },
      });
      await update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      await say("Building.");
      void (async () => {
        await sleep(Number(background[1]));
        if (background[2] === "never") {
          return;
        }
        await update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          _meta: { terminal_exit: { terminal_id: toolCallId, exit_code: null, signal: null } },
        });
        const turn = Promise.withResolvers<void>();
        session.own = turn.promise;
        await say("The build ");
        if (background[2] === "ask") {
          const answer = await context.client.request(
            acp.methods.client.session.requestPermission,
            {
              sessionId,
              toolCall: { toolCallId: `call-bg-${++next}`, title: "Deploy it", kind: "execute" },
              options: [
                { optionId: "yes", name: "Yes", kind: "allow_once" },
                { optionId: "no", name: "No", kind: "reject_once" },
              ],
            },
          );
          await say(`(${JSON.stringify(answer.outcome)}) `);
        }
        await sleep(30);
        await say("is done.");
        session.spent += 0.5;
        await update({
          sessionUpdate: "usage_update",
          used: 100,
          size: 1000,
          cost: { amount: session.spent, currency: "USD" },
          _meta: { "_claude/origin": { kind: "task-notification" } },
        });
        turn.resolve();
      })();
      return { stopReason: "end_turn" };
    }

    // As the Claude adapter does with a workflow (`workflow 50`, milliseconds): its call completes
    // and the prompt is answered while its agents work, which the SDK's messages tell of; once it
    // ends the agent answers it in a turn no prompt asked for. A cancel stops it, and nothing
    // answers it then. `workflow 50 lost` never answers it.
    const workflow = /(?:^|\n)workflow (\d+) ?(\w*)$/.exec(text);
    if (workflow !== null) {
      const toolCallId = `call-wf-${++next}`;
      const task = { task_id: `task-${next}`, run_id: `run-${next}`, tool_use_id: toolCallId };
      const sdk = (subtype: string, fields: Record<string, unknown>) =>
        context.client.notify("_claude/sdkMessage", {
          sessionId,
          message: { type: "system", subtype, ...fields },
        });
      const phases = ["Count", "Sum"].map((title, at) => ({
        type: "workflow_phase",
        index: at + 1,
        title,
      }));
      const progress = (tokens: number, ...agents: ReadonlyArray<unknown>) =>
        sdk("task_progress", {
          ...task,
          description: "Count",
          usage: { total_tokens: tokens, tool_uses: 1, duration_ms: 1 },
          workflow_progress: [...phases, ...agents],
        });
      const done = (index: number) =>
        workflowAgent(index, "done", { startedAt: 5, durationMs: 9, resultPreview: String(index) });
      let stopped = false;
      session.cancelled = () => {
        stopped = true;
      };
      await update({ sessionUpdate: "tool_call", toolCallId, title: "Workflow", kind: "other" });
      await sdk("background_tasks_changed", { tasks: [{ task_id: task.task_id }] });
      // Another task of the session's, which is no workflow.
      await sdk("task_started", { task_id: "bash", task_type: "local_bash", description: "ls" });
      await sdk("task_started", {
        ...task,
        task_type: "local_workflow",
        workflow_name: "probe",
        description: "Two small phases",
      });
      await update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      await progress(0, workflowAgent(1, "start", { startedAt: 5 }), workflowAgent(2, "start"));
      await say("It runs.");
      void (async () => {
        await progress(
          10,
          workflowAgent(1, "progress", { startedAt: 5, tokens: 10 }),
          workflowAgent(2, "start"),
        );
        await progress(20, done(1), workflowAgent(2, "done", { cached: true, resultPreview: "3" }));
        for (let waited = 0; waited < Number(workflow[1]) && !stopped; waited += 10) {
          await sleep(10);
        }
        session.cancelled = undefined;
        const last = workflowAgent(
          3,
          stopped ? "error" : "done",
          stopped ? { error: "Stopped" } : {},
        );
        await sdk("task_notification", {
          ...task,
          status: stopped ? "stopped" : "completed",
          summary: "Two small phases",
          usage: { total_tokens: 30, tool_uses: 2, duration_ms: 2 },
          workflow_progress: [...phases, done(1), done(2), last],
        });
        await sdk("background_tasks_changed", { tasks: [] });
        if (stopped || workflow[2] === "lost") {
          return;
        }
        await sleep(20);
        await say("The sum ");
        await sleep(20);
        await say("is 5.");
        session.spent += 0.5;
        await update({
          sessionUpdate: "usage_update",
          used: 100,
          size: 1000,
          cost: { amount: session.spent, currency: "USD" },
          _meta: { "_claude/origin": { kind: "task-notification", runId: task.run_id } },
        });
      })();
      return { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } };
    }

    // As the adapters do: a compaction is a command, told of by `compaction_update`, its summary
    // in chunks. `/compact refuse` is refused by the model; `/compact quiet` says nothing of one.
    if (text.startsWith("/compact")) {
      const instructions = text.slice("/compact ".length);
      if (instructions === "refuse") {
        return { stopReason: "refusal" };
      }
      if (instructions === "quiet") {
        return { stopReason: "end_turn" };
      }
      const compactionId = `compaction-${++compactions}`;
      await update({ sessionUpdate: "usage_update", used: 9000, size: 200_000 });
      await update({ sessionUpdate: "compaction_update", compactionId, status: "in_progress" });
      await update({
        sessionUpdate: "compaction_summary_chunk",
        compactionId,
        content: { type: "text", text: "Summary" },
      });
      if (instructions !== "") {
        await update({
          sessionUpdate: "compaction_summary_chunk",
          compactionId,
          content: { type: "text", text: ` (${instructions})` },
        });
      }
      await update({
        sessionUpdate: "compaction_summary_chunk",
        compactionId,
        content: { type: "text", text: "." },
      });
      await update({ sessionUpdate: "compaction_update", compactionId, status: "completed" });
      await update({ sessionUpdate: "usage_update", used: 1000, size: 200_000 });

      return { stopReason: "end_turn" };
    }

    const command = text.split("\n").at(-1) ?? "";

    if (command === "fail:rate_limit") {
      throw acp.RequestError.internalError(
        { errorKind: "rate_limit" },
        "You've hit your limit · resets 3am",
      );
    }

    if (command === "fail:auth") {
      throw acp.RequestError.authRequired();
    }

    if (command === "crash") {
      // Why, on stderr, with a credential in it, as a program's own error may have.
      writeSync(
        2,
        "\u001b[31mfatal:\u001b[0m the agent broke (api_key=sk-fake0123456789abcdef) \u001b[1msk-fake98765\u001b[0m\n",
      );
      process.exit(3);
    }

    // Takes no notice of a cancel: it says something, asks leave and calls a tool well after
    // the client stopped waiting, and answers later still.
    if (command === "ignore-cancel") {
      await say("Busy.");
      await new Promise<void>((resolve) => {
        session.cancelled = resolve;
      });
      await sleep(5600);
      await say("late output");
      await update({
        sessionUpdate: "tool_call",
        toolCallId: "call-late",
        title: "Late tool",
        kind: "edit",
        status: "in_progress",
      });
      const permission = await context.client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: { toolCallId: "call-late", title: "Write late.txt", kind: "edit" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      );
      late = permission.outcome.outcome;
      await sleep(2000);

      return { stopReason: "end_turn" };
    }

    // A tool call whose updates replace what it had: its input, where it works (with none),
    // what it shows (its diff gone), and its output before it ends.
    if (command === "replace-tool") {
      await update({
        sessionUpdate: "tool_call",
        toolCallId: "call-r",
        title: "Edit a.ts",
        kind: "edit",
        status: "in_progress",
        rawInput: { path: "a.ts" },
        locations: [{ path: "a.ts", line: 1 }],
        content: [
          { type: "diff", path: "a.ts", oldText: "a", newText: "b" },
          { type: "content", content: { type: "text", text: "first" } },
        ],
      });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-r",
        rawInput: { path: "b.ts" },
        locations: [],
        content: [{ type: "content", content: { type: "text", text: "second" } }],
      });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-r",
        rawOutput: { written: 1 },
      });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-r",
        status: "completed",
      });
      await say("Replaced.");

      return { stopReason: "end_turn" };
    }

    // Compacts by itself in a turn: a summary given, cleared, then sent in chunks; its end is
    // told twice.
    if (command === "compact-itself") {
      const compactionId = `compaction-${++compactions}`;
      await update({
        sessionUpdate: "compaction_update",
        compactionId,
        status: "in_progress",
        summary: [{ type: "text", text: "Wrong." }],
      });
      await update({
        sessionUpdate: "compaction_update",
        compactionId,
        status: "in_progress",
        summary: null,
      });
      for (const piece of ["What came", " before."]) {
        await update({
          sessionUpdate: "compaction_summary_chunk",
          compactionId,
          content: { type: "text", text: piece },
        });
      }
      await update({ sessionUpdate: "compaction_update", compactionId, status: "completed" });
      await update({ sessionUpdate: "compaction_update", compactionId, status: "completed" });
      await say("Compacted.");

      return { stopReason: "end_turn" };
    }

    if (command === "wait") {
      await new Promise<void>((resolve) => {
        session.cancelled = resolve;
      });

      return { stopReason: "cancelled" };
    }

    // Says something, then works until it is told to stop: what it said is what it has.
    if (command === "partial") {
      await say("Half way there.");
      await new Promise<void>((resolve) => {
        session.cancelled = resolve;
      });

      return { stopReason: "cancelled" };
    }

    // A plan, the session's commands, and a tool call that shows where it works, what it changes
    // and what it prints as it runs.
    if (command === "rich") {
      await update({
        sessionUpdate: "plan",
        entries: [
          { content: "Read the code", status: "completed", priority: "high" },
          { content: "Fix the bug", status: "in_progress", priority: "medium" },
          { content: "Test it", status: "pending", priority: "low" },
        ],
      });
      await update({ sessionUpdate: "available_commands_update", availableCommands: COMMANDS });
      await update({
        sessionUpdate: "tool_call",
        toolCallId: "call-rich",
        title: "Edit src/app.ts",
        kind: "edit",
        status: "in_progress",
        rawInput: { path: "src/app.ts" },
        locations: [{ path: "src/app.ts", line: 3 }],
      });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-rich",
        _meta: { terminal_output_delta: { data: "compiling " } },
      });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-rich",
        _meta: { terminal_output_delta: { data: "done\n" } },
      });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-rich",
        status: "completed",
        content: [
          { type: "diff", path: "src/app.ts", oldText: "let a = 1;", newText: "const a = 1;" },
          { type: "content", content: { type: "text", text: "Edited." } },
        ],
      });
      await say("Planned.");

      return { stopReason: "end_turn" };
    }

    // Asks the user to fill in a form: a choice, a yes or no, and a text.
    if (command === "question") {
      const answer = await context.client.request(acp.methods.client.elicitation.create, {
        sessionId,
        mode: "form",
        message: "How should it go?",
        requestedSchema: {
          type: "object",
          properties: {
            color: {
              type: "string",
              title: "Color",
              description: "Which color?",
              oneOf: [
                { const: "red", title: "Red" },
                { const: "blue", title: "Blue" },
              ],
            },
            sure: { type: "boolean", title: "Sure", description: "Are you sure?" },
          },
        },
      } as acp.CreateElicitationRequest);
      await say(`answered: ${JSON.stringify(answer)}`);

      return { stopReason: "end_turn" };
    }

    // Asks for numbers: two integers and a decimal.
    if (command === "numbers") {
      const answer = await context.client.request(acp.methods.client.elicitation.create, {
        sessionId,
        mode: "form",
        message: "How many?",
        requestedSchema: {
          type: "object",
          properties: {
            count: { type: "integer", title: "Count" },
            id: { type: "integer", title: "Record" },
            ratio: { type: "number", title: "Ratio" },
          },
        },
      } as acp.CreateElicitationRequest);
      await say(`answered: ${JSON.stringify(answer)}`);

      return { stopReason: "end_turn" };
    }

    // Asks leave to run a command, as the Claude adapter does for one it cannot analyse.
    if (command.startsWith("shell:")) {
      const permission = await context.client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: {
            toolCallId: "call-shell",
            title: command.slice("shell:".length),
            name: "Bash",
            kind: "execute",
            rawInput: { command: command.slice("shell:".length) },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        } as acp.RequestPermissionRequest,
      );
      await say(
        permission.outcome.outcome === "selected" && permission.outcome.optionId === "allow"
          ? "ran"
          : "refused",
      );

      return { stopReason: "end_turn" };
    }

    // Asks leave to write a long file: its input is longer than an event keeps.
    if (command.startsWith("bigedit:")) {
      const path = command.slice("bigedit:".length);
      const permission = await context.client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: {
            toolCallId: "call-big",
            title: `Write ${path}`,
            kind: "edit",
            rawInput: { path, content: "x".repeat(10_000) },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      );
      await say(
        permission.outcome.outcome === "selected" && permission.outcome.optionId === "allow"
          ? "written"
          : "write refused",
      );

      return { stopReason: "end_turn" };
    }

    if (command === "await-steer") {
      const steer = await new Promise<string>((resolve) => {
        session.steered = resolve;
      });
      session.steered = undefined;
      await say(
        `steered: ${steer}${session.links.length > 0 ? ` (${session.links.join(", ")})` : ""}`,
      );

      return { stopReason: "end_turn" };
    }

    if (command.startsWith("tool:")) {
      const [, name = "", json = "{}"] = /^tool:([a-z_]+):(.*)$/.exec(command) ?? [];
      const permission = await context.client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: { toolCallId: "call-1", title: `mcp__nest__${name}`, kind: "other" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      );

      if (permission.outcome.outcome !== "selected" || permission.outcome.optionId !== "allow") {
        await say("tool refused");
        return { stopReason: "end_turn" };
      }

      await context.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: name,
          status: "in_progress",
        },
      });
      const output = await callMcp(session, name, JSON.parse(json));
      await context.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" },
      });
      await say(`tool said: ${output}`);

      return { stopReason: "end_turn" };
    }

    // A Nest tool called as Codex calls an MCP tool: it reports the call, then asks leave for it
    // by its ID alone, and takes a cancel for a refusal.
    if (command.startsWith("codex-tool:")) {
      const [, name = "", json = "{}"] = /^codex-tool:([a-z_]+):(.*)$/.exec(command) ?? [];
      const args: unknown = JSON.parse(json);
      await context.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-mcp",
          title: `nest: ${name}`,
          kind: "execute",
          status: "pending",
          rawInput: { server: "nest", tool: name, arguments: args },
        },
      });
      const permission = await context.client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: { toolCallId: "call-mcp", kind: "execute", status: "pending" },
          options: [
            { optionId: "approved", name: "Allow", kind: "allow_once" },
            { optionId: "cancel", name: "Cancel", kind: "reject_once" },
          ],
        },
      );
      if (permission.outcome.outcome !== "selected" || permission.outcome.optionId !== "approved") {
        await say("user cancelled MCP tool call");
        return { stopReason: "end_turn" };
      }
      const output = await callMcp(session, name, args);
      await context.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-mcp", status: "completed" },
      });
      await say(`tool said: ${output}`);

      return { stopReason: "end_turn" };
    }

    if (command === "edit") {
      const permission = await context.client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: {
            toolCallId: "call-2",
            title: "Edit README.md",
            kind: "edit",
            rawInput: { path: "README.md" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      );

      await say(
        permission.outcome.outcome === "cancelled"
          ? "edit cancelled"
          : permission.outcome.optionId === "reject"
            ? "edit refused"
            : `edited (${permission.outcome.optionId})`,
      );

      return { stopReason: "end_turn" };
    }

    // The agent changes its own model, as Claude Code does on a refusal fallback.
    if (command.startsWith("switch:")) {
      session.model = command.slice("switch:".length);
      session.effort = undefined;
      await context.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "config_option_update", configOptions: configOptions(session) },
      });
      await say("switched");

      return { stopReason: "end_turn" };
    }

    // The agent launches a subagent, which reads a file with leave and answers, as the Claude
    // adapter reports one to a client that takes subagent sessions.
    if (command === "subagent") {
      const update = (id: string, value: Record<string, unknown>) =>
        context.client.notify(acp.methods.client.session.update, {
          sessionId: id,
          update: value as acp.SessionUpdate,
        });
      const child = subagents ? `${sessionId}-sub` : sessionId;
      // The launching call is shown only to a client that takes no subagent sessions.
      if (!subagents) {
        await update(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "call-agent",
          title: "Verify the finding",
          kind: "think",
          status: "pending",
        });
      }
      if (subagents) {
        await update(sessionId, {
          sessionUpdate: "subagent_update",
          sessionId: child,
          title: "Verify the finding",
          description: "general-purpose",
          state: { state: "running" },
        });
        await update(child, {
          sessionUpdate: "session_message",
          messageId: "call-agent",
          senderSessionId: sessionId,
          recipientSessionId: child,
          content: [{ type: "text", text: "Try to refute it." }],
        });
      }
      const permission = await context.client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId: child,
          toolCall: { toolCallId: "call-read", title: "Read store.py", kind: "read" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      );
      if (permission.outcome.outcome === "selected") {
        await update(child, {
          sessionUpdate: "tool_call",
          toolCallId: "call-read",
          title: "Read store.py",
          kind: "read",
          status: "completed",
        });
      }
      await update(child, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Kept." },
      });
      if (subagents) {
        await update(sessionId, {
          sessionUpdate: "subagent_update",
          sessionId: child,
          state: { state: "idle", stopReason: "end_turn" },
        });
      } else {
        await update(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-agent",
          status: "completed",
        });
      }
      await say("Verified.");

      return { stopReason: "end_turn" };
    }

    // Three subagents at once, as the Claude adapter reports them: one ends, one fails, and one
    // is still at work as the turn ends. The answer counts their tokens by model only.
    if (command === "subagents") {
      const update = (id: string, value: Record<string, unknown>) =>
        context.client.notify(acp.methods.client.session.update, {
          sessionId: id,
          update: value as acp.SessionUpdate,
        });
      const state = (name: string, value: Record<string, unknown>, more = {}) =>
        update(sessionId, {
          sessionUpdate: "subagent_update",
          sessionId: `${sessionId}-${name}`,
          state: value,
          ...more,
        });
      const text = (name: string, message: string) =>
        update(`${sessionId}-${name}`, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: message },
        });
      for (const name of ["good", "bad", "left"]) {
        await state(
          name,
          { state: "running" },
          { title: `Check ${name}`, description: "general-purpose", capabilities: { cancel: {} } },
        );
        await update(`${sessionId}-${name}`, {
          sessionUpdate: "session_message",
          messageId: `call-${name}`,
          senderSessionId: sessionId,
          recipientSessionId: `${sessionId}-${name}`,
          content: [{ type: "text", text: `Do ${name}.` }],
        });
      }
      await text("good", "It ");
      await text("bad", "Hm");
      await state("good", { state: "requires_action" });
      await state("good", { state: "running" });
      await text("good", "holds.");
      await state("bad", { state: "idle", stopReason: "error", error: { message: "boom" } });
      await state("good", { state: "idle", stopReason: "end_turn" });
      await text("left", "Still look");
      await say("Two of three.");

      return {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        _meta: {
          quota: {
            model_usage: [10, 100].map((inputTokens) => ({
              model: `m${inputTokens}`,
              token_count: {
                totalTokens: inputTokens + 5,
                inputTokens,
                cachedInputTokens: 0,
                cachedWriteTokens: 0,
                outputTokens: 5,
                reasoningOutputTokens: 0,
              },
            })),
          },
        },
      };
    }

    if (command === "events") {
      const update = (value: Record<string, unknown>) =>
        context.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: value as acp.SessionUpdate,
        });
      await update({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "pondering" },
      });
      await say("Let me ");
      await say("look.");
      await update({
        sessionUpdate: "tool_call",
        toolCallId: "call-3",
        title: "Read README.md",
        kind: "read",
        status: "pending",
        rawInput: { path: "README.md" },
      });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-3",
        status: "completed",
        rawOutput: "# Nest",
      });
      await update({
        sessionUpdate: "usage_update",
        used: 1200,
        size: 200_000,
        cost: { amount: (session.spent += 0.01), currency: "USD" },
        _meta: {
          "_claude/rateLimit": {
            status: "allowed",
            resetsAt: 1_700_000_000,
            rateLimitType: "five_hour",
            utilization: 0.5,
          },
        },
      });
      await update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
      await say("Done.");

      return {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    }

    await say("thinking... ");
    await context.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-0",
        title: "Read file",
        status: "completed",
      },
    });
    await say(
      JSON.stringify({
        systemPrompt: session.systemPrompt ?? null,
        model: session.model,
        ...(session.effort === undefined ? {} : { effort: session.effort }),
        mode: session.mode,
        prompts: session.prompts,
        mcp: session.mcp.map((server) => ("url" in server ? "http" : "stdio")),
        meta: session.meta,
        ...(cancels.length === 0 ? {} : { cancels }),
        ...(closes.length === 0 ? {} : { closed: closes }),
        ...(late === undefined ? {} : { late }),
        ...(subagents ? { subagents } : {}),
        ...(session.links.length === 0 ? {} : { links: session.links }),
        ...(session.blocks.length === 0 ? {} : { blocks: session.blocks }),
        ...(session.mcp.every((server) => server.name === "nest")
          ? {}
          : { servers: session.mcp.map((server) => server.name) }),
        ...(session.systemPromptMode === undefined || session.systemPromptMode === "append"
          ? {}
          : { systemPromptMode: session.systemPromptMode }),
        ...(caps.fast === true ? { fast: session.fast } : {}),
        ...Object.fromEntries(
          [
            "CLAUDE_CONFIG_DIR",
            "CODEX_HOME",
            "FAKE_ACCOUNT",
            "CLAUDE_CODE_THINKING_DISPLAY",
          ].flatMap((name) => {
            const value = process.env[name];
            return value === undefined ? [] : [[name, value]];
          }),
        ),
      }),
    );

    return { stopReason: "end_turn" };
  })
  .connect(
    acp.ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
