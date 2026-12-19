// Settings, as a dialog over the window, as t3code has it: sections in a rail (search, groups),
// the open one beside it as grouped cards. What it shows comes from Nest's catalog: each harness,
// whether it is installed and signed in, its models, its plan's usage and the access it holds;
// and the default model, which Nest keeps in its store.
import {
  Bot,
  Check,
  Gauge,
  LogIn,
  Plus,
  FolderOpen,
  Info,
  RefreshCw,
  MoreHorizontal,
  Search,
  Settings2,
  ShieldCheck,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { addProjectFlow, removeProject } from "./actions.ts";
import { AddAgent } from "./AddAgent.tsx";
import { api } from "./lib/api.ts";
import type { CatalogEntry, Usage } from "./lib/api.ts";
import type { CustomAgent } from "../../shared/api.ts";
import { harnessLabel, modelsOf, startingModel } from "./lib/model.ts";
import {
  closeSettings,
  fail,
  go,
  openSettings,
  refreshCatalog,
  setState,
  toast,
  useStore,
} from "./lib/store.ts";
import { Login } from "./Login.tsx";
import { HarnessIcon, ModelPicker } from "./ModelPicker.tsx";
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

const SECTIONS: ReadonlyArray<Section> = [
  {
    id: "general",
    label: "General",
    icon: Settings2,
    group: 0,
    words: "default model reasoning effort new thread",
  },
  {
    id: "models",
    label: "Models",
    icon: Bot,
    group: 1,
    words: "harness provider claude codex pi acp agent registry add signed in version",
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
  { id: "about", label: "About", icon: Info, group: 3, words: "version data store sqlite" },
];

const GENERAL: Section = SECTIONS[0] ?? {
  id: "general",
  label: "General",
  icon: Settings2,
  group: 0,
  words: "",
};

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

const authWords = (entry: CatalogEntry) =>
  !entry.installed
    ? "Not installed"
    : entry.auth === "signed_in"
      ? "Signed in"
      : entry.auth === "signed_out"
        ? "Signed out"
        : "Installed";

const pickDefault = (model: string, effort: string | undefined, label?: string) =>
  void api
    .setDefaultModel(model, effort)
    .then(() => refreshCatalog())
    .then(() => (label === undefined ? undefined : toast(`New threads start on ${label}`)))
    .catch(fail);

const toggleModel = (id: string, shown: boolean) =>
  setState((state) => {
    const { [id]: _was, ...rest } = state.hiddenModels;
    return { hiddenModels: shown ? rest : { ...rest, [id]: true } };
  });

const recheck = () =>
  void refreshCatalog(true)
    .then(() => toast("Checked every harness again"))
    .catch(fail);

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

const Card = ({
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

const Row = ({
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

const Checkbox = ({
  checked,
  label,
  onChange,
}: {
  readonly checked: boolean;
  readonly label: string;
  readonly onChange: (checked: boolean) => void;
}) => (
  <button
    type="button"
    role="checkbox"
    aria-checked={checked}
    aria-label={label}
    className="set-check"
    onClick={() => onChange(!checked)}
  >
    {checked ? <Check size={12} strokeWidth={2.6} /> : null}
  </button>
);

// --- sections ----------------------------------------------------------------------------------

const General = () => {
  const catalog = useStore((state) => state.catalog);
  const saved = useStore((state) => state.defaultModel);
  const models = modelsOf(catalog);
  const current = models.find((model) => model.id === saved?.model);
  const starting = startingModel(catalog, saved);
  return (
    <Card title="New threads">
      <Row
        label="Default model"
        detail="What a new thread starts on, and how hard it thinks. Nest keeps it in its store."
      >
        <ModelPicker
          model={current?.id ?? starting.model}
          effort={current === undefined ? starting.effort : saved?.effort}
          onPick={(model, effort) =>
            pickDefault(model, effort, models.find((each) => each.id === model)?.label)
          }
        />
      </Row>
    </Card>
  );
};

/** The models a provider shows before "Show all". */
const FEW = 8;

const ModelRows = ({
  entry,
  models,
}: {
  readonly entry: CatalogEntry;
  readonly models: CatalogEntry["models"];
}) => {
  const hidden = useStore((state) => state.hiddenModels);
  return models.map((model) => {
    const id = `${entry.name}/${model.id}`;
    const efforts = model.options.find(
      (option) => option.role === "reasoning" || option.id === "effort",
    );
    return (
      <Row
        key={id}
        label={
          <>
            {model.label}
            {model.description === undefined ? null : (
              <span className="set-aside">{model.description}</span>
            )}
          </>
        }
      >
        {efforts === undefined ? null : (
          <span className="set-dim">{efforts.values.length} levels</span>
        )}
        <Checkbox
          checked={hidden[id] === undefined}
          label={`Show ${model.label} in the model picker`}
          onChange={(shown) => toggleModel(id, shown)}
        />
      </Row>
    );
  });
};

/** One harness, as a card: who it is, then its models, a few at a time. */
const HarnessModels = ({ entry }: { readonly entry: CatalogEntry }) => {
  const custom = useStore((state) => state.agents.find((agent) => agent.id === entry.name));
  const [all, setAll] = useState(false);
  // A long list (Pi's runs to hundreds) shows a few until "Show all".
  const shown = all ? entry.models : entry.models.slice(0, FEW);
  return (
    <Card head={<HarnessHead entry={entry} custom={custom} />}>
      {entry.unavailable === undefined ? null : (
        <Row label={<span className="set-dim">{entry.unavailable.message}</span>} />
      )}
      {entry.models.length === 0 ? (
        entry.unavailable === undefined ? (
          <Row label={<span className="set-dim">No models listed</span>} />
        ) : null
      ) : (
        <ModelRows entry={entry} models={shown} />
      )}
      {entry.models.length > FEW ? (
        <button type="button" className="set-more" onClick={() => setAll((was) => !was)}>
          {all ? "Show fewer" : `Show all ${entry.models.length}`}
        </button>
      ) : null}
    </Card>
  );
};

const removeAgent = (id: string, label: string) =>
  void api
    .removeAgent(id)
    .then(() => refreshCatalog(true))
    .then(() => toast(`Removed ${label}`))
    .catch(fail);

const HarnessHead = ({
  entry,
  custom,
}: {
  readonly entry: CatalogEntry;
  readonly custom?: CustomAgent | undefined;
}) => (
  <>
    <HarnessIcon harness={entry.name} size={16} />
    <b>{harnessLabel(entry)}</b>
    {entry.version === undefined ? null : (
      <code className="set-version">v{entry.version.replace(/^v/, "")}</code>
    )}
    <span className="grow" />
    <span className={`set-pill ${entry.available ? "good" : ""}`}>{authWords(entry)}</span>
    <MenuButton
      className="icon-button"
      title="More"
      align="end"
      width={260}
      label={<MoreHorizontal size={15} />}
      entries={() => [
        ...(custom === undefined
          ? []
          : [
              {
                key: "command",
                label: [custom.command, ...custom.args].join(" "),
                detail: custom.registryId === undefined ? "Local command" : "From the ACP registry",
                disabled: true,
                onSelect: () => {},
              },
              { separator: true as const },
            ]),
        {
          key: "remove",
          label: `Remove ${harnessLabel(entry)}`,
          detail: custom === undefined ? "Add it back from Add provider" : undefined,
          danger: true,
          onSelect: () => removeAgent(entry.name, harnessLabel(entry)),
        },
      ]}
    />
  </>
);

const Models = () => {
  const catalog = useStore((state) => state.catalog);
  return (catalog ?? []).map((entry) => <HarnessModels key={entry.name} entry={entry} />);
};

const Permissions = () => {
  const catalog = useStore((state) => state.catalog);
  return (catalog ?? []).map((entry) => (
    <Card
      key={entry.name}
      head={
        <>
          <HarnessIcon harness={entry.name} size={16} />
          <b>{harnessLabel(entry)}</b>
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

const UsageCard = ({ entry }: { readonly entry: CatalogEntry }) => {
  const [usage, setUsage] = useState<Usage | undefined>();
  useEffect(() => {
    if (!entry.available) {
      return;
    }
    void api
      .planUsage(entry.name)
      .then(setUsage)
      .catch(() => setUsage(undefined));
  }, [entry.name, entry.available]);
  return (
    <Card
      head={
        <>
          <HarnessIcon harness={entry.name} size={16} />
          <b>{harnessLabel(entry)}</b>
        </>
      }
    >
      {usage === undefined || !usage.available || usage.windows.length === 0 ? (
        <Row label={<span className="set-dim">No plan usage to show</span>} />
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
      <Row label="Version">
        <span className="set-dim">{boot?.version}</span>
      </Row>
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
  const [adding, setAdding] = useState(false);
  const [login, setLogin] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const section = SECTIONS.find((each) => each.id === open) ?? GENERAL;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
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
      {adding ? <AddAgent onClose={() => setAdding(false)} /> : null}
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
            {section.id === "models" ? (
              <button type="button" className="settings-action" onClick={() => setAdding(true)}>
                <Plus size={13} />
                Add provider
              </button>
            ) : null}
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
              {catalog === undefined && section.id !== "projects" && section.id !== "about" ? (
                <span className="spinner" />
              ) : section.id === "general" ? (
                <General />
              ) : section.id === "models" ? (
                <Models />
              ) : section.id === "permissions" ? (
                <Permissions />
              ) : section.id === "usage" ? (
                (catalog ?? []).map((entry) => <UsageCard key={entry.name} entry={entry} />)
              ) : section.id === "projects" ? (
                <Projects />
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
