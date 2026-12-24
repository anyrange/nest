// The other machines the window may be on: the picker at the top of the rail, their section of
// Settings, and what is shown when the one it is on does not answer. The list is of the machine
// the person is at, whichever the window is on; everything else is of the one it is on.
import { ChevronsUpDown, Monitor, MoreHorizontal, Plus, Server } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { switchMachine } from "./actions.ts";
import { api, ApiError } from "./lib/api.ts";
import type { MachineInfo, MachineKind, MachineState } from "./lib/api.ts";
import { machine } from "./lib/persist.ts";
import { fail, openSettings, refreshMachines, start, toast, useStore } from "./lib/store.ts";
import { Card, Row } from "./Settings.tsx";
import { MenuButton, useConfirm } from "./ui.tsx";

const HERE = "This machine";

/** Where it is, unless its name says so already. */
const addressOf = ({ name, settings }: MachineInfo): string | undefined => {
  const address = settings?.["host"] ?? settings?.["url"];
  return address === name ? undefined : address;
};

/** Which machine the window is on, and the way to another. */
export const MachinePicker = () => {
  const machines = useStore((state) => state.machines);
  return (
    <div className="machine-picker">
      <MenuButton
        className="machine-button"
        title="The machine this window works on"
        width={240}
        label={
          <>
            {machine === undefined ? <Monitor size={14} /> : <Server size={14} />}
            <span className="machine-name">{machine?.name ?? HERE}</span>
            <ChevronsUpDown size={13} className="machine-chevron" />
          </>
        }
        entries={() => [
          {
            key: "here",
            label: HERE,
            checked: machine === undefined,
            onSelect: () => (machine === undefined ? undefined : switchMachine(undefined)),
          },
          ...machines.map((each) => ({
            key: each.id,
            label: each.name,
            sub: addressOf(each),
            checked: machine?.id === each.id,
            onSelect: () => (machine?.id === each.id ? undefined : switchMachine(each)),
          })),
          { separator: true },
          {
            key: "add",
            label: "Add a machine…",
            icon: <Plus size={14} />,
            onSelect: () => openSettings("machines"),
          },
        ]}
      />
    </div>
  );
};

/** In place of a thread, until the machine the window is on has answered. */
export const MachineConnecting = ({ name }: { readonly name: string }) => (
  <div className="machine-down" role="status">
    <span className="spinner" />
    <p>Connecting to {name}…</p>
  </div>
);

/** In place of a thread, when the machine the window is on does not answer. */
export const MachineDown = ({ name, why }: { readonly name: string; readonly why: string }) => {
  const [busy, setBusy] = useState(false);
  return (
    <div className="machine-down">
      <Server size={22} />
      <h2>{name} does not answer</h2>
      <p>{why}</p>
      <div className="machine-actions">
        <button type="button" className="button ghost" onClick={() => switchMachine(undefined)}>
          Go to {HERE.toLowerCase()}
        </button>
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void start()
              .catch(() => {})
              .finally(() => setBusy(false));
          }}
        >
          {busy ? <span className="spinner" /> : null}
          Try again
        </button>
      </div>
    </div>
  );
};

const STATES: Readonly<Record<string, string>> = {
  ready: "Ready",
  unreachable: "Not reachable",
  unauthorized: "Not let in",
  wrong_environment: "Another machine",
  incompatible: "Needs an update",
  setup_failed: "Setup failed",
};

const MachineRow = ({
  info,
  isUpdatable,
}: {
  readonly info: MachineInfo;
  readonly isUpdatable: boolean;
}) => {
  const [status, setStatus] = useState<MachineState | undefined>();
  const [busy, setBusy] = useState(false);
  const { confirm, element } = useConfirm();
  const { id, name } = info;

  const read = useCallback(
    () =>
      api
        .machineStatus(id)
        .catch((error: unknown) => ({
          state: "unreachable",
          detail: error instanceof Error ? error.message : String(error),
        }))
        .then(setStatus),
    [id],
  );
  useEffect(() => void read(), [read]);
  const ask = () => {
    setStatus(undefined);
    void read();
  };

  const update = async (force: boolean) => {
    setBusy(true);
    try {
      await api.updateMachine(id, force);
      toast(`${name} is up to date`);
    } catch (error) {
      // Its server stops as it is updated: what runs there is the person's to say.
      if (
        !force &&
        error instanceof ApiError &&
        error.reason === "setup_failed" &&
        / at work there/.test(error.message) &&
        (await confirm(
          `Update ${name} now?`,
          `${error.message} Those runs are interrupted.`,
          "Update",
        ))
      ) {
        await update(true);
      } else {
        fail(error);
      }
    } finally {
      setBusy(false);
      ask();
    }
  };

  const remove = async () => {
    const yes = await confirm(
      `Remove ${name}?`,
      "Perch forgets how to reach it. Its projects and threads stay there, and what runs goes on.",
      "Remove",
    );
    if (!yes) {
      return;
    }
    try {
      await api.removeMachine(id);
      if (machine?.id === id) {
        switchMachine(undefined);
      } else {
        await refreshMachines();
      }
    } catch (error) {
      fail(error);
    }
  };

  return (
    <Row
      label={
        <span className="set-inline">
          <Server size={15} />
          {name}
        </span>
      }
      detail={status?.detail ?? addressOf(info)}
    >
      {element}
      {status === undefined || busy ? (
        <span className="spinner" />
      ) : (
        <span className={`set-pill${status.state === "ready" ? " good" : ""}`}>
          {STATES[status.state] ?? "Not ready"}
        </span>
      )}
      <MenuButton
        className="icon-button"
        title={`More for ${name}`}
        align="end"
        width={200}
        disabled={busy}
        label={<MoreHorizontal size={15} />}
        entries={() => [
          {
            key: "open",
            label: "Open",
            disabled: machine?.id === id,
            onSelect: () => switchMachine(info),
          },
          { key: "check", label: "Check again", onSelect: ask },
          ...(isUpdatable
            ? [{ key: "update", label: "Update", onSelect: () => void update(false) }]
            : []),
          { separator: true as const },
          { key: "remove", label: "Remove…", danger: true, onSelect: () => void remove() },
        ]}
      />
    </Row>
  );
};

const AddMachine = ({ kind }: { readonly kind: MachineKind }) => {
  const [name, setName] = useState("");
  const [settings, setSettings] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState<string | undefined>();

  // `me@box.example.com` is called `box`, unless the person says.
  const host = settings["host"] ?? "";
  const guess =
    host
      .replace(/^ssh:\/\//, "")
      .split("@")
      .at(-1)
      ?.split(/[.:]/)[0] ?? "";
  const ready = kind.fields.every(
    (field) => field.required !== true || (settings[field.name] ?? "").trim() !== "",
  );

  const add = async () => {
    setBusy(true);
    setWrong(undefined);
    try {
      const added = await api.addMachine({ name: name.trim() || guess, kind: kind.id, settings });
      setName("");
      setSettings({});
      await refreshMachines();
      toast(`${added.name} is ready`);
    } catch (error) {
      setWrong(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="machine-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) {
          void add();
        }
      }}
    >
      {kind.fields.map((field) => (
        <label key={field.name}>
          <span>
            {field.label}
            {field.required === true ? null : <small>Optional</small>}
          </span>
          <input
            value={settings[field.name] ?? ""}
            placeholder={field.placeholder}
            disabled={busy}
            spellCheck={false}
            autoCapitalize="off"
            onChange={(event) =>
              setSettings((current) => ({ ...current, [field.name]: event.target.value }))
            }
          />
          {field.description === undefined ? null : <small>{field.description}</small>}
        </label>
      ))}
      <label>
        <span>
          Name <small>Optional</small>
        </span>
        <input
          value={name}
          placeholder={guess === "" ? "box" : guess}
          disabled={busy}
          spellCheck={false}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      {wrong === undefined ? null : (
        <p className="machine-wrong" role="alert">
          {wrong}
        </p>
      )}
      <div className="machine-actions">
        <span className="set-dim" aria-live="polite">
          {busy ? "Setting it up. The first time takes about a minute." : ""}
        </span>
        <button type="submit" className="button" disabled={!ready || busy}>
          {busy ? <span className="spinner" /> : null}
          Add machine
        </button>
      </div>
    </form>
  );
};

/** The section of Settings. */
export const Machines = () => {
  const machines = useStore((state) => state.machines);
  const [kinds, setKinds] = useState<ReadonlyArray<MachineKind>>([]);
  useEffect(() => {
    void api.machineKinds().then(setKinds).catch(fail);
    void refreshMachines().catch(fail);
  }, []);
  const ssh = kinds.find((kind) => kind.id === "ssh");
  return (
    <>
      {machines.length === 0 ? null : (
        <Card title="Machines">
          {machines.map((info) => (
            <MachineRow
              key={info.id}
              info={info}
              isUpdatable={kinds.find((kind) => kind.id === info.kind)?.updatable === true}
            />
          ))}
        </Card>
      )}
      {ssh === undefined ? null : (
        <Card title="Add a machine">
          <p className="machine-about">
            Any machine you can reach with ssh. Perch installs its server there, and your projects,
            threads and agents on it stay on it.
          </p>
          <AddMachine kind={ssh} />
        </Card>
      )}
    </>
  );
};
