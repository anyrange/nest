// The statements an adapter over SQL runs, from what a store asks (`StorageAdapter`): each its text
// and its values. What differs between databases is in a `Dialect`.
import type { Condition, Query, Row, Table, Value, Where } from "../StorageAdapter.ts";

export interface Dialect {
  /** A table as it is written in a statement, quoted. */
  readonly table: (name: string) => string;
  /** The placeholder of the `n`th value, from 1. */
  readonly placeholder: (n: number) => string;
  /** A column to order by, with whatever makes it order as Nest wants. */
  readonly ordered?: (column: string, query: Query) => string;
}

export interface Statement {
  readonly text: string;
  readonly values: ReadonlyArray<Value>;
}

const names = new Map<string, string>();

/**
 * A name in a statement: a column may be a word of SQL, as `key` and `window` are. The names are
 * those of the tables, which are few, and written in every statement: each is quoted once.
 */
export const quoted = (name: string): string => {
  let found = names.get(name);
  if (found === undefined) {
    found = `"${name.replaceAll(`"`, `""`)}"`;
    names.set(name, found);
  }
  return found;
};

const listed = (names: ReadonlyArray<string>): string => names.map(quoted).join(", ");

const OPERATORS = [
  ["eq", "="],
  ["gt", ">"],
  ["gte", ">="],
  ["lt", "<"],
  ["lte", "<="],
] as const;

/** Collects the values of a statement as its text is made. */
const values = (dialect: Dialect) => {
  const given: Array<Value> = [];
  return {
    given,
    add: (value: Value): string => dialect.placeholder(given.push(value)),
  };
};
type Values = ReturnType<typeof values>;

const conditionsOf = (column: string, condition: Condition, into: Values): Array<string> => {
  const name = quoted(column);
  return [
    ...OPERATORS.flatMap(([key, operator]) => {
      const value = condition[key];
      return value === undefined ? [] : [`${name} ${operator} ${into.add(value)}`];
    }),
    ...(condition.in === undefined
      ? []
      : condition.in.length === 0
        ? ["1 = 0"]
        : [`${name} IN (${condition.in.map(into.add).join(", ")})`]),
    ...(condition.isNull === undefined
      ? []
      : [`${name} IS ${condition.isNull ? "NULL" : "NOT NULL"}`]),
  ];
};

const whereOf = (where: Where, into: Values): string => {
  const all = Object.entries(where).flatMap(([column, condition]) =>
    conditionsOf(column, condition, into),
  );
  return all.length === 0 ? "" : ` WHERE ${all.join(" AND ")}`;
};

/** Every column is named, for `*` is the columns a connection last knew of. */
export const find = (dialect: Dialect, table: Table, query: Query): Statement => {
  const into = values(dialect);
  const where = whereOf(query.where ?? {}, into);
  const order = (query.orderBy ?? []).map(
    ({ column, desc }) =>
      `${dialect.ordered?.(column, query) ?? quoted(column)}${desc === true ? " DESC" : ""}`,
  );
  const limit = query.limit === undefined ? "" : ` LIMIT ${into.add(query.limit)}`;
  return {
    text: `SELECT ${listed(query.columns ?? Object.keys(table.columns))} FROM ${dialect.table(table.name)}${where}${
      order.length === 0 ? "" : ` ORDER BY ${order.join(", ")}`
    }${limit}`,
    values: into.given,
  };
};

export const count = (dialect: Dialect, table: string, where: Where): Statement => {
  const into = values(dialect);
  return {
    text: `SELECT COUNT(*) AS "count" FROM ${dialect.table(table)}${whereOf(where, into)}`,
    values: into.given,
  };
};

export const remove = (dialect: Dialect, table: string, where: Where): Statement => {
  const into = values(dialect);
  return {
    text: `DELETE FROM ${dialect.table(table)}${whereOf(where, into)}`,
    values: into.given,
  };
};

/** Adds a row, or sets the other columns of the one with its key. */
export const put = (dialect: Dialect, table: Table, row: Row): Statement => {
  const into = values(dialect);
  const columns = Object.keys(row);
  const placeholders = columns.map((column) => into.add(row[column] ?? null)).join(", ");
  const rest = columns.filter((column) => !table.key.includes(column));
  const change =
    rest.length === 0
      ? "NOTHING"
      : `UPDATE SET ${rest.map((column) => `${quoted(column)} = excluded.${quoted(column)}`).join(", ")}`;
  return {
    text: `INSERT INTO ${dialect.table(table.name)} (${listed(columns)}) VALUES (${placeholders}) ON CONFLICT (${listed(table.key)}) DO ${change}`,
    values: into.given,
  };
};

/** A column as a new table has it, by the database's name of its type. */
export const columnOf = (table: Table, name: string, type: string): string =>
  `${quoted(name)} ${type}${table.columns[name]?.nullable === true ? "" : " NOT NULL"}`;

export const keyOf = (table: Table): string => `PRIMARY KEY (${listed(table.key)})`;

export const indexOn = (columns: ReadonlyArray<string>): string => `(${listed(columns)})`;
