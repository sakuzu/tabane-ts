// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Writes the bytes of a page of the Tabane format (SPEC.md of github.com/sakuzu/tabane,
 * "A page")
 *
 * Every choice the writer makes is fixed by the rows and their place, so the same input always
 * gives the same bytes, in every implementation of the format.
 *
 * A pure module, so it runs in a Worker as well.
 */

import { ByteSink, compareBytes, MAX_SAFE, utf8Of } from './bytes.js';
import { encodeCanonicalValue } from './canonical-value.js';
import {
  type CoordinateDimensions,
  isCoordinateDimensions,
  placesWithin,
  strideOf,
  unionDimensions,
} from './coordinates.js';
import { decimalAt, fewestDigits } from './decimals.js';
import { shown, TabaneError } from './error.js';
import { firstValueDigitsOf, stepOf } from './first-values.js';
import { originBytes, parseId, rowOfKey } from './ids.js';
import type { ColumnType, Revision, Row } from './types.js';
import { isKindValue, valueFromInput } from './value.js';
import {
  numberTagOf,
  VALUE_FALSE,
  VALUE_INTEGER,
  VALUE_NULL,
  VALUE_STRING,
  VALUE_TRUE,
  valueTagOf,
} from './value-column.js';
import { isWellFormed } from './value-kinds.js';
import { XorSink } from './xor.js';

/** The dimensions, by their number in the format */
export const DIMENSIONS: readonly CoordinateDimensions[] = ['xy', 'xyz', 'xym', 'xyzm'];

/** The types of the columns, by their number in the format */
export const COLUMN_TYPES: readonly ColumnType[] = ['shape', 'flag', 'value', 'struct'];

const hasOwn = Object.prototype.hasOwnProperty;

/** The most rows of a page */
export const MAX_PAGE_ROWS = 1 << 20;

/** The scale of the points of a form whose dimensions each have their own */
export const SCALE_OF_EACH_DIMENSION = -2;
/** The mark of the points of a form some of whose rows are written from their first values */
export const SCALE_FROM_FIRST_VALUES = -3;
/** The form of the keys of a place of the stem and the number of the first row */
export const KEYS_FOLLOW = 0;
/** The form of the keys of a place of the stem and the key of each row */
export const KEYS_OF_ROWS = 1;

/**
 * What a page is written from
 */
export interface PageInput {
  /**
   * Where its rows are: the parent of the rows that do not give their own (the empty string for
   * none), the key they follow, and the number of the first row (row `i` of the page, unless it has
   * a key of its own, has the key `stem` followed by `rowSuffixOf(first + i)`)
   */
  readonly place: { readonly parent: string; readonly stem: string; readonly first: number };
  /** The columns the rows hold values of, by their names */
  readonly columns: Readonly<Record<string, ColumnType>>;
  /** The dimensions of the rows that do not give their own (`xy` when omitted) */
  readonly dimensions?: CoordinateDimensions;
  readonly rows: readonly Row[];
}

function invalid(message: string): TabaneError {
  return new TabaneError('invalidInput', `Tabane: ${message}`);
}

/** The origins a page names, numbered in the order they are first named */
class Origins {
  readonly list: string[] = [];
  private readonly index = new Map<string, number>();

  of(origin: string): number {
    let i = this.index.get(origin);
    if (i === undefined) {
      i = this.list.length;
      this.list.push(origin);
      this.index.set(origin, i);
    }
    return i;
  }
}

function sameRevision(a: Revision, b: Revision): boolean {
  // A row without one is refused when its own run is written
  if (!a || !b) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function checkRow(row: Row): void {
  if (row === null || typeof row !== 'object') throw invalid(`not a row: ${shown(row)}`);
}

function checkRevision(r: Revision): void {
  if (
    !Array.isArray(r) ||
    r.length !== 3 ||
    !Number.isSafeInteger(r[0]) ||
    r[0] < 0 ||
    !Number.isSafeInteger(r[2]) ||
    r[2] < 0
  )
    throw invalid(`not a revision: ${shown(r)}`);
  originBytes(r[1]);
}

/** The revision of a cell of a row: an own property, as a cell may have any name (`constructor`) */
function revisionOf(row: Row, name: string): Revision | undefined {
  const revisions = row.revisions;
  return revisions && hasOwn.call(revisions, name) ? revisions[name] : undefined;
}

/** The types of the columns given, checked */
export function checkColumns(
  columns: Readonly<Record<string, ColumnType>>,
): Map<string, ColumnType> {
  const out = new Map<string, ColumnType>();
  if (columns === null || typeof columns !== 'object') throw invalid('the columns are not given');
  for (const name of Object.keys(columns)) {
    const type = columns[name];
    if (!isWellFormed(name)) throw invalid('the name of a column with a lone surrogate');
    if (!COLUMN_TYPES.includes(type)) throw invalid(`a column ${name} of the type ${shown(type)}`);
    out.set(name, type);
  }
  return out;
}

/** Rows of one parent that follow each other: the first of them and how many they are */
export interface ParentRun {
  readonly parent: string;
  readonly first: number;
  readonly rows: number;
}

/**
 * The rows cut where their parent changes
 *
 * @param parent The parent of the rows that do not give their own
 * @throws when the rows of a parent do not follow each other, or when a row of rows of two parents
 *   or more has no key of its own
 */
export function parentRunsOf(rows: readonly Row[], parent: string): ParentRun[] {
  const out: ParentRun[] = [];
  const seen = new Set<string>();
  const parentOf = (row: Row): string => {
    checkRow(row);
    return row.parent === undefined || row.parent === '' ? parent : row.parent;
  };
  for (let first = 0; first < rows.length; ) {
    const own = parentOf(rows[first]);
    if (typeof own !== 'string' || !isWellFormed(own))
      throw invalid(
        `the parent of the row ${shown(rows[first].id)} is not a string of well-formed Unicode`,
      );
    if (seen.has(own)) throw invalid(`the rows of the parent ${own} do not follow each other`);
    seen.add(own);
    let count = 1;
    while (first + count < rows.length && parentOf(rows[first + count]) === own) count++;
    out.push({ parent: own, first, rows: count });
    first += count;
  }
  if (out.length > 1) {
    for (const row of rows) {
      if (row.key === undefined || row.key === '')
        throw invalid(
          `the row ${shown(row.id)} of rows of two parents or more has no key of its own`,
        );
    }
  }
  return out;
}

/**
 * Writes the places of the rows, one per parent: each in the form 0 when the keys of its rows are
 * the stem and numbers that follow each other, else with the key of each row
 */
function writePlaces(out: ByteSink, place: PageInput['place'], rows: readonly Row[]): void {
  const { first } = place;
  if (!Number.isSafeInteger(first) || first < 0 || first > MAX_SAFE - rows.length)
    throw invalid(`not the number of a row: ${place.first}`);
  // The number of each row, -1 for a key of its own
  const numbers = rows.map((row, r) => {
    const key = row.key;
    if (key === undefined || key === '') return place.first + r;
    if (typeof key !== 'string' || !isWellFormed(key))
      throw invalid(`the key of the row ${shown(row.id)} is not a string of well-formed Unicode`);
    return rowOfKey(key, place.stem);
  });
  const runs = parentRunsOf(rows, place.parent);
  out.uint(runs.length);
  for (const run of runs) {
    const end = run.first + run.rows;
    out.uint(run.rows);
    out.string(run.parent);
    const from = numbers[run.first];
    let follow = from >= 0;
    for (let r = run.first; r < end && follow; r++) follow = numbers[r] === from + (r - run.first);
    if (follow) {
      out.byte(KEYS_FOLLOW);
      out.string(place.stem);
      out.uint(from);
      continue;
    }
    out.byte(KEYS_OF_ROWS);
    out.string(place.stem);
    for (let r = run.first; r < end; r++) {
      out.uint(numbers[r] + 1);
      if (numbers[r] < 0) out.string(rows[r].key as string);
    }
  }
}

/**
 * The bytes of a page
 *
 * @throws `TabaneError` with the code `invalidInput` when a row cannot be written
 */
export function writePage(input: PageInput): Uint8Array {
  const dimensions = input.dimensions ?? 'xy';
  if (!isCoordinateDimensions(dimensions)) throw invalid(`dimensions of ${shown(dimensions)}`);
  const dimensionsOf = (row: Row): CoordinateDimensions => {
    const dims = row.dimensions ?? dimensions;
    if (!isCoordinateDimensions(dims))
      throw invalid(`the row ${row.id} of the dimensions ${shown(dims)}`);
    return dims;
  };
  const { rows, place } = input;
  const n = rows.length;
  if (n === 0) throw invalid('a page holds at least one row');
  if (n > MAX_PAGE_ROWS) throw invalid(`a page of ${n} rows, more than ${MAX_PAGE_ROWS}`);
  if (typeof place.stem !== 'string' || !isWellFormed(place.stem))
    throw invalid('the stem is not a string of well-formed Unicode');
  for (const row of rows) checkRow(row);
  const types = checkColumns(input.columns);
  const out = new ByteSink(n * 64);
  const origins = new Origins();

  // The ids, as runs: `[origin, first, count]` for a run of numbered ids, `[-1, text, 1]` for a
  // text id (its text in `textIds`)
  const idRuns: number[] = [];
  const textIds: string[] = [];
  for (let i = 0; i < n; ) {
    const text = rows[i].id;
    const id = parseId(text);
    if (!id) {
      if (typeof text !== 'string' || text.length === 0 || !isWellFormed(text))
        throw invalid(`not an id: ${shown(text)}`);
      idRuns.push(-1, textIds.length, 1);
      textIds.push(text);
      i++;
      continue;
    }
    let len = 1;
    while (i + len < n) {
      const next = parseId(rows[i + len].id);
      if (!next || next.origin !== id.origin || next.number !== id.number + len) break;
      len++;
    }
    idRuns.push(origins.of(id.origin), id.number, len);
    i += len;
  }

  // What created the rows, as runs
  const createdRuns: number[] = [];
  const withCreated = rows.filter((r) => r.created !== undefined).length;
  if (withCreated !== 0 && withCreated !== n)
    throw invalid('every row of a page says what created it, or none does');
  if (withCreated === n) {
    for (let i = 0; i < n; ) {
      const created = rows[i].created as Revision;
      checkRevision(created);
      let len = 1;
      while (i + len < n && sameRevision(rows[i + len].created as Revision, created)) len++;
      createdRuns.push(created[0], origins.of(created[1]), created[2], len);
      i += len;
    }
  }

  // The cells changed after their rows were created
  const cellNames = new Set<string>();
  for (const row of rows) {
    if (!row.revisions) continue;
    for (const [name, r] of Object.entries(row.revisions)) {
      if (!isWellFormed(name)) throw invalid('the name of a cell with a lone surrogate');
      checkRevision(r);
      cellNames.add(name);
    }
  }
  const names = sortedByUtf8([...cellNames]);
  // Per name, the longest runs of rows that follow each other and hold the same revision of it;
  // the entries in the order of their first rows, then of their names
  const runs: (readonly [row: number, cell: number, count: number, revision: Revision])[] = [];
  names.forEach((name, cell) => {
    for (let r = 0; r < n; ) {
      const revision = revisionOf(rows[r], name);
      if (!revision) {
        r++;
        continue;
      }
      let len = 1;
      while (r + len < n) {
        const next = revisionOf(rows[r + len], name);
        if (!next || !sameRevision(next, revision)) break;
        len++;
      }
      runs.push([r, cell, len, revision]);
      r += len;
    }
  });
  runs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const revisionEntries: number[] = [];
  for (const [r, cell, len, revision] of runs) {
    revisionEntries.push(r, len - 1, cell, revision[0], origins.of(revision[1]), revision[2]);
  }

  // The values of the rows, by their columns
  const held = new Map<string, number[]>();
  const shapeOf = new Int32Array(n).fill(-1);
  const shapeColumns: string[] = [];
  rows.forEach((row, r) => {
    const values = row.values;
    if (values === undefined) return;
    if (values === null || typeof values !== 'object')
      throw invalid(`the values of the row ${row.id}`);
    for (const name of Object.keys(values)) {
      const v = values[name];
      if (v === undefined) continue;
      const type = types.get(name);
      if (type === undefined) throw invalid(`the row ${row.id} holds a column not given: ${name}`);
      // A null is a value of a `value` column only
      if (v === null && type !== 'value') continue;
      if (!holdsValue(type, v, row.id, name)) continue;
      if (type === 'shape') {
        let c = shapeColumns.indexOf(name);
        if (c < 0) {
          c = shapeColumns.length;
          shapeColumns.push(name);
        }
        if (shapeOf[r] >= 0 && shapeOf[r] !== c)
          throw invalid(`the row ${row.id} holds a value in two shape columns`);
        shapeOf[r] = c;
      }
      let list = held.get(name);
      if (!list) {
        list = [];
        held.set(name, list);
      }
      list.push(r);
    }
  });

  // Every origin is numbered by now (the ids, what created the rows, the revisions, in this order):
  // the table of the origins, then the ids
  out.uint(n);
  out.uint(origins.list.length);
  for (const origin of origins.list) out.bytes(originBytes(origin));
  out.uint(idRuns.length / 3);
  for (let k = 0; k < idRuns.length; k += 3) {
    if (idRuns[k] < 0) {
      out.uint(0);
      out.string(textIds[idRuns[k + 1]]);
    } else {
      out.uint(idRuns[k] + 1);
      out.uint(idRuns[k + 1]);
      out.uint(idRuns[k + 2]);
    }
  }

  writePlaces(out, place, rows);

  // What created the rows
  if (createdRuns.length === 0) {
    out.byte(0);
  } else {
    out.byte(1);
    out.uint(createdRuns.length / 4);
    for (const v of createdRuns) out.uint(v);
  }

  // The deleted rows
  if (rows.some((row) => row.deleted === true)) {
    out.byte(1);
    out.bytes(bitsOf(n, (i) => rows[i].deleted === true));
  } else {
    out.byte(0);
  }

  // The dimensions of each row that holds a shape, and of the page: those of its rows together
  const rowDimensions: (CoordinateDimensions | null)[] = rows.map((row, r) =>
    shapeOf[r] >= 0 ? dimensionsOf(row) : null,
  );
  let pageDimensions: CoordinateDimensions = 'xy';
  for (const dims of rowDimensions)
    if (dims) pageDimensions = unionDimensions(pageDimensions, dims);

  // The columns a row holds a value of, in the order of their names
  const columns = sortedByUtf8([...held.keys()]);
  out.uint(columns.length);
  for (const name of columns) {
    const type = types.get(name) as ColumnType;
    const holding = held.get(name) as number[];
    out.string(name);
    out.byte(COLUMN_TYPES.indexOf(type));
    switch (type) {
      case 'shape':
        writeShapes(out, rows, name, holding, rowDimensions, pageDimensions);
        break;
      case 'flag': {
        const bits = new Uint8Array((n + 7) >> 3);
        for (const r of holding) bits[r >> 3] |= 1 << (r & 7);
        out.bytes(bits);
        break;
      }
      case 'value':
        writeWhole(out, rows, name, holding);
        break;
      case 'struct':
        writeKeyed(out, rows, name, holding);
        break;
    }
  }

  // The cells changed after their rows were created
  out.uint(names.length);
  for (const name of names) out.string(name);
  out.uint(revisionEntries.length / 6);
  let previousRow = 0;
  for (let k = 0; k < revisionEntries.length; k += 6) {
    const row = revisionEntries[k];
    out.uint(row - previousRow);
    previousRow = row;
    for (let j = 1; j < 6; j++) out.uint(revisionEntries[k + j]);
  }

  return out.finish();
}

/** The bits of the rows that have something, row `r` at bit `r % 8` of byte `r / 8` */
function bitsOf(n: number, has: (row: number) => boolean): Uint8Array {
  const bits = new Uint8Array((n + 7) >> 3);
  for (let i = 0; i < n; i++) if (has(i)) bits[i >> 3] |= 1 << (i & 7);
  return bits;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || isKindValue(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Whether a value given in a column is a value the row holds (`false` in a `flag` column and the
 * empty object in a `struct` column are not)
 *
 * @throws when the value cannot be a value of the column
 */
function holdsValue(type: ColumnType, v: unknown, id: string, name: string): boolean {
  switch (type) {
    case 'flag':
      if (typeof v !== 'boolean') throw invalid(`the flag ${name} of the row ${id} is not one`);
      return v;
    case 'struct':
      if (!isPlainObject(v)) throw invalid(`the value of ${name} of the row ${id} is no object`);
      return Object.keys(v).some((key) => v[key] !== undefined);
    case 'shape':
      checkShape(v, id, name);
      return true;
    case 'value':
      return true;
  }
}

function checkShape(v: unknown, id: string, name: string): void {
  const shape = v as { name?: unknown; depth?: unknown; points?: unknown };
  if (
    v === null ||
    typeof v !== 'object' ||
    typeof shape.name !== 'string' ||
    !(shape.depth === 0 || shape.depth === 1 || shape.depth === 2 || shape.depth === 3) ||
    !Array.isArray(shape.points)
  )
    throw invalid(`the value of ${name} of the row ${id} is not a shape`);
  if (!isWellFormed(shape.name)) throw invalid(`the name of a shape with a lone surrogate`);
}

/** Strings in the order of their UTF-8 */
export function sortedByUtf8(list: string[]): string[] {
  const keyed = list.map((s) => [utf8Of(s), s] as const);
  keyed.sort((a, b) => compareBytes(a[0], b[0]));
  return keyed.map((k) => k[1]);
}

/** A key of a map for bytes */
function bytesKey(b: Uint8Array): string {
  let s = '';
  for (let k = 0; k < b.length; k += 4096) {
    s += String.fromCharCode(...b.subarray(k, k + 4096));
  }
  return s;
}

// === Shapes ===

/** The shapes of one form being written */
interface Form {
  readonly name: string;
  readonly depth: number;
  /** The counts of each level, outermost first */
  readonly levels: ByteSink[];
  /** The values of the points, interleaved */
  readonly values: number[];
  /** Where the points of each row of the form end, in points */
  readonly rowEnds: number[];
  /** Where each list of points (of the deepest level; the point of a shape of depth 0) ends */
  readonly listEnds: number[];
  /** Where the lists of each row of the form end, in lists */
  readonly rowLists: number[];
}

function writeShapes(
  out: ByteSink,
  rows: readonly Row[],
  column: string,
  holding: readonly number[],
  rowDimensions: readonly (CoordinateDimensions | null)[],
  dimensions: CoordinateDimensions,
): void {
  const n = rows.length;
  const stride = strideOf(dimensions);
  const forms: Form[] = [];
  const formOf = new Map<string, number>();
  const rowForm = new Uint8Array(n);
  for (const r of holding) {
    const row = rows[r];
    const shape = (row.values as Record<string, unknown>)[column] as {
      name: string;
      depth: number;
      points: unknown;
    };
    const key = `${shape.depth}:${shape.name}`;
    let f = formOf.get(key);
    if (f === undefined) {
      if (forms.length >= 255) throw invalid(`more than 255 forms of shapes in a page`);
      f = forms.length;
      forms.push({
        name: shape.name,
        depth: shape.depth,
        levels: Array.from({ length: shape.depth }, () => new ByteSink()),
        values: [],
        rowEnds: [],
        listEnds: [],
        rowLists: [],
      });
      formOf.set(key, f);
    }
    rowForm[r] = f + 1;
    const form = forms[f];
    const rowDims = rowDimensions[r] as CoordinateDimensions;
    try {
      addShape(form, shape.points, placesWithin(rowDims, dimensions), stride, rowDims);
    } catch (e) {
      throw invalid(
        `the shape ${column} of the row ${row.id}: ${(e as Error).message.replace(/^Tabane: /, '')}`,
      );
    }
    form.rowEnds.push(form.values.length / stride);
    form.rowLists.push(form.listEnds.length);
  }
  out.byte(DIMENSIONS.indexOf(dimensions));
  out.uint(forms.length);
  for (const form of forms) {
    out.string(form.name);
    out.byte(form.depth);
  }
  out.bytes(rowForm);
  for (const form of forms) {
    for (const level of form.levels) out.run(level.finish());
    writePoints(
      out,
      Float64Array.from(form.values),
      form.rowEnds,
      form.listEnds,
      form.rowLists,
      stride,
    );
  }
}

/**
 * Adds the points of a shape to its form, and the counts of its levels: each value of a point at
 * its place in the dimensions of the page, NaN at the others
 */
function addShape(
  form: Form,
  points: unknown,
  places: readonly number[],
  stride: number,
  dimensions: CoordinateDimensions,
): void {
  const add = (v: unknown, level: number): void => {
    if (level === form.depth) {
      addPoint(form.values, v, places, stride, dimensions);
      if (form.depth === 0) form.listEnds.push(form.values.length / stride);
      return;
    }
    if (!Array.isArray(v)) throw invalid('a list that is not one');
    form.levels[level].uint(v.length);
    for (const item of v) add(item, level + 1);
    if (level === form.depth - 1) form.listEnds.push(form.values.length / stride);
  };
  add(points, 0);
}

function addPoint(
  values: number[],
  point: unknown,
  places: readonly number[],
  stride: number,
  dimensions: CoordinateDimensions,
): void {
  if (!Array.isArray(point)) throw invalid('a point that is not a list of numbers');
  if (point.length !== places.length)
    throw invalid(`a point of ${point.length} values, of a row of ${dimensions}`);
  const at = values.length;
  for (let k = 0; k < stride; k++) values.push(Number.NaN);
  for (let k = 0; k < places.length; k++) {
    const v = point[k];
    if (typeof v !== 'number') throw invalid('a point that is not a list of numbers');
    values[at + places[k]] = v;
  }
}

/**
 * Writes the points of a form: the scale and the bits of each dimension, shared when every
 * dimension has the same, and the rows written from the first value of each of their lists
 */
function writePoints(
  out: ByteSink,
  values: Float64Array,
  rowEnds: readonly number[],
  listEnds: readonly number[],
  rowLists: readonly number[],
  stride: number,
): void {
  const rows = rowEnds.length;
  const bytes = (rows + 7) >> 3;
  // The fewest digits of the values of each dimension of each row (-1 when one is not decimal)
  const scales: number[] = [];
  const bits: Uint8Array[] = [];
  for (let d = 0; d < stride; d++) {
    const fewest = new Int8Array(rows);
    let scale = -1;
    let start = 0;
    for (let r = 0; r < rows; r++) {
      let most = 0;
      for (let p = start; p < rowEnds[r] && most >= 0; p++) {
        const f = fewestDigits(values[p * stride + d]);
        most = f < 0 ? -1 : Math.max(most, f);
      }
      fewest[r] = most;
      if (most > scale) scale = most;
      start = rowEnds[r];
    }
    const set = new Uint8Array(bytes);
    if (scale >= 0) {
      start = 0;
      for (let r = 0; r < rows; r++) {
        let decimal = fewest[r] >= 0;
        for (let p = start; p < rowEnds[r] && decimal; p++) {
          if (decimalAt(values[p * stride + d], scale) === null) decimal = false;
        }
        if (decimal) set[r >> 3] |= 1 << (r & 7);
        start = rowEnds[r];
      }
    }
    scales.push(scale);
    bits.push(set);
  }
  // The digits of each row of each dimension written from the first value of each of its lists
  // (-1 for a row not written so): the rows whose bit is not set and that can be
  const firstDigits: Int8Array[] = [];
  let anyFirst = false;
  for (let d = 0; d < stride; d++) {
    const digits = new Int8Array(rows).fill(-1);
    let start = 0;
    for (let r = 0; r < rows; r++) {
      if (!(bits[d][r >> 3] & (1 << (r & 7)))) {
        const lists = listEnds.slice(r === 0 ? 0 : rowLists[r - 1], rowLists[r]);
        digits[r] = firstValueDigitsOf(values, start, lists, stride, d);
        if (digits[r] >= 0) anyFirst = true;
      }
      start = rowEnds[r];
    }
    firstDigits.push(digits);
  }
  const shared = scales.every(
    (s, d) => s === scales[0] && bits[d].every((b, k) => b === bits[0][k]),
  );
  const decimalsOf = (d: number): Uint8Array => {
    const sink = new ByteSink();
    let previous = 0;
    let start = 0;
    for (let r = 0; r < rows; r++) {
      if (bits[d][r >> 3] & (1 << (r & 7))) {
        for (let p = start; p < rowEnds[r]; p++) {
          const k = decimalAt(values[p * stride + d], scales[d]) as number;
          sink.int(k - previous);
          previous = k;
        }
      }
      start = rowEnds[r];
    }
    return sink.finish();
  };
  const floatsOf = (d: number): Uint8Array => {
    const sink = new XorSink();
    let start = 0;
    for (let r = 0; r < rows; r++) {
      if (!(bits[d][r >> 3] & (1 << (r & 7))) && firstDigits[d][r] < 0) {
        for (let p = start; p < rowEnds[r]; p++) sink.put(values[p * stride + d]);
      }
      start = rowEnds[r];
    }
    return sink.finish();
  };
  if (anyFirst) {
    out.int(SCALE_FROM_FIRST_VALUES);
    for (let d = 0; d < stride; d++) {
      out.int(scales[d]);
      if (scales[d] >= 0) {
        out.bytes(bits[d]);
        out.run(decimalsOf(d));
      }
      writeFromFirstValues(out, values, rowEnds, listEnds, rowLists, stride, d, firstDigits[d]);
      out.run(floatsOf(d));
    }
    return;
  }
  if (shared) {
    out.int(scales[0]);
    if (scales[0] >= 0) {
      out.bytes(bits[0]);
      for (let d = 0; d < stride; d++) out.run(decimalsOf(d));
    }
    for (let d = 0; d < stride; d++) out.run(floatsOf(d));
    return;
  }
  out.int(SCALE_OF_EACH_DIMENSION);
  for (let d = 0; d < stride; d++) {
    out.int(scales[d]);
    if (scales[d] >= 0) {
      out.bytes(bits[d]);
      out.run(decimalsOf(d));
    }
    out.run(floatsOf(d));
  }
}

/**
 * Writes the rows of a dimension written from the first value of each of their lists: the byte 0
 * when there is none, else 1, their bits, their digits, the first value of each of their lists
 * that has a point, the differences of the steps of the other values and their residuals
 */
function writeFromFirstValues(
  out: ByteSink,
  values: Float64Array,
  rowEnds: readonly number[],
  listEnds: readonly number[],
  rowLists: readonly number[],
  stride: number,
  d: number,
  digitsOf: Int8Array,
): void {
  const rows = rowEnds.length;
  if (digitsOf.every((digits) => digits < 0)) {
    out.byte(0);
    return;
  }
  const bits = new Uint8Array((rows + 7) >> 3);
  const digits = new ByteSink();
  const firsts = new XorSink();
  const steps = new ByteSink();
  const residuals = new ByteSink();
  let start = 0;
  for (let r = 0; r < rows; r++) {
    const dg = digitsOf[r];
    if (dg >= 0) {
      bits[r >> 3] |= 1 << (r & 7);
      digits.uint(dg);
      let from = start;
      for (let l = r === 0 ? 0 : rowLists[r - 1]; l < rowLists[r]; l++) {
        const end = listEnds[l];
        if (end === from) continue;
        const first = values[from * stride + d];
        firsts.put(first);
        let previous = 0;
        for (let p = from + 1; p < end; p++) {
          const [k, residual] = stepOf(values[p * stride + d], first, dg) as [number, number];
          steps.int(k - previous);
          previous = k;
          residuals.int(residual);
        }
        from = end;
      }
    }
    start = rowEnds[r];
  }
  out.byte(1);
  out.bytes(bits);
  out.run(digits.finish());
  out.run(firsts.finish());
  out.run(steps.finish());
  out.run(residuals.finish());
}

// === Whole values ===

function writeWhole(
  out: ByteSink,
  rows: readonly Row[],
  column: string,
  holding: readonly number[],
): void {
  const n = rows.length;
  const entries: Uint8Array[] = [];
  const index = new Map<string, number>();
  const rowValues = new Uint32Array(n);
  for (const r of holding) {
    let bytes: Uint8Array;
    try {
      bytes = encodeCanonicalValue((rows[r].values as Record<string, unknown>)[column]);
    } catch (e) {
      throw invalid(`the value of ${column} of the row ${rows[r].id}: ${(e as Error).message}`);
    }
    const key = bytesKey(bytes);
    let v = index.get(key);
    if (v === undefined) {
      v = entries.length;
      entries.push(bytes);
      index.set(key, v);
    }
    rowValues[r] = v + 1;
  }
  const same = entries.length === 1 && holding.length === n;
  out.byte(same ? 0 : 1);
  out.uint(entries.length);
  for (const bytes of entries) out.run(bytes);
  if (!same) for (const v of rowValues) out.uint(v);
}

// === Keyed values ===

interface KeyInput {
  readonly key: string;
  /** The rows that hold the key, ascending, and their values */
  readonly rows: number[];
  readonly values: unknown[];
}

function writeKeyed(
  out: ByteSink,
  rows: readonly Row[],
  column: string,
  holding: readonly number[],
): void {
  const keys = new Map<string, KeyInput>();
  for (const r of holding) {
    const object = (rows[r].values as Record<string, unknown>)[column] as Record<string, unknown>;
    for (const key of Object.keys(object)) {
      const value = object[key];
      if (value === undefined) continue;
      if (!isWellFormed(key)) throw invalid('a key with a lone surrogate');
      let entry = keys.get(key);
      if (!entry) {
        entry = { key, rows: [], values: [] };
        keys.set(key, entry);
      }
      entry.rows.push(r);
      entry.values.push(value);
    }
  }
  const sorted = sortedByUtf8([...keys.keys()]);
  out.uint(sorted.length);
  for (const key of sorted) writeKey(out, keys.get(key) as KeyInput, rows.length);
}

function writeKey(out: ByteSink, column: KeyInput, length: number): void {
  const present = column.rows.length;
  const dense = present * 2 >= length;
  out.string(column.key);
  out.byte(dense ? 0 : 1);
  const count = dense ? length : present;
  const tags = new Uint8Array(count);
  const integers = new ByteSink();
  const floats = new XorSink();
  const refs = new ByteSink();
  const dictionary: Uint8Array[] = [];
  const dictionaryIndex = new Map<string, number>();
  if (!dense) {
    out.uint(present);
    let previous = -1;
    for (const r of column.rows) {
      out.uint(r - previous - 1);
      previous = r;
    }
  }
  column.rows.forEach((r, k) => {
    const entry = dense ? r : k;
    const given = column.values[k];
    // A bigint is written as the number or the big integer it is
    const v =
      typeof given === 'bigint' ? valueFromInput(given, `a value of the key ${column.key}`) : given;
    if (v === null) {
      tags[entry] = VALUE_NULL;
    } else if (v === false) {
      tags[entry] = VALUE_FALSE;
    } else if (v === true) {
      tags[entry] = VALUE_TRUE;
    } else if (typeof v === 'number') {
      // NaN, the infinities and -0 are floats
      tags[entry] = numberTagOf(v);
      if (tags[entry] === VALUE_INTEGER) integers.int(v);
      else floats.put(v);
    } else {
      let bytes: Uint8Array;
      if (typeof v === 'string') {
        if (!isWellFormed(v))
          throw invalid(`a string with a lone surrogate of the key ${column.key}`);
        tags[entry] = VALUE_STRING;
        bytes = utf8Of(v);
      } else {
        // A value of a kind of its own (a date, a reference, bytes, ...) is other than nested
        tags[entry] = valueTagOf(v);
        try {
          bytes = encodeCanonicalValue(v);
        } catch (e) {
          throw invalid(`a value of the key ${column.key}: ${(e as Error).message}`);
        }
      }
      const key = bytesKey(bytes);
      let ref = dictionaryIndex.get(key);
      if (ref === undefined) {
        ref = dictionary.length;
        dictionary.push(bytes);
        dictionaryIndex.set(key, ref);
      }
      refs.uint(ref);
    }
  });
  out.bytes(tags);
  out.run(integers.finish());
  out.run(floats.finish());
  out.run(refs.finish());
  out.uint(dictionary.length);
  for (const bytes of dictionary) out.run(bytes);
}
