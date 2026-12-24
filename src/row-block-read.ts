// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Reads the bytes of a page of the Tabane format into columns of typed arrays
 *
 * Each column is read by its type: the levels and the points of the forms of a `shape` column,
 * the bits of a `flag` column, the canonical bytes of the values of a `value` column and the
 * value of each row, a column of values per key of a `struct` column. Reading writes every value
 * once into its array: no object is made per row. The names of the columns and of the forms are
 * not read.
 *
 * A pure module, so it runs in a Worker as well.
 */

import { ByteSource, compareBytes, formatError, MAX_SAFE } from './bytes.js';
import { type CoordinateDimensions, strideOf } from './coordinates.js';
import { MAX_DECIMAL_INTEGER, POW10 } from './decimals.js';
import { fromFirst, MAX_RESIDUAL, MAX_STEP, withResidual } from './first-values.js';
import { originFromBytes, parseId, rowOfKey, rowSuffixOf } from './ids.js';
import {
  COLUMN_TYPES,
  DIMENSIONS,
  KEYS_FOLLOW,
  KEYS_OF_ROWS,
  MAX_PAGE_ROWS,
  SCALE_FROM_FIRST_VALUES,
  SCALE_OF_EACH_DIMENSION,
} from './row-block-write.js';
import type {
  Column,
  FlagColumn,
  Page,
  Place,
  Revision,
  Revisions,
  ShapeColumn,
  ShapeForm,
  StructColumn,
  ValueColumn,
} from './types.js';
import type { ByteColumn } from './utf8-column.js';
import {
  type KeyValues,
  numberTagOf,
  VALUE_ABSENT,
  VALUE_FALSE,
  VALUE_FLOAT,
  VALUE_INTEGER,
  VALUE_NESTED,
  VALUE_NULL,
  VALUE_OTHER,
  VALUE_STRING,
  VALUE_TRUE,
} from './value-column.js';
import { XorSource } from './xor.js';

/** The bits of `n` rows, refusing a bit set past them */
function readBits(r: ByteSource, n: number): Uint8Array {
  const bits = r.take((n + 7) >> 3).slice();
  if (n & 7 && bits[bits.length - 1] >> (n & 7)) throw formatError('a bit past the rows');
  return bits;
}

function noBitSet(bits: Uint8Array): boolean {
  for (const b of bits) if (b !== 0) return false;
  return true;
}

/**
 * Reads a page
 *
 * The memory it takes grows with the bytes, not with the rows: a page of a few bytes may say it has
 * 2^20 rows, so look at `length` before asking for something of each row ({@link readRows},
 * {@link readKeys}).
 *
 * @param bytes The bytes of the page (`[start, end)`)
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not a page
 */
export function readPage(bytes: Uint8Array, start = 0, end = bytes.length): Page {
  const r = new ByteSource(bytes, start, end);
  const n = r.uint();
  if (n < 1 || n > MAX_PAGE_ROWS) throw formatError(`a page of ${n} rows`);

  const originCount = r.count(8);
  const origins: string[] = [];
  for (let k = 0; k < originCount; k++) origins.push(originFromBytes(r.take(8)));
  if (new Set(origins).size !== originCount) throw formatError('an origin twice');
  // The origins are in the order the ids, what created the rows and the revisions name them
  let namedOrigins = 0;
  const nameOrigin = (i: number): string => {
    if (i >= origins.length) throw formatError('an origin out of the table');
    if (i > namedOrigins) throw formatError('origins out of the order they are named in');
    if (i === namedOrigins) namedOrigins++;
    return origins[i];
  };

  // The ids: a run of numbered ids of the origin o - 1, or the text id of one row (0)
  const runCount = r.count(2);
  const ids: (readonly [string, number, number])[] = [];
  let covered = 0;
  // The origin of the run of numbered ids before, and the number after its last (-1 for none)
  let previousOrigin = -1;
  let previousNext = 0;
  for (let k = 0; k < runCount; k++) {
    const o = r.uint();
    if (o === 0) {
      const text = r.string();
      if (text === '') throw formatError('an empty text id');
      if (parseId(text)) throw formatError('a text id that is the text of a numbered id');
      ids.push([text, 0, 1]);
      covered += 1;
      previousOrigin = -1;
      continue;
    }
    const origin = nameOrigin(o - 1);
    const first = r.uint();
    const count = r.uint();
    if (first < 1 || count < 1 || count - 1 > MAX_SAFE - first)
      throw formatError('a run of ids out of their range');
    if (o - 1 === previousOrigin && first === previousNext)
      throw formatError('a run of numbered ids that goes on the run before it');
    ids.push([origin, first, count]);
    covered += count;
    previousOrigin = o - 1;
    previousNext = first + count;
  }
  if (covered !== n) throw formatError('the runs of ids do not cover the rows');

  const places = readPlaces(r, n);

  // What created the rows
  let created: (readonly [Revision, number])[] | null = null;
  const createdMode = r.byte();
  if (createdMode === 1) {
    created = [];
    const runs = r.count(4);
    let sum = 0;
    for (let k = 0; k < runs; k++) {
      const sequence = r.uint();
      const origin = nameOrigin(r.uint());
      const step = r.uint();
      const count = r.uint();
      if (count < 1) throw formatError('an empty run of revisions');
      // A writer writes the longest runs, so a run never has the revision of the run before it
      const before = created.length > 0 ? created[created.length - 1][0] : null;
      if (before && before[0] === sequence && before[1] === origin && before[2] === step)
        throw formatError('a run of what created the rows of the revision of the run before it');
      created.push([[sequence, origin, step], count]);
      sum += count;
    }
    if (sum !== n) throw formatError('the runs of what created the rows do not cover them');
  } else if (createdMode !== 0) {
    throw formatError(`a form of what created the rows of ${createdMode}`);
  }

  // The deleted rows
  const deletedMode = r.byte();
  let deleted: Uint8Array | null = null;
  if (deletedMode === 1) {
    deleted = readBits(r, n);
    if (noBitSet(deleted)) throw formatError('deleted rows of no bit set');
  } else if (deletedMode !== 0) {
    throw formatError(`a form of the deleted rows of ${deletedMode}`);
  }

  // The columns, in the order of their names
  const columnCount = r.count(2);
  const columns: Column[] = [];
  let previousName: Uint8Array | null = null;
  // The rows that hold a shape in a column read, which hold none in another (made at the first
  // shape column)
  const shaped: ShapedRows = { bits: null };
  // The dimensions of the page, which every shape column gives (null before the first)
  let dimensions: CoordinateDimensions | null = null;
  for (let c = 0; c < columnCount; c++) {
    const nameBytes = r.run();
    if (previousName && compareBytes(previousName, nameBytes) >= 0)
      throw formatError('columns out of the order of their names');
    previousName = nameBytes;
    const column = readColumn(r, n, nameOf(nameBytes), shaped);
    if (column.type === 'shape') {
      if (dimensions && column.dimensions !== dimensions)
        throw formatError('shape columns of a page of other dimensions');
      dimensions = column.dimensions;
    }
    columns.push(column);
  }

  // The cells changed after their rows were created
  const revisions = readRevisions(r, n, origins, nameOrigin);
  if (namedOrigins !== originCount) throw formatError('an origin nothing names');

  if (!r.done) throw formatError('bytes are left after the page');
  return {
    length: n,
    ids,
    places,
    created,
    deleted,
    columns,
    revisions,
  };
}

/** The places of the `n` rows of a page: those of each parent, refusing what a writer never writes */
function readPlaces(r: ByteSource, n: number): Place[] {
  const count = r.count(5);
  const places: Place[] = [];
  const parents = new Set<string>();
  let covered = 0;
  for (let k = 0; k < count; k++) {
    const rows = r.uint();
    if (rows < 1 || rows > n - covered) throw formatError('the places do not cover the rows');
    covered += rows;
    const parent = r.string();
    if (parents.has(parent)) throw formatError('two places of one parent');
    parents.add(parent);
    const form = r.byte();
    if (form !== KEYS_FOLLOW && form !== KEYS_OF_ROWS)
      throw formatError(`a form of the keys of ${form}`);
    const stem = r.string();
    if (k > 0 && stem !== places[0].stem) throw formatError('places of two stems');
    const first = form === KEYS_FOLLOW ? r.uint() : 0;
    // The number of the last row is at most MAX_SAFE - 1
    if (first > MAX_SAFE - rows) throw formatError('keys of numbers out of their range');
    places.push({
      rows,
      parent,
      stem,
      first,
      keys: form === KEYS_OF_ROWS ? readKeys(r, rows, stem) : null,
    });
  }
  if (covered !== n) throw formatError('the places do not cover the rows');
  return places;
}

/**
 * The key of each of the `n` rows of a place that writes them, refusing what a writer never writes
 */
function readKeys(r: ByteSource, n: number, stem: string): string[] {
  const keys: string[] = [];
  let first = 0;
  let follow = true;
  for (let i = 0; i < n; i++) {
    const k = r.uint();
    if (k === 0) {
      follow = false;
      const key = r.string();
      if (key === '') throw formatError('a row of the empty key');
      if (rowOfKey(key, stem) >= 0)
        throw formatError('a key of its own that the stem and a number give');
      keys.push(key);
      continue;
    }
    if (i === 0) first = k;
    if (k !== first + i) follow = false;
    keys.push(stem + rowSuffixOf(k - 1));
  }
  if (follow) throw formatError('the key of each row of rows that follow each other');
  return keys;
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The text of the UTF-8 of a name */
function nameOf(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw formatError('a string that is not UTF-8');
  }
}

/** A bit per row that holds a shape */
interface ShapedRows {
  bits: Uint8Array | null;
}

function readColumn(r: ByteSource, n: number, name: string, shaped: ShapedRows): Column {
  const code = r.byte();
  const type = COLUMN_TYPES[code];
  switch (type) {
    case 'shape':
      return readShapes(r, n, name, shaped);
    case 'flag': {
      const bits = readBits(r, n);
      if (noBitSet(bits)) throw formatError('a flag column of no bit set');
      return { type: 'flag', name, bits } satisfies FlagColumn;
    }
    case 'value':
      return readWhole(r, n, name);
    case 'struct':
      return readKeyed(r, n, name);
    default:
      throw formatError(`a column of the type ${code}`);
  }
}

/** A dictionary of `count` runs of bytes, as a column */
function readDictionary(r: ByteSource, count: number): ByteColumn {
  const offsets = new Int32Array(count + 1);
  const start = r.pos;
  // The lengths first, to make one array of the bytes; the runs are copied byte by byte, so no
  // view is made for each
  let total = 0;
  for (let k = 0; k < count; k++) {
    const len = r.uint();
    r.skip(len);
    total += len;
    offsets[k + 1] = total;
  }
  const bytes = new Uint8Array(total);
  const source = r.buf;
  r.pos = start;
  for (let k = 0; k < count; k++) {
    const len = r.uint();
    const from = r.skip(len);
    const to = offsets[k];
    for (let j = 0; j < len; j++) bytes[to + j] = source[from + j];
  }
  return { offsets, bytes };
}

// === Shapes ===

function readShapes(r: ByteSource, n: number, name: string, shaped: ShapedRows): ShapeColumn {
  const dimsCode = r.byte();
  const dimensions = DIMENSIONS[dimsCode];
  if (!dimensions) throw formatError(`dimensions of ${dimsCode}`);
  const stride = strideOf(dimensions);
  const formCount = r.count(2);
  if (formCount < 1 || formCount > 255) throw formatError(`a shape column of ${formCount} forms`);
  const heads: { name: string; depth: 0 | 1 | 2 | 3 }[] = [];
  const seen = new Set<string>();
  for (let f = 0; f < formCount; f++) {
    const formName = r.string();
    const depth = r.byte();
    if (depth > 3) throw formatError(`a form of the depth ${depth}`);
    const key = `${depth}:${formName}`;
    if (seen.has(key)) throw formatError('a form of shapes twice');
    seen.add(key);
    heads.push({ name: formName, depth: depth as 0 | 1 | 2 | 3 });
  }
  // Taken first, so nothing is made for more rows than there are bytes
  const of = r.take(n);
  const formIndex = new Int16Array(n).fill(-1);
  const formRow = new Int32Array(n);
  const formRows = new Int32Array(formCount);
  shaped.bits ??= new Uint8Array((n + 7) >> 3);
  const shapedBits = shaped.bits;
  // The forms are in the order of their first row
  let named = 0;
  for (let i = 0; i < n; i++) {
    const f = of[i];
    if (f === 0) continue;
    if (f > named + 1) throw formatError('forms of shapes out of the order of their rows');
    if (f > named) named = f;
    const bit = 1 << (i & 7);
    if (shapedBits[i >> 3] & bit) throw formatError('a row of a shape in two columns');
    shapedBits[i >> 3] |= bit;
    formIndex[i] = f - 1;
    formRow[i] = formRows[f - 1]++;
  }
  if (named !== formCount) throw formatError('a form of shapes no row has');
  const forms: ShapeForm[] = [];
  for (let f = 0; f < formCount; f++) {
    forms.push(readForm(r, heads[f].name, heads[f].depth, formRows[f], stride));
  }
  return { type: 'shape', name, dimensions, forms, formIndex, formRow };
}

/** The counts of a level as offsets (`count + 1` values from 0) */
function levelOffsets(r: ByteSource, count: number): Int32Array {
  const run = r.run();
  // Every count takes at least a byte, so nothing is made for more of them than there are
  if (count > run.length) throw formatError('more counts of a level than its bytes hold');
  const s = new ByteSource(run);
  const out = new Int32Array(count + 1);
  let at = 0;
  for (let k = 0; k < count; k++) {
    at += s.uint();
    if (at > 0x7fffffff) throw formatError('a shape too large');
    out[k + 1] = at;
  }
  if (!s.done) throw formatError('bytes are left after the counts of a level');
  return out;
}

/** The scale, the bits and the runs of one dimension of a form */
interface DimensionRuns {
  readonly scale: number;
  readonly bits: Uint8Array | null;
  readonly decimals: ByteSource | null;
  readonly floats: XorSource;
}

function readScale(r: ByteSource): number {
  const scale = r.int();
  if (scale < -1 || scale >= POW10.length) throw formatError(`a scale of ${scale}`);
  return scale;
}

function readForm(
  r: ByteSource,
  name: string,
  depth: 0 | 1 | 2 | 3,
  rows: number,
  stride: number,
): ShapeForm {
  const offsets: Int32Array[] = [];
  let count = rows;
  for (let l = 0; l < depth; l++) {
    const level = levelOffsets(r, count);
    offsets.push(level);
    count = level[count];
  }
  const vertices = count;
  // Where the points of each row of the form end
  const rowEnd = (row: number): number => {
    let v = row + 1;
    for (let k = 0; k < offsets.length; k++) v = offsets[k][v];
    return v;
  };

  const bytes = (rows + 7) >> 3;
  const takeBits = (): Uint8Array => {
    const bits = r.take(bytes);
    if (rows & 7 && bits[bits.length - 1] >> (rows & 7)) throw formatError('a bit past the rows');
    return bits;
  };
  // Every value of a dimension takes at least a byte of its decimals or steps, or a bit of its
  // floats, so nothing is made for more points than there are
  const bound = (byteBytes: number, floatBytes: number): void => {
    if (vertices > byteBytes + floatBytes * 8)
      throw formatError('more points than their bytes hold');
  };
  const dims: DimensionRuns[] = [];
  const first = r.int();
  if (first === SCALE_FROM_FIRST_VALUES) {
    return readFormFromFirstValues(
      r,
      name,
      depth,
      rows,
      stride,
      offsets,
      vertices,
      rowEnd,
      takeBits,
      bound,
    );
  }
  if (first === SCALE_OF_EACH_DIMENSION) {
    for (let d = 0; d < stride; d++) {
      const scale = readScale(r);
      let bits: Uint8Array | null = null;
      let decimals: Uint8Array | null = null;
      if (scale >= 0) {
        bits = takeBits();
        decimals = r.run();
      }
      const floats = r.run();
      const runs: DimensionRuns = {
        scale,
        bits,
        decimals: decimals ? new ByteSource(decimals) : null,
        floats: new XorSource(floats),
      };
      bound(decimals?.length ?? 0, floats.length);
      dims.push(runs);
    }
    const sameBits = (a: Uint8Array | null, b: Uint8Array | null): boolean =>
      a === null || b === null ? a === b : compareBytes(a, b) === 0;
    if (dims.every((d) => d.scale === dims[0].scale && sameBits(d.bits, dims[0].bits)))
      throw formatError('a scale of each dimension where they are the same');
  } else {
    if (first < -1 || first >= POW10.length) throw formatError(`a scale of ${first}`);
    const bits = first >= 0 ? takeBits() : null;
    const decimals: Uint8Array[] = [];
    if (first >= 0) for (let d = 0; d < stride; d++) decimals.push(r.run());
    for (let d = 0; d < stride; d++) {
      const floats = r.run();
      const runs: DimensionRuns = {
        scale: first,
        bits,
        decimals: first >= 0 ? new ByteSource(decimals[d]) : null,
        floats: new XorSource(floats),
      };
      bound(first >= 0 ? decimals[d].length : 0, floats.length);
      dims.push(runs);
    }
  }

  const points = new Float64Array(vertices * stride);
  for (let d = 0; d < stride; d++) {
    const { scale, bits, decimals, floats } = dims[d];
    const divisor = scale >= 0 ? POW10[scale] : 1;
    // The value before, as a float (no number boxed for each value)
    let previous = 0;
    let at = 0;
    for (let row = 0; row < rows; row++) {
      const end = rowEnd(row);
      if (bits && decimals && bits[row >> 3] & (1 << (row & 7))) {
        for (; at < end; at++) {
          previous += decimals.int();
          if (Math.abs(previous) > MAX_DECIMAL_INTEGER)
            throw formatError('the integer of a decimal value out of its range');
          points[at * stride + d] = previous / divisor;
        }
      } else {
        for (; at < end; at++) points[at * stride + d] = floats.get();
      }
    }
    if ((decimals && !decimals.done) || !floats.finished())
      throw formatError('bytes are left after the points');
  }
  return { name, depth, rows, offsets, points };
}

/**
 * The points of a form some of whose rows are written from the first value of each of their lists
 * (the layout -3)
 */
function readFormFromFirstValues(
  r: ByteSource,
  name: string,
  depth: 0 | 1 | 2 | 3,
  rows: number,
  stride: number,
  offsets: Int32Array[],
  vertices: number,
  rowEnd: (row: number) => number,
  takeBits: () => Uint8Array,
  bound: (byteBytes: number, floatBytes: number) => void,
): ShapeForm {
  // Where each list of points ends, in points, and where the lists of each row end, in lists
  let listEnds: Int32Array;
  const rowListEnds = new Int32Array(rows);
  if (depth === 0) {
    listEnds = new Int32Array(vertices);
    for (let k = 0; k < vertices; k++) listEnds[k] = k + 1;
    for (let row = 0; row < rows; row++) rowListEnds[row] = row + 1;
  } else {
    listEnds = offsets[depth - 1].subarray(1);
    for (let row = 0; row < rows; row++) {
      let v = row + 1;
      for (let k = 0; k < depth - 1; k++) v = offsets[k][v];
      rowListEnds[row] = v;
    }
  }
  // Made when the bytes of the first dimension are known to hold as many points
  let made: Float64Array | null = null;
  let anyFirst = false;
  const empty = new Uint8Array(0);
  for (let d = 0; d < stride; d++) {
    const scale = readScale(r);
    let bits: Uint8Array | null = null;
    let decimalRun: Uint8Array = empty;
    if (scale >= 0) {
      bits = takeBits();
      decimalRun = r.run();
    }
    const decimals = scale >= 0 ? new ByteSource(decimalRun) : null;
    const mark = r.byte();
    if (mark > 1) throw formatError(`a mark of the rows from their first values of ${mark}`);
    const firstBits = mark === 1 ? takeBits() : new Uint8Array((rows + 7) >> 3);
    if (mark === 1 && noBitSet(firstBits))
      throw formatError('rows from their first values of no bit set');
    const digits = new ByteSource(mark === 1 ? r.run() : empty);
    const firstRun = mark === 1 ? r.run() : empty;
    const stepRun = mark === 1 ? r.run() : empty;
    const residuals = new ByteSource(mark === 1 ? r.run() : empty);
    const floatRun = r.run();
    bound(decimalRun.length + stepRun.length, firstRun.length + floatRun.length);
    made ??= new Float64Array(vertices * stride);
    const points = made;
    const firsts = new XorSource(firstRun);
    const steps = new ByteSource(stepRun);
    const floats = new XorSource(floatRun);
    const divisor = scale >= 0 ? POW10[scale] : 1;
    let previous = 0;
    let at = 0;
    let list = 0;
    for (let row = 0; row < rows; row++) {
      const end = rowEnd(row);
      const isDecimal = bits !== null && (bits[row >> 3] & (1 << (row & 7))) !== 0;
      const isFirst = (firstBits[row >> 3] & (1 << (row & 7))) !== 0;
      if (isDecimal && isFirst)
        throw formatError('a row decimal at the scale and written from its first values');
      if (isDecimal && decimals) {
        for (; at < end; at++) {
          previous += decimals.int();
          if (Math.abs(previous) > MAX_DECIMAL_INTEGER)
            throw formatError('the integer of a decimal value out of its range');
          points[at * stride + d] = previous / divisor;
        }
      } else if (isFirst) {
        anyFirst = true;
        const dg = digits.uint();
        if (dg >= POW10.length) throw formatError(`digits of ${dg}`);
        let more = false;
        for (; list < rowListEnds[row]; list++) {
          const listEnd = listEnds[list];
          if (at === listEnd) continue;
          const v0 = firsts.get();
          points[at * stride + d] = v0;
          at++;
          let k = 0;
          for (; at < listEnd; at++) {
            more = true;
            k += steps.int();
            if (Math.abs(k) > MAX_STEP)
              throw formatError('a step from a first value out of its range');
            const residual = residuals.int();
            if (Math.abs(residual) > MAX_RESIDUAL) throw formatError('a residual out of its range');
            const v = withResidual(fromFirst(v0, k, dg), residual);
            if (!Number.isFinite(v))
              throw formatError('a value from a first value that is not finite');
            points[at * stride + d] = v;
          }
        }
        if (!more) throw formatError('a row written from its first values of no other value');
      } else {
        for (; at < end; at++) points[at * stride + d] = floats.get();
      }
      list = rowListEnds[row];
    }
    if (
      (decimals && !decimals.done) ||
      !digits.done ||
      !firsts.finished() ||
      !steps.done ||
      !residuals.done ||
      !floats.finished()
    )
      throw formatError('bytes are left after the points');
  }
  if (!anyFirst || !made) throw formatError('points from their first values of no row written so');
  return { name, depth, rows, offsets, points: made };
}

// === Whole values ===

function readWhole(r: ByteSource, n: number, name: string): ValueColumn {
  const form = r.byte();
  if (form !== 0 && form !== 1) throw formatError(`a form of a value column of ${form}`);
  const count = r.count();
  if (form === 0 ? count !== 1 : count < 1)
    throw formatError(`a column of the form ${form} of ${count} values`);
  const values = readDictionary(r, count);
  if (form === 0) return { type: 'value', name, values, valueIndex: null };
  // Every row has a byte at least, so nothing is made for more rows than there are bytes
  if (n > r.left) throw formatError('the bytes end early');
  const valueIndex = new Int32Array(n);
  // The values are in the order of their first row
  let named = 0;
  let holding = 0;
  for (let i = 0; i < n; i++) {
    const v = r.uint();
    if (v > named + 1) throw formatError('values out of the order of their rows');
    if (v > named) named = v;
    if (v > 0) holding++;
    valueIndex[i] = v - 1;
  }
  if (named !== count) throw formatError('a value no row holds');
  if (count === 1 && holding === n) throw formatError('the form 1 of one value every row holds');
  return { type: 'value', name, values, valueIndex };
}

// === Keyed values ===

function readKeyed(r: ByteSource, n: number, name: string): StructColumn {
  const keyCount = r.count(2);
  if (keyCount < 1) throw formatError('a struct column of no key');
  const keys: string[] = [];
  const columns: KeyValues[] = [];
  let previous: Uint8Array | null = null;
  for (let c = 0; c < keyCount; c++) {
    const key = r.run();
    if (previous && compareBytes(previous, key) >= 0)
      throw formatError('the keys of a struct column out of their order');
    previous = key;
    keys.push(nameOf(key));
    columns.push(readKey(r, n));
  }
  return { type: 'struct', name, keys, columns };
}

function readKey(r: ByteSource, n: number): KeyValues {
  const form = r.byte();
  if (form !== 0 && form !== 1) throw formatError(`a form of a column of ${form}`);
  let rows: Int32Array | null = null;
  let count = n;
  if (form === 1) {
    count = r.count();
    if (count > n) throw formatError('a sparse column of more entries than rows');
    rows = new Int32Array(count);
    let previous = -1;
    for (let k = 0; k < count; k++) {
      previous += r.uint() + 1;
      if (previous >= n) throw formatError('an entry past the rows');
      rows[k] = previous;
    }
  }
  const tagBytes = r.take(count);
  const integers = new ByteSource(r.run());
  const floats = new XorSource(r.run());
  const refSource = new ByteSource(r.run());
  const dictionaryCount = r.count();
  const dictionary = readDictionary(r, dictionaryCount);
  // The entries of the dictionary are in the order of the entries that name them
  let namedEntries = 0;
  let absent = 0;

  const tags = new Uint8Array(count);
  let numbers: Float64Array | null = null;
  let byteIndexes: Int32Array | null = null;
  for (let k = 0; k < count; k++) {
    const tag = tagBytes[k];
    if (tag > VALUE_OTHER) throw formatError(`a value of the tag ${tag}`);
    if (tag === VALUE_ABSENT && rows) throw formatError('an absent entry in a sparse column');
    tags[k] = tag;
    switch (tag) {
      case VALUE_INTEGER:
        numbers ??= new Float64Array(count);
        numbers[k] = integers.int();
        break;
      case VALUE_FLOAT:
        numbers ??= new Float64Array(count);
        numbers[k] = floats.get();
        if (numberTagOf(numbers[k]) !== VALUE_FLOAT)
          throw formatError('an integer under the tag of a float');
        break;
      case VALUE_STRING:
      case VALUE_NESTED:
      case VALUE_OTHER: {
        byteIndexes ??= new Int32Array(count);
        const ref = refSource.uint();
        if (ref >= dictionaryCount) throw formatError('a value out of the dictionary');
        if (ref > namedEntries) throw formatError('a dictionary out of the order of its entries');
        if (ref === namedEntries) namedEntries++;
        // A nested value is an array or an object, a value of another kind one of the kinds 8 to
        // 15 of the canonical bytes
        if (tag !== VALUE_STRING) {
          const kind =
            dictionary.offsets[ref] < dictionary.offsets[ref + 1]
              ? dictionary.bytes[dictionary.offsets[ref]]
              : -1;
          const nested = kind === 6 || kind === 7;
          const other = kind >= 8 && kind <= 15;
          if (tag === VALUE_NESTED ? !nested : !other) {
            throw formatError(`a value of the kind ${kind} under the tag ${tag}`);
          }
        }
        byteIndexes[k] = ref;
        break;
      }
      case VALUE_NULL:
      case VALUE_FALSE:
      case VALUE_TRUE:
        break;
      case VALUE_ABSENT:
        absent++;
        break;
    }
  }
  if (!integers.done || !floats.finished() || !refSource.done)
    throw formatError('bytes are left after a column');
  if (namedEntries !== dictionaryCount) throw formatError('an entry of a dictionary nothing names');
  const present = count - absent;
  if (present === 0) throw formatError('a key no row holds');
  if (present * 2 >= n !== (rows === null))
    throw formatError('a column of the form its number of entries does not give');
  return {
    form: rows ? 'sparse' : 'dense',
    length: n,
    rows,
    tags,
    numbers,
    byteIndexes,
    dictionary: byteIndexes ? dictionary : null,
  };
}

// === Revisions ===

function readRevisions(
  r: ByteSource,
  n: number,
  origins: readonly string[],
  nameOrigin: (index: number) => string,
): Revisions {
  const nameCount = r.count();
  const names: string[] = [];
  let previousName: Uint8Array | null = null;
  for (let k = 0; k < nameCount; k++) {
    const name = r.run();
    if (previousName && compareBytes(previousName, name) >= 0)
      throw formatError('the names of the cells out of their order');
    previousName = name;
    names.push(nameOf(name));
  }
  // The entries, each a run of rows of one revision of one name, in the order of their first
  // rows, then of their names
  const entryCount = r.count(6);
  const firstRows = new Int32Array(entryCount);
  const rowCounts = new Int32Array(entryCount);
  const cells = new Int32Array(entryCount);
  const serials = new Float64Array(entryCount);
  const originIndex = new Int32Array(entryCount);
  const numbers = new Float64Array(entryCount);
  let row = 0;
  let previousCell = -1;
  // Per name, the last row of its entry before and its revision
  const lastOf = new Map<number, readonly [number, number, number, number]>();
  for (let k = 0; k < entryCount; k++) {
    const step = r.uint();
    row += step;
    const more = r.uint();
    const cell = r.uint();
    const serial = r.uint();
    const origin = r.uint();
    const number = r.uint();
    if (row + more >= n) throw formatError('a revision past the rows');
    if (cell >= nameCount) throw formatError('a revision of a cell out of the names');
    nameOrigin(origin);
    if (k > 0 && step === 0 && cell <= previousCell)
      throw formatError('revisions out of their order');
    const last = lastOf.get(cell);
    if (last) {
      if (row <= last[0]) throw formatError('two revisions of a cell of a row');
      if (row === last[0] + 1 && serial === last[1] && origin === last[2] && number === last[3])
        throw formatError('a run of revisions that goes on the run of its name before it');
    }
    lastOf.set(cell, [row + more, serial, origin, number]);
    previousCell = cell;
    firstRows[k] = row;
    rowCounts[k] = more + 1;
    cells[k] = cell;
    serials[k] = serial;
    originIndex[k] = origin;
    numbers[k] = number;
  }
  if (lastOf.size !== nameCount) throw formatError('the name of a cell no entry is of');
  return { names, firstRows, rowCounts, cells, serials, origins, originIndex, numbers };
}
