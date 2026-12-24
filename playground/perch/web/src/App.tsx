// The window: the rail, what is open (a new thread, a thread, settings) and the inspector beside a
// thread; the palette, toasts and the keys that work everywhere.
import { AlertCircle } from "lucide-react";
import { useEffect } from "react";

import { newThreadIn } from "./actions.ts";
import { Home } from "./Home.tsx";
import { Inspector } from "./Inspector.tsx";
import { fail, getState, go, openSettings, setState, start, useStore } from "./lib/store.ts";
import { machine } from "./lib/persist.ts";
import { MachineConnecting, MachineDown } from "./Machines.tsx";
import { AddProject } from "./AddProject.tsx";
import { Palette } from "./Palette.tsx";
import { Settings } from "./Settings.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { ThreadView } from "./ThreadView.tsx";
import { hasMod } from "./ui.tsx";

const Toasts = () => {
  const toasts = useStore((state) => state.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast ${toast.tone}`}>
          {toast.tone === "error" ? <AlertCircle size={14} /> : null}
          <span>{toast.text}</span>
        </div>
      ))}
    </div>
  );
};

/** The threads in the order the rail shows them, for ⌘↑ and ⌘↓. */
const neighbour = (step: 1 | -1) => {
  const state = getState();
  if (state.route.kind !== "thread") {
    return undefined;
  }
  const current = state.route.thread;
  const order = state.projects.flatMap((project) =>
    state.collapsed[project.id] === undefined
      ? state.threads.filter((thread) => thread.project === project.id)
      : [],
  );
  const at = order.findIndex((thread) => thread.id === current);
  return order[at + step]?.id;
};

export const App = () => {
  const route = useStore((state) => state.route);
  const sidebar = useStore((state) => state.sidebar);
  const inspector = useStore((state) => state.inspector);
  const palette = useStore((state) => state.palette);
  const adding = useStore((state) => state.adding);
  const settings = useStore((state) => state.settings);
  const down = useStore((state) => state.down);
  const isConnecting = useStore((state) => state.boot === undefined);

  useEffect(() => {
    void start().catch((error: unknown) => {
      setState({ feed: "reconnecting" });
      if (machine === undefined) {
        fail(error);
      }
    });
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!hasMod(event)) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "k" || (key === "p" && !event.shiftKey)) {
        event.preventDefault();
        setState({ palette: !getState().palette });
      } else if (key === "n") {
        event.preventDefault();
        const current = getState().route;
        const thread =
          current.kind === "thread"
            ? getState().threads.find((each) => each.id === current.thread)
            : undefined;
        newThreadIn(thread?.project ?? (current.kind === "home" ? current.project : undefined));
      } else if (key === "b") {
        event.preventDefault();
        setState({ sidebar: !getState().sidebar });
      } else if (key === "i" || key === "j") {
        event.preventDefault();
        setState({ inspector: !getState().inspector });
      } else if (key === ",") {
        event.preventDefault();
        openSettings();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const next = neighbour(event.key === "ArrowDown" ? 1 : -1);
        if (next !== undefined) {
          event.preventDefault();
          go({ kind: "thread", thread: next });
        }
      }
    };
    window.addEventListener("keydown", onKey);
    const offMenu = window.perch?.onMenu((command) => {
      if (command === "new-thread") {
        newThreadIn(undefined);
      } else if (command === "settings") {
        openSettings();
      } else if (command === "palette") {
        setState({ palette: true });
      } else if (command === "toggle-sidebar") {
        setState({ sidebar: !getState().sidebar });
      } else if (command === "toggle-inspector") {
        setState({ inspector: !getState().inspector });
      }
    });
    return () => {
      window.removeEventListener("keydown", onKey);
      offMenu?.();
    };
  }, []);

  const showInspector = route.kind === "thread" && inspector;

  return (
    <div
      className={`app${window.perch === undefined ? " browser" : ""}${showInspector ? " inspector-open" : ""}`}
    >
      {sidebar ? <Sidebar /> : null}
      <main className="main">
        <div className="split">
          {down !== undefined && machine !== undefined ? (
            <MachineDown name={machine.name} why={down} />
          ) : isConnecting && machine !== undefined ? (
            <MachineConnecting name={machine.name} />
          ) : route.kind === "thread" ? (
            <ThreadView key={route.thread} threadId={route.thread} />
          ) : (
            <Home projectId={route.project} />
          )}
          {showInspector && route.kind === "thread" ? <Inspector threadId={route.thread} /> : null}
        </div>
      </main>
      {palette ? <Palette /> : null}
      {settings === undefined ? null : <Settings section={settings} />}
      {adding ? <AddProject /> : null}
      <Toasts />
    </div>
  );
};
