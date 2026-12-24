// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The values, their canonical bytes and their JSON form, the dates and date-times, and the
 * kinds of values (cases written by hand)
 */

import { describe, expect, it } from 'vitest';
import { decodeCanonicalValue, encodeCanonicalValue } from './canonical-value.js';
import { isSameValue, isValue, valueFromJSON, valueToJSON } from './value.js';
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

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

describe('values', () => {
  it('have the bytes written by hand', () => {
    expect(toHex(encodeCanonicalValue(null))).toBe('00');
    expect(toHex(encodeCanonicalValue(64))).toBe('038001');
    expect(toHex(encodeCanonicalValue(-64))).toBe('03c001');
    expect(toHex(encodeCanonicalValue(0.5))).toBe('043fe0000000000000');
    expect(toHex(encodeCanonicalValue('日本'))).toBe('0506e697a5e69cac');
    expect(toHex(encodeCanonicalValue({ b: 1, a: 2 }))).toBe('07020161030201620301');
    // U+E000 (ee 80 80) comes before U+1F600 (f0 9f 98 80) in UTF-8, after it in UTF-16
    expect(toHex(encodeCanonicalValue({ '\u{1F600}': 2, '\uE000': 1 }))).toBe(
      '070203ee8080030104f09f98800302',
    );
  });

  it('read back', () => {
    for (const v of [null, true, 0, -1, 2 ** 53, 1e-300, 'x', [1, [2]], { a: { b: [] } }]) {
      expect(isSameValue(decodeCanonicalValue(encodeCanonicalValue(v)), v)).toBe(true);
    }
    expect(Object.is(decodeCanonicalValue(encodeCanonicalValue(-0)), -0)).toBe(true);
  });

  it('write one NaN, and the infinities', () => {
    const nan = new DataView(new ArrayBuffer(8));
    nan.setUint32(0, 0x7ff80000);
    nan.setUint32(4, 1);
    expect(toHex(encodeCanonicalValue(nan.getFloat64(0)))).toBe('047ff8000000000000');
    expect(isSameValue(Number.NaN, Number.NaN)).toBe(true);
    expect(isSameValue(Number.NaN, Number.POSITIVE_INFINITY)).toBe(false);
    expect(decodeCanonicalValue(encodeCanonicalValue(Number.NEGATIVE_INFINITY))).toBe(
      Number.NEGATIVE_INFINITY,
    );
  });

  it('refuse what is not a value', () => {
    expect(() => encodeCanonicalValue('\uD800')).toThrow();
    expect(() => encodeCanonicalValue({ a: undefined } as never)).toThrow();
  });

  it('tell 0 from -0, and 1 from 1.0 not', () => {
    expect(isSameValue(0, -0)).toBe(false);
    expect(isSameValue(1, 1.0)).toBe(true);
    expect(isSameValue({ a: [1] }, { a: [1] })).toBe(true);
    expect(isSameValue([1], { 0: 1 })).toBe(false);
  });
});

describe('dates and date-times', () => {
  it('count the days of the proleptic Gregorian calendar', () => {
    expect(CalendarDate.parse('1970-01-01').days).toBe(0);
    expect(CalendarDate.parse('2000-03-01').days).toBe(11017);
    expect(CalendarDate.parse('1969-12-31').days).toBe(-1);
    for (const t of ['2026-10-16', '1600-02-29', '-000044-03-15', '+012345-06-07', '0000-01-01']) {
      expect(CalendarDate.parse(t).toString()).toBe(t);
    }
    expect(() => CalendarDate.parse('2026-02-29')).toThrow();
    expect(() => CalendarDate.parse('2026-13-01')).toThrow();
  });

  it('keep the instant and the offset apart', () => {
    const z = DateTime.parse('2026-10-16T00:30:00Z');
    const tokyo = DateTime.parse('2026-10-16T09:30:00+09:00');
    expect(z.seconds).toBe(tokyo.seconds);
    expect(z.seconds).toBe(Date.UTC(2026, 9, 16, 0, 30) / 1000);
    expect(isSameValue(z, tokyo)).toBe(false);
    expect(tokyo.toString()).toBe('2026-10-16T09:30:00+09:00');
    expect(DateTime.parse('1969-12-31T23:59:59.5Z').toString()).toBe('1969-12-31T23:59:59.5Z');
    expect(DateTime.parse('1969-12-31T23:59:59.5Z').seconds).toBe(-1);
    expect(() => DateTime.parse('2026-10-16T24:00:00Z')).toThrow();
    expect(DateTime.parse('2026-10-16T00:00:00.1234567Z').nanoseconds).toBe(123_456_700);
    expect(() => DateTime.parse('2026-10-16T00:00:00.1234567891Z')).toThrow();
  });

  it('read back, and keep their kind through JSON', () => {
    const v = {
      a: CalendarDate.parse('2026-10-16'),
      b: [DateTime.parse('2026-10-16T09:30:00+09:00')],
      c: { $date: 'x' },
    };
    expect(isSameValue(decodeCanonicalValue(encodeCanonicalValue(v)), v)).toBe(true);
    const json = JSON.parse(JSON.stringify(valueToJSON(v)));
    expect(json.c).toEqual({ $object: { $date: 'x' } });
    expect(isSameValue(valueFromJSON(json), v)).toBe(true);
  });
});

describe('the kinds of values', () => {
  it('are of three zones of date-times', () => {
    const local = DateTime.parse('2026-10-16T09:30:00');
    const utc = DateTime.parse('2026-10-16T09:30:00Z');
    const zero = DateTime.parse('2026-10-16T09:30:00+00:00');
    expect([local.zone, utc.zone, zero.zone]).toEqual(['local', 'utc', 'offset']);
    expect(local.seconds).toBe(utc.seconds);
    expect(isSameValue(local, utc)).toBe(false);
    expect(isSameValue(utc, zero)).toBe(false);
    expect(local.toString()).toBe('2026-10-16T09:30:00');
    expect(() => new DateTime(0, 0, 'utc', 60)).toThrow();
    expect(DateTime.fromDate(new Date(1500)).toString()).toBe('1970-01-01T00:00:01.5Z');
    expect(DateTime.parse('2026-10-16T09:30:00.123456789Z').toDate().getTime()).toBe(
      Date.UTC(2026, 9, 16, 9, 30, 0, 123),
    );
  });

  it('write times and durations in their one text', () => {
    expect(TimeOfDay.parse('09:30:00.500').toString()).toBe('09:30:00.5');
    expect(TimeOfDay.parse('23:59:59.999999999').nanosecond).toBe(999_999_999);
    expect(Duration.parse('P14M').toString()).toBe('P1Y2M');
    expect(Duration.parse('PT3600S').toString()).toBe('PT1H');
    expect(Duration.parse('-P1DT0.5S').toString()).toBe('-P1DT0.5S');
    expect(Duration.parse('-P1DT0.5S').nanoseconds).toBe(-500_000_000);
    expect(new Duration(0, 0, 0, 0).toString()).toBe('PT0S');
    expect(new Duration(1, -2, 3, 500_000_000).toJSON()).toEqual({
      $duration: { months: 1, days: -2, seconds: 3, nanoseconds: 500_000_000 },
    });
    expect(() => new Duration(0, 0, 1, -1)).toThrow();
    expect(() => Duration.parse('P')).toThrow();
    expect(() => Duration.parse('PT')).toThrow();
  });

  it('keep the scale of a decimal and the range of a big integer', () => {
    expect(Decimal.parse('1.10').toString()).toBe('1.10');
    expect(isSameValue(Decimal.parse('1.10'), Decimal.parse('1.1'))).toBe(false);
    expect(Decimal.parse('-0.05').coefficient).toBe(-5n);
    expect(() => Decimal.parse('-0')).toThrow();
    expect(() => new BigInteger(5n)).toThrow();
    expect(() => new BigInteger(2n ** 64n)).toThrow();
    expect(isSameValue(new BigInteger(2n ** 60n), 2 ** 60)).toBe(false);
  });

  it('hold bytes that do not change', () => {
    const source = new Uint8Array([1, 2, 3]);
    const b = new Bytes(source);
    source[0] = 9;
    expect([...b.toUint8Array()]).toEqual([1, 2, 3]);
    b.toUint8Array()[0] = 9;
    expect(b.toString()).toBe('AQID');
    expect(JSON.stringify({ b })).toBe('{"b":{"$bytes":"AQID"}}');
  });

  it('tell a reference from the string of its id', () => {
    expect(isSameValue(new Reference('a'), 'a')).toBe(false);
    expect(isSameValue(new Reference('a'), new Reference('a'))).toBe(true);
    expect(() => new Reference('')).toThrow();
  });

  it('take the classes of another implementation of the same kinds', () => {
    // A class marked with the kind of a date-time, as another library writes its own
    class OtherDateTime {
      readonly seconds = 0;
      readonly nanoseconds = 5;
      readonly zone = 'utc';
      readonly offsetMinutes = 0;
    }
    Object.defineProperty(OtherDateTime.prototype, Symbol.for('tabane.value.kind'), {
      value: 'datetime',
    });
    const other = new OtherDateTime() as unknown as DateTime;
    expect(other instanceof DateTime).toBe(true);
    expect(isValue(other)).toBe(true);
    expect(isSameValue(other, new DateTime(0, 5))).toBe(true);
    expect(toHex(encodeCanonicalValue(other))).toBe(
      toHex(encodeCanonicalValue(new DateTime(0, 5))),
    );
  });

  it('are refused when they are not values', () => {
    // An array with a hole (made without writing the hole in the source)
    const holed = [1, 2, 3];
    delete holed[1];
    expect(isValue(holed)).toBe(false);
    expect(isValue(['\uD800'])).toBe(false);
    expect(isValue({ '\uDC00': 1 })).toBe(false);
    expect(isValue(new Date())).toBe(false);
    expect(isValue(1n)).toBe(false);
    expect(isValue(new Uint8Array())).toBe(false);
    expect(() => encodeCanonicalValue(holed)).toThrow();
  });
});
