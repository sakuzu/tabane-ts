// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A column of strings held as UTF-8 bytes (`ByteColumn`)
 *
 * The strings of a column (the ids of the rows, the keys of their order, the values of an
 * attribute) are held as one array of bytes and one array of offsets, the layout of the string
 * type of Arrow. A hundred thousand ids cost two typed arrays instead of a hundred thousand
 * strings of the engine, they make no garbage when a column is built again, and a Worker can
 * send them without a copy.
 *
 * The comparisons are on the bytes: the order of two strings is the order of their UTF-8 bytes
 * (not the order of their UTF-16 code units, which differs from it above U+E000 and on the
 * supplementary planes), and two strings are equal when their bytes are.
 *
 * A pure module: it uses only this package, so it runs in a Worker as well.
 */

import { TabaneError } from './error.js';

/**
 * A column of strings held as UTF-8 bytes
 *
 * Entry `i` is `bytes[offsets[i]]` up to `bytes[offsets[i + 1]]` (exclusive), so `offsets` has
 * one more value than the column has entries, and its values never decrease.
 *
 * @example A column of three strings: a, an empty one and 日本
 * ```ts
 * const column: ByteColumn = {
 *   offsets: new Int32Array([0, 1, 1, 7]),
 *   bytes: new Uint8Array([0x61, 0xe6, 0x97, 0xa5, 0xe6, 0x9c, 0xac]),
 * };
 * ```
 */
export interface ByteColumn {
  /** Where each entry starts in `bytes`, and where the last one ends (entries + 1 values) */
  readonly offsets: Int32Array;
  /** The UTF-8 bytes of every entry, entry after entry */
  readonly bytes: Uint8Array;
}

const encoder = new TextEncoder();
// A byte order mark at the start of a string is a character of it, kept as it is
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The number of entries of a column
 */
export function byteColumnLength(column: ByteColumn): number {
  return Math.max(0, column.offsets.length - 1);
}

/**
 * The column of a list of strings
 */
export function byteColumnFromStrings(values: readonly string[]): ByteColumn {
  const builder = new ByteColumnBuilder(values.length);
  for (const value of values) builder.add(value);
  return builder.finish();
}

/**
 * Entry `index` of a column as a string
 *
 * It decodes the bytes every time it is called; a caller that reads the same entry often keeps
 * the string itself.
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not UTF-8 (a page is
 *   read without reading its strings)
 */
export function utf8String(column: ByteColumn, index: number): string {
  const start = column.offsets[index];
  const end = column.offsets[index + 1];
  if (end <= start) return '';
  try {
    return decoder.decode(column.bytes.subarray(start, end));
  } catch {
    throw new TabaneError('unsupportedFormat', 'Tabane: a string that is not UTF-8');
  }
}

/**
 * Compares two runs of bytes in the order of their bytes (a shorter run that is a prefix of
 * the other comes first)
 *
 * @returns A negative number, 0 or a positive number
 */
export function compareByteRuns(
  a: Uint8Array,
  aStart: number,
  aEnd: number,
  b: Uint8Array,
  bStart: number,
  bEnd: number,
): number {
  const aLength = aEnd - aStart;
  const bLength = bEnd - bStart;
  const n = aLength < bLength ? aLength : bLength;
  for (let k = 0; k < n; k++) {
    const d = a[aStart + k] - b[bStart + k];
    if (d !== 0) return d;
  }
  return aLength - bLength;
}

/**
 * Whether entry `i` of `a` and entry `j` of `b` hold the same bytes
 */
export function equalUtf8(a: ByteColumn, i: number, b: ByteColumn, j: number): boolean {
  const aStart = a.offsets[i];
  const length = a.offsets[i + 1] - aStart;
  const bStart = b.offsets[j];
  if (b.offsets[j + 1] - bStart !== length) return false;
  const aBytes = a.bytes;
  const bBytes = b.bytes;
  for (let k = 0; k < length; k++) {
    if (aBytes[aStart + k] !== bBytes[bStart + k]) return false;
  }
  return true;
}

/** The offset basis of the 32 bit FNV-1a hash */
const FNV_OFFSET = 0x811c9dc5;
/** The prime of the 32 bit FNV-1a hash */
const FNV_PRIME = 0x01000193;

/**
 * The 32 bit FNV-1a hash of a run of bytes (an unsigned integer)
 */
export function hashByteRun(bytes: Uint8Array, start: number, end: number): number {
  let hash = FNV_OFFSET;
  for (let k = start; k < end; k++) {
    hash ^= bytes[k];
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

/**
 * Writes the UTF-8 bytes of a string into an array, which must hold three bytes per UTF-16 unit
 * of the string (what one unit encodes to at most)
 *
 * @returns The number of bytes written
 */
export function encodeUtf8Into(value: string, target: Uint8Array): number {
  return encoder.encodeInto(value, target).written;
}

/**
 * The number of UTF-8 bytes of a string of well-formed Unicode
 *
 * @throws TabaneError (`invalidInput`) when the string has a lone surrogate, which a value does
 *   not hold (`TextEncoder` would write U+FFFD for it, changing the string unseen)
 */
export function utf8LengthOf(value: string): number {
  const n = value.length;
  let length = 0;
  for (let k = 0; k < n; k++) {
    const unit = value.charCodeAt(k);
    if (unit < 0x80) length += 1;
    else if (unit < 0x800) length += 2;
    else if (unit >= 0xd800 && unit <= 0xdfff) {
      const next = k + 1 < n ? value.charCodeAt(k + 1) : 0;
      if (unit > 0xdbff || next < 0xdc00 || next > 0xdfff) {
        throw new TabaneError('invalidInput', 'A string with a lone surrogate is not a value');
      }
      length += 4;
      k++;
    } else length += 3;
  }
  return length;
}

/**
 * Writes the UTF-8 bytes of a string at `at` of an array, which must have room for three bytes
 * per UTF-16 unit of the string
 *
 * An ASCII string is written unit by unit: most strings of the data are short and ASCII (ids,
 * keys, codes), and `TextEncoder.encodeInto` costs a view of the array and a call into the
 * engine each time.
 *
 * @returns The number of bytes written
 */
export function writeUtf8(value: string, target: Uint8Array, at: number): number {
  const n = value.length;
  let k = 0;
  for (; k < n; k++) {
    const unit = value.charCodeAt(k);
    if (unit >= 0x80) break;
    target[at + k] = unit;
  }
  if (k === n) return n;
  return encoder.encodeInto(value, target.subarray(at)).written;
}

/**
 * Whether entry `i` of a column holds the bytes `bytes[0, length)`
 */
export function equalUtf8Bytes(
  column: ByteColumn,
  i: number,
  bytes: Uint8Array,
  length: number,
): boolean {
  const start = column.offsets[i];
  if (column.offsets[i + 1] - start !== length) return false;
  const own = column.bytes;
  for (let k = 0; k < length; k++) {
    if (own[start + k] !== bytes[k]) return false;
  }
  return true;
}

/**
 * Builds a column entry after entry
 *
 * The arrays grow by doubling, and `finish` hands out arrays of the exact length.
 */
export class ByteColumnBuilder {
  private offsets: Int32Array;
  private bytes: Uint8Array;
  private count = 0;
  private size = 0;

  /** @param expected The number of entries expected (the arrays start at that size) */
  constructor(expected = 16) {
    this.offsets = new Int32Array(Math.max(2, expected + 1));
    this.bytes = new Uint8Array(Math.max(16, expected * 8));
  }

  /** The number of entries added */
  get length(): number {
    return this.count;
  }

  /** Adds a string */
  add(value: string): void {
    // A UTF-8 string takes at most 3 bytes per UTF-16 code unit
    this.reserveBytes(value.length * 3);
    this.size += writeUtf8(value, this.bytes, this.size);
    this.push();
  }

  /** Adds the bytes `[start, end)` of an array as they are */
  addBytes(source: Uint8Array, start = 0, end = source.length): void {
    this.reserveBytes(end - start);
    this.bytes.set(source.subarray(start, end), this.size);
    this.size += end - start;
    this.push();
  }

  /** Where entry `index` added starts in {@link bytesAdded} */
  entryStart(index: number): number {
    return this.offsets[index];
  }

  /** Where entry `index` added ends in {@link bytesAdded} */
  entryEnd(index: number): number {
    return this.offsets[index + 1];
  }

  /** The array the bytes of the entries are added to (it changes when it grows) */
  get bytesAdded(): Uint8Array {
    return this.bytes;
  }

  /** Adds entry `index` of another column */
  addEntry(column: ByteColumn, index: number): void {
    this.addBytes(column.bytes, column.offsets[index], column.offsets[index + 1]);
  }

  /** The column of the entries added (the builder is not used afterwards) */
  finish(): ByteColumn {
    return {
      offsets: this.offsets.slice(0, this.count + 1),
      bytes: this.bytes.slice(0, this.size),
    };
  }

  private push(): void {
    this.count++;
    if (this.count + 1 > this.offsets.length) {
      const next = new Int32Array(this.offsets.length * 2);
      next.set(this.offsets);
      this.offsets = next;
    }
    this.offsets[this.count] = this.size;
  }

  private reserveBytes(extra: number): void {
    const needed = this.size + extra;
    if (needed <= this.bytes.length) return;
    let size = this.bytes.length * 2;
    while (size < needed) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.bytes.subarray(0, this.size));
    this.bytes = next;
  }
}
