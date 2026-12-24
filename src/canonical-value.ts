// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The canonical bytes of a value
 *
 * A value (`value.ts`) is written as one byte of its kind followed by its contents, in one
 * canonical form: the same value always gives the same bytes. Two values are therefore the same
 * when their bytes are, which is how the rows of a column share one entry of its dictionary, and a
 * nested value (an array or an object) and a value of a kind of its own (a date, a reference, ...)
 * are held in a column as these bytes and turned back into a value only when they are read.
 *
 * The form:
 *
 * | Byte | Kind | Contents |
 * | --- | --- | --- |
 * | 0 | null | none |
 * | 1 | false | none |
 * | 2 | true | none |
 * | 3 | integer | a signed variable-length integer |
 * | 4 | number | 8 bytes of a float64, big-endian |
 * | 5 | string | the number of bytes (unsigned variable-length) and the UTF-8 |
 * | 6 | array | the number of values (unsigned variable-length) and the values |
 * | 7 | object | the number of keys (unsigned variable-length) and the key (as a string) and the value of each |
 * | 8 | date | the days since 1970-01-01 (signed variable-length) |
 * | 9 | date-time | the seconds (signed), the nanoseconds (unsigned), then 0 (UTC), 1 and the offset in minutes (signed), or 2 (local) |
 * | 10 | bytes | the number of bytes (unsigned variable-length) and the bytes |
 * | 11 | big integer | a signed variable-length integer |
 * | 12 | decimal | the scale (unsigned variable-length), then the coefficient (signed variable-length) |
 * | 13 | time | the nanoseconds since midnight (unsigned variable-length) |
 * | 14 | duration | the months, the days, the seconds and the nanoseconds (signed variable-length) |
 * | 15 | reference | the id (as a string), then the byte 0 (the number of members after it) |
 *
 * - A number is an integer when `Number.isSafeInteger` holds and it is not `-0`; any other
 *   number is a float64, the infinities as they are and NaN with the bits `7ff8000000000000`
 *   only
 * - A bigint is written as the number or the big integer it is, and a `Uint8Array` as bytes
 * - The keys of an object are ordered by their UTF-8 bytes; a key whose value is `undefined` is
 *   refused
 * - A string or a key with a lone surrogate is refused, and so is an instance of a class that is
 *   not one of the kinds (a `Date`, a `Map`)
 * - The unsigned variable-length integer puts 7 bits per byte, the lowest first, with 0x80 on
 *   every byte but the last. The signed one puts the sign in 0x40 of the first byte with the 6
 *   lowest bits, then 7 bits per byte. Both are written in the fewest bytes
 *
 * A pure module: it uses only this package and what every platform has, so it runs in a Worker as well.
 */

import { TabaneError } from './error.js';
import { utf8LengthOf, writeUtf8 } from './utf8-column.js';
import type { Value } from './value.js';
import {
  BigInteger,
  Bytes,
  CalendarDate,
  DateTime,
  Decimal,
  Duration,
  kindOf,
  MAX_BIG_INTEGER,
  MAX_DECIMAL_SCALE,
  MIN_BIG_INTEGER,
  Reference,
  TimeOfDay,
} from './value-kinds.js';

/** The kinds of the canonical form */
export const CANONICAL_NULL = 0;
export const CANONICAL_FALSE = 1;
export const CANONICAL_TRUE = 2;
export const CANONICAL_INTEGER = 3;
export const CANONICAL_NUMBER = 4;
export const CANONICAL_STRING = 5;
export const CANONICAL_ARRAY = 6;
export const CANONICAL_OBJECT = 7;
export const CANONICAL_DATE = 8;
export const CANONICAL_DATE_TIME = 9;
export const CANONICAL_BYTES = 10;
export const CANONICAL_BIG_INTEGER = 11;
export const CANONICAL_DECIMAL = 12;
export const CANONICAL_TIME = 13;
export const CANONICAL_DURATION = 14;
export const CANONICAL_REFERENCE = 15;

/** The marks of the zones of a date-time */
const ZONE_UTC = 0;
const ZONE_OFFSET = 1;
const ZONE_LOCAL = 2;

/** The bits of the one NaN of the form */
const CANONICAL_NAN = [0x7f, 0xf8, 0, 0, 0, 0, 0, 0];

/** The largest integer a number holds exactly (2^53 - 1), as a bigint */
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
/** The largest magnitude of the coefficient of a decimal (10^76 - 1) */
const MAX_COEFFICIENT = 10n ** BigInt(MAX_DECIMAL_SCALE) - 1n;

/** The deepest nesting of arrays and objects a value may have */
export const CANONICAL_MAX_DEPTH = 32;

const encoder = new TextEncoder();
// A byte order mark at the start of a string is a character of it, kept as it is
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A growing array of bytes */
class ByteWriter {
  bytes = new Uint8Array(64);
  size = 0;
  private readonly view8 = new DataView(new ArrayBuffer(8));

  reserve(extra: number): void {
    const needed = this.size + extra;
    if (needed <= this.bytes.length) return;
    let size = this.bytes.length * 2;
    while (size < needed) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.bytes.subarray(0, this.size));
    this.bytes = next;
  }

  byte(value: number): void {
    this.reserve(1);
    this.bytes[this.size++] = value;
  }

  varUint(value: number): void {
    let rest = value;
    while (rest > 0x7f) {
      this.byte(0x80 | (rest % 0x80));
      rest = Math.floor(rest / 0x80);
    }
    this.byte(rest);
  }

  varInt(value: number): void {
    const negative = value < 0;
    let rest = negative ? -value : value;
    const first = rest % 0x40;
    rest = Math.floor(rest / 0x40);
    this.byte((rest > 0 ? 0x80 : 0) | (negative ? 0x40 : 0) | first);
    while (rest > 0) {
      const next = Math.floor(rest / 0x80);
      this.byte((next > 0 ? 0x80 : 0) | (rest % 0x80));
      rest = next;
    }
  }

  /** A signed variable-length integer of any size (a big integer, a coefficient) */
  varBigInt(value: bigint): void {
    const negative = value < 0n;
    let rest = negative ? -value : value;
    const first = Number(rest & 0x3fn);
    rest >>= 6n;
    this.byte((rest > 0n ? 0x80 : 0) | (negative ? 0x40 : 0) | first);
    while (rest > 0n) {
      const next = rest >> 7n;
      this.byte((next > 0n ? 0x80 : 0) | Number(rest & 0x7fn));
      rest = next;
    }
  }

  float64(value: number): void {
    this.reserve(8);
    if (Number.isNaN(value)) {
      // One NaN, whatever bits the platform gives it
      for (let k = 0; k < 8; k++) this.bytes[this.size + k] = CANONICAL_NAN[k];
    } else {
      this.view8.setFloat64(0, value, false);
      for (let k = 0; k < 8; k++) this.bytes[this.size + k] = this.view8.getUint8(k);
    }
    this.size += 8;
  }

  /** Bytes as they are */
  raw(value: Uint8Array): void {
    this.reserve(value.length);
    this.bytes.set(value, this.size);
    this.size += value.length;
  }

  /**
   * The number of bytes and the UTF-8 of a string. An ASCII string (most keys and values) is
   * written as it is read, with no array of its own; any other is measured, then encoded in
   * place
   */
  string(value: string): void {
    const n = value.length;
    const head = n < 0x80 ? 1 : varUintLength(n);
    this.reserve(head + n * 3);
    const bytes = this.bytes;
    const start = this.size + head;
    let k = 0;
    for (; k < n; k++) {
      const unit = value.charCodeAt(k);
      if (unit >= 0x80) break;
      bytes[start + k] = unit;
    }
    if (k === n) {
      this.varUint(n);
      this.size += n;
      return;
    }
    const length = utf8LengthOf(value);
    this.varUint(length);
    this.reserve(length);
    this.size += writeUtf8(value, this.bytes, this.size);
  }
}

/** The number of bytes of an unsigned variable-length integer */
function varUintLength(value: number): number {
  let length = 1;
  let rest = value;
  while (rest > 0x7f) {
    rest = Math.floor(rest / 0x80);
    length++;
  }
  return length;
}

/** The writer the values are written with, used again from one value to the next */
let scratch: ByteWriter | null = new ByteWriter();

/**
 * Writes a value in the canonical form into a writer used again from one value to the next
 *
 * A writer in use (a value written while another is, from a getter of an object) gets a new one.
 */
function writeCanonical<T>(value: unknown, take: (bytes: Uint8Array, size: number) => T): T {
  const writer = scratch ?? new ByteWriter();
  scratch = null;
  writer.size = 0;
  try {
    writeValue(writer, value, 0);
    return take(writer.bytes, writer.size);
  } finally {
    // A writer grown past a large value is not kept
    if (writer.bytes.length <= SCRATCH_KEPT_BYTES) scratch = writer;
    else scratch ??= new ByteWriter();
  }
}

/** The largest writer kept from one value to the next */
const SCRATCH_KEPT_BYTES = 1 << 16;

/**
 * Writes a value in the canonical form
 *
 * @throws when the value is not one of the kinds of the form (`undefined`, a key of an object
 *   whose value is `undefined`, a function, a symbol, an instance of a class that is not one of
 *   the kinds, a string with a lone surrogate, a bigint outside -2^63 to 2^64 - 1), or when it is
 *   nested deeper than 32 levels
 */
export function encodeCanonicalValue(value: unknown): Uint8Array {
  return writeCanonical(value, (bytes, size) => bytes.slice(0, size));
}

/**
 * What {@link appendCanonicalValue} adds the bytes of a value to
 */
export interface CanonicalByteSink {
  /** Adds the bytes `[start, end)` of an array as one entry */
  addBytes(source: Uint8Array, start: number, end: number): void;
}

/**
 * Writes a value in the canonical form and adds its bytes to a column as they are being built,
 * with no array of their own
 *
 * The value is written in full before anything is added, so a value refused adds nothing.
 *
 * @throws as {@link encodeCanonicalValue}
 */
export function appendCanonicalValue(value: unknown, sink: CanonicalByteSink): void {
  writeCanonical(value, (bytes, size) => sink.addBytes(bytes, 0, size));
}

function writeValue(writer: ByteWriter, value: unknown, depth: number): void {
  if (value === null) {
    writer.byte(CANONICAL_NULL);
    return;
  }
  switch (typeof value) {
    case 'boolean':
      writer.byte(value ? CANONICAL_TRUE : CANONICAL_FALSE);
      return;
    case 'number':
      if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
        writer.byte(CANONICAL_INTEGER);
        writer.varInt(value);
      } else {
        writer.byte(CANONICAL_NUMBER);
        writer.float64(value);
      }
      return;
    case 'string':
      writer.byte(CANONICAL_STRING);
      writer.string(value);
      return;
    case 'bigint':
      // The number or the big integer it is
      if (value >= -MAX_SAFE && value <= MAX_SAFE) {
        writer.byte(CANONICAL_INTEGER);
        writer.varInt(Number(value));
      } else {
        if (value < MIN_BIG_INTEGER || value > MAX_BIG_INTEGER) {
          throw new TabaneError('invalidInput', `Canonical value: ${value} is out of range`);
        }
        writer.byte(CANONICAL_BIG_INTEGER);
        writer.varBigInt(value);
      }
      return;
    case 'object': {
      if (writeKind(writer, value)) return;
      if (depth >= CANONICAL_MAX_DEPTH) {
        throw new TabaneError(
          'invalidInput',
          `Canonical value: nested deeper than ${CANONICAL_MAX_DEPTH}`,
        );
      }
      if (Array.isArray(value)) {
        writer.byte(CANONICAL_ARRAY);
        writer.varUint(value.length);
        for (const item of value) writeValue(writer, item, depth + 1);
        return;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TabaneError(
          'invalidInput',
          'Canonical value: an instance of a class is not a value',
        );
      }
      const record = value as Record<string, unknown>;
      const keys: string[] = [];
      const items: unknown[] = [];
      let plain = true;
      for (const key of Object.keys(record)) {
        const item = record[key];
        if (item === undefined) {
          throw new TabaneError(
            'invalidInput',
            `Canonical value: the key ${JSON.stringify(key)} has no value (undefined)`,
          );
        }
        keys.push(key);
        items.push(item);
        if (plain && !belowSurrogates(key)) plain = false;
      }
      const order = keyOrder(keys, plain);
      writer.byte(CANONICAL_OBJECT);
      writer.varUint(keys.length);
      for (let i = 0; i < order.length; i++) {
        const at = order[i];
        writer.string(keys[at]);
        writeValue(writer, items[at], depth + 1);
      }
      return;
    }
    default:
      throw new TabaneError('invalidInput', `Canonical value: a ${typeof value} is not a value`);
  }
}

/**
 * Writes a value of a kind of its own (a date, a reference, bytes, ...)
 *
 * @returns Whether the value was one
 */
function writeKind(writer: ByteWriter, value: object): boolean {
  if (value instanceof Uint8Array) {
    writer.byte(CANONICAL_BYTES);
    writer.varUint(value.length);
    writer.raw(value);
    return true;
  }
  switch (kindOf(value)) {
    case 'date':
      writer.byte(CANONICAL_DATE);
      writer.varInt((value as CalendarDate).days);
      return true;
    case 'datetime': {
      const d = value as DateTime;
      writer.byte(CANONICAL_DATE_TIME);
      writer.varInt(d.seconds);
      writer.varUint(d.nanoseconds);
      if (d.zone === 'utc') {
        writer.byte(ZONE_UTC);
      } else if (d.zone === 'offset') {
        writer.byte(ZONE_OFFSET);
        writer.varInt(d.offsetMinutes);
      } else {
        writer.byte(ZONE_LOCAL);
      }
      return true;
    }
    case 'bytes': {
      const bytes = (value as Bytes).toUint8Array();
      writer.byte(CANONICAL_BYTES);
      writer.varUint(bytes.length);
      writer.raw(bytes);
      return true;
    }
    case 'bigint':
      writer.byte(CANONICAL_BIG_INTEGER);
      writer.varBigInt((value as BigInteger).value);
      return true;
    case 'decimal':
      writer.byte(CANONICAL_DECIMAL);
      writer.varUint((value as Decimal).scale);
      writer.varBigInt((value as Decimal).coefficient);
      return true;
    case 'time':
      writer.byte(CANONICAL_TIME);
      writer.varUint((value as TimeOfDay).nanoseconds);
      return true;
    case 'duration': {
      const d = value as Duration;
      writer.byte(CANONICAL_DURATION);
      writer.varInt(d.months);
      writer.varInt(d.days);
      writer.varInt(d.seconds);
      writer.varInt(d.nanoseconds);
      return true;
    }
    case 'reference':
      writer.byte(CANONICAL_REFERENCE);
      writer.string((value as Reference).id);
      writer.byte(0);
      return true;
    default:
      return false;
  }
}

/** The most keys of an object put in order by an insertion sort */
const INSERTION_SORT_KEYS = 24;

/** Whether every UTF-16 unit of a string is below the surrogates (U+D800) */
function belowSurrogates(value: string): boolean {
  for (let k = 0; k < value.length; k++) {
    if (value.charCodeAt(k) >= 0xd800) return false;
  }
  return true;
}

/**
 * The places of the keys of an object in the order of their UTF-8 bytes
 *
 * Below the surrogates the order of the UTF-16 units is the order of the code points, which is
 * the order of the UTF-8 bytes, so the keys are compared as they are; a key at or above them (a
 * surrogate orders below U+E000 in UTF-16 and above it in UTF-8, and a lone one is written as
 * U+FFFD) is compared by its bytes. Keys of the same bytes keep the order they were given.
 */
function keyOrder(keys: readonly string[], plain: boolean): number[] {
  const n = keys.length;
  const order: number[] = new Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  if (n < 2) return order;
  if (plain && n <= INSERTION_SORT_KEYS) {
    // An insertion sort: an object has a few keys, often in the order already
    for (let i = 1; i < n; i++) {
      const key = keys[i];
      let j = i - 1;
      while (j >= 0 && keys[order[j]] > key) {
        order[j + 1] = order[j];
        j--;
      }
      order[j + 1] = i;
    }
    return order;
  }
  if (plain) {
    order.sort((a, b) => (keys[a] < keys[b] ? -1 : keys[a] > keys[b] ? 1 : a - b));
    return order;
  }
  const bytes = keys.map((key) => encoder.encode(key));
  order.sort((a, b) => compareBytes(bytes[a], bytes[b]) || a - b);
  return order;
}

/** The order of two arrays of bytes */
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let k = 0; k < n; k++) {
    if (a[k] !== b[k]) return a[k] - b[k];
  }
  return a.length - b.length;
}

/** The error of a variable-length integer written in more bytes than it needs */
function notShortest(): TabaneError {
  return new TabaneError(
    'unsupportedFormat',
    'Canonical value: a variable-length integer not in its shortest form',
  );
}

/** The error of a variable-length integer of more bytes than any it reads */
function tooLong(): TabaneError {
  return new TabaneError('unsupportedFormat', 'Canonical value: an integer above 2^53 - 1');
}

/** The most bytes of a text read without the decoder: a longer one read so would be a rope */
const SHORT_TEXT_BYTES = 12;

/** The bytes of the longest variable-length integer of 2^53 - 1, signed or not */
const MAX_INTEGER_BYTES = 8;

/** Reads the canonical form, refusing every other form of the same value */
class ByteReader {
  private readonly view: DataView;

  constructor(
    readonly bytes: Uint8Array,
    public at: number,
    readonly end: number,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  byte(): number {
    if (this.at >= this.end)
      throw new TabaneError('unsupportedFormat', 'Canonical value: the bytes end too early');
    return this.bytes[this.at++];
  }

  varUint(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; ; i++) {
      const b = this.byte();
      if (i > 0 && b === 0) throw notShortest();
      value += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) break;
      if (i + 1 >= MAX_INTEGER_BYTES) throw tooLong();
      scale *= 0x80;
    }
    if (value > Number.MAX_SAFE_INTEGER)
      throw new TabaneError('unsupportedFormat', 'Canonical value: an integer above 2^53 - 1');
    return value;
  }

  /** The number of the items of an array or the members of an object: each takes a byte or more */
  count(): number {
    const count = this.varUint();
    if (count > this.end - this.at)
      throw new TabaneError('unsupportedFormat', 'Canonical value: the bytes end too early');
    return count;
  }

  varInt(): number {
    const first = this.byte();
    const negative = (first & 0x40) !== 0;
    let value = first & 0x3f;
    let scale = 0x40;
    let more = (first & 0x80) !== 0;
    for (let i = 1; more; i++) {
      if (i >= MAX_INTEGER_BYTES) throw tooLong();
      const b = this.byte();
      if (b === 0) throw notShortest();
      value += (b & 0x7f) * scale;
      scale *= 0x80;
      more = (b & 0x80) !== 0;
    }
    if (negative && value === 0)
      throw new TabaneError('unsupportedFormat', 'Canonical value: the integer -0');
    if (value > Number.MAX_SAFE_INTEGER)
      throw new TabaneError(
        'unsupportedFormat',
        'Canonical value: an integer outside the safe range',
      );
    return negative ? -value : value;
  }

  /** A signed variable-length integer of any size, of a magnitude at most `max` */
  varBigInt(max: bigint): bigint {
    const first = this.byte();
    const negative = (first & 0x40) !== 0;
    let value = BigInt(first & 0x3f);
    let shift = 6n;
    let more = (first & 0x80) !== 0;
    while (more) {
      const b = this.byte();
      if (b === 0) throw notShortest();
      value |= BigInt(b & 0x7f) << shift;
      shift += 7n;
      more = (b & 0x80) !== 0;
      if (value > max) throw new TabaneError('unsupportedFormat', 'Canonical value: out of range');
    }
    if (negative && value === 0n)
      throw new TabaneError('unsupportedFormat', 'Canonical value: the integer -0');
    if (value > max) throw new TabaneError('unsupportedFormat', 'Canonical value: out of range');
    return negative ? -value : value;
  }

  /** Bytes as they are, copied */
  raw(length: number): Uint8Array {
    if (this.at + length > this.end)
      throw new TabaneError('unsupportedFormat', 'Canonical value: the bytes end too early');
    const out = this.bytes.slice(this.at, this.at + length);
    this.at += length;
    return out;
  }

  float64(): number {
    if (this.at + 8 > this.end)
      throw new TabaneError('unsupportedFormat', 'Canonical value: the bytes end too early');
    const value = this.view.getFloat64(this.at, false);
    if (Number.isNaN(value)) {
      for (let k = 0; k < 8; k++) {
        if (this.bytes[this.at + k] !== CANONICAL_NAN[k])
          throw new TabaneError('unsupportedFormat', 'Canonical value: a NaN of other bits');
      }
    }
    this.at += 8;
    if (Number.isSafeInteger(value) && !Object.is(value, -0))
      throw new TabaneError(
        'unsupportedFormat',
        'Canonical value: an integer written as a float64',
      );
    return value;
  }

  string(): string {
    const length = this.varUint();
    if (this.at + length > this.end)
      throw new TabaneError('unsupportedFormat', 'Canonical value: the bytes end too early');
    const value =
      this.#short(length) ?? decoder.decode(this.bytes.subarray(this.at, this.at + length));
    this.at += length;
    return value;
  }

  /** The text of a few bytes of ASCII, read without the decoder (null when they are not) */
  #short(length: number): string | null {
    if (length > SHORT_TEXT_BYTES) return null;
    const { bytes, at } = this;
    let out = '';
    for (let i = at; i < at + length; i++) {
      const b = bytes[i] as number;
      if (b >= 0x80) return null;
      out += String.fromCharCode(b);
    }
    return out;
  }

  /**
   * The key of an object: the keys are in the order of their UTF-8 bytes, each once
   *
   * @param last Where the bytes of the key before it are (null for the first key)
   */
  key(last: KeyBytes | null): { key: string; bytes: KeyBytes } {
    const length = this.varUint();
    const start = this.at;
    if (start + length > this.end)
      throw new TabaneError('unsupportedFormat', 'Canonical value: the bytes end too early');
    const end = start + length;
    if (last !== null && this.#compareKeys(last, start, end) <= 0) {
      throw new TabaneError(
        'unsupportedFormat',
        'Canonical value: the keys of an object are not in order or are repeated',
      );
    }
    const key = this.#short(length) ?? decoder.decode(this.bytes.subarray(start, end));
    this.at = end;
    return { key, bytes: { start, end } };
  }

  /** The order of the bytes of the key at `start` to `end` after the key before it */
  #compareKeys(last: KeyBytes, start: number, end: number): number {
    const { bytes } = this;
    const common = Math.min(last.end - last.start, end - start);
    for (let i = 0; i < common; i++) {
      const d = (bytes[start + i] as number) - (bytes[last.start + i] as number);
      if (d !== 0) return d;
    }
    return end - start - (last.end - last.start);
  }
}

/** Where the bytes of a key are */
interface KeyBytes {
  readonly start: number;
  readonly end: number;
}

/**
 * Reads a value written by {@link encodeCanonicalValue}
 *
 * @param start Where the value starts in `bytes`
 * @param end Where it ends (the end of `bytes` when omitted); the value must use every byte
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not one value of the
 *   form
 */
export function decodeCanonicalValue(bytes: Uint8Array, start = 0, end = bytes.length): Value {
  try {
    const reader = new ByteReader(bytes, start, end);
    const value = readValue(reader, 0);
    if (reader.at !== end)
      throw new TabaneError('unsupportedFormat', 'Canonical value: bytes are left over');
    return value as Value;
  } catch (error) {
    throw unreadable(error);
  }
}

/**
 * The error of bytes that are not of the form: what a value of a kind refuses (a time of 25 hours)
 * and a string that is not UTF-8 are errors of the bytes here, not of an input
 */
function unreadable(error: unknown): TabaneError {
  if (error instanceof TabaneError && error.code === 'unsupportedFormat') return error;
  return new TabaneError(
    'unsupportedFormat',
    error instanceof TabaneError ? error.message : `Canonical value: ${String(error)}`,
  );
}

/** The depth of the values {@link decodeCanonicalValueInParts} gives way in */
const PARTS_DEPTH = 4;

/** The items of an array read between two parts */
const ITEMS_OF_PART = 1024;

/**
 * {@link decodeCanonicalValue} in parts: a task that takes them as long as it has time for them
 * lets other work run between them. It gives way in the arrays and the objects of the first levels
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not one value of the
 *   form
 */
export function* decodeCanonicalValueInParts(bytes: Uint8Array): Generator<void, Value, void> {
  try {
    const reader = new ByteReader(bytes, 0, bytes.length);
    const value = yield* readValueInParts(reader, 0);
    if (reader.at !== bytes.length)
      throw new TabaneError('unsupportedFormat', 'Canonical value: bytes are left over');
    return value as Value;
  } catch (error) {
    throw unreadable(error);
  }
}

function* readValueInParts(reader: ByteReader, depth: number): Generator<void, unknown, void> {
  const kind = reader.bytes[reader.at];
  if (depth >= PARTS_DEPTH || (kind !== CANONICAL_ARRAY && kind !== CANONICAL_OBJECT)) {
    return readValue(reader, depth);
  }
  reader.at++;
  const count = reader.count();
  if (kind === CANONICAL_ARRAY) {
    const out: unknown[] = new Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = yield* readValueInParts(reader, depth + 1);
      if (i % ITEMS_OF_PART === ITEMS_OF_PART - 1) yield;
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  let last: KeyBytes | null = null;
  for (let i = 0; i < count; i++) {
    const { key, bytes } = reader.key(last);
    last = bytes;
    putMember(out, key, yield* readValueInParts(reader, depth + 1));
  }
  return out;
}

/** Puts a member: a key named `__proto__` is an own property, as it was in the value written */
function putMember(out: Record<string, unknown>, key: string, item: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(out, key, {
      value: item,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    out[key] = item;
  }
}

function readValue(reader: ByteReader, depth: number): unknown {
  const kind = reader.byte();
  switch (kind) {
    case CANONICAL_NULL:
      return null;
    case CANONICAL_FALSE:
      return false;
    case CANONICAL_TRUE:
      return true;
    case CANONICAL_INTEGER:
      return reader.varInt();
    case CANONICAL_NUMBER:
      return reader.float64();
    case CANONICAL_STRING:
      return reader.string();
    case CANONICAL_ARRAY: {
      if (depth >= CANONICAL_MAX_DEPTH)
        throw new TabaneError('unsupportedFormat', 'Canonical value: nested too deep');
      const count = reader.count();
      const out: unknown[] = new Array(count);
      for (let i = 0; i < count; i++) out[i] = readValue(reader, depth + 1);
      return out;
    }
    case CANONICAL_OBJECT: {
      if (depth >= CANONICAL_MAX_DEPTH)
        throw new TabaneError('unsupportedFormat', 'Canonical value: nested too deep');
      const count = reader.count();
      const out: Record<string, unknown> = {};
      let last: KeyBytes | null = null;
      for (let i = 0; i < count; i++) {
        const { key, bytes } = reader.key(last);
        last = bytes;
        putMember(out, key, readValue(reader, depth + 1));
      }
      return out;
    }
    case CANONICAL_DATE:
      return new CalendarDate(reader.varInt());
    case CANONICAL_DATE_TIME: {
      const seconds = reader.varInt();
      const nanoseconds = reader.varUint();
      const zone = reader.byte();
      if (zone === ZONE_UTC) return new DateTime(seconds, nanoseconds, 'utc');
      if (zone === ZONE_LOCAL) return new DateTime(seconds, nanoseconds, 'local');
      if (zone !== ZONE_OFFSET)
        throw new TabaneError('unsupportedFormat', `Canonical value: unknown zone ${zone}`);
      return new DateTime(seconds, nanoseconds, 'offset', reader.varInt());
    }
    case CANONICAL_BYTES:
      return new Bytes(reader.raw(reader.varUint()));
    case CANONICAL_BIG_INTEGER: {
      const negative = (reader.bytes[reader.at] & 0x40) !== 0;
      return new BigInteger(reader.varBigInt(negative ? -MIN_BIG_INTEGER : MAX_BIG_INTEGER));
    }
    case CANONICAL_DECIMAL: {
      const scale = reader.varUint();
      return new Decimal(reader.varBigInt(MAX_COEFFICIENT), scale);
    }
    case CANONICAL_TIME:
      return new TimeOfDay(reader.varUint());
    case CANONICAL_DURATION:
      return new Duration(reader.varInt(), reader.varInt(), reader.varInt(), reader.varInt());
    case CANONICAL_REFERENCE: {
      const id = reader.string();
      if (reader.byte() !== 0) {
        throw new TabaneError(
          'unsupportedFormat',
          'Canonical value: a reference with members after its id',
        );
      }
      return new Reference(id);
    }
    default:
      throw new TabaneError('unsupportedFormat', `Canonical value: unknown kind ${kind}`);
  }
}
