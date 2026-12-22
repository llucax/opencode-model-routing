// The order a request can ask for instead of the ranking: which columns, in
// which direction, and how two routes compare by them.

import type { Config } from "./config.ts";
import { EFFORTS, type Row } from "./data.ts";
import { compile, isName, type Expr } from "./expr.ts";
import { numberAt, type Results } from "./formulas.ts";
import { UsageError } from "./request.ts";
import type { Route } from "./route.ts";

export type Direction = "asc" | "desc";

/** A column as a frontend gets it. */
export interface OrderInput {
  name: string;
  /** Undefined for the column's default direction. */
  direction?: Direction;
  /** The data column or formula to read; undefined for a route's own column. */
  expr?: Expr;
}

/** A column to order by, with its direction decided. */
export type OrderColumn = OrderInput & { direction: Direction };

/** A route's value in each column of the order; undefined when unknown. */
export type OrderKey = (number | string | undefined)[];

/**
 * The columns that come from the route itself, with their default direction:
 * the best first where one end is better. They win over a data column of the
 * same name.
 */
const ROUTE_COLUMNS: Record<string, { direction: Direction; read: (route: Route) => number | string | undefined }> = {
  provider: { direction: "asc", read: (route) => route.provider },
  model: { direction: "asc", read: (route) => route.model },
  effort: { direction: "asc", read: (route) => EFFORTS.indexOf(route.effort) },
  value: { direction: "desc", read: (route) => route.value },
  score: { direction: "desc", read: (route) => route.score },
  cost: { direction: "asc", read: (route) => route.cost },
  spare: { direction: "desc", read: (route) => route.spare },
};

/** Parses columns written as `NAME`, `NAME:asc` or `NAME:desc`. */
export function parseOrder(columns: string[]): OrderInput[] {
  return columns.map((text) => {
    const [, name, direction] = /^([^:]*?)(?::(asc|desc))?$/.exec(text) ?? [];
    if (name === undefined || !isName(name)) throw new UsageError(`invalid --order-by column "${text}": use NAME, NAME:asc or NAME:desc`);
    return {
      name,
      ...(direction === undefined ? {} : { direction: direction as Direction }),
      ...(Object.hasOwn(ROUTE_COLUMNS, name) ? {} : { expr: compile(name, "number") }),
    };
  });
}

/** Decides each column's direction. The data column that is the score goes like the score; any other goes lowest first. */
export function resolveOrder(columns: OrderInput[], config: Config): OrderColumn[] {
  const score = config.formulas.score!.node;
  return columns.map((column) => {
    const isScore = score.kind === "name" && score.name === column.name;
    const fallback = column.expr === undefined ? ROUTE_COLUMNS[column.name]!.direction : isScore ? "desc" : "asc";
    return { ...column, direction: column.direction ?? fallback };
  });
}

/** A route's values in the order's columns; `row` is its data row. */
export function orderKey(order: OrderColumn[], route: Route, results: Results, row: Row): OrderKey {
  return order.map(({ name, expr }) => (expr === undefined ? ROUTE_COLUMNS[name]!.read(route) : numberAt(results, row, expr)));
}

/** Compares two routes by the order's columns, 0 when they tie in all of them. An unknown value goes last in both directions. */
export function compareOrder(order: OrderColumn[], a: OrderKey, b: OrderKey): number {
  for (const [i, { direction }] of order.entries()) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    if (left === undefined) return 1;
    if (right === undefined) return -1;
    return left < right === (direction === "asc") ? -1 : 1;
  }
  return 0;
}

/** The order as text, one `NAME:asc` or `NAME:desc` per column. */
export function orderTexts(order: OrderColumn[]): string[] {
  return order.map(({ name, direction }) => `${name}:${direction}`);
}
