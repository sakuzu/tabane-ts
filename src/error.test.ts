// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeCanonicalValue } from './canonical-value.js';
import { TabaneError } from './error.js';
import { valueFromInput } from './value.js';

describe('the errors', () => {
  it('are TabaneError only, with the code of the cause', () => {
    const plain = readdirSync(import.meta.dirname)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .filter((name) => /new Error\(/.test(readFileSync(join(import.meta.dirname, name), 'utf8')));
    expect(plain).toEqual([]);

    const codeOf = (fn: () => unknown): string | undefined => {
      try {
        fn();
      } catch (error) {
        return error instanceof TabaneError ? error.code : 'plain';
      }
      return undefined;
    };
    expect(codeOf(() => valueFromInput(new Date(0), 'The value'))).toBe('invalidInput');
    expect(codeOf(() => decodeCanonicalValue(Uint8Array.of(99)))).toBe('unsupportedFormat');
  });
});
