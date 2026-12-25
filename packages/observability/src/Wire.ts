// Protocol Buffers' wire format, as much of it as OTLP needs: a reader that walks a message field
// by field, skips what it is not asked for, and refuses what is cut short or too deep, and a
// writer for the two small messages OTLP answers with.
// https://protobuf.dev/programming-guides/encoding/

/** The bytes are not the message they are said to be. */
export class Corrupt extends Error {
  override readonly name = "Corrupt";
}

// oxlint-disable-next-line @nkzw/no-instanceof -- made and caught in this package alone.
export const isCorrupt = (error: unknown): error is Corrupt => error instanceof Corrupt;

const VARINT = 0;
const FIXED64 = 1;
const LENGTH = 2;
const FIXED32 = 5;

/** How deep a message may nest: a resource, a scope, a span and an event, then values in values. */
const MAX_DEPTH = 32;

const utf8 = new TextDecoder();

export class Reader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private position = 0;
  private end: number;
  private depth = 0;
  /** The wire type of the field being read. */
  private type = VARINT;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.end = bytes.byteLength;
  }

  /** Calls `visit` with each field's number. A field it reads nothing of is skipped. */
  fields(visit: (field: number) => void): void {
    while (this.position < this.end) {
      const tag = Number(this.rawVarint());
      this.type = tag % 8;
      const field = Math.floor(tag / 8);
      if (field === 0) {
        throw new Corrupt("A field has no number.");
      }
      const before = this.position;
      visit(field);
      if (this.position === before) {
        this.skip();
      }
    }
  }

  /** Reads the message a field holds, as `fields` does. */
  message(visit: (field: number) => void): void {
    const length = this.length();
    if (this.depth >= MAX_DEPTH) {
      throw new Corrupt("It is nested too deep.");
    }
    const { end } = this;
    this.end = this.position + length;
    this.depth += 1;
    this.fields(visit);
    this.depth -= 1;
    this.end = end;
  }

  string(): string {
    return utf8.decode(this.raw());
  }

  raw(): Uint8Array {
    const length = this.length();
    const from = this.position;
    this.position += length;
    return this.bytes.subarray(from, this.position);
  }

  /** An `int32`, a `bool` or an enum. */
  number(): number {
    return Number(BigInt.asIntN(64, this.varint()));
  }

  int64(): bigint {
    return BigInt.asIntN(64, this.varint());
  }

  /** A `sint32`: zigzag. */
  signed(): number {
    const value = Number(this.varint());
    return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
  }

  fixed64(): bigint {
    return this.view.getBigUint64(this.take(FIXED64, 8), true);
  }

  signedFixed64(): bigint {
    return this.view.getBigInt64(this.take(FIXED64, 8), true);
  }

  double(): number {
    return this.view.getFloat64(this.take(FIXED64, 8), true);
  }

  /** Values of a repeated field, one by one or packed. `read` reads one. */
  repeated<A>(read: () => A, type: "varint" | "fixed64", into: Array<A>): void {
    if (this.type !== LENGTH) {
      into.push(read());
      return;
    }
    const length = this.length();
    const until = this.position + length;
    const { end } = this;
    this.end = until;
    this.type = type === "varint" ? VARINT : FIXED64;
    while (this.position < until) {
      into.push(read());
    }
    this.end = end;
  }

  private varint(): bigint {
    this.expect(VARINT);
    return this.rawVarint();
  }

  private rawVarint(): bigint {
    // Most fit in four bytes, which a number adds up faster than a bigint.
    let low = 0;
    for (let shift = 0; shift < 28; shift += 7) {
      const byte = this.byte();
      low += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) {
        return BigInt(low);
      }
    }
    let value = BigInt(low);
    for (let shift = 28n; shift < 70n; shift += 7n) {
      const byte = this.byte();
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) {
        return BigInt.asUintN(64, value);
      }
    }
    throw new Corrupt("A number has no end.");
  }

  private byte(): number {
    const byte = this.position < this.end ? this.bytes[this.position] : undefined;
    if (byte === undefined) {
      throw new Corrupt("It is cut short.");
    }
    this.position += 1;
    return byte;
  }

  private length(): number {
    this.expect(LENGTH);
    const length = Number(this.rawVarint());
    if (length > this.end - this.position) {
      throw new Corrupt("It is cut short.");
    }
    return length;
  }

  private take(type: number, size: number): number {
    this.expect(type);
    const from = this.position;
    if (size > this.end - from) {
      throw new Corrupt("It is cut short.");
    }
    this.position += size;
    return from;
  }

  private expect(type: number): void {
    if (this.type !== type) {
      throw new Corrupt("A field is of another type than its own.");
    }
  }

  private skip(): void {
    switch (this.type) {
      case VARINT: {
        this.rawVarint();
        return;
      }
      case FIXED64: {
        this.take(FIXED64, 8);
        return;
      }
      case LENGTH: {
        this.raw();
        return;
      }
      case FIXED32: {
        this.take(FIXED32, 4);
        return;
      }
      default: {
        throw new Corrupt("A field is of a type there is not.");
      }
    }
  }
}

// --- writing ---------------------------------------------------------------------------------

const utf8Encoder = new TextEncoder();

const varintBytes = (value: number): Array<number> => {
  const bytes: Array<number> = [];
  let left = value;
  while (left >= 0x80) {
    bytes.push((left % 0x80) + 0x80);
    left = Math.floor(left / 0x80);
  }
  bytes.push(left);
  return bytes;
};

/** A field with a whole number no less than 0. */
export const numberField = (field: number, value: number): Uint8Array =>
  Uint8Array.from([...varintBytes(field * 8 + VARINT), ...varintBytes(value)]);

/** A field with bytes, a text or a message. */
export const bytesField = (field: number, value: Uint8Array | string): Uint8Array => {
  const bytes = typeof value === "string" ? utf8Encoder.encode(value) : value;
  return concat([
    Uint8Array.from([...varintBytes(field * 8 + LENGTH), ...varintBytes(bytes.length)]),
    bytes,
  ]);
};

export const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const whole = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
};
