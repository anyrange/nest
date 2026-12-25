"use client";

// The settings page of an app that runs agents of several providers: the models work goes to, and
// under them the providers, with the one that is picked open beside the list.
// It is given a page and tells each change as data, so a host has one read and one write. What a
// change comes to shows at once; one that fails goes back, and says why.
import {
  CircleArrowUpIcon,
  DownloadIcon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import {
  Fragment,
  createContext,
  startTransition,
  use,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useOptimistic,
  useRef,
  useState,
} from "react";
import type { ComponentProps, ReactNode } from "react";

import { AccentColor } from "@/components/nestcn/accent-color";
import { AddProvider } from "@/components/blocks/add-provider";
import { CopyButton } from "@/components/nestcn/copy-button";
import { EnvEditor } from "@/components/nestcn/env-editor";
import { ModelLineup } from "@/components/nestcn/model-lineup";
import type { LineupModel } from "@/components/nestcn/model-lineup";
import { ModelPicker } from "@/components/nestcn/model-picker";
import type { ModelPick, ModelProvider } from "@/components/nestcn/model-picker";
import { SettingInput, SettingRow, SettingSelect } from "@/components/nestcn/provider-form";
import { AccentIcon, ProviderIcon } from "@/components/nestcn/provider-icon";
import { ProviderModels } from "@/components/nestcn/provider-models";
import { ProviderRow } from "@/components/nestcn/provider-row";
import { ProviderSignIn } from "@/components/nestcn/provider-sign-in";
import { RedactedText } from "@/components/nestcn/redacted-text";
import { WorkingDots } from "@/components/nestcn/working";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useNow } from "@/hooks/use-now";
import { formatAgo } from "@/lib/agent-format";
import {
  applyChange,
  formOf,
  iconOf,
  offers,
  orderWith,
  resetOf,
  savedModels,
  updatesOf,
} from "@/lib/providers-page";
import type {
  ListedAgent,
  ModelSelection,
  ProviderChanges,
  ProviderFormField,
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

interface Context {
  readonly page: ProvidersPage;
  /** Makes a change, and says why where it could not be made. */
  readonly send: (change: ProvidersChange) => Promise<string | undefined>;
  /** What is being done, by the provider it is done with; `*` for all of them. */
  readonly busy: ReadonlyMap<string, string>;
  /** The agents that are being added, which have no row yet. */
  readonly adding: ReadonlyArray<string>;
  /** When all of them were last checked: as the page says, else from here. */
  readonly checkedAt: number | undefined;
  readonly onBrowse: (() => Promise<ReadonlyArray<ListedAgent>>) | undefined;
  /** Why a change was not made, by the provider or the list it was about. */
  readonly failures: ReadonlyMap<string | undefined, string>;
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
const doingOf = (
  change: ProvidersChange,
  providers: ReadonlyArray<ProviderInfo>,
): readonly [string, string] | undefined =>
  change.type === "check"
    ? [change.id ?? ALL, "Checking"]
    : change.type === "install"
      ? [
          change.id,
          providers.some(({ id, update }) => id === change.id && update !== undefined)
            ? "Updating"
            : "Installing",
        ]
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

/** For who is to be told by a rejection: `send` says it in what it resolves with. */
const orThrow = async (sent: Promise<string | undefined>) => {
  const problem = await sent;
  if (problem !== undefined) {
    throw new Error(problem);
  }
};

function Root({
  providers,
  kinds,
  lineups,
  favorites,
  cooldowns = NO_COOLDOWNS,
  takes,
  checkedAt: checked,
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
    () => ({ providers, kinds, lineups, favorites, cooldowns, takes }),
    [providers, kinds, lineups, favorites, cooldowns, takes],
  );
  const [page, expect] = useOptimistic(given, applyChange);
  const [busy, setBusy] = useState<ReadonlyMap<string, string>>(new Map());
  const [adding, setAdding] = useState<ReadonlyArray<string>>([]);
  const [checkedHere, setCheckedHere] = useState<number>();
  const told = checked === undefined ? Number.NaN : Date.parse(checked);
  const checkedAt = Number.isNaN(told) ? checkedHere : told;
  const [failures, setFailures] = useState<Context["failures"]>(new Map());
  const send = useCallback(
    (change: ProvidersChange) => {
      const about = aboutOf(change);
      const doing = doingOf(change, providers);
      if (doing !== undefined) {
        setBusy((was) => new Map(was).set(...doing));
      }
      if (change.type === "add-from-registry") {
        setAdding((was) => [...was, change.agent]);
      }
      // Why another provider could not be changed stays: several may be updated at once.
      setFailures(
        (was) =>
          new Map([...was].filter(([of]) => of !== about && providers.some(({ id }) => id === of))),
      );
      const make = async () => {
        try {
          await onChange(change);
          if (change.type === "check" && change.id === undefined) {
            setCheckedHere(Date.now());
          }
          return undefined;
        } catch (error) {
          const message = messageOf(error);
          // The dialog it is added in is still open, and says it there.
          if (change.type !== "add") {
            setFailures((was) => new Map(was).set(about, message));
          }
          return message;
        } finally {
          if (doing !== undefined) {
            setBusy((was) => new Map([...was].filter(([of]) => of !== doing[0])));
          }
          if (change.type === "add-from-registry") {
            setAdding((was) => was.filter((agent) => agent !== change.agent));
          }
        }
      };
      // Transitions end together, so only a change that shows before it is made is one: an install
      // would hold what was refused meanwhile on the page.
      if (applyChange(given, change) === given) {
        return make();
      }
      return new Promise<string | undefined>((resolve) => {
        startTransition(async () => {
          expect(change);
          resolve(await make());
        });
      });
    },
    [expect, given, onChange, providers],
  );
  const context = useMemo(
    () => ({ page, send, busy, adding, checkedAt, onBrowse, failures }),
    [page, send, busy, adding, checkedAt, onBrowse, failures],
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
  const message = usePage().failures.get(about);
  return message === undefined ? null : (
    <p role="alert" className={cn("text-destructive", className)}>
      {message}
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

/** A line of text, saved when it is left or on Enter. Escape puts back what was there. */
function TextSetting({
  title,
  description,
  value,
  onSave,
  before,
  ...props
}: Omit<ComponentProps<typeof SettingInput>, "value" | "title"> & {
  readonly title: string;
  readonly description?: string | undefined;
  readonly value: string;
  readonly onSave: (value: string | null) => void;
  /** What stands beside the line. */
  readonly before?: ReactNode;
}) {
  const id = useId();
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
    <SettingRow
      title={title}
      description={description}
      htmlFor={id}
      control={
        <span className="flex min-w-0 shrink-0 items-center gap-1.5">
          {before}
          <SettingInput
            id={id}
            aria-describedby={description === undefined ? undefined : `${id}-about`}
            value={typed ?? value}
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
            {...props}
          />
        </span>
      }
    />
  );
}

/** One of the fields of how it runs, as its kind words it. */
function FieldSetting({
  form: { field, label, description, placeholder, options },
  provider,
  onUpdate,
}: {
  readonly form: ProviderFormField;
  readonly provider: ProviderInfo;
  readonly onUpdate: (changes: ProviderChanges) => void;
}) {
  const id = useId();
  if (field === "env") {
    return null;
  }
  if (options !== undefined && field !== "args") {
    return (
      <SettingRow
        title={label}
        description={description}
        htmlFor={id}
        control={
          <SettingSelect
            id={id}
            aria-describedby={description === undefined ? undefined : `${id}-about`}
            options={options}
            placeholder={placeholder}
            value={provider[field] ?? ""}
            onChange={({ target }) =>
              onUpdate({ [field]: target.value === "" ? null : target.value })
            }
          />
        }
      />
    );
  }
  return (
    <TextSetting
      title={label}
      description={description}
      placeholder={placeholder}
      value={field === "args" ? joinArgs(provider.args ?? []) : (provider[field] ?? "")}
      onSave={(text) =>
        onUpdate({ [field]: field === "args" && text !== null ? splitArgs(text) : text })
      }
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

/** Whether it is signed in, as far as is known: some have no account at all. */
const hasAccount = ({ status, account, signIn }: ProviderInfo) =>
  status === "ready" && (account !== undefined || signIn?.canSignOut === true);

/** How a provider that is ready stands: "Authenticated · ChatGPT Plus". */
const readyOf = (provider: ProviderInfo): string =>
  hasAccount(provider)
    ? ["Authenticated", provider.account?.plan].filter((part) => part !== undefined).join(" · ")
    : "Ready";

/** How a provider stands, in a sentence. */
const standingOf = (provider: ProviderInfo): string => {
  const { status, message } = provider;
  switch (status) {
    case "ready":
      return readyOf(provider);
    case "signed_out":
      return "Not signed in";
    case "off":
      return "Off: nothing runs on it";
    case "checking":
      return "Checking what it is";
    case "not_installed":
      return message ?? "It is not installed";
    case "failed":
      return message ?? "It does not start";
  }
};

/** Opens what there is to do about its program: have it done here, or do it in a terminal. */
function Install({
  provider: { id, status, update, installCommand },
  align,
  children,
}: {
  readonly provider: ProviderInfo;
  readonly align: "center" | "end";
  /** The button that opens it. */
  readonly children: ReactNode;
}) {
  const { send, busy } = usePage();
  const [open, setOpen] = useState(false);
  const title = useId();
  const doing = busy.get(id);
  const missing = status === "not_installed";
  const run = async () => {
    // Why it failed is said on the page, under this.
    if ((await send({ type: "install", id })) !== undefined) {
      setOpen(false);
    }
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        align={align}
        aria-labelledby={title}
        className="flex w-72 flex-col gap-3 p-4 text-[13px]"
      >
        <div className="flex flex-col gap-0.5">
          <p id={title} className="text-sm font-semibold">
            {missing ? "Not installed" : "Update available"}
          </p>
          {update === undefined ? null : (
            <p className="text-muted-foreground">Version {update.replace(/^v/, "")}</p>
          )}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="w-full"
          disabled={doing !== undefined}
          onClick={() => void run()}
        >
          {doing === undefined ? (
            <DownloadIcon aria-hidden />
          ) : (
            <LoaderCircleIcon aria-hidden className="animate-spin" />
          )}
          {doing ?? (missing ? "Install now" : "Update now")}
        </Button>
        {installCommand === undefined ? null : (
          <>
            <div className="flex items-center gap-2 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
              or, {missing ? "install" : "update"} manually using
            </div>
            <div className="flex min-w-0 items-center gap-1 rounded-md border border-border py-1 pr-1 pl-2.5">
              <code className="min-w-0 flex-1 font-mono text-xs [overflow-wrap:anywhere]">
                {installCommand}
              </code>
              <CopyButton text={installCommand} label="Copy command" />
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Who the picked one is, and what is done with it. */
function Head({ provider }: { readonly provider: ProviderInfo }) {
  const { page, send, busy } = usePage();
  const { id, name, version, enabled, status, update } = provider;
  const doing = busy.get(id);
  const reset = resetOf(provider, page);
  return (
    <header className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-2 px-4 py-3">
      <h4 className="flex min-h-7 min-w-0 flex-1 basis-40 items-center gap-2.5">
        <AccentIcon color={provider.color}>
          <ProviderIcon {...iconOf(provider)} className="size-5 shrink-0" />
        </AccentIcon>
        <span className="truncate text-sm font-semibold">{name}</span>
        {version === undefined ? null : (
          <span className="shrink-0 font-mono text-xs font-normal text-muted-foreground">
            v{version.replace(/^v/, "")}
          </span>
        )}
        {update === undefined || status === "not_installed" ? null : (
          <Install provider={provider} align="center">
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={doing ?? "Update available"}
              title={doing ?? "Update available"}
              className="-ml-1.5 shrink-0"
            >
              {doing === undefined ? (
                <CircleArrowUpIcon aria-hidden />
              ) : (
                <LoaderCircleIcon aria-hidden className="animate-spin" />
              )}
            </Button>
          </Install>
        )}
      </h4>
      {enabled ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="Check again"
          title="Check again"
          disabled={busy.has(id)}
          onClick={() => void send({ type: "check", id })}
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
          onConfirm={() => void send({ type: "remove", id })}
        />
      ) : null}
      {reset === undefined ? null : (
        <Twice
          label={`Reset ${name}`}
          title="Reset to default"
          keep="Keep settings"
          icon={<Undo2Icon aria-hidden />}
          onConfirm={() => void send({ type: "update", id, changes: reset })}
        />
      )}
    </header>
  );
}

/** How it stands, and its install where it is not there. */
function Status({ provider }: { readonly provider: ProviderInfo }) {
  const { busy } = usePage();
  const { id, status, canInstall } = provider;
  const doing = busy.get(id);
  return (
    <SettingRow
      title="Status"
      description={
        <span
          role="status"
          className={cn(status === "failed" && doing === undefined && "text-destructive")}
        >
          {doing === undefined ? standingOf(provider) : `${doing}…`}
        </span>
      }
      control={
        status === "not_installed" && canInstall === true ? (
          <Install provider={provider} align="end">
            <Button type="button" size="sm" className="self-start @md/setting:self-auto">
              <DownloadIcon aria-hidden />
              Install
            </Button>
          </Install>
        ) : undefined
      }
    />
  );
}

/** All there is to set of the one that is picked. */
function Detail({ provider }: { readonly provider: ProviderInfo }) {
  const { page, send } = usePage();
  const { id, name, account, enabled, fields, models, signIn, status } = provider;
  const update = (changes: ProviderChanges) => void send({ type: "update", id, changes });
  const { hidden, custom } = savedModels(provider);
  const hide = (changed: ReadonlyArray<ProviderModel>, shown: boolean) => {
    const names = changed.map((model) => model.id);
    const others = hidden.filter((name) => !names.includes(name));
    update({ hiddenModels: shown ? others : [...others, ...names] });
  };
  const who = [account?.email, account?.organization].filter((part) => part !== undefined);
  const canSignIn =
    enabled && signIn !== undefined && status !== "not_installed" && status !== "checking";
  const forms = formOf(fields, page.kinds.find((kind) => kind.id === provider.kind)?.form);
  const runtime = forms.filter(({ field }) => field !== "env");
  const environment = forms.find(({ field }) => field === "env");
  return (
    <div data-slot="provider-detail" className="flex min-w-0 flex-col pb-2">
      <Head provider={provider} />
      <FailureOf about={id} className="px-4 pb-4" />
      <div className="border-t border-border px-4 py-1.5">
        <Status provider={provider} />
        <TextSetting
          title="Display name"
          value={name}
          onSave={(label) => update({ label })}
          before={
            offers(page, "color", provider) ? (
              <AccentColor
                value={provider.color}
                label={`Accent color of ${name}`}
                onValueChange={(color) => update({ color: color ?? null })}
              />
            ) : undefined
          }
        />
      </div>
      {canSignIn ? (
        <Group title="Account">
          <ProviderSignIn
            className="py-3"
            state={signIn}
            signedIn={status === "ready"}
            onSignIn={(method) => void send({ type: "sign-in", id, method })}
            onAnswer={(answer) => orThrow(send({ type: "answer", id, ...answer }))}
            onCancel={() => void send({ type: "cancel", id })}
            onSignOut={() => void send({ type: "sign-out", id })}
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
      {runtime.length === 0 ? null : (
        <Group title="Runtime">
          {runtime.map((form) => (
            <FieldSetting key={form.field} form={form} provider={provider} onUpdate={update} />
          ))}
        </Group>
      )}
      {environment === undefined ? null : (
        <Group title="Environment">
          <SettingRow title={environment.label} description={environment.description}>
            <EnvEditor
              env={provider.env}
              onSave={(env) => orThrow(send({ type: "update", id, changes: { env } }))}
            />
          </SettingRow>
        </Group>
      )}
      {enabled ? (
        <Group title="Models">
          <ProviderModels
            className="py-3"
            models={models}
            favorites={page.favorites.flatMap(({ provider: of, model }) =>
              of === id ? [model] : [],
            )}
            onShownChange={hide}
            onFavoriteChange={({ id: model }, favorite) =>
              void send({
                type: "favorites",
                models: favorite
                  ? [...page.favorites, { provider: id, model }]
                  : page.favorites.filter((each) => each.provider !== id || each.model !== model),
              })
            }
            onAdd={(model) => update({ customModels: [...custom, { id: model }] })}
            onRemove={(model) =>
              update({ customModels: custom.filter((each) => each.id !== model.id) })
            }
            onMove={
              offers(page, "modelOrder", provider)
                ? (model, by) => {
                    const modelOrder = orderWith(provider, model.id, by);
                    if (modelOrder !== undefined) {
                      update({ modelOrder });
                    }
                  }
                : undefined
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
              void send({ type: "install", id });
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
        onClick={() => void send({ type: "check" })}
      >
        <RefreshCwIcon aria-hidden />
        {checking
          ? "Checking"
          : ago === undefined
            ? "Check all"
            : ago === "now"
              ? "Checked just now"
              : // Long ago it is a date.
                `Checked ${/^\d+[mhd]$/.test(ago) ? `${ago} ago` : ago}`}
      </Button>
    </div>
  );
}

/** Every provider, each with its switch, and the one that is picked beside them. */
function Providers({
  title = "Providers",
  ...props
}: Omit<ComponentProps<typeof Section>, "title" | "children"> & { title?: ReactNode }) {
  const { page, send, busy, adding, onBrowse, failures } = usePage();
  const beside = useRef<HTMLDivElement>(null);
  // By its id, or, for one that was just added, by the agent it is.
  const [picked, setPicked] = useState<string>();
  const { providers, kinds } = page;
  const open =
    providers.find(({ id }) => id === picked) ??
    providers.findLast(({ from }) => from !== undefined && from.agent === picked) ??
    providers[0];
  // One that was just added is gone on with, at its sign-in where it needs one: once it is known
  // how it stands, and the dialog has given the focus back to its button.
  const opener = useRef<HTMLButtonElement>(null);
  const added = useRef<string>(undefined);
  const settled = open?.status === "checking" ? undefined : open?.id;
  const agent = open?.from?.agent;
  const goOn = useCallback(() => {
    const at = document.activeElement;
    if (
      settled !== undefined &&
      (settled === added.current || (agent !== undefined && agent === added.current)) &&
      (at === opener.current || at === document.body)
    ) {
      added.current = undefined;
      const signIn = beside.current?.querySelector<HTMLElement>(
        "[data-slot=provider-sign-in-methods] button",
      );
      (signIn ?? beside.current)?.focus();
    }
  }, [settled, agent]);
  useEffect(goOn, [goOn]);
  // What is not said beside the list: of one that could not be added, or that is not open.
  const loose = [...failures].filter(
    ([about]) =>
      about !== undefined && about !== open?.id && !page.lineups.some(({ name }) => name === about),
  );
  return (
    <Section title={title} {...props}>
      <Actions />
      <FailureOf about={undefined} />
      {loose.map(([about, message]) => (
        <p key={about} role="alert" className="text-destructive">
          {providers.find(({ id }) => id === about)?.name ?? about}: {message}
        </p>
      ))}
      <div className="grid min-w-0 items-start gap-3 *:min-w-0 *:rounded-2xl *:bg-card *:text-card-foreground @xl:grid-cols-[16rem_minmax(0,1fr)] @4xl:grid-cols-[18rem_minmax(0,1fr)]">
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
                    color={provider.color}
                    status={status}
                    busy={busy.get(id) ?? (status === "off" ? undefined : busy.get(ALL))}
                    active={id === open?.id}
                  >
                    <ProviderRow.Trigger onClick={() => setPicked(id)}>
                      <ProviderRow.Icon />
                      <ProviderRow.Body>
                        <ProviderRow.Title>{name}</ProviderRow.Title>
                        <ProviderRow.Version>{version?.replace(/^v/, "")}</ProviderRow.Version>
                        <ProviderRow.Status>{readyOf(provider)}</ProviderRow.Status>
                      </ProviderRow.Body>
                    </ProviderRow.Trigger>
                    <ProviderRow.Toggle
                      aria-label={`Use ${name}`}
                      onCheckedChange={(enabled) =>
                        void send({ type: "update", id, changes: { enabled } })
                      }
                    />
                  </ProviderRow.Root>
                </li>
              );
            })}
          </ul>
          {adding.map((each) => (
            <p
              key={each}
              role="status"
              className="flex items-center gap-2.5 px-3 py-2.5 text-muted-foreground"
            >
              <WorkingDots />
              Adding {each}
            </p>
          ))}
          {kinds.length === 0 ? null : (
            <AddProvider
              kinds={kinds}
              taken={providers.map(({ id }) => id)}
              used={providers.flatMap(({ kind }) => (kind === undefined ? [] : [kind]))}
              takes={page.takes}
              onAdd={async (provider) => {
                await orThrow(send({ type: "add", ...provider }));
                setPicked(provider.id);
                added.current = provider.id;
              }}
              onBrowse={onBrowse}
              onPick={({ id }) => {
                void send({ type: "add-from-registry", agent: id });
                setPicked(id);
                added.current = id;
              }}
            >
              <button
                ref={opener}
                type="button"
                onFocus={goOn}
                className="flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <PlusIcon aria-hidden className="size-4" />
                Add provider
              </button>
            </AddProvider>
          )}
        </div>
        <div
          ref={beside}
          tabIndex={-1}
          role="group"
          aria-label={open?.name}
          className="outline-none"
        >
          {open === undefined ? (
            <p className="p-4 text-muted-foreground">There is no provider yet. Add one.</p>
          ) : (
            <Detail key={open.id} provider={open} />
          )}
        </div>
      </div>
    </Section>
  );
}

/** What the picker and the rows, which take one text, know a model by. */
const keyOf = ({ provider, model }: ModelSelection) => `${provider}/${model}`;

/** What was picked in the place of `was`, whose other settings stay while its model does. */
const selectionOf = ({ model: key, effort }: ModelPick, was?: ModelSelection): ModelSelection => {
  const slash = key.indexOf("/");
  const { effort: _effort, ...kept } =
    was !== undefined && keyOf(was) === key ? (was.options ?? {}) : {};
  const options = effort === undefined ? kept : { ...kept, effort };
  return {
    provider: key.slice(0, slash),
    model: key.slice(slash + 1),
    ...(Object.keys(options).length === 0 ? {} : { options }),
  };
};

/** The model of a selection that names none: the one its provider takes. */
const ITS_DEFAULT = "default";

const pickable = (page: ProvidersPage): ReadonlyArray<ModelProvider> =>
  page.providers
    .filter(({ enabled }) => enabled)
    .map((provider) => ({
      id: provider.id,
      name: provider.name,
      icon: <ProviderIcon {...iconOf(provider)} />,
      color: provider.color,
      models: provider.models
        .filter(({ hidden }) => hidden !== true)
        .map((model) => ({ ...model, id: keyOf({ provider: provider.id, model: model.id }) })),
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

const providerOf = (page: ProvidersPage, { provider }: ModelSelection) =>
  page.providers.find(({ id }) => id === provider);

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
          .map(({ id }): ModelSelection => ({ provider: id, model: ITS_DEFAULT }));
  const isOff = (pick: ModelSelection) => providerOf(page, pick)?.enabled === false;
  const picks = all.filter((pick) => !isOff(pick));
  // Those of a provider that is off keep their place at the end, for when it is on again.
  const save = (next: ReadonlyArray<ModelSelection>) =>
    void send({ type: "lineup", name: role.name, models: [...next, ...all.filter(isOff)] });
  /** Puts a pick in a row. A provider that has a row already changes places with this one. */
  const put = (index: number, picked: ModelPick) => {
    const was = picks[index];
    const next = selectionOf(picked, was);
    const other =
      was === undefined || was.provider === next.provider
        ? -1
        : picks.findIndex(({ provider }) => provider === next.provider);
    const rows = picks.flatMap((pick, at) =>
      at === index ? [next] : at === other && was !== undefined ? [was] : [pick],
    );
    save(rows.filter((pick, at) => at === index || keyOf(pick) !== keyOf(next)));
  };
  const rows = picks.map((pick, index): LineupModel => {
    const provider = providerOf(page, pick);
    // One that is signed out lists none, and what was picked of it stays.
    const isDefault = pick.model === ITS_DEFAULT;
    const model = isDefault ? provider?.defaultModel : pick.model;
    const listed = provider?.models.find(({ id }) => id === model);
    const effort = pick.options?.["effort"];
    const cooldown = page.cooldowns.find(
      (each) =>
        each.provider === pick.provider && (each.model === undefined || each.model === model),
    );
    return {
      id: keyOf(pick),
      name: provider?.name ?? pick.provider,
      icon:
        provider === undefined ? undefined : (
          <AccentIcon color={provider.color}>
            <ProviderIcon {...iconOf(provider)} />
          </AccentIcon>
        ),
      model: (
        <ModelPicker
          providers={providers}
          value={
            listed === undefined || listed.hidden === true
              ? undefined
              : {
                  model: keyOf({ provider: pick.provider, model: listed.id }),
                  effort: typeof effort === "string" ? effort : undefined,
                }
          }
          onValueChange={(next) => put(index, next)}
          favorites={page.favorites.map(keyOf)}
          label={listed !== undefined ? listed.name : isDefault ? "Its default" : pick.model}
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
  const others = providers.filter(({ id }) => !picks.some(({ provider }) => provider === id));
  return (
    <Section title={role.title} className="only:col-span-full">
      <FailureOf about={role.name} />
      <ModelLineup
        models={rows}
        onModelsChange={(next) =>
          save(next.flatMap(({ id }) => picks.filter((pick) => keyOf(pick) === id)))
        }
        onRemove={({ id }) => save(picks.filter((pick) => keyOf(pick) !== id))}
      >
        {rows.length === 0 ? (
          <p className="px-3 py-2.5 text-muted-foreground">No provider is on.</p>
        ) : others.length === 0 ? null : (
          <ModelPicker
            providers={others}
            value={undefined}
            onValueChange={(next) => save([...picks, selectionOf(next)])}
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
