// Adding an ACP agent, as t3code does: search the official ACP registry and pick one, or give a
// local command. Perch saves it and makes a new Nest with it among the harnesses.
import { ArrowLeft, Check, SquareTerminal } from "lucide-react";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { BUILT_IN } from "../../shared/api.ts";
import type { RegistryAgent } from "../../shared/api.ts";
import { api } from "./lib/api.ts";
import { fail, refreshCatalog, toast, useStore } from "./lib/store.ts";
import { HarnessIcon } from "./ModelPicker.tsx";

const Key = ({ children }: { readonly children: ReactNode }) => <kbd>{children}</kbd>;

/** An icon from a URL, drawn in the text's colour: the registry's are single-colour SVGs. */
export const MaskIcon = ({ url, size }: { readonly url: string; readonly size: number }) => (
  <span
    className="mask-icon"
    style={{
      width: size,
      height: size,
      maskImage: `url("${url}")`,
      WebkitMaskImage: `url("${url}")`,
    }}
  />
);

const VIA: Record<NonNullable<RegistryAgent["via"]>, string> = {
  npx: "npx",
  uvx: "uvx",
  binary: "download",
};

const LOCAL = "local";

/** A removed built-in harness, offered back. */
interface BuiltIn {
  readonly builtin: string;
  readonly label: string;
}

type Row = RegistryAgent | BuiltIn | typeof LOCAL;

export const AddAgent = ({ onClose }: { readonly onClose: () => void }) => {
  const [registry, setRegistry] = useState<ReadonlyArray<RegistryAgent> | undefined>();
  const [failed, setFailed] = useState<string | undefined>();
  const [mode, setMode] = useState<"list" | "local">("list");
  const [value, setValue] = useState("");
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState<string | undefined>();

  useEffect(() => {
    void api
      .registry()
      .then(setRegistry)
      .catch((error: unknown) =>
        setFailed(error instanceof Error ? error.message : "The registry did not answer."),
      );
  }, []);

  const needle = value.trim().toLowerCase();
  const matching = (registry ?? []).filter(
    (agent) =>
      needle === "" ||
      `${agent.name} ${agent.id} ${agent.description ?? ""}`.toLowerCase().includes(needle),
  );
  // The built-ins removed in Settings come back from here too, before the registry.
  const removed = useStore((state) => state.removedHarnesses).flatMap((name) => {
    const label = BUILT_IN[name] ?? name;
    return needle === "" || `${label} ${name}`.toLowerCase().includes(needle)
      ? [{ builtin: name, label }]
      : [];
  });
  const rows: ReadonlyArray<Row> = [LOCAL, ...removed, ...matching];

  const added = (label: string) => {
    toast(`Added ${label}`);
    void refreshCatalog(true).catch(fail);
    onClose();
  };

  const pick = (row: Row | undefined) => {
    if (row === undefined || busy !== undefined) {
      return;
    }
    if (row === LOCAL) {
      setMode("local");
      setValue("");
      return;
    }
    if ("builtin" in row) {
      setBusy(`Adding ${row.label}…`);
      void api
        .restoreHarness(row.builtin)
        .then(() => added(row.label))
        .catch((error: unknown) => {
          setBusy(undefined);
          fail(error);
        });
      return;
    }
    if (row.added || row.via === undefined) {
      return;
    }
    setBusy(row.via === "binary" ? `Downloading ${row.name}…` : `Adding ${row.name}…`);
    void api
      .addAgent({ registry: row.id })
      .then((agent) => added(agent.label))
      .catch((error: unknown) => {
        setBusy(undefined);
        fail(error);
      });
  };

  const addLocal = () => {
    const [command, ...args] = value.trim().split(/\s+/);
    if (command === undefined || command === "" || busy !== undefined) {
      return;
    }
    const label = command.split("/").at(-1) ?? command;
    setBusy(`Adding ${label}…`);
    void api
      .addAgent({ label, command, args })
      .then((agent) => added(agent.label))
      .catch((error: unknown) => {
        setBusy(undefined);
        fail(error);
      });
  };

  const back = () => {
    setMode("list");
    setValue("");
    setActive(0);
  };

  const onKey = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (mode === "list" && event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => Math.min(rows.length - 1, index + 1));
    } else if (mode === "list" && event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => Math.max(0, index - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (mode === "list") {
        pick(rows[active]);
      } else {
        addLocal();
      }
    } else if (event.key === "Backspace" && mode === "local" && value === "") {
      event.preventDefault();
      back();
    }
  };

  return createPortal(
    <div
      className="scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="sheet" role="dialog" aria-label="Add an agent" onKeyDown={onKey}>
        <div className="sheet-input">
          <button
            type="button"
            className="icon-button"
            title={mode === "list" ? "Close" : "Back"}
            onClick={mode === "list" ? onClose : back}
          >
            <ArrowLeft size={16} />
          </button>
          <input
            key={mode}
            autoFocus
            placeholder={
              mode === "list" ? "Search the ACP registry…" : "The command, as in: opencode acp"
            }
            value={value}
            disabled={busy !== undefined}
            onChange={(event) => {
              setValue(event.target.value);
              setActive(0);
            }}
          />
          {busy === undefined ? null : <span className="spinner" />}
        </div>
        {mode === "list" ? (
          <div className="sheet-body sheet-scroll">
            {rows.map((row, index) =>
              row === LOCAL ? (
                <button
                  key={LOCAL}
                  type="button"
                  className="sheet-row"
                  data-active={index === active}
                  onMouseMove={() => setActive(index)}
                  onClick={() => pick(row)}
                >
                  <SquareTerminal size={16} />
                  <span className="sheet-row-label">Local command</span>
                  <span className="sheet-row-detail">Any agent that speaks ACP on this Mac</span>
                </button>
              ) : "builtin" in row ? (
                <button
                  key={row.builtin}
                  type="button"
                  className="sheet-row"
                  data-active={index === active}
                  onMouseMove={() => setActive(index)}
                  onClick={() => pick(row)}
                >
                  <HarnessIcon harness={row.builtin} size={16} />
                  <span className="sheet-row-label">{row.label}</span>
                  <span className="sheet-row-detail">Built in, removed</span>
                  <span className="picker-note">add back</span>
                </button>
              ) : (
                <button
                  key={row.id}
                  type="button"
                  className={`sheet-row${row.via === undefined ? " off" : ""}`}
                  data-active={index === active}
                  title={row.description}
                  onMouseMove={() => setActive(index)}
                  onClick={() => pick(row)}
                >
                  {row.icon === undefined ? (
                    <SquareTerminal size={16} />
                  ) : (
                    <MaskIcon url={row.icon} size={16} />
                  )}
                  <span className="sheet-row-label">{row.name}</span>
                  <span className="sheet-row-detail">{row.description}</span>
                  {row.added ? (
                    <Check size={14} className="picker-check" />
                  ) : (
                    <span className="picker-note">
                      {row.via === undefined ? "not for this Mac" : VIA[row.via]}
                    </span>
                  )}
                </button>
              ),
            )}
            {registry === undefined ? (
              <div className="picker-empty">{failed ?? "Reading the ACP registry…"}</div>
            ) : null}
          </div>
        ) : (
          <div className="sheet-body">
            <div className="sheet-label">Local command</div>
            <div className="sheet-where">
              Nest starts it in each thread’s workspace and speaks ACP over its stdin and stdout.
            </div>
          </div>
        )}
        <div className="sheet-foot">
          {busy === undefined ? (
            <>
              <span>
                <Key>Enter</Key> {mode === "list" ? "Add" : "Add agent"}
              </span>
              {mode === "local" ? (
                <span>
                  <Key>Backspace</Key> Back
                </span>
              ) : null}
            </>
          ) : (
            <span>{busy}</span>
          )}
          <span>
            <Key>Esc</Key> Close
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
};
