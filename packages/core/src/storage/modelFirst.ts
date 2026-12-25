// The store's schema version 8, over the rows of a store before it: agents become presets and jobs,
// `harness/model` texts become selections, and a thread's key is its project's. Events are rewritten
// with the projections, so a feed read from the start and a row say the same.
//
// It reads what older Nests wrote, whose schemas are gone, and so takes each value for what it is
// and leaves what it does not know as it finds it.
/* oxlint-disable quality/no-unknown-returns, quality/no-unsafe-dictionary-type -- JSON in, JSON out: the schemas of now decode it when it is read. */
import * as Predicate from "effect/Predicate";

type Json = Readonly<Record<string, unknown>>;
type Value = string | number | null;

/** The writer's connection, in the transaction the migrations run in. */
export interface Rows {
  readonly db: { readonly exec: (sql: string) => void };
  readonly all: (sql: string, ...values: Array<Value>) => ReadonlyArray<Json>;
  readonly run: (sql: string, ...values: Array<Value>) => unknown;
}

const BATCH = 500;

/** The agent a run went to without naming one: a run of neither a preset nor a job now. */
const NO_AGENT = "default";

const isJson = (value: unknown): value is Json =>
  Predicate.isObject(value) && !Array.isArray(value);

const listOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const parse = (text: unknown): Json => {
  const value: unknown = typeof text === "string" ? JSON.parse(text) : undefined;
  return isJson(value) ? value : {};
};

/** `value` without `keys`, and with the fields of `added` that are something. */
const changed = (value: Json, keys: ReadonlyArray<string>, added: Json): Json =>
  Object.fromEntries(
    [
      ...Object.entries(value).filter(([key]) => !keys.includes(key) && !(key in added)),
      ...Object.entries(added),
    ].filter(([, field]) => field !== undefined),
  );

// --- models ----------------------------------------------------------------------------------------

/** `harness/model`, or a harness alone for its default, as a selection. */
const selectionOf = (ref: string, options?: Json): Json => {
  const slash = ref.indexOf("/");
  return {
    provider: slash === -1 ? ref : ref.slice(0, slash),
    model: slash === -1 ? "default" : ref.slice(slash + 1) || "default",
    ...(options === undefined || Object.keys(options).length === 0 ? {} : { options }),
  };
};

/** An entry of a list: a ref, or `{ model, effort }`; with the settings given beside the list. */
const entryOf = (entry: unknown, options: unknown): ReadonlyArray<Json> => {
  const ref = isJson(entry) ? entry["model"] : entry;
  if (typeof ref !== "string" || ref === "") {
    return [];
  }
  const effort = isJson(entry) ? entry["effort"] : undefined;
  return [
    selectionOf(ref, {
      ...(isJson(options) ? options : {}),
      ...(typeof effort === "string" ? { effort } : {}),
    }),
  ];
};

const entriesOf = (entries: unknown, options: unknown): ReadonlyArray<Json> =>
  listOf(entries).flatMap((entry) => entryOf(entry, options));

/** A ref as a selection; what is not one stays as it is. */
const modelOf = (ref: unknown, among: ReadonlyArray<Json> = []): unknown => {
  if (typeof ref !== "string" || ref === "") {
    return ref === "" ? undefined : ref;
  }
  const plain = selectionOf(ref);
  return (
    among.find(
      ({ provider, model }) => provider === plain["provider"] && model === plain["model"],
    ) ?? plain
  );
};

/** What a dispatch or a schedule was to run on: `model` with `options`, or `models`. */
const choiceOf = ({ model, models, options }: Json): unknown => {
  if (typeof models === "string") {
    return { list: models };
  }
  if (Array.isArray(models)) {
    const entries = entriesOf(models, options);
    return entries.length === 0 ? undefined : entries;
  }
  return typeof model === "string" ? entryOf(model, options)[0] : model;
};

const usageOf = (byModel: unknown): unknown =>
  isJson(byModel)
    ? Object.entries(byModel).map(([ref, usage]) => ({ ...selectionOf(ref), usage }))
    : byModel;

// --- toolkits --------------------------------------------------------------------------------------

const TOOLKITS: Readonly<Record<string, string>> = { orchestration: "delegation" };

const namesNow = (toolkits: unknown): ReadonlyArray<unknown> | undefined =>
  Array.isArray(toolkits)
    ? toolkits.map((name: unknown) => (typeof name === "string" ? (TOOLKITS[name] ?? name) : name))
    : undefined;

const delegationOf = (given: unknown): unknown => {
  // Switched on with nothing said, it had the defaults of then.
  const options = given === true ? {} : given;
  if (!isJson(options)) {
    return options;
  }
  const { models, read, message } = options;
  return changed(options, ["agents", "message", "models", "read"], {
    models: models === true ? "any" : Array.isArray(models) ? entriesOf(models, {}) : "inherit",
    ...(read === "project" || message === "project" ? { reach: "project" } : {}),
    // It was given only where it was asked for.
    worktrees: options["worktrees"] === true,
  });
};

const schedulesOf = (options: unknown): unknown =>
  isJson(options)
    ? changed(options, ["agents"], {
        presets: options["agents"],
        toolkits: namesNow(options["toolkits"]),
      })
    : options;

const optionsOf = (name: string, options: unknown): unknown =>
  name === "orchestration"
    ? delegationOf(options)
    : name === "schedules"
      ? schedulesOf(options)
      : options;

const toolkitsOf = (toolkits: unknown): unknown =>
  isJson(toolkits)
    ? Object.fromEntries(
        Object.entries(toolkits).map(([name, options]) => [
          TOOLKITS[name] ?? name,
          optionsOf(name, options),
        ]),
      )
    : toolkits;

const ceilingOf = (ceiling: unknown): unknown =>
  isJson(ceiling) ? { ...ceiling, toolkits: namesNow(ceiling["toolkits"]) ?? [] } : ceiling;

// --- errors ----------------------------------------------------------------------------------------

const REASONS: Readonly<Record<string, string>> = {
  model_and_models: "invalid_model",
  no_harness: "no_provider",
  not_an_agent: "is_a_job",
  unknown_harness: "unknown_provider",
  wrong_agent: "invalid_preset",
};

const reasonOf = (reason: unknown): unknown =>
  typeof reason === "string" ? (REASONS[reason] ?? reason) : reason;

/** The error a run or a compaction failed with, as `Errors.ts` reads it now. */
const errorOf = (error: unknown): unknown => {
  if (!isJson(error)) {
    return error;
  }
  switch (error["_tag"]) {
    case "UnknownAgent":
      return changed(error, ["agent"], { _tag: "UnknownPreset", preset: error["agent"] });
    case "UnknownHarness":
      return changed(error, ["harness"], { _tag: "UnknownProvider", provider: error["harness"] });
    case "InvalidDispatch":
      return changed(error, ["agent", "harness"], {
        reason: reasonOf(error["reason"]),
        preset: error["agent"],
        provider: error["harness"],
        ...(error["reason"] === "wrong_agent" ? { issues: error["message"] } : {}),
      });
    case "NoResult":
      return changed(error, ["agent"], {
        preset: error["agent"] === NO_AGENT ? undefined : error["agent"],
      });
    case "ModelsExhausted":
      return {
        ...error,
        attempts: listOf(error["attempts"]).map((attempt) =>
          isJson(attempt)
            ? { ...attempt, model: modelOf(attempt["model"]), kind: reasonOf(attempt["kind"]) }
            : attempt,
        ),
      };
    default:
      return error;
  }
};

// --- agents ----------------------------------------------------------------------------------------

/** What stands for an agent of another machine is `<agent>@<machine>`. */
const isElsewhere = (agent: unknown): boolean => typeof agent === "string" && agent.includes("@");

/** What `agent` is recorded as now. */
type Named = (agent: unknown) => Json;

const namedBy =
  (jobs: ReadonlySet<string>): Named =>
  (agent) =>
    typeof agent !== "string" || agent === NO_AGENT
      ? {}
      : jobs.has(agent) || isElsewhere(agent)
        ? { job: agent }
        : { preset: agent };

/** The creation data of a thread that stands for one on another machine. */
const threadDataOf = (agent: unknown, data: unknown): unknown =>
  isElsewhere(agent) && isJson(data)
    ? changed(data, ["agent"], data["agent"] === NO_AGENT ? {} : { preset: data["agent"] })
    : data;

/** A run's own data, of one that stands for a run on another machine. */
const runDataOf = (agent: unknown, data: unknown): unknown => {
  if (!isElsewhere(agent) || !isJson(data)) {
    return data;
  }
  const { model, effort } = data;
  return changed(data, ["effort", "model"], { model: entryOf({ model, effort }, {})[0] });
};

/** What a turn takes: the children that ended, each with what it ran as. */
const inputOf = (input: unknown, named: Named): unknown =>
  isJson(input) && Array.isArray(input["settled"])
    ? {
        ...input,
        settled: input["settled"].map((child: unknown) =>
          isJson(child) ? changed(child, ["agent"], named(child["agent"])) : child,
        ),
      }
    : input;

// --- documents and events ---------------------------------------------------------------------------

const sessionOf = (session: unknown): unknown =>
  isJson(session) ? { ...session, model: modelOf(session["model"]) } : session;

/** What a run's row and its `run.started` both have. */
const runFields = (run: Json, named: Named): Json =>
  changed(run, ["agent", "modelOptions"], {
    ...named(run["agent"]),
    input: inputOf(run["input"], named),
    models: entriesOf(run["models"], run["modelOptions"]),
    runData: runDataOf(run["agent"], run["runData"]),
    toolkits: toolkitsOf(run["toolkits"]),
    ceiling: ceilingOf(run["ceiling"]),
  });

const runDoc = (run: Json, named: Named): Json => {
  const fields = runFields(run, named);
  return changed(fields, [], {
    model: modelOf(run["model"], entriesOf(run["models"], run["modelOptions"])),
    usageByModel: usageOf(run["usageByModel"]),
    error: errorOf(run["error"]),
    resumeInput: inputOf(run["resumeInput"], named),
  });
};

const threadDoc = (thread: Json, keyOf: KeyOf): Json => {
  const forked = thread["forkedFrom"];
  return changed(thread, ["agent"], {
    key: keyOf(thread["project"], thread["agent"], thread["key"]),
    data: threadDataOf(thread["agent"], thread["data"]),
    forkedFrom: isJson(forked)
      ? changed(forked, [], { session: sessionOf(forked["session"]) })
      : forked,
  });
};

const scheduleDoc = (
  schedule: Json,
  named: Named,
  threadOf: (run: unknown) => unknown,
  keyOf: KeyOf,
): Json => {
  const { madeBy: maker, notify, threadKey } = schedule;
  const thread = isJson(maker) ? threadOf(maker["run"]) : undefined;
  return changed(schedule, ["agent", "models", "options", "toolkits"], {
    ...named(schedule["agent"]),
    model: choiceOf(schedule),
    threadKey: keyOf(schedule["project"], schedule["agent"], threadKey),
    ceiling: ceilingOf(schedule["ceiling"]),
    notify: isJson(notify)
      ? changed(notify, [], { ceiling: ceilingOf(notify["ceiling"]) })
      : undefined,
    madeBy: isJson(maker) && thread !== undefined ? { thread, run: maker["run"] } : undefined,
  });
};

/** What of an event's run its models are read with: its list, and the one trying at that moment. */
interface Tried {
  readonly list: ReadonlyArray<Json>;
  readonly current: Json | undefined;
}

/** The events that name an agent, a model, a toolkit or an error, and what each is now. */
const EVENTS: Readonly<Record<string, (event: Json, named: Named, tried: Tried) => Json>> = {
  "thread.created": (event) =>
    changed(event, ["agent"], { data: threadDataOf(event["agent"], event["data"]) }),
  "thread.forked": (event) => changed(event, [], { session: sessionOf(event["session"]) }),
  "run.started": runFields,
  "attempt.started": (event, _, { list }) => ({ ...event, model: modelOf(event["model"], list) }),
  "attempt.failed": (event, _, { list }) => ({ ...event, model: modelOf(event["model"], list) }),
  "attempt.skipped": (event, _, { list }) => ({
    ...event,
    model: modelOf(event["model"], list),
    kind: reasonOf(event["kind"]),
  }),
  "turn.started": (event, named, { list, current }) => {
    // The model by the name its harness gave it, which says nothing of whose it is.
    const said = event["model"];
    const base = current ?? list[0];
    return changed(event, [], {
      input: inputOf(event["input"], named),
      model:
        typeof said === "string" && said !== "" && base !== undefined
          ? { ...base, model: said }
          : modelOf(said, list),
    });
  },
  "context.handoff": (event, _, { list }) => ({
    ...event,
    model: modelOf(event["model"], list),
    from: listOf(event["from"]).map((ref) => modelOf(ref)),
  }),
  "run.resumed": (event, named) => changed(event, [], { input: inputOf(event["input"], named) }),
  "step.started": (event) => (event["kind"] === "agent" ? { ...event, kind: "delegate" } : event),
  "run.succeeded": (event, _, { list }) =>
    changed(event, [], { model: modelOf(event["model"], list) }),
  "run.failed": (event) => ({ ...event, error: errorOf(event["error"]) }),
  "compaction.failed": (event) => ({ ...event, error: errorOf(event["error"]) }),
  usage: (event) => changed(event, [], { model: modelOf(event["model"]) }),
};

// --- the migration -----------------------------------------------------------------------------------

/** Rewrites a column of each of a table's rows, some at a time, by the row's number. */
const rewrite = (
  c: Rows,
  table: {
    readonly name: string;
    readonly id: string;
    readonly column: string;
    readonly where?: string;
  },
  change: (value: Json, row: Json) => Json,
): void => {
  const { name, id, column, where = "1" } = table;
  let after = 0;
  while (true) {
    const rows = c.all(
      `SELECT ${id} AS row_number, * FROM ${name} WHERE ${id} > ? AND ${where} ORDER BY ${id} LIMIT ${BATCH}`,
      after,
    );
    for (const row of rows) {
      const at = Number(row["row_number"]);
      const before = row[column];
      const text = JSON.stringify(change(parse(before), row));
      if (text !== before) {
        c.run(`UPDATE ${name} SET ${column} = ? WHERE ${id} = ?`, text, at);
      }
      after = at;
    }
    if (rows.length < BATCH) {
      return;
    }
  }
};

const placeOf = (project: unknown, key: string) => JSON.stringify([project, key]);

/** What a thread's key is now, by its project, its agent and what it was. */
type KeyOf = (project: unknown, agent: unknown, key: unknown) => unknown;

/**
 * A key was its agent's own in a project, and is its project's now: of agents that used one key,
 * the one whose thread was last used keeps it, and each other's becomes `<agent>:<key>`. A deleted
 * thread's gives way to any other's, but is renamed too: both may have been there at one time.
 */
const keysNow = (c: Rows): KeyOf => {
  const used = c.all(
    `SELECT project, agent, key FROM threads WHERE key IS NOT NULL
     GROUP BY project, agent, key
     ORDER BY MIN(deleted_at IS NOT NULL), MAX(updated_at) DESC, agent`,
  );
  const taken = new Set(used.map(({ project, key }) => placeOf(project, String(key))));
  const owners = new Map<string, unknown>();
  for (const { project, agent, key } of used) {
    const place = placeOf(project, String(key));
    owners.set(place, owners.get(place) ?? agent);
  }
  const renamed = new Map<string, string>();
  return (project, agent, key) => {
    if (typeof key !== "string") {
      return key;
    }
    const owner = owners.get(placeOf(project, key));
    if (owner === undefined || owner === agent) {
      return key;
    }
    const whose = JSON.stringify([project, agent, key]);
    let free = renamed.get(whose);
    if (free === undefined) {
      free = `${String(agent)}:${key}`;
      while (taken.has(placeOf(project, free))) {
        free = `${free}~`;
      }
      taken.add(placeOf(project, free));
      renamed.set(whose, free);
    }
    return free;
  };
};

export const migrate = (c: Rows): void => {
  // A job is run by no model, and was dispatched with none.
  const jobs = new Set(
    c
      .all("SELECT DISTINCT agent FROM runs WHERE json_array_length(doc, '$.models') = 0")
      .map(({ agent }) => String(agent)),
  );
  const named = namedBy(jobs);
  const keyOf = keysNow(c);

  // Before the runs' rows, which still have their models as they were.
  const runs = new Map<string, Tried>();
  const triedBy = (run: string): Tried => {
    const found = runs.get(run);
    if (found !== undefined) {
      return found;
    }
    const [row] = c.all("SELECT doc FROM runs WHERE id = ?", run);
    const doc = parse(row?.["doc"]);
    const tried = {
      list: entriesOf(doc["models"], doc["modelOptions"]),
      current: undefined,
    };
    runs.set(run, tried);
    return tried;
  };
  rewrite(
    c,
    {
      name: "events",
      id: "gseq",
      column: "payload",
      where: `type IN (${Object.keys(EVENTS)
        .map((type) => `'${type}'`)
        .join(", ")})`,
    },
    (event, row) => {
      const type = String(row["type"]);
      const run = String(row["run_id"]);
      const tried = triedBy(run);
      const now = EVENTS[type]?.(event, named, tried) ?? event;
      if (type === "attempt.started" && isJson(now["model"])) {
        runs.set(run, { ...tried, current: now["model"] });
      }
      return type === "thread.created"
        ? changed(now, [], { key: keyOf(event["project"], event["agent"], event["key"]) })
        : now;
    },
  );

  c.db.exec(`
    DROP INDEX threads_key;
    ALTER TABLE runs ADD COLUMN preset TEXT;
    ALTER TABLE runs ADD COLUMN job TEXT;
  `);
  const threadOf = (run: unknown) =>
    typeof run === "string"
      ? c.all("SELECT thread_id FROM runs WHERE id = ?", run)[0]?.["thread_id"]
      : undefined;
  rewrite(c, { name: "schedules", id: "rowid", column: "doc" }, (doc) =>
    scheduleDoc(doc, named, threadOf, keyOf),
  );
  rewrite(c, { name: "runs", id: "rowid", column: "doc" }, (doc) => runDoc(doc, named));
  rewrite(c, { name: "threads", id: "rowid", column: "doc" }, (doc) => threadDoc(doc, keyOf));
  rewrite(c, { name: "workspaces", id: "rowid", column: "doc" }, (doc) =>
    changed(doc, ["agent"], {}),
  );
  rewrite(c, { name: "follows", id: "rowid", column: "doc" }, (doc) =>
    changed(doc, [], { ceiling: ceilingOf(doc["ceiling"]) }),
  );
  c.db.exec(`
    UPDATE runs SET preset = json_extract(doc, '$.preset'), job = json_extract(doc, '$.job');
    UPDATE threads SET key = json_extract(doc, '$.key');
    ALTER TABLE runs DROP COLUMN agent;
    ALTER TABLE threads DROP COLUMN agent;
    ALTER TABLE schedules DROP COLUMN agent;
    CREATE UNIQUE INDEX threads_key ON threads (project, key)
      WHERE key IS NOT NULL AND deleted_at IS NULL;
  `);

  for (const { key, doc } of c.all("SELECT key, doc FROM settings WHERE key LIKE 'models/%'")) {
    const list = parse(doc);
    c.run(
      "UPDATE settings SET doc = ? WHERE key = ?",
      JSON.stringify({ models: entriesOf(list["models"], list["options"]) }),
      String(key),
    );
  }
  for (const { doc } of c.all("SELECT doc FROM settings WHERE key = 'favorites'")) {
    const favorites: unknown = typeof doc === "string" ? JSON.parse(doc) : [];
    c.run(
      "UPDATE settings SET doc = ? WHERE key = 'favorites'",
      JSON.stringify(entriesOf(favorites, {})),
    );
  }
};
