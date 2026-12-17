// An ACP agent without a model, for testing the ACP harness: the prompt says
// what to do. FAKE_ACP_CAPS (JSON) sets what it advertises. It takes steers by
// the `_session/steering` extension the Claude and Codex adapters share. With
// `options`, it answers `session/options`; with `auth`, `auth/status` with that state. With `login`
// it is signed in by `authenticate`, after a page it asks the client to open (at that address) and
// FAKE_ACP_STATE, a file, then holds whether it is; `logout` writes there too.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import * as acp from "@agentclientprotocol/sdk/unstable";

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
};

interface FakeSession {
  systemPrompt: string | undefined;
  mcp: Array<acp.McpServer>;
  model: string;
  effort: string | undefined;
  /** What the session has cost so far: its usage updates say the total, as Claude's do. */
  spent: number;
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

const MODELS = [
  { value: "default", name: "Default (recommended)" },
  { value: "sonnet", name: "Sonnet" },
  { value: "opus", name: "Opus" },
];

/** Opus has an effort setting; the others have none. */
const configOptions = (session: { model: string; effort: string | undefined }) =>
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

    return ((await response.json()) as { result: { content: Array<{ text: string }> } }).result;
  };

  await rpc(
    "initialize",
    { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } },
    1,
  );
  const result = await rpc("tools/call", { name, arguments: input }, 2);

  return result.content[0]?.text ?? "";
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
        sessionCapabilities: {
          ...(caps.systemPrompt === false ? {} : { systemPrompt: {} }),
          ...(caps.resume === false ? {} : { resume: {} }),
          close: {},
          ...(caps.options === true ? { options: {} } : {}),
        },
        ...(caps.auth === undefined ? {} : { auth: { status: {} } }),
        ...(caps.login === undefined ? {} : { auth: { logout: {} } }),
      },
      agentInfo: { name: "fake", version: "1.2.3" },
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
    const answer = await context.client.request(acp.methods.client.elicitation.create, {
      mode: "url",
      requestId: "sign-in",
      elicitationId: "page-1",
      url: caps.login ?? "",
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
  .onRequest(acp.methods.agent.session.new, (context) => {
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
    } else {
      // As the Claude adapter does: an id it does not list is found, or refused.
      const wanted = String(context.params.value);
      const value = wanted === "claude-opus-5-5" ? "opus" : wanted;
      if (!MODELS.some((model) => model.value === value)) {
        throw acp.RequestError.invalidParams(undefined, `Invalid value for model: ${wanted}`);
      }
      session.model = value;
      session.effort = undefined;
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
  .onRequest(acp.methods.agent.session.close, () => ({}))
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
    const text = textOf(context.params.prompt);
    const say = (message: string) =>
      context.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } },
      });

    session.prompts.push(text);
    session.links = linksOf(context.params.prompt);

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
      process.exit(3);
    }

    if (command === "wait") {
      await new Promise<void>((resolve) => {
        session.cancelled = resolve;
      });

      return { stopReason: "cancelled" };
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
        ...(subagents ? { subagents } : {}),
        ...(session.links.length === 0 ? {} : { links: session.links }),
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
