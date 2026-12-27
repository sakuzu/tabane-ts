// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

/**
 * The names of the two entries. A name added here is kept until the next major version, and a name
 * taken away is a major version
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as columns from './columns.js';
import * as tabane from './index.js';

const MAIN = {
  values: [
    'BigInteger',
    'Bytes',
    'CalendarDate',
    'DEFAULT_TARGET_BYTES',
    'DEFAULT_TARGET_ROWS',
    'DEFAULT_TARGET_VERTICES',
    'DateTime',
    'Decimal',
    'Duration',
    'MAX_VALUE_DEPTH',
    'Reference',
    'TabaneError',
    'TimeOfDay',
    'appendCanonicalValue',
    'blockFromPages',
    'decodeCanonicalValue',
    'decodeCanonicalValueInParts',
    'digestOf',
    'encodeCanonicalValue',
    'formatId',
    'hasKind',
    'isOrigin',
    'isSameValue',
    'isValue',
    'keyAfter',
    'keyBefore',
    'kindOf',
    'listFileParts',
    'manifestEntryOf',
    'originFromBytes',
    'packBlock',
    'packFile',
    'pageSizesOf',
    'parseId',
    'parseValueJSON',
    'readBlock',
    'readBlockFile',
    'readBlockFilePages',
    'readBlockHead',
    'readFileCache',
    'readFilePart',
    'readFlag',
    'readKeys',
    'readManifest',
    'readPage',
    'readRows',
    'rewriteReferences',
    'rowSuffixOf',
    'sha256Hex',
    'stringifyValueJSON',
    'unpackFile',
    'valueFromInput',
    'valueFromJSON',
    'valueToJSON',
    'writeBlock',
    'writeBlocks',
    'writeManifest',
    'writePage',
  ],
  types: [
    'Block',
    'BlockFile',
    'BlockHead',
    'BlockInput',
    'ByteColumn',
    'Cache',
    'CanonicalByteSink',
    'Column',
    'ColumnType',
    'Compressor',
    'CoordinateDimensions',
    'DateTimeZone',
    'Extent',
    'FileCache',
    'FilePart',
    'FlagColumn',
    'Id',
    'IdRange',
    'KeyValues',
    'Manifest',
    'ManifestEntry',
    'ManifestEntryOptions',
    'NamedColumn',
    'PackFileOptions',
    'Page',
    'PageInput',
    'PageSizesOptions',
    'Place',
    'Point',
    'ReadFileOptions',
    'ReadPartOptions',
    'Revision',
    'Revisions',
    'Row',
    'Shape',
    'ShapeColumn',
    'ShapeForm',
    'ShapePoints',
    'StructColumn',
    'StructValues',
    'TabaneErrorCode',
    'Value',
    'ValueColumn',
    'ValueExtent',
    'ValueKindName',
    'ValueObject',
  ],
};

const COLUMNS = {
  values: [
    'ByteColumnBuilder',
    'KeyValuesBuilder',
    'VALUE_ABSENT',
    'VALUE_FALSE',
    'VALUE_FLOAT',
    'VALUE_INTEGER',
    'VALUE_NESTED',
    'VALUE_NULL',
    'VALUE_OTHER',
    'VALUE_STRING',
    'VALUE_TRUE',
    'ValueStringCache',
    'byteColumnFromStrings',
    'byteColumnLength',
    'compareByteRuns',
    'copyCoordinates',
    'dimensionsWithin',
    'encodeUtf8Into',
    'equalUtf8',
    'equalUtf8Bytes',
    'holdsNumber',
    'isCoordinateDimensions',
    'numberTagOf',
    'readNumberValue',
    'readValue',
    'strideOf',
    'unionDimensions',
    'utf8LengthOf',
    'utf8String',
    'valueEntryOf',
    'valueTagOf',
    'writeUtf8',
  ],
  types: ['ByteColumn', 'CoordinateDimensions', 'KeyValues', 'StructValues'],
};

/** The names an entry exports as types, read from its source */
function typesOf(file: string): string[] {
  const source = readFileSync(join(import.meta.dirname, file), 'utf8');
  return [...source.matchAll(/export type \{([^}]*)\}/g)]
    .flatMap((m) => m[1].split(','))
    .map((name) => name.trim())
    .filter((name) => name !== '')
    .sort();
}

describe('the public names', () => {
  it('are those of @sakuzu/tabane', () => {
    expect(Object.keys(tabane).sort()).toEqual(MAIN.values);
    expect(typesOf('index.ts')).toEqual(MAIN.types);
  });

  it('are those of @sakuzu/tabane/columns', () => {
    expect(Object.keys(columns).sort()).toEqual(COLUMNS.values);
    expect(typesOf('columns.ts')).toEqual(COLUMNS.types);
  });
});
