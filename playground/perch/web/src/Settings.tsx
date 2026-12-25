// Settings, as a dialog over the window, as t3code has it: sections in a rail (search, groups),
// the open one beside it. The providers are nestcn's screen over Nest's page of them; the access each
// holds is from the catalog, and its plan's usage has a section of its own.
import {
  Bot,
  Gauge,
  LogIn,
  FolderOpen,
  Info,
  RefreshCw,
  Monitor,
  MoreHorizontal,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { ProvidersSettings } from "@/components/blocks/providers-settings";

import { addProjectFlow, removeProject } from "./actions.ts";
import { api } from "./lib/api.ts";
import type { CatalogEntry, Usage } from "./lib/api.ts";
import {
  changeProviders,
  closeSettings,
  fail,
  go,
  openSettings,
  refreshCatalog,
  toast,
  useStore,
} from "./lib/store.ts";
import { machine } from "./lib/persist.ts";
import { Login } from "./Login.tsx";
import { Machines } from "./Machines.tsx";
import { HarnessIcon } from "./ModelPicker.tsx";
import { ProjectIcon } from "./Picker.tsx";
import { MenuButton } from "./ui.tsx";

interface Section {
  readonly id: string;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly group: number;
  readonly words: string;
}

const GROUPS = ["", "Agents", "Code", "More"];

const SECTIONS: readonly [Section, ...ReadonlyArray<Section>] = [
  {
    id: "providers",
    label: "Providers",
    icon: Bot,
    group: 0,
    words:
      "models harness claude codex antigravity pi acp agent registry add sign in account version update default model reasoning effort new thread",
  },
  {
    id: "permissions",
    label: "Permissions",
    icon: ShieldCheck,
    group: 1,
    words: "access sandbox approvals network read workspace full",
  },
  { id: "usage", label: "Usage", icon: Gauge, group: 1, words: "plan limits session weekly" },
  {
    id: "projects",
    label: "Projects",
    icon: FolderOpen,
    group: 2,
    words: "folders repositories add remove",
  },
  {
    id: "machines",
    label: "Machines",
    icon: Monitor,
    group: 3,
    words: "ssh server remote host box add update remove",
  },
  { id: "about", label: "About", icon: Info, group: 3, words: "data store sqlite" },
];

/** The sections that show nothing of the harnesses. */
const CATALOG_FREE = new Set(["projects", "machines", "about"]);

const NUMBERS: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  five: "5",
  seven: "7",
  thirty: "30",
};

/** A usage window's id as words, where its harness gives no label: `five_hour` is "5-hour". */
const windowLabel = (id: string) => {
  const words = id.split(/[_-]/).map((word) => NUMBERS[word] ?? word);
  const [count, unit, ...rest] = words;
  if (count !== undefined && unit !== undefined && /^\d+$/.test(count)) {
    return [`${count}-${unit}`, ...rest].join(" ");
  }
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** When a window resets: the time today, else the day and time. */
const resetLabel = (at: string) => {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return date.getTime() - Date.now() < 20 * 3600 * 1000
    ? time
    : `${date.toLocaleDateString([], { weekday: "short" })} ${time}`;
};

/** The catalog's access rows folded to one per level: how it is held, with what approvals. */
const levelsOf = (entry: CatalogEntry) => {
  const levels = [...new Set(entry.access.map((row) => row.level))];
  return levels.map((level) => {
    const rows = entry.access.filter((row) => row.level === level);
    const held = rows.filter((row) => row.held);
    const networks = new Set(held.map((row) => row.network));
    return {
      level,
      note: (held[0] ?? rows[0])?.note,
      by: [...new Set(held.flatMap((row) => (row.by === undefined ? [] : [row.by])))],
      approvals: [...new Set(held.map((row) => row.permissions))],
      network: networks.size > 1 ? "on or off" : networks.has(true) ? "on" : "off",
    };
  });
};

// --- pieces ------------------------------------------------------------------------------------

export const Card = ({
  title,
  head,
  children,
}: {
  readonly title?: string;
  readonly head?: ReactNode;
  readonly children: ReactNode;
}) => (
  <section className="set-block">
    {title === undefined ? null : <h2 className="set-title">{title}</h2>}
    <div className="set-card">
      {head === undefined ? null : <div className="set-card-head">{head}</div>}
      {children}
    </div>
  </section>
);

export const Row = ({
  label,
  detail,
  children,
}: {
  readonly label: ReactNode;
  readonly detail?: ReactNode;
  readonly children?: ReactNode;
}) => (
  <div className="set-row">
    <div className="set-row-text">
      <span>{label}</span>
      {detail === undefined ? null : <small>{detail}</small>}
    </div>
    {children}
  </div>
);

// --- sections ----------------------------------------------------------------------------------

const Providers = () => {
  const page = useStore((state) => state.providers);
  return page === undefined ? null : (
    <ProvidersSettings
      {...page}
      onBrowse={api.agents}
      onChange={(change) =>
        // Here, the browser that opens is on Nest's own machine: no code has to be copied back.
        changeProviders(
          change.type === "sign-in" && machine === undefined
            ? { ...change, browser: "local" }
            : change,
        )
      }
    />
  );
};

const Permissions = () => {
  const catalog = useStore((state) => state.catalog);
  return (catalog ?? []).map((entry) => (
    <Card
      key={entry.name}
      head={
        <>
          <HarnessIcon harness={entry.name} />
          <b>{entry.label}</b>
        </>
      }
    >
      {levelsOf(entry).map((level) => (
        <Row
          key={level.level}
          label={<span className="set-cap">{level.level.replaceAll("-", " ")}</span>}
          detail={level.note}
        >
          {level.by.length === 0 ? (
            <span className="set-pill">Not held</span>
          ) : (
            <>
              <span className="set-dim">
                {level.approvals.join(" or ")} · network {level.network}
              </span>
              {level.by.map((by) => (
                <span key={by} className="set-pill good">
                  {by}
                </span>
              ))}
            </>
          )}
        </Row>
      ))}
    </Card>
  ));
};

const UsageCard = ({
  entry,
  checks,
}: {
  readonly entry: CatalogEntry;
  /** Read again each time this changes. */
  readonly checks: number;
}) => {
  const [usage, setUsage] = useState<Usage | undefined>();
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    if (!entry.available) {
      return;
    }
    let isLast = true;
    void api.planUsage(entry.name).then(
      (read) => {
        if (isLast) {
          setUsage(read);
          setError(undefined);
        }
      },
      (error_: unknown) => {
        if (isLast) {
          setError(error_ instanceof Error ? error_.message : String(error_));
        }
      },
    );
    return () => {
      isLast = false;
    };
  }, [entry.name, entry.available, checks]);
  const why =
    error ?? (usage?.available === false ? usage.message : undefined) ?? "No plan usage to show";
  return (
    <Card
      head={
        <>
          <HarnessIcon harness={entry.name} />
          <b>{entry.label}</b>
        </>
      }
    >
      {error !== undefined || usage?.available !== true || usage.windows.length === 0 ? (
        <Row label={<span className="set-dim">{why}</span>} />
      ) : (
        usage.windows.map((window) => (
          <Row
            key={window.id}
            label={window.label ?? windowLabel(window.id)}
            detail={
              window.resetsAt === undefined ? undefined : `Resets ${resetLabel(window.resetsAt)}`
            }
          >
            <span className="set-meter">
              <span
                style={{
                  width: `${Math.min(100, window.usedPercent)}%`,
                  background: window.usedPercent > 85 ? "var(--remove)" : undefined,
                }}
              />
            </span>
            <span className="set-dim set-figure">{Math.round(window.usedPercent)}%</span>
          </Row>
        ))
      )}
    </Card>
  );
};

const Projects = () => {
  const projects = useStore((state) => state.projects);
  return (
    <Card
      head={
        <>
          <b>Projects</b>
          <span className="set-status">{projects.length}</span>
          <span className="grow" />
          <button type="button" className="set-select" onClick={addProjectFlow}>
            Add project
          </button>
        </>
      }
    >
      {projects.map((project) => (
        <Row
          key={project.id}
          label={
            <span className="set-inline">
              <ProjectIcon project={project} size={15} />
              {project.name}
            </span>
          }
          detail={project.path}
        >
          <MenuButton
            className="icon-button"
            title="More"
            align="end"
            width={200}
            label={<MoreHorizontal size={15} />}
            entries={() => [
              {
                key: "open",
                label: "New thread here",
                onSelect: () => {
                  closeSettings();
                  go({ kind: "home", project: project.id });
                },
              },
              { separator: true },
              {
                key: "remove",
                label: "Remove from Perch",
                danger: true,
                onSelect: () => void removeProject(project.id),
              },
            ]}
          />
        </Row>
      ))}
    </Card>
  );
};

const About = () => {
  const boot = useStore((state) => state.boot);
  return (
    <Card title="Perch">
      {machine === undefined ? null : (
        <Row label="Machine">
          <span className="set-dim">{machine.name}</span>
        </Row>
      )}
      <Row label="Data">
        <code className="set-dim">{boot?.dataDir}</code>
      </Row>
      <Row label="Store">
        <span className="set-dim">Nest, on SQLite</span>
      </Row>
    </Card>
  );
};

// --- the window --------------------------------------------------------------------------------

export const Settings = ({ section: open }: { readonly section: string }) => {
  const catalog = useStore((state) => state.catalog);
  const [query, setQuery] = useState("");
  const [login, setLogin] = useState(false);
  const [checks, setChecks] = useState(0);
  const recheck = () =>
    void refreshCatalog(true)
      .then(() => {
        setChecks((was) => was + 1);
        toast("Checked every harness again");
      })
      .catch(fail);
  const search = useRef<HTMLInputElement>(null);
  const section = SECTIONS.find((each) => each.id === open) ?? SECTIONS[0];

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A dialog or a picker over this one has taken it.
      if (event.defaultPrevented) {
        return;
      }
      const typing =
        document.activeElement?.tagName === "INPUT" ||
        document.activeElement?.tagName === "TEXTAREA";
      if (event.key === "Escape" && !typing && document.querySelector(".sheet") === null) {
        event.preventDefault();
        closeSettings();
      } else if (event.key === "/" && !typing) {
        event.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const needle = query.trim().toLowerCase();
  const shown = SECTIONS.filter(
    (each) => needle === "" || `${each.label} ${each.words}`.toLowerCase().includes(needle),
  );

  return (
    <div
      className="settings-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeSettings();
        }
      }}
    >
      {login ? <Login onClose={() => setLogin(false)} /> : null}
      <div className="settings-dialog" role="dialog" aria-modal="true" aria-label="Settings">
        <nav className="settings-nav">
          <label className="settings-search">
            <Search size={15} />
            <input
              ref={search}
              value={query}
              placeholder="Search"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                const first = shown[0];
                if (event.key === "Enter" && first !== undefined) {
                  openSettings(first.id);
                } else if (event.key === "Escape") {
                  if (query === "") {
                    closeSettings();
                  } else {
                    setQuery("");
                  }
                }
              }}
            />
            <kbd>/</kbd>
          </label>
          <div className="settings-groups">
            {GROUPS.map((group, index) => {
              const items = shown.filter((each) => each.group === index);
              return items.length === 0 ? null : (
                <div key={group} className="settings-group">
                  {group === "" ? null : <div className="settings-group-label">{group}</div>}
                  {items.map((each) => (
                    <button
                      key={each.id}
                      type="button"
                      className="settings-tab"
                      aria-current={each.id === section.id}
                      onClick={() => openSettings(each.id)}
                    >
                      <each.icon size={15} />
                      {each.label}
                    </button>
                  ))}
                </div>
              );
            })}
            {shown.length === 0 ? <div className="settings-none">No setting matches.</div> : null}
          </div>
          <button type="button" className="settings-login" onClick={() => setLogin(true)}>
            <LogIn size={15} />
            Log in
          </button>
        </nav>
        <section className="settings-pane">
          <div className="settings-head">
            <span className="settings-crumb">Settings</span>
            <span className="settings-slash">/</span>
            <span>{section.label}</span>
            <span className="grow" />
            {section.group === 1 ? (
              <button type="button" className="settings-action" onClick={recheck}>
                <RefreshCw size={13} />
                Check again
              </button>
            ) : null}
            <button
              type="button"
              className="icon-button"
              title="Close (Esc)"
              onClick={closeSettings}
            >
              <X size={16} />
            </button>
          </div>
          <div className="settings-body">
            <div className="settings-inner">
              {catalog === undefined && !CATALOG_FREE.has(section.id) ? (
                <span className="spinner" />
              ) : section.id === "providers" ? (
                <Providers />
              ) : section.id === "permissions" ? (
                <Permissions />
              ) : section.id === "usage" ? (
                (catalog ?? []).map((entry) => (
                  <UsageCard key={entry.name} entry={entry} checks={checks} />
                ))
              ) : section.id === "projects" ? (
                <Projects />
              ) : section.id === "machines" ? (
                <Machines />
              ) : (
                <About />
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
