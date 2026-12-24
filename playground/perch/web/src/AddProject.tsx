// Adding a project, as T3 does: pick a source (a new repository by name, a folder on disk, a Git
// URL, a GitHub repository), then say which, on one small sheet with the keys at its foot.
import { ArrowLeft, FolderGit2, FolderPlus, Github, Link2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { addFolder, addProject } from "./actions.ts";
import { api } from "./lib/api.ts";
import { machine } from "./lib/persist.ts";
import { setState } from "./lib/store.ts";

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
    icon: <Github size={16} />,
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

const Key = ({ children }: { readonly children: ReactNode }) => <kbd>{children}</kbd>;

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
      source !== undefined ||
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
        : `${parent}/${
            value
              .trim()
              .replace(/\/+$/, "")
              .split(/[/:]/)
              .at(-1)
              ?.replace(/\.git$/, "") || "…"
          }`;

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
                <Key>↑</Key>
                <Key>↓</Key> Navigate
              </span>
              <span>
                <Key>Enter</Key> Select
              </span>
            </>
          ) : (
            <>
              <span>
                <Key>Enter</Key> {ASK[source].verb}
              </span>
              <span>
                <Key>Backspace</Key> Back
              </span>
            </>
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
