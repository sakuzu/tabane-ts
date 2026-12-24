// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

/**
 * The test vectors of the values (`vectors/values.json` of github.com/sakuzu/tabane, in the clone
 * `tabane` next to this one): the canonical bytes of each value and its one JSON form, bytes
 * every decoder refuses, texts of JSON a reader takes, and texts it refuses. The file is what the
 * cases below give: the test fails when it differs, and `TABANE_VECTORS_WRITE=1` writes it again.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  decodeCanonicalValue,
  decodeCanonicalValueInParts,
  encodeCanonicalValue,
} from './canonical-value.js';
import { prettyJson } from './pretty-json.js';
import { isSameValue, parseValueJSON, type Value, valueFromJSON, valueToJSON } from './value.js';
import {
  BigInteger,
  Bytes,
  CalendarDate,
  DateTime,
  Decimal,
  Duration,
  Reference,
  TimeOfDay,
} from './value-kinds.js';

interface ValueVectors {
  values: { name: string; value?: unknown; f64?: string; hex: string }[];
  invalid: { name: string; hex: string }[];
  readable: { name: string; json: unknown; hex: string }[];
  invalidJSON: { name: string; json: unknown }[];
  invalidText: { name: string; text: string }[];
}

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/../g) ?? [], (b) => Number.parseInt(b, 16));

const FILE = join(import.meta.dirname, '../../tabane/vectors/values.json');
const WRITE = process.env.TABANE_VECTORS_WRITE === '1';

const VALUES: { name: string; value?: Value; f64?: string }[] = [
  { name: 'null', value: null },
  { name: 'false', value: false },
  { name: 'true', value: true },
  { name: 'zero', value: 0 },
  { name: 'one', value: 1 },
  { name: 'minus one', value: -1 },
  { name: 'the largest integer of one byte', value: 63 },
  { name: 'the smallest integer of two bytes', value: 64 },
  { name: 'minus 64', value: -64 },
  { name: 'the largest safe integer', value: Number.MAX_SAFE_INTEGER },
  { name: 'the smallest safe integer', value: -Number.MAX_SAFE_INTEGER },
  { name: 'two to the 53rd, a float64', value: 2 ** 53 },
  { name: 'a half', value: 0.5 },
  { name: 'minus zero, a float64', f64: '8000000000000000' },
  { name: 'a coordinate', value: 139.767123456789 },
  { name: 'NaN', value: Number.NaN },
  { name: 'the positive infinity', value: Number.POSITIVE_INFINITY },
  { name: 'the negative infinity', value: Number.NEGATIVE_INFINITY },
  { name: 'an object whose one key names a number JSON cannot write', value: { $number: 'NaN' } },
  { name: 'the empty string', value: '' },
  { name: 'a string', value: 'a' },
  { name: 'a string of two kanji', value: '日本' },
  { name: 'a string of a supplementary character', value: '😀' },
  { name: 'a string that starts with a byte order mark', value: '\uFEFFa' },
  { name: 'the empty array', value: [] },
  { name: 'an array', value: [1, 'a', null] },
  { name: 'the empty object', value: {} },
  { name: 'an object, keys in the order of their bytes', value: { b: 1, a: 2, aa: 3 } },
  { name: 'keys above the surrogates in UTF-8 order', value: { '\u{1F600}': 2, '\uE000': 1 } },
  { name: 'the first day', value: CalendarDate.parse('1970-01-01') },
  { name: 'a date', value: CalendarDate.parse('2026-10-16') },
  { name: 'a date before 1970', value: CalendarDate.parse('1868-10-23') },
  { name: 'a date of a year before 0', value: CalendarDate.parse('-000044-03-15') },
  { name: 'an instant without an offset', value: DateTime.parse('2026-10-16T00:30:00Z') },
  { name: 'the same instant with an offset', value: DateTime.parse('2026-10-16T09:30:00+09:00') },
  { name: 'an instant with an offset of 0', value: DateTime.parse('2026-10-16T00:30:00+00:00') },
  { name: 'an instant with milliseconds', value: DateTime.parse('2026-10-16T00:30:00.123Z') },
  {
    name: 'an instant with microseconds',
    value: DateTime.parse('2026-10-16T00:30:00.123456-03:30'),
  },
  { name: 'an instant before 1970', value: DateTime.parse('1969-12-31T23:59:59.999999Z') },
  {
    name: 'an instant with nanoseconds',
    value: DateTime.parse('2026-10-16T00:30:00.123456789Z'),
  },
  { name: 'a local date-time', value: DateTime.parse('2026-10-16T09:30:00') },
  { name: 'a local date-time with a fraction', value: DateTime.parse('2026-10-16T09:30:00.5') },
  { name: 'the first date-time', value: new DateTime(-9_223_372_036_855, 224_192_000) },
  { name: 'the last date-time', value: new DateTime(9_223_372_036_854, 775_807_999) },
  { name: 'the first day of a date', value: new CalendarDate(-(2 ** 31)) },
  { name: 'the last day of a date', value: new CalendarDate(2 ** 31 - 1) },
  { name: 'minus zero', value: -0 },
  { name: 'two to the 60th, a float64', value: 2 ** 60 },
  { name: 'a float64 of 22 digits', value: 1e21 },
  { name: 'an object whose one key names a big integer', value: { $bigint: '1' } },
  { name: 'two to the 53rd, a big integer', value: new BigInteger(2n ** 53n) },
  { name: 'minus two to the 53rd, a big integer', value: new BigInteger(-(2n ** 53n)) },
  { name: 'the largest big integer', value: new BigInteger(2n ** 64n - 1n) },
  { name: 'the smallest big integer', value: new BigInteger(-(2n ** 63n)) },
  { name: 'a decimal', value: Decimal.parse('123.45') },
  { name: 'a decimal with a zero of its scale', value: Decimal.parse('1.10') },
  { name: 'the same number with another scale', value: Decimal.parse('1.1') },
  { name: 'a negative decimal below 1', value: Decimal.parse('-0.05') },
  { name: 'a decimal of the scale 0', value: Decimal.parse('100') },
  { name: 'a decimal zero with a scale', value: Decimal.parse('0.00') },
  {
    name: 'the largest decimal',
    value: new Decimal(10n ** 76n - 1n, 76),
  },
  { name: 'the empty bytes', value: new Bytes(new Uint8Array()) },
  { name: 'bytes', value: new Bytes(new Uint8Array([0, 1, 2, 0xff])) },
  { name: 'midnight', value: TimeOfDay.parse('00:00:00') },
  { name: 'a time', value: TimeOfDay.parse('09:30:00') },
  { name: 'a time with a fraction', value: TimeOfDay.parse('09:30:00.5') },
  { name: 'the last nanosecond of a day', value: TimeOfDay.parse('23:59:59.999999999') },
  { name: 'a duration of 0', value: new Duration(0, 0, 0, 0) },
  { name: 'a duration', value: Duration.parse('P1M2DT3.5S') },
  { name: 'a duration of every part', value: Duration.parse('P1Y2M3DT4H5M6.000000007S') },
  { name: 'a negative duration', value: Duration.parse('-P1D') },
  { name: 'a negative duration below a second', value: new Duration(0, 0, 0, -1) },
  { name: 'a duration of both signs', value: new Duration(1, -2, 3, 500_000_000) },
  { name: 'a reference', value: new Reference('1AAAAAAAAAAAA-1A') },
  { name: 'a reference to an opaque id', value: new Reference('osm/way/123') },
  {
    name: 'references nested',
    value: { target: { featureId: new Reference('1AAAAAAAAAAAA-1A') }, ids: [new Reference('a')] },
  },
  { name: 'an object whose one key names a reference', value: { $reference: 'a' } },
  { name: 'an object whose one key names a form of JSON', value: { $date: 'not a date' } },
  { name: 'an object of the key __proto__', value: JSON.parse('{"__proto__":1}') as Value },
  {
    name: 'a nested value',
    value: {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [1.5, 0],
          [0, 1],
          [0, 0],
        ],
      ],
    },
  },
];

/** Bytes every decoder refuses */
const INVALID: { name: string; hex: string }[] = [
  { name: 'an integer not in its shortest form', hex: '038000' },
  { name: 'the integer minus zero', hex: '0340' },
  { name: 'an integer written as a float64', hex: '043ff0000000000000' },
  { name: 'a NaN of other bits', hex: '047ff8000000000001' },
  { name: 'a NaN with the sign bit', hex: '04fff8000000000000' },
  { name: 'keys out of order', hex: '070205016203010501610302' },
  { name: 'a key twice', hex: '070205016103010501610302' },
  { name: 'a string that is not UTF-8', hex: '0501ff' },
  { name: 'a length not in its shortest form', hex: '058000' },
  { name: 'a byte left over', hex: '0000' },
  { name: 'an unknown kind', hex: '10' },
  { name: 'bytes that end early', hex: '0601' },
  { name: 'a date that ends early', hex: '08' },
  { name: 'a date after its range', hex: '088080808010' },
  { name: 'a date before its range', hex: '08c180808010' },
  { name: 'nanoseconds of a second of 1,000,000,000', hex: '09008094ebdc0300' },
  { name: 'a bad mark of a zone', hex: '09000003' },
  { name: 'an offset of a day', hex: '09000001a016' },
  { name: 'a date-time after its range', hex: '09b7eb82bdef98040000' },
  { name: 'a date-time before its range', hex: '09f8eb82bdef98040000' },
  { name: 'a nanosecond after the last date-time', hex: '09b6eb82bdef980480c8f7f10200' },
  { name: 'bytes that end early of their count', hex: '0a0200' },
  { name: 'a big integer that is a number', hex: '0b01' },
  { name: 'the largest safe integer as a big integer', hex: '0bbfffffffffffff1f' },
  { name: 'a big integer of 2^64', hex: '0b80808080808080808004' },
  { name: 'a big integer below -2^63', hex: '0bc1808080808080808002' },
  { name: 'a big integer not in its shortest form', hex: '0b80808080808080a000' },
  { name: 'a scale above 76', hex: '0c4d00' },
  {
    name: 'a coefficient of 77 digits',
    hex: '0c008080808080808080808080d1b2dcf8a5ebddcb97a599f4abe992bbd0b6c5cc91ceb2dee102',
  },
  { name: 'a time of a day', hex: '0d8080bc8ac9d213' },
  { name: 'months of a duration of 2^31', hex: '0e8080808010000000' },
  { name: 'the seconds and the nanoseconds of a duration of two signs', hex: '0e00000141' },
  { name: 'nanoseconds of a duration of 1,000,000,000', hex: '0e00000080a8d6b907' },
  { name: 'seconds of a duration of 2^53', hex: '0e0000808080808080802000' },
  { name: 'a reference to the empty id', hex: '0f0000' },
  { name: 'a reference with a member after its id', hex: '0f016101' },
  { name: 'an array of more items than its bytes', hex: '06ffffffffffffff0f' },
  { name: 'an object of more members than its bytes', hex: '07ffffffffffffff0f' },
  { name: 'a key that is not UTF-8', hex: '070101ff00' },
  { name: 'an integer of more bytes than any', hex: `03${'80'.repeat(160)}01` },
  { name: 'an array of a count of more bytes than any', hex: `06${'80'.repeat(160)}01` },
  { name: 'an object of a count of more bytes than any', hex: `07${'80'.repeat(160)}01` },
];

/**
 * Texts of JSON a reader takes that a writer does not write, with the value they read as (by its
 * canonical bytes)
 */
const READABLE: { name: string; json: unknown }[] = [
  { name: 'a date-time with 1 digit of a fraction', json: { $datetime: '2026-10-16T00:30:00.1Z' } },
  {
    name: 'a date-time with zeros at the end',
    json: { $datetime: '2026-10-16T00:30:00.100000Z' },
  },
  { name: 'a time with 9 digits of zeros', json: { $time: '09:30:00.000000000' } },
  { name: 'a duration of months beyond a year', json: { $duration: 'P14M' } },
  { name: 'a duration of seconds only', json: { $duration: 'PT3600S' } },
  {
    name: 'a duration of its members',
    json: { $duration: { months: 0, days: 1, seconds: 0, nanoseconds: 0 } },
  },
];

/** Texts of JSON every reader refuses */
const INVALID_JSON: { name: string; json: unknown }[] = [
  { name: 'a big integer that is a number', json: { $bigint: '1' } },
  { name: 'a big integer with a leading zero', json: { $bigint: '09007199254740993' } },
  { name: 'a big integer of 2^64', json: { $bigint: '18446744073709551616' } },
  { name: 'a decimal -0', json: { $decimal: '-0.0' } },
  { name: 'a decimal with an exponent', json: { $decimal: '1e3' } },
  { name: 'a decimal with a leading zero', json: { $decimal: '01.5' } },
  { name: 'a base64 without its padding', json: { $bytes: 'AA' } },
  { name: 'a base64 with bits after its last byte', json: { $bytes: 'AB==' } },
  { name: 'a time of 24 hours', json: { $time: '24:00:00' } },
  { name: 'a time with 10 digits of a fraction', json: { $time: '09:30:00.0000000001' } },
  {
    name: 'a date-time with 10 digits of a fraction',
    json: { $datetime: '2026-10-16T00:30:00.0000000001Z' },
  },
  { name: 'a duration without a part', json: { $duration: 'P' } },
  { name: 'a duration with a sign in a part', json: { $duration: 'P1M-2D' } },
  { name: 'a duration with a fraction of a day', json: { $duration: 'P1.5D' } },
  {
    name: 'a duration of members of two signs of its seconds',
    json: { $duration: { months: 0, days: 0, seconds: 1, nanoseconds: -1 } },
  },
  { name: 'a reference to the empty id', json: { $reference: '' } },
  { name: 'a reference with members', json: { $reference: { id: 'a', element: 'b' } } },
  { name: 'a number -0 written otherwise', json: { $number: '-0.0' } },
  { name: 'a safe integer as a number JSON cannot write', json: { $number: '5' } },
  { name: 'a float64 integer written otherwise', json: { $number: '1.152921504606846976e18' } },
];

/** Texts every reader of JSON refuses, those a file of JSON cannot hold as JSON among them */
const INVALID_TEXT: { name: string; text: string }[] = [
  { name: 'a number past float64', text: '1e999' },
  { name: 'a negative number past float64 in an array', text: '[1, -1e999]' },
  { name: 'a number past float64 of an exponent with zeros', text: '{"a":2E+0400}' },
  { name: 'a number past float64 of many digits', text: `1${'0'.repeat(400)}.5` },
  { name: 'two values', text: '1 2' },
  { name: 'an array that ends early', text: '[1' },
  { name: 'no value', text: '' },
  { name: 'a string with a lone surrogate', text: '"\\ud800"' },
];

describe('the file of the vectors of values', () => {
  it('is what the cases give', () => {
    const values = VALUES.map((c) => {
      const v =
        c.f64 !== undefined ? new DataView(fromHex(c.f64).buffer).getFloat64(0, false) : c.value;
      return {
        name: c.name,
        ...(c.value !== undefined ? { value: valueToJSON(c.value) } : {}),
        ...(c.f64 !== undefined ? { f64: c.f64 } : {}),
        hex: toHex(encodeCanonicalValue(v as Value)),
      };
    });
    const readable = READABLE.map((c) => ({
      name: c.name,
      json: c.json,
      hex: toHex(encodeCanonicalValue(valueFromJSON(c.json))),
    }));
    for (const c of INVALID_JSON) expect(() => valueFromJSON(c.json), c.name).toThrow();
    for (const c of INVALID_TEXT) expect(() => parseValueJSON(c.text), c.name).toThrow();
    const text = `${prettyJson({
      format: 'tabane/1',
      values,
      invalid: INVALID,
      readable,
      invalidJSON: INVALID_JSON,
      invalidText: INVALID_TEXT,
    })}\n`;
    if (WRITE) writeFileSync(FILE, text);
    else expect(readFileSync(FILE, 'utf8')).toBe(text);
  });
});

const v = JSON.parse(readFileSync(FILE, 'utf8')) as ValueVectors;

describe('the vectors of values', () => {
  for (const c of v.values) {
    it(`encodes ${c.name}`, () => {
      const value =
        c.f64 !== undefined
          ? new DataView(fromHex(c.f64).buffer).getFloat64(0, false)
          : valueFromJSON(c.value);
      expect(toHex(encodeCanonicalValue(value))).toBe(c.hex);
      const back = decodeCanonicalValue(fromHex(c.hex)) as Value;
      expect(isSameValue(back, value)).toBe(true);
      if (c.value !== undefined) expect(valueToJSON(back)).toEqual(c.value);
    });
  }
  for (const c of v.invalid) {
    it(`refuses ${c.name}`, () => {
      const refused = expect.objectContaining({ name: 'TabaneError', code: 'unsupportedFormat' });
      expect(() => decodeCanonicalValue(fromHex(c.hex))).toThrow(refused);
      expect(() => [...decodeCanonicalValueInParts(fromHex(c.hex))]).toThrow(refused);
    });
  }
  for (const c of v.readable) {
    it(`reads ${c.name}`, () => {
      expect(toHex(encodeCanonicalValue(valueFromJSON(c.json)))).toBe(c.hex);
    });
  }
  for (const c of v.invalidJSON) {
    it(`refuses the JSON of ${c.name}`, () => {
      expect(() => valueFromJSON(c.json)).toThrow(
        expect.objectContaining({ name: 'TabaneError', code: 'invalidInput' }),
      );
    });
  }
  for (const c of v.invalidText) {
    it(`refuses the text of ${c.name}`, () => {
      expect(() => parseValueJSON(c.text)).toThrow(
        expect.objectContaining({ name: 'TabaneError', code: 'invalidInput' }),
      );
    });
  }
});
