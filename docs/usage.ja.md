# tabane-ts の使い方

[English](usage.md)

行を書く、ファイルに保存する、読む、変わった所だけを取得する、自分で書いていないファイルを読む、の
順に説明します。コードは上から順につながっていて、全体で Node 22.15 以降で動く 1 つのプログラムになります。
ブロック、ページ、マニフェストが何かは、
[Tabane の README](https://github.com/sakuzu/tabane/blob/main/README.ja.md) にあります。

## 準備

Tabane は zstd で圧縮しますが、zstd の実装は持っていないので、使う側が渡します。渡さない時は、圧縮せずに
保存します。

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
  // 中身が何であっても、ファイルに書いてある大きさで止める
  decompress: (stored, contentBytes) =>
    zstdDecompressSync(stored, { maxOutputLength: Math.max(1, contentBytes) }),
};
```

## 行を書く

列に名前と型を付け、行を順に渡します。

```ts
const columns: Record<string, ColumnType> = {
  outline: 'shape', // 点。名前と深さを持つ
  locked: 'flag', // 付いているかどうか
  data: 'struct', // 1 行に 1 つのオブジェクト。キーごとの列に分けて書く
};

// origin は、どこで作った id かを表す 13 桁。行に番号を付けるプログラムごとに 1 つ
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

- `depth` は、点が何段のリストに入っているかです。1 つの点は 0、点のリストは 1、リストのリストは 2、
  もう 1 段深い物は 3 です。`name` は自由に付けられ、Tabane は読みません
- 値の無い列は、行に書きません
- 点は x と y の 2 つの値を持ちます。3 つか 4 つの時は、入力か行に `dimensions` (`xyz`、`xym`、`xyzm`) を
  渡します
- `parent` と `stem` は行の位置を決めます。行は親 (無い時は空の文字列) に属し、stem と番号から作ったキーを
  持ちます
- `targetBytes` を渡さない時、`writeBlocks` は 4 MiB でブロックを区切ります。小さくすると、変更の後に
  取得する量は減り、ファイルの数は増えます。ただし、ブロックは 1 ページより小さくなりません。1 ページは、
  `targetRows` と `targetVertices` を渡さない時、1,000 行か 40,000 点までです
  (1 行でそれより多くの点を持つ行は、1 行で 1 ページになります)

書けない物があると、何も返さずに `TabaneError` を投げます。id やキーの重なりと、キーの順は確かめません。

## JSON に無い値

`value` 列と `struct` 列には、JSON の値のほかに、`BigInteger`、`Decimal`、`Bytes`、`CalendarDate`、
`TimeOfDay`、`DateTime`、`Duration`、`Reference` のクラスの値を入れられます。

```ts
const typed = writeBlock({
  parent: '',
  stem: 'V',
  columns: { checked: 'value', data: 'struct' },
  rows: [
    {
      id: 'desk 7', // id には自由な文字列も使える
      values: {
        checked: CalendarDate.of(2026, 12, 24),
        data: {
          price: Decimal.parse('12.50'), // 桁を保つ。12.5 とは別の値
          serial: 2n ** 60n, // 読み戻すと BigInteger になる
          note: null, // null も値。値が無い時はキーを書かない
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

- `{ $decimal: '12.50' }` のようなオブジェクトは、キーが 1 つのオブジェクトとして保存します。`Decimal` に
  するには `valueFromJSON` を使います
- マニフェストにあるのは、`formatId` で作る id の範囲だけです。文字列の id からブロックを探すには、自分で
  索引を持ってください

## ファイルに保存する

ブロックごとに 1 つのファイルを、ダイジェストの名前で保存します。マニフェストはブロックの一覧で、これにも
ダイジェストがあります。上書きするのは、今のマニフェストがどれかを書いた最後のファイルだけです。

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

`system` は、x と y が何の座標かを、マニフェストを読む人のために書く名前です。Tabane は読みません。

## 行を読む

マニフェストを読み、そこに書いてあるブロックを読みます。

```ts
const manifest = readManifest(await readFile(join(folder, first)));
console.log(manifest.blocks.length, 'blocks');

const content = unpackFile(await readFile(join(folder, 'blocks', manifest.blocks[0].digest)), {
  compressor,
});
const [page] = readBlock(content);

// 列として読む。行ごとのオブジェクトは作らない
for (const column of page.columns) {
  if (column.type === 'shape') {
    for (const form of column.forms) console.log(form.name, form.points.subarray(0, 4));
  } else if (column.type === 'struct') {
    const height = column.keys.indexOf('height');
    console.log('height of row 0:', readValue(column.columns[height], 0));
  }
}

// 行ごとのオブジェクトとして読む
console.log(readRows(page)[0]);
```

`readBlockFile` は、同じ事をファイルから 1 回の呼び出しで行い、キャッシュも返します
([行から作った物を保存する](#行から作った物を保存する))。`readBlockFilePages` は、1 回進めるたびに 1 ページを
読むジェネレーターです。メインスレッドで使うと、ページの間で画面を描画できます。ページどうしの関係は最後の
ページの後に確かめるので、終わりまで進めてから 1 つのブロックとして使います。同じ値を持つ行は 1 つのオブジェクトを共有する
ので、`readRows` が返した物は書き換えないでください。次の例のように、新しいオブジェクトを作ります。

## 行を変更し、変わった所だけを取得する

行を変更するには、その行のブロックを見つけて書き直し、新しいマニフェストを作ります。ほかのブロックの項目は
そのまま使います。

```ts
const id = formatId({ origin, number: 4321 });
const { number } = parseId(id) as { origin: string; number: number };

let at = -1;
let stem = '';
let changed: Row[] = [];
for (const [k, entry] of manifest.blocks.entries()) {
  // 範囲で分かるのは、id があるかもしれない事だけ。あるかどうかは行を見る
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
  stem, // 元のブロックの stem
  columns,
  rows: changed,
  dimensions: old.dimensions, // 点が x と y だけの時は無い
});
const entry = await manifestEntryOf(block);
await writeFile(join(folder, 'blocks', entry.digest), packBlock(block, { compressor }));
const second = await saveManifest({
  ...manifest,
  blocks: manifest.blocks.map((b, k) => (k === at ? entry : b)),
});
```

最初の版を持っている読み手は、ダイジェストを比べます。

```ts
const held = new Set(manifest.blocks.map((b) => b.digest));
const next = readManifest(await readFile(join(folder, second)));
const missing = next.blocks.filter((b) => !held.has(b.digest));
console.log('to fetch:', missing.length, 'of', next.blocks.length); // to fetch: 1 of 5
```

- 読み戻した行はキーを持っているので、書き直しても位置は変わりません。stem は元のブロックの物を渡し、
  `targetRows` や `targetVertices` を渡していた時は、それも同じ値を渡します。違う値を渡すと、同じ行でも
  ダイジェストが変わります。stem が違う時は、キーを 1 つずつ全部書くので大きくもなります
- 読み戻した行は次元を持っていません。次元の違う行が 1 つのブロックにある時は、行ごとに、その行があった
  ページの `shape` 列の `dimensions` を、行の `dimensions` に渡します
- 先頭の近くで行を足したり消したりした後に、`writeBlocks` で全部の行を書き直さないでください。区切りが
  ずれて、それより後のブロックが全部変わります。変わったブロックだけを書きます
- 末尾に行を足すには、最後のブロックの行の後に置き、元の stem で書き直します。`key` の無い行には、ブロックの
  中の位置で決まるキーが付きます。ブロックから行を取り除いた後、ブロックを 2 つに分けた後、自分でキーを
  付けた行がある時は、ほかの行のキーと重なることがあります。その時は、
  前の行のキーから `keyAfter` で作った `key` を付けます。stem に ASCII の英数字ではない文字があると、
  `keyAfter` は null を返すことがあります。null の時は、前の行のキーに `rowSuffixOf(0)` をつなぎます。続けて
  何行も足す時は、同じキーに `rowSuffixOf(1)`、`rowSuffixOf(2)` とつないでいきます
- ブロックが大きくなりすぎたら、行を 2 つのブロックに分けて書きます

## 自分で書いていないファイルを読む

行を読む前に、マニフェストに書いてあるダイジェストと大きさを、ブロックと照らし合わせます。

```ts
async function readChecked(file: Uint8Array, entry: Manifest['blocks'][number]): Promise<Row[]> {
  if (entry.contentBytes > 64 * 1024 * 1024 || entry.rowCount > 1_000_000) {
    throw new Error('a block larger than this program takes');
  }
  // ファイルに書いてある大きさが上限を超えると、解凍する前に断る
  const content = unpackFile(file, { compressor, maxContentBytes: 128 * 1024 * 1024 });
  if ((await digestOf(content)) !== entry.digest) throw new Error('not the block of the manifest');
  const pages = readBlock(content);
  // 数十バイトのページが 2^20 行あると書いている事もあり、readRows は行ごとに物を作る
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

ダイジェストで分かるのは、マニフェストに書いてあるブロックと同じ物だという事だけです。マニフェストか、その
ダイジェストは、信頼できる所から受け取ってください。

## 行から作った物を保存する

ファイルにはキャッシュを付けられます。索引のように、ページの行から作った物で、作り直したくない物を入れます。
キャッシュはダイジェストに含まれず、Tabane は中を読みません。

```ts
const withCache = packBlock(blocks[0], {
  compressor,
  // ページ k の部分の番号は k + 1
  caches: [{ part: 1, name: 'my-index/1', content: new Uint8Array([1, 2, 3]) }],
});
console.log(unpackFile(withCache, { compressor }).length === blocks[0].content.length); // true
```

ダイジェストはキャッシュを保証しないので、使う前に行と照らし合わせるか、自分で書いたファイルの物だけを使って
ください。

## ほかの文書

- [API リファレンス](https://sakuzu.github.io/tabane-ts/) (英語)
- [形式の解説](https://github.com/sakuzu/tabane/blob/main/GUIDE.ja.md)。バイト列まで説明します
