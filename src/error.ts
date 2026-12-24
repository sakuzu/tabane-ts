// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** Why a {@link TabaneError} was thrown */
export type TabaneErrorCode = 'invalidInput' | 'unsupportedFormat';

/**
 * The error Tabane throws: a value that is not a value, rows it cannot write, or bytes a writer
 * never writes
 */
export class TabaneError extends Error {
  /** Why it was thrown */
  readonly code: TabaneErrorCode;

  /**
   * Creates the error
   *
   * @param code - Why it is thrown
   * @param message - A description in English, for logs
   */
  constructor(code: TabaneErrorCode, message: string) {
    super(message);
    this.name = 'TabaneError';
    this.code = code;
  }
}

/** What a message says of anything given: `String` throws for some objects */
export function shown(value: unknown): string {
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'function') return 'a function';
  return value !== null && typeof value === 'object' ? 'an object' : String(value);
}
