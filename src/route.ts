// The routing core: from a request, the configuration and its data, the
// provider catalog, the quota and optionally the running heavy sessions, the
// ranked routes. Pure and deterministic: everything comes in as an argument.

import { CatalogError, matchModels, offersEffort, type Catalog, type Matches } from "./catalog.ts";
import { heavyOf, type Exclusion, type Routing } from "./config.ts";
import { dataModels, normalizeId, type Effort } from "./data.ts";
import { numberAt, truthAt } from "./formulas.ts";
import { findModels, findProviders, splitProvider } from "./match.ts";
import { compareOrder, orderKey, type OrderKey } from "./order.ts";
import { spareFor, type Quota } from "./quota.ts";
import { UsageError, type Request } from "./request.ts";

export interface Route {
  provider: string;
  /** The model's ID at the provider. */
  modelId: string;
  /** The model's ID in the data. */
  model: string;
  vendor: string;
  effort: Effort;
  /** The `score` formula's value. */
  score: number;
  /** The `cost` formula's value. */
  cost: number;
  /** The request's value formula's value: higher ranks first. */
  value: number;
  /** Every used column's value. */
  values: Record<string, number>;
  /** The model's tags from the configuration. */
  modelTags: string[];
  /** The policy's `cheap` holds; it ranks ahead only with enough spare and every requested tag. */
  cheap: boolean;
  bounded: boolean;
  /** The provider's `heavy`, or else the policy's, holds. */
  heavy: boolean;
  /** How many heavy sessions may run at once on the provider. */
  maxHeavy: number;
  /** Heavy sessions running on the provider, when known. */
  running?: number;
  /** Undefined when unknown. */
  spare?: number;
  blocked: boolean;
  matchedTags: string[];
  missingTags: string[];
  notes: string[];
}

/** A route that is out, and why. */
export interface Nearest extends Route {
  why: string;
}

/** A route while filtering and ranking, with what the result doesn't carry. */
interface Candidate extends Route {
  offered: boolean;
  vision: boolean;
  /** The model's normalized ID. */
  key: string;
  passesWhere: boolean;
  /** Its values in the columns of the request's order. */
  order: OrderKey;
}

/** How many routes each filter removed. */
export interface Removed {
  /** Data rows whose model none of the configured providers has. */
  noProvider: number;
  /** Routes at a provider the request doesn't want. */
  provider: number;
  /** Routes of a model that isn't among those the request wants. */
  model: number;
  excluded: number;
  /** Routes whose effort the provider doesn't offer for the model. */
  notOffered: number;
  needs: number;
  sameModel: number;
  /** Heavy routes of a provider already running its max_heavy. */
  heavyLimit: number;
  exhausted: number;
  /** Routes the request's `where` drops. */
  where: number;
  belowRange: number;
  aboveRange: number;
}

export interface RouteResult {
  /** Routes in range, best first, cut to the request's limit. */
  routes: Route[];
  /** When nothing is in range, the routes above it, best first, cut to the limit. */
  aboveRange: Route[];
  /**
   * How many routes were found before the limit, in range and above it, and
   * how many of them were left out only because another route of their
   * provider ranks higher (see `Request.limit`).
   */
  found: { routes: number; aboveRange: number; sameProvider: number };
  removed: Removed;
  /** The exclusions that removed at least one route, with their reasons. */
  excluded: Exclusion[];
  /** When there is nothing at all, up to three routes that came closest. */
  nearest: Nearest[];
  warnings: string[];
}

export interface RouteInputs {
  routing: Routing;
  catalog: Catalog;
  quota: Quota;
  /** Heavy sessions running per provider; without it, limits aren't applied. */
  running?: Record<string, number>;
}

export const MAX_NEAREST = 3;

/** How far `score` is from the range, negative below it and positive above it; 0 inside. */
function distance(score: number, request: Request): number {
  if (request.min !== undefined && score < request.min) return score - request.min;
  if (request.max !== undefined && score > request.max) return score - request.max;
  return 0;
}

/** The providers that match one of the values of `Request.providers`. No match is an error, since it leaves nothing to route to. */
function wantedProviders(value: string, providers: string[]): string[] {
  const found = findProviders(value, providers);
  if (found.length === 0) throw new UsageError([`no configured provider matches "${value}"; the providers are:`, ...providers.map((id) => `  ${id}`)].join("\n"));
  return found;
}

/** Whether a route is of a model the request wants, at the provider its value says, if any. */
type Wanted = (route: { provider: string; key: string }) => boolean;

/** The check for one of the values of `Request.models`. No matching model is an error too. */
function wantedModel(value: string, models: string[], matches: Matches, providers: string[]): Wanted {
  const keys = findModels(value, models, matches.byModel);
  if (keys.length === 0) throw new UsageError([`no model in the data matches "${value}"; the models are:`, ...models.map((id) => `  ${id}`)].join("\n"));
  const { provider } = splitProvider(value);
  const at = provider === undefined ? providers : wantedProviders(provider, providers);
  return (route) => keys.includes(route.key) && at.includes(route.provider);
}

function routeName(route: Route): string {
  return `${route.provider}/${route.modelId} ${route.effort}`;
}

function compareKeys(a: readonly (number | string)[], b: readonly (number | string)[]): number {
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left === right) continue;
    if (typeof left === "string" || typeof right === "string") return String(left) < String(right) ? -1 : 1;
    return left - right;
  }
  return 0;
}

/** The ascending sort key of a route. */
function rankKey(route: Route, routing: Routing, avoidedVendors: Set<string> | undefined): (number | string)[] {
  const { prefer, preferMinSpare, spareStep } = routing.config.policy;
  let group: number;
  let position: number;
  let cheap = 0;
  if (route.spare === undefined) {
    group = 2;
    position = 0;
  } else if (route.spare >= preferMinSpare) {
    const index = prefer.indexOf(route.provider);
    group = 0;
    position = index === -1 ? prefer.length : index;
    // Cheap only with every requested tag: cheapness must not beat a tag the
    // job asked for.
    if (!route.cheap || route.missingTags.length > 0) cheap = 1;
  } else {
    group = 1;
    position = -Math.floor(route.spare / spareStep);
  }
  return [
    avoidedVendors === undefined ? 0 : avoidedVendors.has(route.vendor) ? 1 : 0,
    group,
    cheap,
    position,
    -route.matchedTags.length,
    -route.value,
    route.cost,
    -route.score,
    routeName(route),
  ];
}

function atHeavyLimit(route: Route): boolean {
  return route.heavy && route.running !== undefined && route.running >= route.maxHeavy;
}

function notesFor(route: Route, aboveRange: boolean): string[] {
  const notes: string[] = [];
  if (aboveRange) notes.push("above range");
  if (route.bounded) notes.push("bounded work only");
  if (route.heavy) {
    notes.push(
      route.running === undefined
        ? `heavy, at most ${route.maxHeavy} at a time on ${route.provider}`
        : `heavy, ${route.running} of ${route.maxHeavy} running on ${route.provider}`,
    );
  }
  if (route.missingTags.length > 0) notes.push(`missing tags: ${route.missingTags.join(", ")}`);
  return notes;
}

/** Why a route that passed the first filters is out of the result. */
function whyOut(route: Candidate, request: Request): string {
  const reasons: string[] = [];
  if (atHeavyLimit(route)) reasons.push(`${route.running} of ${route.maxHeavy} heavy running on ${route.provider}`);
  if (route.blocked) reasons.push("exhausted");
  if (!route.passesWhere) reasons.push("fails where");
  const away = Number(distance(route.score, request).toFixed(2));
  if (away < 0) reasons.push(`below range by ${-away}`);
  if (away > 0) reasons.push(`above range by ${away}`);
  return reasons.join(", ");
}

export function route(request: Request, inputs: RouteInputs): RouteResult {
  const { routing, catalog, quota, running } = inputs;
  const { config, data, results } = routing;
  const warnings: string[] = [];
  const removed: Removed = {
    noProvider: 0,
    provider: 0,
    model: 0,
    excluded: 0,
    notOffered: 0,
    needs: 0,
    sameModel: 0,
    heavyLimit: 0,
    exhausted: 0,
    where: 0,
    belowRange: 0,
    aboveRange: 0,
  };

  const models = dataModels(data);
  const modelIds = [...models.values()].map((entry) => entry.model);
  const matches = matchModels(modelIds, config, catalog);
  if (matches.ambiguous.length > 0) throw new CatalogError(matches.ambiguous.join("\n"));
  warnings.push(...matches.missingAliases);

  const avoided = new Set<string>();
  for (const value of request.notModels) {
    const found = findModels(value, modelIds, matches.byModel);
    if (found.length === 0) warnings.push(`no model in the data matches "${value}", so it isn't avoided`);
    for (const key of found) avoided.add(key);
  }
  // With models to choose from, avoiding one only narrows the choice: its
  // vendor was asked for too.
  const avoidedVendors =
    request.notModels.length > 0 && request.models.length === 0 ? new Set([...avoided].map((key) => models.get(key)!.vendor)) : undefined;

  const providers = Object.keys(config.providers);
  const wantedModels = request.models.map((value) => wantedModel(value, modelIds, matches, providers));
  const included = request.providers.length > 0 ? request.providers.flatMap((value) => wantedProviders(value, providers)) : providers;
  const leftOut = request.notProviders.flatMap((value) => {
    const found = findProviders(value, providers);
    if (found.length === 0) warnings.push(`no configured provider matches "${value}", so it isn't left out`);
    return found;
  });

  // Candidates: every row at every configured provider that has its model.
  const all: Candidate[] = [];
  for (const row of data.rows) {
    const key = normalizeId(row.model);
    const found = matches.byModel.get(key) ?? {};
    if (Object.keys(found).length === 0) {
      removed.noProvider++;
      continue;
    }
    const entry = config.models[key];
    const modelTags = entry?.tags ?? [];
    const score = numberAt(results, row, config.formulas.score!);
    const cost = numberAt(results, row, config.formulas.cost!);
    const value = numberAt(results, row, request.value);
    const passesWhere = request.where === undefined || truthAt(results, row, request.where);
    for (const [provider, match] of Object.entries(found)) {
      const settings = config.providers[provider]!;
      const { spare, blocked } = spareFor(quota.providers[provider], row.model);
      const bounded = settings.boundedOnly.some((id) => normalizeId(id) === key) || truthAt(results, row, settings.bounded);
      const candidate: Candidate = {
        provider,
        modelId: match.id,
        model: row.model,
        vendor: row.vendor,
        effort: row.effort,
        score,
        cost,
        value,
        values: row.values,
        modelTags,
        cheap: truthAt(results, row, config.policy.cheap),
        bounded,
        heavy: truthAt(results, row, heavyOf(config, provider)),
        maxHeavy: settings.maxHeavy,
        ...(running === undefined ? {} : { running: running[provider] ?? 0 }),
        ...(spare === undefined ? {} : { spare }),
        blocked,
        matchedTags: request.tags.filter((tag) => modelTags.includes(tag)),
        missingTags: request.tags.filter((tag) => !modelTags.includes(tag)),
        notes: [],
        offered: offersEffort(match.model, row.effort),
        vision: match.model.vision,
        key,
        passesWhere,
        order: [],
      };
      candidate.order = orderKey(request.orderBy, candidate, results, row);
      all.push(candidate);
    }
  }

  let remaining = all;
  const drop = (keep: (candidate: Candidate) => boolean, counter: keyof Removed): void => {
    const kept = remaining.filter(keep);
    removed[counter] += remaining.length - kept.length;
    remaining = kept;
  };
  drop((c) => included.includes(c.provider) && !leftOut.includes(c.provider), "provider");
  if (wantedModels.length > 0) drop((c) => wantedModels.some((wanted) => wanted(c)), "model");
  const isExcluded = (entry: Exclusion, candidate: Candidate): boolean =>
    normalizeId(entry.model) === candidate.key && (entry.effort === undefined || entry.effort === candidate.effort);
  const hit = config.exclude.filter((entry) => remaining.some((candidate) => isExcluded(entry, candidate)));
  drop((c) => !config.exclude.some((entry) => isExcluded(entry, c)), "excluded");
  drop((c) => c.offered, "notOffered");
  if (request.needs.includes("vision")) drop((c) => c.vision, "needs");
  drop((c) => !avoided.has(c.key), "sameModel");
  const passed = remaining;

  drop((c) => !atHeavyLimit(c), "heavyLimit");
  drop((c) => !c.blocked, "exhausted");
  drop((c) => c.passesWhere, "where");
  const inRange: Candidate[] = [];
  const above: Candidate[] = [];
  for (const candidate of remaining) {
    const away = distance(candidate.score, request);
    if (away < 0) removed.belowRange++;
    else if (away > 0) above.push(candidate);
    else inRange.push(candidate);
  }

  const clean = (candidate: Candidate): Route => {
    const { offered: _offered, vision: _vision, key: _key, passesWhere: _passesWhere, order: _order, ...rest } = candidate;
    return rest;
  };
  // The request's order first, then the ranking.
  type Keyed = { candidate: Candidate; key: (number | string)[] };
  const keyed = (candidate: Candidate): Keyed => ({ candidate, key: rankKey(candidate, routing, avoidedVendors) });
  const compare = (a: Keyed, b: Keyed): number => compareOrder(request.orderBy, a.candidate.order, b.candidate.order) || compareKeys(a.key, b.key);
  // With a limit above 1, each provider's best route only: more routes of
  // the same provider are rarely worth choosing between.
  const bestPerProvider = request.limit > 1 && !request.everyRoute;
  const shortlist = (ranked: Route[]): { routes: Route[]; sameProvider: number } => {
    if (!bestPerProvider) return { routes: ranked, sameProvider: 0 };
    const seen = new Set<string>();
    const routes = ranked.filter((candidate) => !seen.has(candidate.provider) && seen.add(candidate.provider));
    return { routes, sameProvider: ranked.length - routes.length };
  };
  const cut = <T>(routes: T[]): T[] => (request.limit > 0 ? routes.slice(0, request.limit) : routes);
  const rank = (routes: Candidate[], aboveRange: boolean): Route[] =>
    routes
      .map(keyed)
      .sort(compare)
      .map(({ candidate }) => ({ ...clean(candidate), notes: notesFor(candidate, aboveRange) }));

  const result = { removed, excluded: hit, warnings };
  if (inRange.length > 0) {
    removed.aboveRange = above.length;
    const best = shortlist(rank(inRange, false));
    return {
      routes: cut(best.routes),
      aboveRange: [],
      found: { routes: inRange.length, aboveRange: 0, sameProvider: best.sameProvider },
      nearest: [],
      ...result,
    };
  }
  if (above.length > 0) {
    const best = shortlist(rank(above, true));
    return {
      routes: [],
      aboveRange: cut(best.routes),
      found: { routes: 0, aboveRange: above.length, sameProvider: best.sameProvider },
      nearest: [],
      ...result,
    };
  }

  const nearest = passed
    .map((candidate) => ({ ...keyed(candidate), away: Math.abs(distance(candidate.score, request)) }))
    .sort((a, b) => a.away - b.away || compare(a, b))
    .slice(0, MAX_NEAREST)
    .map(({ candidate }) => ({
      ...clean(candidate),
      // The reason already says when the heavy limit is what keeps it out.
      notes: notesFor(candidate, false).filter((note) => !(atHeavyLimit(candidate) && note.startsWith("heavy, "))),
      why: whyOut(candidate, request),
    }));
  return { routes: [], aboveRange: [], found: { routes: 0, aboveRange: 0, sameProvider: 0 }, nearest, ...result };
}
