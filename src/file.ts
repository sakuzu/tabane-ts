// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The files of the Tabane format: the content of a block or of a manifest, cut into parts each
 * compressed on its own, and the caches the user of the format keeps after the pages of a
 * block; known by the digest of the content, its SHA-256
 *
 * The digest does not depend on how the content was cut or compressed, nor on the caches, so two
 * writers that write the same content give the same name whatever compressor each has, and a store
 * may compress a file again, or add, drop or replace its caches, without changing its digest.
 *
 * A pure module: it depends on nothing but the SHA-256 of the platform (`crypto.subtle`), so it
 * runs in a Worker as well.
 */

import { ByteSink, ByteSource, compareBytes, formatError, utf8Of } from './bytes.js';
import { shown, TabaneError } from './error.js';
import { isWellFormed } from './value-kinds.js';

/** The first bytes of a file: `TBNF` */
export const FILE_MAGIC = Uint8Array.of(0x54, 0x42, 0x4e, 0x46);

/** A part stored as it is */
export const PART_STORED = 0;
/** A part compressed with zstd */
export const PART_ZSTD = 1;

/**
 * The compressor of the parts (zstd), given by the platform: the format depends on no
 * compressor of its own
 */
export interface Compressor {
  /** The zstd frame of `raw` (the parts are stored as they are when omitted) */
  compress?(raw: Uint8Array): Uint8Array;
  /** The bytes of a zstd frame, of `contentBytes` bytes */
  decompress(stored: Uint8Array, contentBytes: number): Uint8Array;
}

/**
 * A cache: bytes the user of the format keeps after a part of a file (a page), so as not to
 * make them again from its rows. The user of the format names it and decides what it holds; the
 * format reads neither
 */
export interface Cache {
  /** The part it follows, numbered from 0 (the part of page `k` of a block is `k + 1`) */
  readonly part: number;
  /** Its name: one or more characters, which may say what it holds and how it was made */
  readonly name: string;
  readonly content: Uint8Array;
}

/**
 * A cache of a file, as stored
 */
export interface FileCache {
  readonly name: string;
  /** How the cache is stored: as it is, or compressed with zstd */
  readonly method: 'stored' | 'zstd';
  /** The number of bytes of its content */
  readonly contentBytes: number;
  /** The bytes of the cache as stored (in the file) */
  readonly stored: Uint8Array;
}

/**
 * A part of a file read: where its content is in the content of the file
 */
export interface FilePart {
  /** How the part is stored: as it is, or compressed with zstd */
  readonly method: 'stored' | 'zstd';
  /** Where the content of the part starts in the content of the file */
  readonly contentStart: number;
  /** The number of bytes of the content of the part */
  readonly contentBytes: number;
  /** The bytes of the part as stored (in the file) */
  readonly stored: Uint8Array;
  /** The caches that follow the part, in the order of the UTF-8 of their names */
  readonly caches: readonly FileCache[];
}

/**
 * How a file is written
 *
 * @see packFile
 */
export interface PackFileOptions {
  /**
   * Where the parts end, as offsets into the content, ascending (one part when omitted; the end of
   * the content is a cut whether given or not)
   */
  readonly partEnds?: readonly number[];
  /** What compresses the parts and the caches (they are stored as they are when omitted) */
  readonly compressor?: Compressor;
  /**
   * The caches, each after its part (put in the order of their parts, then of their names). The
   * first part is never one page, so no cache follows it
   */
  readonly caches?: readonly Cache[];
}

/**
 * How a file is read
 *
 * @see unpackFile
 * @see readBlockFile
 */
export interface ReadFileOptions {
  /** What decompresses the parts and the caches (a compressed one is refused when omitted) */
  readonly compressor?: Compressor;
  /**
   * The most bytes of content, those of the caches counted with them: a file that says more is
   * refused before anything is decompressed (1 GiB when omitted). An integer of 1 or more
   */
  readonly maxContentBytes?: number;
}

/**
 * How one part or cache of a file is read
 *
 * @see readFilePart
 * @see readFileCache
 */
export interface ReadPartOptions {
  /** What decompresses it (a compressed one is refused when omitted) */
  readonly compressor?: Compressor;
}

/** The most bytes of content a file is read to when not told */
const MAX_CONTENT_BYTES = 1 << 30;

/** The parts of a file, refusing a file that says more content than the options allow */
export function filePartsWithin(file: Uint8Array, options: ReadFileOptions): FilePart[] {
  const most = options.maxContentBytes ?? MAX_CONTENT_BYTES;
  if (!Number.isSafeInteger(most) || most < 1)
    throw new TabaneError('invalidInput', `Tabane: not a number of bytes: ${shown(most)}`);
  const parts = listFileParts(file);
  let total = 0;
  for (const p of parts) {
    total += p.contentBytes;
    for (const c of p.caches) total += c.contentBytes;
  }
  if (total > most) throw formatError(`a content of ${total} bytes`);
  return parts;
}

interface Stored {
  readonly method: number;
  readonly raw: number;
  readonly stored: Uint8Array;
}

function store(raw: Uint8Array, compressor?: Compressor): Stored {
  if (compressor?.compress && raw.length > 0) {
    const packed = compressor.compress(raw);
    if (packed.length < raw.length) return { method: PART_ZSTD, raw: raw.length, stored: packed };
  }
  return { method: PART_STORED, raw: raw.length, stored: raw };
}

/**
 * A file of the format: the content cut at `partEnds` (offsets into the content, ascending, between
 * 0 and its length), and the caches after their parts; each part and each cache compressed when a
 * compressor is given and it gets smaller
 *
 * @throws `TabaneError` with the code `invalidInput` when the ends of the parts are not in order,
 *   or a cache follows the first part or one that is not there, has
 *   no name, or two caches of a part have one name
 */
export function packFile(content: Uint8Array, options: PackFileOptions = {}): Uint8Array {
  const { partEnds = [], compressor, caches = [] } = options;
  partEnds.forEach((end, k) => {
    if (!Number.isInteger(end) || end < (partEnds[k - 1] ?? 0) || end > content.length)
      throw new TabaneError('invalidInput', 'Tabane: the partEnds of a file are not in order');
  });
  const ends = [...partEnds.filter((c) => c > 0 && c < content.length), content.length];
  const parts: Stored[] = [];
  let start = 0;
  for (const end of ends) {
    parts.push(store(content.subarray(start, end), compressor));
    start = end;
  }
  const sorted = caches
    .map((c) => {
      if (!Number.isInteger(c.part) || c.part < 1 || c.part >= parts.length)
        throw new TabaneError('invalidInput', `Tabane: a cache after the part ${c.part}`);
      if (typeof c.name !== 'string' || c.name === '' || !isWellFormed(c.name))
        throw new TabaneError('invalidInput', 'Tabane: a cache without a name');
      return { part: c.part, name: c.name, nameBytes: utf8Of(c.name), content: c.content };
    })
    .sort((a, b) => a.part - b.part || compareBytes(a.nameBytes, b.nameBytes));
  sorted.forEach((c, k) => {
    const before = sorted[k - 1];
    if (before && before.part === c.part && before.name === c.name)
      throw new TabaneError('invalidInput', `Tabane: two caches of the name ${c.name}`);
  });
  const stored = sorted.map((c) => store(c.content, compressor));
  const out = new ByteSink(content.length + 64);
  out.bytes(FILE_MAGIC);
  out.uint(parts.length);
  for (const f of parts) {
    out.byte(f.method);
    out.uint(f.raw);
    out.uint(f.stored.length);
  }
  out.uint(sorted.length);
  sorted.forEach((c, k) => {
    out.uint(c.part);
    out.string(c.name);
    out.byte(stored[k].method);
    out.uint(stored[k].raw);
    out.uint(stored[k].stored.length);
  });
  let next = 0;
  parts.forEach((f, p) => {
    out.bytes(f.stored);
    for (; next < sorted.length && sorted[next].part === p; next++) out.bytes(stored[next].stored);
  });
  return out.finish();
}

function readMethod(r: ByteSource): { method: number; raw: number; stored: number } {
  const method = r.byte();
  if (method !== PART_STORED && method !== PART_ZSTD)
    throw formatError(`a part of the method ${method}`);
  const raw = r.uint();
  const stored = r.uint();
  if (method === PART_STORED && raw !== stored) throw formatError('a stored part of two lengths');
  return { method, raw, stored };
}

/**
 * The parts of a file, as stored, each with the caches that follow it
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not a file
 */
export function listFileParts(file: Uint8Array): FilePart[] {
  const r = new ByteSource(file);
  const magic = r.take(4);
  if (FILE_MAGIC.some((b, i) => magic[i] !== b)) throw formatError('not a file');
  const count = r.count(3);
  const heads: { method: number; raw: number; stored: number }[] = [];
  for (let k = 0; k < count; k++) heads.push(readMethod(r));
  const cacheCount = r.count(5);
  const cacheHeads: {
    part: number;
    name: string;
    nameBytes: Uint8Array;
    method: number;
    raw: number;
    stored: number;
  }[] = [];
  for (let k = 0; k < cacheCount; k++) {
    const part = r.uint();
    const name = r.string();
    const nameBytes = utf8Of(name);
    const before = cacheHeads[k - 1];
    if (part < 1 || part >= count) throw formatError('a cache after a part that is not one page');
    if (name === '') throw formatError('a cache without a name');
    if (
      before &&
      (before.part > part ||
        (before.part === part && compareBytes(before.nameBytes, nameBytes) >= 0))
    )
      throw formatError('caches out of their order');
    cacheHeads.push({ part, name, nameBytes, ...readMethod(r) });
  }
  const out: FilePart[] = [];
  let contentStart = 0;
  let next = 0;
  for (let p = 0; p < heads.length; p++) {
    const h = heads[p];
    const stored = r.take(h.stored);
    const caches: FileCache[] = [];
    for (; next < cacheHeads.length && cacheHeads[next].part === p; next++) {
      const c = cacheHeads[next];
      caches.push({
        name: c.name,
        method: c.method === PART_ZSTD ? 'zstd' : 'stored',
        contentBytes: c.raw,
        stored: r.take(c.stored),
      });
    }
    out.push({
      method: h.method === PART_ZSTD ? 'zstd' : 'stored',
      contentStart,
      contentBytes: h.raw,
      stored,
      caches,
    });
    contentStart += h.raw;
  }
  if (!r.done) throw formatError('bytes are left after the parts');
  return out;
}

function readStored(
  what: string,
  item: {
    readonly method: 'stored' | 'zstd';
    readonly contentBytes: number;
    readonly stored: Uint8Array;
  },
  compressor?: Compressor,
): Uint8Array {
  if (item.method === 'stored') return item.stored;
  if (!compressor) throw formatError(`a compressed ${what} and no compressor`);
  let content: Uint8Array;
  try {
    content = compressor.decompress(item.stored, item.contentBytes);
  } catch (error) {
    throw formatError(`a ${what} that does not decompress: ${String(error)}`);
  }
  if (content.length !== item.contentBytes)
    throw formatError(`a ${what} that does not hold its length`);
  return content;
}

/**
 * The content of a part
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the part is compressed and no
 *   compressor is given, when it does not decompress, or when it does not hold its length
 */
export function readFilePart(part: FilePart, options: ReadPartOptions = {}): Uint8Array {
  return readStored('part', part, options.compressor);
}

/**
 * The content of a cache
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the cache is compressed and no
 *   compressor is given, when it does not decompress, or when it does not hold its length
 */
export function readFileCache(cache: FileCache, options: ReadPartOptions = {}): Uint8Array {
  return readStored('cache', cache, options.compressor);
}

/**
 * The content of a file: its parts, decompressed and put together (its caches are not read)
 *
 * @throws `TabaneError` with the code `unsupportedFormat` when the bytes are not a file, or say
 *   more content than the options allow
 */
export function unpackFile(file: Uint8Array, options: ReadFileOptions = {}): Uint8Array {
  const { compressor } = options;
  const parts = filePartsWithin(file, options);
  let total = 0;
  for (const p of parts) total += p.contentBytes;
  if (parts.length === 1) return readFilePart(parts[0], { compressor }).slice();
  let out: Uint8Array;
  try {
    out = new Uint8Array(total);
  } catch {
    throw formatError(`a content of ${total} bytes, more than there is memory for`);
  }
  for (const p of parts) out.set(readFilePart(p, { compressor }), p.contentStart);
  return out;
}

const HEX = '0123456789abcdef';

/**
 * The digest of a content: its SHA-256 in lowercase hex
 */
export async function digestOf(content: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', content as BufferSource));
  let s = '';
  for (const b of digest) s += HEX[b >> 4] + HEX[b & 15];
  return s;
}
