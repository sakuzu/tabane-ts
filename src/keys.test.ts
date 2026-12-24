// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { keyAfter, keyBefore, rowSuffixOf } from './ids.js';

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** `n` keys made one after the other from a key */
function walk(from: string, next: (key: string) => string | null, n: number): string[] {
  const out: string[] = [];
  let key = from;
  for (let i = 0; i < n; i++) {
    key = next(key) as string;
    out.push(key);
  }
  return out;
}

describe('the keys at the ends of a list', () => {
  // The key after and the key before each key
  const table: [key: string, after: string | null, before: string | null][] = [
    ['V', 'W1', 'Uz'],
    ['W1', 'W2', 'V'],
    ['Wy', 'Wz', 'Wx'],
    ['Wz', 'X01', 'Wy'],
    ['X01', 'X02', 'Wz'],
    ['X0z', 'X11', 'X0y'],
    ['X11', 'X12', 'X0z'],
    ['Xzz', 'Y001', 'Xzy'],
    ['Y001', 'Y002', 'Xzz'],
    ['Uz', 'V', 'Uy'],
    ['U1', 'U2', 'Tzz'],
    ['Tzz', 'U1', 'Tzy'],
    ['T11', 'T12', 'T0z'],
    ['T01', 'T02', 'Szzz'],
    // What follows the whole part is left out
    ['W5abc', 'W6', 'W4'],
    ['X0zQ', 'X11', 'X0y'],
    ['V5', 'W1', 'Uz'],
    ['Vzzz', 'W1', 'Uz'],
    ['U5abc', 'U6', 'U4'],
    // The digits a key lacks are read as `0`
    ['W', 'W1', 'V'],
    ['X', 'X01', 'Wz'],
    ['X1', 'X11', 'X0z'],
    ['Y', 'Y001', 'Xzz'],
    ['U', 'U1', 'Tzz'],
    ['T1', 'T11', 'T0z'],
    // A key that was not made at an end
    ['UzUz', 'V', 'Uy'],
    ['V0', 'W1', 'Uz'],
    ['W0z', 'W1', 'V'],
    [`zV`, `zV${'0'.repeat(28)}1`, `zU${'z'.repeat(29)}`],
    [`z${'z'.repeat(30)}`, null, `z${'z'.repeat(29)}y`],
    ['z'.repeat(1024), null, `z${'z'.repeat(29)}y`],
    [`0${'0'.repeat(30)}1`, `0${'0'.repeat(30)}2`, null],
    [`${'0'.repeat(1023)}1`, `0${'0'.repeat(30)}1`, null],
  ];

  it('are those of the table', () => {
    for (const [key, after, before] of table) {
      expect(keyAfter(key), `after ${key}`).toBe(after);
      expect(keyBefore(key), `before ${key}`).toBe(before);
    }
  });

  it('are after and before the key, of key digits, and never end with 0', () => {
    for (const [key] of table) {
      for (const [made, side] of [
        [keyAfter(key), 1],
        [keyBefore(key), -1],
      ] as const) {
        if (made === null) continue;
        expect(made < key ? -1 : 1, `${made} next to ${key}`).toBe(side);
        expect(made.endsWith('0'), made).toBe(false);
        expect(
          [...made].every((c) => DIGITS.includes(c)),
          made,
        ).toBe(true);
      }
    }
  });

  it('run in their order, each next to the one before, in both directions', () => {
    const up = walk('V', keyAfter, 300_000);
    expect(up.slice(0, 2)).toEqual(['W1', 'W2']);
    expect(up[61]).toBe('X01');
    let previous = 'V';
    let longest = 0;
    for (const key of up) {
      if (key <= previous || keyBefore(key) !== previous) expect(key).toBe(previous);
      previous = key;
      longest = Math.max(longest, key.length);
    }
    const down = walk('V', keyBefore, 300_000);
    expect(down.slice(0, 2)).toEqual(['Uz', 'Uy']);
    expect(down[61]).toBe('Tzz');
    previous = 'V';
    for (const key of down) {
      if (key >= previous || keyAfter(key) !== previous) expect(key).toBe(previous);
      previous = key;
      longest = Math.max(longest, key.length);
    }
    expect(longest).toBe(5);
  });

  it('come after every row of a block whose last row they are made from', () => {
    for (const stem of ['V', 'W5', 'X0z', 'Y', 'Uz', 'T1', 'zV', 'V111']) {
      for (const last of [0, 60, 61, 3721, 3722, 226_980, 1_000_000]) {
        const made = keyAfter(stem + rowSuffixOf(last)) as string;
        for (const row of [0, last >> 1, last]) {
          expect(stem + rowSuffixOf(row) < made, `${stem} ${row} ${made}`).toBe(true);
        }
        expect(stem < made).toBe(true);
      }
    }
  });

  it('are none for what does not start with key digits', () => {
    for (const key of ['', '~', 'é', 'W~', 'X1~', 'U-', '\u{1f600}']) {
      expect(keyAfter(key), key).toBe(null);
      expect(keyBefore(key), key).toBe(null);
    }
    // Past its whole part anything may follow
    expect(keyAfter('W1~')).toBe('W2');
    expect(keyBefore('W2~')).toBe('W1');
  });
});
