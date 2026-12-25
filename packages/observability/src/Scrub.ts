// What telemetry must not keep: credentials, by the name they are under and by their shape, and
// card numbers. Every text of a record goes through here before anything else reads it: attributes,
// a log's words, an error's message and stack, the queries of URLs. Ids do not look like any of it:
// a trace's and a span's are plain hex, and Nest's are short.
import * as Predicate from "effect/Predicate";

import type { TelemetryRecord } from "./Records.ts";
import type { Attributes } from "./Schemas.ts";

const REDACTED = "[redacted]";

/** The longest text kept of one attribute or log, in characters. */
const MAX_TEXT = 32 * 1024;
const CUT = "… [cut]";
/** How deep a value in a value is looked into. */
const MAX_DEPTH = 20;

// --- by name ---------------------------------------------------------------------------------

/** Words that name a credential wherever they stand in a key. */
const SECRET_WORDS = new Set([
  "authorization",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "passphrase",
  "passwd",
  "password",
  "passwords",
  "pwd",
  "secret",
  "secrets",
]);
/** Words that name one with `key` after them. */
const KEYS = new Set(["access", "api", "encryption", "private", "signing"]);
/** Words that say a `token` is one of a text a model reads, or something told of one. */
const NO_TOKEN = new Set([
  "budget",
  "cost",
  "count",
  "id",
  "index",
  "kind",
  "length",
  "limit",
  "size",
  "total",
  "type",
  "usage",
]);

/** `x-api-key`, `apiKey` and `gen_ai.usage.input_tokens` as their words. */
const wordsOf = (key: string): ReadonlyArray<string> =>
  key
    .replaceAll(/([a-z\d])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replaceAll("apikey", "api key")
    .split(/[^a-z\d]+/);

/** Whether a key names a credential. `gen_ai.usage.input_tokens` and `gen_ai.token.type` do not. */
const namesSecret = (key: string): boolean => {
  const words = wordsOf(key);
  return words.some((word, index) => {
    const next = words[index + 1];
    return (
      SECRET_WORDS.has(word) ||
      (word === "token" && (next === undefined || !NO_TOKEN.has(next))) ||
      (KEYS.has(word) && next === "key")
    );
  });
};

/** The keys seen, as the same few come with every record. */
const known = new Map<string, boolean>();
const MAX_KNOWN = 5000;

const isSecretKey = (key: string): boolean => {
  const found = known.get(key);
  if (found !== undefined) {
    return found;
  }
  const secret = namesSecret(key);
  if (known.size >= MAX_KNOWN) {
    known.clear();
  }
  known.set(key, secret);
  return secret;
};

// --- by shape --------------------------------------------------------------------------------

type Rule = readonly [pattern: RegExp, replacement: string | ((match: string) => string)];

/** Digits whose last one checks the others, as a card's does. */
const isLuhn = (digits: string): boolean => {
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    const digit = Number(digits[digits.length - 1 - index]);
    const doubled = index % 2 === 0 ? digit : digit * 2;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
};

/** The first digits and lengths cards have: a time in milliseconds or nanoseconds has others. */
const CARD =
  /^(?:4\d{12}(?:\d{3}){0,2}|5[1-5]\d{14}|2[2-7]\d{14}|3[47]\d{13}|3(?:0[0-5]|[68]\d)\d{11}|35\d{14}|6(?:011|4[4-9]\d|5\d\d)\d{12}|62\d{14,17})$/;

const isCard = (text: string): boolean => {
  const digits = text.replaceAll(/[ -]/g, "");
  return CARD.test(digits) && isLuhn(digits);
};

/** Letters of both cases and digits mixed at length: base64 far more often than a name. */
const isKeyLike = (text: string): boolean =>
  /[a-z]/.test(text) && /[A-Z]/.test(text) && (text.match(/\d/g)?.length ?? 0) >= 3;

/** A name for a credential in a text, and what joins it to its value. */
const NAMED = String.raw`\b([\w-]{0,64}(?:api[_-]?key|access[_-]?key|private[_-]?key|token(?!s|[_-]?(?:count|type|limit|usage|id))|secret|password|passwd|credential|authorization|cookie)[\w-]{0,64})(\\?["']?\s{0,8}[:=]\s{0,8})`;

/** Whether a text may have such a name: most have none, and are spared the search. */
const MAY_NAME = /key|token|secret|passw|credential|authorization|cookie/i;

/** A credential under its name. */
const NAMED_RULES: ReadonlyArray<Rule> = [
  [/\b((?:set-)?cookie["']?\s*:\s*)(?!["'[])[^\n"']+/gi, `$1${REDACTED}`],
  // `password: "..."`, also in JSON within a text, whose quotes are escaped. It ends at the quote it
  // began with, not at one within it, and where that is cut off, at the end of the line.
  [
    new RegExp(
      `${NAMED}(\\\\?["'])(?:(?!\\3)(?:\\\\\\\\\\\\[^\\n]|\\\\[^\\n]|[^\\n\\\\]))+(?:\\3)?`,
      "gi",
    ),
    `$1$2$3${REDACTED}$3`,
  ],
  [
    new RegExp(
      `${NAMED}(?!\\\\?["'])(?!\\[redacted\\]|(?:bearer|basic) \\[redacted\\])[^\\s"',;&\\\\]+`,
      "gi",
    ),
    `$1$2${REDACTED}`,
  ],
];

/** As `Stderr.ts` has them in the core, and what comes in URLs. */
const RULES: ReadonlyArray<Rule> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // `https://user:password@host`, and a database's address.
  [/(:\/\/)[^\s/?#@"'<>]{1,512}@/g, `$1${REDACTED}@`],
  [
    /([?&;](?:[\w.-]{0,64}(?:token|secret|password|passwd|signature|credential|api[_-]?key|access[_-]?key)|sig|key|auth|code|pwd)=)[^&#\s"'<>]+/gi,
    `$1${REDACTED}`,
  ],
  [/\b(?:sk|pk|rk)(?:-|_(?:live|test)_)[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\b(?:gh[pousr]|github_pat|glpat|npm|hf|nest)[_-][A-Za-z0-9_-]{30,}/g, REDACTED],
  [/\bxox[abeprs]-[A-Za-z0-9-]{8,}/g, REDACTED],
  [/\bA(?:KIA|SIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[\w-]{35}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, REDACTED],
  [/[A-Za-z0-9_+-]{32,}={0,2}/g, (match) => (isKeyLike(match) ? REDACTED : match)],
  [/(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w-])/g, (match) => (isCard(match) ? REDACTED : match)],
];

const ALL_RULES = [...RULES, ...NAMED_RULES];

/** What no rule matches: too short for a key, and with nothing that joins a name to a value. */
const isPlain = (text: string): boolean => text.length < 8 && !/[=:@]/.test(text);

/** A pattern of the host's, made to find all there is of it. */
const everywhere = (pattern: RegExp): RegExp =>
  pattern.global ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);

export interface Scrubber {
  readonly text: (text: string) => string;
  readonly attributes: (attributes: Attributes) => Attributes;
  readonly record: (record: TelemetryRecord) => TelemetryRecord;
}

/** Scrubs by the rules here, then by the host's own. */
export const make = (more: ReadonlyArray<RegExp> = []): Scrubber => {
  const own = more.map(everywhere);

  const text = (given: string): string => {
    if (own.length === 0 && isPlain(given)) {
      return given;
    }
    // A little more than is kept, so that a credential at the cut is found whole.
    let clean = given.length > MAX_TEXT ? given.slice(0, MAX_TEXT + 1024) : given;
    for (const [pattern, replacement] of MAY_NAME.test(clean) ? ALL_RULES : RULES) {
      clean =
        typeof replacement === "string"
          ? clean.replaceAll(pattern, replacement)
          : clean.replaceAll(pattern, replacement);
    }
    for (const pattern of own) {
      clean = clean.replaceAll(pattern, REDACTED);
    }
    return given.length > MAX_TEXT ? clean.slice(0, MAX_TEXT) + CUT : clean;
  };

  // oxlint-disable-next-line quality/no-unknown-returns -- an attribute's value is any JSON, before and after.
  const value = (given: unknown, depth: number): unknown => {
    if (typeof given === "string") {
      return text(given);
    }
    if (typeof given === "number") {
      return given >= 1e12 && isCard(String(given)) ? REDACTED : given;
    }
    if (typeof given !== "object" || given === null) {
      return given;
    }
    if (depth > MAX_DEPTH) {
      return null;
    }
    return Array.isArray(given)
      ? given.map((item) => value(item, depth + 1))
      : entries({ ...given }, depth + 1);
  };

  const entries = (given: Attributes, depth: number): Attributes =>
    Object.fromEntries(
      Object.entries(given).map(([key, item]: [string, unknown]) => [
        key,
        isSecretKey(key) && item !== null && item !== "" && !Predicate.isBoolean(item)
          ? REDACTED
          : value(item, depth),
      ]),
    );

  const attributes = (given: Attributes): Attributes => entries(given, 0);

  /** A resource is one object for all that came with it, and is scrubbed once. */
  const resources = new WeakMap<Attributes, Attributes>();
  const resource = (given: Attributes): Attributes => {
    const found = resources.get(given);
    if (found !== undefined) {
      return found;
    }
    const clean = attributes(given);
    resources.set(given, clean);
    return clean;
  };

  const record = (given: TelemetryRecord): TelemetryRecord => {
    switch (given.signal) {
      case "span": {
        return {
          ...given,
          name: text(given.name),
          ...(given.statusMessage === undefined
            ? {}
            : { statusMessage: text(given.statusMessage) }),
          attributes: attributes(given.attributes),
          resource: resource(given.resource),
          events: given.events.map((event) => ({
            ...event,
            name: text(event.name),
            attributes: attributes(event.attributes),
          })),
          links: given.links.map((link) => ({ ...link, attributes: attributes(link.attributes) })),
        };
      }
      case "log": {
        return {
          ...given,
          body: text(given.body),
          attributes: attributes(given.attributes),
          resource: resource(given.resource),
        };
      }
      case "metric": {
        return {
          ...given,
          attributes: attributes(given.attributes),
          resource: resource(given.resource),
        };
      }
    }
  };

  return { text, attributes, record };
};
