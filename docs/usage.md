# Using tabane-ts

[日本語](usage.ja.md)

This document shows how to write rows, keep them as files, read them, fetch only what changed, and
read files you did not write. The pieces of code follow each other and make one program for Node
22.15 or later. The [README of Tabane](https://github.com/sakuzu/tabane#readme) says what blocks,
pages and manifests are.

## Prepare

Tabane compresses with zstd and has no zstd of its own: you give it one. Without a compressor, files
are stored as they are.

```ts
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  type BlockInput,
  CalendarDate,
  type ColumnType,
  type Compressor,
  Decimal,
  digestOf,
  formatId,
  type Manifest,
  manifestEntryOf,
  packBlock,
  parseId,
  type Row,
  readBlock,
  readManifest,
  readRows,
  TabaneError,
  unpackFile,
  writeBlock,
  writeBlocks,
  writeManifest,
} from '@sakuzu/tabane';
import { readValue } from '@sakuzu/tabane/columns';

const compressor: Compressor = {
  compress: (raw) => zstdCompressSync(raw),
  // Stops at the size the file says, whatever the file holds
  decompress: (stored, contentBytes) =>
    zstdDecompressSync(stored, { maxOutputLength: Math.max(1, contentBytes) }),
};
```

## Write rows

Name the columns and give their types, then give the rows in their order.

```ts
const columns: Record<string, ColumnType> = {
  outline: 'shape', // points, with a name and a depth
  locked: 'flag', // set or not
  data: 'struct', // an object per row, written as a column per key
};

// An origin says who made the ids: 13 digits, one per program that numbers rows
const origin = '1AAAAAAAAAAAA';
const rows: Row[] = [];
for (let n = 1; n <= 5000; n++) {
  rows.push({
    id: formatId({ origin, number: n }),
    values: {
      outline: { name: 'line', depth: 1, points: [[n, 0], [n + 0.5, 2.25]] },
      data: { name: `Wall ${n}`, height: 2.4 },
      ...(n === 1 ? { locked: true } : {}),
    },
  });
}

const input: BlockInput = { parent: '', stem: 'V', columns, rows };
const blocks = writeBlocks({ ...input, targetBytes: 32 * 1024 });
```

- `depth` is how many lists the points are in: 0 for one point, 1 for a list of points, 2 for a list
  of lists, 3 for one more. `name` is yours: Tabane does not read it
- A row leaves out a column it has no value in
- Points have two values, x and y. For three or four, give `dimensions` (`xyz`, `xym` or `xyzm`) to
  the input or to a row
- `parent` and `stem` place the rows: a row belongs to a parent (the empty string for none) and has
  a key made of the stem and its number
- `writeBlocks` cuts a block at 4 MiB when you give no `targetBytes`. Smaller blocks mean less to
  fetch after a change, and more files. A block holds at least one page: up to 1,000 rows or 40,000
  points, unless you give `targetRows` or `targetVertices` (a row of more points is a page of its
  own)

What cannot be written is refused with a `TabaneError` before anything is returned. The writer does
not check that ids or keys are unique, nor that keys are in order.

## Values JSON does not have

A `value` or a `struct` column takes the values of JSON, and also those of the classes `BigInteger`,
`Decimal`, `Bytes`, `CalendarDate`, `TimeOfDay`, `DateTime`, `Duration` and `Reference`.

```ts
const typed = writeBlock({
  parent: '',
  stem: 'V',
  columns: { checked: 'value', data: 'struct' },
  rows: [
    {
      id: 'desk 7', // any text may be an id
      values: {
        checked: CalendarDate.of(2026, 12, 24),
        data: {
          price: Decimal.parse('12.50'), // the digits are kept: not the same value as 12.5
          serial: 2n ** 60n, // read back as a BigInteger
          note: null, // a value: leave the key out for no value
        },
      },
    },
  ],
});
const [desk] = readRows(readBlock(typed.content)[0]);
const data = desk.values?.data as Record<string, unknown>;
console.log(String(desk.values?.checked), String(data.price), String(data.serial), data.note);
// 2026-12-24 12.50 1152921504606846976 null
```

- An object such as `{ $decimal: '12.50' }` is stored as an object of one key. `valueFromJSON`
  makes a `Decimal` of it
- A manifest lists the ranges of ids made by `formatId` only. To find the block of a text id, keep
  an index of your own

## Keep them as files

Keep each block as a file under its digest. The manifest lists the blocks, and has a digest too. Only
the last file, which says which manifest is the current one, is ever written over.

```ts
const folder = await mkdtemp(join(tmpdir(), 'tabane-'));
await mkdir(join(folder, 'blocks'));

const entries = [];
for (const block of blocks) {
  const entry = await manifestEntryOf(block);
  await writeFile(join(folder, 'blocks', entry.digest), packBlock(block, { compressor }));
  entries.push(entry);
}

async function saveManifest(manifest: Manifest): Promise<string> {
  const content = writeManifest(manifest);
  const digest = await digestOf(content);
  await writeFile(join(folder, digest), content);
  await writeFile(join(folder, 'current'), digest);
  return digest;
}

const first = await saveManifest({
  coordinateSystem: { system: 'plan' },
  partition: { type: 'order' },
  blocks: entries,
});
```

`system` names what x and y are measured in, for whoever reads the manifest. Tabane does not read it.

## Read rows

Read the manifest, then the blocks it lists.

```ts
const manifest = readManifest(await readFile(join(folder, first)));
console.log(manifest.blocks.length, 'blocks');

const content = unpackFile(await readFile(join(folder, 'blocks', manifest.blocks[0].digest)), {
  compressor,
});
const [page] = readBlock(content);

// As columns, without an object per row
for (const column of page.columns) {
  if (column.type === 'shape') {
    for (const form of column.forms) console.log(form.name, form.points.subarray(0, 4));
  } else if (column.type === 'struct') {
    const height = column.keys.indexOf('height');
    console.log('height of row 0:', readValue(column.columns[height], 0));
  }
}

// Or as an object per row
console.log(readRows(page)[0]);
```

`readBlockFile` does the same from a file in one call, and also returns its caches (see
[Keep what you made from the rows](#keep-what-you-made-from-the-rows)). `readBlockFilePages` is a
generator that reads one page at each step, so that a program on the main thread can let the screen
draw between two pages. Take the pages as a block only once it is done: it checks what they are
together after the last one. Rows that hold the same value share one object, so do not change what
`readRows` returns: make a new object, as below.

## Change rows and fetch only what changed

To change a row, find its block, write that block again and make a new manifest. The other entries
stay as they are.

```ts
const id = formatId({ origin, number: 4321 });
const { number } = parseId(id) as { origin: string; number: number };

let at = -1;
let stem = '';
let changed: Row[] = [];
for (const [k, entry] of manifest.blocks.entries()) {
  // The range says where the id may be. The rows of the block say whether it is there
  const mayHold = entry.ids.some(
    ([o, low, high]) => o === origin && low <= number && number <= high,
  );
  if (!mayHold) continue;
  const file = await readFile(join(folder, 'blocks', entry.digest));
  const pages = readBlock(unpackFile(file, { compressor }));
  const held = pages.flatMap(readRows);
  if (!held.some((row) => row.id === id)) continue;
  at = k;
  stem = pages[0].places[0].stem;
  changed = held.map((row) =>
    row.id === id ? { ...row, values: { ...row.values, locked: true } } : row,
  );
  break;
}

const old = manifest.blocks[at];
const block = writeBlock({
  parent: '',
  stem, // the one the block had
  columns,
  rows: changed,
  dimensions: old.dimensions, // absent for points of x and y
});
const entry = await manifestEntryOf(block);
await writeFile(join(folder, 'blocks', entry.digest), packBlock(block, { compressor }));
const second = await saveManifest({
  ...manifest,
  blocks: manifest.blocks.map((b, k) => (k === at ? entry : b)),
});
```

A reader that holds the first version compares the digests:

```ts
const held = new Set(manifest.blocks.map((b) => b.digest));
const next = readManifest(await readFile(join(folder, second)));
const missing = next.blocks.filter((b) => !held.has(b.digest));
console.log('to fetch:', missing.length, 'of', next.blocks.length); // to fetch: 1 of 5
```

- The rows read back carry their keys, so they keep their places when they are written again. Give
  the stem the block had, and the same `targetRows` and `targetVertices` if you gave any: otherwise
  the same rows get another digest, and with another stem every key is written in full
- The rows read back do not carry their dimensions. When rows of different dimensions are in one
  block, set the `dimensions` of each row to the `dimensions` of the shape column of the page it
  came from
- Do not write all the rows again with `writeBlocks` after adding or removing one near the start:
  the cuts move, and every block after it changes. Write the blocks that changed
- To add a row at the end, put it after the rows of the last block and write that block with its
  stem. A row without a `key` gets the key of its position in the block. That may be the key of
  another row once rows were taken out of the block, the block was split in two, or rows were given
  keys of their own. Then give the new row the `key` that `keyAfter` makes from the key of the row
  before it. `keyAfter` may give null when the stem has characters other than digits and letters of
  ASCII. When it does, use the key of the row before it followed by `rowSuffixOf(0)`, and for more
  rows the same key followed by `rowSuffixOf(1)` and so on
- When a block gets too large, write its rows as two blocks

## Read files you did not write

Check a block against the digest and the size its manifest gives, before you read its rows.

```ts
async function readChecked(file: Uint8Array, entry: Manifest['blocks'][number]): Promise<Row[]> {
  if (entry.contentBytes > 64 * 1024 * 1024 || entry.rowCount > 1_000_000) {
    throw new Error('a block larger than this program takes');
  }
  // The parts of a file say their sizes: more than the limit is refused before decompressing
  const content = unpackFile(file, { compressor, maxContentBytes: 128 * 1024 * 1024 });
  if ((await digestOf(content)) !== entry.digest) throw new Error('not the block of the manifest');
  const pages = readBlock(content);
  // A page of a few dozen bytes may say it has 2^20 rows, and readRows makes an object of each
  const count = pages.reduce((sum, p) => sum + p.length, 0);
  if (count !== entry.rowCount) throw new Error('not the number of rows of the manifest');
  return pages.flatMap(readRows);
}

const file = await readFile(join(folder, 'blocks', next.blocks[0].digest));
console.log((await readChecked(file, next.blocks[0])).length, 'rows');

try {
  await readChecked(file.subarray(0, 100), next.blocks[0]);
} catch (error) {
  if (!(error instanceof TabaneError)) throw error;
  console.log(error.code); // unsupportedFormat
}
```

The digest only says that the block is the one the manifest names. Get the manifest, or its digest,
from a place you trust.

## Keep what you made from the rows

A file may carry caches: bytes you made from the rows of a page and do not want to make again, such
as an index. They are not part of the digest, and Tabane does not read them.

```ts
const withCache = packBlock(blocks[0], {
  compressor,
  // The part of page k is k + 1
  caches: [{ part: 1, name: 'my-index/1', content: new Uint8Array([1, 2, 3]) }],
});
console.log(unpackFile(withCache, { compressor }).length === blocks[0].content.length); // true
```

As the digest does not cover a cache, check it against the rows before you use it, or take caches only
from files you wrote.

## More

- [The reference of the API](https://sakuzu.github.io/tabane-ts/)
- [The guide to the format](https://github.com/sakuzu/tabane/blob/main/GUIDE.md), down to its bytes
