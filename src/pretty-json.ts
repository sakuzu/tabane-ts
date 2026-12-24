// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** JSON indented by 2, with every array or object that fits on its line written on one line */

const WIDTH = 100;

/**
 * @param indent The indent of the line the value is on
 * @param before The number of characters before the value on its line
 */
export function prettyJson(v: unknown, indent = 0, before = indent): string {
  const flat = JSON.stringify(v);
  if (flat === undefined) return 'null';
  if (v === null || typeof v !== 'object' || before + flat.length + 1 <= WIDTH) return flat;
  const inner = indent + 2;
  const pad = ' '.repeat(inner);
  const end = ' '.repeat(indent);
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]';
    return `[\n${v.map((x) => pad + prettyJson(x, inner)).join(',\n')}\n${end}]`;
  }
  const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
  if (entries.length === 0) return '{}';
  const lines = entries.map(([k, x]) => {
    const head = `${pad}${JSON.stringify(k)}: `;
    return head + prettyJson(x, inner, head.length);
  });
  return `{\n${lines.join(',\n')}\n${end}}`;
}
