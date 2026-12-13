import { describe, expect, it } from 'vitest';
import {
  angleToValue,
  ANGLE_MAX,
  ANGLE_MIN,
  arcPath,
  clamp01,
  DRAG_PX_PER_FULL,
  dragValue,
  FINE_DIVISOR,
  isOwnershipGlyph,
  KNOB_PX,
  keyValue,
  OWNERSHIP,
  ownershipKind,
  ownershipLabel,
  polar,
  safeNorm,
  valueText,
  valueToAngle,
  wheelValue,
} from './knob';

describe('angle math', () => {
  it('sweeps 270 degrees centred on straight up', () => {
    expect(ANGLE_MAX - ANGLE_MIN).toBe(270);
    expect(valueToAngle(0)).toBe(-135);
    expect(valueToAngle(0.5)).toBe(0);
    expect(valueToAngle(1)).toBe(135);
  });

  it('clamps out-of-range values and round-trips', () => {
    expect(valueToAngle(-3)).toBe(-135);
    expect(valueToAngle(9)).toBe(135);
    for (const v of [0, 0.1, 0.25, 0.5, 0.77, 1]) expect(angleToValue(valueToAngle(v))).toBeCloseTo(v, 10);
    expect(angleToValue(-400)).toBe(0);
    expect(angleToValue(400)).toBe(1);
  });

  it('places 0 degrees straight up and 90 degrees to the right', () => {
    const up = polar(50, 50, 10, 0);
    expect(up.x).toBeCloseTo(50);
    expect(up.y).toBeCloseTo(40);
    const right = polar(50, 50, 10, 90);
    expect(right.x).toBeCloseTo(60);
    expect(right.y).toBeCloseTo(50);
  });

  it('uses the three physical sizes', () => {
    expect(KNOB_PX).toEqual({ hero: 50, std: 38, trim: 28 });
  });
});

describe('arc path', () => {
  it('is empty for a zero-length span and for NaN-free clamps', () => {
    expect(arcPath(25, 25, 20, 0.3, 0.3)).toBe('');
    expect(arcPath(25, 25, 20, 0, 0)).toBe('');
  });

  it('starts at the min angle and ends at the value', () => {
    const d = arcPath(25, 25, 20, 0, 0.5);
    const start = polar(25, 25, 20, -135);
    const end = polar(25, 25, 20, 0);
    expect(d.startsWith(`M${Math.round(start.x * 100) / 100} ${Math.round(start.y * 100) / 100}`)).toBe(true);
    expect(d).toContain(`${Math.round(end.x * 100) / 100} ${Math.round(end.y * 100) / 100}`);
  });

  it('sets the large-arc flag only past 180 degrees', () => {
    const flag = (d: string) => d.split(' ')[4];
    expect(flag(arcPath(25, 25, 20, 0, 0.5))).toBe('0'); // 135 deg
    expect(flag(arcPath(25, 25, 20, 0, 0.8))).toBe('1'); // 216 deg
    expect(flag(arcPath(25, 25, 20, 0, 1))).toBe('1');
  });

  it('is symmetric in its arguments (a reach arc may be given high-to-low)', () => {
    expect(arcPath(25, 25, 20, 0.7, 0.2)).toBe(arcPath(25, 25, 20, 0.2, 0.7));
  });
});

describe('drag', () => {
  it('moves a full range over DRAG_PX_PER_FULL pixels', () => {
    expect(dragValue(0, DRAG_PX_PER_FULL)).toBeCloseTo(1, 10);
    expect(dragValue(0.5, DRAG_PX_PER_FULL / 2)).toBeCloseTo(1, 10);
    expect(dragValue(0.5, -DRAG_PX_PER_FULL / 4)).toBeCloseTo(0.25, 10);
  });

  it('Shift is ten times finer', () => {
    const coarse = dragValue(0.5, 16) - 0.5;
    const fine = dragValue(0.5, 16, true) - 0.5;
    expect(coarse / fine).toBeCloseTo(FINE_DIVISOR, 8);
    expect(fine).toBeCloseTo(0.01, 10);
  });

  it('clamps at both ends', () => {
    expect(dragValue(0.9, 5000)).toBe(1);
    expect(dragValue(0.1, -5000)).toBe(0);
    expect(dragValue(1, 10)).toBe(1);
    expect(dragValue(0, -10)).toBe(0);
  });

  it('is incremental: toggling fine mid-drag does not jump', () => {
    // 40px up coarse, then 40px up fine, equals the sum of the two rates
    let v = 0.2;
    v = dragValue(v, 40);
    v = dragValue(v, 40, true);
    expect(v).toBeCloseTo(0.2 + 40 / 160 + 40 / 1600, 10);
  });

  it('is a no-op for zero movement', () => {
    expect(dragValue(0.37, 0)).toBe(0.37);
  });
});

describe('wheel', () => {
  it('scrolling up (negative deltaY) increases', () => {
    expect(wheelValue(0.5, -100)).toBeGreaterThan(0.5);
    expect(wheelValue(0.5, 100)).toBeLessThan(0.5);
  });

  it('Shift is ten times finer and results clamp', () => {
    const c = wheelValue(0.5, -40) - 0.5;
    const f = wheelValue(0.5, -40, true) - 0.5;
    expect(c / f).toBeCloseTo(10, 8);
    expect(wheelValue(0.99, -100000)).toBe(1);
    expect(wheelValue(0.01, 100000)).toBe(0);
  });
});

describe('keyboard', () => {
  it('arrows step 1%, Shift 0.1%, Page keys 10%', () => {
    expect(keyValue(0.5, 'ArrowUp')).toBeCloseTo(0.51, 10);
    expect(keyValue(0.5, 'ArrowRight')).toBeCloseTo(0.51, 10);
    expect(keyValue(0.5, 'ArrowDown')).toBeCloseTo(0.49, 10);
    expect(keyValue(0.5, 'ArrowLeft')).toBeCloseTo(0.49, 10);
    expect(keyValue(0.5, 'ArrowUp', true)).toBeCloseTo(0.501, 10);
    expect(keyValue(0.5, 'PageUp')).toBeCloseTo(0.6, 10);
    expect(keyValue(0.5, 'PageDown')).toBeCloseTo(0.4, 10);
  });

  it('Home and End jump to the ends; unknown keys are not handled', () => {
    expect(keyValue(0.5, 'Home')).toBe(0);
    expect(keyValue(0.5, 'End')).toBe(1);
    expect(keyValue(0.5, 'a')).toBeNull();
    expect(keyValue(0.5, 'Enter')).toBeNull();
  });

  it('clamps at the ends', () => {
    expect(keyValue(1, 'ArrowUp')).toBe(1);
    expect(keyValue(0, 'PageDown')).toBe(0);
  });
});

describe('clamps', () => {
  it('clamp01 and safeNorm', () => {
    expect(clamp01(-1)).toBe(0);
    expect(clamp01(2)).toBe(1);
    expect(clamp01(0.4)).toBe(0.4);
    expect(safeNorm(Number.NaN, 0.3)).toBe(0.3);
    expect(safeNorm(Infinity, 0.3)).toBe(0.3);
    expect(safeNorm(0.8)).toBe(0.8);
  });
});

describe('ownership glyphs', () => {
  it('has the six documented glyphs, all distinct', () => {
    const glyphs = Object.values(OWNERSHIP).map((o) => o.glyph);
    expect(glyphs).toEqual(['◆', '↔', '≋', '✋', '◉', '∿']);
    expect(new Set(glyphs).size).toBe(6);
  });

  it('resolves a glyph or a kind name, and nothing else', () => {
    expect(ownershipKind('◆')).toBe('stored');
    expect(ownershipKind('✋')).toBe('override');
    expect(ownershipKind('mod')).toBe('mod');
    expect(ownershipKind('x')).toBeNull();
    expect(ownershipKind('')).toBeNull();
    expect(ownershipKind(null)).toBeNull();
    expect(ownershipKind(undefined)).toBeNull();
    expect(isOwnershipGlyph('≋')).toBe(true);
    expect(isOwnershipGlyph('mod')).toBe(false);
    expect(isOwnershipGlyph(3)).toBe(false);
  });

  it('labels glyphs in plain words', () => {
    expect(ownershipLabel('∿')).toBe('modulated');
    expect(ownershipLabel('◉')).toBe('recording');
    expect(ownershipLabel('zzz')).toBe('');
  });

  it('adds what drives the value to aria-valuetext, except plain stored state', () => {
    expect(valueText('440 Hz', null)).toBe('440 Hz');
    expect(valueText('440 Hz', '◆')).toBe('440 Hz');
    expect(valueText('440 Hz', '∿')).toBe('440 Hz, modulated');
    expect(valueText('440 Hz', 'override')).toBe('440 Hz, manual override');
  });
});
