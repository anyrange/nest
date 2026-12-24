// The one agent Perch runs: a coding agent in a project, on the harness's own system prompt and
// tools, as t3code runs one. A thread's creation data says where it works; each message says the
// model, effort, access and mode the composer chose.
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";
import { defineAgent, worktree } from "nest";

import { ThreadData } from "../shared/api.ts";

export const AGENT = "coder";

// What the model is told of the app it runs in. Threads keep their agent's name, so the name stays
// "coder"; the person never needs to hear it.
const CONTEXT = [
  "You work inside Perch, a desktop app where each conversation is a thread in the sidebar.",
  "When the person asks you to start, open or spawn a thread, call start_thread at once, with",
  `agent "${AGENT}" and their request as its message, and a short title. If they gave it no task,`,
  "its message says it is ready and waits for the person. Do not ask first whether to wait or",
  "where it works: it works where you do. After starting it, end your turn saying it is in the",
  "sidebar; call wait_children only when their request needs its result.",
  "To the person, a thread is a thread: never mention agents, Nest, tool names or ids.",
].join(" ");

export const coder = (dataDir: string) =>
  defineAgent({
    name: AGENT,
    description: "A new thread in this project, like this one, shown in the user's sidebar.",
    context: CONTEXT,
    data: Schema.toStandardSchemaV1(ThreadData),
    // The ceiling: each message lowers it to what the composer's access says, and a child of a
    // run at a lower level runs at that level.
    access: "full",
    permissions: "auto",
    // Quitting Perch mid-turn goes on with the turn when it opens again.
    onInterrupted: "resume",
    // Every run keeps its files before and after it, so a thread can be rolled back.
    checkpoints: true,
    workspace: (data) =>
      data.workspace === "worktree"
        ? worktree({
            repository: data.root,
            ...(data.base === undefined ? {} : { base: data.base }),
            directory: NodePath.join(dataDir, "worktrees"),
            mirrors: NodePath.join(dataDir, "repos"),
          })
        : { path: data.root },
    toolkits: {
      orchestration: {
        // A child thread works in the same project, the same way.
        agents: [{ agent: AGENT, data: (parent: ThreadData) => parent }],
        maxDepth: 2,
        maxChildren: 8,
        maxRuns: 32,
        // A message may name another of the person's threads: the model reads it, or passes a
        // message on to it.
        message: "project",
        // The person says "start it on Opus" or "in its own worktree" in the chat.
        models: true,
        worktrees: true,
      },
    },
  });
