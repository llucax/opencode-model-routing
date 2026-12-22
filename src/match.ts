// Finding models and providers from what a person types: a full ID, or some
// words of it, as in "opus 5.6" for claude-opus-5-6.

import type { Match } from "./catalog.ts";
import { normalizeId } from "./data.ts";

/**
 * A word as a regular expression. A number matches whole, so `5` isn't in
 * `15`, and a version matches from its start, so `6` isn't in `5-6` but `5`
 * is. A letter and a digit together may have a dash between them in the ID.
 */
function wordPattern(word: string): RegExp {
  const body = word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&").replace(/([a-z])(\d)/g, "$1-?$2");
  const isVersion = /^\d+(-\d+)*$/.test(word);
  const start = isVersion ? "(?<!\\d)(?<!\\d-)" : /^\d/.test(word) ? "(?<!\\d)" : "";
  const end = /\d$/.test(word) ? "(?!\\d)" : "";
  return new RegExp(start + body + end);
}

/**
 * Whether an ID has every word of `text`, in any order. Case doesn't matter,
 * `.` and `-` are equal, and so is a space between two digits. A text without
 * letters or digits matches nothing.
 */
export function wordMatcher(text: string): (id: string) => boolean {
  const words = normalizeId(text)
    .replace(/(?<=\d)\s+(?=\d)/g, "-")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word))
    .map(wordPattern);
  return (id) => {
    const target = normalizeId(id).replace(/\s+/g, "-");
    return words.length > 0 && words.every((word) => word.test(target));
  };
}

/** The part of `provider/model` before the first slash, if any, and the rest. */
export function splitProvider(value: string): { provider?: string; model: string } {
  const slash = value.indexOf("/");
  return slash === -1 ? { model: value } : { provider: value.slice(0, slash), model: value.slice(slash + 1) };
}

/**
 * The data models a value refers to, by normalized ID. A full ID, in the data
 * or at a provider, refers to that model only; anything else, to every model
 * with its words in one of those IDs. A `provider/` prefix can be any
 * provider, even one that isn't configured: the author of the work under
 * review may have run anywhere, and avoiding its model is the point.
 */
export function findModels(value: string, models: Iterable<string>, matches: Map<string, Record<string, Match>>): string[] {
  const { provider: prefix, model: name } = splitProvider(value);
  const rest = normalizeId(name);
  const whole = normalizeId(value);
  const hasWords = wordMatcher(name);
  const exact: string[] = [];
  const partial: string[] = [];
  for (const model of models) {
    const key = normalizeId(model);
    const offered = Object.entries(matches.get(key) ?? {});
    const atProviders = offered.some(([provider, match]) => (prefix === undefined || provider === prefix) && normalizeId(match.id) === rest);
    if (key === whole || key === rest || atProviders) exact.push(key);
    if (hasWords(key) || offered.some(([, match]) => hasWords(match.id))) partial.push(key);
  }
  return exact.length > 0 ? exact : partial;
}

/** The providers a value refers to: the one with that ID, else every one with its words. */
export function findProviders(value: string, providers: string[]): string[] {
  const exact = providers.filter((provider) => normalizeId(provider) === normalizeId(value));
  return exact.length > 0 ? exact : providers.filter(wordMatcher(value));
}
