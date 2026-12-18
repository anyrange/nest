// Where Nest keeps the bytes of what a message carries (an image, a PDF, a log): a blob and what is
// known of it, under an id of its own. An event then names the id, and never holds the bytes.
//
// `memory()` keeps them in the process; `directory(dir)` in files, which must be outside any
// workspace an agent can write to. A directory holds two files for each attachment, `<id>.bin`
// (the bytes) and `<id>.json` (its `AttachmentMeta`). The second is what makes the attachment
// exist: it is written last and removed first, so another process sees a whole attachment or none.
//
// Nothing of Node is imported here, so that a client can load the schemas in a browser:
// `directory` asks the process for its file system when it is called.
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Events from "./Events.ts";

/** The largest attachment a store takes, unless told otherwise: 25 MiB. */
export const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
/** What a store in memory holds in all, unless told otherwise: 250 MiB. */
export const DEFAULT_MAX_TOTAL_BYTES = 250 * 1024 * 1024;
/** The longest name an attachment keeps, in UTF-16 code units: a longer one is cut to it. */
export const MAX_NAME_LENGTH = 255;
/** The longest media type an attachment takes. */
export const MAX_MEDIA_TYPE_LENGTH = 255;

// --- schemas -----------------------------------------------------------------------------------

/** An attachment's id, `att_<random>`. Also the name of its files, so nothing else is let through. */
export const AttachmentId = Schema.String.check(Schema.isPattern(/^att_[\w-]+$/));
export const makeAttachmentId = (): string => Events.makeId("att");

const isAttachmentId = Schema.is(AttachmentId);

/**
 * `type/subtype`, with parameters when it has them. It ends up in a `Content-Type` header, so it
 * holds no control character.
 */
const MediaType = Schema.String.check(
  Schema.isMaxLength(MAX_MEDIA_TYPE_LENGTH),
  Schema.isPattern(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?: *;[\u0020-\u007E]*)?$/),
);

const isMediaType = Schema.is(MediaType);

/** What is known of an attachment without reading it. */
export const AttachmentMeta = Schema.Struct({
  id: AttachmentId,
  /** The file's name, without any directory. */
  name: Schema.optional(Schema.String),
  mediaType: MediaType,
  /** In bytes. */
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The SHA-256 of the bytes, in hex. */
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  createdAt: Schema.String,
});
export type AttachmentMeta = typeof AttachmentMeta.Type;

/** An attachment with its bytes. */
export interface AttachmentData {
  readonly meta: AttachmentMeta;
  readonly bytes: Uint8Array;
}

/** An attachment with its bytes in base64, as a model's API or a JSON body takes them. */
export interface AttachmentBase64 {
  readonly meta: AttachmentMeta;
  readonly data: string;
}

/** What to keep. */
export interface PutInput {
  readonly bytes: Uint8Array | string;
  /** How a string in `bytes` is read: `utf8` unless said. */
  readonly encoding?: "utf8" | "base64" | undefined;
  /** Told from the bytes and the name when it is left out; see `sniffMediaType`. */
  readonly mediaType?: string | undefined;
  /** The file's name. Of a path, its last part is kept. */
  readonly name?: string | undefined;
}

/**
 * - `not_found`: there is no such attachment. The store itself answers with `Option.none()`; this
 *   is for a caller that cannot go on without it.
 * - `too_large`: over `maxBytes`, or a store in memory has no room left for it.
 * - `invalid_id`: not an attachment's id.
 * - `invalid_data`: bytes that are not base64, a malformed media type, or a stored attachment that
 *   is not what was put.
 * - `io_failed`: the file system refused.
 */
export const AttachmentProblem = Schema.Literals([
  "not_found",
  "too_large",
  "invalid_id",
  "invalid_data",
  "io_failed",
]);
export type AttachmentProblem = typeof AttachmentProblem.Type;

export class AttachmentError extends Schema.TaggedError<AttachmentError>()("AttachmentError", {
  reason: AttachmentProblem,
  detail: Schema.String,
  /** The attachment it is about, when there is one. */
  id: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

// --- the service -------------------------------------------------------------------------------

/** The attachments Nest keeps. An id that is not one fails with `invalid_id` in every operation. */
export class AttachmentStore extends Context.Service<
  AttachmentStore,
  {
    /** Keeps a copy of the bytes under a new id. */
    readonly put: (input: PutInput) => Effect.Effect<AttachmentMeta, AttachmentError>;
    readonly get: (id: string) => Effect.Effect<Option.Option<AttachmentData>, AttachmentError>;
    /** What is known of it, without reading the bytes. */
    readonly meta: (id: string) => Effect.Effect<Option.Option<AttachmentMeta>, AttachmentError>;
    readonly readBase64: (
      id: string,
    ) => Effect.Effect<Option.Option<AttachmentBase64>, AttachmentError>;
    /** Every attachment, oldest first. */
    readonly list: () => Effect.Effect<ReadonlyArray<AttachmentMeta>, AttachmentError>;
    /** Whether there was one to remove. */
    readonly remove: (id: string) => Effect.Effect<boolean, AttachmentError>;
  }
>()("nest/AttachmentStore") {}

/** A store as a value, for a host that passes it around instead of a layer. */
export type Attachments = AttachmentStore["Service"];

// --- media types -------------------------------------------------------------------------------

const OCTET_STREAM = "application/octet-stream";

/** Text and code, by extension. A binary format is told by its bytes, never by its name. */
const TEXT_TYPES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "text/plain": ["txt", "text", "log", "ini", "cfg", "conf", "env"],
    "text/markdown": ["md", "markdown", "mdx"],
    "text/html": ["html", "htm"],
    "text/css": ["css", "scss", "sass", "less"],
    "text/csv": ["csv"],
    "text/tab-separated-values": ["tsv"],
    "text/javascript": ["js", "mjs", "cjs", "jsx"],
    "text/typescript": ["ts", "mts", "cts", "tsx"],
    "text/x-python": ["py", "pyi"],
    "text/x-ruby": ["rb"],
    "text/x-rust": ["rs"],
    "text/x-go": ["go"],
    "text/x-java": ["java"],
    "text/x-kotlin": ["kt", "kts"],
    "text/x-swift": ["swift"],
    "text/x-c": ["c", "h"],
    "text/x-c++": ["cc", "cpp", "cxx", "hh", "hpp"],
    "text/x-csharp": ["cs"],
    "text/x-php": ["php"],
    "text/x-sql": ["sql"],
    "text/x-shellscript": ["sh", "bash", "zsh"],
    "text/x-diff": ["diff", "patch"],
    "application/json": ["json", "map"],
    "application/x-ndjson": ["jsonl", "ndjson"],
    "application/xml": ["xml"],
    "application/yaml": ["yaml", "yml"],
    "application/toml": ["toml"],
    "image/svg+xml": ["svg"],
  }).flatMap(([type, extensions]) => extensions.map((extension) => [extension, type] as const)),
);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** How far into the bytes a look for what they are goes. */
const SNIFFED = 4096;
/** JSON is told by parsing it, so only what parses at once is tried. */
const MAX_SNIFFED_JSON = 1024 * 1024;

const startsWith = (bytes: Uint8Array, signature: string, at = 0): boolean =>
  bytes.length >= at + signature.length &&
  Array.from(signature).every((char, index) => bytes[at + index] === char.codePointAt(0));

const isSvg = (head: string): boolean =>
  /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!doctype svg[^>]*>\s*)?<svg[\s/>]/i.test(
    head.replaceAll(/<!--[\s\S]*?-->/g, ""),
  );

/**
 * The media type of `bytes`: a PNG, JPEG, GIF, WebP or PDF by its first bytes, whatever its name
 * says; otherwise, for text, by the extension of `name`, or by being SVG or a JSON object or array.
 * `application/octet-stream` when none of it tells.
 */
export const sniffMediaType = (bytes: Uint8Array, name?: string): string => {
  if (startsWith(bytes, "\u0089PNG\r\n\u001A\n")) {
    return "image/png";
  }
  if (startsWith(bytes, "\u00FF\u00D8\u00FF")) {
    return "image/jpeg";
  }
  if (startsWith(bytes, "GIF87a") || startsWith(bytes, "GIF89a")) {
    return "image/gif";
  }
  if (startsWith(bytes, "RIFF") && startsWith(bytes, "WEBP", 8)) {
    return "image/webp";
  }
  if (startsWith(bytes, "%PDF-")) {
    return "application/pdf";
  }
  const start = bytes.subarray(0, SNIFFED);
  if (start.includes(0)) {
    return OCTET_STREAM;
  }
  const extension = /\.([^./\\]+)$/.exec(name ?? "")?.[1]?.toLowerCase();
  const named = extension === undefined ? undefined : TEXT_TYPES.get(extension);
  if (named !== undefined) {
    return named;
  }
  const head = new TextDecoder().decode(start);
  if (isSvg(head)) {
    return "image/svg+xml";
  }
  if (
    /^\s*[[{]/.test(head) &&
    bytes.length <= MAX_SNIFFED_JSON &&
    Option.isSome(decodeJson(new TextDecoder().decode(bytes)))
  ) {
    return "application/json";
  }
  return OCTET_STREAM;
};

// --- what both stores do -----------------------------------------------------------------------

export interface MemoryOptions {
  /** The largest attachment it takes, in bytes. 25 MiB by default. */
  readonly maxBytes?: number | undefined;
  /** What it holds in all, in bytes. 250 MiB by default. */
  readonly maxTotalBytes?: number | undefined;
}

export interface DirectoryOptions {
  /** The largest attachment it takes, in bytes. 25 MiB by default. */
  readonly maxBytes?: number | undefined;
}

const checkId = (id: string): Effect.Effect<void, AttachmentError> =>
  isAttachmentId(id)
    ? Effect.void
    : Effect.fail(
        new AttachmentError({
          reason: "invalid_id",
          detail: `${JSON.stringify(id)} is not an attachment's id (att_...).`,
        }),
      );

const sha256Of = (bytes: Uint8Array<ArrayBuffer>): Effect.Effect<string> =>
  Effect.promise(() => globalThis.crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );

/** `text` cut to at most `max` UTF-16 code units, never inside a character. */
const cutTo = (text: string, max: number): string => {
  if (text.length <= max) {
    return text;
  }
  let cut = "";
  for (const char of text) {
    if (cut.length + char.length > max) {
      break;
    }
    cut += char;
  }
  return cut;
};

/**
 * The last part of a path, well-formed (a lone surrogate is U+FFFD), without control characters
 * and at most `MAX_NAME_LENGTH` long; none when that names no file. It goes into a header's
 * `filename*` and a URL, which a lone surrogate cannot be encoded in.
 */
const fileNameOf = (name: string): string | undefined => {
  const last = name
    .toWellFormed()
    .split(/[/\\]/)
    .at(-1)
    ?.replaceAll(/\p{Cc}/gu, "")
    .trim();
  if (last === undefined || last === "" || last === "." || last === "..") {
    return undefined;
  }
  return cutTo(last, MAX_NAME_LENGTH).trim();
};

/** The bytes of `input`, in memory of their own: the caller may go on writing to what it gave. */
const bytesOf = (input: PutInput): Effect.Effect<Uint8Array<ArrayBuffer>, AttachmentError> => {
  if (typeof input.bytes !== "string") {
    return Effect.succeed(new Uint8Array(input.bytes));
  }
  if (input.encoding !== "base64") {
    return Effect.succeed(new TextEncoder().encode(input.bytes));
  }
  return Result.match(Base64.decode(input.bytes), {
    onSuccess: (bytes) => Effect.succeed(new Uint8Array(bytes)),
    // The error of the decoder holds the whole input, so only its message is kept.
    onFailure: (error) =>
      Effect.fail(
        new AttachmentError({
          reason: "invalid_data",
          detail: `The attachment is not base64: ${error.message}.`,
        }),
      ),
  });
};

/** Media type of an input that names none. Text given as text is text, whatever it says. */
const mediaTypeOf = (input: PutInput, bytes: Uint8Array): string => {
  const sniffed = sniffMediaType(bytes, input.name);
  return sniffed === OCTET_STREAM && typeof input.bytes === "string" && input.encoding !== "base64"
    ? "text/plain"
    : sniffed;
};

/** What `put` keeps: the bytes, checked, and all that is known of them. */
const prepare = Effect.fnUntraced(function* (input: PutInput, maxBytes: number) {
  const bytes = yield* bytesOf(input);
  if (bytes.length > maxBytes) {
    return yield* new AttachmentError({
      reason: "too_large",
      detail: `The attachment is ${bytes.length} bytes; at most ${maxBytes} are taken.`,
    });
  }
  const mediaType = input.mediaType?.trim() ?? mediaTypeOf(input, bytes);
  if (mediaType.length > MAX_MEDIA_TYPE_LENGTH) {
    return yield* new AttachmentError({
      reason: "invalid_data",
      detail: `The media type is ${mediaType.length} characters long; at most ${MAX_MEDIA_TYPE_LENGTH} are taken.`,
    });
  }
  if (!isMediaType(mediaType)) {
    return yield* new AttachmentError({
      reason: "invalid_data",
      detail: `${JSON.stringify(mediaType)} is not a media type (type/subtype).`,
    });
  }
  const name = input.name === undefined ? undefined : fileNameOf(input.name);
  const meta: AttachmentMeta = {
    id: makeAttachmentId(),
    ...(name === undefined ? {} : { name }),
    mediaType,
    size: bytes.length,
    sha256: yield* sha256Of(bytes),
    createdAt: DateTime.formatIso(yield* DateTime.now),
  };
  return { meta, bytes };
});

/** Oldest first; those of one millisecond by id, so that the order is always the same. */
const inOrder = (metas: ReadonlyArray<AttachmentMeta>): ReadonlyArray<AttachmentMeta> => {
  const keyOf = (meta: AttachmentMeta) => `${meta.createdAt} ${meta.id}`;
  return metas.toSorted((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
};

const inBase64 = (found: Option.Option<AttachmentData>): Option.Option<AttachmentBase64> =>
  Option.map(found, ({ meta, bytes }) => ({ meta, data: Base64.encode(bytes) }));

// --- in memory ---------------------------------------------------------------------------------

const StoredMeta = Schema.fromJsonString(AttachmentMeta);
const encodeMeta = Schema.encodeSync(StoredMeta);
const decodeMeta = Schema.decodeUnknownEffect(StoredMeta);

/**
 * What an attachment takes of a store in memory: its bytes, and what is known of them, as their
 * JSON. An empty attachment takes room too.
 */
const heldBytesOf = (meta: AttachmentMeta): number =>
  meta.size + new TextEncoder().encode(encodeMeta(meta)).length;

/**
 * Attachments in the process, gone with it. When one does not fit in what is left of
 * `maxTotalBytes` (each counts its bytes and its `AttachmentMeta`), `put` fails with
 * `too_large`: a thread may still name the older ones, so none is dropped to make room.
 */
export const memory = (options: MemoryOptions = {}): Attachments => {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const held = new Map<string, AttachmentData>();
  let total = 0;

  const put = Effect.fn("AttachmentStore.put")(function* (input: PutInput) {
    const data = yield* prepare(input, maxBytes);
    const taken = heldBytesOf(data.meta);
    // Nothing yields from here on, so two puts cannot both take the last of the room.
    if (total + taken > maxTotalBytes) {
      return yield* new AttachmentError({
        reason: "too_large",
        detail:
          `The attachment takes ${taken} bytes with what is known of it; the store holds ` +
          `${total} of the ${maxTotalBytes} it may.`,
      });
    }
    held.set(data.meta.id, data);
    total += taken;
    return data.meta;
  });

  const get = Effect.fn("AttachmentStore.get")(function* (id: string) {
    yield* checkId(id);
    return Option.map(Option.fromUndefinedOr(held.get(id)), ({ meta, bytes }) => ({
      meta,
      bytes: new Uint8Array(bytes),
    }));
  });

  return AttachmentStore.of({
    put,
    get,
    meta: Effect.fn("AttachmentStore.meta")(function* (id: string) {
      yield* checkId(id);
      return Option.map(Option.fromUndefinedOr(held.get(id)), ({ meta }) => meta);
    }),
    readBase64: Effect.fn("AttachmentStore.readBase64")(function* (id: string) {
      yield* checkId(id);
      return inBase64(Option.fromUndefinedOr(held.get(id)));
    }),
    list: Effect.fn("AttachmentStore.list")(function* () {
      return yield* Effect.sync(() => inOrder(Array.from(held.values(), ({ meta }) => meta)));
    }),
    remove: Effect.fn("AttachmentStore.remove")(function* (id: string) {
      yield* checkId(id);
      const found = held.get(id);
      total -= found === undefined ? 0 : heldBytesOf(found.meta);
      return held.delete(id);
    }),
  });
};

// --- in a directory ----------------------------------------------------------------------------

const META_FILE = /^(att_[\w-]+)\.json$/;
/** How many files `list` reads at a time. */
const LIST_CONCURRENCY = 16;

const ioFailed = (detail: string, id?: string) => (cause: unknown) =>
  new AttachmentError({
    reason: "io_failed",
    detail,
    ...(id === undefined ? {} : { id }),
    cause,
  });

/** Whether the file system said there is no such file; no file can have too long a name either. */
const isMissing = (cause: unknown): boolean =>
  Predicate.hasProperty(cause, "code") &&
  (cause.code === "ENOENT" || cause.code === "ENAMETOOLONG");

/**
 * Attachments in files under `dir` (from the working directory when relative), which the first
 * `put` makes. They outlive the process, and several processes may open one directory. Files are
 * readable by their owner only. Keep it outside every workspace: an agent that can write there
 * could change what a person attached.
 */
export const directory = (dir: string, options: DirectoryOptions = {}): Attachments => {
  const fs = process.getBuiltinModule("node:fs/promises");
  const path = process.getBuiltinModule("node:path");
  const root = path.resolve(dir);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  // Only ids that passed `checkId`, or that `makeAttachmentId` made, come here: no separator, no dot.
  const blobFile = (id: string) => path.join(root, `${id}.bin`);
  const metaFile = (id: string) => path.join(root, `${id}.json`);

  /** Writes a file whole or not at all: beside its place first, then moved there. */
  const writeWhole = async (file: string, content: Uint8Array | string): Promise<void> => {
    const partial = path.join(root, Events.makeId(".partial"));
    try {
      await fs.writeFile(partial, content, { flag: "wx", mode: 0o600, flush: true });
      await fs.rename(partial, file);
    } catch (error) {
      await fs.rm(partial, { force: true }).catch(() => {});
      throw error;
    }
  };

  /** A file's content, or none when there is no such file. */
  const read = (file: string, id: string) =>
    Effect.tryPromise({ try: () => fs.readFile(file), catch: (cause) => cause }).pipe(
      Effect.map((content) => Option.some(new Uint8Array(content))),
      Effect.catch((error) =>
        isMissing(error)
          ? Effect.succeedNone
          : Effect.fail(ioFailed(`Attachment ${id} could not be read.`, id)(error)),
      ),
    );

  const readMeta = Effect.fnUntraced(function* (id: string) {
    const content = yield* read(metaFile(id), id);
    if (Option.isNone(content)) {
      return Option.none<AttachmentMeta>();
    }
    const meta = yield* decodeMeta(new TextDecoder().decode(content.value)).pipe(
      Effect.mapError(
        (cause) =>
          new AttachmentError({
            reason: "invalid_data",
            detail: `What is stored of attachment ${id} cannot be read.`,
            id,
            cause,
          }),
      ),
    );
    // On a disk that ignores case, another id's file can answer to this one.
    return meta.id === id ? Option.some(meta) : Option.none<AttachmentMeta>();
  });

  const put = Effect.fn("AttachmentStore.put")(function* (input: PutInput) {
    const { meta, bytes } = yield* prepare(input, maxBytes);
    yield* Effect.tryPromise({
      try: async () => {
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        await writeWhole(blobFile(meta.id), bytes);
        try {
          await writeWhole(metaFile(meta.id), encodeMeta(meta));
        } catch (error) {
          await fs.rm(blobFile(meta.id), { force: true }).catch(() => {});
          throw error;
        }
      },
      catch: ioFailed(`The attachment could not be written to ${root}.`),
    });
    return meta;
  });

  const get = Effect.fn("AttachmentStore.get")(function* (id: string) {
    yield* checkId(id);
    const meta = yield* readMeta(id);
    if (Option.isNone(meta)) {
      return Option.none<AttachmentData>();
    }
    const bytes = yield* read(blobFile(id), id);
    if (Option.isSome(bytes) && (yield* sha256Of(bytes.value)) === meta.value.sha256) {
      return Option.some<AttachmentData>({ meta: meta.value, bytes: bytes.value });
    }
    // Removed between the two reads, or damaged.
    if (Option.isNone(bytes) && Option.isNone(yield* readMeta(id))) {
      return Option.none<AttachmentData>();
    }
    return yield* new AttachmentError({
      reason: "invalid_data",
      detail: `The bytes of attachment ${id} are ${Option.isNone(bytes) ? "gone" : "not those that were put"}.`,
      id,
    });
  });

  const list = Effect.fn("AttachmentStore.list")(function* () {
    const files = yield* Effect.tryPromise({
      try: () => fs.readdir(root),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((error) =>
        isMissing(error)
          ? Effect.succeed<ReadonlyArray<string>>([])
          : Effect.fail(ioFailed(`The attachments in ${root} could not be listed.`)(error)),
      ),
    );
    const found = yield* Effect.forEach(
      files.flatMap((file) => META_FILE.exec(file)?.[1] ?? []),
      (id) =>
        readMeta(id).pipe(
          // One damaged attachment does not hide the rest; reading it says what is wrong.
          Effect.catchIf(
            (error) => error.reason === "invalid_data",
            (error) => Effect.logWarning(error.message).pipe(Effect.as(Option.none())),
          ),
        ),
      { concurrency: LIST_CONCURRENCY },
    );
    return inOrder(found.flatMap((meta) => Option.toArray(meta)));
  });

  // Serialize concurrent removals of the same id in this process (APFS can return 0 to two
  // simultaneous unlink calls on the same entry).
  const removing = new Map<string, Promise<void>>();

  const serialize = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const previous = removing.get(id);
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
          release = resolve;
        });
        const next = (previous ?? Promise.resolve()).then(() => current);
        removing.set(id, next);
        if (previous !== undefined) {
          await previous;
        }
        return () => {
          release();
          if (removing.get(id) === next) {
            removing.delete(id);
          }
        };
      }),
      () => effect,
      (release) => Effect.sync(release),
    );

  const remove = Effect.fn("AttachmentStore.remove")(function* (id: string) {
    yield* checkId(id);
    return yield* serialize(
      id,
      Effect.gen(function* () {
        const exists = yield* readMeta(id).pipe(
          Effect.map((meta) => Option.isSome(meta)),
          // A damaged one can still be removed.
          Effect.catchIf(
            (error) => error.reason === "invalid_data",
            () => Effect.succeed(true),
          ),
        );
        if (!exists) {
          return false;
        }
        return yield* Effect.tryPromise({
          try: async () => {
            const removed = await fs.unlink(metaFile(id)).then(
              () => true,
              (error: unknown) => {
                if (isMissing(error)) {
                  return false;
                }
                throw error;
              },
            );
            await fs.rm(blobFile(id), { force: true });
            return removed;
          },
          catch: ioFailed(`Attachment ${id} could not be removed.`, id),
        });
      }),
    );
  });

  return AttachmentStore.of({
    put,
    get,
    meta: Effect.fn("AttachmentStore.meta")(function* (id: string) {
      yield* checkId(id);
      return yield* readMeta(id);
    }),
    readBase64: (id) => get(id).pipe(Effect.map(inBase64)),
    list,
    remove,
  });
};

// --- layers ------------------------------------------------------------------------------------

/** The service over a store in memory, one for each time the layer is built. */
export const layerMemory = (options?: MemoryOptions): Layer.Layer<AttachmentStore> =>
  Layer.sync(AttachmentStore, () => memory(options));

/** The service over a directory. */
export const layerDirectory = (
  dir: string,
  options?: DirectoryOptions,
): Layer.Layer<AttachmentStore> => Layer.sync(AttachmentStore, () => directory(dir, options));
