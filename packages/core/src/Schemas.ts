// What Nest needs of a schema (an agent's result and creation data, a tool's input and output):
// the JSON Schema to show an agent, decoding the JSON an agent or a caller wrote, and the JSON to
// store. An Effect Schema gives all three through its JSON codec. Any other Standard Schema (Zod,
// Valibot, ArkType) validates, and gives its JSON Schema through Standard JSON Schema where its
// library implements it; its JSON form is what was validated, kept as it was.
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { StandardJSONSchemaV1, StandardSchemaV1 } from "effect/StandardSchema";

export type { StandardSchemaV1 } from "effect/StandardSchema";
// The schemas a host and a harness share, for whoever writes a tool, a client or a harness.
export {
  Attachment,
  CompactionResult,
  ContentBlock,
  McpServerConfig,
  PlanStep,
  QuestionAnswer,
  QuestionItem,
  QuestionOption,
  QuestionRequest,
  RequestAnswer,
  SlashCommand,
  ToolDiff,
  ToolLocation,
} from "./Harness.ts";
export { AttachmentMeta } from "./Attachments.ts";
export { Entry as CatalogEntry } from "./Catalog.ts";
export { AttemptFailed, AttemptSkipped, ContextHandoff, TurnSteered, WaitArmed } from "./Events.ts";
export { CheckpointEntry, CheckpointSnapshot, DiffFile, DiffResult } from "./Snapshots.ts";
export {
  ThreadTimeline,
  TimelineCheckpoint,
  TimelineCompaction,
  TimelineHandoff,
  TimelineItem,
  TimelineMessage,
  TimelinePlan,
  TimelineProblem,
  TimelineReasoning,
  TimelineRequest,
  TimelineRun,
  TimelineStep,
  TimelineSteer,
  TimelineSubagent,
  TimelineToolCall,
  TimelineWorkflow,
} from "./Timeline.ts";

/**
 * A schema whose decoding and encoding need no services, which is what Nest can decode a model's
 * input and encode a result with.
 */
export type EffectSchema = Schema.Top & {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

/** What an agent or a tool may be given as a schema. */
export type Any = EffectSchema | StandardSchemaV1;

/** The value a schema decodes to: its `Type`, or a Standard Schema's output. */
export type TypeOf<S> = S extends Schema.Top
  ? S["Type"]
  : S extends StandardSchemaV1
    ? StandardSchemaV1.InferOutput<S>
    : never;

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

const pathOf = (issue: StandardSchemaV1.Issue): string =>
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

/** The JSON Schema of a tool's input as MCP wants it, whose `type` is `object`. */
export const objectSchemaOf = (codec: Codec): JsonSchema.JsonSchema =>
  codec.jsonSchema["type"] === "object" ? codec.jsonSchema : { type: "object", properties: {} };
