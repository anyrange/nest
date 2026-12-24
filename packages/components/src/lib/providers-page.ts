// What a settings page of providers shows and does, as plain data: `ProvidersPage` is all it
// draws, `ProvidersChange` a thing a person did on it. They hold no function and no React, so both
// go over any wire. `applyChange` is what the page shows while a change is on its way.

export interface SignInMethod {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
}

/** What the person is to do now. An answer names it by its `id`. */
export type SignInStep =
  | {
      readonly type: "browser";
      readonly id: string;
      readonly url: string;
      /** The page is opened once the person agreed: the next step has it without this. */
      readonly requiresConsent: boolean;
      /** The page ends with a code to bring back. */
      readonly acceptsCode: boolean;
    }
  | {
      readonly type: "deviceCode";
      readonly id: string;
      readonly url: string;
      readonly userCode: string;
    }
  | {
      readonly type: "credentials";
      readonly id: string;
      readonly fields: ReadonlyArray<{
        readonly name: string;
        readonly label: string;
        readonly secret: boolean;
      }>;
    };

export interface SignInState {
  readonly phase:
    | "idle"
    | "starting"
    | "waiting"
    | "verifying"
    | "signing_out"
    | "succeeded"
    | "failed"
    | "cancelled";
  /** The ways to sign in; none where it can only be done elsewhere. */
  readonly methods: ReadonlyArray<SignInMethod>;
  readonly canSignOut: boolean;
  /** The sign-in under way, which an answer names. */
  readonly flow?: string | undefined;
  readonly interaction?: SignInStep | undefined;
  /** Why it failed, or an answer was not taken. */
  readonly message?: string | undefined;
}

export interface SignInAnswer {
  readonly flow: string;
  readonly interaction: string;
  readonly response:
    | { readonly type: "browser"; readonly action: "accept" | "decline" }
    | { readonly type: "code"; readonly code: string }
    | { readonly type: "credentials"; readonly values: Readonly<Record<string, string>> };
}

/** What of how a provider runs may be set. */
export type ProviderField = "command" | "args" | "home" | "env";

/** How a provider is. `off` is a person's doing; `failed` says why in `message`. */
export type ProviderStatus =
  | "ready"
  | "signed_out"
  | "not_installed"
  | "failed"
  | "off"
  | "checking";

/** A variable as it is kept: its value, or the name its secret is kept by. */
export type EnvValue = { readonly value: string } | { readonly secret: string };

/** A variable as it is given: its value, one to keep secret, or one that is kept already. */
export type EnvInput = string | { readonly secretValue: string } | { readonly secret: string };

export interface ProviderModel {
  /** What a list names it by: `claude/claude-opus-5-5`. */
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
  /** Left out of the pickers. */
  readonly hidden?: boolean | undefined;
  /** Added by a person, and not listed by its provider. */
  readonly custom?: boolean | undefined;
  /** In tokens. */
  readonly contextWindow?: number | undefined;
  readonly efforts?: ReadonlyArray<{ readonly id: string; readonly label: string }> | undefined;
  readonly defaultEffort?: string | undefined;
}

export interface ProviderInfo {
  readonly id: string;
  readonly name: string;
  /** What it is, for its icon: `claude`. Default: its id. */
  readonly kind?: string | undefined;
  /** One that was `added` can be removed. */
  readonly source: "built-in" | "code" | "added";
  /** The agent of a registry it was added from: its icon is found by it, else at `icon`. */
  readonly from?: { readonly agent: string; readonly icon?: string | undefined } | undefined;
  readonly enabled: boolean;
  readonly status: ProviderStatus;
  readonly message?: string | undefined;
  readonly version?: string | undefined;
  /** Whether its program can be installed, or updated, from here. */
  readonly canInstall?: boolean | undefined;
  /** The newer version its program can be brought to. */
  readonly update?: string | undefined;
  readonly account?:
    | {
        readonly email?: string | undefined;
        readonly organization?: string | undefined;
      }
    | undefined;
  readonly models: ReadonlyArray<ProviderModel>;
  /** The id of the one it runs on when none is named. */
  readonly defaultModel?: string | undefined;
  readonly signIn?: SignInState | undefined;
  readonly fields: ReadonlyArray<ProviderField>;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly home?: string | undefined;
  readonly env: Readonly<Record<string, EnvValue>>;
}

/** A provider there may be more of. */
export interface ProviderKind {
  readonly id: string;
  readonly label: string;
  readonly fields: ReadonlyArray<ProviderField>;
  readonly required: ReadonlyArray<ProviderField>;
}

/** An agent there is to add, from a registry of them. */
export interface ListedAgent {
  readonly id: string;
  readonly name: string;
  readonly version?: string | undefined;
  readonly description?: string | undefined;
  /** The address of its icon: a shape, which is drawn in the text's color. */
  readonly icon?: string | undefined;
  /** What it is run by; none where it has no build for the machine. */
  readonly by?: "npx" | "uvx" | "download" | undefined;
}

export interface LineupPick {
  readonly model: string;
  readonly effort?: string | undefined;
}

export interface Lineup {
  readonly name: string;
  readonly models: ReadonlyArray<LineupPick>;
}

/** A model that met its limit, or, by its provider's id, all of that provider's. */
export interface Cooldown {
  readonly ref: string;
  readonly until: string;
}

export interface ProvidersPage {
  readonly providers: ReadonlyArray<ProviderInfo>;
  readonly kinds: ReadonlyArray<ProviderKind>;
  readonly lineups: ReadonlyArray<Lineup>;
  readonly favorites: ReadonlyArray<string>;
  readonly cooldowns: ReadonlyArray<Cooldown>;
}

/** `null` takes a setting away; one left out stays. */
export interface ProviderChanges {
  readonly label?: string | null | undefined;
  readonly command?: string | null | undefined;
  readonly args?: ReadonlyArray<string> | null | undefined;
  readonly home?: string | null | undefined;
  readonly env?: Readonly<Record<string, EnvInput | null>> | undefined;
  readonly enabled?: boolean | undefined;
  /** By the provider's own names for them: `claude-opus-5-5`. */
  readonly hiddenModels?: ReadonlyArray<string> | null | undefined;
  readonly customModels?:
    | ReadonlyArray<{ readonly id: string; readonly label?: string | undefined }>
    | null
    | undefined;
}

export type ProvidersChange =
  | {
      readonly type: "add";
      readonly id: string;
      readonly settings: ProviderChanges & { readonly kind: string };
    }
  /** Add an agent the registry has. */
  | { readonly type: "add-from-registry"; readonly agent: string }
  /** Install its program, or bring it to its newest version. */
  | { readonly type: "install"; readonly id: string }
  | { readonly type: "update"; readonly id: string; readonly changes: ProviderChanges }
  | { readonly type: "remove"; readonly id: string }
  | { readonly type: "order"; readonly ids: ReadonlyArray<string> }
  /** Ask it again what it is; all of them without an `id`. */
  | { readonly type: "check"; readonly id?: string | undefined }
  /** With no models, the list goes. */
  | { readonly type: "lineup"; readonly name: string; readonly models: ReadonlyArray<LineupPick> }
  | { readonly type: "favorites"; readonly models: ReadonlyArray<string> }
  /** Try a model that met its limit again now. */
  | { readonly type: "retry"; readonly ref: string }
  | { readonly type: "sign-in"; readonly id: string; readonly method?: string | undefined }
  | ({ readonly type: "answer"; readonly id: string } & SignInAnswer)
  | { readonly type: "cancel"; readonly id: string }
  | { readonly type: "sign-out"; readonly id: string };

/** What a provider's icon is found by, and an image for one that has none here. */
export const iconOf = ({
  id,
  kind,
  from,
}: Pick<ProviderInfo, "id" | "kind" | "from">): {
  readonly of: string;
  readonly src: string | undefined;
} => ({ of: from?.agent ?? kind ?? id, src: from?.icon });

/** A model by its provider's own name for it: what `hiddenModels` and `customModels` have. */
export const ownModelId = (provider: string, model: string): string =>
  model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;

/**
 * What takes away all that was set of a provider, but for its switch; `undefined` where nothing
 * was. One that was added has no default to go back to: it is removed.
 */
export const resetOf = (
  provider: ProviderInfo,
  kinds: ReadonlyArray<ProviderKind>,
): ProviderChanges | undefined => {
  const { source, kind, name, command, args, home, env, models } = provider;
  if (source === "added") {
    return undefined;
  }
  // What the host's code named only the host can tell.
  const usual = source === "built-in" ? kinds.find(({ id }) => id === kind)?.label : undefined;
  const variables = Object.keys(env);
  const changed =
    (usual !== undefined && name !== usual) ||
    [command, args, home].some((each) => each !== undefined) ||
    variables.length > 0 ||
    models.some(({ hidden, custom }) => hidden === true || custom === true);
  return changed
    ? {
        label: null,
        command: null,
        args: null,
        home: null,
        env: Object.fromEntries(variables.map((variable) => [variable, null])),
        hiddenModels: null,
        customModels: null,
      }
    : undefined;
};

/** The providers to update for all to be at their newest: one for each program. */
export const updatesOf = (providers: ReadonlyArray<ProviderInfo>): ReadonlyArray<ProviderInfo> => {
  const programs = new Map<string, ProviderInfo>();
  for (const provider of providers) {
    const { id, kind, from, command, enabled, update } = provider;
    // Two accounts of one kind run the same program, and two agents of a registry do not.
    const program = JSON.stringify([from === undefined ? (kind ?? id) : id, command]);
    if (enabled && update !== undefined && !programs.has(program)) {
      programs.set(program, provider);
    }
  }
  return [...programs.values()];
};

const setting = <T>(change: T | null | undefined, was: T | undefined): T | undefined =>
  change === undefined ? was : (change ?? undefined);

const envWith = (
  env: ProviderInfo["env"],
  changes: NonNullable<ProviderChanges["env"]>,
): ProviderInfo["env"] => {
  const next: Record<string, EnvValue> = { ...env };
  for (const [name, change] of Object.entries(changes)) {
    if (change === null) {
      delete next[name];
    } else if (typeof change === "string") {
      next[name] = { value: change };
    } else {
      next[name] = { secret: "secret" in change ? change.secret : name };
    }
  }
  return next;
};

const modelsWith = (
  { id, models }: ProviderInfo,
  { hiddenModels, customModels }: ProviderChanges,
): ReadonlyArray<ProviderModel> => {
  const hidden = hiddenModels === undefined ? undefined : new Set(hiddenModels);
  const kept =
    customModels === undefined
      ? models
      : [
          ...models.filter((model) => model.custom !== true),
          ...(customModels ?? []).map((model) => ({
            id: `${id}/${model.id}`,
            name: model.label ?? model.id,
            custom: true,
          })),
        ];
  return hidden === undefined
    ? kept
    : kept.map((model) => ({ ...model, hidden: hidden.has(ownModelId(id, model.id)) }));
};

const providerWith = (provider: ProviderInfo, changes: ProviderChanges): ProviderInfo => {
  const enabled = changes.enabled ?? provider.enabled;
  return {
    ...provider,
    enabled,
    status: enabled ? (provider.enabled ? provider.status : "ready") : "off",
    name: setting(changes.label, provider.name) ?? provider.name,
    command: setting(changes.command, provider.command),
    args: setting(changes.args, provider.args),
    home: setting(changes.home, provider.home),
    env: changes.env === undefined ? provider.env : envWith(provider.env, changes.env),
    models: modelsWith(provider, changes),
  };
};

/** The page as a change leaves it, as far as that can be told before the change is made. */
export const applyChange = (page: ProvidersPage, change: ProvidersChange): ProvidersPage => {
  switch (change.type) {
    case "update":
      return {
        ...page,
        providers: page.providers.map((provider) =>
          provider.id === change.id ? providerWith(provider, change.changes) : provider,
        ),
      };
    case "remove":
      return { ...page, providers: page.providers.filter(({ id }) => id !== change.id) };
    case "order": {
      const place = (id: string) => {
        const at = change.ids.indexOf(id);
        return at === -1 ? change.ids.length : at;
      };
      return {
        ...page,
        providers: page.providers.toSorted((a, b) => place(a.id) - place(b.id)),
      };
    }
    case "lineup": {
      const { name, models } = change;
      const others = page.lineups.filter((lineup) => lineup.name !== name);
      return { ...page, lineups: models.length === 0 ? others : [...others, { name, models }] };
    }
    case "favorites":
      return { ...page, favorites: change.models };
    case "retry":
      return { ...page, cooldowns: page.cooldowns.filter(({ ref }) => ref !== change.ref) };
    // What comes of these only the host can say.
    case "add":
    case "add-from-registry":
    case "install":
    case "check":
    case "sign-in":
    case "answer":
    case "cancel":
    case "sign-out":
      return page;
  }
};
