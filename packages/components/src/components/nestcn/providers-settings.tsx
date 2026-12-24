"use client";

// The settings page of an app that runs agents of several providers: which there are and in what
// order, each one's account, plan, models and command, and the lists of models that work goes to.
// It is given a page and tells each change as data, so a host has one read and one write. What a
// change comes to shows at once; one that fails goes back, and says why.
import { PlusIcon, RefreshCwIcon } from "lucide-react";
import {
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
import { ProviderForm } from "@/components/nestcn/provider-form";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { ProviderModels } from "@/components/nestcn/provider-models";
import { ProviderRow } from "@/components/nestcn/provider-row";
import { ProviderSignIn } from "@/components/nestcn/provider-sign-in";
import { ReorderGrip } from "@/components/nestcn/reorder-grip";
import { UsageLimit } from "@/components/nestcn/usage-limits";
import { Button } from "@/components/ui/button";
import { useReorder } from "@/hooks/use-reorder";
import { applyChange, ownModelId } from "@/lib/providers-page";
import type {
  Lineup,
  LineupPick,
  ProviderChanges,
  ProviderInfo,
  ProviderModel,
  ProvidersChange,
  ProvidersPage,
} from "@/lib/providers-page";
import { cn } from "@/lib/utils";

/** What a list of models is for: `default`, `router`, `reviewer`. */
export interface LineupRole {
  readonly name: string;
  readonly title: string;
  readonly description?: string | undefined;
}

/** The list of work that names no other: one of any other name falls back to it. */
const DEFAULT = "default";

const DEFAULT_ROLES: ReadonlyArray<LineupRole> = [
  {
    name: DEFAULT,
    title: "New threads",
    description: "The first answers. The next one does when it cannot.",
  },
];

interface Failure {
  /** The provider or the list it was about. */
  readonly about: string | undefined;
  readonly message: string;
}

interface Context {
  readonly page: ProvidersPage;
  readonly send: (change: ProvidersChange) => void;
  /** The providers being asked how they are; `*` while all are. */
  readonly checking: ReadonlySet<string>;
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

const aboutOf = (change: ProvidersChange): string | undefined =>
  "id" in change ? change.id : change.type === "lineup" ? change.name : undefined;

const messageOf = (error: unknown): string =>
  error instanceof Error && error.message !== "" ? error.message : "It was not saved. Try again.";

function Root({
  providers,
  kinds,
  lineups,
  favorites,
  cooldowns = NO_COOLDOWNS,
  onChange,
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
  }) {
  const given = useMemo(
    () => ({ providers, kinds, lineups, favorites, cooldowns }),
    [providers, kinds, lineups, favorites, cooldowns],
  );
  const [page, expect] = useOptimistic(given, applyChange);
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<Failure>();
  const send = useCallback(
    (change: ProvidersChange) => {
      const asked = change.type === "check" ? (change.id ?? ALL) : undefined;
      const note = (is: boolean) =>
        setChecking((was) => {
          const next = new Set(was);
          if (asked !== undefined) {
            next[is ? "add" : "delete"](asked);
          }
          return next;
        });
      note(true);
      setFailure(undefined);
      startTransition(async () => {
        expect(change);
        try {
          await onChange(change);
        } catch (error) {
          setFailure({ about: aboutOf(change), message: messageOf(error) });
        } finally {
          note(false);
        }
      });
    },
    [expect, onChange],
  );
  const context = useMemo(
    () => ({ page, send, checking, failure }),
    [page, send, checking, failure],
  );
  return (
    <PageContext value={context}>
      <div
        data-slot="providers-settings"
        className={cn("@container flex min-w-0 flex-col gap-10 text-[13px]", className)}
        {...props}
      />
    </PageContext>
  );
}

/** A part of the page: what it is, what to do about all of it, and its rows. */
function Section({
  title,
  description,
  actions,
  children,
  className,
  ...props
}: Omit<ComponentProps<"section">, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      data-slot="providers-settings-section"
      className={cn("flex min-w-0 flex-col gap-3", className)}
      {...props}
    >
      <div className="flex min-w-0 items-end gap-3">
        <div className="min-w-0 flex-1">
          <h3 id={id} className="text-sm font-medium">
            {title}
          </h3>
          {description === undefined ? null : (
            <p className="mt-0.5 text-pretty text-muted-foreground">{description}</p>
          )}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

function FailureOf({ about }: { readonly about: string | undefined }) {
  const { failure } = usePage();
  return failure === undefined || failure.about !== about ? null : (
    <p role="alert" className="text-destructive">
      {failure.message}
    </p>
  );
}

/** A group of a provider's settings, its name beside it where there is room. */
function Group({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-2.5 @xl:grid-cols-[7rem_minmax(0,1fr)] @xl:gap-6">
      <h4 className="leading-5 font-medium @xl:font-normal @xl:text-muted-foreground">{title}</h4>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </div>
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

/** How much is left of the fullest window. */
const leftOf = ({ limits }: ProviderInfo): number | undefined =>
  limits.length === 0
    ? undefined
    : Math.max(0, Math.round(100 - Math.max(...limits.map(({ usedPercent }) => usedPercent))));

const SWITCH_AT = [5, 10, 20, 30, 50];

/** With how much of its plan left the next model of a list is taken. */
function SwitchAt({
  value,
  onValueChange,
}: {
  readonly value: number | undefined;
  readonly onValueChange: (value: number | null) => void;
}) {
  const id = useId();
  const choices = [...new Set([...SWITCH_AT, ...(value === undefined ? [] : [value])])].toSorted(
    (a, b) => a - b,
  );
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <label htmlFor={id}>Switch to the next model</label>
      <select
        id={id}
        value={value ?? ""}
        onChange={(event) =>
          onValueChange(event.target.value === "" ? null : Number(event.target.value))
        }
        className="h-8 rounded-lg border border-input bg-background px-2 text-[13px] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <option value="">At its limit</option>
        {choices.map((percent) => (
          <option key={percent} value={percent}>
            At {percent}% left
          </option>
        ))}
      </select>
    </div>
  );
}

/** Removes a provider, asked twice. */
function Remove({ name, onRemove }: { readonly name: string; readonly onRemove: () => void }) {
  const [asked, setAsked] = useState(false);
  return asked ? (
    <span className="flex items-center gap-2">
      <Button type="button" size="sm" variant="destructive" autoFocus onClick={onRemove}>
        Remove {name}
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setAsked(false)}>
        Keep it
      </Button>
    </span>
  ) : (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className="text-muted-foreground"
      onClick={() => setAsked(true)}
    >
      Remove
    </Button>
  );
}

/** All there is to set of one provider. */
function ProviderSettings({ provider }: { readonly provider: ProviderInfo }) {
  const { page, send, checking } = usePage();
  const { id, name, account, enabled, fields, limits, models, signIn, status } = provider;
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
  const who = [account?.email, account?.organization, account?.plan].filter(
    (part) => part !== undefined,
  );
  return (
    <div className="flex min-w-0 flex-col gap-7">
      {provider.message === undefined || status === "signed_out" ? null : (
        <p className={cn(status === "failed" ? "text-destructive" : "text-muted-foreground")}>
          {provider.message}
        </p>
      )}
      <FailureOf about={id} />
      {!enabled || signIn === undefined || status === "not_installed" ? null : (
        <Group title="Account">
          <ProviderSignIn
            state={signIn}
            signedIn={status === "ready"}
            onSignIn={(method) => send({ type: "sign-in", id, method })}
            onAnswer={(answer) => send({ type: "answer", id, ...answer })}
            onCancel={() => send({ type: "cancel", id })}
            onSignOut={() => send({ type: "sign-out", id })}
          >
            {who.length === 0 ? undefined : (
              <span className="text-foreground">{who.join(" · ")}</span>
            )}
          </ProviderSignIn>
        </Group>
      )}
      {limits.length === 0 ? null : (
        <Group title="Plan">
          {limits.map((limit) => (
            <UsageLimit key={limit.id} window={limit} />
          ))}
          <SwitchAt value={provider.switchAt} onValueChange={(switchAt) => update({ switchAt })} />
        </Group>
      )}
      {enabled ? (
        <Group title="Models">
          <ProviderModels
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
      <Group title="Setup">
        <ProviderForm
          fields={fields}
          value={{ ...provider, label: name }}
          onSave={(changes) => update(changes)}
        />
        {fields.includes("env") ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            <h5>Variables</h5>
            <EnvEditor env={provider.env} onSave={(env) => update({ env })} />
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            {enabled ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={checking.has(id)}
                onClick={() => send({ type: "check", id })}
              >
                <RefreshCwIcon aria-hidden />
                Check again
              </Button>
            ) : null}
            {provider.version === undefined ? null : (
              <span className="text-xs text-muted-foreground">
                Version {provider.version.replace(/^v/, "")}
              </span>
            )}
          </span>
          {provider.source === "added" ? (
            <Remove name={name} onRemove={() => send({ type: "remove", id })} />
          ) : null}
        </div>
      </Group>
    </div>
  );
}

/** One provider: its row, with all there is to set under it. */
function Provider({
  provider,
  grip,
  className,
}: {
  readonly provider: ProviderInfo;
  /** What it is moved by. */
  readonly grip?: ReactNode;
  readonly className?: string | undefined;
}) {
  const { page, send, checking } = usePage();
  const { id, name, account, status } = provider;
  const cooldown = page.cooldowns.find(({ ref }) => ref === id);
  const left = leftOf(provider);
  return (
    <ProviderRow.Root
      provider={provider.kind ?? id}
      status={status}
      checking={checking.has(id) || (checking.has(ALL) && status !== "off")}
      className={className}
    >
      <ProviderRow.Header>
        {grip}
        <ProviderRow.Trigger>
          <ProviderRow.Icon />
          <ProviderRow.Title>{name}</ProviderRow.Title>
          <ProviderRow.Detail>{account?.email ?? account?.organization}</ProviderRow.Detail>
          <ProviderRow.Status className={cn(cooldown !== undefined && "text-warning-foreground")}>
            {cooldown === undefined
              ? left === undefined
                ? undefined
                : `${left}% left`
              : `Limit until ${timeOf(cooldown.until)}`}
          </ProviderRow.Status>
        </ProviderRow.Trigger>
        <ProviderRow.Toggle
          aria-label={`Use ${name}`}
          onCheckedChange={(enabled) => send({ type: "update", id, changes: { enabled } })}
        />
      </ProviderRow.Header>
      <ProviderRow.Content>
        <ProviderSettings provider={provider} />
      </ProviderRow.Content>
    </ProviderRow.Root>
  );
}

/** Every provider, in the order they are looked through. */
function Providers({
  title = "Providers",
  description,
  ...props
}: Omit<ComponentProps<typeof Section>, "title" | "children"> & { title?: ReactNode }) {
  const { page, send, checking } = usePage();
  const { items, list, isHeld, gripProps, said } = useReorder<ProviderInfo, HTMLOListElement>({
    items: page.providers,
    idOf: ({ id }) => id,
    nameOf: ({ name }) => name,
    onReorder: (providers) => send({ type: "order", ids: providers.map(({ id }) => id) }),
  });
  const ids = page.providers.map(({ id }) => id);
  const { failure } = usePage();
  // What is about no row there is: one that could not be added.
  const loose = failure?.about !== undefined && !ids.includes(failure.about);
  const isLineup = page.lineups.some(({ name }) => name === failure?.about);
  return (
    <Section
      title={title}
      description={description}
      actions={
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="Check every provider again"
            title="Check every provider again"
            disabled={checking.has(ALL)}
            onClick={() => send({ type: "check" })}
          >
            <RefreshCwIcon aria-hidden />
          </Button>
          {page.kinds.length === 0 ? null : (
            <AddProvider
              kinds={page.kinds}
              taken={ids}
              onAdd={(provider) => send({ type: "add", ...provider })}
            >
              <Button type="button" size="sm" variant="outline">
                <PlusIcon aria-hidden />
                Add provider
              </Button>
            </AddProvider>
          )}
        </div>
      }
      {...props}
    >
      <FailureOf about={undefined} />
      {loose && !isLineup ? <FailureOf about={failure?.about} /> : null}
      <ol ref={list} className="flex min-w-0 flex-col gap-1.5">
        {items.map((provider, index) => (
          <li key={provider.id} className={cn(isHeld(provider) && "relative z-10")}>
            <Provider
              provider={provider}
              grip={<ReorderGrip {...gripProps(index)} />}
              className={cn(isHeld(provider) && "border-ring shadow-md")}
            />
          </li>
        ))}
      </ol>
      <span role="status" className="sr-only">
        {said}
      </span>
    </Section>
  );
}

const pickable = (page: ProvidersPage): ReadonlyArray<ModelProvider> =>
  page.providers
    .filter(({ enabled }) => enabled)
    .map((provider) => ({
      id: provider.id,
      name: provider.name,
      icon: <ProviderIcon of={provider.kind ?? provider.id} />,
      models: provider.models
        .filter(({ hidden }) => hidden !== true)
        .map(({ id, name, efforts, defaultEffort }) => ({ id, name, efforts, defaultEffort })),
      unavailable:
        provider.status === "ready"
          ? undefined
          : provider.status === "signed_out"
            ? "Not signed in"
            : (provider.message ?? "It cannot run"),
    }));

/** One list of models, for one thing. */
function LineupOf({ role }: { readonly role: LineupRole }) {
  const { page, send } = usePage();
  const lineup: Lineup = page.lineups.find(({ name }) => name === role.name) ?? {
    name: role.name,
    models: [],
  };
  const save = (models: ReadonlyArray<LineupPick>) =>
    send({ type: "lineup", name: role.name, models });
  const providers = useMemo(() => pickable(page), [page]);
  const rowOf = ({ model: ref, effort }: LineupPick): LineupModel => {
    const provider = page.providers.find(({ id }) => ref === id || ref.startsWith(`${id}/`));
    const model = provider?.models.find(({ id }) => id === ref);
    const cooldown = page.cooldowns.find((each) => each.ref === ref || each.ref === provider?.id);
    const label = model?.efforts?.find(({ id }) => id === effort)?.label ?? effort;
    return {
      id: ref,
      name: model?.name ?? (ref === provider?.id ? provider.name : ref),
      provider: provider?.kind ?? provider?.id,
      effort: label,
      detail:
        cooldown === undefined ? undefined : (
          <button
            type="button"
            onClick={() => send({ type: "retry", ref: cooldown.ref })}
            className="shrink-0 rounded-sm text-xs underline decoration-foreground/30 underline-offset-3 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            Try now
          </button>
        ),
      unavailable:
        provider === undefined
          ? "No such provider"
          : provider.status === "off"
            ? "Off"
            : provider.status === "signed_out"
              ? "Sign-in needed"
              : provider.status !== "ready"
                ? "Cannot run"
                : cooldown === undefined
                  ? undefined
                  : `Limit until ${timeOf(cooldown.until)}`,
    };
  };
  const add = ({ model, effort }: ModelPick) => {
    const next = { model, ...(effort === undefined ? {} : { effort }) };
    save(
      lineup.models.some((each) => each.model === model)
        ? lineup.models.map((each) => (each.model === model ? next : each))
        : [...lineup.models, next],
    );
  };
  return (
    <Section
      title={role.title}
      description={role.description}
      actions={
        <ModelPicker
          providers={providers}
          value={undefined}
          onValueChange={add}
          favorites={page.favorites}
          label="Add a model"
          className="shrink-0"
        />
      }
    >
      <FailureOf about={role.name} />
      {lineup.models.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-3 py-3 text-muted-foreground">
          {role.name === DEFAULT
            ? "Nothing chosen: the first provider that is ready answers, on its own default."
            : "Nothing chosen: the same models as for new threads."}
        </p>
      ) : (
        <ModelLineup
          keepOne={false}
          models={lineup.models.map(rowOf)}
          onModelsChange={(rows) =>
            save(rows.flatMap(({ id }) => lineup.models.filter(({ model }) => model === id)))
          }
          onRemove={({ id }) => save(lineup.models.filter(({ model }) => model !== id))}
        />
      )}
    </Section>
  );
}

/** The lists of models: one for each role, and any other that is saved. */
function Lineups({ roles = DEFAULT_ROLES }: { readonly roles?: ReadonlyArray<LineupRole> }) {
  const { page } = usePage();
  const others = page.lineups
    .filter(({ name }) => !roles.some((role) => role.name === name))
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map(({ name }) => ({ name, title: name.charAt(0).toUpperCase() + name.slice(1) }));
  return [...roles, ...others].map((role) => <LineupOf key={role.name} role={role} />);
}

/** The whole page. */
function Settings({
  roles,
  ...props
}: Omit<ComponentProps<typeof Root>, "children"> & {
  /** What the lists of models are for. Default: `default`, for new threads. */
  roles?: ReadonlyArray<LineupRole> | undefined;
}) {
  return (
    <Root {...props}>
      <Providers />
      <Lineups {...(roles === undefined ? {} : { roles })} />
    </Root>
  );
}

Settings.displayName = "ProvidersSettings";
Root.displayName = "ProvidersSettings.Root";
Section.displayName = "ProvidersSettings.Section";
Providers.displayName = "ProvidersSettings.Providers";
Lineups.displayName = "ProvidersSettings.Lineups";

export const ProvidersSettings = Object.assign(Settings, { Root, Section, Providers, Lineups });
