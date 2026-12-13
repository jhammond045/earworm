// Stage S2 check 1 (docs/synth.md "S2: the modulation matrix"): each shaper field, on the real
// engine (klont.wasm), and the rule that no source can modulate itself, in the app's checks and in
// the engine's.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LAYER_DEPTH_OPEN, LOAD_MALFORMED, LOAD_OK, LOAD_PATCH, MSG_NOTE_ON, MSG_SET_LAYER, MSG_SET_MACRO, MSG_SET_PARAM, MSG_SET_PERF,
  M_LAYER_SRC, M_LIVE, M_ROUTES, M_STORED, SET_BASE, instantiateEngine, type Msg } from '../m1/protocol';
import { Core } from '../m1/render-core';
import { layoutOf, patchBlob, type Patch, type Route } from './patch';
import { checkRoute, makeRoute, sortRoutesByDependency, withRoute, withRouteFields, type RouteFields } from './routes';
import { toNorm } from './values';
import { DESC_ID } from '../gen/modules';

const wasm = readFileSync(resolve(import.meta.dirname, '../../public/wasm/klont.wasm'));
const SR = 48000;
const BLOCK = 128;

/** One voice patch (partials, amp, filter; env1 and lfo1), no channel. env1 gates the amp. */
function minimal(): Patch {
  return {
    voices: [{
      modules: [{ id: 'partials1', type: 'partials' }, { id: 'amp1', type: 'amp' }, { id: 'filter1', type: 'filter' }],
      cables: [{ from: 'partials1', to: 'amp1', port: 'in' }, { from: 'amp1', to: 'filter1', port: 'in' }],
      out: ['filter1'],
      mods: [{ id: 'env1', type: 'env' }, { id: 'env2', type: 'env' }, { id: 'lfo1', type: 'lfo' }],
      routes: [makeRoute('gate', 'env1', 'amp1.gain', { mode: 'scale', polarity: 'down' })],
    }],
    layerSources: [], channel: [], lfos: [], routes: [], macroNames: [],
    defaults: { 'route.gate': 1, 'filter1.res': 0.5 },
  };
}

class Rig {
  readonly core: Core;
  readonly lay: ReturnType<typeof layoutOf>;
  constructor(readonly patch: Patch, amounts: Record<string, number> = {}) {
    const { ex } = instantiateEngine(wasm, SR, BLOCK);
    this.core = new Core(ex, SR, BLOCK);
    patch = { ...patch, defaults: { ...patch.defaults, ...amounts } };
    this.patch = patch;
    expect(this.core.load(LOAD_PATCH, 0, patchBlob(patch, 0))).toBe(LOAD_OK);
    this.lay = layoutOf(patch);
  }
  idx(key: string): number {
    const i = this.lay.index.get(key);
    if (i === undefined) throw new Error(`no ${key}`);
    return i;
  }
  /** Render `ms` milliseconds; `msgs` go with the first block. */
  run(ms: number, msgs: Msg[] = []): void {
    const blocks = Math.max(1, Math.round((ms / 1000) * SR / BLOCK));
    for (let b = 0; b < blocks; b++) {
      this.core.send(b === 0 ? msgs : []);
      this.core.render(BLOCK);
    }
  }
  stored(key: string): number { return this.core.meter()[M_STORED + this.idx(key)]; }
  live(key: string): number { return this.core.meter()[M_LIVE + this.idx(key)]; }
  /** Output (shaped y) of layer route `j` or of route `i` of voice patch 0. */
  layerOut(j: number): number { return this.core.meter()[M_ROUTES + 192 + j]; }
  voiceOut(i: number): number { return this.core.meter()[M_ROUTES + i]; }
  macro(k: number, v: number): Msg { return [MSG_SET_MACRO, 0, k, 0, v]; }
}

/** A patch with one layer route from macro 1 into filter1.res, amount `amount` (real). */
function macroRoute(fields: RouteFields, amount = 0.5): Rig {
  const p = withRoute(minimal(), makeRoute('m', 'macro1', 'filter1.res', fields), 'layer');
  return new Rig(p, { 'route.m': amount });
}

const near = (x: number, y: number, eps = 2e-3) => expect(Math.abs(x - y), `${x} vs ${y}`).toBeLessThan(eps);

describe('the shaper on the engine', () => {
  it('in_lo and in_hi pick the part of the source that is used', () => {
    const r = macroRoute({ inLo: 0.25, inHi: 0.75 });
    r.run(300, [r.macro(0, 0.1)]);
    near(r.layerOut(0), 0);
    near(r.stored('filter1.res'), 0.5);
    r.run(300, [r.macro(0, 0.5)]);
    near(r.layerOut(0), 0.5);
    near(r.stored('filter1.res'), 0.5 + 0.5 * 0.5);
    r.run(300, [r.macro(0, 0.9)]);
    near(r.layerOut(0), 1);
    near(r.stored('filter1.res'), 1);
  });

  it('bend bows the line: y = u ^ 2^(-2 bend)', () => {
    for (const bend of [-0.5, 0.5]) {
      const r = macroRoute({ bend });
      r.run(300, [r.macro(0, 0.5)]);
      near(r.layerOut(0), Math.pow(0.5, Math.pow(2, -2 * bend)));
    }
  });

  it('points replace the bend, joined by straight lines', () => {
    const r = macroRoute({ points: [[0, 0], [0.5, 1], [1, 0]], bend: 0.9 });
    r.run(300, [r.macro(0, 0.25)]);
    near(r.layerOut(0), 0.5);
    r.run(300, [r.macro(0, 0.5)]);
    near(r.layerOut(0), 1);
    r.run(300, [r.macro(0, 0.875)]);
    near(r.layerOut(0), 0.25);
  });

  it('polarity: up adds y, down adds y - 1, both adds 2y - 1', () => {
    const want = { up: 0.5 + 0.4 * 0.25, down: 0.5 + 0.4 * -0.75, both: 0.5 + 0.4 * -0.5 };
    for (const polarity of ['up', 'down', 'both'] as const) {
      const r = macroRoute({ polarity }, 0.4);
      r.run(300, [r.macro(0, 0.25)]);
      near(r.stored('filter1.res'), want[polarity]);
    }
  });

  it('rise and fall smooth the source separately', () => {
    const r = macroRoute({ riseMs: 100, fallMs: 20 });
    r.run(50, [r.macro(0, 0)]);
    r.run(100, [r.macro(0, 1)]);
    // One-pole per 32-sample tick: after the rise time about 1 - 1/e.
    near(r.layerOut(0), 1 - Math.exp(-1), 0.03);
    r.run(900);
    near(r.layerOut(0), 1);
    r.run(20, [r.macro(0, 0)]);
    near(r.layerOut(0), Math.exp(-1), 0.03);
  });

  it('latch holds the source at note start', () => {
    const p = minimal();
    const free = withRoute(p, makeRoute('free', 'env1', 'filter1.res'), 0);
    const both = withRoute(free, makeRoute('held', 'env1', 'filter1.res', { latch: true }), 0);
    const r = new Rig(both, { 'route.free': 0.1, 'route.held': 0.1 });
    r.run(200, [[MSG_NOTE_ON, 0, 0, 0, 5700]]);
    // env1 starts at 0 and rises: the latched route keeps 0, the free one follows.
    near(r.voiceOut(2), 0);
    expect(r.voiceOut(1)).toBeGreaterThan(0.5);
  });

  it('via scales the amount by a second source', () => {
    const r = macroRoute({ via: 'macro2' }, 0.4);
    r.run(300, [r.macro(0, 1), r.macro(1, 0.5)]);
    near(r.stored('filter1.res'), 0.5 + 0.4 * 0.5);
    r.run(300, [r.macro(1, 0)]);
    near(r.stored('filter1.res'), 0.5);
  });

  it('a voice route may take a layer source as its via (the wheel deciding the depth)', () => {
    const p = withRoute(minimal(), makeRoute('v', 'note.velocity', 'filter1.res', { via: 'wheel' }), 0);
    const r = new Rig(p, { 'route.v': 0.4 });
    r.run(100, [[MSG_NOTE_ON, 0, 0, 0, 5700], [MSG_SET_PERF, 0, 0, 0, 0.25]]);
    near(r.live('filter1.res'), 0.5 + 0.4 * 0.25);
  });

  it('group scales the amount by that group depth of the layer', () => {
    const p = withRoute(minimal(), makeRoute('g', 'note.velocity', 'filter1.res', { group: 'open' }), 0);
    const r = new Rig(p, { 'route.g': 0.4 });
    r.run(100, [[MSG_SET_LAYER, 0, 0, LAYER_DEPTH_OPEN, 0.25], [MSG_NOTE_ON, 0, 0, 0, 5700]]);
    near(r.live('filter1.res'), 0.5 + 0.4 * 0.25);
  });

  it('the amount is a value a state holds and a message can set', () => {
    const r = macroRoute({}, 0.2);
    r.run(300, [r.macro(0, 1)]);
    near(r.stored('filter1.res'), 0.7);
    r.run(300, [[MSG_SET_PARAM, 0, SET_BASE, r.idx('route.m'), toNorm(DESC_ID['route.amount'], -0.3)]]);
    near(r.stored('filter1.res'), 0.2);
  });

  it('scale multiplies a gain; pull moves the target toward the source value', () => {
    const s = withRoute(minimal(), makeRoute('s', 'macro1', 'amp1.gain', { mode: 'scale', polarity: 'down' }), 'layer');
    const rs = new Rig(s, { 'route.s': 1 });
    rs.run(300, [rs.macro(0, 0.5)]);
    // amp.gain is 0..2 with 1 neutral (0.5 normalized); halved.
    near(rs.stored('amp1.gain'), 0.25);
    const pl = withRoute(minimal(), makeRoute('p', 'macro1', 'filter1.res', { mode: 'pull' }), 'layer');
    const rp = new Rig(pl, { 'route.p': 0.5 });
    rp.run(300, [rp.macro(0, 0.9)]);
    near(rp.stored('filter1.res'), 0.5 + 0.5 * (0.9 - 0.5));
  });

  it('a bipolar source enters the shaper as 0..1 (the bend)', () => {
    const r = new Rig(withRoute(minimal(), makeRoute('b', 'bend', 'filter1.res'), 'layer'), { 'route.b': 0.4 });
    r.run(300, [[MSG_SET_PERF, 0, 1, 0, -0.5]]);
    near(r.layerOut(0), 0.25);
    near(r.stored('filter1.res'), 0.5 + 0.4 * (2 * 0.25 - 1));
    expect(r.core.meter()[M_LAYER_SRC + 9]).toBe(-0.5);
  });

  it('a layer LFO moves a value every tick', () => {
    const p = withRoute(minimal(), makeRoute('l', 'layer.lfo1', 'filter1.res'), 'layer');
    const r = new Rig({ ...p, defaults: { ...p.defaults, 'layer.lfo1.rate': 4 } }, { 'route.l': 0.3 });
    const seen: number[] = [];
    for (let i = 0; i < 25; i++) { r.run(20); seen.push(r.stored('filter1.res')); }
    expect(Math.max(...seen) - Math.min(...seen)).toBeGreaterThan(0.3);
  });
});

describe('no source modulates itself', () => {
  const p = minimal();
  const bad: [string, Route, number | 'layer', Patch][] = [
    ['a voice LFO into an envelope', makeRoute('x', 'lfo1', 'env1.attack'), 0, p],
    ['an envelope into an LFO', makeRoute('x', 'env2', 'lfo1.rate'), 0, p],
    ['a layer LFO into the other layer LFO', makeRoute('x', 'layer.lfo1', 'layer.lfo2.rate'), 'layer',
      { ...p, lfos: [{ id: 'layer.lfo1', type: 'lfo' }, { id: 'layer.lfo2', type: 'lfo' }] }],
    ['a layer LFO into a voice envelope', makeRoute('x', 'layer.lfo1', 'env1.decay'), 'layer', p],
  ];
  for (const [what, r, scope, base] of bad) {
    it(`refuses ${what}`, () => {
      expect(() => checkRoute(base, r, scope)).toThrow(/modulate itself/);
      // The engine does not trust the app: built without the check, the patch is refused.
      const patch = withRoute(base, r, scope);
      const { ex } = instantiateEngine(wasm, SR, BLOCK);
      expect(new Core(ex, SR, BLOCK).load(LOAD_PATCH, 0, patchBlob(patch, 0))).toBe(LOAD_MALFORMED);
    });
  }

  it('lets other sources move envelope and LFO settings (a macro setting the LFO rate)', () => {
    const r = makeRoute('x', 'macro1', 'layer.lfo1.rate');
    const base = { ...p, lfos: [{ id: 'layer.lfo1', type: 'lfo' as const }] };
    expect(() => checkRoute(base, r, 'layer')).not.toThrow();
    const { ex } = instantiateEngine(wasm, SR, BLOCK);
    expect(new Core(ex, SR, BLOCK).load(LOAD_PATCH, 0, patchBlob(withRoute(base, r, 'layer'), 0))).toBe(LOAD_OK);
  });

  it('refuses two routes that move each other\'s amounts', () => {
    const q0 = withRoute(p, makeRoute('a', 'macro1', 'route.b'), 'layer');
    const b = makeRoute('b', 'macro2', 'route.a');
    expect(() => checkRoute(q0, b, 'layer')).toThrow(/in a loop/);
    expect(() => withRoute(q0, b, 'layer')).toThrow(/in a loop/);
    // The engine does not trust the app: written by hand, the patch is refused.
    const q: Patch = { ...q0, routes: [...q0.routes, b] };
    const { ex } = instantiateEngine(wasm, SR, BLOCK);
    expect(new Core(ex, SR, BLOCK).load(LOAD_PATCH, 0, patchBlob(q, 0))).toBe(LOAD_MALFORMED);
  });
});

describe('the vowel only pulls a band shape (as the engine checks)', () => {
  const p = minimal();
  const load = (q: Patch) => {
    const { ex } = instantiateEngine(wasm, SR, BLOCK);
    return new Core(ex, SR, BLOCK).load(LOAD_PATCH, 0, patchBlob(q, 0));
  };
  const bad: [string, Route, number | 'layer'][] = [
    ['voice.vowel into a plain value', makeRoute('x', 'voice.vowel', 'filter1.res', { mode: 'pull' }), 0],
    ['voice.vowel adding to a band shape', makeRoute('x', 'voice.vowel', 'bands:partials1.tone_bands', { mode: 'add' }), 0],
    ['layer.vowel into a plain value', makeRoute('x', 'layer.vowel', 'filter1.res', { mode: 'pull' }), 'layer'],
    ['layer.vowel adding to a band shape', makeRoute('x', 'layer.vowel', 'bands:partials1.tone_bands', { mode: 'add' }), 'layer'],
  ];
  for (const [what, r, scope] of bad) {
    it(`refuses ${what}, and so does the engine`, () => {
      expect(() => checkRoute(p, r, scope)).toThrow(/16-band vowel shape/);
      expect(load(withRoute(p, r, scope))).toBe(LOAD_MALFORMED);
    });
  }
  it('lets the vowel pull a band shape, voice or layer', () => {
    for (const [r, scope] of [[makeRoute('x', 'voice.vowel', 'bands:partials1.tone_bands', { mode: 'pull' }), 0],
      [makeRoute('x', 'layer.vowel', 'bands:partials1.tone_bands', { mode: 'pull' }), 'layer']] as const) {
      expect(() => checkRoute(p, r, scope)).not.toThrow();
      expect(load(withRoute(p, r, scope))).toBe(LOAD_OK);
    }
  });
  it('refuses an octave move that does not add, or on a layer route', () => {
    expect(() => checkRoute(p, makeRoute('x', 'lfo1', 'oct:filter1.cutoff', { mode: 'pull' }), 0)).toThrow(/octave move adds/);
    expect(() => checkRoute(p, makeRoute('x', 'macro1', 'oct:filter1.cutoff'), 'layer')).toThrow(/inside a voice/);
  });
});

describe('a route that moves another route\'s amount runs before it', () => {
  const p = minimal();
  const ids = (q: Patch, scope: number | 'layer') => (scope === 'layer' ? q.routes : q.voices[scope].routes).map((r) => r.id);

  it('sortRoutesByDependency keeps a good order and every independent route in place', () => {
    const rs = [makeRoute('a', 'macro1', 'filter1.res'), makeRoute('b', 'macro2', 'route.a'), makeRoute('c', 'macro3', 'filter1.res')];
    expect(sortRoutesByDependency(rs).map((r) => r.id)).toEqual(['b', 'a', 'c']);
    const ok = [rs[1], rs[0], rs[2]];
    expect(sortRoutesByDependency(ok)).toBe(ok);
  });

  it('moves a modulator (and its own modulators) to just before the route it moves', () => {
    const rs = [
      makeRoute('x', 'macro1', 'filter1.res'), makeRoute('y', 'macro2', 'filter1.res'),
      makeRoute('m1', 'macro3', 'route.y'), makeRoute('z', 'macro4', 'filter1.res'), makeRoute('m2', 'macro5', 'route.m1'),
    ];
    expect(sortRoutesByDependency(rs).map((r) => r.id)).toEqual(['x', 'm2', 'm1', 'y', 'z']);
  });

  it('refuses a route that moves its own amount, and a loop of three', () => {
    expect(() => sortRoutesByDependency([makeRoute('a', 'macro1', 'route.a')])).toThrow(/its own amount/);
    const loop = [makeRoute('a', 'macro1', 'route.b'), makeRoute('b', 'macro2', 'route.c'), makeRoute('c', 'macro3', 'route.a')];
    expect(() => sortRoutesByDependency(loop)).toThrow(/b → c → a → b move each other's amounts in a loop/);
  });

  it('withRoute places a new mod-on-mod route before its target, and the engine takes the patch', () => {
    let q = withRoute(p, makeRoute('a', 'macro1', 'filter1.res'), 'layer');
    q = withRoute(q, makeRoute('b', 'macro2', 'filter1.cutoff'), 'layer');
    q = withRoute(q, makeRoute('m', 'macro3', 'route.a'), 'layer');
    expect(ids(q, 'layer')).toEqual(['m', 'a', 'b']);
    let v = withRoute(p, makeRoute('h', 'note.velocity', 'route.gate'), 0);
    v = withRoute(v, makeRoute('e', 'env2', 'filter1.res'), 0);
    expect(ids(v, 0)).toEqual(['h', 'gate', 'e']);
    for (const x of [q, v]) {
      const { ex } = instantiateEngine(wasm, SR, BLOCK);
      expect(new Core(ex, SR, BLOCK).load(LOAD_PATCH, 0, patchBlob(x, 0))).toBe(LOAD_OK);
    }
  });

  it('the moved amount follows the modulator on the engine', () => {
    let q = withRoute(p, makeRoute('a', 'macro1', 'filter1.res'), 'layer');
    q = withRoute(q, makeRoute('m', 'macro2', 'route.a'), 'layer');
    const r = new Rig(q, { 'route.a': 0, 'route.m': 0.5 });
    r.run(300, [r.macro(0, 1), r.macro(1, 1)]);
    // macro2 at 1 moves route a's amount from 0 by 0.5 of its range (-1..1): +1, so res goes to 1.
    expect(r.stored('filter1.res')).toBeGreaterThan(0.9);
  });

  it('withRouteFields keeps a route in its place and still refuses a loop', () => {
    let q = withRoute(p, makeRoute('a', 'macro1', 'filter1.res'), 'layer');
    q = withRoute(q, makeRoute('b', 'macro2', 'filter1.res'), 'layer');
    expect(ids(withRouteFields(q, 'layer', 'a', { bend: 0.3 }), 'layer')).toEqual(['a', 'b']);
    expect(ids(withRouteFields(q, 'layer', 'b', { target: 'route.a' }), 'layer')).toEqual(['b', 'a']);
    const m = withRoute(q, makeRoute('m', 'macro3', 'route.a'), 'layer');
    expect(() => withRouteFields(m, 'layer', 'a', { target: 'route.m' })).toThrow(/in a loop/);
  });
});

// Pre-ship review (Fix Batch A): rules the engine (crates/klont/src/patch.rs) refused with
// LOAD_MALFORMED while checkRoute let them through. Each is refused by both now, in plain words.
describe('the app refuses what the engine refuses (LOAD_MALFORMED gaps)', () => {
  const load = (q: Patch) => {
    const { ex } = instantiateEngine(wasm, SR, BLOCK);
    return new Core(ex, SR, BLOCK).load(LOAD_PATCH, 0, patchBlob(q, 0));
  };
  /** Two kit slots, each minimal()'s voice patch (a beat layer's shape). */
  const kit = (): Patch => {
    const v = minimal().voices[0];
    return { ...minimal(), voices: [v, structuredClone(v)], defaults: {} };
  };
  const withLfo = (q: Patch): Patch => ({ ...q, lfos: [{ id: 'layer.lfo1', type: 'lfo' }] });
  const cases: [string, Patch, Route, number | 'layer', RegExp][] = [
    ['an octave move on a value that is not log-scaled', minimal(), makeRoute('x', 'lfo1', 'oct:filter1.res'), 0, /log scale/],
    ['voice.vowel as a via', minimal(), makeRoute('x', 'lfo1', 'filter1.res', { via: 'voice.vowel' }), 0, /cannot be a via/],
    ['layer.vowel as a via', minimal(), makeRoute('x', 'macro1', 'filter1.res', { via: 'layer.vowel' }), 'layer', /cannot be a via/],
    ['scale into k*. on a value no slot can scale', kit(), makeRoute('x', 'macro1', 'k*.filter1.res', { mode: 'scale' }), 'layer', /scale only multiplies/],
    ['a layer LFO into k*. of an envelope setting', withLfo(kit()), makeRoute('x', 'layer.lfo1', 'k*.env1.attack'), 'layer', /modulate itself/],
    ['a voice route into k*.', kit(), makeRoute('x', 'note.velocity', 'k*.filter1.cutoff'), 0, /every kit slot/],
  ];
  for (const [what, base, r, scope, msg] of cases) {
    it(`refuses ${what}, and so does the engine`, () => {
      expect(() => checkRoute(base, r, scope)).toThrow(msg);
      // Built without the check, the patch is refused by klont.wasm too.
      const q: Patch = scope === 'layer'
        ? { ...base, routes: [...base.routes, r] }
        : { ...base, voices: base.voices.map((v, k) => (k === scope ? { ...v, routes: [...v.routes, r] } : v)) };
      expect(load(q)).toBe(LOAD_MALFORMED);
    });
  }
  it('still takes the allowed neighbours of each (and so does the engine)', () => {
    const ok: [Patch, Route, number | 'layer'][] = [
      [minimal(), makeRoute('x', 'lfo1', 'oct:filter1.cutoff'), 0],
      [minimal(), makeRoute('x', 'lfo1', 'filter1.res', { via: 'note.velocity' }), 0],
      [kit(), makeRoute('x', 'macro1', 'k*.amp1.gain', { mode: 'scale' }), 'layer'],
      [withLfo(kit()), makeRoute('x', 'layer.lfo1', 'k*.filter1.cutoff'), 'layer'],
      [kit(), makeRoute('x', 'macro1', 'k*.env1.attack'), 'layer'],
    ];
    for (const [base, r, scope] of ok) {
      expect(() => checkRoute(base, r, scope), r.target).not.toThrow();
      expect(load(withRoute(base, r, scope)), r.target).toBe(LOAD_OK);
    }
  });
});
