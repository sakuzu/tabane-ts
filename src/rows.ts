// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A page read as rows, and what a reader makes of its runs: the keys of its rows and its flags
 *
 * A pure module, so it runs in a Worker as well.
 */

import { formatError } from './bytes.js';
import { decodeCanonicalValue } from './canonical-value.js';
import { strideOf } from './coordinates.js';
import { formatId, rowSuffixOf } from './ids.js';
import { setOwnProperty } from './own-property.js';
import type { Page, Place, Revision, Row, Shape, ShapeColumn } from './types.js';
import { readSharedValue } from './value-column.js';

/** The key of row `i` of a place */
export function keyOfPlace(place: Place, i: number): string {
  return place.keys ? place.keys[i] : place.stem + rowSuffixOf(place.first + i);
}

/**
 * The key of each row of a page
 *
 * Each is a string of its own, however few bytes the page has. Read whole, they take the number of
 * rows times the length of the stem.
 */
export function readKeys(page: Page): string[] {
  return page.places.flatMap((place) =>
    Array.from({ length: place.rows }, (_, i) => keyOfPlace(place, i)),
  );
}

/**
 * The parents of the rows of a block, in the order of the rows, each once
 *
 * @param pages The pages of the block
 * @throws `TabaneError` with the code `unsupportedFormat` when the rows of a parent do not follow
 *   each other over the pages, or the pages are of two stems: no writer writes such a block
 */
export function parentsOfPages(pages: readonly Page[]): string[] {
  const parents = new Set<string>();
  let last: string | null = null;
  for (const page of pages) {
    for (const { parent, stem } of page.places) {
      if (stem !== pages[0].places[0].stem) throw formatError('pages of two stems');
      if (parent === last) continue;
      if (parents.has(parent)) throw formatError('rows of a parent that do not follow each other');
      parents.add(parent);
      last = parent;
    }
  }
  return [...parents];
}

/**
 * Whether the bit of a row is set in a column of flags of a page (none set when it is null)
 */
export function readFlag(bits: Uint8Array | null, row: number): boolean {
  return bits !== null && (bits[row >> 3] & (1 << (row & 7))) !== 0;
}

// === Rows ===

/** The shape of a row of a `shape` column, its points copied */
function shapeOf(column: ShapeColumn, row: number): Shape | undefined {
  const f = column.formIndex[row];
  if (f < 0) return undefined;
  const form = column.forms[f];
  const stride = strideOf(column.dimensions);
  const o = form.offsets;
  const point = (v: number): number[] =>
    Array.from(form.points.subarray(v * stride, v * stride + stride));
  const walk = (level: number, at: number): unknown => {
    if (level === o.length) return point(at);
    const items: unknown[] = [];
    for (let k = o[level][at]; k < o[level][at + 1]; k++) items.push(walk(level + 1, k));
    return items;
  };
  return {
    name: form.name,
    depth: form.depth,
    points: walk(0, column.formRow[row]) as Shape['points'],
  };
}

/**
 * The rows of a page, as the writer took them: each row has its parent and its key, the points read back to
 * the same bits, the values to the same values. A row holds a value only in the columns it holds
 * one of: `true` in a `flag` column, an object of one key or more in a `struct` column
 *
 * It makes something of each row and of each of its cells. The rows that hold one value share it, so
 * do not change a value of a row. Each row has its key as a string of its own ({@link readKeys}).
 */
export function readRows(page: Page): Row[] {
  const n = page.length;
  const ids: string[] = [];
  for (const [origin, first, count] of page.ids) {
    if (first === 0) ids.push(origin);
    else for (let k = 0; k < count; k++) ids.push(formatId({ origin, number: first + k }));
  }
  const created: Revision[] = [];
  for (const [revision, count] of page.created ?? [])
    for (let k = 0; k < count; k++) created.push(revision);
  const revisions: Record<string, Revision>[] = Array.from({ length: n }, () => ({}));
  const rv = page.revisions;
  // By name, so the revisions of a row are in the order of the names
  const byName = Array.from(rv.cells.keys()).sort((a, b) => rv.cells[a] - rv.cells[b]);
  for (const k of byName) {
    const name = rv.names[rv.cells[k]];
    const revision: Revision = [rv.serials[k], rv.origins[rv.originIndex[k]], rv.numbers[k]];
    const end = rv.firstRows[k] + rv.rowCounts[k];
    for (let r = rv.firstRows[k]; r < end; r++) setOwnProperty(revisions[r], name, revision);
  }
  const values: Record<string, unknown>[] = Array.from({ length: n }, () => ({}));
  for (const column of page.columns) {
    switch (column.type) {
      case 'shape':
        for (let r = 0; r < n; r++) {
          const shape = shapeOf(column, r);
          if (shape) setOwnProperty(values[r], column.name, shape);
        }
        break;
      case 'flag':
        for (let r = 0; r < n; r++) {
          if (readFlag(column.bits, r)) setOwnProperty(values[r], column.name, true);
        }
        break;
      case 'value': {
        const decoded: unknown[] = [];
        const { offsets, bytes } = column.values;
        for (let k = 0; k + 1 < offsets.length; k++) {
          decoded.push(decodeCanonicalValue(bytes, offsets[k], offsets[k + 1]));
        }
        for (let r = 0; r < n; r++) {
          const v = column.valueIndex ? column.valueIndex[r] : 0;
          if (v >= 0) setOwnProperty(values[r], column.name, decoded[v]);
        }
        break;
      }
      case 'struct': {
        const decoded = column.columns.map((): unknown[] => []);
        for (let r = 0; r < n; r++) {
          let object: Record<string, unknown> | null = null;
          for (let k = 0; k < column.keys.length; k++) {
            const v = readSharedValue(column.columns[k], r, decoded[k]);
            if (v === undefined) continue;
            object ??= {};
            setOwnProperty(object, column.keys[k], v);
          }
          if (object) setOwnProperty(values[r], column.name, object);
        }
        break;
      }
    }
  }
  const keys = readKeys(page);
  const parents = page.places.flatMap((place) => new Array<string>(place.rows).fill(place.parent));
  const out: Row[] = [];
  for (let r = 0; r < n; r++) {
    out.push({
      id: ids[r],
      parent: parents[r],
      key: keys[r],
      ...(readFlag(page.deleted, r) && { deleted: true }),
      ...(page.created && { created: created[r] }),
      ...(Object.keys(revisions[r]).length > 0 && { revisions: revisions[r] }),
      values: values[r],
    });
  }
  return out;
}
