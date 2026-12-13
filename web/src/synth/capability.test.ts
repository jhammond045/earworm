// The Routing Capability API: every answer matches what the commands (and the engine's rules in
// routes.ts / patch.ts) would do, with the same plain reasons.
import { describe, expect, it } from 'vitest';
import { COST } from '../gen/modules';
import { commands, newProject } from '../project/commands';
import { applyOps } from '../project/patch';
import type { Project } from '../project/types';
import { canConnectAudio, canConnectMod, detectAudibleModules, listCompatibleAudioTargets, listCompatibleModTargets, OWNERSHIP_SYMBOL,
  parameterOwnership, VOICE_OUT } from './capability';
import { classicPatch } from './classic';
import { CAPS, patchBlob, type Patch } from './patch';
import { checkRoute, makeRoute, withRoute } from './routes';
import { setInputs } from './structure';

/** osc1 -> filter1 -> amp1 -> out, osc2 feeding osc1's phase, noise1 patched nowhere. */
function rack(): Patch {
  return {
    voices: [{
      modules: [
        { id: 'osc1', type: 'osc' }, { id: 'osc2', type: 'osc' }, { id: 'noise1', type: 'noise' },
        { id: 'filter1', type: 'filter' }, { id: 'amp1', type: 'amp' }, { id: 'fold1', type: 'fold' },
      ],
      cables: [
        { from: 'osc2', to: 'osc1', port: 'pm' }, { from: 'osc1', to: 'filter1', port: 'in' }, { from: 'filter1', to: 'amp1', port: 'in' },
      ],
      out: ['amp1'],
      mods: [{ id: 'env1', type: 'env' }, { id: 'lfo1', type: 'lfo' }],
      routes: [makeRoute('gate', 'env1', 'amp1.gain', { mode: 'scale', polarity: 'down' })],
    }],
    layerSources: [], channel: [{ id: 'delay1', type: 'delay', bypass: false }], lfos: [], routes: [], macroNames: [],
  };
}

describe('audio cables', () => {
  const p = rack();
  it('says yes to a forward cable and to the voice output', () => {
    expect(canConnectAudio(p, 0, 'noise1', 'filter1')).toEqual({ ok: true });
    expect(canConnectAudio(p, 0, 'osc1', 'fold1')).toEqual({ ok: true });
    expect(canConnectAudio(p, 0, 'noise1', VOICE_OUT)).toEqual({ ok: true });
  });
  it('refuses in plain words', () => {
    expect(canConnectAudio(p, 0, 'filter1', 'filter1').reason).toMatch(/cannot feed itself/);
    expect(canConnectAudio(p, 0, 'filter1', 'noise1').reason).toMatch(/makes sound itself and has no input/);
    expect(canConnectAudio(p, 0, 'filter1', 'osc1').reason).toMatch(/but its phase input/);
    expect(canConnectAudio(p, 0, 'noise1', 'filter1', 'pm').reason).toMatch(/only an oscillator has a phase input/);
    expect(canConnectAudio(p, 0, 'amp1', 'filter1').reason).toMatch(/go round in a loop/);
    expect(canConnectAudio(p, 0, 'osc1', 'filter1').reason).toMatch(/already feeds/);
    expect(canConnectAudio(p, 0, 'amp1', VOICE_OUT).reason).toMatch(/already goes to the voice output/);
    expect(canConnectAudio(p, 0, 'nope', 'filter1').reason).toMatch(/no module nope/);
    expect(canConnectAudio(p, 3, 'osc1', 'filter1').reason).toMatch(/no voice patch 3/);
  });
  it('refuses past the cable cap', () => {
    const full: Patch = { ...p, voices: [{ ...p.voices[0], cables: Array.from({ length: CAPS.cables }, () => p.voices[0].cables[1]) }] };
    expect(canConnectAudio(full, 0, 'noise1', 'fold1').reason).toMatch(/at most 32 cables/);
  });
  it('agrees with the structure edit for every pair', () => {
    const vp = p.voices[0];
    for (const from of vp.modules) {
      for (const to of vp.modules) {
        for (const port of ['in', 'pm'] as const) {
          const v = canConnectAudio(p, 0, from.id, to.id, port);
          const have = vp.cables.filter((c) => c.to === to.id && c.port === port).map((c) => c.from);
          let edited = true;
          try {
            if (have.includes(from.id)) throw new Error('dup');
            const q = setInputs(p, 0, to.id, port, [...have, from.id]);
            patchBlob(q, 0);
          } catch { edited = false; }
          expect(v.ok, `${from.id} -> ${to.id} ${port}: ${v.reason}`).toBe(edited);
        }
      }
    }
  });
  it('lists the compatible jacks', () => {
    expect(listCompatibleAudioTargets(p, 0, 'noise1')).toEqual([
      { to: 'osc1', port: 'pm' }, { to: 'osc2', port: 'pm' }, { to: 'filter1', port: 'in' }, { to: 'amp1', port: 'in' }, { to: 'fold1', port: 'in' },
      { to: VOICE_OUT, port: 'in' },
    ]);
    // Nothing upstream of amp1 may take it.
    expect(listCompatibleAudioTargets(p, 0, 'amp1')).toEqual([{ to: 'fold1', port: 'in' }]);
  });
  it('knows which modules reach the output', () => {
    expect([...detectAudibleModules(p, 0)].sort()).toEqual(['amp1', 'filter1', 'osc1', 'osc2']);
    const c = classicPatch('melody');
    expect(detectAudibleModules(c, 0).size).toBe(c.voices[0].modules.length);
  });
});

describe('modulation routes', () => {
  const p = rack();
  it('gives the scope, the modes and the cost', () => {
    const v = canConnectMod(p, 0, 'lfo1', 'filter1.cutoff');
    expect(v).toMatchObject({ ok: true, scope: 0, target: 'filter1.cutoff', mode: 'add', allowedModes: ['add', 'pull'] });
    expect(v.costDelta).toBeCloseTo(COST.route);
    const g = canConnectMod(p, 0, 'macro1', 'amp1.gain');
    expect(g).toMatchObject({ ok: true, scope: 'layer', allowedModes: ['add', 'scale', 'pull'] });
    // A layer route costs once per layer.
    expect(g.costDelta).toBeCloseTo(COST.route);
    // A layer LFO the patch lacks comes with the route, and costs.
    expect(canConnectMod(p, 0, 'layer.lfo1', 'delay1.mix').costDelta).toBeGreaterThan(0);
  });
  it('the vowel only pulls a band shape', () => {
    const c = classicPatch('melody');
    const bad = canConnectMod(c, 0, 'voice.vowel', 'filter1.cutoff');
    expect(bad.ok).toBe(false);
    expect(bad.allowedModes).toEqual([]);
    expect(bad.reason).toMatch(/16-band vowel shape/);
    expect(canConnectMod(c, 0, 'voice.vowel', 'bands:partials1.tone_bands')).toMatchObject({ ok: true, mode: 'pull', allowedModes: ['pull'] });
    expect(canConnectMod(c, 0, 'voice.vowel', 'bands:partials1.tone_bands', 'add').reason).toMatch(/16-band vowel shape/);
  });
  it('refuses in plain words', () => {
    expect(canConnectMod(p, 0, 'macro1', 'filter1.res', 'scale').reason).toMatch(/scale only multiplies/);
    expect(canConnectMod(p, 0, 'macro1', 'pitch').reason).toMatch(/pitch is per voice/);
    expect(canConnectMod(p, 0, 'lfo1', 'pitch', 'pull').reason).toMatch(/a pitch route adds/);
    expect(canConnectMod(p, 0, 'lfo1', 'pitch')).toMatchObject({ ok: true, allowedModes: ['add'] });
    expect(canConnectMod(p, 0, 'lfo1', 'env1.attack').reason).toMatch(/modulate itself/);
    expect(canConnectMod(p, 0, 'note.velocity', 'delay1.mix').reason).toMatch(/only a layer source/);
    expect(canConnectMod(p, 0, 'macro1', 'nothing.here').reason).toMatch(/no value/);
    expect(canConnectMod(p, 0, 'sparkle', 'filter1.res').reason).toMatch(/no source sparkle/);
  });
  it('lets a route move another route\'s amount (it runs first), within reach', () => {
    const q = withRoute(p, makeRoute('a', 'macro1', 'filter1.res'), 'layer');
    expect(canConnectMod(q, 0, 'macro2', 'route.a')).toMatchObject({ ok: true, scope: 'layer', allowedModes: ['add', 'pull'] });
    expect(canConnectMod(q, 0, 'note.velocity', 'route.gate')).toMatchObject({ ok: true, scope: 0 });
    // A layer route's amount is one per layer: a per-voice source cannot reach it.
    expect(canConnectMod(q, 0, 'note.velocity', 'route.a').reason).toMatch(/only a layer source/);
  });
  it('reports a loop of routes moving each other\'s amounts already in the patch', () => {
    const loop: Patch = { ...p, routes: [makeRoute('a', 'macro1', 'route.b'), makeRoute('b', 'macro2', 'route.a')] };
    expect(canConnectMod(loop, 0, 'macro3', 'filter1.res').reason).toMatch(/in a loop/);
    // The voice patch's own routes are another list: they are not held up by it.
    expect(canConnectMod(loop, 0, 'lfo1', 'filter1.res').ok).toBe(true);
  });
  it('refuses past the route cap', () => {
    const full: Patch = { ...p, routes: Array.from({ length: CAPS.layerRoutes }, (_, i) => makeRoute(`x${i}`, 'macro1', 'filter1.res')) };
    expect(canConnectMod(full, 0, 'macro1', 'filter1.cutoff').reason).toMatch(/at most 64 routes/);
  });
  it('takes a voice key with its kit prefix on a beat layer', () => {
    const b = classicPatch('beat');
    expect(canConnectMod(b, 1, 'note.velocity', 'k2.filter1.cutoff')).toMatchObject({ ok: true, scope: 1, target: 'filter1.cutoff' });
    expect(canConnectMod(b, 1, 'note.velocity', 'k3.filter1.cutoff').ok).toBe(false);
    expect(canConnectMod(b, 1, 'wheel', 'k3.filter1.cutoff')).toMatchObject({ ok: true, scope: 'layer', target: 'k3.filter1.cutoff' });
  });
  it('refuses what klont.wasm refuses: octave moves off a log scale, vowel vias, k*. reaching a value some slot refuses', () => {
    expect(canConnectMod(p, 0, 'lfo1', 'oct:filter1.res').reason).toMatch(/log scale/);
    expect(canConnectMod(p, 0, 'lfo1', 'oct:filter1.cutoff').ok).toBe(true);
    const b = classicPatch('beat');
    expect(canConnectMod(b, 0, 'macro1', 'k*.filter1.res', 'scale').reason).toMatch(/scale only multiplies/);
    expect(canConnectMod(b, 0, 'macro1', 'k*.filter1.res').allowedModes).toEqual(['add', 'pull']);
    expect(canConnectMod(b, 0, 'layer.lfo1', 'k*.env1.attack').reason).toMatch(/modulate itself/);
    expect(canConnectMod(b, 0, 'macro1', 'k*.env1.attack').ok).toBe(true);
    expect(canConnectMod(b, 0, 'note.velocity', 'k*.filter1.cutoff').reason).toMatch(/every kit slot/);
    // A via is not a canConnectMod argument: the route check refuses a vowel via on its own.
    const v = makeRoute('x', 'lfo1', 'filter1.cutoff', { via: 'voice.vowel' });
    expect(() => checkRoute(p, v, 0)).toThrow(/cannot be a via/);
    // Every listed target of a layer source on a beat layer is still one the compiler takes
    // (batched up to the layer route cap so all ~500 targets compile in a handful of patchBlob calls).
    const listed = listCompatibleModTargets(b, 0, 'layer.lfo1');
    const chunk = Math.max(1, CAPS.layerRoutes - b.routes.length);
    for (let i = 0; i < listed.length; i += chunk) {
      let next = b;
      const slice = listed.slice(i, i + chunk);
      slice.forEach((x, j) => { next = withRoute(next, makeRoute(`y${j}`, 'layer.lfo1', x.target), 'layer'); });
      expect(() => patchBlob(next, 0), slice.map((x) => x.target).join(', ')).not.toThrow();
    }
  });
  it('lists the compatible targets, each one the commands would take', () => {
    const t0 = performance.now();
    const lfo = listCompatibleModTargets(p, 0, 'lfo1');
    const keys = lfo.map((x) => x.target);
    expect(keys).toContain('pitch');
    expect(keys).toContain('filter1.cutoff');
    expect(keys).toContain('oct:filter1.cutoff');
    expect(keys).toContain('route.gate');
    expect(keys.some((k) => /^(env1|lfo1)\./.test(k))).toBe(false);
    expect(keys.some((k) => k.startsWith('delay1.'))).toBe(false);
    for (const x of lfo) expect(canConnectMod(p, 0, 'lfo1', x.target).ok, x.target).toBe(true);
    const c = classicPatch('melody');
    const vowel = listCompatibleModTargets(c, 0, 'voice.vowel');
    expect(vowel.map((x) => x.target).sort()).toEqual(['bands:partials1.tone_bands', 'bands:shaped_noise1.bands']);
    expect(vowel.every((x) => x.allowedModes.join() === 'pull')).toBe(true);
    const wheel = listCompatibleModTargets(c, 0, 'wheel').map((x) => x.target);
    expect(wheel).toContain('reverb1.mix');
    expect(wheel).not.toContain('pitch');
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});

describe('who owns a value', () => {
  function doc(): Project {
    let d = newProject('t');
    const l = d.layers[0];
    d = applyOps(d, commands.addState(d, { layer: l.id, id: 'st_b' })).doc;
    const lay = d.layers[0];
    d = applyOps(d, commands.setValues(d, { layer: lay.id, state: 'st_b', values: { 'filter1.res': 0.9 } })).doc;
    const sec = d.sections[0].id;
    d = applyOps(d, commands.addMorphMarker(d, { section: sec, layer: lay.id, marker: { t: 0, state: lay.states[0].id } })).doc;
    d = applyOps(d, commands.addMorphMarker(d, { section: sec, layer: lay.id, marker: { t: 960, state: 'st_b' } })).doc;
    d = applyOps(d, commands.setLane(d, { section: sec, layer: lay.id, target: 'filter1.cutoff', points: [{ t: 0, v: 0.2, shape: 'line' }] })).doc;
    return d;
  }
  it('names each owner, in order', () => {
    const d = doc();
    const l = d.layers[0].id, s = d.sections[0].id;
    expect(parameterOwnership(d, s, l, 'filter1.res')).toEqual(['stored', 'morph']);
    expect(parameterOwnership(d, s, l, 'filter1.cutoff')).toEqual(['stored', 'auto', 'mod']);
    expect(parameterOwnership(d, s, l, 'crush1.bits', true, true)).toEqual(['stored', 'override', 'rec', 'mod']);
    expect(parameterOwnership(d, s, l, 'nope.x')).toEqual([]);
    expect(parameterOwnership(d, 'sec_none', l, 'filter1.res')).toEqual(['stored']);
    expect(parameterOwnership(d, s, l, 'macro1')).toEqual(['stored']);
    expect(OWNERSHIP_SYMBOL.mod).toBe('∿');
  });
});
