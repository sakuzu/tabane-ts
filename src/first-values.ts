// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Values written from the first value of their list (SPEC.md of github.com/sakuzu/tabane,
 * section 3.4)
 *
 * A value `v` is written from a first value `f` at `d` digits (0 to 13) as a step `k` and a
 * residual `r`: `x = (v - f) × 10^d` (one float64 difference, then one float64 product), `k` is
 * `floor(x)`, plus 1 when `x - floor(x) >= 0.5`, `c = f + k / 10^d` (one float64 division, then
 * one float64 sum, each rounded on its own), and `r` is the bits of `v` minus the bits of `c`, as
 * integers. `v` can be written so when `x` is finite, `k` is at most 2^51 in magnitude and `r` at
 * most 63 in magnitude. A reader makes `c` from `f`, `k` and `d` in the same two operations, and
 * adds `r` to its bits.
 *
 * A pure module: it depends on nothing outside this package, so it runs in a Worker as well.
 */

import { MAX_DECIMALS, POW10 } from './decimals.js';

/** The largest residual of a value written from the first value of its list, in magnitude */
export const MAX_RESIDUAL = 63;

/** The largest step of a value written from the first value of its list, in magnitude */
export const MAX_STEP = 2 ** 51;

const f64 = new Float64Array(1);
const u64 = new BigUint64Array(f64.buffer);

function bitsOf(v: number): bigint {
  f64[0] = v;
  return u64[0];
}

/**
 * The value whose bits are those of `c` plus `residual`
 */
export function withResidual(c: number, residual: number): number {
  if (residual === 0) return c;
  f64[0] = c;
  u64[0] = u64[0] + BigInt(residual);
  return f64[0];
}

/**
 * The value a reader makes of the first value, the step `k` and the digits, before its residual
 */
export function fromFirst(first: number, k: number, digits: number): number {
  return first + k / POW10[digits];
}

/**
 * The step and the residual of `v` from the first value of its list at `digits`, or null when
 * `v` cannot be written so
 */
export function stepOf(v: number, first: number, digits: number): [number, number] | null {
  const x = (v - first) * POW10[digits];
  if (!Number.isFinite(x)) return null;
  let k = Math.floor(x);
  if (x - k >= 0.5) k += 1;
  if (Math.abs(k) > MAX_STEP) return null;
  // k + 0 turns a -0 into 0
  k += 0;
  const residual = bitsOf(v) - bitsOf(fromFirst(first, k, digits));
  if (residual > BigInt(MAX_RESIDUAL) || residual < -BigInt(MAX_RESIDUAL)) return null;
  return [k, Number(residual)];
}

/**
 * The fewest digits at which every value of a dimension of a row that is not the first of its
 * list can be written from the first value of its list: -1 when none, or when every list of the
 * row has its first value only
 *
 * @param values The values of the points, interleaved, `stride` of them per point
 * @param start The first point of the row
 * @param listEnds Where each list of the row ends, in points
 * @param d The dimension
 */
export function firstValueDigitsOf(
  values: Float64Array,
  start: number,
  listEnds: readonly number[],
  stride: number,
  d: number,
): number {
  let any = false;
  let from = start;
  for (const end of listEnds) {
    if (end - from >= 2) any = true;
    from = end;
  }
  if (!any) return -1;
  for (let digits = 0; digits <= MAX_DECIMALS; digits++) {
    let ok = true;
    from = start;
    for (const end of listEnds) {
      if (end === from) continue;
      const first = values[from * stride + d];
      for (let p = from + 1; p < end && ok; p++) {
        if (stepOf(values[p * stride + d], first, digits) === null) ok = false;
      }
      if (!ok) break;
      from = end;
    }
    if (ok) return digits;
  }
  return -1;
}
