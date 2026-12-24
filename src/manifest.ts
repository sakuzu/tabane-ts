// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The manifest of the Tabane format: the blocks of a set of rows, and what a reader needs to
 * choose which to fetch first (SPEC.md of github.com/sakuzu/tabane, section 7)
 *
 * The content of a manifest is the magic `TBNM` and the canonical bytes (`canonical-value.ts`) of
 * one object:
 *
 * - `tabane`: the version of the format (1)
 * - `coordinateSystem`: `{system}`, the name of the system of x and y of the points of every block: its
 *   standard name when it has one (`OGC:CRS84`), else a name the user of the format gives
 *   (`plane`). The format does not read it
 * - `partition`: `{type}`, how the rows were cut into blocks. `order`: each block is a run of rows,
 *   the rows of a parent after each other in the order of their keys. A reader refuses a type it
 *   does not know
 * - `blocks`: one entry per block, in the order of the rows
 * - `extra` (optional): an object of values the user of the format keeps with the manifest,
 *   which the format does not read
 *
 * An entry of a block:
 *
 * - `digest`: the digest of the block (the SHA-256 of its content, in lowercase hex)
 * - `rowCount`: its number of rows; `contentBytes`: the length of its content
 * - `dimensions`: those of its pages together, `xyz`, `xym` or `xyzm`; absent for `xy`
 * - `extent`: per dimension of the block `[min, max]` over the points of its rows that hold no
 *   value of the named column, NaN left out (null for a dimension of none); null when none of
 *   those rows has a point
 * - `extents` (optional): for the rows that hold a value of the named column, per value
 *   `{value, extent}`, in the order of their first row; absent when no row holds one
 * - `ids`: per origin of its numbered ids, in the order of the origins, `[origin, first, last,
 *   count]`: the smallest and the largest number of its ids of that origin and how many there
 *   are. A number outside the range is not in the block; a number inside it may be, and the runs
 *   at the head of its pages say whether it is. The ranges name no text id
 * - `keyRange`: `{parents, first, last}`: the parents of its rows, in the order of the rows, each
 *   once, and the keys of its first and its last row, a key of their own included
 *
 * A reader refuses a manifest of another version, and a member the specification does not name: of the
 * object, of `coordinateSystem`, of `partition`, of an entry, of an item of `extents` and of
 * `keyRange`. It refuses no member inside `extra` or inside the `value` of an item of `extents`.
 *
 * A pure module, so it runs in a Worker as well.
 */

import { type Block, readBlock } from './block.js';
import { formatError } from './bytes.js';
import { decodeCanonicalValue, encodeCanonicalValue } from './canonical-value.js';
import {
  type CoordinateDimensions,
  isCoordinateDimensions,
  placesWithin,
  strideOf,
  unionDimensions,
} from './coordinates.js';
import { shown, TabaneError } from './error.js';
import { digestOf } from './file.js';
import { isOrigin } from './ids.js';
import { keyOfPlace, parentsOfPages } from './rows.js';
import type { Page, ShapeColumn } from './types.js';
import { isKindValue, type Value } from './value.js';

/** The first bytes of the content of a manifest: `TBNM` */
export const MANIFEST_MAGIC = Uint8Array.of(0x54, 0x42, 0x4e, 0x4d);

/** The version of the format the writer writes and the reader reads */
const MANIFEST_VERSION = 1;

/**
 * What an entry says of the numbered ids of an origin in its block: the smallest and the largest
 * of their numbers, and how many there are
 */
export type IdRange = readonly [origin: string, first: number, last: number, count: number];

/**
 * The extent of points: per dimension `[min, max]` (null for a dimension of no value but NaN);
 * null for no point
 */
export type Extent = readonly (readonly [min: number, max: number] | null)[] | null;

/**
 * The extent of the points of the rows that hold one value of the named column
 */
export interface ValueExtent {
  /** The value (with a key, the value of the key) */
  readonly value: Value;
  readonly extent: Extent;
}

/**
 * The entry of a block in a manifest
 */
export interface ManifestEntry {
  /** The digest of the block: the SHA-256 of its content, in lowercase hex */
  readonly digest: string;
  /** Its number of rows */
  readonly rowCount: number;
  /** The length of its content */
  readonly contentBytes: number;
  /** The dimensions of its pages together; absent for `xy` */
  readonly dimensions?: Exclude<CoordinateDimensions, 'xy'>;
  /** The extent of the points of its rows that hold no value of the named column */
  readonly extent: Extent;
  /**
   * The extent of the points of the rows that hold each value of the named column, in the order
   * of their first row; absent when no row holds one
   */
  readonly extents?: readonly ValueExtent[];
  /** A range per origin of its numbered ids, in the order of the origins */
  readonly ids: readonly IdRange[];
  /**
   * The parents of its rows, in the order of the rows, each once, and the keys of its first and its
   * last row
   */
  readonly keyRange: {
    readonly parents: readonly string[];
    readonly first: string;
    readonly last: string;
  };
}

/**
 * A manifest
 */
export interface Manifest {
  /** The name of the system of x and y of the points of every block */
  readonly coordinateSystem: { readonly system: string };
  /** How the rows were cut into blocks: `order`, each block a run of rows */
  readonly partition: { readonly type: 'order' };
  /** The entry of each block, in the order of the rows */
  readonly blocks: readonly ManifestEntry[];
  /** Values you keep with the manifest, which the format does not read */
  readonly extra?: Readonly<Record<string, unknown>>;
}

/**
 * The named column of the extents of an entry: a `value` column, and optionally a key of the
 * objects it holds. A row holds a value of it when it holds a value in the column (null
 * included), or, with a key, when its value is an object that holds the key, and the value is
 * that of the key. The user of the format puts there what the values of z and m of a row are
 * measured from, so that no extent puts together values measured from two things
 */
export interface NamedColumn {
  /** The name of the `value` column */
  readonly name: string;
  /** The key of the objects it holds (the whole value when omitted) */
  readonly key?: string;
}

/** An extent being made, of `stride` dimensions */
class ExtentOf {
  readonly pairs: ([number, number] | null)[];
  any = false;

  constructor(stride: number) {
    this.pairs = new Array(stride).fill(null);
  }

  add(v: number, d: number): void {
    if (Number.isNaN(v)) return;
    const pair = this.pairs[d];
    if (pair === null) this.pairs[d] = [v, v];
    else if (v < pair[0]) pair[0] = v;
    else if (v > pair[1]) pair[1] = v;
  }

  get extent(): Extent {
    return this.any ? this.pairs : null;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !isKindValue(v);
}

/** The group of a row of a page, or null for none */
type GroupOf = (row: number) => number | null;

const noGroup: GroupOf = () => null;

/** The group of the rows of a page by the value they hold of the named column */
function groupsOf(
  page: Page,
  named: NamedColumn | undefined,
  index: Map<string, number>,
  values: Value[],
): GroupOf {
  if (!named) return noGroup;
  const column = page.columns.find((c) => c.name === named.name);
  if (!column) return noGroup;
  if (column.type !== 'value') {
    throw new TabaneError(
      'invalidInput',
      `Tabane: the named column ${named.name} is a ${column.type} column`,
    );
  }
  const { offsets, bytes } = column.values;
  // The group of each value of the column, or null when it holds no value of the key
  const ofValue = Array.from({ length: offsets.length - 1 }, (_, v): number | null => {
    let value = decodeCanonicalValue(bytes, offsets[v], offsets[v + 1]);
    if (named.key !== undefined) {
      if (!isPlainObject(value) || !Object.keys(value).includes(named.key)) return null;
      value = value[named.key] as Value;
    }
    const key = bytesKey(encodeCanonicalValue(value));
    let group = index.get(key);
    if (group === undefined) {
      group = values.length;
      values.push(value);
      index.set(key, group);
    }
    return group;
  });
  const { valueIndex } = column;
  if (!valueIndex) return () => ofValue[0];
  return (row) => (valueIndex[row] < 0 ? null : ofValue[valueIndex[row]]);
}

/** A key of a map for bytes */
function bytesKey(b: Uint8Array): string {
  let s = '';
  for (let k = 0; k < b.length; k += 4096) s += String.fromCharCode(...b.subarray(k, k + 4096));
  return s;
}

/** What {@link manifestEntryOf} takes besides the block */
export interface ManifestEntryOptions {
  /**
   * The column whose values each get an extent of their own (none when omitted: every row is in
   * `extent`)
   */
  readonly namedColumn?: NamedColumn;
}

/**
 * The entry of a block in a manifest of the partition `order`, read from its content
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the content is not a block, or
 *   `invalidInput` when the named column is not a `value` column
 */
export async function manifestEntryOf(
  block: Block,
  options: ManifestEntryOptions = {},
): Promise<ManifestEntry> {
  const { namedColumn } = options;
  const content = block.content;
  const pages = readBlock(content);
  const ranges = new Map<string, [string, number, number, number]>();
  let dimensions: CoordinateDimensions = 'xy';
  for (const page of pages) {
    for (const [origin, first, count] of page.ids) {
      if (first === 0) continue;
      const last = first + count - 1;
      const range = ranges.get(origin);
      if (!range) {
        ranges.set(origin, [origin, first, last, count]);
        continue;
      }
      range[1] = Math.min(range[1], first);
      range[2] = Math.max(range[2], last);
      range[3] += count;
    }
    for (const column of page.columns) {
      if (column.type === 'shape') dimensions = unionDimensions(dimensions, column.dimensions);
    }
  }
  const stride = strideOf(dimensions);
  const plain = new ExtentOf(stride);
  const index = new Map<string, number>();
  const values: Value[] = [];
  const byValue: ExtentOf[] = [];
  for (const page of pages) {
    const groupOf = groupsOf(page, namedColumn, index, values);
    while (byValue.length < values.length) byValue.push(new ExtentOf(stride));
    for (const column of page.columns) {
      if (column.type === 'shape') addPoints(column, groupOf, plain, byValue, dimensions);
    }
  }
  const first = pages[0].places[0];
  const lastPlaces = pages[pages.length - 1].places;
  const last = lastPlaces[lastPlaces.length - 1];
  return {
    digest: await digestOf(content),
    rowCount: pages.reduce((sum, page) => sum + page.length, 0),
    contentBytes: content.length,
    ...(dimensions !== 'xy' && { dimensions }),
    extent: plain.extent,
    ...(values.length > 0 && {
      extents: values.map((value, k) => ({ value, extent: byValue[k].extent })),
    }),
    ids: [...ranges.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    keyRange: {
      parents: parentsOfPages(pages),
      first: keyOfPlace(first, 0),
      last: keyOfPlace(last, last.rows - 1),
    },
  };
}

/** Adds the points of each row of a shape column to the extent of its group */
function addPoints(
  column: ShapeColumn,
  groupOf: GroupOf,
  plain: ExtentOf,
  byValue: readonly ExtentOf[],
  dimensions: CoordinateDimensions,
): void {
  const stride = strideOf(column.dimensions);
  const places = placesWithin(column.dimensions, dimensions);
  for (let r = 0; r < column.formIndex.length; r++) {
    const f = column.formIndex[r];
    if (f < 0) continue;
    const form = column.forms[f];
    let from = column.formRow[r];
    let to = from + 1;
    for (const level of form.offsets) {
      from = level[from];
      to = level[to];
    }
    if (from === to) continue;
    const group = groupOf(r);
    const extent = group === null ? plain : byValue[group];
    extent.any = true;
    for (let v = from; v < to; v++) {
      for (let d = 0; d < stride; d++) extent.add(form.points[v * stride + d], places[d]);
    }
  }
}

/** An extent as the canonical value writes it */
function extentValue(extent: Extent): unknown {
  return extent === null ? null : extent.map((p) => (p === null ? null : [p[0], p[1]]));
}

/**
 * The content of a manifest
 *
 * @throws `TabaneError` with the code `invalidInput` when a value cannot be written
 */
export function writeManifest(manifest: Manifest): Uint8Array {
  const value: Record<string, unknown> = {
    tabane: MANIFEST_VERSION,
    coordinateSystem: { system: manifest.coordinateSystem.system },
    partition: { type: manifest.partition.type },
    blocks: manifest.blocks.map((b) => ({
      digest: b.digest,
      rowCount: b.rowCount,
      contentBytes: b.contentBytes,
      ...(b.dimensions !== undefined && { dimensions: b.dimensions }),
      extent: extentValue(b.extent),
      ...(b.extents !== undefined && {
        extents: b.extents.map((e) => ({ value: e.value, extent: extentValue(e.extent) })),
      }),
      ids: b.ids.map((r) => [r[0], r[1], r[2], r[3]]),
      keyRange: {
        parents: [...b.keyRange.parents],
        first: b.keyRange.first,
        last: b.keyRange.last,
      },
    })),
  };
  if (manifest.extra !== undefined) value.extra = manifest.extra;
  const bytes = encodeCanonicalValue(value);
  const out = new Uint8Array(MANIFEST_MAGIC.length + bytes.length);
  out.set(MANIFEST_MAGIC);
  out.set(bytes, MANIFEST_MAGIC.length);
  return out;
}

function fail(what: string): never {
  throw formatError(`a manifest whose ${what} is not one`);
}

/** Whether `v` is an object of the members `required` and of no member but those and `optional` */
function isObjectOf(
  v: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): v is Record<string, unknown> {
  if (!isPlainObject(v)) return false;
  for (const key of required) if (!Object.keys(v).includes(key)) return false;
  for (const key of Object.keys(v)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw formatError(`a manifest of a member the specification does not name: ${key}`);
    }
  }
  return true;
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** An extent read, of `stride` dimensions */
function readExtent(v: unknown, stride: number): Extent {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length !== stride) fail('extent of a block');
  return v.map((pair: unknown) => {
    if (pair === null) return null;
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== 'number' ||
      typeof pair[1] !== 'number'
    )
      fail('extent of a block');
    return [pair[0], pair[1]] as const;
  });
}

/** Whether `v` is the parents of the rows of a block: one or more ids, each once */
function isParents(v: unknown): v is string[] {
  return (
    Array.isArray(v) &&
    v.length > 0 &&
    v.every((parent) => typeof parent === 'string') &&
    new Set(v).size === v.length
  );
}

const ENTRY = ['digest', 'rowCount', 'contentBytes', 'extent', 'ids', 'keyRange'];

/**
 * Reads the content of a manifest
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not a manifest of a
 *   version and a partition this reader knows, or hold a member the specification does not name
 */
export function readManifest(content: Uint8Array): Manifest {
  if (content.length < 4 || MANIFEST_MAGIC.some((b, i) => content[i] !== b))
    throw formatError('not a manifest');
  let v: unknown;
  try {
    v = decodeCanonicalValue(content, 4, content.length);
  } catch {
    throw formatError('a manifest that is not a value');
  }
  if (!isPlainObject(v)) fail('value');
  if (v.tabane !== MANIFEST_VERSION)
    throw formatError(`a manifest of the version ${shown(v.tabane)}`);
  if (!isObjectOf(v, ['tabane', 'coordinateSystem', 'partition', 'blocks'], ['extra']))
    fail('value');
  const c = v.coordinateSystem;
  if (!isObjectOf(c, ['system']) || typeof c.system !== 'string') fail('coordinateSystem');
  const p = v.partition;
  if (!isObjectOf(p, ['type'])) fail('partition');
  if (p.type !== 'order') throw formatError(`a manifest of the partition ${shown(p.type)}`);
  if (!Array.isArray(v.blocks)) fail('blocks');
  const blocks = v.blocks.map((b: unknown): ManifestEntry => {
    if (!isObjectOf(b, ENTRY, ['dimensions', 'extents'])) fail('block');
    if (typeof b.digest !== 'string' || !/^[0-9a-f]{64}$/.test(b.digest)) fail('digest of a block');
    if (!isCount(b.rowCount) || !isCount(b.contentBytes)) fail('size of a block');
    let dimensions: CoordinateDimensions = 'xy';
    if (b.dimensions !== undefined) {
      if (!isCoordinateDimensions(b.dimensions) || b.dimensions === 'xy')
        fail('dimensions of a block');
      dimensions = b.dimensions;
    }
    const stride = strideOf(dimensions);
    const extent = readExtent(b.extent, stride);
    let extents: ValueExtent[] | undefined;
    if (b.extents !== undefined) {
      if (!Array.isArray(b.extents)) fail('extents of a block');
      extents = b.extents.map((item: unknown): ValueExtent => {
        if (!isObjectOf(item, ['value', 'extent'])) fail('extents of a block');
        return { value: item.value as Value, extent: readExtent(item.extent, stride) };
      });
    }
    if (!Array.isArray(b.ids)) fail('ids of a block');
    let previous = '';
    const ids = b.ids.map((range: unknown): IdRange => {
      if (
        !Array.isArray(range) ||
        range.length !== 4 ||
        typeof range[0] !== 'string' ||
        !isOrigin(range[0]) ||
        range[0] <= previous ||
        !isCount(range[1]) ||
        !isCount(range[2]) ||
        !isCount(range[3]) ||
        range[1] < 1 ||
        range[2] < range[1] ||
        range[3] < 1
      )
        fail('ids of a block');
      previous = range[0];
      return [range[0], range[1], range[2], range[3]];
    });
    const o = b.keyRange;
    if (
      !isObjectOf(o, ['parents', 'first', 'last']) ||
      !isParents(o.parents) ||
      typeof o.first !== 'string' ||
      typeof o.last !== 'string'
    )
      fail('keyRange of a block');
    return {
      digest: b.digest,
      rowCount: b.rowCount,
      contentBytes: b.contentBytes,
      ...(dimensions !== 'xy' && { dimensions }),
      extent,
      ...(extents !== undefined && { extents }),
      ids,
      keyRange: { parents: o.parents, first: o.first, last: o.last },
    };
  });
  if (v.extra !== undefined && !isPlainObject(v.extra)) fail('extra');
  return {
    coordinateSystem: { system: c.system },
    partition: { type: 'order' },
    blocks,
    ...(v.extra !== undefined && { extra: v.extra as Record<string, unknown> }),
  };
}
