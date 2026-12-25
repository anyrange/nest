// What the person does, as calls to Nest's routes and the app's: each refreshes what it changed
// and says what went wrong in a toast.
import type { AddProjectBody, ThreadData } from "../../shared/api.ts";
import { api } from "./lib/api.ts";
import { save } from "./lib/persist.ts";
import type { MachineInfo, SendSettings, ThreadInfo } from "./lib/api.ts";
import { machineName } from "./lib/model.ts";
import type { Outgoing, Route } from "./lib/store.ts";
import {
  fail,
  getState,
  go,
  loadTimeline,
  NO_MACHINE,
  refreshGit,
  refreshMachines,
  refreshProjects,
  refreshThreads,
  setState,
  toast,
} from "./lib/store.ts";

/** Does `work`, and says what went wrong in a toast. */
const attempt = (work: () => Promise<void>): Promise<void> => work().catch(fail);

/**
 * Opens what was asked for from the page that is open now, once it is there: unless the person has
 * gone elsewhere meanwhile, who is told in `words` instead.
 */
const whenReady = () => {
  const from = JSON.stringify(getState().route);
  return (route: Route, words?: string) => {
    if (JSON.stringify(getState().route) === from) {
      go(route);
    } else if (words !== undefined) {
      toast(words);
    }
  };
};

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
  const arrive = whenReady();
  try {
    const project = await api.addProject(body);
    await refreshProjects();
    arrive({ kind: "home", project: project.id }, `${project.name} is added`);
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
export const checkoutBranch = (project: string, branch: string) =>
  attempt(async () => {
    await refreshGit(project, () => api.checkout(project, branch));
    toast(`Switched to ${getState().git[project]?.branch ?? branch}`);
  });

/** The project of what is open. */
const currentProject = () => {
  const { route, threads, archived = [] } = getState();
  return route.kind === "home"
    ? route.project
    : [...threads, ...archived].find((thread) => thread.id === route.thread)?.project;
};

/** Opens a new thread's page, in the project of what is open unless told another. */
export const newThreadIn = (project = currentProject()) => {
  go({ kind: "home", project: project ?? getState().projects[0]?.id });
  requestAnimationFrame(() =>
    document.querySelector<HTMLTextAreaElement>('[data-slot="composer"] textarea')?.focus(),
  );
};

export const renameProject = (id: string, name: string) =>
  attempt(async () => {
    await api.renameProject(id, name);
    await refreshProjects();
  });

export const removeProject = (id: string) =>
  attempt(async () => {
    await api.removeProject(id);
    await refreshProjects();
  });

/** Leaves a thread that is no longer in the list, for its project. */
const leave = ({ id, project }: ThreadInfo) => {
  const { route } = getState();
  if (route.kind === "thread" && route.thread === id) {
    go({ kind: "home", project });
  }
};

export const archiveThread = (thread: ThreadInfo, archived: boolean) =>
  attempt(async () => {
    await api.archive(thread.id, archived);
    await refreshThreads();
    if (archived) {
      leave(thread);
    }
  });

export const deleteThread = (thread: ThreadInfo) =>
  attempt(async () => {
    await api.remove(thread.id, true);
    await refreshThreads();
    leave(thread);
  });

export const forkThread = (thread: string, fromRun?: string) =>
  attempt(async () => {
    const arrive = whenReady();
    const forked = await api.fork(thread, fromRun);
    await refreshThreads();
    arrive({ kind: "thread", thread: forked.id });
    toast("Forked into a new thread");
  });

export const renameThread = (thread: string, title: string) =>
  attempt(async () => {
    await api.rename(thread, title);
    await refreshThreads();
  });

export const compactThread = (thread: string) =>
  attempt(async () => {
    const result = await api.compact(thread);
    toast(
      result.beforeTokens === undefined
        ? "Compacted the thread's context"
        : `Compacted ${result.beforeTokens} → ${result.afterTokens ?? "?"} tokens`,
    );
  });

export const rollbackThread = (thread: string, toRun?: string) =>
  attempt(async () => {
    await api.rollback(thread, toRun);
    await Promise.all([refreshThreads(), loadTimeline(thread, true)]);
    setState((state) => ({
      changes: { ...state.changes, [thread]: (state.changes[thread] ?? 0) + 1 },
    }));
    toast("Rolled back: the thread and its files are as they were");
  });

/** Adds the machine of the form in Settings, which may be closed before it is ready. */
export const addMachine = async (kind: string) => {
  const { name, settings } = getState().newMachine;
  setState({ newMachine: { name, settings, busy: true } });
  try {
    const added = await api.addMachine({
      name: name.trim() || machineName(settings["host"] ?? ""),
      kind,
      settings,
    });
    setState({ newMachine: NO_MACHINE });
    toast(`${added.name} is ready`);
    await refreshMachines().catch(fail);
  } catch (error) {
    const wrong = error instanceof Error ? error.message : String(error);
    setState({ newMachine: { name, settings, busy: false, wrong } });
    // The form says it, where it is open.
    if (getState().settings !== "machines") {
      fail(error);
    }
  }
};

/** The keys of messages whose sending failed, by all that they say. */
const unsent = new Map<string, string>();

/**
 * Sends `message` under a key. It may have arrived though the answer did not: sent again as it
 * was, it has the same key, and Nest gives the run it made of it.
 */
const sendOnce = async <T>(message: unknown, send: (key: string) => Promise<T>): Promise<T> => {
  const id = JSON.stringify(message);
  const key = unsent.get(id) ?? crypto.randomUUID();
  unsent.delete(id);
  try {
    return await send(key);
  } catch (error) {
    unsent.set(id, key);
    throw error;
  }
};

/** Starts a thread in a project with its first message. */
export const startThread = async (
  message: string,
  data: ThreadData,
  settings: SendSettings,
  attachments: ReadonlyArray<{ id: string }>,
) => {
  const arrive = whenReady();
  const agent = getState().boot?.agent ?? "coder";
  const accepted = await sendOnce([message, data, settings, attachments], (key) =>
    api.newThread(message, data, settings, attachments, agent, key),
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
  arrive({ kind: "thread", thread: accepted.thread }, "The new thread has started");
};

export const sendMessage = async (
  thread: string,
  message: string,
  settings: SendSettings,
  attachments: ReadonlyArray<{ id: string }>,
) => {
  const agent = getState().boot?.agent ?? "coder";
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
    const { run } = await sendOnce([thread, message, settings, attachments], (sent) =>
      api.send(thread, message, settings, attachments, agent, sent),
    );
    // The feed may have brought the run before the answer came.
    const isThere = getState().timelines[thread]?.runs.some((each) => each.run === run) === true;
    change((list) =>
      isThere
        ? list.filter((each) => each.key !== key)
        : list.map((each) => (each.key === key ? { ...each, run } : each)),
    );
  } catch (error) {
    change((list) => list.filter((each) => each.key !== key));
    throw error;
  }
};
