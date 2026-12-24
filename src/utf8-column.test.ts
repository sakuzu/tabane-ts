// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import {
  ByteColumnBuilder,
  byteColumnFromStrings,
  byteColumnLength,
  compareByteRuns,
  equalUtf8,
  hashByteRun,
  utf8LengthOf,
  utf8String,
  writeUtf8,
} from './utf8-column.js';

/** Strings of every width of UTF-8, with surrogate pairs and lone surrogates */
const AWKWARD = [
  '',
  'ascii',
  'x'.repeat(200),
  'é',
  '日本語',
  '🗾',
  'a🗾b',
  '\ud800',
  'a\udc00b',
  '\ud83d',
  '\ud83dx',
  '\uffff\ue000',
  `${'a'.repeat(50)}日${'b'.repeat(50)}`,
];

describe('ByteColumn', () => {
  it('reads back the strings it was built from, empty and non-ASCII ones included', () => {
    const values = ['a', '', '日本', '🗾', 'x'.repeat(300)];
    const column = byteColumnFromStrings(values);
    expect(byteColumnLength(column)).toBe(values.length);
    expect(values.map((_, i) => utf8String(column, i))).toEqual(values);
    expect(column.offsets[1]).toBe(1);
    expect(column.offsets[2]).toBe(1);
    expect(column.offsets[3] - column.offsets[2]).toBe(6);
  });

  it('keeps a byte order mark at the start of a string', () => {
    const values = ['\uFEFFa', '\uFEFF', 'b\uFEFF'];
    const column = byteColumnFromStrings(values);
    expect(values.map((_, i) => utf8String(column, i))).toEqual(values);
  });

  it('orders by the UTF-8 bytes, not by the UTF-16 code units', () => {
    // In UTF-8, U+FF61 (EF BD A1) comes before U+1F5FE (F0 9F 97 BE); in UTF-16 code units
    // the surrogate of U+1F5FE (0xD83D) comes before 0xFF61
    const column = byteColumnFromStrings(['｡', '🗾', 'a', 'ab', '']);
    const { bytes, offsets } = column;
    const order = [0, 1, 2, 3, 4].sort((i, j) =>
      compareByteRuns(bytes, offsets[i], offsets[i + 1], bytes, offsets[j], offsets[j + 1]),
    );
    expect(order.map((i) => utf8String(column, i))).toEqual(['', 'a', 'ab', '｡', '🗾']);
    // The order of the code units differs: the surrogate of 🗾 (0xD83D) comes before 0xFF61
    expect('🗾' < '｡').toBe(true);
  });

  it('compares and hashes entries of different columns alike', () => {
    const a = byteColumnFromStrings(['id-1', 'id-2']);
    const b = byteColumnFromStrings(['id-2', 'id-1', 'id-10']);
    expect(equalUtf8(a, 0, b, 1)).toBe(true);
    expect(equalUtf8(a, 0, b, 2)).toBe(false);
    expect(hashByteRun(a.bytes, a.offsets[0], a.offsets[1])).toBe(
      hashByteRun(b.bytes, b.offsets[1], b.offsets[2]),
    );
  });

  it('grows past the size it was started with', () => {
    const builder = new ByteColumnBuilder(1);
    const values: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const value = `row-${i}-${'é'.repeat(i % 7)}`;
      values.push(value);
      builder.add(value);
    }
    const column = builder.finish();
    expect(column.offsets.length).toBe(1001);
    expect(values.every((value, i) => utf8String(column, i) === value)).toBe(true);
  });

  it('copies the bytes of an entry of another column', () => {
    const source = byteColumnFromStrings(['first', 'ü']);
    const builder = new ByteColumnBuilder();
    builder.addEntry(source, 1);
    builder.addEntry(source, 0);
    const column = builder.finish();
    expect(utf8String(column, 0)).toBe('ü');
    expect(utf8String(column, 1)).toBe('first');
  });

  it('measures and writes the bytes TextEncoder writes, a lone surrogate as U+FFFD', () => {
    const encoder = new TextEncoder();
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (const value of AWKWARD) {
      const expected = encoder.encode(value);
      // A value does not hold a lone surrogate: measuring one refuses it
      if (lone.test(value)) expect(() => utf8LengthOf(value)).toThrow(/lone surrogate/);
      else expect(utf8LengthOf(value)).toBe(expected.length);
      const target = new Uint8Array(value.length * 3 + 4);
      const written = writeUtf8(value, target, 2);
      expect(written).toBe(expected.length);
      expect([...target.subarray(2, 2 + written)]).toEqual([...expected]);
    }
    const builder = new ByteColumnBuilder(1);
    for (const value of AWKWARD) builder.add(value);
    const column = builder.finish();
    AWKWARD.forEach((value, i) => {
      expect([...column.bytes.subarray(column.offsets[i], column.offsets[i + 1])]).toEqual([
        ...encoder.encode(value),
      ]);
    });
  });
});
