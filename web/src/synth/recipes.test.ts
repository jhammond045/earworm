// Vocal recipes, MUTATE, LEARN RANGE, vowel freeze and parameter locks: built on the ordinary
// commands, so a recipe is one undo step and the engine (klont.wasm as built) takes the result.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOAD_OK, LOAD_PATCH, M_VOWEL, instantiateEngine } from '../m1/protocol';
import { Core } from '../m1/render-core';
import { commands, newProject } from '../project/commands';
import { laneValue } from '../project/flex';
import { applyOps } from '../project/patch';
import { Store } from '../project/store';
import type { Clip, LanePoint, Project } from '../project/types';
import { classicPatch } from './classic';
import { layoutOf, patchBlob, type Patch } from './patch';
import { RangeLearner, VOCAL_RECIPES, captureVowelBands, compileParamLock, morphVowelBands, mutateStateValues, planRecipe, seededRandom,
  vowelBandValues } from './recipes';
import { allRoutes } from './routes';
import { revalue } from './structure';

const wasm = readFileSync(resolve(import.meta.dirname, '../../public/wasm/klont.wasm'));
const loads = (p: Patch) => {
  const { ex } = instantiateEngine(wasm, 48000, 128);
  return new Core(ex, 48000, 128).load(LOAD_PATCH, 0, patchBlob(p, 0));
};

describe('vocal recipes', () => {
  it('there are the five named recipes', () => {
    expect(VOCAL_RECIPES.map((r) => r.name)).toEqual(['Ghost Choir', 'Broken Radio', 'Insect Mouth', 'Liquid Throat', 'Breathing Machine']);
  });

  for (const recipe of VOCAL_RECIPES) {
    it(`${recipe.name}: applies to a melody layer as one undo step, and the engine takes it`, () => {
      const doc = newProject('t');
      const l = doc.layers[0];
      const plan = planRecipe(doc, recipe.id, { layer: l.id });
      expect(plan.skipped).toEqual([]);
      expect(plan.steps.filter((s) => s.cmd === 'addRoute').length).toBe(recipe.routes.length);
      const s = new Store(doc);
      expect(s.batch(recipe.name, (run) => plan.steps.forEach((st) => run(st.cmd, st.args as never)))).toBe(true);
      const p = s.doc.layers[0].patch;
      expect(p).toEqual(plan.doc.layers[0].patch);
      expect(loads(p)).toBe(LOAD_OK);
      // The vowel routes only pull band shapes.
      for (const { route } of allRoutes(p)) if (/^(voice|layer)\.vowel$/.test(route.source)) expect(route.target.startsWith('bands:') && route.mode === 'pull').toBe(true);
      s.undo();
      expect(s.doc).toEqual(doc);
    });
  }

  it('on a beat layer the voice routes go to the chosen kit slot; missing parts are skipped with a reason', () => {
    const doc = newProject('t');
    const beat = doc.layers.find((x) => x.kind === 'beat')!;
    const plan = planRecipe(doc, 'breathing-machine', { layer: beat.id, slot: 2 });
    const p = plan.doc.layers.find((x) => x.id === beat.id)!.patch;
    expect(p.voices[2].routes.some((r) => r.source === 'voice.breath' && r.target === 'shaped_noise1.level')).toBe(true);
    expect(p.voices[0].routes.some((r) => /^breath\d+$/.test(r.id))).toBe(false);
    expect(p.routes.some((r) => r.source === 'layer.lfo1' && r.target === 'k3.amp1.gain' && r.mode === 'scale')).toBe(true);
    expect(loads(p)).toBe(LOAD_OK);

    const bare: Project = { ...doc, layers: doc.layers.map((x, i) => (i === 0 ? { ...x, patch: { ...x.patch, voices: [{
      ...x.patch.voices[0], modules: x.patch.voices[0].modules.filter((m) => m.id !== 'comb1'),
      cables: [...x.patch.voices[0].cables.filter((c) => c.from !== 'comb1' && c.to !== 'comb1'), { from: 'fold1', to: 'filter1', port: 'in' as const }],
      routes: x.patch.voices[0].routes,
    }] } } : x)) };
    const lay0 = bare.layers[0];
    const fixed: Project = { ...bare, layers: bare.layers.map((x, i) => (i === 0 ? { ...x, states: x.states.map((st) => ({ ...st, values: revalue(lay0.patch, st.values) })) } : x)) };
    const q = planRecipe(fixed, 'insect-mouth', { layer: lay0.id });
    expect(q.skipped.map((x) => x.what)).toEqual(['voice.onset → comb1.amount', 'comb1.tune', 'comb1.decay']);
    expect(q.steps.length).toBeGreaterThan(0);
  });

  it('refuses an unknown recipe or layer in plain words', () => {
    const doc = newProject('t');
    expect(() => planRecipe(doc, 'nope', { layer: doc.layers[0].id })).toThrow(/no recipe "nope"/);
    expect(() => planRecipe(doc, 'ghost-choir', { layer: 'lay_x' })).toThrow(/unknown layer/);
  });
});

describe('MUTATE', () => {
  const patch = classicPatch('melody');
  const lay = layoutOf(patch);
  const base: Record<string, number> = Object.fromEntries(lay.keys.map((k, i) => [k, lay.init[i]]));

  it('is the same for the same seed, different for another, and nothing at intensity 0', () => {
    expect(mutateStateValues(patch, base, 0.5, 7)).toEqual(mutateStateValues(patch, base, 0.5, 7));
    expect(mutateStateValues(patch, base, 0.5, 7)).not.toEqual(mutateStateValues(patch, base, 0.5, 8));
    expect(mutateStateValues(patch, base, 0, 7)).toEqual(base);
  });

  it('a small intensity nudges, a large one moves more', () => {
    const dist = (k: number) => {
      const m = mutateStateValues(patch, base, k, 3);
      return Math.max(...lay.keys.map((x) => Math.abs(m[x] - base[x])));
    };
    expect(dist(0.05)).toBeLessThanOrEqual(0.05 * 0.6 + 1e-9);
    expect(dist(1)).toBeGreaterThan(dist(0.05));
  });

  it('keeps the sound alive and leaves structure-like values alone', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const m = mutateStateValues(patch, base, 1, seed);
      expect(m['amp1.gain']).toBeGreaterThanOrEqual(0.25);
      expect(m['filter1.cutoff']).toBeGreaterThanOrEqual(Math.min(0.15, base['filter1.cutoff']));
      expect(Math.abs(m['partials1.fine'] - 0.5)).toBeLessThanOrEqual(0.1 + 1e-9);
      expect(m['reverb1.freeze']).toBe(base['reverb1.freeze']);
      for (const k of lay.keys) {
        if (k.startsWith('route.') || k === 'voicing.depth' || k === 'partials1.octave') expect(m[k], k).toBe(base[k]);
        expect(m[k]).toBeGreaterThanOrEqual(0);
        expect(m[k]).toBeLessThanOrEqual(1);
      }
    }
  });

  it('the seeded random numbers lie in [0, 1)', () => {
    const r = seededRandom(42);
    for (let i = 0; i < 1000; i++) {
      const x = r();
      expect(x >= 0 && x < 1).toBe(true);
    }
  });
});

describe('LEARN RANGE', () => {
  it('finds the 5th to 95th percentile, with headroom', () => {
    const l = new RangeLearner();
    for (let i = 0; i <= 100; i++) l.push(i / 100);
    l.push(NaN);
    expect(l.count).toBe(101);
    const r = l.finish(0)!;
    expect(r.inLo).toBeCloseTo(0.05);
    expect(r.inHi).toBeCloseTo(0.95);
    const h = l.finish(0.1)!;
    expect(h.inLo).toBeCloseTo(0.05 - 0.09);
    expect(h.inHi).toBeCloseTo(0.95 + 0.09);
  });

  it('ignores outliers and gives null without enough to go on', () => {
    const l = new RangeLearner();
    for (let i = 0; i < 200; i++) l.push(0.4 + 0.2 * (i % 10) / 9);
    l.push(50);
    const r = l.finish(0)!;
    expect(r.inHi).toBeLessThan(1);
    const few = new RangeLearner();
    for (let i = 0; i < 5; i++) few.push(i);
    expect(few.finish()).toBeNull();
    const flat = new RangeLearner();
    for (let i = 0; i < 100; i++) flat.push(0.3);
    expect(flat.finish()).toBeNull();
  });

  it('keeps a bounded number of samples over a long take', () => {
    const l = new RangeLearner(256);
    for (let i = 0; i < 100000; i++) l.push((i % 1000) / 1000);
    expect(l.count).toBeLessThanOrEqual(256);
    const r = l.finish(0)!;
    expect(r.inLo).toBeCloseTo(0.05, 1);
    expect(r.inHi).toBeCloseTo(0.95, 1);
    l.reset();
    expect(l.count).toBe(0);
  });
});

describe('vowel freeze', () => {
  const shapeA = Array.from({ length: 16 }, (_, i) => (i < 8 ? 6 : -6));
  const shapeB = Array.from({ length: 16 }, (_, i) => (i < 8 ? -6 : 6));

  it('reads the 16 bands from the meter block', () => {
    const meter = new Float32Array(M_VOWEL + 32);
    shapeA.forEach((v, i) => { meter[M_VOWEL + i] = v; });
    meter[M_VOWEL + 3] = NaN;
    const got = captureVowelBands(meter);
    expect(got.length).toBe(16);
    expect(got[0]).toBe(6);
    expect(got[3]).toBe(0);
  });

  it('gives normalized band values for setValues, centred on the shape', () => {
    const v = vowelBandValues('partials1', shapeA.map((x) => x + 10));
    expect(Object.keys(v)).toEqual(Array.from({ length: 16 }, (_, i) => `partials1.tone_bands.${i}`));
    expect(v['partials1.tone_bands.0']).toBeCloseTo((6 + 30) / 60);
    expect(v['partials1.tone_bands.15']).toBeCloseTo((-6 + 30) / 60);
    const n = vowelBandValues('k2.shaped_noise1', shapeA);
    expect(Object.keys(n)[0]).toBe('k2.shaped_noise1.bands.0');
    // Clamped to the band range.
    expect(vowelBandValues('partials1', shapeA.map((x) => x * 10))['partials1.tone_bands.0']).toBe(1);
  });

  it('morphs from Freeze A to Freeze B', () => {
    expect(vowelBandValues('partials1', [shapeA, shapeB], 0)).toEqual(vowelBandValues('partials1', shapeA));
    expect(vowelBandValues('partials1', [shapeA, shapeB], 1)).toEqual(vowelBandValues('partials1', shapeB));
    const mid = vowelBandValues('partials1', [shapeA, shapeB], 0.5);
    for (const x of Object.values(mid)) expect(x).toBeCloseTo(0.5);
    expect(morphVowelBands(shapeA, shapeB, 0.25)[0]).toBeCloseTo(3);
  });

  it('the values go through setValues on the classic patch', () => {
    const doc = newProject('t');
    const l = doc.layers[0];
    const values = vowelBandValues('partials1', [shapeA, shapeB], 0.3);
    const d = applyOps(doc, commands.setValues(doc, { layer: l.id, state: l.states[0].id, values })).doc;
    expect(d.layers[0].states[0].values['partials1.tone_bands.0']).toBeCloseTo(values['partials1.tone_bands.0']);
  });
});

describe('parameter locks', () => {
  function setup(points: LanePoint[] | null) {
    let doc = newProject('t');
    const l = doc.layers[0], sec = doc.sections[0];
    if (points) doc = applyOps(doc, commands.setLane(doc, { section: sec.id, layer: l.id, target: 'filter1.cutoff', points })).doc;
    const s = doc.sections[0];
    const clip = (s.clips[l.id] as Clip | undefined) ?? null;
    return { doc, l, s, clip };
  }
  // Section A: 8 beats of 960 ticks; 16 steps of 480.

  it('a new lane holds the base, locks the step, and restores', () => {
    const { s, clip } = setup(null);
    expect(compileParamLock(clip, s, 4, 16, 'filter1.cutoff', 0.9, 0.3)).toEqual([
      { t: 0, v: 0.3, shape: 'step' }, { t: 1920, v: 0.9, shape: 'step' }, { t: 2400, v: 0.3, shape: 'step' },
    ]);
    expect(compileParamLock(clip, s, 0, 16, 'filter1.cutoff', 0.9, 0.3)).toEqual([{ t: 0, v: 0.9, shape: 'step' }, { t: 480, v: 0.3, shape: 'step' }]);
    expect(compileParamLock(clip, s, 15, 16, 'filter1.cutoff', 0.9, 0.3)).toEqual([{ t: 0, v: 0.3, shape: 'step' }, { t: 7200, v: 0.9, shape: 'step' }]);
  });

  it('an existing lane keeps its curve outside the step', () => {
    const ramp: LanePoint[] = [{ t: 0, v: 0, shape: 'line' }, { t: 2000, v: 0.55, shape: 'step' }, { t: 7000, v: 1, shape: 'step' }];
    const { doc, l, s, clip } = setup(ramp);
    const pts = compileParamLock(clip, s, 2, 16, 'filter1.cutoff', 0.8, 0.3);
    const lane = { target: 'filter1.cutoff', points: pts };
    const old = { target: 'filter1.cutoff', points: ramp };
    // Before the step the old ramp plays (held just before the lock), inside it the lock, after it the old lane.
    expect(laneValue(lane, 7680, 500)).toBeCloseTo(laneValue(old, 7680, 500)!);
    expect(laneValue(lane, 7680, 959)).toBeCloseTo(laneValue(old, 7680, 959)!);
    for (const t of [960, 1200, 1439]) expect(laneValue(lane, 7680, t)).toBe(0.8);
    for (const t of [1440, 1800, 2000, 5000, 7100]) expect(laneValue(lane, 7680, t)).toBeCloseTo(laneValue(old, 7680, t)!);
    // A point inside the step gives way.
    const p2 = compileParamLock(clip, s, 4, 16, 'filter1.cutoff', 0.1, 0.3);
    expect(p2.some((p) => p.t === 2000)).toBe(false);
    expect(laneValue({ target: 'x', points: p2 }, 7680, 2500)).toBe(0.55);
    // And the result is a lane setLane takes as it is.
    const d = applyOps(doc, commands.setLane(doc, { section: s.id, layer: l.id, target: 'filter1.cutoff', points: pts })).doc;
    expect((d.sections[0].clips[l.id] as Clip).auto?.[0].points).toEqual(pts);
  });

  it('works in a free section (seconds)', () => {
    const { s } = setup(null);
    const free = { ...s, feel: 'free' as const, seconds: 4 };
    expect(compileParamLock(null, free, 1, 4, 'macro1', 1, 0.5)).toEqual([
      { t: 0, v: 0.5, shape: 'step' }, { t: 1, v: 1, shape: 'step' }, { t: 2, v: 0.5, shape: 'step' },
    ]);
  });

  it('refuses a step outside the pattern', () => {
    const { s, clip } = setup(null);
    expect(() => compileParamLock(clip, s, 16, 16, 'filter1.cutoff', 1, 0)).toThrow(/step must be/);
    expect(() => compileParamLock(clip, s, 0, 0, 'filter1.cutoff', 1, 0)).toThrow(/steps must be/);
  });
});

describe('renameMacro', () => {
  it('renames undoably and refuses in plain words', () => {
    const s = new Store(newProject('t'));
    const l = s.doc.layers[0];
    const before = [...l.patch.macroNames];
    expect(s.dispatch('renameMacro', { layer: l.id, index: 2, name: '  Wobble Mouth ' })).toBe(true);
    expect(s.doc.layers[0].patch.macroNames[2]).toBe('Wobble Mouth');
    expect(s.dispatch('renameMacro', { layer: l.id, index: 2, name: 'Wobble Mouth' })).toBe(false);
    expect(() => patchBlob(s.doc.layers[0].patch, 0)).not.toThrow();
    s.undo();
    expect(s.doc.layers[0].patch.macroNames).toEqual(before);
    expect(() => s.dispatch('renameMacro', { layer: l.id, index: 8, name: 'x' })).toThrow(/macro index/);
    expect(() => s.dispatch('renameMacro', { layer: l.id, index: 0, name: 'x'.repeat(25) })).toThrow(/at most 24/);
    const bare = { ...s.doc, layers: s.doc.layers.map((x, i) => (i === 0 ? { ...x, patch: { ...x.patch, macroNames: [] } } : x)) };
    const ops = commands.renameMacro(bare, { layer: l.id, index: 3, name: 'air' });
    expect(applyOps(bare, ops).doc.layers[0].patch.macroNames).toEqual(['', '', '', 'air']);
  });
});
