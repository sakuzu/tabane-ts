// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// Checks the types of the code of the documents and runs it: the pieces of TypeScript of each
// document, one after the other, are one program that uses the package built.
//
// Usage: npm run build && node scripts/check-documents.mjs

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORK = join(ROOT, '.documents');
const DOCUMENTS = ['README.md', 'README.ja.md', 'docs/usage.md', 'docs/usage.ja.md'];

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK);
const programs = DOCUMENTS.map((path, k) => {
  const text = readFileSync(join(ROOT, path), 'utf8');
  const code = [...text.matchAll(/^```ts\n(.*?)^```$/gms)].map((piece) => piece[1]).join('');
  if (code === '') throw new Error(`${path} has no code`);
  const file = join(WORK, `document-${k}.ts`);
  writeFileSync(file, code);
  return { path, file };
});
const options = '--ignoreConfig --strict --module nodenext --target es2023 --types node'.split(' ');
execFileSync(
  process.execPath,
  [join(ROOT, 'node_modules/typescript/bin/tsc'), ...options, ...programs.map((p) => p.file)],
  { cwd: ROOT, stdio: 'inherit' },
);
for (const { path, file } of programs) {
  execFileSync(process.execPath, [file.replace(/ts$/, 'js')], { stdio: ['ignore', 'pipe', 2] });
  console.log(`documents: ${path} runs`);
}
rmSync(WORK, { recursive: true });
