import { describe, expect, it } from 'vitest';
import {
  CABLE_MODES, COMPACT_BANKS, assignSpatialSlots, catenaryControl, catenaryDroop, compactBankForModule, computeCatenaryPath,
  computeRouteBypassToggle, filterVisibleCables, gridColumns, isRouteBypassed, noteStillWanted, routeMeterSlot, visibleKnobCount, type CableSpec,
} from './patch-side';

/** Parse "Mx y Qcx cy x2 y2" back into numbers. */
function parsePath(d: string): number[] {
  const m = /^M(-?[\d.]+) (-?[\d.]+)Q(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)$/.exec(d);
  if (!m) throw new Error(`not a quadratic cable path: ${d}`);
  return m.slice(1).map(Number);
}

/** Point of the quadratic at t. */
function quadAt(d: string, t: number): { x: number; y: number } {
  const [x0, y0, cx, cy, x1, y1] = parsePath(d);
  const u = 1 - t;
  return { x: u * u * x0 + 2 * u * t * cx + t * t * x1, y: u * u * y0 + 2 * u * t * cy + t * t * y1 };
}

describe('catenaryDroop', () => {
  it('follows min(70, 18 + dist × 0.16)', () => {
    expect(catenaryDroop(0)).toBe(18);
    expect(catenaryDroop(100)).toBeCloseTo(34);
    expect(catenaryDroop(325)).toBeCloseTo(70);
    expect(catenaryDroop(5000)).toBe(70);
  });

  it('treats negative and non-finite lengths as zero', () => {
    expect(catenaryDroop(-50)).toBe(18);
    expect(catenaryDroop(Number.NaN)).toBe(18);
  });
});

describe('computeCatenaryPath', () => {
  it('starts and ends exactly on the two jacks', () => {
    const d = computeCatenaryPath({ x: 10, y: 20 }, { x: 210, y: 60 });
    const [x0, y0, , , x1, y1] = parsePath(d);
    expect([x0, y0, x1, y1]).toEqual([10, 20, 210, 60]);
  });

  it('hangs exactly the droop below the chord midpoint', () => {
    const a = { x: 0, y: 100 }, b = { x: 300, y: 100 };
    const d = computeCatenaryPath(a, b);
    const mid = quadAt(d, 0.5);
    expect(mid.x).toBeCloseTo(150, 1);
    expect(mid.y).toBeCloseTo(100 + catenaryDroop(300), 1);
  });

  it('droops downward (toward larger y) between jacks at different heights', () => {
    const a = { x: 0, y: 0 }, b = { x: 100, y: 200 };
    const d = computeCatenaryPath(a, b);
    const mid = quadAt(d, 0.5);
    expect(mid.y).toBeGreaterThan(100);
    const c = catenaryControl(a, b);
    expect(c.x).toBeCloseTo(50);
    expect(c.y).toBeCloseTo(100 + 2 * catenaryDroop(Math.hypot(100, 200)));
  });

  it('scales the sag with gravity (0 is a straight cable)', () => {
    const a = { x: 0, y: 0 }, b = { x: 200, y: 0 };
    const straight = quadAt(computeCatenaryPath(a, b, 0), 0.5);
    expect(straight.y).toBeCloseTo(0);
    const half = quadAt(computeCatenaryPath(a, b, 0.5), 0.5);
    expect(half.y).toBeCloseTo(catenaryDroop(200) / 2, 1);
  });

  it('still droops for a zero-length cable (a jack patched to a neighbour)', () => {
    const d = computeCatenaryPath({ x: 5, y: 5 }, { x: 5, y: 5 });
    expect(quadAt(d, 0.5).y).toBeCloseTo(5 + 18);
  });

  it('returns an empty path for non-finite coordinates', () => {
    expect(computeCatenaryPath({ x: Number.NaN, y: 0 }, { x: 1, y: 1 })).toBe('');
    expect(computeCatenaryPath({ x: 0, y: 0 }, { x: Infinity, y: 1 })).toBe('');
  });

  it('rounds to two decimals so attributes stay short', () => {
    const d = computeCatenaryPath({ x: 1 / 3, y: 2 / 3 }, { x: 100.123456, y: 0 });
    expect(d).not.toMatch(/\.\d{3,}/);
  });
});

describe('filterVisibleCables', () => {
  const cables: CableSpec[] = [
    { id: 'a1', kind: 'audio', from: 'out:osc1', to: 'in:filter1', modules: ['osc1', 'filter1'] },
    { id: 'p1', kind: 'pm', from: 'out:osc2', to: 'pm:osc1', modules: ['osc2', 'osc1'] },
    { id: 'o1', kind: 'audio', from: 'out:filter1', to: 'in:@out', modules: ['filter1', '@out'] },
    { id: 'c1', kind: 'cv', from: 'src:env2', to: 'mod:filter1.cutoff', modules: ['env2', 'filter1'] },
    { id: 'c2', kind: 'cv', from: 'src:lfo1', to: 'mod:pitch', modules: ['lfo1', '@out'] },
    { id: 'm1', kind: 'cv', from: 'src:macro1', to: 'mod:filter1.res', modules: ['macros', 'filter1'], collapsed: true },
    { id: 'h1', kind: 'cv', from: 'src:note.attack', to: 'mod:amp1.gain', modules: ['perf', 'amp1'], collapsed: true },
  ];
  const ids = (f: Parameters<typeof filterVisibleCables>[1]) => filterVisibleCables(cables, f).map((c) => c.id);

  it('knows every mode', () => {
    expect(CABLE_MODES).toEqual(['signal', 'focus', 'all', 'audio', 'cv', 'hide']);
  });

  it('SIGNAL (default) shows audio + PM, and CV only on the focused module', () => {
    expect(ids({ mode: 'signal' })).toEqual(['a1', 'p1', 'o1']);
    expect(ids({ mode: 'signal', focus: 'filter1' })).toEqual(['a1', 'p1', 'o1', 'c1']);
    expect(ids({ mode: 'signal', focus: '@out' })).toEqual(['a1', 'p1', 'o1', 'c2']);
  });

  it('FOCUS shows only the focused module\'s cables, nothing without a focus', () => {
    expect(ids({ mode: 'focus' })).toEqual([]);
    expect(ids({ mode: 'focus', focus: 'osc1' })).toEqual(['a1', 'p1']);
    expect(ids({ mode: 'focus', focus: 'filter1' })).toEqual(['a1', 'o1', 'c1']);
  });

  it('ALL, AUDIO, CV and HIDE', () => {
    expect(ids({ mode: 'all' })).toEqual(['a1', 'p1', 'o1', 'c1', 'c2']);
    expect(ids({ mode: 'audio' })).toEqual(['a1', 'p1', 'o1']);
    expect(ids({ mode: 'cv' })).toEqual(['c1', 'c2']);
    expect(ids({ mode: 'hide' })).toEqual([]);
  });

  it('keeps macro and hit-shape cables collapsed until MACROS is on', () => {
    expect(ids({ mode: 'all', showMacros: true })).toEqual(['a1', 'p1', 'o1', 'c1', 'c2', 'm1', 'h1']);
    expect(ids({ mode: 'cv', showMacros: true })).toEqual(['c1', 'c2', 'm1', 'h1']);
    expect(ids({ mode: 'signal', showMacros: true })).toEqual(['a1', 'p1', 'o1', 'm1', 'h1']);
    // never in modes that hide CV, and only on the focused module in FOCUS
    expect(ids({ mode: 'audio', showMacros: true })).toEqual(['a1', 'p1', 'o1']);
    expect(ids({ mode: 'hide', showMacros: true })).toEqual([]);
    expect(ids({ mode: 'focus', focus: 'amp1', showMacros: true })).toEqual(['h1']);
  });

  it('a peeked jack shows all its cables in any mode, collapsed ones included', () => {
    expect(ids({ mode: 'hide', peek: 'in:filter1' })).toEqual(['a1']);
    expect(ids({ mode: 'audio', peek: 'src:macro1' })).toEqual(['a1', 'p1', 'o1', 'm1']);
    expect(ids({ mode: 'signal', peek: 'mod:filter1.cutoff' })).toEqual(['a1', 'p1', 'o1', 'c1']);
  });

  it('the selected cable always stays lit', () => {
    expect(ids({ mode: 'hide', selected: 'c2' })).toEqual(['c2']);
    expect(ids({ mode: 'signal', selected: 'm1' })).toEqual(['a1', 'p1', 'o1', 'm1']);
  });

  it('keeps the original order and does not mutate the input', () => {
    const copy = cables.slice();
    filterVisibleCables(cables, { mode: 'all', showMacros: true });
    expect(cables).toEqual(copy);
  });
});

describe('compactBankForModule', () => {
  it('lists the four banks in order', () => {
    expect(COMPACT_BANKS.map((b) => b.id)).toEqual(['voice', 'cv', 'mods', 'fx']);
    expect(COMPACT_BANKS.map((b) => b.label)).toEqual(['VOICE+OUT', 'SUNG CV', 'MODS', 'FX+MIX']);
  });

  it('voice modules, VOICE OUT, pitch and voicing go to VOICE+OUT', () => {
    for (const id of ['partials1', 'osc2', 'noise1', 'sampler1', 'click1', 'filter1', 'amp3', 'fold1', 'clang1', 'comb1', '@out', 'pitch', 'voicing.depth']) {
      expect(compactBankForModule(id), id).toBe('voice');
    }
  });

  it('envelopes, LFOs, layer LFOs and layer sources go to MODS', () => {
    for (const id of ['env1', 'lfo4', 'layer.lfo1', 'layer.lfo2.rate', 'shaped_noise1', 'grains1']) expect(compactBankForModule(id), id).toBe('mods');
  });

  it('sung, note, performance and macro sources go to SUNG CV', () => {
    for (const id of ['voice.pitch', 'layer.intensity', 'voice.vowel', 'note.velocity', 'wheel', 'bend', 'pressure', 'macro1', 'macro8', 'sung', 'macros']) {
      expect(compactBankForModule(id), id).toBe('cv');
    }
  });

  it('channel effects and output controls go to FX+MIX', () => {
    for (const id of ['crush1', 'tape1', 'cfilter1', 'delay2', 'reverb1', 'input1', 'width', 'output', 'level', 'pan']) expect(compactBankForModule(id), id).toBe('fx');
  });

  it('accepts value keys, kit prefixes and jack ids', () => {
    expect(compactBankForModule('k2.filter1.cutoff')).toBe('voice');
    expect(compactBankForModule('k3.env2.attack')).toBe('mods');
    expect(compactBankForModule('k*.amp1.gain')).toBe('voice');
    expect(compactBankForModule('reverb1.mix')).toBe('fx');
    expect(compactBankForModule('mod:bands:k1.partials1.tone_bands')).toBe('voice');
    expect(compactBankForModule('mod:bands:shaped_noise1.bands')).toBe('mods');
    expect(compactBankForModule('src:voice.breath')).toBe('cv');
    expect(compactBankForModule('in:@out')).toBe('voice');
    expect(compactBankForModule('out:osc1')).toBe('voice');
    expect(compactBankForModule('mod:pitch')).toBe('voice');
    expect(compactBankForModule('oct:filter1.cutoff')).toBe('voice');
  });

  it('does not confuse the channel filter with the voice filter', () => {
    expect(compactBankForModule('cfilter1.cutoff')).toBe('fx');
    expect(compactBankForModule('filter2.res')).toBe('voice');
  });

  it('falls back to VOICE+OUT for anything unknown', () => {
    expect(compactBankForModule('mystery')).toBe('voice');
    expect(compactBankForModule('')).toBe('voice');
  });
});

describe('computeRouteBypassToggle', () => {
  it('bypassing a live route sets it to 0 and remembers the amount', () => {
    expect(computeRouteBypassToggle(0.42, null)).toEqual({ amount: 0, remembered: 0.42, bypassed: true, changed: true });
    expect(computeRouteBypassToggle(-0.7, undefined)).toEqual({ amount: 0, remembered: -0.7, bypassed: true, changed: true });
  });

  it('un-bypassing restores the remembered amount and forgets it', () => {
    expect(computeRouteBypassToggle(0, 0.42)).toEqual({ amount: 0.42, remembered: null, bypassed: false, changed: true });
    expect(computeRouteBypassToggle(0, -0.7)).toEqual({ amount: -0.7, remembered: null, bypassed: false, changed: true });
  });

  it('round-trips: bypass then restore gives the original amount', () => {
    const a = computeRouteBypassToggle(0.33, null);
    const b = computeRouteBypassToggle(a.amount, a.remembered);
    expect(b.amount).toBe(0.33);
    expect(b.bypassed).toBe(false);
  });

  it('does nothing for an amount of 0 with nothing remembered', () => {
    expect(computeRouteBypassToggle(0, null)).toEqual({ amount: 0, remembered: null, bypassed: false, changed: false });
  });

  it('a hand-moved amount wins over a stale memory (bypasses the new amount)', () => {
    expect(computeRouteBypassToggle(0.9, 0.2)).toEqual({ amount: 0, remembered: 0.9, bypassed: true, changed: true });
  });

  it('treats a non-finite amount as 0', () => {
    expect(computeRouteBypassToggle(Number.NaN, 0.5)).toEqual({ amount: 0.5, remembered: null, bypassed: false, changed: true });
    expect(computeRouteBypassToggle(Number.NaN, null).changed).toBe(false);
  });

  it('isRouteBypassed needs both a zero amount and a memory', () => {
    expect(isRouteBypassed(0, 0.5)).toBe(true);
    expect(isRouteBypassed(0.1, 0.5)).toBe(false);
    expect(isRouteBypassed(0, null)).toBe(false);
    expect(isRouteBypassed(0, undefined)).toBe(false);
    expect(isRouteBypassed(0, Number.NaN)).toBe(false);
  });
});

describe('assignSpatialSlots', () => {
  it('packs in the given order with no memory', () => {
    expect([...assignSpatialSlots(null, ['partials1', 'amp1', 'filter1'])]).toEqual([['partials1', 0], ['amp1', 1], ['filter1', 2]]);
  });

  it('keeps slots and leaves a vacant socket when a module goes', () => {
    const a = assignSpatialSlots(null, ['partials1', 'amp1', 'filter1']);
    const b = assignSpatialSlots(a, ['partials1', 'filter1']);
    expect(b.get('partials1')).toBe(0);
    expect(b.get('filter1')).toBe(2);
    expect([...b.values()]).not.toContain(1);
  });

  it('a new module takes the lowest vacant slot', () => {
    const a = new Map([['partials1', 0], ['filter1', 2]]);
    const b = assignSpatialSlots(a, ['osc1', 'partials1', 'filter1', 'fold1']);
    expect(b.get('osc1')).toBe(1);
    expect(b.get('fold1')).toBe(3);
    expect(b.get('partials1')).toBe(0);
    expect(b.get('filter1')).toBe(2);
  });

  it('repairs duplicate or invalid remembered slots', () => {
    const bad = new Map([['a', 0], ['b', 0], ['c', -1]]);
    const out = assignSpatialSlots(bad, ['a', 'b', 'c']);
    expect(new Set(out.values()).size).toBe(3);
    expect(out.get('a')).toBe(0);
  });
});

describe('gridColumns and routeMeterSlot', () => {
  it('lays compartments out in two rows of 2..6 columns', () => {
    expect(gridColumns(1)).toBe(1);
    expect(gridColumns(2)).toBe(2);
    expect(gridColumns(3)).toBe(2);
    expect(gridColumns(8)).toBe(4);
    expect(gridColumns(9)).toBe(5);
    expect(gridColumns(17)).toBe(6);
  });

  it('maps voice routes to k × 48 + i and layer routes from 192', () => {
    expect(routeMeterSlot(0, 3)).toBe(3);
    expect(routeMeterSlot(2, 5)).toBe(101);
    expect(routeMeterSlot('layer', 0)).toBe(192);
    expect(routeMeterSlot('layer', 7)).toBe(199);
  });
});

describe('visibleKnobCount', () => {
  it('keeps only the knobs that sit wholly inside the card', () => {
    // two knobs on row one (bottom 30), two wrapped to row two (bottom 62) in a 40px area
    expect(visibleKnobCount([30, 30, 62, 62], 40)).toBe(2);
    expect(visibleKnobCount([30, 30, 62, 62], 70)).toBe(4);
  });

  it('tolerates a pixel of rounding and drops to zero when not even the first knob fits', () => {
    expect(visibleKnobCount([41, 41], 40)).toBe(2);
    expect(visibleKnobCount([90, 90], 40)).toBe(0);
    expect(visibleKnobCount([], 40)).toBe(0);
  });
});

describe('noteStillWanted (cold-wake race)', () => {
  it('is false once HOLD is off and TRIG is up, so the woken engine starts no stuck C4', () => {
    expect(noteStillWanted(false, false)).toBe(false);
    expect(noteStillWanted(true, false)).toBe(true);
    expect(noteStillWanted(false, true)).toBe(true);
  });
});
