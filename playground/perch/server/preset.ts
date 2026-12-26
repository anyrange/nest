// What every message in Perch has in common, whatever model it runs on: where a thread works, by its
// creation data, what the model is told of the app, and how it hands work to other threads. The model,
// its settings, the access and the mode are each message's own, as the composer chose them.
//
// It has a name because it is code (a schema, a function of the thread's data) that a run needs
// wherever it is found: by the window, which dispatches over HTTP, and by the next process, which goes
// on with a run that quitting Perch cut off.
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";
import { definePreset, worktree } from "nest";

import { PRESET, ThreadData } from "../shared/api.ts";

const CONTEXT = [
  "You work inside Perch, a desktop app where each conversation is a thread in the sidebar.",
  "When the person asks you to start, open or spawn a thread, call delegate at once, with their",
  "request as its task and a short title. If they gave it no task, its task says that it is ready",
  "and waits for the person. Do not ask first whether to wait or where it works: it works where you",
  'do. Then end your turn saying it is in the sidebar; use mode "wait" only when the rest of their',
  "request needs its result.",
  "To the person, a thread is a thread: never mention agents, Nest, tool names or ids. When you name",
  "a thread, link its title to its id, as [Fix the login page](#thr_abc): the app draws it as a link.",
].join(" ");

export const shared = (dataDir: string) =>
  definePreset({
    name: PRESET,
    context: CONTEXT,
    data: Schema.toStandardSchemaV1(ThreadData),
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
      delegation: {
        // The person says "start it on Opus" or "in its own worktree" in the chat.
        models: "any",
        worktrees: true,
        // A message may name another of the person's threads: the model reads it, or passes a
        // message on to it.
        reach: "project",
      },
    },
  });
