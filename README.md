# tabane-ts

[日本語](README.ja.md)

The implementation in TypeScript of [Tabane](https://github.com/sakuzu/tabane), a format of rows
written as blocks of columns named by the SHA-256 of their content, and of its values. The format,
its values and its test vectors are defined there; this package follows that document, and writes
the same bytes as [tabane-go](https://github.com/sakuzu/tabane-go) from the same input.

It has no dependency and uses only what every platform of JavaScript has, so it runs in a Worker as
well. In Node, it needs version 22 or later.

## Install

```sh
npm install @sakuzu/tabane
```

## Writing and reading rows

A row has an id and values in columns the user names. A column is a `shape` (points), a `flag`, a
`value` (one value per row) or a `struct` (an object per row, written as a column per key).

The example compresses with the zstd of `node:zlib`, which Node has from 22.15.

```ts
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  type Compressor,
  digestOf,
  formatId,
  manifestEntryOf,
  packBlock,
  readBlockFile,
  readRows,
  writeBlocks,
  writeManifest,
} from '@sakuzu/tabane';

const compressor: Compressor = {
  compress: (raw) => zstdCompressSync(raw),
  // Never makes more than the bytes the file says, whatever the file holds.
  decompress: (stored, contentBytes) =>
    zstdDecompressSync(stored, { maxOutputLength: Math.max(1, contentBytes) }),
};

const origin = '1AAAAAAAAAAAA';
const blocks = writeBlocks({
  parent: '',
  stem: 'V',
  columns: { outline: 'shape', locked: 'flag', data: 'struct' },
  rows: [
    {
      id: formatId({ origin, number: 1 }),
      values: {
        outline: { name: 'line', depth: 1, points: [[0, 0], [4.5, 0], [4.5, 3]] },
        data: { name: 'Wall', height: 2.4 },
      },
    },
    {
      id: formatId({ origin, number: 2 }),
      values: {
        outline: { name: 'point', depth: 0, points: [1.2, 0.8] },
        locked: true,
        data: { name: 'Lamp' },
      },
    },
  ],
});

// A file per block, kept under the digest of its content, and the manifest that lists them
const files = new Map<string, Uint8Array>();
for (const block of blocks) {
  files.set(await digestOf(block.content), packBlock(block, { compressor }));
}
const manifest = writeManifest({
  coordinateSystem: { system: 'plan' },
  partition: { type: 'order' },
  blocks: await Promise.all(blocks.map((block) => manifestEntryOf(block))),
});

for (const file of files.values()) {
  for (const page of readBlockFile(file, { compressor }).pages) {
    // The columns, as typed arrays
    for (const column of page.columns) {
      if (column.type === 'shape') console.log(column.forms.map((form) => form.points));
    }
    // Or an object per row
    console.log(readRows(page));
  }
}
```

Tabane has no compressor of its own: the platform gives one of zstd, as above. Without one, the
parts of a file are stored as they are, and a file whose parts are compressed is not read.

`digestOf` and `manifestEntryOf` use `crypto.subtle`, which a page of the web has only in a secure
context (HTTPS or localhost). `sha256Hex` gives the same digest without it, and slower.

## Documents

- [Using tabane-ts](docs/usage.md): write rows, keep them as files, read them, fetch only what changed,
  and read files you did not write
- [The reference of the API](https://sakuzu.github.io/tabane-ts/)
- [Tabane](https://github.com/sakuzu/tabane#readme): what the format is and when to use it

## The two entry points

- `@sakuzu/tabane` writes and reads blocks, files and manifests, and holds the values with their
  canonical bytes (`encodeCanonicalValue`) and their JSON form (`valueToJSON`), the ids and the
  keys of rows
- `@sakuzu/tabane/columns` is for a side that keeps the columns of pages as arrays itself: the
  bytes of strings as a column (`ByteColumnBuilder`), the values of a key (`KeyValuesBuilder`,
  `readValue`) and coordinates of other dimensions (`copyCoordinates`)

## Memory

Opening a page or a block takes memory that grows with its bytes, not with its rows: a page of a few
dozen bytes may say it has 2^20 rows. `readRows` and `readKeys` make something of each row, so look
at the `length` of a page you did not write before you call them. The rows of `readRows` that hold
one value share it, so do not change it.

`readBlockFile` and `unpackFile` refuse a file that says it holds more than `maxContentBytes` once it
is decompressed (1 GiB when omitted). Give a smaller one for files you did not write. The limit is on
what the file says, so your `decompress` must stop at the `contentBytes` it is given, as the one of
the example does.

## Errors

What the package refuses, it refuses with a `TabaneError`. Its `code` is `invalidInput` for what was
given and cannot be written, and `unsupportedFormat` for bytes that are not of the format.

## Development

The tests read the vectors from a clone of `sakuzu/tabane` next to this one (`../tabane`), and
`npm run vectors:write` writes them there again from the scenarios of `src/vectors.test.ts` and
`src/values-vectors.test.ts`.

```sh
npm install
npm run typecheck
npm run lint
npm test
npm run build
npm run check:documents
```

To report a problem, see [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

Copyright 2026 SAKAIDA Atsushi. Licensed under the Apache License 2.0 ([LICENSE](LICENSE)).
