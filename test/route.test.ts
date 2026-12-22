import { describe, expect, test } from "bun:test";
import { CatalogError } from "../src/catalog.ts";
import { computeQuota, unknownQuota, type WindowState } from "../src/quota.ts";
import { buildRequest, describeJobs, parseRange, splitList, UsageError } from "../src/request.ts";
import { parseOrder } from "../src/order.ts";
import { route, type Route, type RouteInputs } from "../src/route.ts";
import { compile } from "../src/expr.ts";
import { configOnly, editedConfig, fixtureCatalog, fixtureConfigText, fixtureData, fixtureText, routeFixture, routing, staleConfigText } from "./helpers.ts";

const names = (routes: Route[]) => routes.map((r) => `${r.provider}/${r.modelId} ${r.effort}`);
const req = (input: Parameters<typeof buildRequest>[0] = {}, selected = fixtureData()) => buildRequest(input, selected.config, 0);
const window = (spare: number, fields: Partial<WindowState> = {}): WindowState =>
  ({ name: "w", label: "w", percentRemaining: 50, secondsToReset: 3600, spare, blocked: false, ...fields });
function withWindows(windows: Record<string, WindowState[]>, selected = fixtureData()): RouteInputs {
  const quota = unknownQuota(selected.config, "test");
  for (const [provider, value] of Object.entries(windows)) quota.providers[provider] = { provider, windows: value };
  return { routing: selected, catalog: fixtureCatalog, quota };
}

describe("stale model references", () => {
  test("routing ignores references to models and efforts the data lacks", () => {
    const stale = routing(fixtureText, staleConfigText);
    for (const input of [{}, { job: "implement" }, { score: "55+" }]) {
      const quota = { "github-copilot": [window(-5)], anthropic: [window(30, { label: "Acme Big Weekly" })] };
      const clean = route(req(input), withWindows(quota));
      const result = route(req(input, stale), withWindows(quota, stale));
      expect(names(result.routes)).toEqual(names(clean.routes));
      expect(result.routes.map((r) => r.bounded)).toEqual(clean.routes.map((r) => r.bounded));
      expect(result.excluded).toEqual([]);
      expect(result.warnings).toEqual(clean.warnings);
    }
  });
});

describe("requests", () => {
  test("parses inclusive decimal score ranges, lists and rejects invalid ranges", () => {
    expect(parseRange("40.5-47.2")).toEqual({ min: 40.5, max: 47.2 });
    expect(parseRange("60+")).toEqual({ min: 60 });
    expect(splitList(["code, review", "", "docs"])).toEqual(["code", "review", "docs"]);
    for (const value of ["47-40", "-1+", "bad"]) expect(() => parseRange(value)).toThrow(UsageError);
  });
  test("jobs supply score and tags, explicit score or even empty tags replace them", () => {
    expect(req({ job: "implement" })).toMatchObject({ job: "implement", min: 40, max: 47, tags: ["code"], limit: 0 });
    expect(req({ job: "implement", score: "50+", tags: [] })).toMatchObject({ min: 50, tags: [] });
    expect(req({ job: "implement", score: "50+", tags: [] }).max).toBeUndefined();
    expect(req({ job: "implement", tags: ["review", "review"], limit: 2 }).tags).toEqual(["review"]);
    expect(describeJobs(fixtureData().config)).toContain("  implement  40-47 code: Implement a defined task");
  });
  test("unknown jobs, tags and needs explain available choices", () => {
    expect(() => req({ job: "unknown" })).toThrow(/unknown job "unknown"; the jobs are:\n  implement/);
    expect(() => req({ tags: ["unknown"] })).toThrow(/unknown tag "unknown"; the known tags are:/);
    expect(() => req({ needs: ["audio"] })).toThrow('unknown need "audio"; the known needs are: vision');
    expect(() => req({ limit: -1 })).toThrow(UsageError);
    expect(() => req({ limit: 1.1 })).toThrow(UsageError);
    expect(req({ limit: 0 }).limit).toBe(0);
  });
});

describe("candidate selection and ranking", () => {
  test("every configured and offered model/effort, unknown quota ranks by cost and score", () => {
    const result = routeFixture();
    expect(names(result.routes)).toEqual([
      "github-copilot/zed-lite medium", "openai/zed-lite medium", "anthropic/acme-small low",
      "github-copilot/vista-1 medium", "anthropic/acme-small high", "anthropic/acme-big low",
      "github-copilot/acme-big.1 low", "github-copilot/zed-pro high", "openai/zed-pro high",
      "github-copilot/zed-pro xhigh", "openai/zed-pro xhigh", "anthropic/acme-big high",
      "github-copilot/acme-big.1 high",
    ]);
    expect(result.found).toEqual({ routes: 13, aboveRange: 0, sameProvider: 0 });
    expect(Object.values(result.removed).every((count) => count === 0)).toBe(true);
  });
  test("ties are deterministic regardless of CSV order", () => {
    const selected = fixtureData();
    const first = names(routeFixture().routes);
    selected.data.rows.reverse();
    expect(names(routeFixture({}, { routing: selected }).routes)).toEqual(first);
  });
  test("route carries the data, aliases, tags, derived bounds and notes", () => {
    const result = routeFixture({ tags: ["review", "docs"] });
    const selected = result.routes.find((r) => r.provider === "github-copilot" && r.modelId === "acme-big.1" && r.effort === "low")!;
    expect(selected).toMatchObject({ model: "Acme Big", vendor: "acme", values: { quality: 40, price: 1 },
      score: 40, cost: 1, bounded: true, heavy: false, maxHeavy: 1, matchedTags: ["review"], missingTags: ["docs"] });
    expect(selected.notes).toEqual(["bounded work only", "missing tags: docs"]);
  });
  test("unmatched rows count once, not for every provider", () => {
    const only = routing(fixtureText, configOnly("github-copilot"));
    const result = routeFixture({}, { routing: only });
    expect(result.routes).toHaveLength(6);
    expect(result.removed.noProvider).toBe(2); // Acme Small's two data rows have no provider.
    expect(result.routes.every((r) => r.provider === "github-copilot")).toBe(true);
  });
  test("quota groups: preferred, low spare, unknown, cheap and tags", () => {
    const baseline = route(req({ tags: ["review", "code"] }), withWindows({
      anthropic: [window(15)], openai: [window(50)], "github-copilot": [window(-20)],
    }));
    expect(baseline.routes[0]!.provider).toBe("anthropic");
    expect(baseline.routes.filter((r) => r.provider === "github-copilot").at(-1)!.spare).toBe(-20);
    expect(baseline.routes.find((r) => r.model === "Acme Small")!.notes).toContain("missing tags: review");
    expect(route(req(), withWindows({ anthropic: [window(-8)], openai: [window(30)] })).routes[0]!.provider).toBe("openai");
  });
});

describe("filters and fallback", () => {
  test("bounds are inclusive, below removed, above set aside if anything is in range", () => {
    const result = routeFixture({ score: "40-47" });
    expect(new Set(result.routes.map((r) => r.score))).toEqual(new Set([40, 45, 47]));
    expect(result.found).toEqual({ routes: 6, aboveRange: 0, sameProvider: 0 });
    expect(result.removed).toMatchObject({ belowRange: 3, aboveRange: 4 });
  });
  test("above-range fallback and nearest after every route is below", () => {
    const above = routeFixture({ score: "33-33", limit: 2, everyRoute: true });
    expect(above.aboveRange).toHaveLength(2);
    expect(above.found.aboveRange).toBe(12);
    expect(above.aboveRange.every((r) => r.notes[0] === "above range")).toBe(true);
    const below = routeFixture({ score: "100+" });
    expect(below.routes).toEqual([]);
    expect(below.aboveRange).toEqual([]);
    expect(below.removed.belowRange).toBe(13);
    expect(below.nearest[0]!.why).toContain("below range");
  });
  test("limit slices after ranking and reports counts before the slice", () => {
    const full = routeFixture({ score: "40-47" });
    const limited = routeFixture({ score: "40-47", limit: 1 });
    expect(limited.routes).toEqual(full.routes.slice(0, 1));
    expect(limited.found).toEqual(full.found);
    expect(routeFixture({ score: "40-47", limit: 0 }).routes).toHaveLength(6);
  });
  test("a limit above 1 keeps only each provider's best route, a limit of 1 or 0 or every-route keep them all", () => {
    const every = routeFixture({ score: "40-47", limit: 0 });
    expect(names(every.routes)).toEqual([
      "github-copilot/vista-1 medium", "anthropic/acme-small high", "anthropic/acme-big low",
      "github-copilot/acme-big.1 low", "github-copilot/zed-pro high", "openai/zed-pro high",
    ]);
    const best = routeFixture({ score: "40-47", limit: 5 });
    expect(names(best.routes)).toEqual(["github-copilot/vista-1 medium", "anthropic/acme-small high", "openai/zed-pro high"]);
    // Counts stay before everything: what was found, and what only a better route of its provider hid.
    expect(best.found).toEqual({ routes: 6, aboveRange: 0, sameProvider: 3 });
    expect(best.routes.map((r) => r.provider)).toEqual(["github-copilot", "anthropic", "openai"]);
    // The collapse comes before the limit: two providers' best routes, not the first two routes.
    const two = routeFixture({ score: "40-47", limit: 2 });
    expect(names(two.routes)).toEqual(names(best.routes).slice(0, 2));
    expect(two.found).toEqual(best.found);
    expect(routeFixture({ score: "40-47", limit: 5, everyRoute: true }).routes).toEqual(every.routes.slice(0, 5));
    expect(routeFixture({ score: "40-47", limit: 5, everyRoute: true }).found.sameProvider).toBe(0);
    const one = routeFixture({ score: "40-47", limit: 1 });
    expect(one.routes).toEqual(every.routes.slice(0, 1));
    expect(one.found.sameProvider).toBe(0);
    expect(every.found.sameProvider).toBe(0);
  });
  test("the best route per provider is the first ranked one, not the cheapest, and a provider is a provider ID", () => {
    // Anthropic's spare is high, so it ranks first, with its own best route first among its routes.
    const inputs = withWindows({ anthropic: [window(50)], openai: [window(-30)], "github-copilot": [window(-60)] });
    const best = route(req({ score: "40-47", limit: 3 }), inputs);
    const all = route(req({ score: "40-47", limit: 0 }), inputs);
    for (const kept of best.routes) expect(kept).toEqual(all.routes.find((r) => r.provider === kept.provider)!);
    expect(best.routes.map((r) => r.provider)).toEqual(["anthropic", "openai", "github-copilot"]);
    // The same model at two providers stays two routes.
    expect(best.routes.filter((r) => r.model === "Zed Pro")).toHaveLength(1);
    const same = route(req({ score: "47-47", limit: 3 }), inputs);
    expect(names(same.routes)).toEqual(["openai/zed-pro high", "github-copilot/zed-pro high"]);
  });
  test("the above-range fallback keeps each provider's best route too", () => {
    const best = routeFixture({ score: "33-33", limit: 4 });
    expect(best.routes).toEqual([]);
    expect(names(best.aboveRange)).toEqual(["github-copilot/zed-lite medium", "openai/zed-lite medium", "anthropic/acme-small high"]);
    expect(best.found).toEqual({ routes: 0, aboveRange: 12, sameProvider: 9 });
    expect(best.aboveRange.every((r) => r.notes[0] === "above range")).toBe(true);
  });
  test("tags are soft; capability filters by catalog vision", () => {
    const tags = routeFixture({ tags: ["review", "code"] });
    expect(tags.routes[0]!.matchedTags).toHaveLength(2);
    expect(tags.routes).toHaveLength(13);
    const vision = routeFixture({ needs: ["vision"] });
    expect(names(vision.routes)).toEqual(["github-copilot/vista-1 medium"]);
    expect(vision.removed.needs).toBe(12);
  });
  test("notModels matches data and provider-qualified aliases; other vendors rank before avoided vendor", () => {
    const result = routeFixture({ notModels: ["github-copilot/acme-big.1"] });
    expect(result.removed.sameModel).toBe(4);
    expect(result.routes.every((r) => r.model !== "Acme Big")).toBe(true);
    expect(result.routes.slice(0, 3).every((r) => r.vendor !== "acme")).toBe(true);
    expect(routeFixture({ notModels: ["ghost"] }).warnings).toEqual(['no model in the data matches "ghost", so it isn\'t avoided']);
    expect(routeFixture({ notModels: ["zed"] }).removed.sameModel).toBe(6);
  });
  test("models keeps the routes of any model given, at the provider given with it, if any", () => {
    const result = routeFixture({ models: ["big", "Vista"] });
    expect(new Set(result.routes.map((r) => r.model))).toEqual(new Set(["Acme Big", "Vista"]));
    expect(result.removed.model).toBe(8);
    expect(names(routeFixture({ models: ["github/zed lite", "small"] }).routes)).toEqual([
      "github-copilot/zed-lite medium", "anthropic/acme-small low", "anthropic/acme-small high",
    ]);
    const both = routeFixture({ models: ["acme"], notModels: ["big"] });
    expect(names(both.routes)).toEqual(["anthropic/acme-small low", "anthropic/acme-small high"]);
    expect(both.removed).toMatchObject({ model: 7, sameModel: 4 });
    // Avoiding a model among chosen ones doesn't put its vendor last.
    const chosen = names(routeFixture({ models: ["zed", "acme"] }).routes).filter((name) => !name.includes("acme-big"));
    expect(names(routeFixture({ models: ["zed", "acme"], notModels: ["big"] }).routes)).toEqual(chosen);
    expect(names(routeFixture({ notModels: ["big", "vista"] }).routes)).not.toEqual(chosen);
    expect(() => routeFixture({ models: ["big", "ghost"] })).toThrow('no model in the data matches "ghost"; the models are:\n  Acme Big\n  Acme Small\n');
    expect(() => routeFixture({ models: ["ghost/big"] })).toThrow('no configured provider matches "ghost"');
  });
  test("providers and notProviders keep and leave out providers", () => {
    const providers = (input: Parameters<typeof routeFixture>[0]) => [...new Set(routeFixture(input).routes.map((r) => r.provider))].sort();
    expect(providers({ providers: ["github"] })).toEqual(["github-copilot"]);
    expect(providers({ providers: ["openai", "anthropic"] })).toEqual(["anthropic", "openai"]);
    expect(providers({ notProviders: ["copilot"] })).toEqual(["anthropic", "openai"]);
    expect(providers({ providers: ["open", "github"], notProviders: ["copilot"] })).toEqual(["openai"]);
    expect(routeFixture({ notProviders: ["github"] }).removed.provider).toBe(6);
    expect(() => routeFixture({ providers: ["ghost"] })).toThrow('no configured provider matches "ghost"; the providers are:\n  anthropic\n');
    const unknown = routeFixture({ notProviders: ["ghost"] });
    expect(unknown.routes).toHaveLength(13);
    expect(unknown.warnings).toEqual(['no configured provider matches "ghost", so it isn\'t left out']);
  });
  test("the model and provider filters apply to the above-range fallback and the nearest routes", () => {
    const above = routeFixture({ score: "33-33", models: ["zed"], providers: ["openai"] });
    expect(names(above.aboveRange).sort()).toEqual(["openai/zed-lite medium", "openai/zed-pro high", "openai/zed-pro xhigh"]);
    expect(names(routeFixture({ score: "100+", models: ["vista"] }).nearest)).toEqual(["github-copilot/vista-1 medium"]);
  });
  test("all-model and effort exclusions apply before effort availability", () => {
    const selected = routing(fixtureText, `${editedConfig('bounded_only = ["Acme Big"]', 'bounded_only = ["Acme Big"]')}\n[[exclude]]\nmodel = "Acme Small"\nreason = "old"\n[[exclude]]\nmodel = "Zed Pro"\neffort = "high"\nreason = "slow"\n`);
    const result = routeFixture({}, { routing: selected });
    expect(result.removed.excluded).toBe(4);
    expect(result.excluded).toHaveLength(2);
    expect(names(result.routes)).not.toContain("openai/zed-pro high");
  });
  test("unoffered efforts count, and none is offered even without variants", () => {
    const catalog = { source: "test", providers: structuredClone(fixtureCatalog.providers) };
    catalog.providers.anthropic!["acme-big"]!.efforts = ["high"];
    const selected = routing(`${fixtureText}Zed Lite,zed,none,2000-01-03,32,0.1\n`);
    const result = routeFixture({}, { routing: selected, catalog });
    expect(result.removed.notOffered).toBe(1);
    expect(names(result.routes)).toContain("openai/zed-lite none");
  });
  test("running heavy sessions enforce max_heavy only when running is known", () => {
    expect(routeFixture().routes.some((r) => r.provider === "anthropic" && r.heavy)).toBe(true);
    const result = routeFixture({}, { running: { anthropic: 2, "github-copilot": 1 } });
    expect(result.removed.heavyLimit).toBe(2);
    expect(result.routes.every((r) => !r.heavy)).toBe(true);
    expect(result.routes.find((r) => r.provider === "anthropic")!.running).toBe(2);
  });
  test("blocked model-specific quotas remove only their applicable routes", () => {
    const selected = fixtureData();
    const quota = computeQuota({ providers: { anthropic: { entries: [{ name: "Acme Big Weekly", renderType: "percent", percentRemaining: 0,
      resetAt: new Date("2000-01-12").getTime() / 1000 }] } } }, selected.config, new Date("2000-01-10"));
    const result = route(req({}, selected), { routing: selected, catalog: fixtureCatalog, quota });
    expect(result.removed.exhausted).toBe(2);
    expect(result.routes.some((r) => r.model === "Acme Small")).toBe(true);
  });
  test("where filters after the other filters, in range and above it, and keeps its failures in the nearest pool", () => {
    const where = (text: string) => compile(text, "truth");
    const filtered = routeFixture({ score: "40-47", where: where("price < 1.5") });
    expect(new Set(filtered.routes.map((r) => r.cost))).toEqual(new Set([1, 0.9]));
    expect(filtered.removed).toMatchObject({ where: 6, belowRange: 3, aboveRange: 0 });
    // Above the range: one route passes where and is offered; the rest fail it.
    const above = routeFixture({ score: "0-20", where: where("quality == 47") });
    expect(names(above.aboveRange).sort()).toEqual(["github-copilot/zed-pro high", "openai/zed-pro high"]);
    expect(above.removed.where).toBe(11);
    // Nothing passes: the nearest say so, with their other reasons.
    const none = routeFixture({ score: "0-20", where: where("price > 100") });
    expect(none.aboveRange).toEqual([]);
    expect(none.removed.where).toBe(13);
    expect(none.nearest).toHaveLength(3);
    expect(none.nearest[0]!.why).toMatch(/^fails where, above range by \d+/);
    const job = routing(fixtureText, editedConfig('about = "Implement a defined task"', 'about = "Implement a defined task"\nwhere = "price < 1.5"'));
    expect(routeFixture({ job: "implement" }, { routing: job }).removed.where).toBe(6);
  });
  test("ambiguous catalog IDs fail routing rather than guess", () => {
    const catalog = { source: "test", providers: structuredClone(fixtureCatalog.providers) };
    catalog.providers.openai!["zed.pro"] = { efforts: ["high"], vision: false };
    const selected = routing(`${fixtureText}zed.pro,zed,high,2000-01-03,43,1\n`);
    expect(() => routeFixture({}, { catalog, routing: selected })).toThrow(CatalogError);
  });
});

describe("value ranking", () => {
  const value = (text: string) => compile(text, "number");
  test("with value = -cost the order is v1's: cost ascending, then score descending", () => {
    expect(names(routeFixture().routes)).toEqual(names(routeFixture({ value: value("-price") }).routes));
  });
  test("a higher value ranks first, after provider standing and tags, ahead of cost", () => {
    const routes = routeFixture({ value: value("quality") }).routes;
    expect(routes.map((r) => r.value)).toEqual([...routes.map((r) => r.value)].sort((a, b) => b - a));
    expect(names(routes)[0]).toMatch(/acme-big(\.1)? high$/);
    const tagged = routeFixture({ value: value("quality"), tags: ["fast"] }).routes;
    expect(tagged[0]!.model).toBe("Zed Lite");
    const selected = routing(fixtureText, fixtureConfigText, [{ key: "--value", expr: value("quality") }]);
    const standing = route(req({ value: value("quality") }, selected), withWindows({ anthropic: [window(5)], openai: [window(5)], "github-copilot": [window(5)] }, selected));
    expect(standing.routes[0]!.provider).toBe("openai");
    expect(standing.routes[0]!.cheap).toBe(true);
  });
  test("ties in value fall back to cost, then score, then the name", () => {
    const routes = routeFixture({ value: value("1") }).routes;
    expect(names(routes)).toEqual(names(routeFixture().routes));
  });
  test("a job's value formula replaces formulas.value; an explicit one replaces the job's", () => {
    const job = routing(fixtureText, editedConfig('about = "Implement a defined task"', 'about = "Implement a defined task"\nvalue = "quality"'));
    expect(req({ job: "implement" }, job).value.text).toBe("quality");
    expect(req({ job: "implement", value: value("-price") }, job).value.text).toBe("-price");
    expect(req({}, job).value.text).toBe("-cost");
    expect(routeFixture({ job: "implement" }, { routing: job }).routes[0]!.value).toBe(47);
  });
});

describe("order by", () => {
  const order = (...columns: string[]) => parseOrder(columns);
  const directions = (...columns: string[]) => req({ orderBy: order(...columns) }).orderBy.map((c) => c.direction);

  test("each column has a default direction, and :asc and :desc choose it", () => {
    expect(directions("value", "score", "spare", "quality")).toEqual(["desc", "desc", "desc", "desc"]);
    expect(directions("cost", "price", "provider", "model", "effort")).toEqual(["asc", "asc", "asc", "asc", "asc"]);
    expect(directions("value:asc", "price:desc")).toEqual(["asc", "desc"]);
    for (const bad of ["value:down", "value:", ":asc", "-value", "a b", "", "and"]) expect(() => order(bad)).toThrow(UsageError);
  });
  test("goes before provider standing and tags", () => {
    const inputs = withWindows({ anthropic: [window(-50)], openai: [window(50)] });
    expect(route(req({ tags: ["fast"] }), inputs).routes[0]!.provider).toBe("openai");
    const routes = route(req({ tags: ["fast"], orderBy: order("score") }), inputs).routes;
    expect(routes.map((r) => r.score)).toEqual([60, 60, 50, 50, 47, 47, 45, 40, 40, 40, 35, 35, 30]);
  });
  test("later columns break the ties of the earlier ones, and the ranking the rest", () => {
    const inputs = withWindows({ openai: [window(-30)], "github-copilot": [window(-20)] });
    const ordered = (...columns: string[]) => names(route(req({ score: "47-50", orderBy: order(...columns) }), inputs).routes);
    const copilotFirst = ["github-copilot/zed-pro high", "openai/zed-pro high", "github-copilot/zed-pro xhigh", "openai/zed-pro xhigh"];
    expect(ordered("value", "spare")).toEqual(copilotFirst);
    expect(ordered("value", "spare:asc")).toEqual([
      "openai/zed-pro high", "github-copilot/zed-pro high", "openai/zed-pro xhigh", "github-copilot/zed-pro xhigh",
    ]);
    expect(ordered("effort")).toEqual(copilotFirst);
  });
  test("efforts go from the lowest to the highest, not alphabetically", () => {
    expect([...new Set(routeFixture({ orderBy: order("effort") }).routes.map((r) => r.effort))]).toEqual(["low", "medium", "high", "xhigh"]);
  });
  test("an unknown spare goes last in both directions", () => {
    const inputs = withWindows({ anthropic: [window(50)], "github-copilot": [window(-20)] });
    const providers = (column: string) => [...new Set(route(req({ orderBy: order(column) }), inputs).routes.map((r) => r.provider))];
    expect(providers("spare")).toEqual(["anthropic", "github-copilot", "openai"]);
    expect(providers("spare:asc")).toEqual(["github-copilot", "anthropic", "openai"]);
  });
  test("applies before each provider's best route and the limit are picked, and above the range", () => {
    const best = routeFixture({ limit: 3, orderBy: order("score") });
    expect(names(best.routes)).toEqual(["anthropic/acme-big high", "github-copilot/acme-big.1 high", "openai/zed-pro xhigh"]);
    expect(names(routeFixture({ score: "33-33", limit: 1, orderBy: order("score") }).aboveRange)).toEqual(["anthropic/acme-big high"]);
  });
  test("data columns and formulas work too, and unknown names are errors", () => {
    const config = editedConfig('value = "-cost"', 'value = "-cost"\nper_point = "price / quality"');
    const orderBy = order("per_point:desc");
    // Loading has to know the order's expressions, as it does for --value and --where.
    const extra = orderBy.map(({ name, expr }) => ({ key: `--order-by ${name}`, expr: expr! }));
    const routes = routeFixture({ orderBy }, { routing: routing(fixtureText, config, extra) }).routes;
    const ratios = routes.map((r) => r.cost / r.score);
    expect(ratios).toEqual([...ratios].sort((a, b) => b - a));
    expect(() => routeFixture({ orderBy: order("pric") })).toThrow('--order-by pric: column 1: unknown name "pric", neither a data column nor a formula');
  });
  test("the routes don't carry the order's values", () => {
    expect(Object.keys(routeFixture({ orderBy: order("spare") }).routes[0]!)).toEqual(Object.keys(routeFixture().routes[0]!));
  });
});

describe("provider standing", () => {
  const ranked = (windows: Record<string, WindowState[]>, text = fixtureText, configText = editedConfig('cheap = "cost <= 0.15"', 'cheap = "cost <= 0"')) => {
    const selected = routing(text, configText);
    return route(req({}, selected), withWindows(windows, selected)).routes;
  };
  test("providers with enough spare go by configured preference before cost", () => {
    expect([...new Set(ranked({ anthropic: [window(5)], openai: [window(50)], "github-copilot": [window(90)] }).map((r) => r.provider))]).toEqual([
      "anthropic", "openai", "github-copilot",
    ]);
  });
  test("inclusive threshold; below threshold spare determines standing", () => {
    expect(ranked({ anthropic: [window(-10)], openai: [window(-10.5)] })[0]!.provider).toBe("anthropic");
    expect(ranked({ anthropic: [window(-10.5)], openai: [window(-10)], "github-copilot": [window(-30)] })[0]!.provider).toBe("openai");
  });
  test("poor spare rounds to steps; ties are decided by cost", () => {
    const result = ranked({ anthropic: [window(-15)], openai: [window(-25)], "github-copilot": [window(-12)] });
    expect(result.at(-1)!.provider).toBe("openai");
    expect(names(result)[0]).toBe("github-copilot/zed-lite medium");
  });
  test("known spare precedes unknown; well-off before low spare", () => {
    expect([...new Set(ranked({ anthropic: [window(-40)], "github-copilot": [window(30)] }).map((r) => r.provider))]).toEqual([
      "github-copilot", "anthropic", "openai",
    ]);
  });
  test("unlisted providers stand behind listed providers", () => {
    const text = editedConfig('prefer = ["anthropic", "openai", "github-copilot"]', 'prefer = ["openai"]')
      .replace('cheap = "cost <= 0.15"', 'cheap = "cost <= 0"');
    const providers = ranked({ anthropic: [window(5)], openai: [window(5)], "github-copilot": [window(5)] }, fixtureText, text).map((r) => r.provider);
    expect(providers.slice(0, 3)).toEqual(["openai", "openai", "openai"]);
    expect(providers.slice(3)).not.toContain("openai");
  });
  test("model-scoped window changes only its model's rank and spare", () => {
    const result = ranked({ anthropic: [window(30), window(-50, { models: ["Acme Big"] })] });
    const big = result.find((r) => r.model === "Acme Big" && r.provider === "anthropic")!;
    const small = result.find((r) => r.model === "Acme Small")!;
    expect(big.spare).toBe(-50);
    expect(small.spare).toBe(30);
    expect(result.indexOf(small)).toBeLessThan(result.indexOf(big));
  });
});

describe("cheap ranking", () => {
  const rich = { anthropic: [window(50)], openai: [window(50)], "github-copilot": [window(50)] };
  test("cheap routes precede preferred providers when they have enough spare", () => {
    expect(names(route(req(), withWindows(rich)).routes).slice(0, 3)).toEqual([
      "openai/zed-lite medium", "github-copilot/zed-lite medium", "anthropic/acme-small low",
    ]);
  });
  test("cheapness never outranks a requested missing tag", () => {
    expect(names(route(req({ tags: ["docs"] }), withWindows(rich)).routes)[0]).toBe("anthropic/acme-small low");
    expect(names(route(req({ tags: ["fast"] }), withWindows(rich)).routes)[0]).toBe("openai/zed-lite medium");
  });
  test("cheap-cost boundary is inclusive", () => {
    const selected = routing(fixtureText, editedConfig('cheap = "cost <= 0.15"', 'cheap = "cost <= 0.2"'));
    expect(names(route(req({}, selected), withWindows(rich, selected)).routes).slice(0, 3)).toEqual([
      "anthropic/acme-small low", "openai/zed-lite medium", "github-copilot/zed-lite medium",
    ]);
  });
  test("unknown and below-threshold spare do not qualify as cheap", () => {
    expect(names(routeFixture().routes)[0]).toBe("github-copilot/zed-lite medium");
    const result = route(req(), withWindows({ anthropic: [window(50)], openai: [window(-20)], "github-copilot": [window(-20)] }));
    expect(names(result.routes)[0]).toBe("anthropic/acme-small low");
  });
  test("a broad cheap boundary groups routes first, ordered by provider then cost", () => {
    const selected = routing(fixtureText, editedConfig('cheap = "cost <= 0.15"', 'cheap = "cost <= 1.0"'));
    const result = route(req({}, selected), withWindows(rich, selected)).routes;
    const cheap = result.filter((r) => r.cost <= 1).length;
    expect(result.slice(0, cheap).every((r) => r.cost <= 1)).toBe(true);
    expect(names(result).slice(0, 4)).toEqual([
      "anthropic/acme-small low", "anthropic/acme-small high", "anthropic/acme-big low", "openai/zed-lite medium",
    ]);
  });
});

describe("routing detail", () => {
  test("one vendor is preferred over cost and score after avoiding a model", () => {
    const models = routeFixture({ notModels: ["acme-big"] }).routes.map((r) => r.model);
    expect(models.lastIndexOf("Zed Pro")).toBeLessThan(models.indexOf("Acme Small"));
    expect(models.lastIndexOf("Vista")).toBeLessThan(models.indexOf("Acme Small"));
  });
  test("several avoided models prefer the remaining vendor", () => {
    const result = routeFixture({ notModels: ["acme-big", "zed-lite"] });
    expect(result.routes[0]!.model).toBe("Vista");
    expect(result.removed.sameModel).toBe(6);
  });
  test("a model to avoid accepts case, aliases and any prefix for a data ID", () => {
    for (const id of ["Acme Big", "acme big", "anthropic/acme-big", "github-copilot/acme-big.1", "ACME-BIG.1", "ghost/Acme Big"]) {
      const result = routeFixture({ notModels: [id] });
      expect(result.removed.sameModel).toBe(4);
      expect(result.warnings).toEqual([]);
    }
  });
  test("a nonmatching model to avoid leaves the same rankings", () => {
    const result = routeFixture({ notModels: ["mystery-9"] });
    expect(names(result.routes)).toEqual(names(routeFixture().routes));
    expect(result.warnings).toHaveLength(1);
  });
  test("only a maximum includes matching lower scores; only a minimum includes higher", () => {
    expect(new Set(routeFixture({ score: "50+" }).routes.map((r) => r.score))).toEqual(new Set([50, 60]));
    expect(new Set(route(req({}), withWindows({})).routes.map((r) => r.score)).has(35)).toBe(true);
    const upper = route({ ...req(), max: 35 }, withWindows({}));
    expect(new Set(upper.routes.map((r) => r.score))).toEqual(new Set([30, 35]));
  });
  test("all candidates blocked are nearest, with exhaustion and distance", () => {
    const blocked = { anthropic: [window(-100, { blocked: true })], openai: [window(-100, { blocked: true })],
      "github-copilot": [window(-100, { blocked: true })] };
    const result = route(req({ score: "100+" }), withWindows(blocked));
    expect(result.removed.exhausted).toBe(13);
    expect(names(result.nearest)).toEqual(["anthropic/acme-big high", "github-copilot/acme-big.1 high", "github-copilot/zed-pro xhigh"]);
    expect(result.nearest.map((r) => r.why)).toEqual([
      "exhausted, below range by 40", "exhausted, below range by 40", "exhausted, below range by 50",
    ]);
  });
  test("blocked in-range nearest only says exhausted", () => {
    const result = route(req({ score: "55-65" }), withWindows({
      anthropic: [window(-100, { blocked: true })], "github-copilot": [window(-100, { blocked: true })],
    }));
    expect(result.routes).toEqual([]);
    expect(result.nearest[0]).toMatchObject({ model: "Acme Big", effort: "high", why: "exhausted" });
  });
  test("exclusion, not-offered, need and avoided-model removals cannot enter nearest", () => {
    const selected = routing(fixtureText, `${fixtureConfigText}\n[[exclude]]\nmodel = "Zed Pro"\neffort = "xhigh"\nreason = "no"\n`);
    const result = route(req({ score: "100+", notModels: ["Acme Big"], needs: ["vision"] }, selected), {
      routing: selected, catalog: fixtureCatalog, quota: unknownQuota(selected.config, "test"),
    });
    expect(result.nearest.map((r) => r.model)).toEqual(["Vista"]);
  });
  test("avoiding every data model leaves no nearest result", () => {
    const result = routeFixture({ notModels: ["acme-big", "acme-small", "zed-pro", "zed-lite", "vista-1"] });
    expect(result.routes).toEqual([]);
    expect(result.nearest).toEqual([]);
    expect(result.removed.sameModel).toBe(13);
  });
  test("bounded-above cost adds a note without altering rank; equality is not bounded", () => {
    const base = names(routeFixture().routes);
    const selected = routing(fixtureText, editedConfig("[providers.openai]\nmax_heavy = 1", "[providers.openai]\nmax_heavy = 1\nbounded = \"cost > 1.5\""));
    const routes = routeFixture({}, { routing: selected }).routes;
    expect(names(routes)).toEqual(base);
    expect(routes.filter((r) => r.provider === "openai" && r.bounded).map((r) => r.cost)).toEqual([2]);
    expect(routes.find((r) => r.provider === "openai" && r.cost === 1.5)!.bounded).toBe(false);
    expect(routes.find((r) => r.provider === "openai" && r.cost === 2)!.notes).toContain("bounded work only");
  });
  test("a provider's heavy replaces the policy's for its routes only, and works without a policy one", () => {
    const own = `[providers.openai]\nmax_heavy = 1\nheavy = "cost >= 1.5"`;
    const selected = routing(fixtureText, editedConfig("[providers.openai]\nmax_heavy = 1", own));
    const heavy = routeFixture({}, { routing: selected }).routes.filter((r) => r.heavy).map((r) => `${r.provider} ${r.score}/${r.cost}`);
    // OpenAI's Zed Pro rows (cost 1.5 and 2) are heavy by cost; the others keep score >= 55.
    expect([...heavy].sort()).toEqual(["anthropic 60/5", "github-copilot 60/5", "openai 47/1.5", "openai 50/2"]);
    // The policy's predicate no longer applies to OpenAI, whatever the score.
    const light = routing(fixtureText, editedConfig("[providers.openai]\nmax_heavy = 1", `[providers.openai]\nmax_heavy = 1\nheavy = "cost >= 100"`));
    expect(routeFixture({}, { routing: light }).routes.filter((r) => r.provider === "openai" && r.heavy)).toEqual([]);
    const alone = routing(fixtureText, editedConfig('heavy = "score >= 55"\n', "").replace("[providers.openai]\nmax_heavy = 1", own));
    expect(routeFixture({}, { routing: alone }).routes.filter((r) => r.heavy).map((r) => r.provider)).toEqual(["openai", "openai"]);
  });
  test("a provider at its heavy limit drops only the routes its own heavy holds for", () => {
    const selected = routing(fixtureText, editedConfig("[providers.openai]\nmax_heavy = 1", `[providers.openai]\nmax_heavy = 1\nheavy = "cost >= 2"`));
    const result = routeFixture({}, { routing: selected, running: { anthropic: 0, openai: 1, "github-copilot": 0 } });
    expect(result.removed.heavyLimit).toBe(1);
    expect(result.routes.filter((r) => r.provider === "openai").map((r) => r.cost).sort((a, b) => a - b)).toEqual([0.1, 1.5]);
  });
  test("heavy threshold is inclusive and changes only notes, not ranking", () => {
    const base = routeFixture().routes;
    expect(base.filter((r) => r.heavy).map((r) => r.score)).toEqual([60, 60]);
    expect(base.find((r) => r.provider === "anthropic" && r.heavy)!.notes).toEqual(["heavy, at most 2 at a time on anthropic"]);
    const edge = routing(fixtureText, editedConfig('heavy = "score >= 55"', 'heavy = "score >= 50"'));
    expect(new Set(routeFixture({}, { routing: edge }).routes.filter((r) => r.heavy).map((r) => r.score))).toEqual(new Set([50, 60]));
    const off = routing(fixtureText, editedConfig('heavy = "score >= 55"', 'heavy = "score >= 1000"'));
    expect(names(routeFixture({}, { routing: off }).routes)).toEqual(names(base));
  });
  test("known running count is included in heavy notes; heavy limit makes nearest candidates", () => {
    const result = routeFixture({ score: "60+" }, { running: { anthropic: 2, "github-copilot": 1 } });
    expect(result.removed.heavyLimit).toBe(2);
    expect(result.nearest[0]!.why).toContain("heavy running");
    const one = routeFixture({ score: "60+" }, { running: { anthropic: 1 } });
    expect(one.routes[0]!.notes).toContain("heavy, 1 of 2 running on anthropic");
  });
  test("only exclusions that hit offered candidate models are reported", () => {
    const selected = routing(fixtureText, `${fixtureConfigText}\n[[exclude]]\nmodel = "Zed Pro"\neffort = "high"\nreason = "too slow"\n[[exclude]]\nmodel = "Vista"\nreason = "unused"\n`);
    const result = routeFixture({}, { routing: selected });
    expect(result.excluded).toEqual([{ model: "Zed Pro", effort: "high", reason: "too slow" }, { model: "Vista", reason: "unused" }]);
    expect(result.removed.excluded).toBe(3);
    expect(routeFixture().excluded).toEqual([]);
    const only = routing(fixtureText, configOnly("anthropic") + '\n[[exclude]]\nmodel = "Vista"\nreason = "not available"\n');
    expect(routeFixture({}, { routing: only }).excluded).toEqual([]);
  });
  test("configured providers alone produce candidates and nearest routes", () => {
    const selected = routing(fixtureText, configOnly("openai"));
    const below = routeFixture({ score: "100+" }, { routing: selected });
    expect(below.removed.noProvider).toBe(5);
    expect(below.nearest).toHaveLength(3);
    expect(below.nearest.every((r) => r.provider === "openai")).toBe(true);
  });
  test("blocked provider routes are all removed while other providers survive", () => {
    const result = route(req(), withWindows({ anthropic: [window(-100, { blocked: true })] }));
    expect(result.removed.exhausted).toBe(4);
    expect(result.routes.some((r) => r.provider === "anthropic")).toBe(false);
    expect(result.routes).toHaveLength(9);
  });
  test("effort filtering counts each unavailable provider route after exclusions", () => {
    const catalog = { source: "test", providers: structuredClone(fixtureCatalog.providers) };
    catalog.providers.anthropic!["acme-big"]!.efforts = [];
    catalog.providers.openai!["zed-lite"]!.efforts = [];
    expect(routeFixture({}, { catalog }).removed.notOffered).toBe(3);
  });
  test("filter counters follow exclusion, unoffered, needs, avoidance, heavy, quota and range order", () => {
    const selected = routing(fixtureText, `${fixtureConfigText}\n[[exclude]]\nmodel = "Vista"\nreason = "excluded"\n`);
    const catalog = { source: "test", providers: structuredClone(fixtureCatalog.providers) };
    catalog.providers.anthropic!["acme-small"]!.efforts = ["high"];
    const request = req({ needs: ["vision"], notModels: ["Acme Big"], score: "100+" }, selected);
    const result = route(request, { routing: selected, catalog, quota: unknownQuota(selected.config, "test"),
      running: { anthropic: 2, openai: 1, "github-copilot": 1 } });
    expect(result.removed.excluded).toBe(1);
    expect(result.removed.notOffered).toBe(1);
    expect(result.removed.needs).toBe(11);
    expect(result.removed.sameModel).toBe(0);
    expect(result.removed.heavyLimit).toBe(0);
    expect(result.removed.exhausted).toBe(0);
    expect(result.removed.belowRange).toBe(0);
    expect(result.nearest).toEqual([]);
  });
  test("a bounded model on an unconfigured provider is not excluded in the result", () => {
    const only = routing(fixtureText, configOnly("github-copilot") + '\n[[exclude]]\nmodel = "Acme Small"\nreason = "no match"\n');
    const result = routeFixture({}, { routing: only });
    expect(result.removed.excluded).toBe(0);
    expect(result.excluded).toEqual([]);
  });
});
