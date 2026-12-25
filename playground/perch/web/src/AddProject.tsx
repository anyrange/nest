// Adding a project, as T3 does: pick a source (a new repository by name, a folder on disk, a Git
// URL, a GitHub repository), then say which, on one small sheet with the keys at its foot.
import { ArrowLeft, FolderGit2, FolderPlus, Link2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { cloneName } from "../../shared/api.ts";
import { addFolder, addProject } from "./actions.ts";
import { api } from "./lib/api.ts";
import { machine } from "./lib/persist.ts";
import { setState } from "./lib/store.ts";

/** GitHub's mark: Lucide has no brands. */
const GitHub = () => (
  <svg width={16} height={16} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2 0 1.9 1.2 1.9 1.2 1 1.8 2.8 1.3 3.5 1 0-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.3-3.1-.2-.4-.6-1.6 0-3.2 0 0 1-.3 3.4 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.6.2 2.8 0 3.2.9.8 1.3 1.9 1.3 3.2 0 4.6-2.8 5.6-5.5 5.9.5.4.9 1 .9 2.2v3.3c0 .3.1.7.8.6A12 12 0 0 0 12 .3" />
  </svg>
);

type Source = "create" | "folder" | "url" | "github";

const SOURCES: ReadonlyArray<{
  readonly key: Source;
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail: string;
}> = [
  {
    key: "create",
    icon: <FolderGit2 size={16} />,
    label: "New project",
    detail: "Start a new Git repository from a name",
  },
  {
    key: "folder",
    icon: <FolderPlus size={16} />,
    label: machine === undefined ? "Local folder" : "Folder",
    detail: machine === undefined ? "Browse a folder on disk" : `A folder on ${machine.name}`,
  },
  { key: "url", icon: <Link2 size={16} />, label: "Git URL", detail: "Clone from a remote URL" },
  {
    key: "github",
    icon: <GitHub />,
    label: "GitHub repository",
    detail: "Clone GitHub owner/repo",
  },
];

const ASK: Record<Source, { readonly placeholder: string; readonly verb: string }> = {
  folder: { placeholder: "~/code/app", verb: "Add" },
  create: { placeholder: "Project name", verb: "Create" },
  url: { placeholder: "https://… or git@…", verb: "Clone" },
  github: { placeholder: "owner/repo", verb: "Clone" },
};

/** The system's own dialog shows this machine's folders alone. */
const bridge = machine === undefined ? window.perch : undefined;

const close = () => setState({ adding: false });

export const AddProject = () => {
  const [source, setSource] = useState<Source | undefined>();
  const [active, setActive] = useState(0);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [parent, setParent] = useState<string | undefined>();

  useEffect(() => {
    let live = true;
    void api.places().then(
      (places) => {
        if (live) {
          setParent(places.parent);
        }
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);

  const pick = (key: Source) => {
    if (key === "folder" && bridge !== undefined) {
      close();
      void addFolder();
      return;
    }
    setSource(key);
    setValue("");
  };

  const back = () => {
    setSource(undefined);
    setValue("");
  };

  const submit = async () => {
    const given = value.trim();
    if (source === undefined || given === "" || busy) {
      return;
    }
    setBusy(true);
    const project = await addProject(
      source === "folder"
        ? { path: given }
        : source === "create"
          ? { create: given, ...(parent === undefined ? {} : { parent }) }
          : { clone: given, ...(parent === undefined ? {} : { parent }) },
    );
    setBusy(false);
    if (project !== undefined) {
      close();
    }
  };

  const sources = SOURCES.filter(
    (each) =>
      value.trim() === "" ||
      `${each.label} ${each.detail}`.toLowerCase().includes(value.trim().toLowerCase()),
  );

  const onKey = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (source === undefined && event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => (index + 1) % Math.max(1, sources.length));
    } else if (source === undefined && event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => (index - 1 + sources.length) % Math.max(1, sources.length));
    } else if (event.target !== event.currentTarget.querySelector("input")) {
      // A button's own key.
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (source === undefined) {
        const chosen = sources[active];
        if (chosen !== undefined) {
          pick(chosen.key);
        }
      } else {
        void submit();
      }
    } else if (event.key === "Backspace" && source !== undefined && value === "") {
      event.preventDefault();
      back();
    }
  };

  const named = source === undefined ? undefined : SOURCES.find((each) => each.key === source);
  const where =
    source === undefined || source === "folder" || parent === undefined
      ? undefined
      : source === "create"
        ? `${parent}/${value.trim() || "…"}`
        : `${parent}/${cloneName(value.trim()) || "…"}`;

  return createPortal(
    <div
      className="scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          close();
        }
      }}
    >
      <div className="sheet" role="dialog" aria-label="Add a project" onKeyDown={onKey}>
        <div className="sheet-input">
          <button
            type="button"
            className="icon-button"
            title={source === undefined ? "Close" : "Back"}
            onClick={source === undefined ? close : back}
          >
            <ArrowLeft size={16} />
          </button>
          <input
            key={source ?? "sources"}
            autoFocus
            placeholder={source === undefined ? "Search…" : ASK[source].placeholder}
            value={value}
            disabled={busy}
            onChange={(event) => {
              setValue(event.target.value);
              setActive(0);
            }}
          />
          {busy ? <span className="spinner" /> : null}
        </div>
        {source === undefined ? (
          <div className="sheet-body">
            <div className="sheet-label">Sources</div>
            {sources.map((each, index) => (
              <button
                key={each.key}
                type="button"
                className="sheet-row"
                data-active={index === active}
                onMouseMove={() => setActive(index)}
                onClick={() => pick(each.key)}
              >
                {each.icon}
                <span className="sheet-row-label">{each.label}</span>
                <span className="sheet-row-detail">{each.detail}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="sheet-body">
            <div className="sheet-label">{named?.label}</div>
            <div className="sheet-where">
              {where === undefined ? null : (
                <>
                  <span>{ASK[source].verb}s</span> <code>{where}</code>
                </>
              )}
              {bridge === undefined || source === "folder" ? null : (
                <button
                  type="button"
                  className="link-button"
                  onClick={() =>
                    void bridge.pickFolder().then((picked) => {
                      if (picked !== undefined) {
                        setParent(picked);
                      }
                    })
                  }
                >
                  Change folder
                </button>
              )}
            </div>
          </div>
        )}
        <div className="sheet-foot">
          {source === undefined ? (
            <>
              <span>
                <kbd>↑</kbd>
                <kbd>↓</kbd> Navigate
              </span>
              <span>
                <kbd>Enter</kbd> Select
              </span>
            </>
          ) : (
            <>
              <span>
                <kbd>Enter</kbd> {ASK[source].verb}
              </span>
              <span>
                <kbd>Backspace</kbd> Back
              </span>
            </>
          )}
          <span>
            <kbd>Esc</kbd> Close
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
};
