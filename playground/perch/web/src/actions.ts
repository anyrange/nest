// What the person does, as calls to Nest's routes and the app's: each refreshes what it changed
// and says what went wrong in a toast.
import type { AddProjectBody, ThreadData } from "../../shared/api.ts";
import { api } from "./lib/api.ts";
import { save } from "./lib/persist.ts";
import type { MachineInfo, SendSettings, ThreadInfo } from "./lib/api.ts";
import type { Outgoing } from "./lib/store.ts";
import {
  fail,
  getState,
  go,
  loadTimeline,
  refreshProjects,
  refreshThreads,
  setState,
  toast,
} from "./lib/store.ts";

/**
 * Puts the window on another machine, or back on this one. The page opens again: what it has read is
 * all of the machine it was on.
 */
export const switchMachine = (to: MachineInfo | undefined) => {
  save("machine", to === undefined ? undefined : { id: to.id, name: to.name });
  window.location.reload();
};

/** Opens the dialog that adds a project from a folder, a new repository or a clone. */
export const addProjectFlow = () => setState({ adding: true });

/** Adds a project and opens a new thread in it; says what went wrong and gives `undefined`. */
export const addProject = async (body: AddProjectBody) => {
  try {
    const project = await api.addProject(body);
    await refreshProjects();
    go({ kind: "home", project: project.id });
    return project;
  } catch (error) {
    fail(error);
    return undefined;
  }
};

/** A folder from the system's dialog, added as a project. */
export const addFolder = async () => {
  const path = await window.perch?.pickFolder();
  return path === undefined ? undefined : addProject({ path });
};

/** Switches a project's checkout to `branch`; Git's refusal (changes in the way) is the toast. */
export const checkoutBranch = async (project: string, branch: string) => {
  try {
    const info = await api.checkout(project, branch);
    setState((current) => ({ git: { ...current.git, [project]: info } }));
    toast(`Switched to ${info.branch ?? branch}`);
  } catch (error) {
    fail(error);
  }
};

export const newThreadIn = (project: string | undefined) => {
  go({ kind: "home", project: project ?? getState().projects[0]?.id });
  requestAnimationFrame(() =>
    document.querySelector<HTMLTextAreaElement>('[data-slot="composer"] textarea')?.focus(),
  );
};

export const renameProject = async (id: string, name: string) => {
  try {
    await api.renameProject(id, name);
    await refreshProjects();
  } catch (error) {
    fail(error);
  }
};

export const removeProject = async (id: string) => {
  try {
    await api.removeProject(id);
    await refreshProjects();
  } catch (error) {
    fail(error);
  }
};

export const archiveThread = async (thread: ThreadInfo, archived: boolean) => {
  try {
    await api.archive(thread.id, archived);
    await refreshThreads();
    const route = getState().route;
    if (archived && route.kind === "thread" && route.thread === thread.id) {
      go({ kind: "home", project: thread.project });
    }
  } catch (error) {
    fail(error);
  }
};

export const deleteThread = async (thread: ThreadInfo) => {
  try {
    await api.remove(thread.id, true);
    await refreshThreads();
    const route = getState().route;
    if (route.kind === "thread" && route.thread === thread.id) {
      go({ kind: "home", project: thread.project });
    }
  } catch (error) {
    fail(error);
  }
};

export const forkThread = async (thread: string, fromRun?: string) => {
  try {
    const forked = await api.fork(thread, fromRun);
    await refreshThreads();
    go({ kind: "thread", thread: forked.id });
    toast("Forked into a new thread");
  } catch (error) {
    fail(error);
  }
};

export const renameThread = async (thread: string, title: string) => {
  try {
    await api.rename(thread, title);
    await refreshThreads();
  } catch (error) {
    fail(error);
  }
};

export const compactThread = async (thread: string) => {
  try {
    const result = await api.compact(thread);
    toast(
      result.beforeTokens === undefined
        ? "Compacted the thread's context"
        : `Compacted ${result.beforeTokens} → ${result.afterTokens ?? "?"} tokens`,
    );
  } catch (error) {
    fail(error);
  }
};

export const rollbackThread = async (thread: string, toRun?: string) => {
  try {
    await api.rollback(thread, toRun);
    await Promise.all([refreshThreads(), loadTimeline(thread, true)]);
    setState((state) => ({
      changes: { ...state.changes, [thread]: (state.changes[thread] ?? 0) + 1 },
    }));
    toast("Rolled back: the thread and its files are as they were");
  } catch (error) {
    fail(error);
  }
};

/** Starts a thread in a project with its first message. */
export const startThread = async (
  message: string,
  data: ThreadData,
  settings: SendSettings,
  attachments: ReadonlyArray<{ id: string }>,
) => {
  const boot = getState().boot;
  const accepted = await api.newThread(
    message,
    data,
    settings,
    attachments,
    boot?.agent ?? "coder",
  );
  // The new thread's composer starts on what it was sent with, not on the last model used.
  save(`settings.thread.${accepted.thread}`, settings);
  // Its first message shows in the new thread at once, before the feed brings the run.
  setState((current) => ({
    outgoing: {
      ...current.outgoing,
      [accepted.thread]: [
        {
          key: accepted.run,
          text: message,
          attachments: attachments.length,
          at: new Date().toISOString(),
          run: accepted.run,
        },
      ],
    },
  }));
  await refreshThreads();
  go({ kind: "thread", thread: accepted.thread });
  return accepted;
};

export const sendMessage = async (
  thread: string,
  message: string,
  settings: SendSettings,
  attachments: ReadonlyArray<{ id: string }>,
) => {
  const boot = getState().boot;
  const key = crypto.randomUUID();
  const change = (update: (list: ReadonlyArray<Outgoing>) => ReadonlyArray<Outgoing>) =>
    setState((current) => ({
      outgoing: { ...current.outgoing, [thread]: update(current.outgoing[thread] ?? []) },
    }));
  // The bubble shows before Nest answers; the run's own takes its place once the feed brings it.
  change((list) => [
    ...list,
    { key, text: message, attachments: attachments.length, at: new Date().toISOString() },
  ]);
  try {
    const accepted = await api.send(thread, message, settings, attachments, boot?.agent ?? "coder");
    change((list) =>
      list.map((each) => (each.key === key ? { ...each, run: accepted.run } : each)),
    );
    return accepted;
  } catch (error) {
    change((list) => list.filter((each) => each.key !== key));
    throw error;
  }
};
