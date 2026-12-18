// The composer: the message, and what it is sent with, read from Nest's catalog: the harness and
// model, its effort, the access (with what the harness cannot hold turned off, from the catalog's
// access table), where a new thread works, and whether it may delegate. Enter sends; while a turn
// runs, Enter steers it and ⌘Enter queues the message as the thread's next.
import { useEffect, useRef, useState } from "react";

import type { AccessMode, CatalogEntry, Settings, WorkspaceMode } from "../../shared/api.ts";
import { Icon, Menu } from "./ui.tsx";

export const MODES: ReadonlyArray<{
  readonly value: AccessMode;
  readonly label: string;
  readonly detail: string;
  readonly access: {
    readonly level: string;
    readonly permissions: string;
    readonly network: boolean;
  };
}> = [
  {
    value: "read",
    label: "Read only",
    detail: "Reads and searches; changes nothing",
    access: { level: "read", permissions: "auto", network: false },
  },
  {
    value: "ask",
    label: "Ask first",
    detail: "Each edit or command waits for your approval",
    access: { level: "workspace", permissions: "ask", network: false },
  },
  {
    value: "auto",
    label: "Edit workspace",
    detail: "Edits and runs commands inside the workspace",
    access: { level: "workspace", permissions: "auto", network: false },
  },
  {
    value: "full",
    label: "Full access",
    detail: "Everything your user may do, with the network",
    access: { level: "full", permissions: "auto", network: true },
  },
];

export const harnessOf = (model: string | undefined) => model?.split("/")[0];

/** Whether the harness holds a mode, and its note when it does not. */
export const holds = (entry: CatalogEntry | undefined, mode: AccessMode) => {
  const wanted = MODES.find((m) => m.value === mode)?.access;
  const row = entry?.access.find(
    (r) =>
      r.level === wanted?.level &&
      r.permissions === wanted.permissions &&
      r.network === wanted.network &&
      r.shell,
  );
  return row === undefined ? { held: true } : { held: row.held, note: row.note };
};

/** The model a new thread starts on: a real harness's default, else the scripted one's. */
export const defaultModel = (catalog: ReadonlyArray<CatalogEntry>): string | undefined => {
  const usable = catalog.filter((entry) => entry.available);
  const real = usable.find((entry) => entry.name !== "fake") ?? usable[0];
  if (real === undefined) {
    return undefined;
  }
  const model = real.defaultModel ?? real.models[0]?.id;
  return model === undefined || model === "default" ? real.name : `${real.name}/${model}`;
};

const effortsOf = (catalog: ReadonlyArray<CatalogEntry> | undefined, model: string | undefined) => {
  const [harness, ...rest] = (model ?? "").split("/");
  const id = rest.join("/");
  const entry = catalog?.find((e) => e.name === harness);
  const info = entry?.models.find((m) => m.id === id);
  return info?.options.find((option) => option.id === "effort");
};

export interface ComposerProps {
  readonly catalog: ReadonlyArray<CatalogEntry> | undefined;
  readonly settings: Settings;
  readonly onSettings: (settings: Settings) => void;
  readonly workspace?:
    | {
        readonly value: WorkspaceMode;
        readonly git: boolean;
        readonly onChange: (mode: WorkspaceMode) => void;
      }
    | undefined;
  /** The run a message would steer, while one is going. */
  readonly running: boolean;
  readonly onSubmit: (text: string, how: "send" | "steer" | "queue") => Promise<void>;
  readonly onInterrupt: () => void;
  readonly placeholder: string;
  readonly draftKey: string;
}

const drafts = new Map<string, string>();

export const Composer = (props: ComposerProps) => {
  const { catalog, settings, onSettings, running } = props;
  const [text, setText] = useState(() => drafts.get(props.draftKey) ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const area = useRef<HTMLTextAreaElement>(null);

  // Remounted for each thread (its `key`): the draft is read once, then focused.
  useEffect(() => {
    area.current?.focus();
  }, []);

  useEffect(() => {
    const element = area.current;
    if (element !== null) {
      element.style.height = "0px";
      element.style.height = `${Math.min(240, element.scrollHeight)}px`;
    }
  }, [text]);

  const harness = catalog?.find((entry) => entry.name === harnessOf(settings.model));
  const efforts = effortsOf(catalog, settings.model);
  const modelLabel = (() => {
    if (settings.model === undefined) {
      return catalog === undefined ? "Checking harnesses…" : "No harness available";
    }
    const [name, ...rest] = settings.model.split("/");
    const id = rest.join("/");
    const entry = catalog?.find((e) => e.name === name);
    const model = entry?.models.find((m) => m.id === id);
    return `${entry?.label === "Scripted" ? "Fake" : (entry?.label ?? name)} · ${model?.label ?? (id || "Default")}`;
  })();

  const submit = async (how: "send" | "steer" | "queue") => {
    const message = text.trim();
    if (message === "" || sending) {
      return;
    }
    setSending(true);
    setError(undefined);
    try {
      await props.onSubmit(message, how);
      drafts.delete(props.draftKey);
      setText("");
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : String(error_));
    } finally {
      setSending(false);
      area.current?.focus();
    }
  };

  const modelOptions = (catalog ?? []).flatMap((entry) => {
    const group = entry.name === "fake" ? "Fake (scripted, no login)" : entry.label;
    const detail = entry.available ? undefined : (entry.unavailable?.message ?? "Unavailable");
    if (entry.models.length === 0) {
      return [
        { value: entry.name, label: "Default model", group, detail, disabled: !entry.available },
      ];
    }
    return entry.models.map((model) => ({
      value: `${entry.name}/${model.id}`,
      label: model.label,
      group,
      detail: detail ?? model.description,
      disabled: !entry.available,
    }));
  });

  const mode = MODES.find((m) => m.value === settings.mode);
  const delegateOff = settings.mode === "read";

  return (
    <div className="composer">
      {error === undefined ? null : <div className="composer-error">{error}</div>}
      <textarea
        ref={area}
        value={text}
        rows={1}
        placeholder={props.placeholder}
        onChange={(event) => {
          setText(event.target.value);
          drafts.set(props.draftKey, event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit(running ? (event.metaKey || event.ctrlKey ? "queue" : "steer") : "send");
          }
          if (event.key === "Escape" && running) {
            event.preventDefault();
            props.onInterrupt();
          }
        }}
      />
      <div className="composer-bar">
        <Menu
          value={settings.model}
          label={modelLabel}
          title="Harness and model, from Nest's catalog"
          options={modelOptions}
          onChange={(model) => {
            const next = effortsOf(catalog, model);
            const { effort: _effort, ...rest } = settings;
            const nextHarness = catalog?.find((e) => e.name === harnessOf(model));
            onSettings({
              ...rest,
              model,
              ...(next?.default === undefined ? {} : { effort: next.default }),
              ...(holds(nextHarness, settings.mode).held ? {} : { mode: "auto" }),
            });
          }}
        />
        {efforts === undefined ? null : (
          <Menu
            value={settings.effort ?? efforts.default}
            label={
              efforts.values.find((v) => v.id === (settings.effort ?? efforts.default))?.label ??
              "Effort"
            }
            title="Effort"
            options={efforts.values.map((value) => ({ value: value.id, label: value.label }))}
            onChange={(effort) => onSettings({ ...settings, effort })}
          />
        )}
        <Menu
          value={settings.mode}
          label={mode?.label ?? settings.mode}
          title="What the agent may do"
          options={MODES.map((m) => {
            const held = holds(harness, m.value);
            return {
              value: m.value,
              label: m.label,
              detail: held.held
                ? m.detail
                : (held.note ?? `${harness?.label ?? "This harness"} cannot hold it`),
              disabled: !held.held,
            };
          })}
          onChange={(value) => onSettings({ ...settings, mode: value })}
        />
        {props.workspace === undefined ? null : (
          <Menu
            value={props.workspace.value}
            label={props.workspace.value === "worktree" ? "New worktree" : "Local"}
            title="Where the thread works"
            options={[
              { value: "local" as const, label: "Local", detail: "In the project's own checkout" },
              {
                value: "worktree" as const,
                label: "New worktree",
                detail: props.workspace.git
                  ? "A git worktree of the thread's own"
                  : "Not a git checkout",
                disabled: !props.workspace.git,
              },
            ]}
            onChange={props.workspace.onChange}
          />
        )}
        <button
          type="button"
          className={`chip toggle${settings.delegate && !delegateOff ? " on" : ""}`}
          disabled={delegateOff}
          title={
            delegateOff
              ? "A read-only run cannot start child threads"
              : "Let the agent start child threads (Nest's orchestration toolkit)"
          }
          onClick={() => onSettings({ ...settings, delegate: !settings.delegate })}
        >
          Delegate
        </button>
        <span className="spacer" />
        {running ? (
          <>
            <small className="hint">
              {text.trim() === "" ? "Esc to stop" : "↵ steer · ⌘↵ queue"}
            </small>
            {text.trim() === "" ? null : (
              <button
                type="button"
                className="send"
                title="Steer the running turn"
                disabled={sending}
                onClick={() => void submit("steer")}
              >
                {Icon.up}
              </button>
            )}
            <button
              type="button"
              className="send stop"
              title="Stop (Esc)"
              onClick={props.onInterrupt}
            >
              {Icon.stop}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="send"
            title="Send (↵)"
            disabled={sending || text.trim() === "" || settings.model === undefined}
            onClick={() => void submit("send")}
          >
            {Icon.up}
          </button>
        )}
      </div>
    </div>
  );
};
