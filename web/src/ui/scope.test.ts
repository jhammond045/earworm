import { describe, expect, it } from 'vitest';
import { bandIndexAt, scopeSamples, strokeBands, valueAtY, type ScopeParams } from './scope';

const base: ScopeParams = { cutoff: 0.6, res: 0.3, fold: 0, fm: 0, level: 0.8, active: true };

describe('scopeSamples', () => {
  it('returns the requested length and stays within -1..1 at the extremes', () => {
    const s = scopeSamples({ ...base, cutoff: 1, res: 1, fold: 1, fm: 1, level: 1 }, 200, 0.3);
    expect(s).toHaveLength(200);
    for (const v of s) {
      expect(Number.isFinite(v)).toBe(true);
      expect(Math.abs(v)).toBeLessThanOrEqual(1);
    }
  });

  it('is silent when inactive or at level 0', () => {
    expect(Math.max(...scopeSamples({ ...base, active: false }, 64).map(Math.abs))).toBe(0);
    expect(Math.max(...scopeSamples({ ...base, level: 0 }, 64).map(Math.abs))).toBe(0);
  });

  it('level scales amplitude', () => {
    const peak = (a: Float32Array) => Math.max(...a.map(Math.abs));
    expect(peak(scopeSamples({ ...base, level: 0.4 }, 256))).toBeLessThan(peak(scopeSamples({ ...base, level: 0.9 }, 256)));
  });

  it('opening the cutoff adds harmonics (more curvature per sample)', () => {
    // second difference: the output is amplitude-normalized, so total variation says nothing
    const rough = (a: Float32Array) => {
      let t = 0;
      for (let i = 2; i < a.length; i++) t += Math.abs(a[i] - 2 * a[i - 1] + a[i - 2]);
      return t;
    };
    expect(rough(scopeSamples({ ...base, cutoff: 0.05 }, 256))).toBeLessThan(rough(scopeSamples({ ...base, cutoff: 1 }, 256)));
  });

  it('fold and fm change the shape', () => {
    const plain = scopeSamples(base, 128);
    expect(scopeSamples({ ...base, fold: 0.8 }, 128)).not.toEqual(plain);
    expect(scopeSamples({ ...base, fm: 0.8 }, 128)).not.toEqual(plain);
  });

  it('phase shifts the trace and a whole cycle repeats it', () => {
    const a = scopeSamples(base, 90, 0);
    expect(scopeSamples(base, 90, 0.2)).not.toEqual(a);
    const b = scopeSamples(base, 90, 1);
    for (let i = 0; i < a.length; i++) expect(b[i]).toBeCloseTo(a[i], 5);
  });

  it('survives NaN and out-of-range params', () => {
    const s = scopeSamples({ ...base, cutoff: Number.NaN, res: 9, fold: -2, fm: Number.NaN, level: 5 }, 32);
    expect(Math.max(...s.map((v) => (Number.isNaN(v) ? Infinity : Math.abs(v))))).toBeLessThanOrEqual(1);
  });

  it('handles n = 0', () => {
    expect(scopeSamples(base, 0)).toHaveLength(0);
  });
});

describe('spectral bar helpers', () => {
  it('maps x to a band index, clamped', () => {
    expect(bandIndexAt(0, 160, 16)).toBe(0);
    expect(bandIndexAt(79, 160, 16)).toBe(7);
    expect(bandIndexAt(80, 160, 16)).toBe(8);
    expect(bandIndexAt(-30, 160, 16)).toBe(0);
    expect(bandIndexAt(999, 160, 16)).toBe(15);
    expect(bandIndexAt(5, 0, 16)).toBe(0);
  });

  it('maps y to a value with the top at 1', () => {
    expect(valueAtY(0, 40)).toBe(1);
    expect(valueAtY(40, 40)).toBe(0);
    expect(valueAtY(10, 40)).toBeCloseTo(0.75, 10);
    expect(valueAtY(-5, 40)).toBe(1);
    expect(valueAtY(90, 40)).toBe(0);
    expect(valueAtY(3, 0)).toBe(0);
  });

  it('fills every band between two pointer samples with interpolated values', () => {
    expect(strokeBands(2, 0, 2, 0.5)).toEqual([[2, 0.5]]);
    const up = strokeBands(2, 0, 6, 1);
    expect(up.map(([i]) => i)).toEqual([2, 3, 4, 5, 6]);
    expect(up.map(([, v]) => v)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    const down = strokeBands(5, 1, 3, 0);
    expect(down.map(([i]) => i)).toEqual([5, 4, 3]);
    expect(down.map(([, v]) => v)).toEqual([1, 0.5, 0]);
  });
});
