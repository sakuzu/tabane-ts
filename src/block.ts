// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The blocks of the Tabane format: a run of rows, the rows of a parent following each other, cut
 * into pages of about a thousand rows
 *
 * The content of a block is a head (the magic `TBNB`, the version, the number of rows and of
 * bytes of each page) and the bytes of its pages. A file of a block puts the head in one part
 * and each page in a part of its own, so a reader decompresses and reads the pages one at a
 * time, in a Worker, each as it comes.
 *
 * A pure module, so it runs in a Worker as well.
 */

import { ByteSink, ByteSource, formatError } from './bytes.js';
import { type CoordinateDimensions, isCoordinateDimensions } from './coordinates.js';
import { shown, TabaneError } from './error.js';
import {
  type Cache,
  filePartsWithin,
  type PackFileOptions,
  packFile,
  type ReadFileOptions,
  readFileCache,
  readFilePart,
  unpackFile,
} from './file.js';
import { rowSuffixOf } from './ids.js';
import { readPage } from './row-block-read.js';
import { checkColumns, MAX_PAGE_ROWS, parentRunsOf, writePage } from './row-block-write.js';
import { parentsOfPages } from './rows.js';
import type { ColumnType, Page, Row, Shape } from './types.js';

/** The first bytes of the content of a block: `TBNB` */
export const BLOCK_MAGIC = Uint8Array.of(0x54, 0x42, 0x4e, 0x42);
/**
 * The version of the format the writer writes
 */
export const TABANE_VERSION = 1;

/**
 * The most rows of a page the writer makes when not told
 */
export const DEFAULT_TARGET_ROWS = 1000;
/**
 * The most points of a page the writer makes when not told (a larger row is alone)
 */
export const DEFAULT_TARGET_VERTICES = 40_000;
/**
 * The most bytes of the pages of a block the writer makes when not told
 */
export const DEFAULT_TARGET_BYTES = 4 << 20;

/**
 * What a block is written from: a run of rows, the rows of a parent following each other
 */
export interface BlockInput extends PageSizesOptions {
  /** The id of the parent of the rows that do not give their own (the empty string for none) */
  readonly parent: string;
  /**
   * The key the rows follow: row `i`, unless it has a key of its own, has the key `stem` followed
   * by `rowSuffixOf(i)`. When the rows are of two parents or more, each has a key of its own
   */
  readonly stem: string;
  /**
   * The dimensions of the rows that do not give their own (`xy` when omitted). A page is of the
   * dimensions of its rows together
   */
  readonly dimensions?: CoordinateDimensions;
  /** The columns the rows hold values of, by their names */
  readonly columns: Readonly<Record<string, ColumnType>>;
  /** The rows, in their order */
  readonly rows: readonly Row[];
}

/**
 * A block written: its content and the offsets of its parts
 */
export interface Block {
  /** The content (its SHA-256 is the digest of the block) */
  readonly content: Uint8Array;
  /** Where the parts of its file end: after the head, after each page */
  readonly partEnds: readonly number[];
  /** The number of rows */
  readonly rows: number;
}

/** The names of the `shape` columns */
function shapeColumnsOf(columns: Readonly<Record<string, ColumnType>>): string[] {
  return [...checkColumns(columns)].filter(([, type]) => type === 'shape').map(([name]) => name);
}

/** The number of points of a row (0 without a shape; a shape that is not one is left out) */
function pointsOf(row: Row, shapes: readonly string[]): number {
  if (row === null || typeof row !== 'object')
    throw new TabaneError('invalidInput', `Tabane: not a row: ${shown(row)}`);
  const values = row.values;
  if (!values) return 0;
  let count = 0;
  for (const name of shapes) {
    const shape = values[name] as Shape | undefined;
    if (!shape || typeof shape !== 'object') continue;
    const walk = (v: unknown, level: number): void => {
      if (level === shape.depth) {
        count++;
        return;
      }
      if (Array.isArray(v)) for (const item of v) walk(item, level + 1);
    };
    walk(shape.points, 0);
  }
  return count;
}

/**
 * Where a writer cuts rows into pages
 *
 * @see pageSizesOf
 */
export interface PageSizesOptions {
  /** The most rows of a page: an integer from 1 to 2^20 (1,000 when omitted) */
  readonly targetRows?: number;
  /**
   * The most points of a page: an integer of 1 or more (40,000 when omitted). A row of more is a
   * page of its own
   */
  readonly targetVertices?: number;
}

/** A target of the writer, checked */
function targetOf(
  name: string,
  given: number | undefined,
  otherwise: number,
  most = Number.MAX_SAFE_INTEGER,
): number {
  if (given === undefined) return otherwise;
  if (!Number.isSafeInteger(given) || given < 1 || given > most)
    throw new TabaneError('invalidInput', `Tabane: ${name} of ${shown(given)}`);
  return given;
}

/**
 * The pages of a run of rows: at most `targetRows` rows each, and no more points than
 * `targetVertices` unless a row alone has more
 *
 * @param columns The columns of the rows, by their names: the points of a row are those of its
 *   shape
 * @returns The number of rows of each page
 * @throws `TabaneError` with the code `invalidInput` when a target is out of its range
 */
export function pageSizesOf(
  rows: readonly Row[],
  columns: Readonly<Record<string, ColumnType>>,
  options: PageSizesOptions = {},
): number[] {
  const targetRows = targetOf('targetRows', options.targetRows, DEFAULT_TARGET_ROWS, MAX_PAGE_ROWS);
  const targetVertices = targetOf(
    'targetVertices',
    options.targetVertices,
    DEFAULT_TARGET_VERTICES,
  );
  const shapes = shapeColumnsOf(columns);
  const out: number[] = [];
  let count = 0;
  let vertices = 0;
  for (const row of rows) {
    const v = pointsOf(row, shapes);
    if (count > 0 && (count >= targetRows || vertices + v > targetVertices)) {
      out.push(count);
      count = 0;
      vertices = 0;
    }
    count++;
    vertices += v;
  }
  if (count > 0) out.push(count);
  return out;
}

/**
 * Writes a block: the rows cut into pages
 *
 * @throws `TabaneError` with the code `invalidInput` when a row cannot be written
 */
export function writeBlock(input: BlockInput): Block {
  const rows = input.rows;
  if (rows.length === 0) throw new TabaneError('invalidInput', 'Tabane: a block of no rows');
  // Refuses rows of a parent that do not follow each other, which no page alone shows
  parentRunsOf(rows, input.parent);
  const dimensions = input.dimensions;
  const sizes = pageSizesOf(rows, input.columns, input);
  const pages: Uint8Array[] = [];
  let first = 0;
  for (const size of sizes) {
    pages.push(
      writePage({
        place: { parent: input.parent, stem: input.stem, first },
        columns: input.columns,
        ...(dimensions !== undefined && { dimensions }),
        rows: rows.slice(first, first + size),
      }),
    );
    first += size;
  }
  return blockFromPages(pages, sizes);
}

/**
 * The content of a block of the bytes of its pages
 */
export function blockFromPages(pages: readonly Uint8Array[], sizes: readonly number[]): Block {
  const head = new ByteSink();
  head.bytes(BLOCK_MAGIC);
  head.uint(TABANE_VERSION);
  head.uint(pages.length);
  pages.forEach((g, k) => {
    head.uint(sizes[k]);
    head.uint(g.length);
  });
  const headBytes = head.finish();
  let total = headBytes.length;
  for (const g of pages) total += g.length;
  const content = new Uint8Array(total);
  content.set(headBytes);
  const partEnds = [headBytes.length];
  let at = headBytes.length;
  for (const g of pages) {
    content.set(g, at);
    at += g.length;
    partEnds.push(at);
  }
  let rows = 0;
  for (const s of sizes) rows += s;
  return { content, partEnds, rows };
}

/**
 * Writes the blocks of a long run of rows: the pages cut into blocks of at most `targetBytes`
 * bytes of pages each (a page larger alone is a block of its own). Block `j` holds the rows
 * that follow it under the key `stem` followed by `rowSuffixOf(j)`, its rows numbered from 0
 *
 * @throws `TabaneError` with the code `invalidInput` when a row cannot be written
 */
export function writeBlocks(input: BlockInput & { readonly targetBytes?: number }): Block[] {
  const rows = input.rows;
  const targetBytes = targetOf('targetBytes', input.targetBytes, DEFAULT_TARGET_BYTES);
  const dimensions = input.dimensions ?? undefined;
  if (dimensions !== undefined && !isCoordinateDimensions(dimensions))
    throw new TabaneError('invalidInput', `Tabane: dimensions of ${shown(dimensions)}`);
  // Checks the targets, of no rows as well
  const sizes = pageSizesOf(rows, input.columns, input);
  if (rows.length === 0) return [];
  parentRunsOf(rows, input.parent);
  const out: Block[] = [];
  let pages: Uint8Array[] = [];
  let pageSizes: number[] = [];
  let bytes = 0;
  let firstOfBlock = 0;
  let first = 0;
  const close = (): void => {
    out.push(blockFromPages(pages, pageSizes));
    pages = [];
    pageSizes = [];
    bytes = 0;
  };
  for (const size of sizes) {
    // The page as a page of the block being made, or of the next when it does not fit
    const write = (): Uint8Array =>
      writePage({
        place: {
          parent: input.parent,
          stem: input.stem + rowSuffixOf(out.length),
          first: first - firstOfBlock,
        },
        columns: input.columns,
        ...(dimensions !== undefined && { dimensions }),
        rows: rows.slice(first, first + size),
      });
    let g = write();
    if (pages.length > 0 && bytes + g.length > targetBytes) {
      close();
      firstOfBlock = first;
      g = write();
    }
    pages.push(g);
    pageSizes.push(size);
    bytes += g.length;
    first += size;
  }
  if (pages.length > 0) close();
  return out;
}

/**
 * The head of the content of a block: its pages, each with its number of rows and where its
 * bytes are in the content, and the number of its rows
 */
export interface BlockHead {
  /** The pages, in their order: the number of rows of each and its bytes `[start, end)` */
  readonly pages: readonly {
    readonly rows: number;
    readonly start: number;
    readonly end: number;
  }[];
  /** The number of rows of the block */
  readonly rows: number;
}

/**
 * Reads the head of the content of a block, not its pages: a page is read on its own
 * with `readPage(content, start, end)`
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not a block
 */
export function readBlockHead(content: Uint8Array): BlockHead {
  const r = new ByteSource(content);
  const magic = r.take(4);
  if (BLOCK_MAGIC.some((b, i) => magic[i] !== b)) throw formatError('not a block');
  const version = r.uint();
  if (version !== TABANE_VERSION) throw formatError(`a block of the version ${version}`);
  const count = r.count(2);
  if (count < 1) throw formatError('a block of no page');
  const heads: { rows: number; length: number }[] = [];
  for (let k = 0; k < count; k++) heads.push({ rows: r.uint(), length: r.uint() });
  let at = r.pos;
  let rows = 0;
  const pages = heads.map((h) => {
    const g = { rows: h.rows, start: at, end: at + h.length };
    at += h.length;
    rows += h.rows;
    return g;
  });
  if (at !== content.length) throw formatError('the pages of a block do not fill it');
  return { pages, rows };
}

/** The pages of the content of a block, each read as it is asked for */
function* pagesOfContent(content: Uint8Array): Generator<Page, void, void> {
  const layout = readBlockHead(content);
  const pages: Page[] = [];
  for (const g of layout.pages) {
    const page = readPage(content, g.start, g.end);
    if (page.length !== g.rows) {
      throw formatError('a page of other rows than the head says');
    }
    pages.push(page);
    yield page;
  }
  parentsOfPages(pages);
}

/**
 * Reads the pages of the content of a block
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not a block
 */
export function readBlock(content: Uint8Array): Page[] {
  return [...pagesOfContent(content)];
}

/**
 * A file of a block read: its pages, and the caches that follow them
 */
export interface BlockFile {
  readonly pages: Page[];
  /**
   * The caches, in the order of their parts, then of the UTF-8 of their names: the part of page
   * `k` is `k + 1`
   */
  readonly caches: Cache[];
}

/**
 * The pages a part says, when it is the head of a block and nothing more (null otherwise)
 */
function headOfPart(bytes: Uint8Array): { rows: number; length: number }[] | null {
  try {
    const r = new ByteSource(bytes);
    const magic = r.take(4);
    if (BLOCK_MAGIC.some((b, i) => magic[i] !== b)) return null;
    if (r.uint() !== TABANE_VERSION) return null;
    const count = r.count(2);
    const heads: { rows: number; length: number }[] = [];
    for (let k = 0; k < count; k++) heads.push({ rows: r.uint(), length: r.uint() });
    return r.done ? heads : null;
  } catch {
    return null;
  }
}

/**
 * Reads the pages of a file of a block one at a time, each as it is asked for, and returns its
 * caches (whose bytes it does not read) once every page was read: a reader on a thread that does
 * something else too stops between two pages. Each step decompresses and reads one page when the
 * parts of the file are those of its pages (as the writer cuts them); otherwise the first step
 * decompresses the whole content.
 *
 * What the pages are together is checked after the last one: keep the pages apart, and take them as
 * a block only once the generator is done
 *
 * @throws `TabaneError` with the code `unsupportedFormat`, as the pages are asked for, when the bytes
 *   are not a block, say more content than the options allow, or have a cache after a part that is
 *   not one page
 */
export function* readBlockFilePages(
  file: Uint8Array,
  options: ReadFileOptions = {},
): Generator<Page, Cache[], void> {
  const { compressor } = options;
  const parts = filePartsWithin(file, options);
  if (parts.length >= 2) {
    const heads = headOfPart(readFilePart(parts[0], { compressor }));
    if (
      heads !== null &&
      heads.length === parts.length - 1 &&
      heads.every((h, k) => parts[k + 1].contentBytes === h.length)
    ) {
      const pages: Page[] = [];
      for (const [k, h] of heads.entries()) {
        const page = readPage(readFilePart(parts[k + 1], { compressor }));
        if (page.length !== h.rows) {
          throw formatError('a page of other rows than the head says');
        }
        pages.push(page);
        yield page;
      }
      parentsOfPages(pages);
      return parts.flatMap((p, k) =>
        p.caches.map((c) => ({
          part: k,
          name: c.name,
          content: readFileCache(c, { compressor }),
        })),
      );
    }
  }
  if (parts.some((p) => p.caches.length > 0))
    throw formatError('a cache after a part that is not one page');
  yield* pagesOfContent(unpackFile(file, options));
  return [];
}

/**
 * Reads the pages of a file of a block, a part at a time when its parts are those of its
 * pages (as the writer cuts them), else from its whole content, and the caches of the
 * user of the format that follow them (whose bytes it does not read)
 *
 * @see readBlockFilePages
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not a block, say more
 *   content than the options allow, or have a cache after a part that is not one page
 */
export function readBlockFile(file: Uint8Array, options: ReadFileOptions = {}): BlockFile {
  const reading = readBlockFilePages(file, options);
  const pages: Page[] = [];
  for (;;) {
    const step = reading.next();
    if (step.done) return { pages, caches: step.value };
    pages.push(step.value);
  }
}

/**
 * The file of a block: its head and each page in a part of its own, and the caches given
 * after the parts of their pages (the part of page `k` is `k + 1`)
 *
 * @throws `TabaneError` with the code `invalidInput` when a cache does not follow the part of a page,
 *   has no name, or has the name of another of its part
 */
export function packBlock(
  block: Block,
  options: Omit<PackFileOptions, 'partEnds'> = {},
): Uint8Array {
  const { compressor, caches = [] } = options;
  for (const cache of caches) {
    if (!Number.isInteger(cache.part) || cache.part < 1 || cache.part >= block.partEnds.length)
      throw new TabaneError('invalidInput', `Tabane: a cache after the part ${cache.part}`);
  }
  return packFile(block.content, { partEnds: block.partEnds, compressor, caches });
}
