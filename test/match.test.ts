import { describe, expect, test } from "bun:test";
import { matchModels } from "../src/catalog.ts";
import { findModels, findProviders, wordMatcher } from "../src/match.ts";
import { fixtureCatalog, fixtureData } from "./helpers.ts";

const ids = ["acme-big-5-6", "acme-big-5-5", "acme-big-15", "acme-3-5-small", "zed-6-luna", "zed-6-1-pro", "zed-6-10-pro", "moon-k3-1", "llm-3-32b"];
const found = (text: string) => ids.filter(wordMatcher(text));

describe("words of an ID", () => {
  test("every word must be in the ID, in any order, whatever the case and the separators", () => {
    expect(found("big 5.5")).toEqual(["acme-big-5-5"]);
    expect(found("BIG 5-5")).toEqual(["acme-big-5-5"]);
    expect(found("5.5 big")).toEqual(["acme-big-5-5"]);
    expect(found("small 3.5")).toEqual(["acme-3-5-small"]);
    expect(found("acme 6.1")).toEqual([]);
  });
  test("a space between digits is a version's separator", () => {
    expect(found("big 5 5")).toEqual(["acme-big-5-5"]);
    expect(found("k3 1")).toEqual(["moon-k3-1"]);
    expect(found("llm 3 32b")).toEqual(["llm-3-32b"]);
  });
  test("numbers match whole, and versions from their start", () => {
    expect(found("big 5")).toEqual(["acme-big-5-6", "acme-big-5-5"]);
    expect(found("big 6")).toEqual([]);
    expect(found("zed 6")).toEqual(["zed-6-luna", "zed-6-1-pro", "zed-6-10-pro"]);
    expect(found("zed 6.1")).toEqual(["zed-6-1-pro"]);
    expect(found("32b")).toEqual(["llm-3-32b"]);
    expect(found("2b")).toEqual([]);
  });
  test("a letter and a digit together may have a dash between them in the ID", () => {
    expect(found("big5.5")).toEqual(["acme-big-5-5"]);
    expect(found("k3")).toEqual(["moon-k3-1"]);
    expect(found("big6")).toEqual([]);
  });
  test("symbols are literal, and a text without letters or digits matches nothing", () => {
    for (const text of ["", " ", "-", ".", "a.*5", "(", "big|zed"]) expect(found(text)).toEqual([]);
  });
});

describe("models and providers", () => {
  const models = ["Acme Big", "Acme Small", "Zed Pro", "Zed Lite", "Vista"];
  const matches = matchModels(models, fixtureData().config, fixtureCatalog).byModel;
  const find = (value: string) => findModels(value, models, matches);

  test("a full ID, in the data or at a provider, is that model only", () => {
    for (const id of ["Acme Big", "acme-big.1", "github-copilot/acme-big.1", "ghost/Acme Big"]) expect(find(id)).toEqual(["acme big"]);
    expect(findModels("zed", ["zed", "zed-pro"], new Map())).toEqual(["zed"]);
    expect(findModels("ze", ["zed", "zed-pro"], new Map())).toEqual(["zed", "zed-pro"]);
  });
  test("words match the ID in the data and those at the providers", () => {
    expect(find("acme")).toEqual(["acme big", "acme small"]);
    expect(find("big.1")).toEqual(["acme big"]);
    expect(find("ghost/lite")).toEqual(["zed lite"]);
    expect(find("mystery-9")).toEqual([]);
    expect(find("anthropic/")).toEqual([]);
  });
  test("providers match by ID, else by words", () => {
    expect(findProviders("github", ["openai", "github-copilot"])).toEqual(["github-copilot"]);
    expect(findProviders("OpenAI", ["openai", "openai-eu"])).toEqual(["openai"]);
    expect(findProviders("open", ["openai", "openai-eu"])).toEqual(["openai", "openai-eu"]);
    expect(findProviders("ghost", ["openai"])).toEqual([]);
  });
});
