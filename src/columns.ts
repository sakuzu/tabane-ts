// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The columns of a page as arrays, read and made without an object per row: the columns of text
 * (`ByteColumn`), of values (`KeyValues`) and of coordinates. For a side that keeps the columns
 * itself; what reads and writes rows, blocks and manifests is `@sakuzu/tabane`.
 *
 * A pure module: it runs in a Worker as well.
 */

// biome-ignore-all assist/source/organizeImports: the exports are grouped by module

export type { ByteColumn } from './utf8-column.js';
export {
  ByteColumnBuilder,
  byteColumnFromStrings,
  byteColumnLength,
  compareByteRuns,
  encodeUtf8Into,
  equalUtf8,
  equalUtf8Bytes,
  utf8LengthOf,
  utf8String,
  writeUtf8,
} from './utf8-column.js';
export type { KeyValues, StructValues } from './value-column.js';
export {
  VALUE_ABSENT,
  VALUE_FALSE,
  VALUE_FLOAT,
  VALUE_INTEGER,
  VALUE_NESTED,
  VALUE_NULL,
  VALUE_OTHER,
  VALUE_STRING,
  VALUE_TRUE,
  KeyValuesBuilder,
  ValueStringCache,
  holdsNumber,
  numberTagOf,
  readNumberValue,
  readValue,
  valueEntryOf,
  valueTagOf,
} from './value-column.js';
export type { CoordinateDimensions } from './coordinates.js';
export {
  copyCoordinates,
  dimensionsWithin,
  isCoordinateDimensions,
  strideOf,
  unionDimensions,
} from './coordinates.js';
