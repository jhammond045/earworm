import { describe, expect, it } from 'vitest';
import {
  buildIsoGrid,
  buildPianoLayout,
  macroKnobLabel,
  midiPickupAccept,
  morphKnobFromMs,
  morphMsFromKnob,
  pitchReadout,
  quantizedSceneDelayMs,
  QWERTY_KEYS,
  ribbonThumbPct,
  ribbonValue,
  SCALE_INTERVALS,
  springToward,
  velocityFromY,
  vocalMeter,
  type PickupState,
} from './perform-side';

describe('velocityFromY', () => {
  it('plays soft at the top of a key and hard at the front, gently', () => {
    expect(velocityFromY(0, 100)).toBeCloseTo(0.45, 3);
    expect(velocityFromY(100, 100)).toBe(1);
    expect(velocityFromY(50, 100)).toBeCloseTo(0.725, 3);
  });
  it('clamps a pointer outside the key', () => {
    expect(velocityFromY(-20, 100)).toBeCloseTo(0.45, 3);
    expect(velocityFromY(500, 100)).toBe(1);
  });
  it('falls back to a medium velocity for a key with no height (a synthetic event)', () => {
    expect(velocityFromY(10, 0)).toBe(0.8);
    expect(velocityFromY(NaN, 40)).toBe(0.8);
  });
  it('is monotonic', () => {
    let last = 0;
    for (let y = 0; y <= 100; y += 5) {
      const v = velocityFromY(y, 100);
      expect(v).toBeGreaterThanOrEqual(last);
      last = v;
    }
  });
});

describe('buildPianoLayout', () => {
  it('lays out C to the C above as 8 white and 5 black keys', () => {
    const p = buildPianoLayout(4);
    expect(p.whiteN).toBe(8);
    expect(p.whites.map((k) => k.name)).toEqual(['C4', 'D4', 'E4', 'F4', 'G4', 'A4', 'B4', 'C5']);
    expect(p.blacks.map((k) => k.name)).toEqual(['C#4', 'D#4', 'F#4', 'G#4', 'A#4']);
    expect(p.whites.map((k) => k.note)).toEqual([60, 62, 64, 65, 67, 69, 71, 72]);
  });
  it('puts each black key on the boundary between the white keys it straddles (--at)', () => {
    const p = buildPianoLayout(4);
    expect(p.blacks.map((k) => k.at)).toEqual([1, 2, 4, 5, 6]);
    for (const b of p.blacks) {
      expect(p.whites[b.at - 1].note).toBe(b.note - 1);
      expect(p.whites[b.at].note).toBe(b.note + 1);
    }
  });
  it('gives the computer keyboard its 13 keys A W S E D F T G Y H U J K', () => {
    const p = buildPianoLayout(4);
    const all = [...p.whites, ...p.blacks].sort((a, b) => a.note - b.note);
    expect(all.map((k) => k.code)).toEqual([...QWERTY_KEYS]);
    expect(all.map((k) => k.code?.slice(3)).join('')).toBe('AWSEDFTGYHUJK');
  });
  it('spans two octaves in the full layout, with keys past the 13th unmapped', () => {
    const p = buildPianoLayout(3, 25);
    expect(p.whiteN).toBe(15);
    expect(p.blacks).toHaveLength(10);
    expect(p.whites[0].name).toBe('C3');
    expect(p.whites[14].name).toBe('C5');
    expect(p.whites[14].code).toBeNull();
  });
  it('keeps a trailing black key off the end and stays inside MIDI range', () => {
    const p = buildPianoLayout(4, 14);
    expect(p.blacks.every((b) => b.at < p.whiteN)).toBe(true);
    const top = buildPianoLayout(9, 25);
    expect([...top.whites, ...top.blacks].every((k) => k.note <= 127)).toBe(true);
    expect(buildPianoLayout(0).whites[0].note).toBe(12);
  });
});

describe('buildIsoGrid', () => {
  it('is rows x cols with the top row first', () => {
    const g = buildIsoGrid(0, 1, 4, 2, 8);
    expect(g).toHaveLength(2);
    expect(g.every((r) => r.length === 8)).toBe(true);
    expect(g[0][0].row).toBe(1);
    expect(g[1][0].row).toBe(0);
  });
  it('locks every pad to the scale of the root (C major from C4)', () => {
    const g = buildIsoGrid(0, 1, 4, 2, 8);
    expect(g[1].map((p) => p.note)).toEqual([60, 62, 64, 65, 67, 69, 71, 72]);
    // The second row picks up where the first leaves off (a plain two-octave run).
    expect(g[0].map((p) => p.note)).toEqual([74, 76, 77, 79, 81, 83, 84, 86]);
    const inKey = new Set(SCALE_INTERVALS[1]);
    for (const p of g.flat()) expect(inKey.has(((p.note - 60) % 12 + 12) % 12)).toBe(true);
  });
  it('follows the layer root and scale, and marks the root pads', () => {
    const g = buildIsoGrid(9, 2, 3, 2, 8); // A natural minor from A3
    expect(g[1][0].name).toBe('A3');
    expect(g[1].map((p) => p.note % 12)).toEqual([9, 11, 0, 2, 4, 5, 7, 9]);
    // The root repeats every 7 degrees: the top row (degrees 8..15) holds the one at degree 14.
    expect(g.flat().filter((p) => p.root).map((p) => p.degree)).toEqual([14, 0, 7]);
    expect(g[1][0].root).toBe(true);
    expect(g[1][1].root).toBe(false);
  });
  it('is isomorphic: a 4x4 grid steps a third (3 degrees) per row', () => {
    const g = buildIsoGrid(0, 1, 4, 4, 4);
    expect(g).toHaveLength(4);
    expect(g[3][0].degree).toBe(0);
    expect(g[2][0].degree).toBe(3);
    expect(g[0][3].degree).toBe(12);
    for (let r = 0; r < 3; r++) expect(g[r][1].degree - g[r][0].degree).toBe(1);
  });
  it('plays a pentatonic scale in 5 degrees to the octave', () => {
    const g = buildIsoGrid(0, 3, 4, 2, 5);
    expect(g[1].map((p) => p.note)).toEqual([60, 62, 64, 67, 69]);
    expect(g[0].map((p) => p.note)).toEqual([72, 74, 76, 79, 81]);
  });
  it('falls back to chromatic for an unknown scale and wraps the root', () => {
    expect(buildIsoGrid(0, 99, 4, 1, 4)[0].map((p) => p.note)).toEqual([60, 61, 62, 63]);
    expect(buildIsoGrid(14, 1, 4, 1, 1)[0][0].note).toBe(62);
  });
  it('never leaves MIDI range', () => {
    for (const p of buildIsoGrid(11, 0, 9, 4, 8).flat()) {
      expect(p.note).toBeGreaterThanOrEqual(0);
      expect(p.note).toBeLessThanOrEqual(127);
    }
  });
});

describe('midiPickupAccept', () => {
  const fresh = (): PickupState => ({ picked: false, last: null });
  it('applies everything when pickup is off', () => {
    const r = midiPickupAccept(0.9, 0.1, fresh(), false);
    expect(r.accept).toBe(true);
    expect(r.state.picked).toBe(true);
  });
  it('ignores a knob far from the value, so nothing jumps', () => {
    const r = midiPickupAccept(0.9, 0.1, fresh(), true);
    expect(r.accept).toBe(false);
    expect(r.state).toEqual({ picked: false, last: 0.9 });
  });
  it('picks up once the knob reaches the value (within the threshold)', () => {
    const r = midiPickupAccept(0.12, 0.1, { picked: false, last: 0.9 }, true);
    expect(r.accept).toBe(true);
    expect(r.state.picked).toBe(true);
  });
  it('picks up when the knob crosses the value between two messages', () => {
    let st: PickupState = fresh();
    let r = midiPickupAccept(0.9, 0.5, st, true);
    st = r.state;
    expect(r.accept).toBe(false);
    r = midiPickupAccept(0.7, 0.5, st, true);
    st = r.state;
    expect(r.accept).toBe(false);
    r = midiPickupAccept(0.3, 0.5, st, true); // jumped past 0.5
    expect(r.accept).toBe(true);
    expect(r.state.picked).toBe(true);
  });
  it('does not pick up from the same side, and keeps following once picked', () => {
    let st: PickupState = { picked: false, last: 0.2 };
    let r = midiPickupAccept(0.3, 0.8, st, true);
    expect(r.accept).toBe(false);
    st = { picked: true, last: 0.8 };
    r = midiPickupAccept(0.1, 0.8, st, true);
    expect(r.accept).toBe(true);
  });
});

describe('quantizedSceneDelayMs', () => {
  const PPQ = 960;
  it('NOW launches at once', () => {
    expect(quantizedSceneDelayMs('now', 120, 123, 4)).toBe(0);
  });
  it('BEAT waits for the next beat line', () => {
    expect(quantizedSceneDelayMs('beat', 120, PPQ / 2)).toBe(250); // half a beat at 120 bpm
    expect(quantizedSceneDelayMs('beat', 60, PPQ * 3 + PPQ / 4)).toBe(750);
  });
  it('BAR waits for the next bar line', () => {
    expect(quantizedSceneDelayMs('bar', 120, PPQ)).toBe(1500); // 3 beats left of 4
    expect(quantizedSceneDelayMs('bar', 120, PPQ * 4 + PPQ * 3)).toBe(500);
    expect(quantizedSceneDelayMs('bar', 120, PPQ, 3)).toBe(1000); // 3/4 time: 2 beats left
  });
  it('a tap exactly on the line launches at once', () => {
    expect(quantizedSceneDelayMs('beat', 120, PPQ * 5)).toBe(0);
    expect(quantizedSceneDelayMs('bar', 120, PPQ * 8)).toBe(0);
    expect(quantizedSceneDelayMs('bar', 120, 0)).toBe(0);
  });
  it('is 0 for an unusable tempo or position, never negative', () => {
    expect(quantizedSceneDelayMs('bar', 0, 100)).toBe(0);
    expect(quantizedSceneDelayMs('bar', NaN, 100)).toBe(0);
    expect(quantizedSceneDelayMs('beat', 120, NaN)).toBe(0);
    expect(quantizedSceneDelayMs('bar', 120, -PPQ)).toBeGreaterThanOrEqual(0);
  });
});

describe('ribbons', () => {
  it('reads the pointer: the top of the well is full, the bottom is zero', () => {
    expect(ribbonValue(0, 0, 100, false)).toBe(1);
    expect(ribbonValue(100, 0, 100, false)).toBe(0);
    expect(ribbonValue(25, 0, 100, false)).toBeCloseTo(0.75, 6);
    expect(ribbonValue(-50, 0, 100, false)).toBe(1);
    expect(ribbonValue(500, 0, 100, false)).toBe(0);
  });
  it('runs a bend ribbon -1..+1 with a detent at the centre', () => {
    expect(ribbonValue(0, 0, 100, true)).toBe(1);
    expect(ribbonValue(100, 0, 100, true)).toBe(-1);
    expect(ribbonValue(50, 0, 100, true)).toBe(0);
    expect(ribbonValue(51, 0, 100, true)).toBe(0);
    expect(ribbonValue(25, 0, 100, true)).toBeCloseTo(0.5, 6);
  });
  it('survives a well with no height', () => {
    expect(ribbonValue(10, 0, 0, false)).toBe(0);
    expect(ribbonValue(NaN, 0, 100, true)).toBe(0);
  });
  it('puts the thumb back where the value reads from', () => {
    expect(ribbonThumbPct(1, false)).toBe(0);
    expect(ribbonThumbPct(0, false)).toBe(100);
    expect(ribbonThumbPct(0, true)).toBe(50);
    expect(ribbonThumbPct(-1, true)).toBe(100);
    expect(ribbonThumbPct(2, true)).toBe(0);
  });
});

describe('springToward', () => {
  it('eases toward the target and lands exactly on it', () => {
    let v = 1;
    let last = 1;
    for (let n = 0; n < 200; n++) {
      v = springToward(v, 0.5, 16);
      expect(v).toBeLessThanOrEqual(last);
      last = v;
    }
    expect(v).toBe(0.5);
  });
  it('does not move without time passing, and works from below', () => {
    expect(springToward(0.2, 0.5, 0)).toBe(0.2);
    expect(springToward(0.2, 0.5, 90)).toBeGreaterThan(0.2);
    expect(springToward(0.2, 0.5, 90)).toBeLessThan(0.5);
  });
});

describe('the MORPH encoder', () => {
  it('runs 0..4000 ms in 10 ms steps', () => {
    expect(morphMsFromKnob(0)).toBe(0);
    expect(morphMsFromKnob(1)).toBe(4000);
    expect(morphMsFromKnob(5)).toBe(4000);
    expect(morphMsFromKnob(0.5) % 10).toBe(0);
  });
  it('round-trips the usual times', () => {
    for (const ms of [0, 100, 400, 1000, 2500, 4000]) expect(Math.abs(morphMsFromKnob(morphKnobFromMs(ms)) - ms)).toBeLessThanOrEqual(10);
  });
  it('shows a scene time beyond its range at the end of the dial', () => {
    expect(morphKnobFromMs(60000)).toBe(1);
    expect(morphKnobFromMs(NaN)).toBeGreaterThan(0);
  });
});

describe('vocal readouts', () => {
  it('names the sung pitch with its cents', () => {
    expect(pitchReadout(4800)).toBe('C4 +0¢');
    expect(pitchReadout(4804)).toBe('C4 +4¢');
    expect(pitchReadout(4796)).toBe('C4 −4¢');
    expect(pitchReadout(NaN)).toBe('—');
  });
  it('scales the meters', () => {
    expect(vocalMeter('volume', 0.5)).toEqual({ fill: 0.5, text: '0.50' });
    expect(vocalMeter('hardness', 2).fill).toBe(1);
    expect(vocalMeter('pitch', 4800).text).toBe('C4');
    expect(vocalMeter('pitch', 4800).fill).toBeCloseTo(0.5, 6);
    expect(vocalMeter('intensity', NaN)).toEqual({ fill: 0, text: '—' });
  });
});

describe('macroKnobLabel', () => {
  it('shows the layer\'s own macro name (upper-cased, 8 wide) and the stock short name otherwise', () => {
    expect(macroKnobLabel(undefined, 0)).toBe('BRT');
    expect(macroKnobLabel(['Bright', 'Grit Machine'], 1)).toBe('GRIT MAC');
    expect(macroKnobLabel(['', ''], 2)).toBe('WOB');
  });
});
