// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Tabane: rows written as blocks of columns, each block known by the SHA-256 of its content, a
 * manifest of the blocks of a set of rows, and the values and their canonical bytes (SPEC.md of
 * github.com/sakuzu/tabane).
 *
 * The columns of a page as arrays, for a side that keeps and makes them itself, are in
 * `@sakuzu/tabane/columns`.
 *
 * A pure package: it runs in a Worker as well.
 */

// biome-ignore-all assist/source/organizeImports: the exports are grouped by module

export type { TabaneErrorCode } from './error.js';
export { TabaneError } from './error.js';
export type { Value, ValueObject } from './value.js';
export {
  MAX_VALUE_DEPTH,
  isValue,
  parseValueJSON,
  rewriteReferences,
  isSameValue,
  stringifyValueJSON,
  valueFromJSON,
  valueFromInput,
  valueToJSON,
} from './value.js';
export type { DateTimeZone, ValueKindName } from './value-kinds.js';
export {
  BigInteger,
  Bytes,
  CalendarDate,
  DateTime,
  Decimal,
  Duration,
  Reference,
  TimeOfDay,
  hasKind,
  kindOf,
} from './value-kinds.js';
export type { CanonicalByteSink } from './canonical-value.js';
export {
  appendCanonicalValue,
  decodeCanonicalValue,
  decodeCanonicalValueInParts,
  encodeCanonicalValue,
} from './canonical-value.js';
export type {
  Column,
  ColumnType,
  FlagColumn,
  Page,
  Place,
  Point,
  Revision,
  Revisions,
  Row,
  Shape,
  ShapeColumn,
  ShapeForm,
  ShapePoints,
  StructColumn,
  ValueColumn,
} from './types.js';
export type { ByteColumn } from './utf8-column.js';
export type { KeyValues, StructValues } from './value-column.js';
export type { CoordinateDimensions } from './coordinates.js';
export type {
  Block,
  BlockFile,
  BlockHead,
  BlockInput,
  PageSizesOptions,
} from './block.js';
export {
  DEFAULT_TARGET_BYTES,
  DEFAULT_TARGET_ROWS,
  DEFAULT_TARGET_VERTICES,
  blockFromPages,
  pageSizesOf,
  packBlock,
  readBlock,
  readBlockFile,
  readBlockFilePages,
  readBlockHead,
  writeBlock,
  writeBlocks,
} from './block.js';
export { readPage } from './row-block-read.js';
export type { PageInput } from './row-block-write.js';
export { writePage } from './row-block-write.js';
export { readFlag, readKeys, readRows } from './rows.js';
export type {
  Cache,
  Compressor,
  FileCache,
  FilePart,
  PackFileOptions,
  ReadFileOptions,
  ReadPartOptions,
} from './file.js';
export {
  digestOf,
  listFileParts,
  packFile,
  readFileCache,
  readFilePart,
  unpackFile,
} from './file.js';
export { sha256Hex } from './sha256.js';
export type {
  Extent,
  IdRange,
  Manifest,
  ManifestEntry,
  ManifestEntryOptions,
  NamedColumn,
  ValueExtent,
} from './manifest.js';
export { manifestEntryOf, readManifest, writeManifest } from './manifest.js';
export type { Id } from './ids.js';
export {
  formatId,
  isOrigin,
  keyAfter,
  keyBefore,
  originFromBytes,
  parseId,
  rowSuffixOf,
} from './ids.js';
