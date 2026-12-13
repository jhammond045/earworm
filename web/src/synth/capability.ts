// The Routing Capability API (docs/ui-v2/03-patch-panel-spec.md, 05-critique-and-revisions.md):
// one place that answers "may this connect, and if not, why not?" for audio cables and modulation
// routes, so Patch's jack highlighting, Main's synth editor, keyboard patching and The Worm all
// give the same answer and the same plain reason. Every check here is the one the commands make
// (structure.ts, routes.ts, patch.ts checkCaps / patchBlob), asked ahead of time; nothing here
// changes a document.

import { ALL_DESCS } from '../gen/modules';
import type { Clip, Project } from '../project/types';
import { CAPS, LAYER_SOURCES, SOURCE_TYPES, VOICE_SOURCES, isLayerSource, layerCost, layoutOf, patchBlob, runOrder, voiceCost,
  type Patch, type Port, type Route } from './patch';
import { checkRoute, isVowelSource, kitPrefix, makeRoute, nextRouteId, routesInto, scopeOf, withRoute, type RouteCheckContext, type Scope } from './routes';

export interface Verdict { ok: boolean; reason?: string }

/** The voice output as a cable destination (setOutputs), beside the modules' own inputs. */
export const VOICE_OUT = '@out';

const MODES: readonly Route['mode'][] = ['add', 'scale', 'pull'];

const no = (reason: string): Verdict => ({ ok: false, reason });
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^patch: /, '');

// ---------- audio

/** May a cable run from module `fromId` into `toId`'s `port` in voice patch `slot`? `toId` may be
 *  VOICE_OUT (summed into the voice output). Checks: the modules exist, no module feeds itself, a
 *  sound source has no audio input, only an oscillator has a phase input, no duplicate cable, the
 *  cable cap, and no loop through the cables (feedback belongs inside a module). */
export function canConnectAudio(patch: Patch, slot: number, fromId: string, toId: string, port: Port = 'in'): Verdict {
  const vp = patch.voices[slot];
  if (!vp) return no(`there is no voice patch ${slot}`);
  const type = (id: string) => vp.modules.find((m) => m.id === id)?.type;
  if (!type(fromId)) return no(`there is no module ${fromId}`);
  if (toId === VOICE_OUT) {
    if (port !== 'in') return no('the voice output has no phase input');
    if (vp.out.includes(fromId)) return no(`${fromId} already goes to the voice output`);
    return { ok: true };
  }
  const t = type(toId);
  if (!t) return no(`there is no module ${toId}`);
  if (fromId === toId) return no(`${fromId} cannot feed itself; feedback belongs inside a module (comb, delay)`);
  if (port === 'pm' && t !== 'osc') return no(`only an oscillator has a phase input, and ${toId} is a ${t}`);
  if (port === 'in' && SOURCE_TYPES.includes(t)) return no(`${toId} makes sound itself and has no input${t === 'osc' ? ' but its phase input' : ''}`);
  if (vp.cables.some((c) => c.from === fromId && c.to === toId && c.port === port)) return no(`${fromId} already feeds ${toId}${port === 'pm' ? "'s phase input" : ''}`);
  if (vp.cables.length >= CAPS.cables) return no(`a voice has at most ${CAPS.cables} cables`);
  try {
    runOrder({ ...vp, cables: [...vp.cables, { from: fromId, to: toId, port }] });
  } catch (e) {
    return no(message(e));
  }
  return { ok: true };
}

/** Every destination a cable from `fromId` may reach now: module inputs, oscillator phase inputs,
 *  and VOICE_OUT. */
export function listCompatibleAudioTargets(patch: Patch, slot: number, fromId: string): { to: string; port: Port }[] {
  const vp = patch.voices[slot];
  if (!vp) return [];
  const out: { to: string; port: Port }[] = [];
  for (const m of vp.modules) {
    for (const port of ['in', 'pm'] as const) if (canConnectAudio(patch, slot, fromId, m.id, port).ok) out.push({ to: m.id, port });
  }
  if (canConnectAudio(patch, slot, fromId, VOICE_OUT).ok) out.push({ to: VOICE_OUT, port: 'in' });
  return out;
}

/** Modules of voice patch `slot` whose sound reaches the voice output (through any input, the
 *  phase input included). The rest are patched but silent. */
export function detectAudibleModules(patch: Patch, slot: number): Set<string> {
  const vp = patch.voices[slot];
  const seen = new Set<string>();
  if (!vp) return seen;
  const ids = new Set(vp.modules.map((m) => m.id));
  const todo = vp.out.filter((o) => ids.has(o));
  while (todo.length) {
    const id = todo.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const c of vp.cables) if (c.to === id && ids.has(c.from) && !seen.has(c.from)) todo.push(c.from);
  }
  return seen;
}

// ---------- modulation

export interface ModVerdict extends Verdict {
  /** Where the route would live: the voice patch (a per-voice source) or 'layer'. */
  scope?: Scope;
  /** The target as the route would store it (a voice route's key has no kit prefix). */
  target?: string;
  /** The mode it would take: the one asked for, else the first allowed. */
  mode?: Route['mode'];
  /** Every mode the engine allows for this source and target. */
  allowedModes?: Route['mode'][];
  /** What the route adds per sample (ns, the cost model of patch.ts): its own cost, a partial bank
   *  that now rebuilds every tick, a layer LFO it brings in. */
  costDelta?: number;
}

/** Is `source` a source of voice patch `slot` or of the layer? */
export function isKnownSource(patch: Patch, slot: number, source: string): boolean {
  return isLayerSource(source) || VOICE_SOURCES.includes(source) || !!patch.voices[slot]?.mods.some((m) => m.id === source);
}

/** Every source a route may start from in voice patch `slot`: its envelopes and LFOs, the note and
 *  voice fields, then the layer's sources. */
export function listSources(patch: Patch, slot: number): string[] {
  return [...(patch.voices[slot]?.mods.map((m) => m.id) ?? []), ...VOICE_SOURCES, ...LAYER_SOURCES];
}

/** The target as a route of `scope` stores it: a voice route drops its kit prefix. */
function localTarget(patch: Patch, scope: Scope, target: string): string {
  if (scope === 'layer') return target;
  const pre = kitPrefix(patch, scope);
  if (!pre) return target;
  const m = /^(bands:|oct:)?(.*)$/.exec(target)!;
  return (m[1] ?? '') + (m[2].startsWith(pre) ? m[2].slice(pre.length) : m[2]);
}

function totalCost(p: Patch): number {
  return p.voices.reduce((s, _, k) => s + voiceCost(p, k), 0) + layerCost(p);
}

function modCheck(patch: Patch, slot: number, source: string, target: string, mode: Route['mode'] | undefined, compile: boolean): ModVerdict {
  const vp = patch.voices[slot];
  if (!vp) return no(`there is no voice patch ${slot}`);
  if (mode !== undefined && !MODES.includes(mode)) return no(`mode must be one of ${MODES.join(', ')}`);
  if (!isKnownSource(patch, slot, source)) return no(`there is no source ${source}`);
  const scope = scopeOf(source, slot);
  const t = localTarget(patch, scope, target);
  const list = scope === 'layer' ? patch.routes : vp.routes;
  const cap = scope === 'layer' ? CAPS.layerRoutes : CAPS.routes;
  if (list.length >= cap) return { ...no(`a ${scope === 'layer' ? 'layer' : 'voice patch'} has at most ${cap} routes`), scope, target: t };
  const id = nextRouteId(patch);
  const mods = scope === 'layer' ? [] : vp.mods;
  const ctx: RouteCheckContext = {};
  const build = (m: Route['mode']) => makeRoute(id, source, t, { mode: m }, mods);
  const why = (m: Route['mode']): string | null => {
    try {
      checkRoute(patch, build(m), scope, ctx);
      return null;
    } catch (e) {
      return message(e);
    }
  };
  const reasons = new Map(MODES.map((m) => [m, why(m)]));
  const allowedModes = MODES.filter((m) => reasons.get(m) === null);
  const chosen = mode ?? allowedModes[0] ?? (isVowelSource(source) ? 'pull' : 'add');
  const base = { scope, target: t, allowedModes, mode: chosen };
  const r = reasons.get(chosen);
  if (r !== null && r !== undefined) return { ...base, ok: false, reason: r };
  let next: Patch;
  try {
    next = withRoute(patch, build(chosen), scope);
    if (compile) patchBlob(next, 0);
  } catch (e) {
    return { ...base, ok: false, reason: message(e) };
  }
  return { ...base, ok: true, costDelta: totalCost(next) - totalCost(patch) };
}

/** May a route run from `source` into `target` (a value key, 'pitch', 'bands:<key>', 'oct:<key>';
 *  a voice key with or without its kit prefix) for voice patch `slot`? Checks: the source exists
 *  and fits its scope, the target exists and is in reach, the vowel only pulls a band shape, scale
 *  only on a gain, level or mix, pitch adds and is per voice, no envelope or LFO moves an envelope
 *  or LFO setting, no loop of routes moving each other's amounts, the route caps, and the compiler. */
export function canConnectMod(patch: Patch, slot: number, source: string, target: string, mode?: Route['mode']): ModVerdict {
  return modCheck(patch, slot, source, target, mode, true);
}

/** Every target key a route from `source` may reach in voice patch `slot`, with its scope and the
 *  modes it allows: values (local keys for a voice route, full keys for a layer route), 'pitch',
 *  band shapes ('bands:<key>') and, for a voice route, octave moves of log-scaled values. */
export function listCompatibleModTargets(patch: Patch, slot: number, source: string): { target: string; scope: Scope; allowedModes: Route['mode'][] }[] {
  const vp = patch.voices[slot];
  if (!vp || !isKnownSource(patch, slot, source)) return [];
  const scope = scopeOf(source, slot);
  const lay = layoutOf(patch);
  const pre = scope === 'layer' ? '' : kitPrefix(patch, scope);
  const [lo, hi] = scope === 'layer' ? [0, lay.keys.length] : lay.ranges[scope];
  const keys = lay.keys.slice(lo, hi);
  const local = (k: string) => (pre && k.startsWith(pre) ? k.slice(pre.length) : k);
  const cands: string[] = [];
  if (scope !== 'layer') cands.push('pitch');
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const band = /^(.*)\.0$/.exec(k);
    if (band && lay.index.has(`${band[1]}.15`)) cands.push(`bands:${local(band[1])}`);
    if (!isVowelSource(source)) {
      cands.push(local(k));
      if (scope !== 'layer' && ALL_DESCS[lay.descs[lo + i]]?.scale === 'log') cands.push(`oct:${local(k)}`);
    }
  }
  const list = scope === 'layer' ? patch.routes : vp.routes;
  const cap = scope === 'layer' ? CAPS.layerRoutes : CAPS.routes;
  if (list.length >= cap) return [];
  const ctx: RouteCheckContext = { lay };
  const id = nextRouteId(patch);
  const mods = scope === 'layer' ? [] : vp.mods;
  const out: { target: string; scope: Scope; allowedModes: Route['mode'][] }[] = [];
  for (const target of cands) {
    const allowedModes: Route['mode'][] = [];
    for (const m of MODES) {
      try {
        checkRoute(patch, makeRoute(id, source, target, { mode: m }, mods), scope, ctx);
        allowedModes.push(m);
      } catch { /* refused */ }
    }
    if (allowedModes.length) out.push({ target, scope, allowedModes });
  }
  return out;
}

// ---------- who owns a value

/** Who sets a value right now (docs/ui-v2 05 "Parameter Locks + Explicit Value-Ownership Symbols"). */
export type Ownership = 'stored' | 'morph' | 'auto' | 'override' | 'rec' | 'mod';
export const OWNERSHIP_ORDER: readonly Ownership[] = ['stored', 'morph', 'auto', 'override', 'rec', 'mod'];
export const OWNERSHIP_SYMBOL: Readonly<Record<Ownership, string>> = { stored: '◆', morph: '↔', auto: '≋', override: '✋', rec: '◉', mod: '∿' };
export const OWNERSHIP_LABEL: Readonly<Record<Ownership, string>> = {
  stored: 'stored in the state', morph: 'moved by the morph lane', auto: 'moved by an automation lane',
  override: 'held by a live override', rec: 'being recorded', mod: 'moved by a modulation route',
};

/** The ownership states active on value `key` (a value key of the layer's patch, or `macro1` to
 *  `macro8`) of layer `layerId` in section `sectionId`, in OWNERSHIP_ORDER: stored (the key exists),
 *  morph (the clip's morph lane moves between states that differ on it), auto (the clip has a lane
 *  for it), override (`liveOverride`: a hand on the knob), rec (`recording`), mod (a route moves it).
 *  [] when the layer has no such value. */
export function parameterOwnership(doc: Project, sectionId: string, layerId: string, key: string, recording = false, liveOverride = false): Ownership[] {
  const layer = doc.layers.find((l) => l.id === layerId);
  if (!layer) return [];
  const macro = /^macro([1-8])$/.exec(key);
  if (!macro && !layoutOf(layer.patch).index.has(key)) return [];
  const out = new Set<Ownership>(['stored']);
  const section = doc.sections.find((s) => s.id === sectionId);
  const clip: Clip | undefined = section && Object.prototype.hasOwnProperty.call(section.clips, layerId) ? section.clips[layerId] : undefined;
  if (clip) {
    const ids = [...new Set(clip.morph.map((m) => m.state))];
    const vals = ids
      .map((id) => layer.states.find((s) => s.id === id))
      .filter((s) => s !== undefined)
      .map((s) => (macro ? s.macros[Number(macro[1]) - 1] : s.values[key]))
      .filter((v): v is number => typeof v === 'number');
    if (vals.length > 1 && Math.max(...vals) - Math.min(...vals) > 1e-6) out.add('morph');
    if (clip.auto?.some((l) => l.target === key && l.points.length > 0)) out.add('auto');
  }
  if (liveOverride) out.add('override');
  if (recording) out.add('rec');
  if (!macro && routesInto(layer.patch, key).length > 0) out.add('mod');
  return OWNERSHIP_ORDER.filter((o) => out.has(o));
}
