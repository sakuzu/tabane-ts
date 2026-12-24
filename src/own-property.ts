// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Copying of user-defined properties
 *
 * Property names come from the rows, so `__proto__` is an ordinary key there
 * (JSON.parse creates it as an own property). Assigning it with `target[key] = value` would
 * replace the prototype of the target instead, which hides the key, makes the other keys of
 * the value appear as inherited properties and loses the key when the value is written again. Properties
 * are therefore defined as own data properties, the same as JSON.parse does.
 */
export function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key !== '__proto__') {
    // The targets are plain objects, which inherit no setter but `__proto__`: an assignment makes
    // the same own data property, many times faster than defining it
    target[key] = value;
    return;
  }
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
