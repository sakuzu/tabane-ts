// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The ids and the keys of the rows of the Tabane format
 *
 * An id is an origin and a number. The origin is a 64-bit number that names where ids are made
 * (each origin numbers its ids from 1 and never uses a number twice); the number is from 1 to
 * 2^53 - 1. As text, an id is the origin in 13 digits of Crockford's base 32 (uppercase, most
 * significant first; the first digit holds the top 4 bits, so it is `0` to `F`), `-`, and the
 * number in base 32 without leading zeros: `1AAAAAAAAAAAA-1A`. Rows made together take numbers
 * that follow each other, so the ids of a run of rows are a few bytes.
 *
 * Row `i` of a run that follows the key `stem` has the key `stem` followed by the suffix of `i`:
 * one digit for the number of digits of `i` in base 61, then those digits, written with `1` to `z`
 * (`0-9A-Za-z` without `0`). A suffix never holds a `0` and a larger `i` gives a larger suffix, so
 * the rows keep their order and a key can be made between two of them. A row may instead have a
 * key of its own, which a page writes as it is.
 *
 * A pure module: it uses only this package and what every platform has, so it runs in a Worker as well.
 */

import { shown, TabaneError } from './error.js';

/** The digits of Crockford's base 32 */
const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** The value of each character code in {@link BASE32} (-1 for the others) */
const BASE32_VALUE = new Int8Array(128).fill(-1);
for (let k = 0; k < BASE32.length; k++) BASE32_VALUE[BASE32.charCodeAt(k)] = k;

/** The digits of a key, in the order of their values and their codes */
const KEY_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** The value of each character code in {@link KEY_DIGITS} (-1 for the others) */
const KEY_DIGIT_VALUE = new Int8Array(128).fill(-1);
for (let k = 0; k < KEY_DIGITS.length; k++) KEY_DIGIT_VALUE[KEY_DIGITS.charCodeAt(k)] = k;

/**
 * A numbered id, taken apart: its origin (13 digits of base 32) and its number. The id of a row is
 * a string, and one that is not of this form is a text id
 */
export interface Id {
  /** Who made the id: 13 digits of base 32, the first `0` to `F` */
  readonly origin: string;
  /** Its number among the ids of the origin, from 1 to 2^53 - 1 */
  readonly number: number;
}

/**
 * Whether a string is an origin: 13 digits of Crockford's base 32, the first `0` to `F`
 */
export function isOrigin(s: string): boolean {
  if (typeof s !== 'string' || s.length !== 13) return false;
  for (let k = 0; k < 13; k++) {
    const c = s.charCodeAt(k);
    const v = c < 128 ? BASE32_VALUE[c] : -1;
    if (v < 0 || (k === 0 && v > 15)) return false;
  }
  return true;
}

/**
 * The 8 bytes of an origin, big-endian
 */
export function originBytes(origin: string): Uint8Array {
  if (!isOrigin(origin))
    throw new TabaneError('invalidInput', `Tabane: not an origin: ${shown(origin)}`);
  // 4 bits, then 12 digits of 5 bits: 64 bits as two halves of 32
  let hi = 0;
  let lo = BASE32_VALUE[origin.charCodeAt(0)];
  for (let k = 1; k < 13; k++) {
    const v = BASE32_VALUE[origin.charCodeAt(k)];
    // Shift (hi, lo) left by 5 and add v
    hi = ((hi << 5) | (lo >>> 27)) >>> 0;
    lo = ((lo << 5) | v) >>> 0;
  }
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, hi, false);
  view.setUint32(4, lo, false);
  return out;
}

/**
 * The origin of 8 bytes, big-endian
 *
 * @throws `TabaneError` with the code `invalidInput` when there are not 8 bytes from `at` on
 */
export function originFromBytes(bytes: Uint8Array, at = 0): string {
  if (!Number.isInteger(at) || at < 0 || at + 8 > bytes.length)
    throw new TabaneError('invalidInput', `Tabane: no 8 bytes of an origin at ${shown(at)}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset + at, 8);
  let hi = view.getUint32(0, false);
  let lo = view.getUint32(4, false);
  const digits = new Array<string>(13);
  for (let k = 12; k >= 1; k--) {
    digits[k] = BASE32[lo & 31];
    lo = ((lo >>> 5) | ((hi & 31) << 27)) >>> 0;
    hi >>>= 5;
  }
  digits[0] = BASE32[lo & 15];
  return digits.join('');
}

/**
 * A number in base 32 without leading zeros
 *
 * @throws `TabaneError` with the code `invalidInput` when it is not an integer from 0 to 2^53 - 1
 */
export function base32Of(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new TabaneError('invalidInput', `Tabane: not a number of an id: ${shown(n)}`);
  let s = '';
  let rest = n;
  do {
    s = BASE32[rest % 32] + s;
    rest = Math.floor(rest / 32);
  } while (rest > 0);
  return s;
}

/**
 * The text of an id: the origin, `-`, the number in base 32
 */
export function formatId(id: Id): string {
  return `${id.origin}-${base32Of(id.number)}`;
}

/**
 * The id of a text, or null when the text is not one: 13 digits of an origin, `-`, and a number
 * from 1 to 2^53 - 1 in base 32 without leading zeros
 */
export function parseId(text: string): Id | null {
  if (typeof text !== 'string') return null;
  if (text.length < 15 || text.length > 25 || text.charCodeAt(13) !== 45) return null;
  const origin = text.slice(0, 13);
  if (!isOrigin(origin)) return null;
  if (text.charCodeAt(14) === 48) return null;
  let n = 0;
  for (let k = 14; k < text.length; k++) {
    const c = text.charCodeAt(k);
    const v = c < 128 ? BASE32_VALUE[c] : -1;
    if (v < 0) return null;
    n = n * 32 + v;
  }
  if (n < 1 || n > Number.MAX_SAFE_INTEGER) return null;
  return { origin, number: n };
}

/**
 * The suffix of row `i` of a run: the number of its digits (one key digit), then its digits in
 * base 61 written with `1` to `z`
 */
export function rowSuffixOf(i: number): string {
  if (!Number.isSafeInteger(i) || i < 0)
    throw new TabaneError('invalidInput', `Tabane: not a row: ${shown(i)}`);
  let digits = '';
  let rest = i;
  do {
    digits = KEY_DIGITS[1 + (rest % 61)] + digits;
    rest = Math.floor(rest / 61);
  } while (rest > 0);
  return KEY_DIGITS[digits.length] + digits;
}

/** The value in {@link KEY_DIGITS} of the character at `at` of a text (-1 for another) */
function keyDigitAt(text: string, at: number): number {
  const c = text.charCodeAt(at);
  return c < 128 ? KEY_DIGIT_VALUE[c] : -1;
}

/** The value of the first digit of the keys without a whole part (`V`) */
const NO_WHOLE = 31;

/**
 * Steps a whole part of key digits up or down, past the values that end with `0` (no key does);
 * false when it runs out of its digits
 */
function stepWhole(values: number[], step: 1 | -1): boolean {
  do {
    let k = values.length - 1;
    for (; k >= 0; k--) {
      const value = (values[k] as number) + step;
      values[k] = (value + KEY_DIGITS.length) % KEY_DIGITS.length;
      if (value >= 0 && value < KEY_DIGITS.length) break;
    }
    if (k < 0) return false;
  } while (values[values.length - 1] === 0);
  return true;
}

/** The key next to the whole part of `key`, up or down */
function keyNextTo(key: string, step: 1 | -1): string | null {
  const head = keyDigitAt(key, 0);
  if (head < 0) return null;
  const width = Math.abs(head - NO_WHOLE);
  const values = new Array<number>(width).fill(0);
  for (let k = 0; k < width && k + 1 < key.length; k++) {
    const value = keyDigitAt(key, k + 1);
    if (value < 0) return null;
    values[k] = value;
  }
  if (stepWhole(values, step)) {
    return KEY_DIGITS[head] + values.map((value) => KEY_DIGITS[value]).join('');
  }
  const next = head + step;
  if (next < 0 || next >= KEY_DIGITS.length) return null;
  const digits = Math.abs(next - NO_WHOLE);
  if (digits === 0) return KEY_DIGITS[next] as string;
  return KEY_DIGITS[next] + (step > 0 ? `${'0'.repeat(digits - 1)}1` : 'z'.repeat(digits));
}

/**
 * The key that follows `key` at the end of a list of keys, which does not grow however many are
 * made one after the other
 *
 * The first digit of a key tells how many digits its whole part has: `V` none, and one more for
 * each digit up from it (`W` one, `X` two) or down from it (`U` one, `T` two). The keys counted
 * this way are `V`, `W1` to `Wz`, `X01` to `X0z`, `X11` and so on, no value ending with `0`. What
 * follows the whole part is left out and the digits it lacks are read as `0`, so any key of key
 * digits gives one, and a key made from the key of a run of rows comes after all of them.
 *
 * @returns The key; null when `key` does not start with key digits, or the digits of the whole
 *   part are used up (the whole part of `z` at its largest)
 */
export function keyAfter(key: string): string | null {
  return keyNextTo(key, 1);
}

/**
 * The key that comes before `key` at the start of a list of keys: `V`, `Uz` to `U1`, `Tzz` and so
 * on (see {@link keyAfter})
 *
 * @returns The key; null when `key` does not start with key digits, or the digits of the whole
 *   part are used up (the whole part of `0` at its smallest)
 */
export function keyBefore(key: string): string | null {
  return keyNextTo(key, -1);
}

/**
 * The row whose key after `stem` is `key`, when `key` is `stem` and the suffix of a row a key can
 * number (a row of at most 2^53 - 2, written as that row plus 1); -1 otherwise
 */
export function rowOfKey(key: string, stem: string): number {
  if (!key.startsWith(stem)) return -1;
  const at = stem.length;
  // 61^9 is above 2^53, so no such row has more than 9 digits
  const digits = keyDigitAt(key, at);
  if (digits < 1 || digits > 9 || key.length !== at + 1 + digits) return -1;
  if (digits > 1 && keyDigitAt(key, at + 1) === 1) return -1;
  let i = 0;
  for (let k = at + 1; k < key.length; k++) {
    const v = keyDigitAt(key, k);
    if (v < 1) return -1;
    i = i * 61 + v - 1;
    if (i >= Number.MAX_SAFE_INTEGER) return -1;
  }
  return i;
}
