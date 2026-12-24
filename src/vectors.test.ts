// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

/**
 * The test vectors of the Tabane format (`vectors/rows/` and `vectors/invalid.json` of
 * github.com/sakuzu/tabane, described in its SPEC.md), read from the clone `tabane` next to this
 * one
 *
 * Every implementation of the format writes the bytes of each vector of rows from its input,
 * reads the rows back from them and the content and the caches back from its files, refuses every
 * block, file and manifest of `invalid.json`, and refuses to write every input of it. The files of
 * the vectors are what the scenarios below give: the test fails when they differ, and
 * `TABANE_VECTORS_WRITE=1` writes them again.
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  type BlockInput,
  blockFromPages,
  packBlock,
  readBlock,
  readBlockFile,
  writeBlocks,
} from './block.js';
import { ByteSink } from './bytes.js';
import { encodeCanonicalValue } from './canonical-value.js';
import type { CoordinateDimensions } from './coordinates.js';
import { type Cache, type Compressor, digestOf, FILE_MAGIC, unpackFile } from './file.js';
import { formatId, originBytes, rowSuffixOf } from './ids.js';
import {
  MANIFEST_MAGIC,
  manifestEntryOf,
  type NamedColumn,
  readManifest,
  writeManifest,
} from './manifest.js';
import { prettyJson } from './pretty-json.js';
import { readRows } from './rows.js';
import { sha256Hex } from './sha256.js';
import type { Row, Shape } from './types.js';
import { isKindValue, valueFromJSON } from './value.js';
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
import { XorSink } from './xor.js';

const DIR = join(import.meta.dirname, '../../tabane/vectors/rows');
const INVALID = join(import.meta.dirname, '../../tabane/vectors/invalid.json');
const WRITE = process.env.TABANE_VECTORS_WRITE === '1';

const zstd: Compressor = {
  compress: (raw) => new Uint8Array(zstdCompressSync(raw)),
  decompress: (stored) => new Uint8Array(zstdDecompressSync(stored)),
};

// === The JSON of the vectors: a float JSON cannot write is {"$f64": its 16 hex digits}, and a
// value of a kind JSON has not (a date, a reference) is its JSON form ({"$date": "2026-10-16"}) ===

/** The names of the JSON forms of the values of the kinds JSON has not */
const VALUE_TAGS = new Set([
  '$number',
  '$bigint',
  '$decimal',
  '$bytes',
  '$date',
  '$time',
  '$datetime',
  '$duration',
  '$reference',
]);

const view = new DataView(new ArrayBuffer(8));

function toJson(v: unknown): unknown {
  if (typeof v === 'number') {
    if (Number.isFinite(v) && !Object.is(v, -0)) return v;
    view.setFloat64(0, v, false);
    let hex = '';
    for (let k = 0; k < 8; k++) hex += view.getUint8(k).toString(16).padStart(2, '0');
    return { $f64: hex };
  }
  if (Array.isArray(v)) return v.map(toJson);
  if (v !== null && typeof v === 'object' && isKindValue(v)) {
    return (v as { toJSON(): unknown }).toJSON();
  }
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => [k, toJson(x)]),
    );
  }
  return v;
}

function fromJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(fromJson);
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === '$f64' && typeof o.$f64 === 'string') {
      for (let k = 0; k < 8; k++)
        view.setUint8(k, Number.parseInt(o.$f64.slice(k * 2, k * 2 + 2), 16));
      return view.getFloat64(0, false);
    }
    if (keys.length === 1 && VALUE_TAGS.has(keys[0])) return valueFromJSON(o);
    return Object.fromEntries(keys.map((k) => [k, fromJson(o[k])]));
  }
  return v;
}

function hex(b: Uint8Array): string {
  return Buffer.from(b).toString('hex');
}

function fromHex(h: string): Uint8Array {
  return new Uint8Array(Buffer.from(h, 'hex'));
}

// === The scenarios ===

const A = '1AAAAAAAAAAAA';
const B = 'F000000000001';
const id = (origin: string, n: number) => formatId({ origin, number: n });
/** 1/3, a value of no digits */
const THIRD = 1 / 3;
/** The largest number a page writes a key by */
const LARGEST = Number.MAX_SAFE_INTEGER - 1;

function shape(name: string, depth: 0 | 1 | 2 | 3, points: unknown): Shape {
  return { name, depth, points: points as Shape['points'] };
}

/** The input of the vectors: the rows give their dimensions, and the input none */
type VectorInput = Omit<BlockInput, 'dimensions'> & { readonly targetBytes?: number };

interface Scenario {
  readonly name: string;
  readonly description: string;
  readonly input: VectorInput;
  /** The caches of the files of each block (none when omitted) */
  readonly caches?: (block: number) => Cache[];
  readonly manifest?: {
    readonly coordinateSystem: { readonly system: string };
    readonly namedColumn?: NamedColumn;
    readonly extra?: Record<string, unknown>;
  };
}

/** The rows with the dimensions given to each that holds a shape (of `xy`, none is given) */
function withDimensions(dimensions: CoordinateDimensions, rows: readonly Row[]): Row[] {
  return rows.map((row) =>
    dimensions !== 'xy' && Object.values(row.values ?? {}).some((v) => isShape(v))
      ? { ...row, dimensions }
      : row,
  );
}

function isShape(v: unknown): boolean {
  return v !== null && typeof v === 'object' && 'depth' in v && 'points' in v;
}

function square(x: number, y: number, size: number): number[][] {
  return [
    [x, y],
    [x + size, y],
    [x + size, y + size],
    [x, y + size],
    [x, y],
  ];
}

/** The columns a user of the format may give its rows */
const NAMED = {
  type: 'value',
  geometry: 'shape',
  hidden: 'flag',
  locked: 'flag',
  style: 'value',
  properties: 'struct',
} as const;

const SCENARIOS: Scenario[] = [
  {
    name: 'plane',
    description:
      'Points of a plane of two numbers of 3 decimal digits, shapes without a name, a value and a struct column (null in it is no value), and the manifest of a system the user names',
    input: {
      parent: 'board',
      stem: 'V',
      columns: { at: 'shape', label: 'value', data: 'struct' },
      rows: Array.from({ length: 5 }, (_, i) => ({
        id: id(A, i + 1),
        values: {
          at: shape('', 0, [120.5 + i * 0.125, -64.25 - i]),
          label: `p${i % 2}`,
          data: i === 4 ? null : { rank: i, ...(i === 3 && { note: 'x' }) },
        },
      })),
    },
    manifest: { coordinateSystem: { system: 'plane' } },
  },
  {
    name: 'depths',
    description:
      'Shapes of the depths 0 to 3, named and without a name, one name at two depths, empty lists, a list that does not end at its first point, and rows without a shape (null in a shape column is no value, null in a value column the value null)',
    input: {
      parent: 'L',
      stem: 'k',
      columns: { shape: 'shape', kind: 'value' },
      rows: [
        { id: id(A, 1), values: { shape: shape('dot', 0, [1, 2]), kind: 1 } },
        {
          id: id(A, 2),
          values: {
            shape: shape('path', 1, [
              [0, 0],
              [1, 1],
              [2, 0],
            ]),
          },
        },
        {
          id: id(A, 3),
          values: {
            shape: shape('area', 2, [
              [
                [0, 0],
                [4, 0],
                [4, 4],
                [0, 4],
              ],
              [
                [1, 1],
                [2, 1],
                [2, 2],
                [1, 1],
              ],
            ]),
          },
        },
        {
          id: id(A, 4),
          values: {
            shape: shape('areas', 3, [[square(0, 0, 1)], [square(5, 5, 2), []], []]),
          },
        },
        { id: id(A, 5), values: { kind: 2 } },
        { id: id(A, 6), values: { shape: shape('path', 2, [[[3, 3]], []]) } },
        { id: id(A, 7), values: { shape: shape('', 1, []) } },
        { id: id(A, 8), values: { shape: shape('dot', 0, [-1.5, 2.25]) } },
        { id: id(A, 9) },
        { id: id(A, 10), values: { shape: null, kind: null } },
      ],
    },
  },
  {
    name: 'space-time',
    description:
      'Points of three dimensions and of time in one page of xyzm (m the seconds since 1970-01-01 of an instant), x and y of 7 decimal digits, z of 2 and m of 1: each dimension its own scale; a row of xyz, whose points get NaN for m, with a z that is not decimal, which makes its row floats in z only; a row of xym, whose point [x, y, m] is written [x, y, NaN, m]; and the manifest, whose entry is of xyzm',
    input: {
      parent: 'track',
      stem: 'V',
      columns: { path: 'shape', device: 'value' },
      rows: [
        {
          id: id(A, 100),
          dimensions: 'xyzm',
          values: {
            path: shape('track', 1, [
              [139.7671251, 35.6812362, 40.25, 1761264000.5],
              [139.7672001, 35.6813002, 41.5, 1761264001],
              [139.7673501, 35.6813502, 41.75, 1761264002.5],
            ]),
            device: 'd-1',
          },
        },
        {
          id: id(A, 101),
          dimensions: 'xyzm',
          values: { path: shape('stop', 0, [139.7674, 35.6814, 42, 1761264010]) },
        },
        {
          id: id(A, 102),
          dimensions: 'xyz',
          values: {
            path: shape('track', 1, [
              [139.7675, 35.6815, 0.1 + 0.2],
              [139.7676, 35.6816, 43],
            ]),
            device: 'd-2',
          },
        },
        {
          id: id(A, 103),
          dimensions: 'xym',
          values: { path: shape('stop', 0, [139.7677, 35.6817, 1761264030]) },
        },
      ],
    },
    manifest: { coordinateSystem: { system: 'OGC:CRS84' } },
  },
  {
    name: 'scales',
    description:
      'The two forms of the scales of the points of a form, in xyz: a form whose dimensions share one scale and one bit per row (a row of no decimal value among them), a form whose dimensions each have their own, a form of no decimal value, and a form of the same scales but other bits',
    input: {
      parent: '',
      stem: 's',
      columns: { shape: 'shape' },
      rows: withDimensions('xyz', [
        { id: id(A, 1), values: { shape: shape('shared', 0, [1.25, 2.5, 3.75]) } },
        { id: id(A, 2), values: { shape: shape('shared', 0, [1, 2.75, 3]) } },
        { id: id(A, 8), values: { shape: shape('shared', 0, [0.1 + 0.2, 0.1 + 0.7, -0]) } },
        { id: id(A, 3), values: { shape: shape('own', 0, [1.234567, 2.345678, 10]) } },
        { id: id(A, 4), values: { shape: shape('own', 0, [1.5, 2.5, 11]) } },
        { id: id(A, 5), values: { shape: shape('floats', 0, [0.1 + 0.2, 0.1 + 0.7, -0]) } },
        { id: id(A, 6), values: { shape: shape('bits', 0, [1.5, 2.5, 0.1 + 0.2]) } },
        { id: id(A, 7), values: { shape: shape('bits', 0, [0.1 + 0.2, 3.5, 4.5]) } },
      ]),
    },
  },
  {
    name: 'flags',
    description:
      'Deleted rows and two flag columns, alone and together; a flag column no row has, a flag given false and a flag given null write nothing',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { at: 'shape', hidden: 'flag', locked: 'flag', marked: 'flag' },
      rows: Array.from(
        { length: 10 },
        (_, i): Row => ({
          id: id(A, 50 + i),
          ...(i % 4 === 1 && { deleted: true }),
          values: {
            at: shape('', 0, [i, -i]),
            ...(i % 3 === 0 && { hidden: true }),
            ...(i % 5 === 2 && { locked: true }),
            ...(i === 9 && { hidden: false, locked: false, marked: false }),
            ...(i === 8 && { hidden: null, marked: null }),
          },
        }),
      ),
    },
  },
  {
    name: 'value',
    description:
      'The two forms of a value column: one value every row holds (written once), and values of every row, of several kinds, null among them, with rows of no value',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { style: 'value', value: 'value' },
      rows: Array.from(
        { length: 6 },
        (_, i): Row => ({
          id: id(A, 300 + i),
          values: {
            style: {},
            value: [
              { color: '#ff0000', width: 2.5 },
              null,
              undefined,
              CalendarDate.parse('2026-10-24'),
              { color: '#ff0000', width: 2.5 },
              [1, 'a', -0],
            ][i],
          },
        }),
      ),
    },
  },
  {
    name: 'variety',
    description:
      'Columns as a user may name them (a type, a shape, two flags, a style, values of a struct column), two origins of ids, shapes of every depth and none, deleted rows, values of every kind, dense and sparse keys',
    input: {
      parent: 'layer-1',
      stem: 'a0V',
      columns: NAMED,
      rows: [
        {
          id: id(A, 1),
          values: {
            type: 'Point',
            geometry: shape('Point', 0, [139.767125, 35.681236]),
            properties: { name: '駅', rank: 1, ratio: 0.1 + 0.2, flag: true, none: null },
            style: { color: '#ff0000', width: 2.5 },
          },
        },
        {
          id: id(A, 2),
          deleted: true,
          values: {
            type: 'LineString',
            geometry: shape('LineString', 1, [
              [0.1 + 0.2, -0],
              [1e-300, 123456789.123],
              [-180, 90],
            ]),
            properties: {
              name: '線',
              nested: { z: 'x', a: [1, 2.5, { b: null, c: -0 }] },
              rank: -(2 ** 60),
              big: 2 ** 53 - 1,
            },
            style: {},
            hidden: true,
          },
        },
        {
          id: id(A, 3),
          values: {
            type: 'Polygon',
            geometry: shape('Polygon', 2, [
              square(0, 0, 10),
              [
                [2, 2],
                [4, 2],
                [4, 4],
                [2, 2],
              ],
            ]),
            properties: { name: '面', flag: false, ratio: -0 },
            style: { color: '#00ff00' },
            locked: true,
          },
        },
        {
          id: id(A, 4),
          values: {
            type: 'MultiPoint',
            geometry: shape('MultiPoint', 1, [
              [1.5, 2.5],
              [3.25, 4.125],
            ]),
            properties: { name: '駅' },
            style: {},
          },
        },
        {
          id: id(A, 5),
          values: {
            type: 'MultiLineString',
            geometry: shape('MultiLineString', 2, [
              [
                [0, 0],
                [1, 1],
              ],
              [
                [2, 2],
                [3, 3],
                [4, 5],
              ],
            ]),
            properties: { name: '線' },
            style: {},
            hidden: true,
            locked: true,
          },
        },
        {
          id: id(A, 6),
          values: {
            type: 'MultiPolygon',
            geometry: shape('MultiPolygon', 3, [
              [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 0],
                ],
              ],
              [square(5, 5, 1)],
            ]),
            style: { color: '#00ff00' },
          },
        },
        { id: id(B, 7), values: { type: 'Marker', properties: { text: '' }, style: {} } },
        {
          id: id(B, 8),
          values: {
            type: 'Mark',
            geometry: shape('Point', 0, [139.7, 35.6]),
            properties: { radius: 100 },
            style: {},
          },
        },
      ],
    },
  },
  {
    name: 'revisions',
    description: 'What created the rows and the revisions of their cells, from three origins',
    input: {
      parent: 'L',
      stem: 'k',
      columns: { at: 'shape', data: 'struct' },
      rows: Array.from(
        { length: 6 },
        (_, i): Row => ({
          id: id(A, 10 + i),
          created: (i < 4 ? [1, A, 1] : [9, B, 3]) as [number, string, number],
          ...(i === 1 && {
            revisions: { 'data.name': [12, B, 4], at: [13, '0000000000002', 1] },
          }),
          ...(i === 5 && { revisions: { $place: [20, A, 7] } }),
          values: { at: shape('', 0, [i, i]), data: i % 2 === 0 ? { name: `n${i}` } : {} },
        }),
      ),
    },
  },
  {
    name: 'values',
    description:
      'Values of a struct column of every kind: NaN, the infinities and -0 as floats, and big integers, decimals, bytes, dates, times, date-times of the three zones, durations and references (nested and alone) under the tag other, held as their canonical bytes',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { data: 'struct' },
      rows: [
        {
          id: id(A, 200),
          values: {
            data: {
              depth: Number.NaN,
              upper: Number.POSITIVE_INFINITY,
              lower: Number.NEGATIVE_INFINITY,
              zero: -0,
              osm: new BigInteger(2n ** 60n),
              area: Decimal.parse('1234.50'),
              raw: new Bytes(new Uint8Array([0, 1, 2, 255])),
              opened: CalendarDate.parse('1998-04-01'),
              opens: TimeOfDay.parse('09:30:00.5'),
              local: DateTime.parse('2026-10-16T09:30:00'),
              utc: DateTime.parse('2026-10-16T00:30:00.123456789Z'),
              tokyo: DateTime.parse('2026-10-16T09:30:00+09:00'),
              span: Duration.parse('P1M2DT3.5S'),
              target: new Reference(id(A, 201)),
              leaders: [{ target: { recordId: new Reference(id(A, 201)) } }],
            },
          },
        },
        {
          id: id(A, 201),
          values: { data: { depth: 1.5, osm: 7, opened: '1998-04-01', target: id(A, 200) } },
        },
      ],
    },
  },
  {
    name: 'keys',
    description:
      'Rows of keys of their own, of the keys their place gives and of both in one page, keys given that follow each other from a number that is not their place (the form 0), a key that holds a suffix no row has and a key of more than ASCII, ids of two origins with numbers left out, and the manifest of the two blocks, whose ranges are in the order of the origins and whose first and last keys are those of the rows',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { n: 'value' },
      targetRows: 3,
      targetBytes: 227,
      rows: (
        [
          [B, 5, 'A'],
          [B, 6, 'B0'],
          [A, 9, 'C'],
          [A, 10, 'V1113'],
          [A, 12],
          [A, 13, 'V1116x'],
          [A, 14],
          [A, 15],
          [A, 16],
          [A, 17, 'V1122e'],
          [A, 18, 'V1122f'],
          [B, 7, 'V1122g'],
          [A, 30],
          [A, 31, 'V12211'],
          [B, 2, 'あ'],
        ] as const
      ).map(([origin, number, key], i) => ({
        id: id(origin, number),
        ...(key !== undefined && { key }),
        values: { n: i + 1 },
      })),
    },
    manifest: { coordinateSystem: { system: 'plane' } },
  },
  {
    name: 'parents',
    description:
      'Rows of many parents in one page: rows that give no parent under the parent of the input, parents of one row and of more, rows whose keys follow each other in their parent (the form 0, from a number that is not 0 too), rows of keys of their own (the form 1), the same keys under two parents, parents that are no numbered id, and the manifest, whose entry names every parent once in the order of the rows',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { n: 'value' },
      rows: (
        [
          [undefined, 'V1111'],
          [undefined, 'V1112'],
          ['0000000000000-2', 'V1114'],
          ['0000000000000-2', 'V1115'],
          ['0000000000000-2', 'V1116'],
          ['0000000000000-A', 'V1111'],
          ['0000000000000-3', 'V1111'],
          ['0000000000000-3', 'V1113'],
          ['0000000000000-3', 'b'],
          ['駅', 'V12'],
          ['a', 'V1111'],
          ['a', 'V1112'],
        ] as const
      ).map(([parent, key], i) => ({
        id: id(i < 7 ? A : B, 20 - i),
        ...(parent !== undefined && { parent }),
        key,
        values: { n: i % 3 },
      })),
    },
    manifest: { coordinateSystem: { system: 'plane' } },
  },
  {
    name: 'parent-cuts',
    description:
      'Rows of no parent and of parents, cut into pages of 3 rows and into blocks of two pages: a parent that changes where a page ends, a parent that goes on over the end of a page, one that goes on over the end of a block, a parent of rows of xyz after rows of xy in one page, what created the rows and the revisions of cells over the rows of two parents, and the manifest, whose entries name a parent of two blocks in both',
    input: {
      parent: '',
      stem: '',
      columns: { at: 'shape' },
      targetRows: 3,
      targetBytes: 190,
      rows: (
        [
          ['', 'U'],
          ['', 'V'],
          ['', 'W1'],
          ['a', 'V'],
          ['a', 'W1'],
          ['a', 'W2'],
          ['a', 'W3'],
          ['b', 'V'],
          ['b', 'W1'],
          ['b', 'W2'],
          ['b', 'W3'],
          ['c', 'V'],
          ['c', 'W1'],
        ] as const
      ).map(([parent, key], i) => ({
        id: id(A, i + 1),
        parent,
        key,
        created: [i < 5 ? 1 : 2, A, 1] as const,
        ...(i >= 5 && i < 8 && { revisions: { at: [3, B, 1] as const } }),
        ...(i >= 11 && { dimensions: 'xyz' as const }),
        values: { at: shape('', 0, i >= 11 ? [i, i + 0.5, 7] : [i, i + 0.5]) },
      })),
    },
    manifest: { coordinateSystem: { system: 'plane' } },
  },
  {
    name: 'largest-decimals',
    description:
      'Points of the largest integers of a decimal value and of the largest steps from a first value, 2^51 of both signs: a line of decimal values, and in a page of its own a line whose x is written from its first value and whose y is decimal',
    input: {
      parent: '',
      stem: 'V',
      columns: { at: 'shape' },
      targetRows: 1,
      rows: [
        [
          [2 ** 51, -(2 ** 51)],
          [-(2 ** 51), 2 ** 51],
        ],
        [
          [1 / 3, 2 ** 51],
          [1 / 3 + 2 ** 51, -(2 ** 51)],
          [1 / 3 - 2 ** 51, 2 ** 51],
        ],
      ].map((points, i) => ({ id: id(A, i + 1), values: { at: shape('', 1, points) } })),
    },
    manifest: { coordinateSystem: { system: 'plane' } },
  },
  {
    name: 'long-lines',
    description:
      'Lines of 200 points, each in a page of its own, whose bytes are few for their points: one written from its first values, a byte per step, and one whose z is -0 throughout, a bit per value after the first',
    input: {
      parent: '',
      stem: 'V',
      columns: { at: 'shape' },
      targetRows: 1,
      rows: [
        {
          id: id(A, 1),
          values: {
            at: shape(
              '',
              1,
              Array.from({ length: 200 }, (_, i) => [1 / 3 + i / 1000, 1 / 7 + i / 1000]),
            ),
          },
        },
        {
          id: id(A, 2),
          dimensions: 'xyz',
          values: {
            at: shape(
              '',
              1,
              Array.from({ length: 200 }, (_, i) => [i, 0, -0]),
            ),
          },
        },
      ],
    },
    manifest: { coordinateSystem: { system: 'plane' } },
  },
  {
    name: 'key-numbers',
    description:
      'Keys of the largest numbers a page writes a key by (2^53 - 2), each in a place that is not the first of its page: one row, two rows whose numbers follow each other (the form 0), two rows with a number between them (the form 1), and the key of 2^53 - 1, written as a string',
    input: {
      parent: '',
      stem: 'V',
      columns: {},
      rows: (
        [
          ['a', 'x0'],
          ['a', 'x1'],
          ['a', 'x2'],
          ['b', LARGEST],
          ['c', LARGEST - 1],
          ['c', LARGEST],
          ['d', LARGEST - 2],
          ['d', LARGEST],
          ['e', LARGEST],
          ['e', LARGEST + 1],
        ] as const
      ).map(([parent, key], i) => ({
        id: id(A, i + 1),
        parent,
        // The stem of the block 0 is the stem and its suffix
        key: typeof key === 'string' ? key : `V11${rowSuffixOf(key)}`,
      })),
    },
    manifest: { coordinateSystem: { system: 'plane' } },
  },
  {
    name: 'blocks',
    description:
      'A run cut into pages of 4 rows and into blocks of at most 600 bytes of pages, the manifest of the blocks with values in its extra, and the files of the first block with caches after its pages, of the same content and digest as the files without them',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { geometry: 'shape', properties: 'struct' },
      targetRows: 4,
      targetBytes: 600,
      rows: Array.from({ length: 22 }, (_, i) => ({
        id: id(A, 1000 + i),
        values: {
          geometry: shape('Polygon', 2, [
            square(139.7 + i * 0.001, 35.6 + (i % 5) * 0.001, 0.0005),
          ]),
          properties: { fid: `f-${i}`, ...(i % 7 === 0 && { floors: i }) },
        },
      })),
    },
    caches: (block) =>
      block === 0
        ? [
            { part: 1, name: 'a.1', content: Uint8Array.of(1, 2, 3) },
            { part: 1, name: 'b', content: new Uint8Array(64).fill(7) },
            { part: 2, name: 'a.1', content: new Uint8Array(0) },
          ]
        : [],
    manifest: {
      coordinateSystem: { system: 'OGC:CRS84' },
      extra: { small: { records: [{ id: 'L', kind: 'layer' }] } },
    },
  },
  {
    name: 'moved',
    description:
      'Shapes of 4 decimal digits, and the same shapes moved by values that are not decimal: a row of each dimension decimal at the scale, rows of a ring, of two rings and of a line written from the first value of each list with the differences of k at their digits and their residuals, a list whose x comes to about 1e-12, so close to 0 that it is written by XOR, while its y is written from its first value, and points that have no value but the first of their lists, written by XOR',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { geometry: 'shape' },
      rows: (() => {
        const dx = 1 / 30000;
        const dy = -Math.PI / 100000;
        const move = (points: number[][]): number[][] => points.map(([x, y]) => [x + dx, y + dy]);
        const ring = [
          [139.7671, 35.6812],
          [139.7675, 35.6812],
          [139.7675, 35.6815],
          [139.7671, 35.6815],
          [139.7671, 35.6812],
        ];
        const hole = [
          [139.7672, 35.6813],
          [139.7673, 35.6813],
          [139.7673, 35.6814],
          [139.7672, 35.6813],
        ];
        const line = [
          [139.77, 35.68],
          [139.7712, 35.6805],
          [139.7731, 35.6799],
        ];
        // Its second x moved is about 1e-12: no digits give it a residual within 63
        const near0 = [
          [0.25, 35.6812],
          [1e-12 - dx, 35.6812],
          [-0.25, 35.6815],
          [0.25, 35.6812],
        ];
        return [
          { id: id(A, 1), values: { geometry: shape('Polygon', 2, [ring]) } },
          { id: id(A, 2), values: { geometry: shape('Polygon', 2, [move(ring)]) } },
          { id: id(A, 3), values: { geometry: shape('Polygon', 2, [move(ring), move(hole)]) } },
          { id: id(A, 4), values: { geometry: shape('Polygon', 2, [move(near0)]) } },
          { id: id(A, 5), values: { geometry: shape('LineString', 1, move(line)) } },
          {
            id: id(A, 6),
            values: { geometry: shape('Point', 0, move([[139.7671, 35.6812]])[0]) },
          },
          { id: id(A, 7), values: { geometry: shape('Point', 0, [139.7675, 35.6815]) } },
        ];
      })(),
    },
  },
  {
    name: 'revision-runs',
    description:
      'Revisions of cells as runs: one revision of a cell over six rows that follow each other written once, broken by another revision and by a row without one, a run of two rows beside it, and a cell of one row; what created the rows as runs',
    input: {
      parent: 'L',
      stem: 'k',
      columns: { at: 'shape', data: 'struct' },
      rows: Array.from({ length: 9 }, (_, i): Row => {
        const revisions: Record<string, [number, string, number]> = {};
        if (i <= 5) revisions.$lastMove = [30, B, 2];
        if (i === 6) revisions.$lastMove = [31, B, 3];
        if (i === 8) revisions.$lastMove = [30, B, 2];
        if (i === 2 || i === 3) revisions.at = [25, A, 4];
        if (i === 4) revisions.at = [26, A, 5];
        if (i === 1) revisions['data.name'] = [12, '0000000000002', 1];
        return {
          id: id(A, 40 + i),
          created: [1, A, 1],
          ...(Object.keys(revisions).length > 0 && { revisions }),
          values: { at: shape('', 0, [i, i]), data: { name: `n${i}` } },
        };
      }),
    },
  },
  {
    name: 'dictionary-kinds',
    description:
      'A string and a value whose bytes in the dictionary of a key are the same, which are one entry of it: the string U+0006 U+0000 and the empty array, and the string U+0007 U+0000 and the empty object, the string in the first row or in the last',
    input: {
      parent: 'L',
      stem: 'k',
      columns: { data: 'struct' },
      rows: [
        { a: '\u0006\u0000', b: [], c: '\u0007\u0000', d: {} },
        { a: [], b: '\u0006\u0000', c: {}, d: '\u0007\u0000' },
        { a: '\u0006\u0000', b: [], c: '\u0007\u0000', d: {} },
      ].map((data, i): Row => ({ id: id(A, 1 + i), values: { data } })),
    },
  },
  {
    name: 'text-ids',
    description:
      'Rows of text ids beside numbered ids: a text id between numbered ids, which breaks their run, text ids of 26 characters, of more than ASCII and of the lowercase text of a numbered id, a block of text ids only, and the manifest, whose ranges name the numbered ids only and are empty for the block of text ids',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { n: 'value' },
      targetRows: 3,
      targetBytes: 60,
      rows: [
        id(A, 1),
        'b1',
        id(A, 2),
        id(A, 3),
        id(B, 7),
        '1aaaaaaaaaaaa-1',
        '01JBX3K9Q8W2M5N7P4R6T8V0YZ',
        'ビル 1',
        'x',
      ].map((text, i) => ({ id: text, values: { n: i + 1 } })),
    },
    manifest: { coordinateSystem: { system: 'plane' } },
  },
  {
    name: 'extents',
    description:
      'The extents of the values of a named column, without a key: rows of a plane that hold no value of it in the one extent, rows of z measured from two things each in the extent of their value (a string and an object), rows that hold null in it in the extent of null, a value whose rows have no point (its extent null), and an entry of xyz whose extent holds no z',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { at: 'shape', from: 'value' },
      rows: [
        { id: id(A, 1), values: { at: shape('', 0, [1, 2]) } },
        {
          id: id(A, 2),
          dimensions: 'xyz',
          values: { at: shape('', 0, [3, 4, 10.5]), from: 'ground' },
        },
        {
          id: id(A, 3),
          dimensions: 'xyz',
          values: {
            at: shape('', 1, [
              [5, 6, 120],
              [7, 8, 130],
            ]),
            from: { datum: 'T.P.', epoch: 2011 },
          },
        },
        {
          id: id(A, 4),
          dimensions: 'xyz',
          values: { at: shape('', 0, [-1, -2, 11.25]), from: 'ground' },
        },
        { id: id(A, 5), dimensions: 'xyz', values: { at: shape('', 0, [9, 9, 1]), from: null } },
        { id: id(A, 6), values: { from: 'sea' } },
        { id: id(A, 7), values: { at: shape('', 0, [0.5, 0.25]) } },
      ],
    },
    manifest: { coordinateSystem: { system: 'plane' }, namedColumn: { name: 'from' } },
  },
  {
    name: 'extents-key',
    description:
      'The extents of the values of a key of a named column: rows whose value is an object that holds the key, each in the extent of the value of the key (null and an object among them), and rows whose value is an object without the key, or is not an object, in the one extent, of xym',
    input: {
      parent: 'L',
      stem: 'V',
      columns: { at: 'shape', frame: 'value' },
      rows: [
        {
          id: id(A, 1),
          dimensions: 'xym',
          values: { at: shape('', 0, [1, 2, 100]), frame: { m: 'time', unit: 's' } },
        },
        {
          id: id(A, 2),
          dimensions: 'xym',
          values: { at: shape('', 0, [3, 4, 5]), frame: { m: 'distance', unit: 'm' } },
        },
        {
          id: id(A, 3),
          dimensions: 'xym',
          values: { at: shape('', 0, [5, 6, 200]), frame: { m: 'time', unit: 's', note: 'x' } },
        },
        {
          id: id(A, 4),
          dimensions: 'xym',
          values: { at: shape('', 0, [7, 8, 9]), frame: { m: null } },
        },
        {
          id: id(A, 5),
          dimensions: 'xym',
          values: { at: shape('', 0, [9, 10, 11]), frame: { m: { name: 'step' } } },
        },
        { id: id(A, 6), values: { at: shape('', 0, [-5, -6]), frame: { unit: 's' } } },
        { id: id(A, 7), values: { at: shape('', 0, [-7, -8]), frame: 'none' } },
      ],
    },
    manifest: { coordinateSystem: { system: 'plane' }, namedColumn: { name: 'frame', key: 'm' } },
  },
  {
    name: 'nan-points',
    description:
      'Points of a NaN: alone, among decimal values, and among values written from the first value of their row, each the one NaN of the format (7ff8000000000000)',
    input: {
      parent: '',
      stem: 'V',
      columns: { at: 'shape', line: 'shape' },
      rows: [
        { id: id(A, 1), values: { at: shape('', 0, [Number.NaN, 1.5]) } },
        { id: id(A, 2), values: { at: shape('', 0, [2.5, Number.NaN]) } },
        { id: id(A, 3), values: { at: shape('', 0, [Number.NaN, Number.NaN]) } },
        {
          id: id(A, 4),
          values: {
            line: shape('', 1, [
              [THIRD, 1],
              [THIRD + 0.25, Number.NaN],
              [THIRD + 0.5, 3],
            ]),
          },
        },
        {
          id: id(A, 5),
          values: {
            line: shape('', 1, [
              [THIRD, 1],
              [Number.NaN, 2],
              [THIRD + 0.5, 3],
            ]),
          },
        },
      ],
    },
  },
  {
    name: 'cell-names',
    description:
      'Revisions of cells of the names every object of some languages has (__proto__, constructor, toString), in one of two rows, and in both',
    input: {
      parent: '',
      stem: 'V',
      columns: { a: 'value' },
      rows: [
        {
          id: id(A, 1),
          values: { a: 1 },
          revisions: JSON.parse(
            `{"__proto__": [2, "${A}", 1], "constructor": [3, "${B}", 1], "toString": [4, "${A}", 2]}`,
          ),
        },
        {
          id: id(A, 2),
          values: { a: 2 },
          revisions: JSON.parse(`{"toString": [4, "${A}", 2]}`),
        },
      ],
    },
  },
];

function cachesJson(caches: readonly Cache[]): unknown {
  return caches.map((c) => ({ part: c.part, name: c.name, content: hex(c.content) }));
}

/** The vector of a scenario */
async function vectorOf(s: Scenario): Promise<Record<string, unknown>> {
  const blocks = writeBlocks(s.input);
  const out: Record<string, unknown> = {
    description: s.description,
    input: toJson(s.input),
    blocks: await Promise.all(
      blocks.map(async (b, k) => {
        const caches = s.caches?.(k) ?? [];
        return {
          digest: await digestOf(b.content),
          rows: b.rows,
          partEnds: b.partEnds,
          content: hex(b.content),
          stored: hex(packBlock(b)),
          zstd: hex(packBlock(b, { compressor: zstd })),
          ...(caches.length > 0 && {
            caches: cachesJson(caches),
            withCaches: {
              stored: hex(packBlock(b, { caches })),
              zstd: hex(packBlock(b, { compressor: zstd, caches })),
            },
          }),
        };
      }),
    ),
  };
  // The rows read back, each with its key, its points in the dimensions of its page
  out.rows = toJson(blocks.flatMap((b) => readBlock(b.content).flatMap((g) => readRows(g))));
  if (s.manifest) {
    const { coordinateSystem, namedColumn, extra } = s.manifest;
    const entries = await Promise.all(blocks.map((b) => manifestEntryOf(b, { namedColumn })));
    const content = writeManifest({
      coordinateSystem,
      partition: { type: 'order' },
      blocks: entries,
      ...(extra && { extra }),
    });
    out.manifest = {
      coordinateSystem,
      ...(namedColumn && { namedColumn }),
      ...(extra && { extra }),
      entries: toJson(entries),
      content: hex(content),
      digest: await digestOf(content),
    };
  }
  return out;
}

function withoutZstd(vector: Record<string, unknown>): unknown {
  const v = JSON.parse(JSON.stringify(vector));
  for (const b of v.blocks) {
    delete b.zstd;
    if (b.withCaches) delete b.withCaches.zstd;
  }
  return v;
}

// === Bytes a reader refuses ===

/** The place of `n` rows under no parent that follow the key `V` from row 0 */
const firstPlace =
  (n: number) =>
  (out: ByteSink): void => {
    out.uint(1);
    out.uint(n);
    out.string('');
    out.byte(0);
    out.string('V');
    out.uint(0);
  };

/**
 * A page of `n` rows of the ids `A-1` on, created by what added it, of no deleted row and no
 * revision, of the places `place` writes and of the columns `columns` writes
 */
function rawPage(
  n: number,
  count: number,
  columns: (out: ByteSink) => void,
  place: (out: ByteSink) => void = firstPlace(n),
): Uint8Array {
  const out = new ByteSink();
  out.uint(n);
  out.uint(1);
  out.bytes(originBytes(A));
  for (const v of [1, 1, 1, n]) out.uint(v);
  place(out);
  out.byte(0);
  out.byte(0);
  out.uint(count);
  columns(out);
  out.uint(0);
  out.uint(0);
  return out.finish();
}

function rawBlock(
  n: number,
  count: number,
  columns: (out: ByteSink) => void,
  place?: (out: ByteSink) => void,
): Uint8Array {
  return blockFromPages([rawPage(n, count, columns, place)], [n]).content;
}

/** A page of `n` rows of no column, of the places given: the rows, the parent, the stem and `first` */
function placesPage(
  n: number,
  places: readonly (readonly [rows: number, parent: string, stem: string, first: number])[],
): Uint8Array {
  return rawPage(
    n,
    0,
    () => {},
    (out) => {
      out.uint(places.length);
      for (const [rows, parent, stem, first] of places) {
        out.uint(rows);
        out.string(parent);
        out.byte(0);
        out.string(stem);
        out.uint(first);
      }
    },
  );
}

/** A block of `n` rows of no column, of the place of the form of the keys and what follows it */
function placeBlock(n: number, form: number, rest: (out: ByteSink) => void): Uint8Array {
  return rawBlock(
    n,
    0,
    () => {},
    (out) => {
      out.uint(1);
      out.uint(n);
      out.string('');
      out.byte(form);
      out.string('V');
      rest(out);
    },
  );
}

/** A shape column of one row of one point of a form without a name, of `points` */
function onePoint(name: string, points: (out: ByteSink) => void) {
  return (out: ByteSink): void => {
    out.string(name);
    out.byte(0);
    out.byte(0);
    out.uint(1);
    out.string('');
    out.byte(0);
    out.byte(1);
    points(out);
  };
}

const floats = (values: number[]): Uint8Array => {
  const x = new XorSink();
  for (const v of values) x.put(v);
  return x.finish();
};

/** The one float64 of the bits given, as a run of floats holds it, whatever its bits */
function rawFloat(bits: bigint): Uint8Array {
  const all = bits.toString(2).padStart(64, '0');
  const lead = Math.min(all.indexOf('1'), 31);
  const last = all.lastIndexOf('1');
  const head = lead.toString(2).padStart(5, '0') + (last - lead).toString(2).padStart(6, '0');
  const text = `11${head}${all.slice(lead, last + 1)}`;
  return Uint8Array.from(text.match(/.{1,8}/g) as string[], (b) =>
    Number.parseInt(b.padEnd(8, '0'), 2),
  );
}

/** A NaN of other bits than those of the format */
const OTHER_NAN = 0x7ff8000000000001n;

/** The bytes of a run of `int` */
const integers = (values: readonly number[]): Uint8Array => {
  const out = new ByteSink();
  for (const v of values) out.int(v);
  return out.finish();
};
/** A point (1, 2) at the shared scale 0 */
const sharedPoint = (out: ByteSink): void => {
  out.int(0);
  out.byte(1);
  for (const v of [1, 2]) {
    const d = new ByteSink();
    d.int(v);
    out.run(d.finish());
  }
  out.run(floats([]));
  out.run(floats([]));
};

/**
 * A block of `n` rows of the origin A: its ids (`n` from A-1 when not given), its columns (none
 * when not given, `count` of them) and the revisions of its cells (none when not given)
 */
function freeBlock(
  n: number,
  ids?: (out: ByteSink) => void,
  columns?: (out: ByteSink) => void,
  revisions?: (out: ByteSink) => void,
  count = 0,
  origins: readonly string[] = [A],
): Uint8Array {
  const out = new ByteSink();
  out.uint(n);
  out.uint(origins.length);
  for (const origin of origins) out.bytes(originBytes(origin));
  if (ids) ids(out);
  else for (const v of [1, 1, 1, n]) out.uint(v);
  firstPlace(n)(out);
  out.byte(0);
  out.byte(0);
  out.uint(count);
  columns?.(out);
  if (revisions) revisions(out);
  else {
    out.uint(0);
    out.uint(0);
  }
  return blockFromPages([out.finish()], [n]).content;
}

/** A block of one row of a line of two points, of `points` */
function lineBlock(points: (out: ByteSink) => void): Uint8Array {
  return freeBlock(
    1,
    undefined,
    (out) => {
      out.string('a');
      out.byte(0);
      out.byte(0);
      out.uint(1);
      out.string('');
      out.byte(1);
      out.byte(1);
      const level = new ByteSink();
      level.uint(2);
      out.run(level.finish());
      points(out);
    },
    undefined,
    1,
  );
}

/** What a key of a struct column holds: the entries of the rows given (each row when omitted) */
interface RawKey {
  readonly name: string;
  readonly tags: readonly number[];
  /** The rows of the entries of a sparse column */
  readonly rows?: readonly number[];
  readonly integers?: readonly number[];
  readonly floats?: Uint8Array;
  readonly entries?: readonly number[];
  readonly dictionary?: readonly Uint8Array[];
}

/** A struct column `a` of the keys given */
const struct =
  (...keys: readonly RawKey[]) =>
  (out: ByteSink): void => {
    out.string('a');
    out.byte(3);
    out.uint(keys.length);
    for (const key of keys) {
      out.string(key.name);
      out.byte(key.rows ? 1 : 0);
      if (key.rows) {
        out.uint(key.rows.length);
        key.rows.forEach((row, k) => {
          out.uint(k === 0 ? row : row - (key.rows as readonly number[])[k - 1] - 1);
        });
      }
      out.bytes(Uint8Array.from(key.tags));
      out.run(integers(key.integers ?? []));
      out.run(key.floats ?? floats([]));
      const refs = new ByteSink();
      for (const v of key.entries ?? []) refs.uint(v);
      out.run(refs.finish());
      out.uint(key.dictionary?.length ?? 0);
      for (const v of key.dictionary ?? []) out.run(v);
    }
  };

/** A value column `a` whose every row holds the value of the bytes given */
const wholeValue =
  (bytes: Uint8Array) =>
  (out: ByteSink): void => {
    out.string('a');
    out.byte(2);
    out.byte(0);
    out.uint(1);
    out.run(bytes);
  };

/**
 * A dimension of no scale whose one row of two points, 1/3 and 1/3 + 0.25, is written from its
 * first value at 2 digits (k 25, the residual 0), or as `bad` says
 */
function firstValues(
  out: ByteSink,
  bad: {
    bits?: number;
    mark?: number;
    digits?: number;
    step?: number;
    residual?: number;
    scaled?: boolean;
    first?: Uint8Array;
  } = {},
): void {
  // A dimension of the scale 0, its row decimal at it, writes its scale and decimals before
  if (!bad.scaled) out.int(-1);
  out.byte(bad.mark ?? 1);
  out.byte(bad.bits ?? 1);
  const digits = new ByteSink();
  digits.uint(bad.digits ?? 2);
  out.run(digits.finish());
  out.run(bad.first ?? floats([THIRD]));
  const k = new ByteSink();
  k.int(bad.step ?? 25);
  out.run(k.finish());
  const residual = new ByteSink();
  residual.int(bad.residual ?? 0);
  out.run(residual.finish());
  out.run(floats([]));
}

/** The building of GUIDE.md: its rows, its columns and its block */
const BUILDING: VectorInput = {
  parent: '0000000000000-1',
  stem: 'V',
  columns: { geometry: 'shape', fid: 'value', properties: 'struct' },
  rows: [
    {
      id: id(A, 1),
      values: {
        geometry: shape('Polygon', 2, [
          [
            [139.7671, 35.6812],
            [139.7675, 35.6812],
            [139.7675, 35.6815],
            [139.7671, 35.6815],
            [139.7671, 35.6812],
          ],
        ]),
        fid: 'b1',
        properties: { name: 'Building 1', height: 12.5 },
      },
    },
  ],
};

/** The object of the manifest of the building, as `change` makes it */
function buildingManifest(change: (manifest: Record<string, unknown>) => void): Uint8Array {
  const content = writeBlocks(BUILDING)[0].content;
  const manifest: Record<string, unknown> = {
    tabane: 1,
    coordinateSystem: { system: 'OGC:CRS84' },
    partition: { type: 'order' },
    blocks: [
      {
        digest: sha256Hex(content),
        rowCount: 1,
        contentBytes: content.length,
        extent: [
          [139.7671, 139.7675],
          [35.6812, 35.6815],
        ],
        ids: [[A, 1, 1, 1]],
        keyRange: { parents: ['0000000000000-1'], first: 'V1111', last: 'V1111' },
      },
    ],
  };
  change(manifest);
  const bytes = encodeCanonicalValue(manifest);
  const out = new Uint8Array(MANIFEST_MAGIC.length + bytes.length);
  out.set(MANIFEST_MAGIC);
  out.set(bytes, MANIFEST_MAGIC.length);
  return out;
}

/** The entry of the block of the building in a manifest */
function entryOf(manifest: Record<string, unknown>): Record<string, unknown> {
  return (manifest.blocks as Record<string, unknown>[])[0];
}

const INVALID_BLOCKS: { description: string; content: Uint8Array }[] = [
  {
    description: 'a column of a type the reader does not know (4)',
    content: rawBlock(1, 1, (out) => {
      out.string('a');
      out.byte(4);
    }),
  },
  {
    description: 'a flag column of no bit set',
    content: rawBlock(3, 1, (out) => {
      out.string('a');
      out.byte(1);
      out.byte(0);
    }),
  },
  {
    description: 'a flag column of a bit set past the rows',
    content: rawBlock(3, 1, (out) => {
      out.string('a');
      out.byte(1);
      out.byte(0x09);
    }),
  },
  {
    description: 'deleted rows of no bit set',
    content: (() => {
      const out = new ByteSink();
      out.uint(1);
      out.uint(1);
      out.bytes(originBytes(A));
      for (const v of [1, 1, 1, 1]) out.uint(v);
      firstPlace(1)(out);
      out.byte(0);
      out.byte(1);
      out.byte(0);
      for (const v of [0, 0, 0]) out.uint(v);
      return blockFromPages([out.finish()], [1]).content;
    })(),
  },
  {
    description: 'the form 1 of a value column of one value every row holds',
    content: rawBlock(2, 1, (out) => {
      out.string('a');
      out.byte(2);
      out.byte(1);
      out.uint(1);
      out.run(encodeCanonicalValue(null));
      out.uint(1);
      out.uint(1);
    }),
  },
  {
    description: 'the form 0 of a value column of two values',
    content: rawBlock(2, 1, (out) => {
      out.string('a');
      out.byte(2);
      out.byte(0);
      out.uint(2);
      out.run(encodeCanonicalValue(null));
      out.run(encodeCanonicalValue(true));
    }),
  },
  {
    description: 'the values of a value column out of the order of their first row',
    content: rawBlock(2, 1, (out) => {
      out.string('a');
      out.byte(2);
      out.byte(1);
      out.uint(2);
      out.run(encodeCanonicalValue(null));
      out.run(encodeCanonicalValue(true));
      out.uint(2);
      out.uint(1);
    }),
  },
  {
    description: 'a struct column of no key',
    content: rawBlock(1, 1, (out) => {
      out.string('a');
      out.byte(3);
      out.uint(0);
    }),
  },
  {
    description: 'columns out of the order of their names',
    content: rawBlock(1, 2, (out) => {
      for (const name of ['b', 'a']) {
        out.string(name);
        out.byte(1);
        out.byte(1);
      }
    }),
  },
  {
    description: 'a column of a name twice',
    content: rawBlock(1, 2, (out) => {
      for (const name of ['a', 'a']) {
        out.string(name);
        out.byte(1);
        out.byte(1);
      }
    }),
  },
  {
    description: 'a row of a shape in two shape columns',
    content: rawBlock(1, 2, (out) => {
      onePoint('a', sharedPoint)(out);
      onePoint('b', sharedPoint)(out);
    }),
  },
  {
    description: 'two shape columns of a page of other dimensions (xy and xyz)',
    content: rawBlock(2, 2, (out) => {
      // A column of xy of the row 0 and one of xyz of the row 1, each one point at the scale 0
      for (const [name, dims, forms] of [
        ['a', 0, [1, 0]],
        ['b', 1, [0, 1]],
      ] as const) {
        out.string(name);
        out.byte(0);
        out.byte(dims);
        out.uint(1);
        out.string('');
        out.byte(0);
        out.bytes(Uint8Array.from(forms));
        out.int(0);
        out.byte(1);
        for (let d = 0; d < 2 + dims; d++) {
          const k = new ByteSink();
          k.int(d + 1);
          out.run(k.finish());
        }
        for (let d = 0; d < 2 + dims; d++) out.run(floats([]));
      }
    }),
  },
  {
    description: 'a form of shapes of the depth 4',
    content: rawBlock(1, 1, (out) => {
      out.string('a');
      out.byte(0);
      out.byte(0);
      out.uint(1);
      out.string('');
      out.byte(4);
      out.byte(1);
    }),
  },
  {
    description: 'the forms of a shape column out of the order of their first row',
    content: rawBlock(2, 1, (out) => {
      out.string('a');
      out.byte(0);
      out.byte(0);
      out.uint(2);
      out.string('p');
      out.byte(0);
      out.string('q');
      out.byte(0);
      out.byte(2);
      out.byte(1);
      sharedPoint(out);
      sharedPoint(out);
    }),
  },
  {
    description: 'a row of a form of shapes past the forms of its column',
    content: rawBlock(2, 1, (out) => {
      out.string('a');
      out.byte(0);
      out.byte(0);
      out.uint(1);
      out.string('p');
      out.byte(0);
      out.byte(1);
      out.byte(2);
      sharedPoint(out);
      sharedPoint(out);
    }),
  },
  {
    description: 'a scale of each dimension where every dimension has the same scale and bits',
    content: rawBlock(
      1,
      1,
      onePoint('a', (out) => {
        out.int(-2);
        for (const v of [1, 2]) {
          out.int(0);
          out.byte(1);
          const d = new ByteSink();
          d.int(v);
          out.run(d.finish());
          out.run(floats([]));
        }
      }),
    ),
  },
  {
    description: 'a scale of each dimension of no dimension decimal',
    content: rawBlock(
      1,
      1,
      onePoint('a', (out) => {
        out.int(-2);
        for (const v of [0.1, 0.2]) {
          out.int(-1);
          out.run(floats([v]));
        }
      }),
    ),
  },
  {
    description: 'a form of the keys the reader does not know (2)',
    content: placeBlock(1, 2, (out) => out.uint(0)),
  },
  {
    description: 'the key of each row of rows that follow each other',
    content: placeBlock(2, 1, (out) => {
      out.uint(4);
      out.uint(5);
    }),
  },
  {
    description: 'a row of the empty key',
    content: placeBlock(1, 1, (out) => {
      out.uint(0);
      out.string('');
    }),
  },
  {
    description: 'a key of its own that the stem and a number give',
    content: placeBlock(1, 1, (out) => {
      out.uint(0);
      out.string('V18');
    }),
  },
  {
    description: 'rows that follow each other past the number 2^53 - 2',
    content: placeBlock(2, 0, (out) => out.uint(LARGEST)),
  },
  {
    description: 'a page of no place',
    content: blockFromPages([placesPage(1, [])], [1]).content,
  },
  {
    description: 'a page without the number of its places',
    content: rawBlock(
      1,
      0,
      () => {},
      (out) => {
        out.string('');
        out.byte(0);
        out.string('V');
        out.uint(0);
      },
    ),
  },
  {
    description: 'a place of no row',
    content: blockFromPages(
      [
        placesPage(1, [
          [0, 'a', 'V', 0],
          [1, 'b', 'V', 0],
        ]),
      ],
      [1],
    ).content,
  },
  {
    description: 'places of fewer rows than the page',
    content: blockFromPages(
      [
        placesPage(3, [
          [1, 'a', 'V', 0],
          [1, 'b', 'V', 0],
        ]),
      ],
      [3],
    ).content,
  },
  {
    description: 'places of more rows than the page',
    content: blockFromPages(
      [
        placesPage(2, [
          [1, 'a', 'V', 0],
          [2, 'b', 'V', 0],
        ]),
      ],
      [2],
    ).content,
  },
  {
    description: 'two places of one parent that follow each other',
    content: blockFromPages(
      [
        placesPage(2, [
          [1, 'a', 'V', 0],
          [1, 'a', 'V', 1],
        ]),
      ],
      [2],
    ).content,
  },
  {
    description: 'two places of one parent with another between them',
    content: blockFromPages(
      [
        placesPage(3, [
          [1, 'a', 'V', 0],
          [1, 'b', 'V', 0],
          [1, 'a', 'V', 1],
        ]),
      ],
      [3],
    ).content,
  },
  {
    description: 'places of two stems',
    content: blockFromPages(
      [
        placesPage(2, [
          [1, 'a', 'V', 0],
          [1, 'b', 'W', 0],
        ]),
      ],
      [2],
    ).content,
  },
  {
    description: 'the key of each row of rows that follow each other, in the second place',
    content: rawBlock(
      3,
      0,
      () => {},
      (out) => {
        out.uint(2);
        out.uint(1);
        out.string('a');
        out.byte(0);
        out.string('V');
        out.uint(0);
        out.uint(2);
        out.string('b');
        out.byte(1);
        out.string('V');
        out.uint(4);
        out.uint(5);
      },
    ),
  },
  {
    description: 'rows of a parent in two pages with rows of another parent between them',
    content: blockFromPages(
      [
        placesPage(2, [
          [1, 'a', 'V', 0],
          [1, 'b', 'V', 0],
        ]),
        placesPage(1, [[1, 'a', 'V', 1]]),
      ],
      [2, 1],
    ).content,
  },
  {
    description: 'pages of two stems',
    content: blockFromPages(
      [placesPage(1, [[1, 'a', 'V', 0]]), placesPage(1, [[1, 'b', 'W', 0]])],
      [1, 1],
    ).content,
  },
  {
    description: 'a text id that is the text of a numbered id',
    content: freeBlock(1, (out) => {
      out.uint(1);
      out.uint(0);
      out.string(id(A, 1));
    }),
  },
  {
    description: 'a run of numbered ids past the number 2^53 - 1',
    content: freeBlock(6, (out) => {
      for (const v of [1, 1, Number.MAX_SAFE_INTEGER - 4, 6]) out.uint(v);
    }),
  },
  {
    description: 'an empty text id',
    content: freeBlock(1, (out) => {
      out.uint(1);
      out.uint(0);
      out.string('');
    }),
  },
  {
    description:
      'a run of numbered ids that goes on the run before it (of the same origin, its first number the number after the last of that run)',
    content: freeBlock(3, (out) => {
      out.uint(2);
      for (const v of [1, 1, 1, 1, 2, 2]) out.uint(v);
    }),
  },
  {
    description: 'a run of what created the rows of the revision of the run before it',
    content: (() => {
      const out = new ByteSink();
      out.uint(2);
      out.uint(1);
      out.bytes(originBytes(A));
      for (const v of [1, 1, 1, 2]) out.uint(v);
      firstPlace(2)(out);
      // Two runs of one row each, both of the revision [1, A, 1]
      out.byte(1);
      out.uint(2);
      for (const v of [1, 0, 1, 1, 1, 0, 1, 1]) out.uint(v);
      out.byte(0);
      for (const v of [0, 0, 0]) out.uint(v);
      return blockFromPages([out.finish()], [2]).content;
    })(),
  },
  {
    description: 'a run of revisions past the rows',
    content: freeBlock(2, undefined, undefined, (out) => {
      out.uint(1);
      out.string('a');
      out.uint(1);
      for (const v of [0, 2, 0, 1, 0, 1]) out.uint(v);
    }),
  },
  {
    description: 'a revision that goes on the run of its cell before it',
    content: freeBlock(3, undefined, undefined, (out) => {
      out.uint(1);
      out.string('a');
      out.uint(2);
      for (const v of [0, 0, 0, 1, 0, 1, 1, 0, 0, 1, 0, 1]) out.uint(v);
    }),
  },
  {
    description: 'two revisions of a cell of a row',
    content: freeBlock(3, undefined, undefined, (out) => {
      out.uint(1);
      out.string('a');
      out.uint(2);
      for (const v of [0, 1, 0, 1, 0, 1, 1, 0, 0, 2, 0, 1]) out.uint(v);
    }),
  },
  {
    description: 'revisions of a row out of the order of their names',
    content: freeBlock(1, undefined, undefined, (out) => {
      out.uint(2);
      out.string('a');
      out.string('b');
      out.uint(2);
      for (const v of [0, 0, 1, 1, 0, 1, 0, 0, 0, 1, 0, 1]) out.uint(v);
    }),
  },
  {
    description: 'the points of a form from their first values of no row written so',
    content: lineBlock((out) => {
      out.int(-3);
      for (let d = 0; d < 2; d++) {
        out.int(-1);
        out.byte(0);
        out.run(floats([THIRD + d, THIRD + d + 0.25]));
      }
    }),
  },
  {
    description: 'rows from their first values of no bit set',
    content: lineBlock((out) => {
      out.int(-3);
      firstValues(out, { bits: 0 });
      firstValues(out);
    }),
  },
  {
    description: 'a form of the rows from their first values the reader does not know (2)',
    content: lineBlock((out) => {
      out.int(-3);
      firstValues(out, { mark: 2 });
      firstValues(out);
    }),
  },
  {
    description: 'a row decimal at the scale and written from its first values',
    content: lineBlock((out) => {
      out.int(-3);
      out.int(0);
      out.byte(1);
      const k = new ByteSink();
      k.int(1);
      k.int(1);
      out.run(k.finish());
      firstValues(out, { scaled: true });
      firstValues(out);
    }),
  },
  ...(
    [
      ['above 2^51', 1],
      ['below -2^51', -1],
    ] as const
  ).flatMap(([past, sign]) => [
    {
      description: `the integers of decimal values ${past}`,
      content: lineBlock((out) => {
        out.int(0);
        out.byte(1);
        out.run(integers([sign * 2 ** 51, sign]));
        out.run(integers([0, 0]));
        out.run(floats([]));
        out.run(floats([]));
      }),
    },
    {
      description: `the integers of decimal values ${past}, beside a dimension written from its first values`,
      content: lineBlock((out) => {
        out.int(-3);
        out.int(0);
        out.byte(1);
        out.run(integers([sign * 2 ** 51, sign]));
        out.byte(0);
        out.run(floats([]));
        firstValues(out);
      }),
    },
    {
      description: `a step from a first value ${past}`,
      content: lineBlock((out) => {
        out.int(-3);
        firstValues(out, { step: sign * (2 ** 51 + 1) });
        firstValues(out);
      }),
    },
  ]),
  {
    description: 'digits above 13',
    content: lineBlock((out) => {
      out.int(-3);
      firstValues(out, { digits: 14 });
      firstValues(out);
    }),
  },
  {
    description: 'a residual above 63',
    content: lineBlock((out) => {
      out.int(-3);
      firstValues(out, { residual: 64 });
      firstValues(out);
    }),
  },
  {
    description: 'a row written from its first values of no value but the first of its list',
    content: freeBlock(
      1,
      undefined,
      (out) => {
        out.string('a');
        out.byte(0);
        out.byte(0);
        out.uint(1);
        out.string('');
        out.byte(0);
        out.byte(1);
        out.int(-3);
        for (let d = 0; d < 2; d++) {
          out.int(-1);
          out.byte(1);
          out.byte(1);
          const digits = new ByteSink();
          digits.uint(0);
          out.run(digits.finish());
          out.run(floats([THIRD + d]));
          out.run(new Uint8Array(0));
          out.run(new Uint8Array(0));
          out.run(floats([]));
        }
      },
      undefined,
      1,
    ),
  },
  {
    description: 'a block of another version (2)',
    content: (() => {
      const content = writeBlocks(BUILDING)[0].content.slice();
      content[4] = 2;
      return content;
    })(),
  },
  {
    description: 'a point of a NaN of other bits (7ff8000000000001)',
    content: rawBlock(
      1,
      1,
      onePoint('a', (out) => {
        out.int(-1);
        out.run(rawFloat(OTHER_NAN));
        out.run(floats([1]));
      }),
    ),
  },
  {
    description: 'a point of a NaN of the sign bit (fff8000000000000)',
    content: rawBlock(
      1,
      1,
      onePoint('a', (out) => {
        out.int(-1);
        out.run(rawFloat(0xfff8000000000000n));
        out.run(floats([1]));
      }),
    ),
  },
  {
    description: 'a first value of a NaN of other bits',
    content: lineBlock((out) => {
      out.int(-3);
      firstValues(out, { first: rawFloat(OTHER_NAN) });
      firstValues(out);
    }),
  },
  {
    description: 'a value made from a first value that is not finite',
    content: lineBlock((out) => {
      out.int(-3);
      firstValues(out, { first: floats([Number.POSITIVE_INFINITY]) });
      firstValues(out);
    }),
  },
  {
    description: 'a value of a struct column of a NaN of other bits',
    content: rawBlock(1, 1, struct({ name: 'k', tags: [4], floats: rawFloat(OTHER_NAN) })),
  },
  {
    description: 'an origin twice',
    content: freeBlock(
      2,
      (out) => {
        out.uint(2);
        for (const v of [1, 1, 1, 2, 5, 1]) out.uint(v);
      },
      undefined,
      undefined,
      0,
      [A, A],
    ),
  },
  {
    description: 'origins out of the order they are named in',
    content: freeBlock(
      2,
      (out) => {
        out.uint(2);
        for (const v of [2, 1, 1, 1, 1, 1]) out.uint(v);
      },
      undefined,
      undefined,
      0,
      [A, B],
    ),
  },
  {
    description: 'an origin nothing names',
    content: freeBlock(1, undefined, undefined, undefined, 0, [A, B]),
  },
  {
    description: 'the keys of a struct column out of their order',
    content: rawBlock(1, 1, struct({ name: 'l', tags: [1] }, { name: 'k', tags: [1] })),
  },
  {
    description: 'a key of a struct column twice',
    content: rawBlock(
      1,
      1,
      struct({ name: 'k', tags: [7], integers: [1] }, { name: 'k', tags: [7], integers: [2] }),
    ),
  },
  {
    description: 'a key of a struct column no row holds',
    content: rawBlock(1, 1, struct({ name: 'k', tags: [0] })),
  },
  {
    description: 'a sparse key of a struct column no row holds',
    content: rawBlock(1, 1, struct({ name: 'k', rows: [], tags: [] })),
  },
  {
    description: 'a dense key of a struct column fewer than half of the rows hold',
    content: rawBlock(3, 1, struct({ name: 'k', tags: [1, 0, 0] })),
  },
  {
    description: 'a sparse key of a struct column half of the rows hold',
    content: rawBlock(2, 1, struct({ name: 'k', rows: [0], tags: [1] })),
  },
  {
    description: 'the dictionary of a key out of the order of its entries',
    content: rawBlock(
      2,
      1,
      struct({
        name: 'k',
        tags: [5, 5],
        entries: [1, 0],
        dictionary: [Uint8Array.of(0x61), Uint8Array.of(0x62)],
      }),
    ),
  },
  {
    description: 'an entry of the dictionary of a key nothing names',
    content: rawBlock(
      1,
      1,
      struct({
        name: 'k',
        tags: [5],
        entries: [0],
        dictionary: [Uint8Array.of(0x61), Uint8Array.of(0x62)],
      }),
    ),
  },
  {
    description: 'a safe integer under the tag of a float',
    content: rawBlock(1, 1, struct({ name: 'k', tags: [4], floats: floats([1]) })),
  },
  {
    description: 'a string under the tag of an array or an object',
    content: rawBlock(
      1,
      1,
      struct({ name: 'k', tags: [6], entries: [0], dictionary: [fromHex('050161')] }),
    ),
  },
  {
    description: 'an array under the tag of a value of another kind',
    content: rawBlock(
      1,
      1,
      struct({ name: 'k', tags: [8], entries: [0], dictionary: [fromHex('0600')] }),
    ),
  },
  {
    description: 'no byte under the tag of an array or an object',
    content: rawBlock(
      1,
      1,
      struct({ name: 'k', tags: [6], entries: [0], dictionary: [new Uint8Array(0)] }),
    ),
  },
  {
    description: 'the names of the cells of the revisions out of their order',
    content: freeBlock(2, undefined, undefined, (out) => {
      out.uint(2);
      out.string('b');
      out.string('a');
      out.uint(2);
      for (const v of [0, 0, 0, 1, 0, 1, 1, 0, 1, 1, 0, 1]) out.uint(v);
    }),
  },
  {
    description: 'the name of a cell of the revisions twice',
    content: freeBlock(2, undefined, undefined, (out) => {
      out.uint(2);
      out.string('a');
      out.string('a');
      out.uint(2);
      for (const v of [0, 0, 0, 1, 0, 1, 1, 0, 1, 2, 0, 1]) out.uint(v);
    }),
  },
  {
    description: 'the name of a cell no revision is of',
    content: freeBlock(1, undefined, undefined, (out) => {
      out.uint(2);
      out.string('a');
      out.string('b');
      out.uint(1);
      for (const v of [0, 0, 0, 1, 0, 1]) out.uint(v);
    }),
  },
];

/**
 * Blocks a reader may open, as it does not read their values then, and refuses at the latest when
 * it reads their rows
 */
const INVALID_VALUES: { description: string; content: Uint8Array }[] = [
  {
    description: 'a string of a struct column that is not UTF-8',
    content: rawBlock(
      1,
      1,
      struct({ name: 'k', tags: [5], entries: [0], dictionary: [Uint8Array.of(0xff)] }),
    ),
  },
  {
    description: 'a nested value of a struct column with a string that is not UTF-8',
    content: rawBlock(
      1,
      1,
      struct({ name: 'k', tags: [6], entries: [0], dictionary: [fromHex('06010501ff')] }),
    ),
  },
  {
    description: 'a value of another kind of a struct column out of its range (a time of a day)',
    content: rawBlock(
      1,
      1,
      struct({ name: 'k', tags: [8], entries: [0], dictionary: [fromHex('0d8080bc8ac9d213')] }),
    ),
  },
  {
    description: 'a value column of a string that is not UTF-8',
    content: rawBlock(1, 1, wholeValue(fromHex('0501ff'))),
  },
  {
    description: 'a value column of an object of a key that is not UTF-8',
    content: rawBlock(1, 1, wholeValue(fromHex('070101ff00'))),
  },
  {
    description: 'a value column of a NaN of other bits',
    content: rawBlock(1, 1, wholeValue(fromHex('047ff8000000000001'))),
  },
  {
    description: 'a value column of a kind the reader does not know',
    content: rawBlock(1, 1, wholeValue(fromHex('10'))),
  },
  {
    description: 'a value column of an array of more items than its bytes',
    content: rawBlock(1, 1, wholeValue(fromHex('06ffffffffffffff0f'))),
  },
];

const INVALID_MANIFESTS: { description: string; content: Uint8Array }[] = [
  {
    description: 'a manifest of another version (`tabane` 2)',
    content: buildingManifest((m) => {
      m.tabane = 2;
    }),
  },
  {
    description: 'a manifest of a member the specification does not name (`created`)',
    content: buildingManifest((m) => {
      m.created = '2026-11-14';
    }),
  },
  {
    description: 'an entry of a member the specification does not name (`bytes`)',
    content: buildingManifest((m) => {
      entryOf(m).bytes = entryOf(m).contentBytes;
    }),
  },
  {
    description: 'a partition of a member the specification does not name (`cells`)',
    content: buildingManifest((m) => {
      m.partition = { type: 'order', cells: 4 };
    }),
  },
  {
    description: 'a partition of a type the reader does not know (`cells`)',
    content: buildingManifest((m) => {
      m.partition = { type: 'cells' };
    }),
  },
  {
    description: '`coordinateSystem` of a member the specification does not name (`dimensions`)',
    content: buildingManifest((m) => {
      m.coordinateSystem = { system: 'OGC:CRS84', dimensions: 'xy' };
    }),
  },
  {
    description: 'an item of `extents` of a member the specification does not name (`box`)',
    content: buildingManifest((m) => {
      entryOf(m).extents = [{ value: 'ground', extent: null, box: null }];
    }),
  },
  {
    description: 'a `keyRange` of a member the specification does not name (`count`)',
    content: buildingManifest((m) => {
      entryOf(m).keyRange = {
        parents: ['0000000000000-1'],
        first: 'V1111',
        last: 'V1111',
        count: 1,
      };
    }),
  },
  {
    description: 'a `keyRange` of `parent` in place of `parents`',
    content: buildingManifest((m) => {
      entryOf(m).keyRange = { parent: '0000000000000-1', first: 'V1111', last: 'V1111' };
    }),
  },
  {
    description: 'a `keyRange` of no parent',
    content: buildingManifest((m) => {
      entryOf(m).keyRange = { parents: [], first: 'V1111', last: 'V1111' };
    }),
  },
  {
    description: 'a `keyRange` of a parent that is not a string',
    content: buildingManifest((m) => {
      entryOf(m).keyRange = { parents: [null], first: 'V1111', last: 'V1111' };
    }),
  },
  {
    description: 'a `keyRange` of a parent twice',
    content: buildingManifest((m) => {
      entryOf(m).keyRange = { parents: ['a', 'b', 'a'], first: 'V1111', last: 'V1111' };
    }),
  },
  {
    description: 'a version that is an object of toString and valueOf',
    content: buildingManifest((manifest) => {
      manifest.tabane = { toString: 1, valueOf: 1 };
    }),
  },
  {
    description: 'a partition of a type that is an object of toString and valueOf',
    content: buildingManifest((manifest) => {
      manifest.partition = { type: { toString: 1, valueOf: 1 } };
    }),
  },
];

/** Inputs of rows every writer refuses */
const INVALID_INPUTS: { description: string; input: VectorInput }[] = [
  {
    description: 'a point of three values of a row of xy',
    input: {
      parent: '',
      stem: 'V',
      columns: { at: 'shape' },
      rows: [{ id: id(A, 1), values: { at: shape('', 0, [1, 2, 3]) } }],
    },
  },
  {
    description: 'a point of two values of a row of xyz, beside a point of three',
    input: {
      parent: '',
      stem: 'V',
      columns: { at: 'shape' },
      rows: [
        {
          id: id(A, 1),
          dimensions: 'xyz',
          values: {
            at: shape('', 1, [
              [1, 2, 3],
              [4, 5],
            ]),
          },
        },
      ],
    },
  },
  {
    description: 'a point of four values of a row of xym',
    input: {
      parent: '',
      stem: 'V',
      columns: { at: 'shape' },
      rows: [{ id: id(A, 1), dimensions: 'xym', values: { at: shape('', 0, [1, 2, 3, 4]) } }],
    },
  },
  {
    description: 'rows of a parent that do not follow each other, over two blocks',
    input: {
      parent: '',
      stem: 'V',
      columns: {},
      targetRows: 1,
      targetBytes: 1,
      rows: ['a', 'b', 'a'].map((parent, i) => ({ id: id(A, i + 1), parent, key: `k${i}` })),
    },
  },
  {
    description:
      'a row without a key of its own in rows of two parents, each of a block of its own',
    input: {
      parent: 'L',
      stem: 'V',
      columns: {},
      targetRows: 1,
      targetBytes: 1,
      rows: [{ id: id(A, 1) }, { id: id(A, 2), parent: 'M', key: 'V11' }],
    },
  },
  {
    description: 'a stem with a lone surrogate',
    input: { parent: '', stem: 'V\ud800', columns: {}, rows: [{ id: id(A, 1) }] },
  },
  {
    description: 'a string of a struct column with a lone surrogate',
    input: {
      parent: '',
      stem: 'V',
      columns: { a: 'struct' },
      rows: [{ id: id(A, 1), values: { a: { k: 'a\ud800' } } }],
    },
  },
  {
    description: 'revisions of cells of names with a lone surrogate',
    input: {
      parent: '',
      stem: 'V',
      columns: {},
      rows: [
        {
          id: id(A, 1),
          revisions: { 'a\ud800': [1, A, 1], 'a\ud801': [2, A, 1] },
        },
      ],
    },
  },
  ...[-1, 2 ** 20 + 1].map((targetRows) => ({
    description: `a page of at most ${targetRows} rows`,
    input: { parent: '', stem: 'V', columns: {}, targetRows, rows: [{ id: id(A, 1) }] },
  })),
];

/** A block of two pages of a point each, and its parts */
function twoPages(): { content: Uint8Array; partEnds: readonly number[] } {
  return writeBlocks({
    parent: '',
    stem: 'V',
    columns: { at: 'shape' },
    targetRows: 1,
    rows: [1, 2].map((n) => ({ id: id(A, n), values: { at: shape('', 0, [n, n]) } })),
  })[0];
}

/**
 * A file of stored parts cut at `ends`, and of caches `[part, name, bytes]` in the order given,
 * the stored bytes of each after its part
 */
function rawFile(
  content: Uint8Array,
  ends: readonly number[],
  caches: readonly (readonly [number, string, Uint8Array])[],
  tail: readonly number[] = [],
): Uint8Array {
  const out = new ByteSink();
  out.bytes(FILE_MAGIC);
  const cuts = [...ends, content.length];
  out.uint(cuts.length);
  let start = 0;
  for (const end of cuts) {
    out.byte(0);
    out.uint(end - start);
    out.uint(end - start);
    start = end;
  }
  out.uint(caches.length);
  for (const [part, name, bytes] of caches) {
    out.uint(part);
    out.string(name);
    out.byte(0);
    out.uint(bytes.length);
    out.uint(bytes.length);
  }
  start = 0;
  cuts.forEach((end, p) => {
    out.bytes(content.subarray(start, end));
    for (const [part, , bytes] of caches) if (part === p) out.bytes(bytes);
    start = end;
  });
  out.bytes(Uint8Array.from(tail));
  return out.finish();
}

const INVALID_FILES: { description: string; file: Uint8Array }[] = (() => {
  const b = twoPages();
  const ends = b.partEnds.slice(0, -1);
  const one = Uint8Array.of(1);
  return [
    {
      description: 'a cache after the head of a block',
      file: rawFile(b.content, ends, [[0, 'a', one]]),
    },
    {
      description: 'a cache after a part past the parts',
      file: rawFile(b.content, ends, [[3, 'a', one]]),
    },
    {
      description: 'caches of a part out of the order of their names',
      file: rawFile(b.content, ends, [
        [1, 'b', one],
        [1, 'a', one],
      ]),
    },
    {
      description: 'caches out of the order of their parts',
      file: rawFile(b.content, ends, [
        [2, 'a', one],
        [1, 'a', one],
      ]),
    },
    {
      description: 'a name of two caches of a part',
      file: rawFile(b.content, ends, [
        [1, 'a', one],
        [1, 'a', one],
      ]),
    },
    { description: 'a cache of no name', file: rawFile(b.content, ends, [[1, '', one]]) },
    {
      description: 'a byte left after the stored bytes of the parts and the caches',
      file: rawFile(b.content, ends, [[1, 'a', one]], [0]),
    },
    {
      description: 'stored bytes that end before the last cache',
      file: rawFile(b.content, ends, [[2, 'a', one]]).subarray(0, -1),
    },
    {
      description:
        'a file of a block of rows of a parent in two pages, another parent between them',
      file: (() => {
        const apart = blockFromPages(
          ['a', 'b', 'a'].map((parent, i) => placesPage(1, [[1, parent, 'V', i]])),
          [1, 1, 1],
        );
        return rawFile(apart.content, apart.partEnds.slice(0, -1), []);
      })(),
    },
    {
      description: 'a cache after a part that is not one page (the parts not cut at them)',
      file: rawFile(b.content, [ends[0] + 1, ends[1]], [[1, 'a', one]]),
    },
  ];
})();

describe('the test vectors', () => {
  it('are what the scenarios give', async () => {
    const files = new Set(readdirSync(DIR).filter((f) => f.endsWith('.json')));
    for (const s of SCENARIOS) {
      const vector = await vectorOf(s);
      const path = join(DIR, `${s.name}.json`);
      if (WRITE) writeFileSync(path, `${prettyJson(vector)}\n`);
      // The bytes of zstd depend on the version of the compressor: they are read, not compared
      else expect(withoutZstd(JSON.parse(readFileSync(path, 'utf8')))).toEqual(withoutZstd(vector));
      files.delete(`${s.name}.json`);
    }
    if (!WRITE) expect([...files]).toEqual([]);
    const invalid = `${prettyJson({
      description:
        'Blocks (their content), files of blocks and manifests (their content) every reader refuses, and inputs of rows every writer refuses, each for what its description says; every reader refuses the blocks of values at the latest when it reads their rows',
      blocks: INVALID_BLOCKS.map((c) => ({ description: c.description, content: hex(c.content) })),
      files: INVALID_FILES.map((c) => ({ description: c.description, file: hex(c.file) })),
      manifests: INVALID_MANIFESTS.map((c) => ({
        description: c.description,
        content: hex(c.content),
      })),
      values: INVALID_VALUES.map((c) => ({ description: c.description, content: hex(c.content) })),
      inputs: INVALID_INPUTS.map((c) => ({ description: c.description, input: toJson(c.input) })),
    })}\n`;
    if (WRITE) writeFileSync(INVALID, invalid);
    else expect(readFileSync(INVALID, 'utf8')).toBe(invalid);
  });

  it('read back from every file to the content, the caches and the rows of their input', async () => {
    for (const f of readdirSync(DIR).filter((name) => name.endsWith('.json'))) {
      const vector = JSON.parse(readFileSync(join(DIR, f), 'utf8'));
      const input = fromJson(vector.input) as VectorInput;
      expect(writeBlocks(input).map((b) => hex(b.content))).toEqual(
        vector.blocks.map((b: { content: string }) => b.content),
      );
      const rows: Row[] = [];
      for (const b of vector.blocks) {
        const content = fromHex(b.content);
        expect(await digestOf(content)).toBe(b.digest);
        const caches: Cache[] = (b.caches ?? []).map(
          (c: { part: number; name: string; content: string }) => ({
            part: c.part,
            name: c.name,
            content: fromHex(c.content),
          }),
        );
        const files = [
          b.stored,
          b.zstd,
          ...(b.withCaches ? [b.withCaches.stored, b.withCaches.zstd] : []),
        ];
        for (const file of files) {
          const bytes = fromHex(file);
          expect(hex(unpackFile(bytes, { compressor: zstd }))).toBe(b.content);
          const read = readBlockFile(bytes, { compressor: zstd });
          expect(read.pages.flatMap((g) => readRows(g))).toEqual(
            readBlock(content).flatMap((g) => readRows(g)),
          );
          expect(read.caches.map((c) => c.part)).toEqual(
            file === b.stored || file === b.zstd ? [] : caches.map((c) => c.part),
          );
        }
        if (b.withCaches) {
          const block = { content, partEnds: b.partEnds, rows: b.rows };
          expect(hex(packBlock(block, { caches }))).toBe(b.withCaches.stored);
          expect(readBlockFile(fromHex(b.withCaches.zstd), { compressor: zstd }).caches).toEqual(
            caches,
          );
        }
        for (const g of readBlock(content)) rows.push(...readRows(g));
      }
      expect(toJson(rows)).toEqual(vector.rows);
      expect(rows.map((r) => r.id)).toEqual(input.rows.map((r) => r.id));
      if (vector.manifest) {
        const content = fromHex(vector.manifest.content);
        expect(await digestOf(content)).toBe(vector.manifest.digest);
        const { coordinateSystem, namedColumn, extra } = fromJson(vector.manifest) as {
          coordinateSystem: { system: string };
          namedColumn?: NamedColumn;
          extra?: Record<string, unknown>;
        };
        const entries = await Promise.all(
          writeBlocks(input).map((b) => manifestEntryOf(b, { namedColumn })),
        );
        expect(toJson(entries)).toEqual(vector.manifest.entries);
        const written = writeManifest({
          coordinateSystem,
          partition: { type: 'order' },
          blocks: entries,
          ...(extra && { extra }),
        });
        expect(hex(written)).toBe(vector.manifest.content);
        const read = readManifest(content);
        expect(toJson(read.blocks)).toEqual(vector.manifest.entries);
        expect(read.coordinateSystem).toEqual(coordinateSystem);
        expect(toJson(read.extra)).toEqual(vector.manifest.extra);
      }
    }
  });

  it('are refused, every block, file and manifest of invalid.json, and every input of it', () => {
    const invalid = JSON.parse(readFileSync(INVALID, 'utf8'));
    for (const c of invalid.blocks) {
      expect(() => readBlock(fromHex(c.content)), c.description).toThrow(
        expect.objectContaining({ code: 'unsupportedFormat' }),
      );
    }
    for (const c of invalid.files) {
      expect(() => readBlockFile(fromHex(c.file), { compressor: zstd }), c.description).toThrow(
        expect.objectContaining({ code: 'unsupportedFormat' }),
      );
    }
    for (const c of invalid.manifests) {
      expect(() => readManifest(fromHex(c.content)), c.description).toThrow(
        expect.objectContaining({ code: 'unsupportedFormat' }),
      );
    }
    for (const c of invalid.values) {
      expect(
        () => readBlock(fromHex(c.content)).map((page) => readRows(page)),
        c.description,
      ).toThrow(expect.objectContaining({ code: 'unsupportedFormat' }));
    }
    for (const c of invalid.inputs) {
      expect(() => writeBlocks(fromJson(c.input) as VectorInput), c.description).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
  });
});
