# Changelog

All notable changes to `@sakuzu/tabane` are recorded here. This file follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The package follows semantic versioning,
apart from the versions of the format of Tabane it implements, and each version published is
tagged `vX.Y.Z`.

## [1.1.0] - Unreleased

It implements Tabane 1.0.0, as 1.0.0 does. It adds:

- `readBlockFilePages` reads the pages of a file of a block one at a time, so that a program can do
  something else between two pages. `readBlockFile` reads them all, as before

## [1.0.0] - 2026-12-24

The first version. It implements Tabane 1.0.0, and passes its test vectors.

### Added

In `@sakuzu/tabane`:

- Blocks: `writeBlock` and `writeBlocks` write them, `readBlock`, `readBlockHead` and `readPage` read
  them as columns, `readRows` as an object per row
- Files: `packBlock` and `readBlockFile` for blocks with their caches, `packFile`, `unpackFile`,
  `listFileParts`, `readFilePart` and `readFileCache` for the parts of a file
- Manifests: `manifestEntryOf`, `writeManifest`, `readManifest`, and `digestOf` or `sha256Hex` for
  digests
- Values: a class for each kind JSON does not have (`BigInteger`, `Decimal`, `Bytes`, `CalendarDate`,
  `TimeOfDay`, `DateTime`, `Duration`, `Reference`), their canonical bytes and their JSON form
- Ids and keys: `formatId`, `parseId`, `keyAfter`, `keyBefore` and others

In `@sakuzu/tabane/columns`: the columns of a page as arrays, for a program that keeps them itself.

What to know before you use it:

- It has no dependency. You give it zstd; without one, files are stored as they are, and a compressed
  file is not read
- What it refuses, it refuses with a `TabaneError` of the code `invalidInput` or `unsupportedFormat`
- Opening a page takes memory in proportion to its bytes, not to the rows it says it has. `readRows`
  and `readKeys` make something of each row
- Rows of `readRows` that hold the same value share it, so do not change what it returns
- `readBlockFile` and `unpackFile` refuse a file that says more content than `maxContentBytes` (1 GiB
  by default)
- The dimensions of points are given, never guessed from the points: `xy` unless you say otherwise
- It needs Node 22 or later, or another platform that runs modules of ES2020
