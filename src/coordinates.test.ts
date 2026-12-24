// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The dimensions of the coordinates
 */

import { describe, expect, it } from 'vitest';
import {
  copyCoordinates,
  dimensionsWithin,
  isCoordinateDimensions,
  strideOf,
  unionDimensions,
} from './coordinates.js';

describe('the dimensions of the coordinates', () => {
  it('have the strides of their values', () => {
    expect([strideOf('xy'), strideOf('xyz'), strideOf('xym'), strideOf('xyzm')]).toEqual([
      2, 3, 3, 4,
    ]);
    expect(strideOf(undefined)).toBe(2);
    expect(['xy', 'xyz', 'xym', 'xyzm'].every(isCoordinateDimensions)).toBe(true);
    expect([2, 'xz', 'XYZ', null].some(isCoordinateDimensions)).toBe(false);
  });

  it('hold one another when every dimension of one is in the other', () => {
    expect(dimensionsWithin('xy', 'xyz')).toBe(true);
    expect(dimensionsWithin('xyz', 'xyzm')).toBe(true);
    expect(dimensionsWithin('xym', 'xyzm')).toBe(true);
    expect(dimensionsWithin('xyz', 'xym')).toBe(false);
    expect(dimensionsWithin('xyzm', 'xyz')).toBe(false);
    expect(unionDimensions('xyz', 'xym')).toBe('xyzm');
    expect(unionDimensions('xy', 'xym')).toBe('xym');
    expect(unionDimensions('xy', 'xy')).toBe('xy');
  });

  it('copy coordinates into more dimensions, the missing ones NaN, each in its place', () => {
    const xym = Float64Array.of(1, 2, 10, 3, 4, 20);
    const out = new Float64Array(8);
    copyCoordinates(xym, 'xym', 0, 2, out, 'xyzm', 0);
    expect(Array.from(out)).toEqual([1, 2, Number.NaN, 10, 3, 4, Number.NaN, 20]);
    const xy = new Float64Array(2);
    copyCoordinates(Float64Array.of(5, 6, 7), 'xyz', 0, 1, new Float64Array(3), 'xyz', 0);
    expect(() => copyCoordinates(Float64Array.of(5, 6, 7), 'xyz', 0, 1, xy, 'xy', 0)).toThrow(
      /xyz cannot be written as xy/,
    );
  });
});
