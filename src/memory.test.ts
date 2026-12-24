// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

/**
 * The memory a read takes: a page of a few bytes may say a million rows
 *
 * - Opening such a page makes no array of its rows, those dropped on the way included
 * - The entry of its block makes none either, with a named column too
 * - The rows that hold one value share it
 * - The revisions of the cells are runs of rows, and the rows read back are those written
 */

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { BLOCK_MAGIC, readBlock, TABANE_VERSION, writeBlock } from './block.js';
import { ByteSink } from './bytes.js';
import { encodeCanonicalValue } from './canonical-value.js';
import { formatId, originBytes } from './ids.js';
import { manifestEntryOf } from './manifest.js';
import { readPage } from './row-block-read.js';
import { MAX_PAGE_ROWS } from './row-block-write.js';
import { readRows } from './rows.js';
import { seededRandom } from './test-random.js';
import type { Revision, Row } from './types.js';

const ORIGIN = '1AAAAAAAAAAAA';

/** The bytes of a page of 2^20 rows up to its columns, which are `columns` */
function headOfPage(columns: number): Uint8Array {
  const out = new ByteSink();
  out.uint(MAX_PAGE_ROWS);
  out.uint(1);
  out.bytes(originBytes(ORIGIN));
  // The ids, the places, nothing of what created the rows and no deleted row
  for (const n of [1, 1, 1, MAX_PAGE_ROWS]) out.uint(n);
  for (const n of [1, MAX_PAGE_ROWS, 0, 0, 0, 0]) out.uint(n);
  out.byte(0);
  out.byte(0);
  out.uint(columns);
  return out.finish();
}

/** A page of 2^20 rows, of columns of one value every row holds and of cells of one entry each */
function smallPage(columns: number, cells: number): Uint8Array {
  const out = new ByteSink();
  out.bytes(headOfPage(columns));
  for (let k = 0; k < columns; k++) {
    out.string(`c${String(k).padStart(4, '0')}`);
    out.byte(2);
    out.byte(0);
    out.uint(1);
    out.run(encodeCanonicalValue(null));
  }
  out.uint(cells);
  for (let k = 0; k < cells; k++) out.string(`n${String(k).padStart(4, '0')}`);
  out.uint(cells);
  for (let k = 0; k < cells; k++) for (const n of [0, MAX_PAGE_ROWS - 1, k, 1, 0, 1]) out.uint(n);
  return out.finish();
}

/** The content of a block of the same page of 2^20 rows, `count` times */
function blockOf(page: Uint8Array, count: number): Uint8Array {
  const out = new ByteSink();
  out.bytes(BLOCK_MAGIC);
  out.uint(TABANE_VERSION);
  out.uint(count);
  for (let k = 0; k < count; k++) {
    out.uint(MAX_PAGE_ROWS);
    out.uint(page.length);
  }
  for (let k = 0; k < count; k++) out.bytes(page);
  return out.finish();
}

const TYPED = [
  'Uint8Array',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float64Array',
] as const;

/**
 * Counts what is made while `f` runs: the bytes of the typed arrays, and 8 for each place of an array
 * made by its length and for each item pushed
 */
async function bytesMadeBy(f: () => unknown): Promise<number> {
  let bytes = 0;
  const counting = <T extends object>(made: T, each: number): T =>
    new Proxy(made, {
      construct(target, args) {
        if (typeof args[0] === 'number') bytes += args[0] * each;
        return Reflect.construct(target as never, args);
      },
    });
  for (const name of TYPED)
    vi.stubGlobal(name, counting(globalThis[name], globalThis[name].BYTES_PER_ELEMENT));
  vi.stubGlobal('Array', counting(Array, 8));
  const push = Array.prototype.push;
  Array.prototype.push = function (...items: unknown[]) {
    bytes += 8 * items.length;
    return push.apply(this, items);
  };
  try {
    await f();
  } finally {
    Array.prototype.push = push;
    vi.unstubAllGlobals();
  }
  return bytes;
}

/** The bytes of the heap in use, after a collection */
function heapInUse(): number {
  setFlagsFromString('--expose-gc');
  (runInNewContext('gc') as () => void)();
  return process.memoryUsage().heapUsed;
}

describe('The memory of a read', () => {
  it.each([
    ['no column', 0, 0],
    ['cells', 0, 8],
    ['many cells', 0, 300],
    ['columns of one value', 64, 0],
  ])('grows with the bytes of a page, not with its rows: %s', async (_, columns, cells) => {
    const bytes = smallPage(columns, cells);
    expect(await bytesMadeBy(() => readPage(bytes))).toBeLessThan(64 * 1024);
    const page = readPage(bytes);
    expect(page.length).toBe(MAX_PAGE_ROWS);
    expect(page.columns.length).toBe(columns);
    expect(page.revisions.firstRows.length).toBe(cells);
  });

  it.each([
    ['a value column', [2, 1, 1, 1, 0]],
    ['a shape column', [0, 0, 1, 0, 0]],
  ])('is of no row that has no byte in %s cut short', async (_, column) => {
    const out = new ByteSink();
    out.bytes(headOfPage(1));
    out.string('c');
    for (const b of column) out.byte(b);
    const bytes = out.finish();
    const read = (): unknown => {
      try {
        return readPage(bytes);
      } catch (error) {
        return error;
      }
    };
    expect(await bytesMadeBy(read)).toBeLessThan(64 * 1024);
    expect(read()).toMatchObject({ code: 'unsupportedFormat' });
  });

  it('is of no row in the entry of a block without shapes, with a named column too', async () => {
    const block = { digest: '', content: blockOf(smallPage(1, 0), 20), partEnds: [], rows: 0 };
    for (const options of [{}, { namedColumn: { name: 'c0000' } }]) {
      expect(await bytesMadeBy(() => manifestEntryOf(block, options))).toBeLessThan(64 * 1024);
      expect((await manifestEntryOf(block, options)).rowCount).toBe(20 * MAX_PAGE_ROWS);
    }
  });

  it('holds a value of many rows once', () => {
    const text = 'x'.repeat(30_000);
    const count = 1_000;
    const { content } = writeBlock({
      columns: { o: 'struct' },
      parent: '',
      stem: '',
      rows: Array.from({ length: count }, (_, i) => ({
        id: formatId({ origin: ORIGIN, number: i + 1 }),
        values: { o: { text, list: [1, 2] } },
      })),
      targetRows: count,
    });
    const [page] = readBlock(content);
    const before = heapInUse();
    const rows = readRows(page);
    expect(heapInUse() - before).toBeLessThan(6 * 1024 * 1024);
    expect(rows[count - 1].values).toEqual({ o: { text, list: [1, 2] } });
  });
});

describe('The revisions of the cells of a page', () => {
  /** Rows of the revisions given, and the page they write */
  const pageOf = (given: readonly Record<string, Revision>[]) => {
    const rows = given.map(
      (revisions, i): Row => ({
        id: formatId({ origin: ORIGIN, number: i + 1 }),
        revisions,
        values: { v: 'x' },
      }),
    );
    return readBlock(
      writeBlock({ columns: { v: 'value' }, parent: '', stem: '', rows }).content,
    )[0];
  };

  it('are runs of rows, which overlap, end within the rows and cover one row', () => {
    const a: Revision = [1, ORIGIN, 1];
    const b: Revision = [2, ORIGIN, 1];
    const given: Record<string, Revision>[] = [
      { m: a, z: a },
      { m: a, z: a },
      { m: b, n: a, z: a },
      {},
      { m: b, n: a },
    ];
    const page = pageOf(given);
    const { names, firstRows, rowCounts, cells, serials } = page.revisions;
    expect(names).toEqual(['m', 'n', 'z']);
    expect([...firstRows]).toEqual([0, 0, 2, 2, 4, 4]);
    expect([...rowCounts]).toEqual([2, 3, 1, 1, 1, 1]);
    expect([...cells].map((c) => names[c])).toEqual(['m', 'z', 'm', 'n', 'm', 'n']);
    expect([...serials]).toEqual([1, 1, 2, 1, 2, 1]);
    expect(page.columns[0]).toMatchObject({ type: 'value', valueIndex: null });
    expect(readRows(page).map((row) => row.revisions ?? {})).toEqual(given);
  });

  it('read back as they were written, in the order of the names', () => {
    const random = seededRandom(7);
    for (let turn = 0; turn < 200; turn++) {
      const given = Array.from({ length: 1 + Math.floor(random() * 40) }, () => {
        const cells: Record<string, Revision> = {};
        for (let k = 0; k < 9; k++)
          if (random() < 0.7) cells[`n${k}`] = [Math.floor(random() * 1.3), ORIGIN, 1];
        return cells;
      });
      const back = readRows(pageOf(given)).map((row) => row.revisions ?? {});
      expect(JSON.stringify(back)).toBe(JSON.stringify(given));
    }
  });
});
