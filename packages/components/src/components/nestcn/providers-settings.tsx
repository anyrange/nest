"use client";

// The settings page of an app that runs agents of several providers: the models work goes to, and
// under them the providers, with the one that is picked open beside the list.
// It is given a page and tells each change as data, so a host has one read and one write. What a
// change comes to shows at once; one that fails goes back, and says why.
import { DownloadIcon, PlusIcon, RefreshCwIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import {
  Fragment,
  createContext,
  startTransition,
  use,
  useCallback,
  useId,
  useMemo,
  useOptimistic,
  useState,
} from "react";
import type { ComponentProps, ReactNode } from "react";

import { AddProvider } from "@/components/nestcn/add-provider";
import { EnvEditor } from "@/components/nestcn/env-editor";
import { ModelLineup } from "@/components/nestcn/model-lineup";
import type { LineupModel } from "@/components/nestcn/model-lineup";
import { ModelPicker } from "@/components/nestcn/model-picker";
import type { ModelPick, ModelProvider } from "@/components/nestcn/model-picker";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { ProviderModels } from "@/components/nestcn/provider-models";
import { ProviderRow } from "@/components/nestcn/provider-row";
import { ProviderSignIn } from "@/components/nestcn/provider-sign-in";
import { RedactedText } from "@/components/nestcn/redacted-text";
import { WorkingDots } from "@/components/nestcn/working";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useNow } from "@/hooks/use-now";
import { formatAgo } from "@/lib/agent-format";
import { applyChange, iconOf, ownModelId, resetOf, updatesOf } from "@/lib/providers-page";
import type {
  LineupPick,
  ListedAgent,
  ProviderChanges,
  ProviderInfo,
  ProviderModel,
  ProviderStatus,
  ProvidersChange,
  ProvidersPage,
} from "@/lib/providers-page";
import { joinArgs, splitArgs } from "@/lib/shell-args";
import { cn } from "@/lib/utils";

/** What a list of models is for: `default`, `router`, `reviewer`. */
export interface LineupRole {
  readonly name: string;
  readonly title: string;
}

/** The list of work that names no other: one of any other name falls back to it. */
const DEFAULT = "default";

const DEFAULT_ROLES: ReadonlyArray<LineupRole> = [{ name: DEFAULT, title: "Default model" }];

interface Failure {
  /** The provider or the list it was about. */
  readonly about: string | undefined;
  readonly message: string;
}

interface Context {
  readonly page: ProvidersPage;
  readonly send: (change: ProvidersChange) => void;
  /** What is being done, by the provider it is done with; `*` for all of them. */
  readonly busy: ReadonlyMap<string, string>;
  /** The agent being added, which has no row yet. */
  readonly adding: string | undefined;
  /** When all of them were last checked from here. */
  readonly checkedAt: number | undefined;
  readonly onBrowse: (() => Promise<ReadonlyArray<ListedAgent>>) | undefined;
  readonly failure: Failure | undefined;
}

const PageContext = createContext<Context | null>(null);

const usePage = (): Context => {
  const context = use(PageContext);
  if (context === null) {
    throw new Error("ProvidersSettings components must be used within ProvidersSettings.Root.");
  }
  return context;
};

const ALL = "*";
const NO_COOLDOWNS: ProvidersPage["cooldowns"] = [];

/** What takes a while, and what its row says meanwhile. */
const doingOf = (change: ProvidersChange): readonly [string, string] | undefined =>
  change.type === "check"
    ? [change.id ?? ALL, "Checking"]
    : change.type === "install"
      ? [change.id, "Installing"]
      : undefined;

const aboutOf = (change: ProvidersChange): string | undefined =>
  "id" in change
    ? change.id
    : change.type === "lineup"
      ? change.name
      : change.type === "add-from-registry"
        ? change.agent
        : undefined;

const messageOf = (error: unknown): string =>
  error instanceof Error && error.message !== "" ? error.message : "It was not saved. Try again.";

function Root({
  providers,
  kinds,
  lineups,
  favorites,
  cooldowns = NO_COOLDOWNS,
  onChange,
  onBrowse,
  className,
  ...props
}: Omit<ComponentProps<"div">, "onChange"> &
  Omit<ProvidersPage, "cooldowns"> & {
    cooldowns?: ProvidersPage["cooldowns"] | undefined;
    /**
     * Makes a change, and rejects with a message for the person when it cannot be made. Give the
     * page as it then is before it resolves: until that the change is shown as if it were made.
     */
    onChange: (change: ProvidersChange) => void | Promise<void>;
    /** Reads the agents of a registry there are to add. Keep it the same function. */
    onBrowse?: (() => Promise<ReadonlyArray<ListedAgent>>) | undefined;
  }) {
  const given = useMemo(
    () => ({ providers, kinds, lineups, favorites, cooldowns }),
    [providers, kinds, lineups, favorites, cooldowns],
  );
  const [page, expect] = useOptimistic(given, applyChange);
  const [busy, setBusy] = useState<ReadonlyMap<string, string>>(new Map());
  const [adding, setAdding] = useState<string>();
  const [checkedAt, setCheckedAt] = useState<number>();
  const [failure, setFailure] = useState<Failure>();
  const send = useCallback(
    (change: ProvidersChange) => {
      const doing = doingOf(change);
      if (doing !== undefined) {
        setBusy((was) => new Map(was).set(...doing));
      }
      if (change.type === "add-from-registry") {
        setAdding(change.agent);
      }
      setFailure(undefined);
      startTransition(async () => {
        expect(change);
        try {
          await onChange(change);
          if (change.type === "check" && change.id === undefined) {
            setCheckedAt(Date.now());
          }
        } catch (error) {
          setFailure({ about: aboutOf(change), message: messageOf(error) });
        } finally {
          if (doing !== undefined) {
            setBusy((was) => new Map([...was].filter(([about]) => about !== doing[0])));
          }
          if (change.type === "add-from-registry") {
            setAdding(undefined);
          }
        }
      });
    },
    [expect, onChange],
  );
  const context = useMemo(
    () => ({ page, send, busy, adding, checkedAt, onBrowse, failure }),
    [page, send, busy, adding, checkedAt, onBrowse, failure],
  );
  return (
    <PageContext value={context}>
      <div
        data-slot="providers-settings"
        className={cn("@container flex min-w-0 flex-col gap-8 text-[13px]", className)}
        {...props}
      />
    </PageContext>
  );
}

/** A part of the page: its name, and what it has. */
function Section({
  title,
  children,
  className,
  ...props
}: Omit<ComponentProps<"section">, "title"> & { title: ReactNode }) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      data-slot="providers-settings-section"
      className={cn("flex min-w-0 flex-col gap-2.5", className)}
      {...props}
    >
      <h3 id={id} className="font-medium text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

function FailureOf({ about, className }: { about: string | undefined; className?: string }) {
  const { failure } = usePage();
  return failure === undefined || failure.about !== about ? null : (
    <p role="alert" className={cn("text-destructive", className)}>
      {failure.message}
    </p>
  );
}

/** Settings of one provider that belong together, under a rule. */
function Group({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col border-t border-border px-4 pt-4 pb-1.5">
      <h5 className="text-xs text-muted-foreground">{title}</h5>
      {children}
    </div>
  );
}

/** One setting: what it is, and what sets it at its right, or under it where there is no room. */
function Setting({
  title,
  description,
  control,
  children,
}: {
  readonly title: string;
  readonly description?: string | undefined;
  readonly control?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 py-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-8 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
          <h6 className="font-medium">{title}</h6>
          {description === undefined ? null : (
            <p className="text-xs text-pretty text-muted-foreground">{description}</p>
          )}
        </div>
        {control}
      </div>
      {children}
    </div>
  );
}

/** A line of text, saved when it is left or on Enter. Escape puts back what was there. */
function TextSetting({
  label,
  value,
  placeholder,
  onSave,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string | undefined;
  readonly onSave: (value: string | null) => void;
}) {
  // What was typed over what is there: untouched, it follows `value`.
  const [typed, setTyped] = useState<string>();
  const save = () => {
    const text = typed?.trim();
    if (text !== undefined && text !== value) {
      onSave(text === "" ? null : text);
    }
    setTyped(undefined);
  };
  return (
    <Input
      aria-label={label}
      value={typed ?? value}
      placeholder={placeholder}
      autoComplete="off"
      spellCheck={false}
      onChange={(event) => setTyped(event.target.value)}
      onBlur={save}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          save();
        } else if (event.key === "Escape" && typed !== undefined) {
          event.preventDefault();
          event.stopPropagation();
          setTyped(undefined);
        }
      }}
      className="w-56 max-w-full text-[13px] md:text-[13px]"
    />
  );
}

const timeOf = (at: string) => {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString([], {
    ...(today ? {} : { weekday: "short" }),
    hour: "numeric",
    minute: "2-digit",
  });
};

/** A button for what cannot be taken back, asked twice. */
function Twice({
  label,
  title,
  keep,
  icon,
  onConfirm,
}: {
  /** What is done, and with which provider. */
  readonly label: string;
  readonly title: string;
  readonly keep: string;
  readonly icon: ReactNode;
  readonly onConfirm: () => void;
}) {
  const [asked, setAsked] = useState(false);
  const confirm = () => {
    setAsked(false);
    onConfirm();
  };
  return asked ? (
    <span className="flex items-center gap-2">
      <Button type="button" size="sm" variant="destructive" autoFocus onClick={confirm}>
        {label}
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setAsked(false)}>
        {keep}
      </Button>
    </span>
  ) : (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      aria-label={label}
      title={title}
      onClick={() => setAsked(true)}
    >
      {icon}
    </Button>
  );
}

/** How a provider stands, in a sentence. */
const standingOf = ({ status, message, models }: ProviderInfo): string => {
  const count = models.filter(({ custom }) => custom !== true).length;
  switch (status) {
    case "ready":
      return `Ready. It listed ${count} model${count === 1 ? "" : "s"}.`;
    case "signed_out":
      return "Not signed in.";
    case "off":
      return "Off: nothing runs on it.";
    case "checking":
      return "Checking what it is.";
    case "not_installed":
      return message ?? "It is not installed.";
    case "failed":
      return message ?? "It does not start.";
  }
};

/** Who the picked one is, how it stands, and what is done with it. */
function Head({ provider }: { readonly provider: ProviderInfo }) {
  const { page, send, busy } = usePage();
  const { id, name, status, version, update, enabled } = provider;
  const reset = resetOf(provider, page.kinds);
  const doing = busy.get(id);
  const install = (label: string, main: boolean) => (
    <Button
      type="button"
      size="sm"
      variant={main ? "default" : "outline"}
      disabled={doing !== undefined}
      onClick={() => send({ type: "install", id })}
    >
      <DownloadIcon aria-hidden />
      {label}
    </Button>
  );
  return (
    <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-3 p-4">
      <div className="flex min-w-0 flex-1 basis-56 items-start gap-2.5">
        <ProviderIcon {...iconOf(provider)} className="mt-0.5 size-5 shrink-0" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <h4 className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-sm font-semibold">{name}</span>
            {version === undefined ? null : (
              <span className="shrink-0 font-mono text-xs text-muted-foreground">
                v{version.replace(/^v/, "")}
              </span>
            )}
          </h4>
          <p
            className={cn(
              "text-xs text-pretty text-muted-foreground",
              status === "failed" && doing === undefined && "text-destructive",
            )}
          >
            {doing === undefined ? standingOf(provider) : `${doing}…`}
          </p>
        </div>
      </div>
      {status === "not_installed" && provider.canInstall === true ? install("Install", true) : null}
      {update === undefined ? null : install(`Update to ${update}`, false)}
      {enabled ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="Check again"
          title="Check again"
          disabled={doing !== undefined}
          onClick={() => send({ type: "check", id })}
        >
          <RefreshCwIcon aria-hidden />
        </Button>
      ) : null}
      {provider.source === "added" ? (
        <Twice
          label={`Remove ${name}`}
          title="Remove"
          keep="Keep it"
          icon={<Trash2Icon aria-hidden />}
          onConfirm={() => send({ type: "remove", id })}
        />
      ) : null}
      {reset === undefined ? null : (
        <Twice
          label={`Reset ${name}`}
          title="Reset to default"
          keep="Keep settings"
          icon={<Undo2Icon aria-hidden />}
          onConfirm={() => send({ type: "update", id, changes: reset })}
        />
      )}
    </header>
  );
}

/** All there is to set of the one that is picked. */
function Detail({ provider }: { readonly provider: ProviderInfo }) {
  const { page, send } = usePage();
  const { id, name, account, enabled, fields, models, signIn, status } = provider;
  const update = (changes: ProviderChanges) => send({ type: "update", id, changes });
  const hide = (changed: ReadonlyArray<ProviderModel>, shown: boolean) => {
    const refs = new Set(changed.map((model) => model.id));
    update({
      hiddenModels: models
        .filter((model) => (refs.has(model.id) ? !shown : model.hidden === true))
        .map((model) => ownModelId(id, model.id)),
    });
  };
  const own = models
    .filter(({ custom }) => custom === true)
    .map((model) => ({ id: ownModelId(id, model.id), label: model.name }));
  const who = [account?.email, account?.organization].filter((part) => part !== undefined);
  const canSignIn =
    enabled && signIn !== undefined && status !== "not_installed" && status !== "checking";
  return (
    <div data-slot="provider-detail" className="flex min-w-0 flex-col pb-2">
      <Head provider={provider} />
      <FailureOf about={id} className="px-4 pb-4" />
      <div className="border-t border-border px-4">
        <Setting
          title="Display name"
          control={
            <TextSetting label="Display name" value={name} onSave={(label) => update({ label })} />
          }
        />
      </div>
      {canSignIn ? (
        <Group title="Account">
          <ProviderSignIn
            className="py-3"
            state={signIn}
            signedIn={status === "ready"}
            onSignIn={(method) => send({ type: "sign-in", id, method })}
            onAnswer={(answer) => send({ type: "answer", id, ...answer })}
            onCancel={() => send({ type: "cancel", id })}
            onSignOut={() => send({ type: "sign-out", id })}
          >
            {who.length === 0 ? undefined : (
              <>
                Signed in as{" "}
                {who.map((part, index) => (
                  <Fragment key={part}>
                    {index === 0 ? null : " · "}
                    {/* An organization of one person may be named by their email. */}
                    {part.includes("@") ? <RedactedText value={part} label="email" /> : part}
                  </Fragment>
                ))}
              </>
            )}
          </ProviderSignIn>
        </Group>
      ) : null}
      {fields.some((field) => field !== "env") ? (
        <Group title="Runtime">
          {fields.includes("command") ? (
            <Setting
              title="Command"
              description="The program it runs. Empty finds it on the machine’s PATH."
              control={
                <TextSetting
                  label="Command"
                  value={provider.command ?? ""}
                  onSave={(command) => update({ command })}
                />
              }
            />
          ) : null}
          {fields.includes("args") ? (
            <Setting
              title="Arguments"
              description="Given to the command, with spaces between them."
              control={
                <TextSetting
                  label="Arguments"
                  value={joinArgs(provider.args ?? [])}
                  onSave={(args) => update({ args: args === null ? null : splitArgs(args) })}
                />
              }
            />
          ) : null}
          {fields.includes("home") ? (
            <Setting
              title="Home"
              description="Where it keeps its sign-in and settings. A second account needs its own."
              control={
                <TextSetting
                  label="Home"
                  value={provider.home ?? ""}
                  placeholder="Its default"
                  onSave={(home) => update({ home })}
                />
              }
            />
          ) : null}
        </Group>
      ) : null}
      {fields.includes("env") ? (
        <Group title="Environment">
          <Setting
            title="Variables"
            description="Keys, addresses and other settings it starts with."
          >
            <EnvEditor env={provider.env} onSave={(env) => update({ env })} />
          </Setting>
        </Group>
      ) : null}
      {enabled ? (
        <Group title="Models">
          <ProviderModels
            className="py-3"
            models={models}
            favorites={page.favorites}
            onShownChange={hide}
            onFavoriteChange={(model, favorite) =>
              send({
                type: "favorites",
                models: favorite
                  ? [...page.favorites, model.id]
                  : page.favorites.filter((ref) => ref !== model.id),
              })
            }
            onAdd={(model) => update({ customModels: [...own, { id: model }] })}
            onRemove={(model) =>
              update({
                customModels: own.filter((each) => each.id !== ownModelId(id, model.id)),
              })
            }
          />
        </Group>
      ) : null}
    </div>
  );
}

/** What is done with all of them: brought to their newest version, and asked again. */
function Actions() {
  const { page, send, busy, checkedAt } = usePage();
  const now = useNow(checkedAt !== undefined, 30_000);
  const updates = updatesOf(page.providers);
  const checking = busy.has(ALL);
  const ago = checkedAt === undefined ? undefined : formatAgo(checkedAt, now);
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1 text-muted-foreground">
      {updates.length === 0 ? null : (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={updates.some(({ id }) => busy.has(id))}
          onClick={() => {
            for (const { id } of updates) {
              send({ type: "install", id });
            }
          }}
        >
          Update all
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        title="Check all again"
        disabled={checking}
        onClick={() => send({ type: "check" })}
      >
        <RefreshCwIcon aria-hidden />
        {checking
          ? "Checking"
          : ago === undefined
            ? "Check all"
            : ago === "now"
              ? "Checked just now"
              : `Checked ${ago} ago`}
      </Button>
    </div>
  );
}

/** Every provider, each with its switch, and the one that is picked beside them. */
function Providers({
  title = "Providers",
  ...props
}: Omit<ComponentProps<typeof Section>, "title" | "children"> & { title?: ReactNode }) {
  const { page, send, busy, adding, onBrowse, failure } = usePage();
  // By its id, or, for one that was just added, by the agent it is.
  const [picked, setPicked] = useState<string>();
  const { providers, kinds } = page;
  const open =
    providers.find(({ id }) => id === picked) ??
    providers.findLast(({ from }) => from !== undefined && from.agent === picked) ??
    providers[0];
  const ids = providers.map(({ id }) => id);
  // What is not said beside the list: of one that could not be added, or that is not open.
  const loose =
    failure?.about !== undefined &&
    failure.about !== open?.id &&
    !page.lineups.some(({ name }) => name === failure.about);
  return (
    <Section title={title} {...props}>
      <Actions />
      <FailureOf about={undefined} />
      {loose ? <FailureOf about={failure.about} /> : null}
      <div className="grid min-w-0 items-start gap-3 *:min-w-0 *:rounded-2xl *:bg-card *:text-card-foreground @xl:grid-cols-[16rem_minmax(0,1fr)]">
        <div className="flex flex-col gap-0.5 p-1.5">
          <ul className="flex min-w-0 flex-col gap-0.5">
            {providers.map((provider) => {
              const { id, name, status, version } = provider;
              const icon = iconOf(provider);
              return (
                <li key={id}>
                  <ProviderRow.Root
                    provider={icon.of}
                    icon={icon.src}
                    status={status}
                    busy={busy.get(id) ?? (status === "off" ? undefined : busy.get(ALL))}
                    active={id === open?.id}
                  >
                    <ProviderRow.Trigger onClick={() => setPicked(id)}>
                      <ProviderRow.Icon />
                      <ProviderRow.Body>
                        <ProviderRow.Title>{name}</ProviderRow.Title>
                        <ProviderRow.Version>{version?.replace(/^v/, "")}</ProviderRow.Version>
                        <ProviderRow.Status />
                      </ProviderRow.Body>
                    </ProviderRow.Trigger>
                    <ProviderRow.Toggle
                      aria-label={`Use ${name}`}
                      onCheckedChange={(enabled) =>
                        send({ type: "update", id, changes: { enabled } })
                      }
                    />
                  </ProviderRow.Root>
                </li>
              );
            })}
          </ul>
          {adding === undefined ? null : (
            <p
              role="status"
              className="flex items-center gap-2.5 px-3 py-2.5 text-muted-foreground"
            >
              <WorkingDots />
              Adding {adding}
            </p>
          )}
          {kinds.length === 0 ? null : (
            <AddProvider
              kinds={kinds}
              taken={ids}
              onAdd={(provider) => {
                send({ type: "add", ...provider });
                setPicked(provider.id);
              }}
              onBrowse={onBrowse}
              onPick={({ id }) => {
                send({ type: "add-from-registry", agent: id });
                setPicked(id);
              }}
            >
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <PlusIcon aria-hidden className="size-4" />
                Add provider
              </button>
            </AddProvider>
          )}
        </div>
        {open === undefined ? (
          <p className="p-4 text-muted-foreground">There is no provider yet. Add one.</p>
        ) : (
          <Detail key={open.id} provider={open} />
        )}
      </div>
    </Section>
  );
}

const pickable = (page: ProvidersPage): ReadonlyArray<ModelProvider> =>
  page.providers
    .filter(({ enabled }) => enabled)
    .map((provider) => ({
      id: provider.id,
      name: provider.name,
      icon: <ProviderIcon {...iconOf(provider)} />,
      models: provider.models
        .filter(({ hidden }) => hidden !== true)
        .map(({ id, name, efforts, defaultEffort }) => ({ id, name, efforts, defaultEffort })),
      unavailable:
        provider.status === "ready"
          ? undefined
          : provider.status === "signed_out"
            ? "Not signed in"
            : provider.status === "checking"
              ? "It is being checked"
              : (provider.message ?? "It cannot run"),
    }));

const CANNOT_RUN: ReadonlySet<ProviderStatus> = new Set(["not_installed", "failed"]);

/** Whose model a pick is: `claude-work/opus`, or `claude-work` for that one's default. */
const providerOf = (page: ProvidersPage, { model }: LineupPick) =>
  page.providers.find(({ id }) => model === id || model.startsWith(`${id}/`));

/** The models of one thing, a provider to a row. */
function LineupOf({ role }: { readonly role: LineupRole }) {
  const { page, send } = usePage();
  const savedAs = (name: string) =>
    page.lineups.find((lineup) => lineup.name === name)?.models ?? [];
  const own = savedAs(role.name);
  const providers = useMemo(() => pickable(page), [page]);
  // With none of its own it is the default's, and with none there, each provider's own default.
  const used = own.length > 0 ? own : savedAs(DEFAULT);
  const all =
    used.length > 0
      ? used
      : page.providers
          .filter(({ enabled, status }) => enabled && !CANNOT_RUN.has(status))
          .map(({ id }) => ({ model: id }));
  const isOff = (pick: LineupPick) => providerOf(page, pick)?.enabled === false;
  const picks = all.filter((pick) => !isOff(pick));
  // Those of a provider that is off keep their place at the end, for when it is on again.
  const save = (next: ReadonlyArray<LineupPick>) =>
    send({ type: "lineup", name: role.name, models: [...next, ...all.filter(isOff)] });
  /** Puts a pick in a row. A provider that has a row already changes places with this one. */
  const put = (index: number, { model, effort }: ModelPick) => {
    const next: LineupPick = { model, ...(effort === undefined ? {} : { effort }) };
    const was = picks[index];
    const to = providerOf(page, next)?.id;
    const other =
      was === undefined || providerOf(page, was)?.id === to
        ? -1
        : picks.findIndex((pick) => providerOf(page, pick)?.id === to);
    const rows = picks.flatMap((pick, at) =>
      at === index ? [next] : at === other && was !== undefined ? [was] : [pick],
    );
    save(rows.filter((pick, at) => at === index || pick.model !== model));
  };
  const rows = picks.map((pick, index): LineupModel => {
    const provider = providerOf(page, pick);
    // One that is signed out lists none, and what was picked of it stays.
    const isDefault = pick.model === provider?.id;
    const model = isDefault ? provider.defaultModel : pick.model;
    const listed = provider?.models.find(({ id }) => id === model);
    const cooldown = page.cooldowns.find(({ ref }) => ref === pick.model || ref === provider?.id);
    return {
      id: pick.model,
      name: provider?.name ?? pick.model,
      icon: provider === undefined ? undefined : <ProviderIcon {...iconOf(provider)} />,
      model: (
        <ModelPicker
          providers={providers}
          value={
            listed === undefined || listed.hidden === true
              ? undefined
              : { ...pick, model: listed.id }
          }
          onValueChange={(next) => put(index, next)}
          favorites={page.favorites}
          label={
            listed !== undefined
              ? listed.name
              : isDefault
                ? "Its default"
                : provider === undefined
                  ? pick.model
                  : ownModelId(provider.id, pick.model)
          }
          showIcon={false}
          className="max-w-[60%] shrink-0"
        />
      ),
      unavailable:
        provider === undefined
          ? "No such provider"
          : provider.status === "signed_out"
            ? "Sign-in needed"
            : CANNOT_RUN.has(provider.status)
              ? "Cannot run"
              : cooldown === undefined
                ? undefined
                : `Limit until ${timeOf(cooldown.until)}`,
    };
  });
  const others = providers.filter(
    ({ id }) => !picks.some((pick) => providerOf(page, pick)?.id === id),
  );
  return (
    <Section title={role.title} className="only:col-span-full">
      <FailureOf about={role.name} />
      <ModelLineup
        models={rows}
        onModelsChange={(next) =>
          save(next.flatMap(({ id }) => picks.filter(({ model }) => model === id)))
        }
        onRemove={({ id }) => save(picks.filter(({ model }) => model !== id))}
      >
        {rows.length === 0 ? (
          <p className="px-3 py-2.5 text-muted-foreground">No provider is on.</p>
        ) : others.length === 0 ? null : (
          <ModelPicker
            providers={others}
            value={undefined}
            onValueChange={({ model, effort }) =>
              save([...picks, { model, ...(effort === undefined ? {} : { effort }) }])
            }
            align="start"
            label="Add a model"
            className="m-1 self-start text-muted-foreground"
          />
        )}
      </ModelLineup>
    </Section>
  );
}

/** The lists of models: one for each role, and any other that is saved. */
function Lineups({ roles = DEFAULT_ROLES }: { readonly roles?: ReadonlyArray<LineupRole> }) {
  const { page } = usePage();
  const others = page.lineups
    .filter(({ name }) => !roles.some((role) => role.name === name))
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map(({ name }) => ({ name, title: `${name.charAt(0).toUpperCase()}${name.slice(1)} model` }));
  return (
    <div className="grid min-w-0 items-start gap-x-4 gap-y-8 @xl:grid-cols-2">
      {[...roles, ...others].map((role) => (
        <LineupOf key={role.name} role={role} />
      ))}
    </div>
  );
}

/** The whole page. */
function Settings({
  roles,
  ...props
}: Omit<ComponentProps<typeof Root>, "children"> & {
  /** What the lists of models are for. Default: `default` alone. */
  roles?: ReadonlyArray<LineupRole> | undefined;
}) {
  return (
    <Root {...props}>
      <Lineups {...(roles === undefined ? {} : { roles })} />
      <Providers />
    </Root>
  );
}

Settings.displayName = "ProvidersSettings";
Root.displayName = "ProvidersSettings.Root";
Section.displayName = "ProvidersSettings.Section";
Providers.displayName = "ProvidersSettings.Providers";
Lineups.displayName = "ProvidersSettings.Lineups";

export const ProvidersSettings = Object.assign(Settings, { Root, Section, Providers, Lineups });
