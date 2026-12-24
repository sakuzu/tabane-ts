// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The types of the Tabane format (SPEC.md of github.com/sakuzu/tabane)
 *
 * A pure module (types only), so it runs in a Worker as well.
 */

import type { CoordinateDimensions } from './coordinates.js';
import type { ByteColumn } from './utf8-column.js';
import type { StructValues } from './value-column.js';

/**
 * A revision: what changed a row or a cell, as three numbers the user of the format gives
 * meaning to. `serial` orders the revisions, `origin` names where the change was
 * made (13 digits of base 32, as the origin of an id), and `number` counts the changes of that
 * origin.
 */
export type Revision = readonly [serial: number, origin: string, number: number];

/**
 * The type of a column: `shape` (points nested 0 to 3 deep, with a name), `flag` (a flag a row
 * has or not), `value` (one value per row, as a whole) or `struct` (an object per row, written as a
 * column per key)
 */
export type ColumnType = 'shape' | 'flag' | 'value' | 'struct';

/**
 * A point: a number per dimension
 */
export type Point = readonly number[];

/**
 * The points of a shape, nested as deep as the shape: a point (depth 0), a list of points
 * (depth 1), a list of such lists (depth 2), or a list of those (depth 3)
 */
export type ShapePoints =
  | Point
  | readonly Point[]
  | readonly (readonly Point[])[]
  | readonly (readonly (readonly Point[])[])[];

/**
 * The value of a row in a `shape` column: points nested `depth` deep, with a name the user of the
 * format gives (the empty string for a shape without one). The format keeps the points as they are
 * given: it neither closes nor opens a list
 */
export interface Shape {
  /** Its name (the empty string for none) */
  readonly name: string;
  /** How many lists the points are in: 0 for one point, 1 for a list of points, and so on */
  readonly depth: 0 | 1 | 2 | 3;
  /** The points, nested `depth` deep */
  readonly points: ShapePoints;
}

/**
 * A row given to the writer of a page
 */
export interface Row {
  /**
   * The id of the row: a numbered id as text (the origin, `-`, the number in base 32), or a text
   * id, a string of one or more characters the user of the format gives (a string that is the
   * text of a numbered id is that numbered id)
   */
  readonly id: string;
  /**
   * The id of the parent of the row. A row read back always has it (the empty string for none).
   * Given to the writer, a row without it (or of the empty string) is under the parent of its page
   * or block input. The rows of a parent follow each other
   */
  readonly parent?: string;
  /**
   * The key of the row. A row read back always has it. Given to the writer, a row without it (or
   * of the empty string) has the key its place gives: the stem of its page and the suffix of
   * its number. Rows of two parents or more each have a key of their own
   */
  readonly key?: string;
  /** Whether the row is deleted (kept for what refers to it) */
  readonly deleted?: boolean;
  /** What created the row (every row of a page has one, or none has) */
  readonly created?: Revision;
  /** The revision of each cell changed after the row was created, by the name of the cell */
  readonly revisions?: Readonly<Record<string, Revision>>;
  /**
   * The dimensions of the points of its shape. Every point has one value per dimension, in their
   * order: x, y, then z when the row has it, then m when the row has it. Given to the writer, a
   * row without them has those of its page or block input (`xy` when that gives none): the writer
   * never takes them from the points. A row read back does not have them: a page does not write
   * them, and gives the points in the dimensions of its rows together
   */
  readonly dimensions?: CoordinateDimensions;
  /**
   * The values of the row by the name of their column: a {@link Shape} in a `shape` column,
   * `true` in a `flag` column for a row that has the flag, a value in a `value` column, an object
   * in a `struct` column. A row holds no value in a column it does not name, and the same holds
   * for null in a `shape`, a `flag` or a `struct` column, for `false` in a `flag` column and for
   * the empty object in a `struct` column. Null in a `value` column is the value null
   */
  readonly values?: Readonly<Record<string, unknown>>;
}

/**
 * Where rows of a page that follow each other are: under one parent, after the key `stem`, row `i`
 * of them having the key `stem` followed by the suffix of `first + i` (`rowSuffixOf`), or the key
 * `keys[i]` when the page writes the key of each
 */
export interface Place {
  /** The number of rows (at least 1) */
  readonly rows: number;
  /** The id of the parent of the rows (the empty string for none) */
  readonly parent: string;
  /** The key the rows follow (the same in every place of a block) */
  readonly stem: string;
  /** The number of the first of the rows after the stem (0 when the page writes their keys) */
  readonly first: number;
  /** The key of each of the rows, when the page writes them (null: they follow from `first`) */
  readonly keys: readonly string[] | null;
}

/**
 * The cells changed after their row was created, as runs of rows
 *
 * An entry gives one revision of one cell to rows that follow each other, `rowCounts` of them from
 * `firstRows`. The entries are in the order of their first rows, then of the names. The rows of
 * entries of two cells may overlap, those of entries of one cell do not.
 */
export interface Revisions {
  /** The names of the cells, in the order of their UTF-8 */
  readonly names: readonly string[];
  /** The first row of each entry */
  readonly firstRows: Int32Array;
  /** How many rows each entry covers (at least 1) */
  readonly rowCounts: Int32Array;
  /** The name of each entry, as an index into `names` */
  readonly cells: Int32Array;
  /** The revision of each entry */
  readonly serials: Float64Array;
  /** The origins of the revisions, each once */
  readonly origins: readonly string[];
  /** The origin of each entry, as an index into `origins` */
  readonly originIndex: Int32Array;
  readonly numbers: Float64Array;
}

/**
 * The shapes of one form of a `shape` column: the rows of one name and one depth
 *
 * The points of row `r` of the form are those from `offsets` followed level by level from `r`:
 * at depth 0 the point `r`; at depth 1 the points `offsets[0][r]` to `offsets[0][r + 1]`; at
 * depth 2 the lists `offsets[0][r]` to `offsets[0][r + 1]`, list `l` the points `offsets[1][l]`
 * to `offsets[1][l + 1]`; at depth 3 one level more.
 */
export interface ShapeForm {
  /** The name of the shapes (the empty string for shapes without one) */
  readonly name: string;
  /** The depth of the shapes */
  readonly depth: 0 | 1 | 2 | 3;
  /** The number of rows of the form */
  readonly rows: number;
  /**
   * The offset array of each level, outermost first (`depth` of them): an entry per entry of the
   * level above and one more, from 0, never decreasing
   */
  readonly offsets: readonly Int32Array[];
  /** The points, interleaved: the values of the dimensions of each point in their order */
  readonly points: Float64Array;
}

/**
 * A `shape` column read
 */
export interface ShapeColumn {
  readonly type: 'shape';
  readonly name: string;
  /**
   * The dimensions of its points: those of the rows of the page together. A point of a row of
   * fewer dimensions has NaN at the others
   */
  readonly dimensions: CoordinateDimensions;
  /** The forms, in the order of their first row */
  readonly forms: readonly ShapeForm[];
  /** The form of each row, as an index into `forms` (-1 for a row without a shape) */
  readonly formIndex: Int16Array;
  /** The row of each row within its form */
  readonly formRow: Int32Array;
}

/**
 * A `flag` column read: a bit per row of the rows that have the flag, row `r` at bit `r % 8` of
 * byte `r / 8`
 */
export interface FlagColumn {
  readonly type: 'flag';
  readonly name: string;
  readonly bits: Uint8Array;
}

/**
 * A `value` column read: the values as their canonical bytes, each different value once, and the
 * value of each row
 */
export interface ValueColumn {
  readonly type: 'value';
  readonly name: string;
  /** The canonical bytes of each value, in the order of its first row */
  readonly values: ByteColumn;
  /**
   * The value of each row, as an index into `values` (-1 for a row that holds no value); null when
   * every row holds the first value
   */
  readonly valueIndex: Int32Array | null;
}

/**
 * A `struct` column read: a column of values per key
 */
export interface StructColumn extends StructValues {
  readonly type: 'struct';
  readonly name: string;
}

/**
 * A column of a page read
 */
export type Column = ShapeColumn | FlagColumn | ValueColumn | StructColumn;

/**
 * A page read: its rows as columns, without an object per row
 */
export interface Page {
  /** The number of rows */
  readonly length: number;
  /**
   * The ids of the rows as runs: `[origin, first number, count]` for a run of numbered ids, and
   * `[text, 0, 1]` for the text id of one row
   */
  readonly ids: readonly (readonly [origin: string, first: number, count: number])[];
  /**
   * The places of the rows, in their order: each covers the rows of one parent, and together they
   * cover every row of the page. No two are of one parent
   */
  readonly places: readonly Place[];
  /** What created each row, as runs `[revision, count]` (null: what added the page) */
  readonly created: readonly (readonly [revision: Revision, count: number])[] | null;
  /** A bit per row of the deleted rows (null when none is) */
  readonly deleted: Uint8Array | null;
  /** The columns, in the order of the UTF-8 of their names */
  readonly columns: readonly Column[];
  /** The revisions of the cells changed after their rows were created */
  readonly revisions: Revisions;
}
