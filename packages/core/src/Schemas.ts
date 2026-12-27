// What Nest needs of a schema (an agent's result and creation data, a tool's input and output):
// the JSON Schema to show an agent, decoding the JSON an agent or a caller wrote, and the JSON to
// store. An Effect Schema gives all three through its JSON codec. Any other Standard Schema (Zod,
// Valibot, ArkType) validates, and gives its JSON Schema through Standard JSON Schema where its
// library implements it; its JSON form is what was validated, kept as it was.
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";
import type { StandardJSONSchemaV1, StandardSchemaV1 } from "effect/StandardSchema";

export type { StandardSchemaV1 } from "effect/StandardSchema";

/**
 * A schema whose decoding and encoding need no services, which is what Nest can decode a model's
 * input and encode a result with.
 */
export type EffectSchema = Schema.Top & {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

/** What a preset or a tool may be given as a schema. */
export type Any = EffectSchema | StandardSchemaV1;

/** What a result may be asked for by: a schema, or a JSON Schema, whose value is not typed. */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- a JSON Schema has keywords of any value.
export type Result = Any | { readonly type: "object"; readonly [keyword: string]: unknown };

/** The value a schema decodes to: its `Type`, a Standard Schema's output, or a JSON Schema's JSON. */
export type TypeOf<S> = S extends Schema.Top
  ? S["Type"]
  : S extends StandardSchemaV1
    ? StandardSchemaV1.InferOutput<S>
    : unknown;

/** What a caller writes: an Effect Schema's `Type` (Nest encodes it), a Standard Schema's input. */
export type InputOf<S> = S extends Schema.Top
  ? S["Type"]
  : S extends StandardSchemaV1
    ? StandardSchemaV1.InferInput<S>
    : never;

export interface Decoded {
  readonly value: unknown;
  /** The JSON to store, which decodes to `value` again. */
  readonly json: unknown;
}

export interface Codec {
  /** The schema it was made from. */
  readonly schema: Any;
  /** The JSON Schema of the JSON form: what an agent writes. */
  readonly jsonSchema: JsonSchema.JsonSchema;
  /** The JSON Schema of what is returned, for a tool's output. */
  readonly outputJsonSchema: JsonSchema.JsonSchema;
  /** Decodes JSON, with every issue worded for whoever wrote it to fix. */
  readonly decode: (json: unknown) => Effect.Effect<Decoded, string>;
  /**
   * The JSON form of a value the application holds, checked: an Effect Schema encodes its
   * `Type`; a Standard Schema validates its input form and keeps it as it is.
   */
  readonly toJson: (value: unknown) => Effect.Effect<unknown, string>;
}

/** A schema Nest cannot use, said with what to do instead. Thrown where the agent or tool is defined. */
export class SchemaProblem extends Error {
  override readonly name = "SchemaProblem";
}

const isStandard = (value: unknown): value is StandardSchemaV1 =>
  Predicate.hasProperty(value, "~standard") &&
  Predicate.hasProperty(value["~standard"], "validate") &&
  typeof value["~standard"].validate === "function";

const withoutMeta = (schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema => {
  const { $schema: _, ...rest } = schema;
  return rest;
};

/** The JSON Schema of what a schema accepts as JSON, which is what an agent writes. */
export const jsonSchemaOf = (schema: Schema.Top): JsonSchema.JsonSchema => {
  const document = Schema.toJsonSchemaDocument(schema);
  const definitions = document.definitions;
  return Object.keys(definitions).length === 0
    ? { ...document.schema }
    : { ...document.schema, $defs: definitions };
};

/** The codecs of Effect Schemas: Nest's own tools are made for each session, from the same ones. */
const effectCodecs = new WeakMap<EffectSchema, Codec>();

const effectCodec = (schema: EffectSchema): Codec => {
  const known = effectCodecs.get(schema);
  if (known !== undefined) {
    return known;
  }
  const codec = makeEffectCodec(schema);
  effectCodecs.set(schema, codec);
  return codec;
};

const makeEffectCodec = (schema: EffectSchema): Codec => {
  const codec = Schema.toCodecJson(schema);
  const decodeJson = Schema.decodeUnknownEffect(codec);
  const encodeJson = Schema.encodeUnknownEffect(codec);
  const jsonSchema = jsonSchemaOf(schema);
  const encode = (value: unknown) =>
    encodeJson(value, { errors: "all" }).pipe(Effect.mapError((error) => error.message));
  return {
    schema,
    jsonSchema,
    outputJsonSchema: jsonSchema,
    decode: (json) =>
      decodeJson(json, { errors: "all" }).pipe(
        Effect.mapError((error) => error.message),
        Effect.flatMap((value) => Effect.map(encode(value), (stored) => ({ value, json: stored }))),
      ),
    toJson: encode,
  };
};

/** Where in a value an issue is, on a line of its own; nothing for one of the whole value. */
export const pathOf = (issue: StandardSchemaV1.Issue): string =>
  issue.path === undefined || issue.path.length === 0
    ? ""
    : `\n  at ${JSON.stringify(
        issue.path.map((segment) =>
          typeof segment === "object" ? String(segment.key) : String(segment),
        ),
      )}`;

const standardCodec = (schema: StandardSchemaV1, what: string): Codec => {
  const standard = schema["~standard"];
  const converter = (standard as Partial<StandardJSONSchemaV1.Props>).jsonSchema;
  if (converter === undefined || typeof converter.input !== "function") {
    throw new SchemaProblem(
      `${what}: this ${standard.vendor} schema gives no JSON Schema, which Nest needs to show it to an agent. Use a schema library that implements Standard JSON Schema (Zod 4.2 or later, ArkType 2.1 or later, Effect Schema), or wrap a Valibot schema with toStandardJsonSchema from @valibot/to-json-schema.`,
    );
  }
  const convert = (direction: "input" | "output") => {
    try {
      return withoutMeta(converter[direction]({ target: "draft-2020-12" }));
    } catch (error) {
      throw new SchemaProblem(
        `${what}: its ${standard.vendor} schema could not be turned into JSON Schema.`,
        { cause: error },
      );
    }
  };
  const jsonSchema = convert("input");
  const outputJsonSchema = convert("output");
  const validate = (json: unknown) =>
    Effect.promise(async () => standard.validate(json)).pipe(
      Effect.flatMap((result) =>
        result.issues === undefined
          ? Effect.succeed<Decoded>({ value: result.value, json })
          : Effect.fail(
              result.issues.map((issue) => `${issue.message}${pathOf(issue)}`).join("\n"),
            ),
      ),
    );
  return {
    schema,
    jsonSchema,
    outputJsonSchema,
    decode: validate,
    toJson: (value) => Effect.map(validate(value), ({ json }) => json),
  };
};

/**
 * The codec of an Effect Schema or a Standard Schema. An Effect Schema with a Standard Schema
 * attached (`Schema.toStandardSchemaV1`) is used as an Effect Schema. `what` names it in the
 * error a schema without JSON Schema gives, which is thrown here, when the agent or tool is made.
 */
export const codecOf = (schema: Any, what: string): Codec => {
  if (Schema.isSchema(schema)) {
    return effectCodec(schema);
  }
  if (isStandard(schema)) {
    return standardCodec(schema, what);
  }
  throw new SchemaProblem(`${what}: not a schema. Give an Effect Schema or a Standard Schema.`);
};

/** The definition a schema is a `$ref` to, in its place; `undefined` for one that is not there. */
const dereferenced = (schema: unknown, definitions: unknown): JsonSchema.JsonSchema | undefined => {
  let current = schema;
  for (const seen = new Set<string>(); Predicate.isObject(current);) {
    const { $ref, ...rest } = current;
    if (typeof $ref !== "string") {
      return current;
    }
    const name = $ref
      .replace(/^#\/\$defs\//, "")
      .replaceAll("~1", "/")
      .replaceAll("~0", "~");
    if (seen.has(name) || !Predicate.hasProperty(definitions, name)) {
      return undefined;
    }
    seen.add(name);
    const target = definitions[name];
    current = Predicate.isObject(target) ? { ...target, ...rest } : undefined;
  }
  return undefined;
};

/**
 * A schema as one whose `type` is `object`, or `undefined` when it is for something else. A union
 * of objects, or an intersection, becomes one object with the fields of them all: Claude's API
 * takes no `anyOf`, `oneOf` or `allOf` at the top of a tool's input, and refuses the whole
 * request for one. Which fields go together is in its description, and the codec still checks it.
 */
const asObject = (given: unknown, definitions: unknown): JsonSchema.JsonSchema | undefined => {
  const schema = dereferenced(given, definitions);
  if (schema === undefined || schema["type"] === "object") {
    return schema;
  }
  const { anyOf, oneOf, allOf, ...rest } = schema;
  const parts = anyOf ?? oneOf ?? allOf;
  if (!Array.isArray(parts) || parts.length === 0) {
    return undefined;
  }
  const objects: Array<JsonSchema.JsonSchema> = [];
  for (const part of parts) {
    const object = asObject(part, definitions);
    if (object === undefined) {
      return undefined;
    }
    objects.push(object);
  }
  const all = parts === allOf;
  const fields = new Map<string, Map<string, unknown>>();
  for (const { properties } of objects) {
    for (const [name, field] of Object.entries(Predicate.isObject(properties) ? properties : {})) {
      const known = fields.get(name) ?? new Map<string, unknown>();
      fields.set(name, known.set(JSON.stringify(field), field));
    }
  }
  const required = objects.map((object) =>
    Array.isArray(object["required"]) ? object["required"].map(String) : [],
  );
  return {
    ...rest,
    type: "object",
    properties: Object.fromEntries(
      [...fields].map(([name, known]) => {
        const schemas = [...known.values()];
        return [name, schemas.length === 1 ? schemas[0] : { [all ? "allOf" : "anyOf"]: schemas }];
      }),
    ),
    required: [...new Set(required.flat())].filter(
      (name) => all || required.every((names) => names.includes(name)),
    ),
    ...(all
      ? {}
      : {
          description: [
            ...(typeof rest["description"] === "string" ? [rest["description"]] : []),
            `One of these: ${JSON.stringify(objects)}`,
          ].join("\n"),
        }),
  };
};

const objectOf = (schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema | undefined => {
  const definitions = schema["$defs"];
  const object = asObject(schema, definitions);
  return object === undefined || definitions === undefined
    ? object
    : { ...object, $defs: definitions };
};

const isAnything = (schema: JsonSchema.JsonSchema): boolean =>
  Object.keys(schema).length === 0 || JSON.stringify(schema) === `{"not":{"type":"null"}}`;

/**
 * The JSON Schema of what an agent writes as a tool's input, whose `type` MCP wants to be
 * `object`. One that takes anything (`Schema.Struct({})`, `Schema.Unknown`) is any object.
 */
const inputSchemaOf = (schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema | undefined =>
  isAnything(schema) ? { type: "object", properties: {} } : objectOf(schema);

/**
 * The codec of what an agent writes as a tool's input: the tool's, or its typed result. A schema
 * that is not one of an object is refused, as no agent could be told of it.
 */
export const inputCodecOf = (schema: Any, what: string): Codec => {
  const codec = codecOf(schema, what);
  if (inputSchemaOf(codec.jsonSchema) === undefined) {
    throw new SchemaProblem(
      `${what}: an agent writes it as an object with named fields, and this schema is for something else. Put it in a field, such as { items: [...] } for a list.`,
    );
  }
  return codec;
};

/**
 * The codec of a JSON Schema, which is all another process has of a run's result, and what a caller
 * over HTTP or MCP gives. It holds the JSON to the schema, and leaves it as it is.
 */
export const jsonCodecOf = (jsonSchema: JsonSchema.JsonSchema, what: string): Codec => {
  const known = jsonCodecs.get(jsonSchema);
  if (known !== undefined) {
    return known;
  }
  const { $defs, $schema: _, ...document } = jsonSchema;
  let checks: Schema.Top;
  try {
    checks = SchemaRepresentation.fromJsonSchemaDocument(
      {
        dialect: "draft-2020-12",
        schema: document,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a JSON Schema's `$defs` are schemas by name; one that is not is refused by the conversion.
        definitions: (Predicate.isObject($defs) ? $defs : {}) as JsonSchema.Definitions,
      },
      { patterns: "ignore" },
    );
  } catch (error) {
    throw new SchemaProblem(
      `${what}: Nest cannot check JSON against this JSON Schema: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a schema made from a JSON Schema has no services.
  const schema = checks as EffectSchema;
  const decode = Schema.decodeUnknownEffect(schema);
  const validate = (json: unknown) =>
    decode(json, { errors: "all" }).pipe(
      Effect.mapError((error) => error.message),
      Effect.as(json),
    );
  const codec: Codec = {
    schema,
    jsonSchema,
    outputJsonSchema: jsonSchema,
    decode: (json) => Effect.map(validate(json), (value) => ({ value, json })),
    toJson: validate,
  };
  jsonCodecs.set(jsonSchema, codec);
  return codec;
};
const jsonCodecs = new WeakMap<object, Codec>();

/** The codec of a typed result, by whichever kind of schema asks for it. */
export const resultCodecOf = (schema: Result, what: string): Codec => {
  if (Schema.isSchema(schema) || isStandard(schema)) {
    return inputCodecOf(schema, what);
  }
  if (!Predicate.isObject(schema)) {
    throw new SchemaProblem(
      `${what}: not a schema. Give an Effect Schema, a Standard Schema or a JSON Schema.`,
    );
  }
  const codec = jsonCodecOf(schema, what);
  if (inputSchemaOf(codec.jsonSchema) === undefined) {
    throw new SchemaProblem(`${what}: its JSON Schema is not one of an object.`);
  }
  return codec;
};

/** The JSON Schema an agent is shown for a codec `inputCodecOf` made. */
export const objectSchemaOf = (codec: Codec): JsonSchema.JsonSchema =>
  inputSchemaOf(codec.jsonSchema) ?? { type: "object", properties: {} };

/**
 * The JSON Schema of a tool's output as MCP wants it, for a tool's descriptor: none for one that is not
 * an object's, whose answer is told as text alone.
 */
export const outputSchemaOf = (
  codec: Codec | undefined,
): { readonly outputSchema?: JsonSchema.JsonSchema } => {
  const outputSchema = codec === undefined ? undefined : objectOf(codec.outputJsonSchema);
  return outputSchema === undefined ? {} : { outputSchema };
};
