// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Imports the two entries of the package built, by the names its users write, and sees that an
 * error of one is a `TabaneError` of the other
 */

import { TabaneError } from '@sakuzu/tabane';
import { utf8String } from '@sakuzu/tabane/columns';

try {
  utf8String({ offsets: Int32Array.of(0, 1), bytes: Uint8Array.of(0xff) }, 0);
} catch (error) {
  if (error instanceof TabaneError && error.code === 'unsupportedFormat') {
    console.log('both entries import, with one TabaneError');
    process.exit(0);
  }
  throw error;
}
throw new Error('a string that is not UTF-8 was read');
