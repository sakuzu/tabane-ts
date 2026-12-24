# tabane-ts

[English](README.md)

[Tabane](https://github.com/sakuzu/tabane) とその値の TypeScript の実装です。
Tabane は、行を列ごとにまとめたブロックとして書き、各ブロックを内容の SHA-256 で名付ける形式です。
形式と値とテストベクトルは、そちらで定めています。このパッケージはその仕様に従い、同じ入力から
[tabane-go](https://github.com/sakuzu/tabane-go) と同じバイト列を書きます。

依存はなく、JavaScript のどの環境にもある物だけを使うので、Worker の中でも動きます。Node では 22 以上が
要ります。

## インストール

```sh
npm install @sakuzu/tabane
```

## 行を書いて読む

行は id と、利用者が名前を付けた列の値を持ちます。列の型は、`shape` (点)、`flag`、
`value` (行ごとに 1 つの値)、`struct` (行ごとのオブジェクト。キーごとの列として書きます) の 4 つです。

例では `node:zlib` の zstd で圧縮します。これは Node の 22.15 から使えます。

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
  // 内容が何であっても、ファイルに書いてある大きさより多くは作りません。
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

// ブロックごとのファイルを内容のダイジェストで持ち、マニフェストがそれを並べます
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
    // 列を typed array のまま読みます
    for (const column of page.columns) {
      if (column.type === 'shape') console.log(column.forms.map((form) => form.points));
    }
    // 行ごとのオブジェクトにもできます
    console.log(readRows(page));
  }
}
```

Tabane は zstd の実装を持ちません。上の例のように、実行環境の zstd を渡します。渡さない時は、ファイルの
部分を圧縮せずに保存します。その場合、圧縮した部分のあるファイルは読めません。

`digestOf` と `manifestEntryOf` は `crypto.subtle` を使います。Web のページでは、安全なコンテキスト (HTTPS か
localhost) でだけ使えます。`sha256Hex` は、これを使わずに同じダイジェストを出しますが、遅くなります。

## 文書

- [tabane-ts の使い方](docs/usage.ja.md): 行を書く、ファイルに保存する、読む、変わった所だけを取得する、
  自分で書いていないファイルを読む
- [API リファレンス](https://sakuzu.github.io/tabane-ts/) (英語)
- [Tabane](https://github.com/sakuzu/tabane/blob/main/README.ja.md): どんな形式で、どんな時に使うか

## 2 つのエントリーポイント

- `@sakuzu/tabane` は、ブロック、ファイル、マニフェストを書いて読みます。値と、その正規化したバイト列
  (`encodeCanonicalValue`) と JSON の形 (`valueToJSON`)、行の id とキーも扱います
- `@sakuzu/tabane/columns` は、ページの列を配列のまま自分で管理するプログラムのための物です。文字列のバイトの列
  (`ByteColumnBuilder`)、キーごとの値の列 (`KeyValuesBuilder`、`readValue`)、次元の違う座標のコピー
  (`copyCoordinates`) を扱います

## メモリー

ページやブロックを開くメモリーは、行の数ではなくバイトの数に応じて増えます。数十バイトのページが、2^20 行あると
書いている事もあります。`readRows` と `readKeys` は行ごとに物を作るので、自分で書いていないページでは、
呼ぶ前にページの `length` を見てください。`readRows` の行は、同じ値を共有します。値を書き換えないで
ください。

`readBlockFile` と `unpackFile` は、解凍すると `maxContentBytes` (省くと 1 GiB) を超えると書いてある
ファイルを拒否します。自分で書いていないファイルには、小さい値を渡してください。この上限は、ファイルに
書いてある大きさを見る物です。`decompress` は、例のように、渡された `contentBytes` で止めてください。

## エラー

受け付けられない物があると、`TabaneError` を投げます。`code` は、渡された物を書けない時は
`invalidInput`、バイトが形式に合わない時は `unsupportedFormat` です。

## 開発

テストは隣の `sakuzu/tabane` の clone (`../tabane`) からベクトルを読みます。
`npm run vectors:write` は、`src/vectors.test.ts` と
`src/values-vectors.test.ts` の場面からベクトルをそこへ書き直します。

```sh
npm install
npm run typecheck
npm run lint
npm test
npm run build
npm run check:documents
```

問題の報告のしかたは [CONTRIBUTING.md](CONTRIBUTING.md) と [SECURITY.md](SECURITY.md) にあります
(英語のみ)。

Copyright 2026 SAKAIDA Atsushi。ライセンスは Apache License 2.0 です ([LICENSE](LICENSE))。
