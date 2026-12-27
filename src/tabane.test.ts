// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

/**
 * The Tabane format
 *
 * - The ids, the keys of the rows, the floats by XOR and the decimal values read back as they
 *   were written
 * - A block reads back to the rows it was written from: every point to the same bits, every
 *   value to the same value, the deleted rows, the flags, what created the rows and the
 *   revisions of their cells; the same rows always give the same bytes
 * - Files: parts compressed or stored, read a part at a time or whole, with caches or without;
 *   the name is the hash of the content whatever the parts and the caches
 * - A reader refuses bytes a writer never writes
 * - A block written again with other ids keeps everything else of its rows to the same bits, and
 *   is named at once as the hash of its content is
 */

import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  type BlockInput,
  blockFromPages,
  packBlock,
  pageSizesOf,
  readBlock,
  readBlockFile,
  readBlockFilePages,
  readBlockHead,
  writeBlock,
  writeBlocks,
} from './block.js';
import { ByteSink, ByteSource } from './bytes.js';
import { decodeCanonicalValue, encodeCanonicalValue } from './canonical-value.js';
import { decimalAt, fewestDigits } from './decimals.js';
import {
  type Cache,
  type Compressor,
  digestOf,
  listFileParts,
  packFile,
  unpackFile,
} from './file.js';
import {
  base32Of,
  formatId,
  isOrigin,
  originBytes,
  originFromBytes,
  parseId,
  rowOfKey,
  rowSuffixOf,
} from './ids.js';
import { MANIFEST_MAGIC, manifestEntryOf, readManifest, writeManifest } from './manifest.js';
import { readPage } from './row-block-read.js';
import { writePage } from './row-block-write.js';
import { readKeys, readRows } from './rows.js';
import { sha256Hex } from './sha256.js';
import { seededRandom } from './test-random.js';
import type { ColumnType, Page, Row, Shape, ShapeColumn, StructColumn } from './types.js';
import { BigInteger } from './value-kinds.js';
import { XorSink, XorSource } from './xor.js';

const zstd: Compressor = {
  compress: (raw) => new Uint8Array(zstdCompressSync(raw)),
  decompress: (stored) => new Uint8Array(zstdDecompressSync(stored)),
};

const ORIGIN = '1AAAAAAAAAAAA';
const OTHER = 'F000000000001';

/** Columns as a user of the format may name them: a type, a shape, two flags, a style, values */
const COLUMNS: Readonly<Record<string, ColumnType>> = {
  type: 'value',
  geometry: 'shape',
  hidden: 'flag',
  locked: 'flag',
  style: 'value',
  properties: 'struct',
};

/** The rows read back without the parents and the keys their places gave them, as they were given */
function keyless(rows: readonly Row[]): Row[] {
  return rows.map(({ key: _, parent: __, ...row }) => row);
}

/** Whether two values are the same, numbers by their bits */
function same(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Object.is(a, b);
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object).sort();
  const kb = Object.keys(b as object).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) =>
    same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

/** A shape of a name and a depth */
function shape(name: string, depth: 0 | 1 | 2 | 3, points: unknown): Shape {
  return { name, depth, points: points as Shape['points'] };
}

/** A ring of 5 to 12 corners around a point, of 9 digits, its first point again at its end */
function ring(random: () => number, x: number, y: number): number[][] {
  const corners = 5 + Math.floor(random() * 8);
  const out: number[][] = [];
  for (let k = 0; k < corners; k++) {
    const a = (k / corners) * Math.PI * 2;
    const r = 0.0001 + random() * 0.0002;
    out.push([
      Math.round((x + Math.cos(a) * r) * 1e9) / 1e9,
      Math.round((y + Math.sin(a) * r) * 1e9) / 1e9,
    ]);
  }
  out.push([...out[0]]);
  return out;
}

/** Rows of rings and a few values of strings, as many a user of the format writes */
function rings(count: number, seed = 1, from = 1): Row[] {
  const random = seededRandom(seed);
  const kinds = ['a', 'b', 'c'];
  return Array.from({ length: count }, (_, i) => ({
    id: formatId({ origin: ORIGIN, number: from + i }),
    values: {
      type: 'Polygon',
      geometry: shape('Polygon', 2, [ring(random, 100 + random() * 0.1, 30 + random() * 0.1)]),
      style: {},
      properties: {
        fid: `20260625-${50000 + i}`,
        kind: kinds[Math.floor(random() * kinds.length)],
        ...(i % 3 === 0 && { floors: 1 + Math.floor(random() * 10) }),
      },
    },
  }));
}

/** Rows of every depth of shape, value and flag */
function variety(): Row[] {
  const id = (n: number) => formatId({ origin: ORIGIN, number: n });
  return [
    {
      id: id(1),
      values: {
        type: 'Point',
        geometry: shape('Point', 0, [139.767125, 35.681236]),
        style: { color: '#ff0000', size: 3 },
        properties: { name: '駅', rank: 1, ratio: 0.1 + 0.2, flag: true, none: null },
      },
    },
    {
      id: id(2),
      deleted: true,
      values: {
        type: 'LineString',
        geometry: shape('LineString', 1, [
          [0.1 + 0.2, -0],
          [1e-300, 123456789.123],
          [-180, 90],
        ]),
        style: {},
        properties: { name: '線', nested: { a: [1, 2, { b: null }], z: 'x' }, rank: -(2 ** 60) },
        hidden: true,
      },
    },
    {
      id: id(3),
      values: {
        type: 'Polygon',
        geometry: shape('Polygon', 2, [
          [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
            [0, 0],
          ],
          [
            [2, 2],
            [4, 2],
            [4, 4],
          ],
        ]),
        style: { color: '#00ff00' },
        properties: { name: '面', flag: false, ratio: -0 },
        locked: true,
      },
    },
    {
      id: id(4),
      values: {
        type: 'MultiPolygon',
        geometry: shape('MultiPolygon', 3, [
          [
            [
              [0, 0],
              [1, 0],
              [1, 1],
            ],
          ],
          [
            [
              [5, 5],
              [6, 5],
              [6, 6],
              [5, 6],
              [5, 5],
            ],
          ],
        ]),
        style: { color: '#00ff00' },
      },
    },
    { id: formatId({ origin: OTHER, number: 7 }), values: { type: 'Marker', style: {} } },
    {
      id: formatId({ origin: OTHER, number: 8 }),
      values: {
        type: 'Mark',
        geometry: shape('', 0, [139.7, 35.6]),
        style: {},
        properties: { radius: 100 },
      },
    },
  ];
}

function write(rows: readonly Row[], more: Partial<BlockInput> = {}) {
  return writeBlock({ parent: 'p', stem: 'V', columns: COLUMNS, rows, ...more });
}

describe('the ids and the keys of the rows', () => {
  it('write an origin as 8 bytes and read it back', () => {
    for (const origin of ['0000000000000', ORIGIN, OTHER, 'FZZZZZZZZZZZZ', '7ZZZZZZZZZZZZ']) {
      const bytes = originBytes(origin);
      expect(bytes.length).toBe(8);
      expect(originFromBytes(bytes)).toBe(origin);
    }
    expect(Array.from(originBytes('FZZZZZZZZZZZZ'))).toEqual(new Array(8).fill(255));
    expect(Array.from(originBytes('0000000000001'))).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(isOrigin('G000000000000')).toBe(false);
    expect(isOrigin('0000000000I00')).toBe(false);
  });

  it('write an id as text and read it back', () => {
    expect(formatId({ origin: ORIGIN, number: 42 })).toBe(`${ORIGIN}-1A`);
    expect(parseId(`${ORIGIN}-1A`)).toEqual({ origin: ORIGIN, number: 42 });
    expect(parseId(`${ORIGIN}-01A`)).toBeNull();
    expect(parseId(`${ORIGIN}-0`)).toBeNull();
    expect(parseId(`${ORIGIN}1A`)).toBeNull();
    expect(parseId(`${ORIGIN}-80000000000`)).toBeNull();
    const big = formatId({ origin: ORIGIN, number: Number.MAX_SAFE_INTEGER });
    expect(parseId(big)?.number).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('give the suffixes of the rows of a run, in their order', () => {
    const cases: [number, string][] = [
      [0, '11'],
      [1, '12'],
      [2, '13'],
      [60, '1z'],
      [61, '221'],
      [62, '222'],
      [3720, '2zz'],
      [3721, '3211'],
      [226980, '3zzz'],
      [226981, '42111'],
    ];
    for (const [i, suffix] of cases) expect(rowSuffixOf(i)).toBe(suffix);
    for (let i = 0; i < 5000; i++) expect(rowSuffixOf(i) < rowSuffixOf(i + 1)).toBe(true);
  });
});

describe('the numbers', () => {
  it('read the integers back, refusing those not in their fewest bytes', () => {
    const values = [0, 1, 63, 64, 127, 128, 2 ** 31, 2 ** 53 - 1];
    const sink = new ByteSink();
    for (const v of values) {
      sink.uint(v);
      sink.int(v);
      sink.int(-v || 0);
    }
    const source = new ByteSource(sink.finish());
    for (const v of values) {
      expect(source.uint()).toBe(v);
      expect(source.int()).toBe(v);
      expect(source.int()).toBe(-v || 0);
    }
    expect(source.done).toBe(true);
    expect(() => new ByteSource(Uint8Array.of(0x80, 0x00)).uint()).toThrow(/fewest/);
    expect(() => new ByteSource(Uint8Array.of(0x81, 0x00)).int()).toThrow(/fewest/);
    expect(() => new ByteSource(Uint8Array.of(0x40)).int()).toThrow(/-0/);
  });

  it('read every float written by XOR back to the same bits', () => {
    const random = seededRandom(7);
    const values = [
      0,
      -0,
      1,
      1,
      0.1 + 0.2,
      Number.MIN_VALUE,
      -Number.MAX_VALUE,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      139.767125,
      139.767126,
    ];
    for (let k = 0; k < 2000; k++) values.push((random() - 0.5) * 10 ** Math.floor(random() * 20));
    const sink = new XorSink();
    for (const v of values) sink.put(v);
    const source = new XorSource(sink.finish());
    for (const v of values) expect(same(source.get(), v)).toBe(true);
    expect(source.finished()).toBe(true);
  });

  it('write a value as an integer of a power of ten only when it reads back', () => {
    expect(decimalAt(139.767125, 6)).toBe(139767125);
    expect(fewestDigits(139.767125)).toBe(6);
    expect(fewestDigits(0.1 + 0.2)).toBe(-1);
    expect(fewestDigits(-0)).toBe(-1);
    expect(fewestDigits(Number.NaN)).toBe(-1);
    expect(decimalAt(-2.5, 0)).toBeNull();
    expect(decimalAt(-2.5, 1)).toBe(-25);
    expect(decimalAt(1e300, 0)).toBeNull();
  });
});

describe('a block', () => {
  it('reads back to the rows it was written from', () => {
    const rows = variety();
    const block = write(rows, { parent: 'layer-1' });
    const rowBlocks = readBlock(block.content);
    expect(rowBlocks.length).toBe(1);
    const back = readRows(rowBlocks[0]);
    expect(same(keyless(back), rows)).toBe(true);
    expect(rowBlocks[0].places).toEqual([
      { rows: 6, parent: 'layer-1', stem: 'V', first: 0, keys: null },
    ]);
    expect(rowBlocks[0].ids).toEqual([
      [ORIGIN, 1, 4],
      [OTHER, 7, 2],
    ]);
    // The columns in the order of their names, each by its type
    expect(rowBlocks[0].columns.map((c) => [c.name, c.type])).toEqual([
      ['geometry', 'shape'],
      ['hidden', 'flag'],
      ['locked', 'flag'],
      ['properties', 'struct'],
      ['style', 'value'],
      ['type', 'value'],
    ]);
    const geometry = rowBlocks[0].columns[0] as ShapeColumn;
    expect(geometry.forms.map((f) => [f.name, f.depth, f.rows])).toEqual([
      ['Point', 0, 1],
      ['LineString', 1, 1],
      ['Polygon', 2, 1],
      ['MultiPolygon', 3, 1],
      ['', 0, 1],
    ]);
    expect(Array.from(geometry.formIndex)).toEqual([0, 1, 2, 3, -1, 4]);
  });

  it('keeps the lists of points as they are given, closed or not', () => {
    const rows = variety();
    const back = readRows(readBlock(write(rows).content)[0]);
    const polygon = back[2].values?.geometry as Shape;
    expect((polygon.points as number[][][])[0].length).toBe(5);
    expect((polygon.points as number[][][])[1].length).toBe(3);
  });

  it('makes nothing for more points than the bytes of a form hold', () => {
    // A form of one row of a shape of the depth, each level of one list of 2^20 of the next
    const page = (depth: number, points: (out: ByteSink) => void): Uint8Array => {
      const out = new ByteSink();
      for (const v of [1, 1]) out.uint(v);
      out.bytes(originBytes(ORIGIN));
      for (const v of [1, 1, 1, 1, 1, 1]) out.uint(v);
      out.string('');
      out.byte(0);
      out.string('V');
      for (const v of [0, 0, 0, 1]) out.uint(v);
      out.string('a');
      for (const v of [0, 0, 1]) out.byte(v);
      out.string('');
      out.byte(depth);
      out.byte(1);
      const level = new ByteSink();
      level.uint(2 ** 20);
      out.run(level.finish());
      points(out);
      for (const v of [0, 0]) out.uint(v);
      return out.finish();
    };
    const empty = new Uint8Array(0);
    const layouts: ((out: ByteSink) => void)[] = [
      // One scale, a scale of each dimension, and from the first values
      (out) => {
        out.int(-1);
        out.run(empty);
        out.run(empty);
      },
      (out) => {
        out.int(-2);
        out.int(-1);
        out.run(empty);
      },
      (out) => {
        out.int(-3);
        out.int(-1);
        out.byte(0);
        out.run(empty);
      },
    ];
    for (const layout of layouts)
      expect(() => readPage(page(1, layout))).toThrow(/more points than their bytes hold/);
    expect(() => readPage(page(2, (out) => out.run(empty)))).toThrow(
      /more counts of a level than its bytes hold/,
    );
  });

  it('writes a page in the dimensions of its rows together, NaN where a row has none', () => {
    const rows: Row[] = [
      {
        id: formatId({ origin: ORIGIN, number: 1 }),
        dimensions: 'xyz',
        values: {
          geometry: shape('', 1, [
            [1, 2, 3],
            [5, 6, 7.5],
          ]),
        },
      },
      {
        id: formatId({ origin: ORIGIN, number: 2 }),
        values: { geometry: shape('', 0, [1, 2]) },
      },
      {
        id: formatId({ origin: ORIGIN, number: 3 }),
        dimensions: 'xym',
        values: { geometry: shape('', 0, [1, 2, -0]) },
      },
    ];
    const page = readBlock(write(rows).content)[0];
    expect((page.columns[0] as ShapeColumn).dimensions).toBe('xyzm');
    const back = readRows(page);
    expect(back[0].dimensions).toBeUndefined();
    expect(
      same(
        back[0].values?.geometry,
        shape('', 1, [
          [1, 2, 3, NaN],
          [5, 6, 7.5, NaN],
        ]),
      ),
    ).toBe(true);
    expect(same(back[1].values?.geometry, shape('', 0, [1, 2, NaN, NaN]))).toBe(true);
    expect(same(back[2].values?.geometry, shape('', 0, [1, 2, NaN, -0]))).toBe(true);
    // A page of rows of xy only is of xy, whatever the other pages of the block
    const [first, second] = readBlock(write(rows, { targetRows: 1 }).content);
    expect((first.columns[0] as ShapeColumn).dimensions).toBe('xyz');
    expect((second.columns[0] as ShapeColumn).dimensions).toBe('xy');
  });

  it('reads back the points of each scale, shared by the dimensions or of each', () => {
    const row = (n: number, point: number[]): Row => ({
      id: formatId({ origin: ORIGIN, number: n }),
      values: { geometry: shape('', 0, point) },
    });
    const cases: Row[][] = [
      // x and y of 6 digits, z of 1 and of none: each dimension its own
      [row(1, [139.767125, 35.681236, 12.5]), row(2, [139.7671, 35.6812, 3])],
      // Every dimension decimal at 6 digits: one scale
      [row(1, [139.767125, 35.681236, 12.5]), row(2, [139.7671, 35.6812, 3.000001])],
      // A z that is not decimal, and x and y that are
      [row(1, [1.5, 2.5, 0.1 + 0.2]), row(2, [1, 2, Number.NaN])],
      // No dimension decimal
      [row(1, [0.1 + 0.2, 0.1 + 0.7, -0])],
    ];
    for (const rows of cases) {
      const rowBlock = readBlock(write(rows, { dimensions: 'xyz' }).content)[0];
      expect(same(keyless(readRows(rowBlock)), rows)).toBe(true);
    }
  });

  it('reads a column and a key named __proto__ as own keys', () => {
    const rows: Row[] = [
      {
        id: formatId({ origin: ORIGIN, number: 1 }),
        values: JSON.parse('{"__proto__": {"__proto__": 1, "a": 2}}'),
      },
    ];
    const rowBlock = readBlock(
      writeBlock({
        parent: '',
        stem: 'a',
        columns: JSON.parse('{"__proto__": "struct"}'),
        rows,
      }).content,
    )[0];
    const back = readRows(rowBlock)[0].values as Record<string, unknown>;
    expect(Object.getPrototypeOf(back)).toBe(Object.prototype);
    expect(Object.keys(back)).toEqual(['__proto__']);
    const inner = Object.getOwnPropertyDescriptor(back, '__proto__')?.value;
    expect(Object.keys(inner).sort()).toEqual(['__proto__', 'a']);
  });

  it('keeps a byte order mark at the start of a string, an object key and a value', () => {
    const rows: Row[] = [
      {
        id: formatId({ origin: ORIGIN, number: 1 }),
        values: {
          style: { label: '\uFEFFlabel' },
          properties: { name: '\uFEFFname', nested: { '\uFEFFkey': '\uFEFF' } },
        },
      },
    ];
    const back = readRows(readBlock(write(rows).content)[0])[0];
    expect(back.values?.style).toEqual({ label: '\uFEFFlabel' });
    expect(back.values?.properties).toEqual({
      name: '\uFEFFname',
      nested: { '\uFEFFkey': '\uFEFF' },
    });
  });

  it('keeps what created the rows and the revisions of their cells', () => {
    const rows: Row[] = rings(5).map((r, i) => ({
      ...r,
      created: i < 3 ? [10, OTHER, 2] : [11, ORIGIN, 3],
      ...(i === 1 && {
        revisions: { 'p.kind': [20, OTHER, 5], geometry: [21, '0000000000002', 1] },
      }),
    }));
    const rowBlock = readBlock(write(rows, { parent: 'l', stem: 'k' }).content)[0];
    expect(rowBlock.created).toEqual([
      [[10, OTHER, 2], 3],
      [[11, ORIGIN, 3], 2],
    ]);
    expect(same(keyless(readRows(rowBlock)), rows)).toBe(true);
    expect(() => write([rows[0], { ...rows[1], created: undefined }])).toThrow(/every row/);
  });

  it('gives the same bytes for the same rows, whatever the order of the keys of their values', () => {
    const rows = variety();
    const reversed = (o: unknown) =>
      o && typeof o === 'object' && !Array.isArray(o)
        ? Object.fromEntries(Object.entries(o).reverse())
        : o;
    const shuffled = rows.map((r) => ({
      ...r,
      values: Object.fromEntries(
        Object.entries(r.values ?? {})
          .reverse()
          .map(([k, v]) => [k, k === 'geometry' ? v : reversed(v)]),
      ),
    }));
    const a = write(rows).content;
    const b = write(shuffled).content;
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it('writes no column no row holds a value of, and keeps the flags the rows have', async () => {
    const rows = rings(20, 4);
    const flagged = rows.map((r, i) => ({
      ...r,
      values: {
        ...r.values,
        ...(i % 3 === 0 && { hidden: true }),
        ...(i % 4 === 0 && { locked: true }),
      },
    }));
    const back = readRows(readBlock(write(flagged).content)[0]);
    expect(back.map((r) => [r.values?.hidden ?? false, r.values?.locked ?? false])).toEqual(
      flagged.map((r) => [r.values.hidden ?? false, r.values.locked ?? false]),
    );
    // Rows of no flag, of the flags false and of the empty object give the same bytes as rows that
    // do not name them, and so the same name
    const plain = write(rows).content;
    const said = write(
      rows.map((r) => ({
        ...r,
        values: { ...r.values, hidden: false, locked: false, note: {} },
      })),
      { columns: { ...COLUMNS, note: 'struct', unused: 'value' } },
    ).content;
    expect(Buffer.from(said).equals(Buffer.from(plain))).toBe(true);
    expect(await digestOf(said)).toBe(await digestOf(plain));
    expect(readBlock(plain)[0].columns.map((c) => c.name)).toEqual([
      'geometry',
      'properties',
      'style',
      'type',
    ]);
  });

  it('reads the tags of a `struct` column as SPEC.md section 4.6 gives them', () => {
    const values: unknown[] = [null, false, true, 1.5, 's', [1], 7, new BigInteger(2n ** 60n), -0];
    const rows = values.map((v, i) => ({
      id: formatId({ origin: ORIGIN, number: 1 + i }),
      values: { properties: { v } },
    })) as Row[];
    const read = readBlock(
      write([...rows, { id: formatId({ origin: ORIGIN, number: 99 }), values: {} }]).content,
    );
    const properties = read[0].columns.find((c) => c.name === 'properties') as StructColumn;
    // 1 null, 2 false, 3 true, 4 float, 5 string, 6 nested, 7 integer, 8 other, 0 absent
    expect([...properties.columns[0].tags]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 4, 0]);
  });

  it('writes a `value` column of one value every row holds as that value once', () => {
    const rows = rings(10);
    const content = write(rows).content;
    const style = readBlock(content)[0].columns.find((c) => c.name === 'style');
    expect(style?.type === 'value' && style.values.offsets.length).toBe(2);
    // A row of no value and a row of null are two rows, and null is a value
    const some = rows.map((r, i) => ({
      ...r,
      values: { ...r.values, style: i === 0 ? undefined : i === 1 ? null : {} },
    }));
    const back = readRows(readBlock(write(some).content)[0]);
    expect(back.map((r) => r.values?.style)).toEqual(some.map((r) => r.values.style));
    expect('style' in (back[0].values ?? {})).toBe(false);
  });

  it('cuts its rows into pages and its pages into blocks', () => {
    const rows = rings(2500);
    const block = write(rows);
    const rowBlocks = readBlock(block.content);
    expect(rowBlocks.map((g) => g.length)).toEqual([1000, 1000, 500]);
    expect(rowBlocks.map((g) => g.places[0].first)).toEqual([0, 1000, 2000]);
    const blocks = writeBlocks({
      parent: 'p',
      stem: 'V',
      columns: COLUMNS,
      rows,
      targetBytes: 80_000,
    });
    expect(blocks.length).toBeGreaterThan(1);
    let first = 0;
    blocks.forEach((b, j) => {
      const gs = readBlock(b.content);
      expect(gs[0].places).toEqual([
        { rows: gs[0].length, parent: 'p', stem: `V${rowSuffixOf(j)}`, first: 0, keys: null },
      ]);
      expect(gs[0].ids[0][1]).toBe(1 + first);
      first += b.rows;
    });
    expect(first).toBe(2500);
    // A page takes no more points than told, unless one row has more
    const few = write(rows.slice(0, 50), { targetVertices: 40 });
    for (const g of readBlock(few.content)) {
      const points = (g.columns[0] as ShapeColumn).forms[0].points.length / 2;
      expect(points <= 40 || g.length === 1).toBe(true);
    }
  });

  it('reads its head alone: the rows of each page and where its bytes are', () => {
    const rows = rings(2500);
    const block = write(rows);
    const head = readBlockHead(block.content);
    expect(head.rows).toBe(2500);
    expect(head.pages.map((g) => g.rows)).toEqual([1000, 1000, 500]);
    const whole = readBlock(block.content);
    head.pages.forEach((g, k) => {
      const one = readPage(block.content, g.start, g.end);
      expect(one.length).toBe(g.rows);
      expect(readRows(one)).toEqual(readRows(whole[k]));
    });
    expect(head.pages[head.pages.length - 1]?.end).toBe(block.content.length);
    expect(() => readBlockHead(new Uint8Array([1, 2, 3, 4, 5]))).toThrow(
      expect.objectContaining({ code: 'unsupportedFormat' }),
    );
  });

  it('refuses rows it cannot write', () => {
    const row = rings(1)[0];
    const values = row.values as Record<string, unknown>;
    const writing =
      (rows: Row[], columns = COLUMNS) =>
      () =>
        writeBlock({ parent: '', stem: 'a', columns, rows });
    const withValues = (more: Record<string, unknown>): Row[] => [
      { ...row, values: { ...values, ...more } },
    ];
    expect(writing([{ ...row, id: '' }])).toThrow(/not an id/);
    expect(writing([{ ...row, id: 'a\uD800' }])).toThrow(/not an id/);
    // NaN is a value; a Date, a Map and a string with a lone surrogate are not
    expect(writing(withValues({ properties: { a: Number.NaN } }))).not.toThrow();
    expect(writing(withValues({ properties: { a: new Date(0) } }))).toThrow(/class/);
    expect(writing(withValues({ style: new Map() }))).toThrow(/class/);
    expect(writing(withValues({ properties: { a: 'a\uD800' } }))).toThrow(/lone surrogate/);
    expect(writing(withValues({ properties: { 'a\uD800': 1 } }))).toThrow(/lone surrogate/);
    expect(writing(withValues({ properties: [1] }))).toThrow(/no object/);
    expect(writing(withValues({ hidden: 1 }))).toThrow(/flag/);
    expect(writing(withValues({ other: 1 }))).toThrow(/not given/);
    expect(writing(withValues({ geometry: { type: 'Point', coordinates: [1, 2] } }))).toThrow(
      /not a shape/,
    );
    expect(writing(withValues({ geometry: shape('', 4 as 0, [1, 2]) }))).toThrow(/not a shape/);
    expect(writing(withValues({ geometry: shape('', 1, [1, 2]) }))).toThrow(/point/);
    expect(writing(withValues({ geometry: shape('', 0, [1, '2']) }))).toThrow(/point/);
    expect(writing(withValues({ geometry: shape('', 0, [[1, 2]]) }))).toThrow(/point/);
    expect(writing(withValues({ geometry: shape('a\uD800', 0, [1, 2]) }))).toThrow(
      /lone surrogate/,
    );
    expect(
      writing(withValues({ second: shape('', 0, [1, 2]) }), { ...COLUMNS, second: 'shape' }),
    ).toThrow(/two shape columns/);
    expect(writing([row], { ...COLUMNS, odd: 'list' as 'flag' })).toThrow(/of the type list/);
    expect(() =>
      writeBlock({
        parent: '',
        stem: 'a',
        dimensions: 'xy',
        columns: COLUMNS,
        rows: withValues({ geometry: shape('', 0, [1, 2, 3]) }),
      }),
    ).toThrow(/a point of 3 values, of a row of xy/);
    // The writer never takes the dimensions of a row from its points
    expect(writing(withValues({ geometry: shape('', 0, [1, 2, 3]) }))).toThrow(/of a row of xy/);
    expect(
      writing([
        { ...row, dimensions: 'xyz', values: { ...values, geometry: shape('', 0, [1, 2]) } },
      ]),
    ).toThrow(/a point of 2 values, of a row of xyz/);
    expect(writing([{ ...row, dimensions: 'xyzw' as 'xyz' }])).toThrow(/dimensions/);
  });
});

describe('what a writer is told', () => {
  const invalid = expect.objectContaining({ name: 'TabaneError', code: 'invalidInput' });

  it('is an integer of 1 or more, and a page is of at most 2^20 rows', () => {
    const rows = rings(3);
    const wrong = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
    for (const n of wrong) {
      expect(() => pageSizesOf(rows, COLUMNS, { targetRows: n })).toThrow(invalid);
      expect(() => pageSizesOf(rows, COLUMNS, { targetVertices: n })).toThrow(invalid);
      expect(() => write(rows, { targetRows: n })).toThrow(invalid);
      expect(() =>
        writeBlocks({ parent: '', stem: 'V', columns: COLUMNS, rows, targetBytes: n }),
      ).toThrow(invalid);
      // Refused of no rows as well
      expect(() =>
        writeBlocks({ parent: '', stem: 'V', columns: COLUMNS, rows: [], targetBytes: n }),
      ).toThrow(invalid);
      expect(() =>
        writeBlocks({ parent: '', stem: 'V', columns: COLUMNS, rows: [], targetRows: n }),
      ).toThrow(invalid);
      expect(() => unpackFile(packBlock(write(rows)), { maxContentBytes: n })).toThrow(invalid);
      expect(() => readBlockFile(packBlock(write(rows)), { maxContentBytes: n })).toThrow(invalid);
    }
    expect(() => pageSizesOf(rows, COLUMNS, { targetRows: 2 ** 20 + 1 })).toThrow(invalid);
    expect(pageSizesOf(rows, COLUMNS, { targetRows: 2 ** 20 })).toEqual([3]);

    const row: Row = { id: formatId({ origin: ORIGIN, number: 1 }) };
    const many: Row[] = new Array(2 ** 20 + 1).fill(row);
    expect(() =>
      writePage({ place: { parent: '', stem: 'V', first: 0 }, columns: {}, rows: many }),
    ).toThrow(invalid);
  });

  it('has the parts of a file in order', () => {
    const content = new Uint8Array(30);
    for (const partEnds of [[20, 10], [40, 10], [10, 40], [-1], [Number.NaN], [1.5]])
      expect(() => packFile(content, { partEnds }), String(partEnds)).toThrow(invalid);
    expect(unpackFile(packFile(content, { partEnds: [10, 20] }))).toEqual(content);
  });

  it('refuses a file of a block of more content than told', () => {
    const block = write(rings(3));
    const caches = [{ part: 1, name: 'a', content: new Uint8Array(10) }];
    const file = packBlock(block, { compressor: zstd, caches });
    const size = block.content.length + 10;
    expect(() => readBlockFile(file, { compressor: zstd, maxContentBytes: size - 1 })).toThrow(
      expect.objectContaining({ code: 'unsupportedFormat' }),
    );
    expect(readBlockFile(file, { compressor: zstd, maxContentBytes: size }).pages.length).toBe(1);
  });

  it('is rows of ids, revisions and names of their types', () => {
    const id = formatId({ origin: ORIGIN, number: 1 });
    const refused: unknown[] = [
      {},
      { id: null },
      { id: 5 },
      { id: '' },
      { id, created: null },
      { id, created: [1, undefined, 1] },
      { id, created: [1n, ORIGIN, 1] },
      { id, created: [1, ORIGIN] },
      null,
      5,
      { id: { toString: 1, valueOf: 1 } },
      { id: { toString: 1, valueOf: 1 }, parent: 5 },
      { id: Symbol('a'), parent: 5 },
      { id, created: [Symbol('a'), ORIGIN, 1] },
      { id, created: Object.create(null) },
      { id, revisions: { a: null } },
      { id, revisions: { a: [1, null, 1] } },
    ];
    for (const row of refused) {
      for (const rows of [[row], [{ id, created: [1, ORIGIN, 1] }, row]]) {
        expect(() =>
          writeBlock({ parent: '', stem: 'V', columns: {}, rows: rows as Row[] }),
        ).toThrow(invalid);
        expect(() =>
          writeBlocks({ parent: '', stem: 'V', columns: {}, rows: rows as Row[] }),
        ).toThrow(invalid);
        expect(() =>
          writePage({
            place: { parent: '', stem: 'V', first: 0 },
            columns: {},
            rows: rows as Row[],
          }),
        ).toThrow(invalid);
      }
    }
    expect(() => base32Of(Number.POSITIVE_INFINITY)).toThrow(invalid);
    expect(() => base32Of(-1)).toThrow(invalid);
    expect(() => originFromBytes(new Uint8Array(3))).toThrow(invalid);
    expect(parseId(5 as unknown as string)).toBeNull();
  });

  it('may give a bigint in a `struct` column, as the number or the big integer it is', () => {
    const id = formatId({ origin: ORIGIN, number: 1 });
    const blockOf = (v: unknown) =>
      writeBlock({
        parent: '',
        stem: 'V',
        columns: { data: 'struct' },
        rows: [{ id, values: { data: { v } } }],
      });
    const big = new BigInteger(2n ** 60n);
    expect(blockOf(5n).content).toEqual(blockOf(5).content);
    expect(blockOf(2n ** 60n).content).toEqual(blockOf(big).content);
    const [row] = readRows(readBlock(blockOf(2n ** 60n).content)[0]);
    expect(row.values?.data).toEqual({ v: big });
    expect(() => blockOf(2n ** 64n)).toThrow(invalid);
  });

  it('may name a cell of a revision as a property of every object', () => {
    const revision = [2, ORIGIN, 1] as const;
    for (const name of ['__proto__', 'constructor', 'toString']) {
      const rows: Row[] = [
        {
          id: formatId({ origin: ORIGIN, number: 1 }),
          revisions: JSON.parse(JSON.stringify({ x: revision }).replace('"x"', `"${name}"`)),
        },
        { id: formatId({ origin: ORIGIN, number: 2 }), revisions: { other: revision } },
        { id: formatId({ origin: ORIGIN, number: 3 }), revisions: {} },
      ];
      const block = writeBlock({ parent: '', stem: 'V', columns: {}, rows });
      const back = readBlock(block.content).flatMap((page) => readRows(page));
      expect(Object.keys(back[0].revisions ?? {})).toEqual([name]);
      expect(Object.keys(back[1].revisions ?? {})).toEqual(['other']);
      expect(back[2].revisions).toBeUndefined();
    }
  });
});

describe('a file', () => {
  it('reads back a part at a time, compressed or not, under the name of its content', async () => {
    const rows = rings(2100);
    const block = write(rows);
    const name = await digestOf(block.content);
    for (const compressor of [undefined, zstd]) {
      const file = packBlock(block, { compressor });
      expect(await digestOf(unpackFile(file, { compressor: zstd }))).toBe(name);
      const read = readBlockFile(file, { compressor: zstd });
      expect(same(keyless(read.pages.flatMap((g) => readRows(g))), rows)).toBe(true);
      expect(read.caches).toEqual([]);
    }
    // One part for all: read whole
    const whole = packFile(block.content, { compressor: zstd });
    expect(readBlockFile(whole, { compressor: zstd }).pages.length).toBe(3);
    expect(packBlock(block, { compressor: zstd }).length).toBeLessThan(block.content.length);
  });

  it('keeps the caches after the parts of their pages, its content and its digest the same', async () => {
    const block = write(rings(2100));
    const name = await digestOf(block.content);
    const repeat = (b: number, n: number) => new Uint8Array(n).fill(b);
    const caches = [
      { part: 3, name: 'b', content: repeat(3, 10) },
      { part: 1, name: 'b', content: repeat(1, 500) },
      { part: 1, name: 'a', content: Uint8Array.of(9) },
    ];
    for (const compressor of [undefined, zstd]) {
      const file = packBlock(block, { compressor, caches });
      expect(await digestOf(unpackFile(file, { compressor: zstd }))).toBe(name);
      const read = readBlockFile(file, { compressor: zstd });
      expect(read.pages.length).toBe(3);
      expect(read.caches).toEqual([caches[2], caches[1], caches[0]]);
      expect(listFileParts(file).map((p) => p.caches.map((c) => c.name))).toEqual([
        [],
        ['a', 'b'],
        [],
        ['b'],
      ]);
    }
    expect(packBlock(block, { compressor: zstd, caches }).length).toBeLessThan(
      packBlock(block, { caches }).length,
    );
    // The bytes of the caches are counted with the content by a reader that limits them
    const file = packBlock(block, { caches });
    expect(() =>
      unpackFile(file, { compressor: zstd, maxContentBytes: block.content.length + 500 }),
    ).toThrow(/content/);
    expect(
      unpackFile(file, { compressor: zstd, maxContentBytes: block.content.length + 511 }).length,
    ).toBe(block.content.length);
    const cache = (part: number, cacheName: string) => [
      { part, name: cacheName, content: Uint8Array.of(1) },
    ];
    expect(() => packBlock(block, { caches: cache(0, 'a') })).toThrow(/part 0/);
    expect(() => packBlock(block, { caches: cache(4, 'a') })).toThrow(/part 4/);
    expect(() => packBlock(block, { caches: cache(1, '') })).toThrow(/name/);
    expect(() => packBlock(block, { caches: [...cache(1, 'a'), ...cache(1, 'a')] })).toThrow(
      /two caches/,
    );
    // A file whose parts are not those of the pages holds no cache
    const cut = packFile(block.content, { partEnds: [10, 20], caches: cache(1, 'a') });
    expect(() => readBlockFile(cut)).toThrow(/not one page/);
  });

  it('reads its pages one at a time, and gives its caches after the last', () => {
    const block = write(rings(2100));
    const caches = [
      { part: 1, name: 'a', content: Uint8Array.of(9) },
      { part: 3, name: 'b', content: Uint8Array.of(8, 7) },
    ];
    const read = (reading: Generator<Page, Cache[], void>) => {
      const pages: Page[] = [];
      for (;;) {
        const step = reading.next();
        if (step.done) return { pages, caches: step.value };
        pages.push(step.value);
      }
    };
    const whole = packFile(block.content, { compressor: zstd });
    for (const file of [packBlock(block, { compressor: zstd, caches }), whole]) {
      expect(read(readBlockFilePages(file, { compressor: zstd }))).toEqual(
        readBlockFile(file, { compressor: zstd }),
      );
    }
    // Each part is decompressed as its page is asked for
    let count = 0;
    const counting = {
      ...zstd,
      decompress: (stored: Uint8Array, bytes: number) => {
        count++;
        return zstd.decompress(stored, bytes);
      },
    };
    const reading = readBlockFilePages(packBlock(block, { compressor: zstd }), {
      compressor: counting,
    });
    const before = count;
    for (let page = 1; page <= 3; page++) {
      expect(reading.next().done).toBe(false);
      // The head of so few pages is stored: only the pages are frames
      expect(count - before).toBe(page);
    }
    expect(reading.next()).toEqual({ done: true, value: [] });
  });

  it('refuses the rows of a parent that do not follow each other after its last page', () => {
    const a = writeBlock({ parent: 'a', stem: 'V', columns: COLUMNS, rows: rings(2) });
    const b = writeBlock({ parent: 'b', stem: 'V', columns: COLUMNS, rows: rings(2, 1, 3) });
    const pageOf = ({ content }: { content: Uint8Array }) => {
      const [{ start, end }] = readBlockHead(content).pages;
      return content.slice(start, end);
    };
    const block = blockFromPages([pageOf(a), pageOf(b), pageOf(a)], [2, 2, 2]);
    // Each page alone is one a writer writes: only together are they not a block
    const reading = readBlockFilePages(packBlock(block));
    for (let k = 0; k < 3; k++) expect(reading.next().done).toBe(false);
    expect(() => reading.next()).toThrow(/do not follow each other/);
    expect(() => readBlockFile(packBlock(block))).toThrow(/do not follow each other/);
  });

  it('refuses bytes a writer never writes', () => {
    const block = write(rings(3));
    const content = block.content;
    expect(() => readBlock(content.subarray(0, content.length - 1))).toThrow();
    expect(() => readBlock(Uint8Array.from([...content, 0]))).toThrow();
    const bad = content.slice();
    bad[0] = 0;
    expect(() => readBlock(bad)).toThrow(/not a block/);
    const file = packBlock(block);
    expect(() => readBlockFile(file.subarray(0, file.length - 1))).toThrow();
    expect(() => readBlockFile(packBlock(block, { compressor: zstd }))).toThrow(/no compressor/);
    // A part whose frame is damaged
    const unsupported = expect.objectContaining({ code: 'unsupportedFormat' });
    const damaged = packBlock(block, { compressor: zstd });
    damaged.fill(0xff, damaged.length - 20);
    expect(() => readBlockFile(damaged, { compressor: zstd })).toThrow(unsupported);
    expect(() => unpackFile(damaged, { compressor: zstd })).toThrow(unsupported);
  });
});

describe('the keys of the rows of a page', () => {
  const keyed = (...keys: (string | undefined)[]): Row[] =>
    keys.map((key, i) => ({
      id: formatId({ origin: ORIGIN, number: i + 1 }),
      ...(key !== undefined && { key }),
    }));
  const read = (stem: string, rows: readonly Row[]): Page => {
    const rowBlocks = readBlock(write(rows, { stem }).content);
    expect(rowBlocks.length).toBe(1);
    return rowBlocks[0];
  };
  const expectKeys = (rowBlock: Page, keys: readonly string[]): void => {
    expect(readKeys(rowBlock)).toEqual(keys);
    expect(readRows(rowBlock).map((r) => r.key)).toEqual(keys);
  };

  it('reads a number back from the suffix of every row a key can number', () => {
    const random = seededRandom(7);
    const rows = [0, 60, 61, 3720, 3721, Number.MAX_SAFE_INTEGER - 1];
    for (let k = 0; k < 2000; k++) rows.push(Math.floor(random() * Number.MAX_SAFE_INTEGER));
    for (const i of rows) expect(rowOfKey(`V${rowSuffixOf(i)}`, 'V')).toBe(i);
    const notOne = [rowSuffixOf(Number.MAX_SAFE_INTEGER), '', '1', '10', '111', '2', '211'];
    for (const s of [...notOne, '9zzzzzzzzz', 'Azzzzzzzzzz', '1あ'])
      expect(rowOfKey(`V${s}`, 'V')).toBe(-1);
    expect(rowOfKey('W11', 'V')).toBe(-1);
  });

  it('keeps the form 0 for keys that follow each other, from any number', () => {
    const fromPlace = read('V', keyed(undefined, '', undefined));
    expect(fromPlace.places[0]).toMatchObject({ first: 0, keys: null });
    expectKeys(fromPlace, ['V11', 'V12', 'V13']);
    const given = [`V${rowSuffixOf(70)}`, `V${rowSuffixOf(71)}`];
    const follow = read('V', keyed(...given));
    expect(follow.places[0]).toMatchObject({ first: 70, keys: null });
    expectKeys(follow, given);
  });

  it('writes the key of each row otherwise, under the same head', () => {
    const gap = read('V', keyed('V11', 'V13'));
    expect(gap.places).toEqual([
      { rows: 2, parent: 'p', stem: 'V', first: 0, keys: ['V11', 'V13'] },
    ]);
    expectKeys(gap, ['V11', 'V13']);
    expectKeys(read('V', keyed('A', undefined, 'あ')), ['A', 'V12', 'あ']);
    expectKeys(read('', keyed('x', '12')), ['x', '12']);
  });

  it('gives the same bytes for the rows read back', () => {
    const rows = keyed('A', undefined, 'V1z', 'V221x');
    const block = write(rows);
    const [rowBlock] = readBlock(block.content);
    expect(write(readRows(rowBlock)).content).toEqual(block.content);
  });

  it('numbers a row without a key in its block, and says the keys in the entry', async () => {
    const blocks = writeBlocks({
      parent: 'L',
      stem: 'V',
      columns: {},
      rows: keyed('A', undefined, undefined, undefined),
      targetRows: 2,
      targetBytes: 1,
    });
    expect(blocks.length).toBe(2);
    expectKeys(readBlock(blocks[1].content)[0], ['V1211', 'V1212']);
    expect((await manifestEntryOf(blocks[0])).keyRange).toEqual({
      parents: ['L'],
      first: 'A',
      last: 'V1112',
    });
  });

  it('refuses a key that is not a string of well-formed Unicode', () => {
    expect(() => write(keyed('\ud800'))).toThrow(/key of the row/);
    expect(() => write([{ ...keyed('a')[0], key: 1 as unknown as string }])).toThrow(
      /key of the row/,
    );
  });
});

describe('the parents of the rows of a block', () => {
  const COLUMN = { n: 'value' } as const;
  const row = (number: number, parent: string | undefined, key?: string): Row => ({
    id: formatId({ origin: ORIGIN, number }),
    ...(parent !== undefined && { parent }),
    ...(key !== undefined && { key }),
    values: { n: number % 5 },
  });
  const blocksOf = (rows: readonly Row[], more: Partial<BlockInput> = {}) =>
    writeBlocks({ parent: '', stem: 'V', columns: COLUMN, rows, ...more });

  it('reads back rows of random parents, keys and cuts, and writes them again to the same bytes', async () => {
    const random = seededRandom(24);
    for (let round = 0; round < 60; round++) {
      const rows: Row[] = [];
      const parents = Array.from({ length: 1 + Math.floor(random() * 40) }, (_, p) => `g${p}`);
      if (round % 2) parents[Math.floor(random() * parents.length)] = '';
      const follow = random();
      for (const parent of parents) {
        const count = 1 + Math.floor(random() * 12);
        let number = Math.floor(random() * 200);
        for (let i = 0; i < count; i++) {
          number += random() < follow ? 1 : 2;
          const key = random() < 0.05 ? `V${rowSuffixOf(number)}x` : `V${rowSuffixOf(number)}`;
          rows.push(row(rows.length + 1, parent, key));
        }
      }
      const cuts = { targetRows: 1 + Math.floor(random() * 30), targetBytes: 200 + round * 20 };
      const blocks = writeBlocks({ parent: '', stem: 'V', columns: COLUMN, rows, ...cuts });
      const back: Row[] = [];
      for (const block of blocks) {
        const pages = readBlock(block.content);
        const own = pages.flatMap((page) => readRows(page));
        back.push(...own);
        for (const page of pages) {
          expect(page.places.reduce((sum, place) => sum + place.rows, 0)).toBe(page.length);
          expect(readKeys(page)).toEqual(readRows(page).map((r) => r.key));
        }
        expect((await manifestEntryOf(block)).keyRange).toEqual({
          parents: [...new Set(own.map((r) => r.parent))],
          first: own[0].key,
          last: own[own.length - 1].key,
        });
      }
      expect(same(back, rows)).toBe(true);
      const again = writeBlocks({ parent: '', stem: 'V', columns: COLUMN, rows: back, ...cuts });
      expect(again.map((b) => b.content)).toEqual(blocks.map((b) => b.content));
    }
  });

  it('puts a row without a parent, or of the empty string, under the parent of its input', () => {
    const [page] = readBlock(
      blocksOf([row(1, undefined, 'a'), row(2, '', 'b'), row(3, 'M', 'a')], { parent: 'L' })[0]
        .content,
    );
    expect(page.places.map((p) => [p.rows, p.parent])).toEqual([
      [2, 'L'],
      [1, 'M'],
    ]);
  });

  it('cuts the same pages and blocks whatever the parents are', () => {
    const cuts = { targetRows: 7, targetBytes: 1 };
    const one = Array.from({ length: 100 }, (_, i) => row(i + 1, undefined, `V${rowSuffixOf(i)}`));
    const many = one.map((r, i) => ({ ...r, parent: `g${Math.floor(i / 3)}` }));
    expect(blocksOf(many, cuts).map((b) => b.rows)).toEqual(blocksOf(one, cuts).map((b) => b.rows));
  });

  it('writes the keys of a page by numbers of at most 2^53 - 2, and refuses rows past them', () => {
    const page = (first: number, count: number) =>
      writePage({
        place: { parent: '', stem: 'V', first },
        columns: COLUMN,
        rows: Array.from({ length: count }, (_, i) => row(i + 1, undefined)),
      });
    const largest = Number.MAX_SAFE_INTEGER - 1;
    for (const [first, count] of [
      [largest, 1],
      [largest - 1, 2],
    ])
      expect(readPage(page(first, count)).places[0]).toMatchObject({ first, rows: count });
    expect(() => page(largest, 2)).toThrow(/not the number of a row/);
    expect(() => page(largest + 1, 1)).toThrow(/not the number of a row/);
  });

  it('refuses to make the entry of a block of rows of a parent apart', async () => {
    const page = (parent: string) =>
      writePage({ place: { parent, stem: 'V', first: 0 }, columns: COLUMN, rows: [row(1, '')] });
    const block = blockFromPages([page('a'), page('b'), page('a')], [1, 1, 1]);
    await expect(manifestEntryOf(block)).rejects.toThrow(/of a parent that do not follow/);
  });

  it('refuses rows of a parent apart, rows of two parents without a key, and a lone surrogate', () => {
    const apart = [row(1, 'a', 'k1'), row(2, 'b', 'k2'), row(3, 'a', 'k3')];
    // The rows apart are in other pages, and in other blocks
    for (const cuts of [{}, { targetRows: 1 }, { targetRows: 1, targetBytes: 1 }])
      expect(() => blocksOf(apart, cuts)).toThrow(/the parent a do not follow each other/);
    expect(() =>
      writeBlock({ parent: '', stem: 'V', columns: COLUMN, rows: apart, targetRows: 1 }),
    ).toThrow(/the parent a do not follow each other/);
    expect(() => blocksOf([row(1, 'a'), row(2, 'b', 'k2')])).toThrow(/no key of its own/);
    expect(() => blocksOf([row(1, 'a', 'k1'), row(2, 'b', '')])).toThrow(/no key of its own/);
    expect(() => blocksOf([row(1, '\ud800', 'k1')])).toThrow(/the parent of the row/);
    expect(() => blocksOf([row(1, undefined, 'k1')], { parent: '\ud800' })).toThrow(
      /the parent of the row/,
    );
    expect(() => blocksOf([row(1, 4 as unknown as string, 'k1')])).toThrow(/the parent of the row/);
  });
});

describe('a manifest', () => {
  it('reads back, and says the box, the ids and the keys of each block', async () => {
    const rows = rings(2500);
    const blocks = writeBlocks({
      parent: 'p',
      stem: 'V',
      columns: COLUMNS,
      rows,
      targetBytes: 80_000,
    });
    const entries = await Promise.all(blocks.map((b) => manifestEntryOf(b)));
    const manifest = {
      coordinateSystem: { system: 'OGC:CRS84' },
      partition: { type: 'order' as const },
      blocks: entries,
      extra: { state: { layers: ['p'] } },
    };
    const content = writeManifest(manifest);
    expect(readManifest(content)).toEqual(manifest);
    const first = entries[0];
    expect(first.keyRange.first).toBe(`V${rowSuffixOf(0)}${rowSuffixOf(0)}`);
    expect(first.ids).toEqual([[ORIGIN, 1, first.rowCount, first.rowCount]]);
    const box = first.extent as [number, number][];
    for (const row of rows.slice(0, first.rowCount)) {
      for (const [x, y] of (
        (row.values as { geometry: Shape }).geometry.points as number[][][]
      )[0]) {
        expect(x >= box[0][0] && x <= box[0][1] && y >= box[1][0] && y <= box[1][1]).toBe(true);
      }
    }
    expect(() => readManifest(content.subarray(1))).toThrow(/not a manifest/);
    expect(decodeCanonicalValue(content, 4)).toMatchObject({ tabane: 1 });
  });

  it('refuses the entry of a block whose head says other rows', async () => {
    const block = write(rings(3));
    const content = block.content.slice();
    // TBNB, the version, one page, its rows
    expect(content[6]).toBe(3);
    content[6] = 4;
    await expect(manifestEntryOf({ ...block, content })).rejects.toThrow(
      expect.objectContaining({ code: 'unsupportedFormat' }),
    );
  });

  it('refuses a named column that is not a value column', async () => {
    const rows: Row[] = [
      { id: formatId({ origin: ORIGIN, number: 1 }), values: { geometry: shape('', 0, [1, 2]) } },
    ];
    const block = write(rows);
    await expect(manifestEntryOf(block, { namedColumn: { name: 'geometry' } })).rejects.toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
    // A named column no row holds a value of puts every row in the one extent
    const entry = await manifestEntryOf(block, { namedColumn: { name: 'from' } });
    expect(entry.extents).toBeUndefined();
    expect(entry.extent).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it('says a range per origin, in the order of the origins', async () => {
    const numbers = [
      [OTHER, 9],
      [ORIGIN, 7],
      [ORIGIN, 3],
      [OTHER, 2],
      [ORIGIN, 4],
    ] as const;
    const rows = numbers.map(([origin, number]) => ({ id: formatId({ origin, number }) }));
    const entry = await manifestEntryOf(write(rows, { targetRows: 2 }));
    expect(entry.ids).toEqual([
      [ORIGIN, 3, 7, 3],
      [OTHER, 2, 9, 2],
    ]);
    const manifest = {
      coordinateSystem: { system: 'plane' },
      partition: { type: 'order' as const },
      blocks: [entry],
    };
    expect(readManifest(writeManifest(manifest)).blocks[0].ids).toEqual(entry.ids);
    const refused: (readonly [string, number, number, number])[][] = [
      [
        [OTHER, 2, 9, 2],
        [ORIGIN, 3, 7, 3],
      ],
      [
        [ORIGIN, 3, 7, 3],
        [ORIGIN, 8, 9, 1],
      ],
      [[ORIGIN, 0, 7, 3]],
      [[ORIGIN, 7, 3, 3]],
      [[ORIGIN, 3, 7, 0]],
      [['not one', 3, 7, 3]],
    ];
    for (const ids of refused) {
      const content = writeManifest({ ...manifest, blocks: [{ ...entry, ids }] });
      expect(() => readManifest(content)).toThrow(/ids of a block/);
    }
    // An item of `ids` has four members: three are refused
    const raw = decodeCanonicalValue(writeManifest(manifest), 4) as {
      blocks: Record<string, unknown>[];
    };
    const run = encodeCanonicalValue({
      ...raw,
      blocks: [{ ...raw.blocks[0], ids: [[ORIGIN, 3, 3]] }],
    });
    const content = new Uint8Array(run.length + 4);
    content.set(MANIFEST_MAGIC);
    content.set(run, 4);
    expect(() => readManifest(content)).toThrow(/ids of a block/);
  });
});

describe('the digest computed at once', () => {
  it('names a content at once as the platform does', async () => {
    const random = seededRandom(7);
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 4096 + 3]) {
      const bytes = Uint8Array.from({ length: n }, () => Math.floor(random() * 256));
      expect(sha256Hex(bytes)).toBe(await digestOf(bytes));
    }
    // A view into a larger buffer
    const big = Uint8Array.from({ length: 300 }, (_, k) => k & 255);
    expect(sha256Hex(big.subarray(17, 250))).toBe(await digestOf(big.slice(17, 250)));
  });
});
