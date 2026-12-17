// What a harness itself may do, and what holds it there. Nest runs no command for an agent: an
// agent's own file and shell tools are its harness's, and the harness's own sandbox and tool list
// are what keep them in bounds. Each harness maps an access onto what it has, and says, for each
// combination, whether it holds it and by what. One table per harness does both, so what the
// catalog reports and what a session is opened with cannot disagree.
import * as Schema from "effect/Schema";

/**
 * How far the harness's own tools reach:
 *
 * - `none`: no file or shell tool of the harness's own; only the tools Nest serves.
 * - `read`: reads and searches in the workspace.
 * - `workspace`: also writes, and runs commands, inside the workspace only.
 * - `full`: everything the machine's user may do.
 */
export const Level = Schema.Literals(["none", "read", "workspace", "full"]);
export type Level = typeof Level.Type;

/**
 * Who answers what the harness asks leave for: `auto`, the access policy at once; `ask`, a
 * caller, later, while the turn waits (Nest's own tools are always allowed).
 */
export const Permissions = Schema.Literals(["auto", "ask"]);
export type Permissions = typeof Permissions.Type;

/**
 * What a dispatch whose access a harness cannot hold does: `strict` refuses it (failover skips
 * the harness, and a dispatch that no harness of its list can hold fails at once); `best` runs it
 * on what the harness can do, and records in the run what it could not.
 */
export const Enforce = Schema.Literals(["strict", "best"]);
export type Enforce = typeof Enforce.Type;

/**
 * An access, whole: its level, who answers prompts, whether the network is open, and whether the
 * harness's own shell is there. `shell: false` keeps the level's file tools and takes the shell
 * away: a reviewer of untrusted code reads with no command to run. At `none` there is never one.
 */
export const Settings = Schema.Struct({
  level: Level,
  permissions: Permissions,
  network: Schema.Boolean,
  shell: Schema.Boolean,
});
export type Settings = typeof Settings.Type;

/**
 * What keeps a harness to an access:
 *
 * - `sandbox`: the harness's own OS-level sandbox, around its shell.
 * - `tools`: the tools that would go further are not there.
 * - `prompts`: the harness asks, and Nest (or the caller) answers; it holds only as far as the
 *   harness asks.
 * - `none`: nothing: with `held`, nothing needs holding (`full` with the network on); without it,
 *   the harness cannot hold the access.
 */
export const Holder = Schema.Literals(["sandbox", "tools", "prompts", "none"]);
export type Holder = typeof Holder.Type;

/** Whether a harness holds an access, by what, and what it does instead or in addition. */
export const Holding = Schema.Struct({
  held: Schema.Boolean,
  by: Holder,
  /** What a person should know: what it cannot do, or does instead under `best`. */
  note: Schema.optional(Schema.String),
});
export type Holding = typeof Holding.Type;

/** A harness's table: whether, and how, it holds each access. A pure function of the access. */
export type Table = (settings: Settings) => Holding;

/** One row of a harness's table, as the catalog reports it. */
export const Row = Schema.Struct({ ...Settings.fields, ...Holding.fields });
export type Row = typeof Row.Type;

export const LEVELS: ReadonlyArray<Level> = ["none", "read", "workspace", "full"];
export const PERMISSIONS: ReadonlyArray<Permissions> = ["auto", "ask"];

/** The network's default for a level: open for `full`, closed below. */
export const defaultNetwork = (level: Level): boolean => level === "full";

/** The shell's default for a level: there at every level but `none`. */
export const defaultShell = (level: Level): boolean => level !== "none";

/** An access from its parts, with the network's and the shell's defaults. */
export const settings = (options: {
  readonly level: Level;
  readonly permissions: Permissions;
  readonly network?: boolean | undefined;
  readonly shell?: boolean | undefined;
}): Settings => ({
  level: options.level,
  permissions: options.permissions,
  network: options.network ?? defaultNetwork(options.level),
  // `none` has no tool of the harness's own, so no shell either.
  shell: options.level === "none" ? false : (options.shell ?? defaultShell(options.level)),
});

/**
 * Every access, in the order a table is reported: by level, then permissions, then network, then
 * shell (only without one at `none`).
 */
export const all: ReadonlyArray<Settings> = LEVELS.flatMap((level) =>
  PERMISSIONS.flatMap((permissions) =>
    [false, true].flatMap((network) =>
      (level === "none" ? [false] : [true, false]).map((shell): Settings => ({
        level,
        permissions,
        network,
        shell,
      })),
    ),
  ),
);

/** A harness's whole table, as rows. */
export const rows = (table: Table): ReadonlyArray<Row> =>
  all.map((access) => ({ ...access, ...table(access) }));

/** An access in words: `read, permissions ask, network on`, and `, no shell` without one. */
export const describe = (access: Settings): string =>
  `${access.level}, permissions ${access.permissions}, network ${access.network ? "on" : "off"}${access.shell || access.level === "none" ? "" : ", no shell"}`;

/** Whether nothing needs holding: `full`, answered at once, with the network on and a shell. */
export const isOpen = (access: Settings): boolean =>
  access.level === "full" && access.permissions === "auto" && access.network && access.shell;

export const held = (by: Holder, note?: string): Holding => ({
  held: true,
  by,
  ...(note === undefined ? {} : { note }),
});

export const notHeld = (note: string): Holding => ({ held: false, by: "none", note });

/**
 * The table of a harness that says nothing of its own: one that holds only as far as it asks
 * (`prompts`), as an ACP agent does in a mode that asks. It cannot take its tools away, so
 * `none` is not held.
 */
export const promptsOnly: Table = (access) => {
  if (access.level === "none") {
    return notHeld("It cannot take its own tools away.");
  }
  if (isOpen(access)) {
    return held("none");
  }
  return held(
    "prompts",
    access.shell
      ? "Only as far as it asks leave."
      : "Only as far as it asks leave: a command it asks to run is refused.",
  );
};

const RANK: Readonly<Record<Level, number>> = { none: 0, read: 1, workspace: 2, full: 3 };

/** The lower of two levels. */
export const lower = (a: Level, b: Level): Level => (RANK[a] <= RANK[b] ? a : b);

/**
 * Whether `access` may do more than `bound`: a higher level, or the network or a shell `bound`
 * does not have. Permissions are not compared: see `fewerApprovals`.
 */
export const exceeds = (
  access: Omit<Settings, "permissions">,
  bound: Omit<Settings, "permissions">,
): boolean =>
  RANK[access.level] > RANK[bound.level] ||
  (access.network && !bound.network) ||
  (access.shell && !bound.shell);

/** Whether `permissions` asks for fewer approvals than `bound`: `auto` where `bound` asks. */
export const fewerApprovals = (permissions: Permissions, bound: Permissions): boolean =>
  permissions === "auto" && bound === "ask";

/** A harness that has no tools of its own (a test's): it holds every access by its tool list. */
export const toolsOnly: Table = (access) => (isOpen(access) ? held("none") : held("tools"));
