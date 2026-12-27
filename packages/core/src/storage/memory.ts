// `nest/storage/memory`: the store in memory, gone when Nest closes. The default when Nest is
// given no storage. Nothing is shared with another process, and a restart forgets every thread.
//
// A table is its rows in the order of its key and of each index, in arrays nobody changes once
// they are committed: a transaction copies those of the tables it writes to, and its commit puts the
// copies in their place.
import type * as Layer from "effect/Layer";

import type {
  Condition,
  Order,
  Query,
  Reader,
  Row,
  StorageAdapter,
  StorageConnection,
  StorageTx,
  Table,
  Value,
  Where,
} from "../StorageAdapter.ts";
import * as Store from "../Store.ts";

export type { StorageAdapter } from "../StorageAdapter.ts";

type Values = ReadonlyArray<Value | undefined>;

/** The order of two texts by their code points: a surrogate's own number is not its character's. */
const compareText = (a: string, b: string): number => {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index++) {
    if (a.charCodeAt(index) !== b.charCodeAt(index)) {
      // In the second half of a pair, the character begins one before.
      const at = index > 0 && a.charCodeAt(index - 1) >> 10 === 0x36 ? index - 1 : index;
      return (a.codePointAt(at) ?? 0) - (b.codePointAt(at) ?? 0);
    }
  }
  return a.length - b.length;
};

const isNull = (value: Value | undefined): boolean => value === null || value === undefined;

/** The order of two values of a column, a null before any other. */
const compare = (a: Value | undefined, b: Value | undefined): number =>
  typeof a === "number" && typeof b === "number"
    ? a - b
    : typeof a === "string" && typeof b === "string"
      ? compareText(a, b)
      : Number(!isNull(a)) - Number(!isNull(b));

const holds = (value: Value | undefined, condition: Condition): boolean => {
  if (value === null || value === undefined) {
    return condition.isNull === true;
  }
  return (
    condition.isNull !== true &&
    (condition.eq === undefined || value === condition.eq) &&
    (condition.in === undefined || condition.in.includes(value)) &&
    (condition.gt === undefined || compare(value, condition.gt) > 0) &&
    (condition.gte === undefined || compare(value, condition.gte) >= 0) &&
    (condition.lt === undefined || compare(value, condition.lt) < 0) &&
    (condition.lte === undefined || compare(value, condition.lte) <= 0)
  );
};

/** The rows of a table in the order of some columns, its key's among them: no two are alike. */
interface Ordered {
  readonly columns: ReadonlyArray<string>;
  readonly rows: Array<Row>;
}

/** How a row stands to `values`, those of the first columns of an order. */
const against = (columns: ReadonlyArray<string>, row: Row | undefined, values: Values): number => {
  for (const [index, value] of values.entries()) {
    const order = compare(row?.[columns[index] ?? ""], value);
    if (order !== 0) {
      return order;
    }
  }
  return 0;
};

/** The index of the first row at `values`, or of the first past them. */
const boundOf = ({ columns, rows }: Ordered, values: Values, past: boolean): number => {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const order = against(columns, rows[middle], values);
    if (order < 0 || (past && order === 0)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

/** Some rows of an order, from `start` to before `end`, read from the first or from the last. */
interface Range {
  readonly rows: ReadonlyArray<Row>;
  readonly start: number;
  readonly end: number;
  /** How to read them so that they come as asked; none when no way does. */
  readonly step: 1 | -1 | undefined;
}

/** What of an order the conditions leave: its equal columns, and a range of the next. */
const rangeOf = (ordered: Ordered, where: Where, orderBy: ReadonlyArray<Order>): Range => {
  const { columns, rows } = ordered;
  const equal: Array<Value> = [];
  for (const column of columns) {
    const value = where[column]?.eq;
    if (value === undefined) {
      break;
    }
    equal.push(value);
  }
  const next = where[columns[equal.length] ?? ""];
  const from = next?.gte ?? next?.gt;
  const to = next?.lte ?? next?.lt;
  const step = orderBy[0]?.desc === true ? -1 : 1;
  const inOrder = orderBy.every(
    ({ column, desc }, index) =>
      column === columns[equal.length + index] && (desc === true) === (step === -1),
  );
  return {
    rows,
    start:
      from === undefined
        ? boundOf(ordered, equal, false)
        : boundOf(ordered, [...equal, from], next?.gte === undefined),
    end:
      to === undefined
        ? boundOf(ordered, equal, true)
        : boundOf(ordered, [...equal, to], next?.lte !== undefined),
    step: inOrder ? step : undefined,
  };
};

/** Whether a range is the better one to read: fewer rows, or as many that come as asked. */
const better = (a: Range, b: Range): boolean => {
  const fewer = b.end - b.start - (a.end - a.start);
  return fewer > 0 || (fewer === 0 && a.step !== undefined && b.step === undefined);
};

const sorted = (rows: ReadonlyArray<Row>, orderBy: ReadonlyArray<Order>): Array<Row> =>
  rows.toSorted((a, b) => {
    for (const { column, desc } of orderBy) {
      const order = compare(a[column], b[column]);
      if (order !== 0) {
        return desc === true ? -order : order;
      }
    }
    return 0;
  });

/** A table's rows, in the order of its key and of each of its indexes. */
interface Rows {
  readonly table: Table;
  readonly byKey: Ordered;
  readonly orders: ReadonlyArray<Ordered>;
}

const rowsOf = (table: Table): Rows => {
  const orderOf = (columns: ReadonlyArray<string>): Ordered => ({
    columns: [...columns, ...table.key.filter((column) => !columns.includes(column))],
    rows: [],
  });
  const byKey = orderOf(table.key);
  return { table, byKey, orders: [byKey, ...table.indexes.map(({ columns }) => orderOf(columns))] };
};

const copyOf = ({ table, orders, byKey }: Rows): Rows => {
  const copies = orders.map(({ columns, rows }) => ({ columns, rows: [...rows] }));
  return { table, byKey: copies[0] ?? byKey, orders: copies };
};

const find = (
  { byKey, orders }: Rows,
  { where = {}, orderBy = [], limit = Infinity }: Query,
): Array<Row> => {
  const conditions = Object.entries(where);
  let range = rangeOf(byKey, where, orderBy);
  for (const ordered of orders) {
    const other = rangeOf(ordered, where, orderBy);
    range = better(other, range) ? other : range;
  }
  const { rows, start, end, step } = range;
  const enough = step === undefined ? Infinity : limit;
  const found: Array<Row> = [];
  for (let count = 0; count < end - start && found.length < enough; count++) {
    const row = rows[step === -1 ? end - 1 - count : start + count];
    if (
      row !== undefined &&
      conditions.every(([column, condition]) => holds(row[column], condition))
    ) {
      found.push(row);
    }
  }
  return step === undefined ? sorted(found, orderBy).slice(0, limit) : found;
};

/** Where a row is in an order, or goes. */
const placeOf = (ordered: Ordered, row: Row): number =>
  boundOf(
    ordered,
    ordered.columns.map((column) => row[column]),
    false,
  );

const take = ({ orders }: Rows, row: Row): void => {
  for (const ordered of orders) {
    ordered.rows.splice(placeOf(ordered, row), 1);
  }
};

const put = (rows: Rows, row: Row): void => {
  const { byKey, orders, table } = rows;
  const key = table.key.map((column) => row[column]);
  const old = byKey.rows[boundOf(byKey, key, false)];
  if (old !== undefined && against(byKey.columns, old, key) === 0) {
    take(rows, old);
  }
  for (const ordered of orders) {
    ordered.rows.splice(placeOf(ordered, row), 0, row);
  }
};

type Tables = ReadonlyMap<string, Rows>;

const named = (tables: Tables, name: string): Rows => {
  const rows = tables.get(name);
  if (rows === undefined) {
    throw new Error(`There is no table ${name}.`);
  }
  return rows;
};

const readerOf = (tables: () => Tables): Reader => ({
  find: (name, query) => find(named(tables(), name), query),
  count: (name, where) => find(named(tables(), name), { where }).length,
});

const connect = (): StorageConnection => {
  let committed: Tables = new Map();
  let writing = false;

  const begin = (): StorageTx | undefined => {
    if (writing) {
      return undefined;
    }
    writing = true;
    const own = new Map(committed);
    /** A table as this transaction writes it: its own copy, made the first time. */
    const written = (name: string): Rows => {
      const rows = named(own, name);
      if (rows !== committed.get(name)) {
        return rows;
      }
      const copy = copyOf(rows);
      own.set(name, copy);
      return copy;
    };
    return {
      ...readerOf(() => own),
      put: (name, row) => put(written(name), row),
      delete: (name, where) => {
        const rows = written(name);
        for (const row of find(rows, { where })) {
          take(rows, row);
        }
      },
      commit: () => {
        committed = own;
        writing = false;
      },
      rollback: () => {
        writing = false;
      },
    };
  };

  return {
    ...readerOf(() => committed),
    prepare: (tables) => {
      committed = new Map(tables.map((table) => [table.name, rowsOf(table)]));
    },
    begin,
    close: () => {},
  };
};

/** The store in memory: `createNest({ storage: memory() })`, which is also the default. */
export const memory = (): StorageAdapter => ({
  contract: 1,
  name: "memory",
  ephemeral: true,
  attachments: "memory",
  connect,
});

/** The `Store` service in memory, for an Effect program that builds its own layers. */
export const layer = (): Layer.Layer<Store.Store, Store.StoreError> => Store.layer(memory());
