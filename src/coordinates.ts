// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The dimensions of the coordinates
 *
 * A coordinate holds `x` and `y`, and may hold a `z` and an `m` (a measure, such as a time). The
 * values of a coordinate are interleaved in one array, in the order of their dimensions: `xy`,
 * `xyz`, `xym`, `xyzm`. A column holds one of them for all its
 * coordinates, so the coordinate `v` starts at `v * stride`. A column of `xy` pays for no other
 * value. A `z` or an `m` that a coordinate does not have is NaN: a coordinate of `xy` in a
 * column of `xyz` has a `z` of NaN, and one of `xym` in a column of `xyzm` is `[x, y, NaN, m]`.
 *
 * A pure module: it uses only this package, so it runs in a Worker as well.
 */

import { TabaneError } from './error.js';

/**
 * The dimensions of the coordinates of a column: `x` and `y`, with a `z`, an `m`, or both. The
 * values of a coordinate are in this order.
 */
export type CoordinateDimensions = 'xy' | 'xyz' | 'xym' | 'xyzm';

/** The number of values of a coordinate of each dimensions */
const STRIDES: Readonly<Record<CoordinateDimensions, 2 | 3 | 4>> = {
  xy: 2,
  xyz: 3,
  xym: 3,
  xyzm: 4,
};

/** Where `z` and `m` are in a coordinate of each dimensions (-1 for none) */
const Z_AT: Readonly<Record<CoordinateDimensions, number>> = { xy: -1, xyz: 2, xym: -1, xyzm: 2 };
const M_AT: Readonly<Record<CoordinateDimensions, number>> = { xy: -1, xyz: -1, xym: 2, xyzm: 3 };

/**
 * Whether a value names dimensions of coordinates
 */
export function isCoordinateDimensions(value: unknown): value is CoordinateDimensions {
  return value === 'xy' || value === 'xyz' || value === 'xym' || value === 'xyzm';
}

/**
 * The number of values of a coordinate of dimensions (`xy` when omitted)
 */
export function strideOf(dims: CoordinateDimensions | undefined): 2 | 3 | 4 {
  return STRIDES[dims ?? 'xy'];
}

/**
 * Whether every dimension of `inner` is one of `outer` (the coordinates of `inner` can be
 * written into a column of `outer` without losing a value)
 */
export function dimensionsWithin(
  inner: CoordinateDimensions,
  outer: CoordinateDimensions,
): boolean {
  return (Z_AT[inner] < 0 || Z_AT[outer] >= 0) && (M_AT[inner] < 0 || M_AT[outer] >= 0);
}

/**
 * The dimensions that hold every dimension of both
 */
export function unionDimensions(
  a: CoordinateDimensions,
  b: CoordinateDimensions,
): CoordinateDimensions {
  const z = Z_AT[a] >= 0 || Z_AT[b] >= 0;
  const m = M_AT[a] >= 0 || M_AT[b] >= 0;
  return z ? (m ? 'xyzm' : 'xyz') : m ? 'xym' : 'xy';
}

/**
 * Where each value of a point of `inner` goes in a point of `outer`, which holds every dimension
 * of it: x at 0, y at 1, then its z and its m at theirs
 *
 * @throws when `outer` does not hold a dimension of `inner`
 */
export function placesWithin(
  inner: CoordinateDimensions,
  outer: CoordinateDimensions,
): readonly number[] {
  if (!dimensionsWithin(inner, outer)) {
    throw new TabaneError('invalidInput', `coordinates of ${inner} cannot be written as ${outer}`);
  }
  const places = [0, 1];
  if (Z_AT[inner] >= 0) places.push(Z_AT[outer]);
  if (M_AT[inner] >= 0) places.push(M_AT[outer]);
  return places;
}

/**
 * Copies coordinates from a column of some dimensions into one of others that holds them (a
 * dimension the source does not have is NaN)
 *
 * @param source The coordinates read
 * @param sourceDims Their dimensions
 * @param from The first coordinate read
 * @param count The number of coordinates
 * @param target The coordinates written
 * @param targetDims Their dimensions
 * @param at The first coordinate written
 * @throws when the source has a dimension the target does not
 */
export function copyCoordinates(
  source: Float64Array,
  sourceDims: CoordinateDimensions,
  from: number,
  count: number,
  target: Float64Array,
  targetDims: CoordinateDimensions,
  at: number,
): void {
  if (sourceDims === targetDims) {
    const stride = STRIDES[sourceDims];
    const end = (from + count) * stride;
    for (let i = from * stride, o = at * stride; i < end; i++, o++) target[o] = source[i];
    return;
  }
  if (!dimensionsWithin(sourceDims, targetDims)) {
    throw new TabaneError(
      'invalidInput',
      `coordinates of ${sourceDims} cannot be written as ${targetDims}`,
    );
  }
  const s = STRIDES[sourceDims];
  const t = STRIDES[targetDims];
  const sz = Z_AT[sourceDims];
  const sm = M_AT[sourceDims];
  const tz = Z_AT[targetDims];
  const tm = M_AT[targetDims];
  for (let v = 0; v < count; v++) {
    const i = (from + v) * s;
    const o = (at + v) * t;
    target[o] = source[i];
    target[o + 1] = source[i + 1];
    if (tz >= 0) target[o + tz] = sz >= 0 ? source[i + sz] : Number.NaN;
    if (tm >= 0) target[o + tm] = sm >= 0 ? source[i + sm] : Number.NaN;
  }
}
