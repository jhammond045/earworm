// Musical and vocal utilities for the hardware UI (docs/ui-v2/05-critique-and-revisions.md "Make
// the Human Voice the Physical Signature", "Parameter Locks"): vocal patch recipes, the MUTATE
// randomizer, LEARN RANGE, vowel freeze, and Elektron-style parameter locks. Everything here is
// built on the existing Patch and commands.ts: a recipe is a list of commands (one undo group when
// the caller runs them in Store.batch), the rest are pure helpers whose results go through the
// ordinary commands (setValues, setRoute, setLane). Nothing here changes the patch's binary form.

import { DESC_ID } from '../gen/modules';
import { M_VOWEL } from '../m1/protocol';
import { commands, type CommandArgs } from '../project/commands';
import { laneValue } from '../project/flex';
import { applyOps, type Op } from '../project/patch';
import { PPQ, type AutoLane, type Clip, type LanePoint, type LaneShape, type Project, type Section } from '../project/types';
import { isLayerSource, layoutOf, type Patch } from './patch';
import { allRoutes, kitPrefix, type RouteFields } from './routes';
import { toNorm } from './values';

// ---------- vocal recipes

export type RecipeStep =
  | { cmd: 'addRoute'; args: CommandArgs<'addRoute'> }
  | { cmd: 'setValues'; args: CommandArgs<'setValues'> };

/** A route a recipe adds. `target` is a voice-local key ('filter1.cutoff', 'bands:partials1.tone_bands')
 *  or a channel / layer LFO key; a layer source's route reaches the voice key of the chosen kit slot.
 *  `amount` is real (-1..1). */
export interface RecipeRoute { source: string; target: string; amount: number; fields?: RouteFields }
/** A value a recipe sets in the edited state, normalized 0..1, by the same kind of key. */
export interface RecipeValue { key: string; v: number }

export interface VocalRecipe {
  id: string;
  name: string;
  /** One line on what it does to the voice. */
  blurb: string;
  routes: readonly RecipeRoute[];
  values: readonly RecipeValue[];
}

const bands = 'bands:partials1.tone_bands';

export const VOCAL_RECIPES: readonly VocalRecipe[] = [
  {
    id: 'ghost-choir', name: 'Ghost Choir',
    blurb: 'Your vowels shape a breathy, drifting choir; singing softly opens a long reverb.',
    routes: [
      { source: 'voice.vowel', target: bands, amount: 0.9, fields: { mode: 'pull', riseMs: 40, fallMs: 120 } },
      { source: 'voice.vowel', target: 'bands:shaped_noise1.bands', amount: 0.6, fields: { mode: 'pull', riseMs: 40, fallMs: 120 } },
      { source: 'voice.breath', target: 'shaped_noise1.level', amount: 0.45, fields: { riseMs: 20, fallMs: 150 } },
      { source: 'layer.lfo1', target: 'filter1.cutoff', amount: 0.08 },
      { source: 'layer.volume', target: 'reverb1.mix', amount: -0.25, fields: { riseMs: 80, fallMs: 400 } },
    ],
    values: [
      { key: 'reverb1.size', v: 0.85 }, { key: 'reverb1.mix', v: 0.45 }, { key: 'reverb1.damp', v: 0.4 },
      { key: 'filter1.cutoff', v: 0.62 }, { key: 'partials1.jitter', v: 0.35 }, { key: 'layer.lfo1.rate', v: 0.15 },
    ],
  },
  {
    id: 'broken-radio', name: 'Broken Radio',
    blurb: 'A band-passed, crushed transmitter: hard consonants chew the bits, the tape wobbles at random.',
    routes: [
      { source: 'layer.hardness', target: 'crush1.bits', amount: -0.35 },
      { source: 'layer.lfo2', target: 'tape1.amount', amount: 0.25 },
      { source: 'voice.openness', target: 'filter1.cutoff', amount: 0.3, fields: { riseMs: 15, fallMs: 60 } },
      { source: 'voice.onset', target: 'click1.start', amount: 0.4 },
    ],
    values: [
      { key: 'filter1.morph', v: 0.5 }, { key: 'filter1.res', v: 0.62 }, { key: 'crush1.bits', v: 0.35 }, { key: 'crush1.rate', v: 0.45 },
      { key: 'tape1.amount', v: 0.55 }, { key: 'layer.lfo2.rate', v: 0.55 }, { key: 'layer.lfo2.wave', v: 0.8 },
    ],
  },
  {
    id: 'insect-mouth', name: 'Insect Mouth',
    blurb: 'Snappy vowel formants through comb and fold; every onset rings, hard sounds buzz.',
    routes: [
      { source: 'voice.vowel', target: bands, amount: 1, fields: { mode: 'pull', riseMs: 5, fallMs: 10 } },
      { source: 'voice.hardness', target: 'fold1.amount', amount: 0.5 },
      { source: 'voice.onset', target: 'comb1.amount', amount: 0.5, fields: { fallMs: 120 } },
      { source: 'layer.lfo1', target: 'partials1.f1_freq', amount: 0.3 },
      { source: 'voice.voicing', target: 'clang1.amount', amount: -0.4 },
    ],
    values: [
      { key: 'comb1.tune', v: 0.8 }, { key: 'comb1.decay', v: 0.35 }, { key: 'fold1.amount', v: 0.25 },
      { key: 'clang1.ratio', v: 0.7 }, { key: 'layer.lfo1.rate', v: 0.85 }, { key: 'layer.lfo1.wave', v: 0.8 },
    ],
  },
  {
    id: 'liquid-throat', name: 'Liquid Throat',
    blurb: 'Slow, glassy vowel glides; the mouth opens the filter and the formant follows your pitch.',
    routes: [
      { source: 'voice.vowel', target: bands, amount: 1, fields: { mode: 'pull', riseMs: 90, fallMs: 160 } },
      { source: 'voice.openness', target: 'filter1.cutoff', amount: 0.35, fields: { riseMs: 60, fallMs: 60 } },
      { source: 'voice.pitch', target: 'partials1.f1_freq', amount: 0.25 },
      { source: 'layer.lfo1', target: 'filter1.res', amount: 0.12 },
    ],
    values: [
      { key: 'filter1.res', v: 0.55 }, { key: 'filter1.morph', v: 0.2 }, { key: 'partials1.modal', v: 0.4 },
      { key: 'delay1.mix', v: 0.25 }, { key: 'delay1.feedback', v: 0.45 }, { key: 'layer.lfo1.rate', v: 0.25 },
    ],
  },
  {
    id: 'breathing-machine', name: 'Breathing Machine',
    blurb: 'Breath becomes the instrument: air drives noise and brightness while a slow pulse breathes the level.',
    routes: [
      { source: 'voice.breath', target: 'shaped_noise1.level', amount: 0.6, fields: { riseMs: 30, fallMs: 200 } },
      { source: 'voice.breath', target: 'filter1.cutoff', amount: 0.25 },
      { source: 'layer.lfo1', target: 'amp1.gain', amount: 0.3, fields: { mode: 'scale', polarity: 'down' } },
      { source: 'voice.voicing', target: 'partials1.level', amount: -0.3 },
    ],
    values: [
      { key: 'shaped_noise1.level', v: 0.4 }, { key: 'layer.lfo1.rate', v: 0.2 }, { key: 'tape1.amount', v: 0.3 }, { key: 'reverb1.mix', v: 0.3 },
    ],
  },
];

export interface RecipeTarget {
  layer: string;
  /** The state whose values change; the layer's first state when missing. */
  state?: string;
  /** The voice patch (kit slot) the voice routes and keys belong to. */
  slot?: number;
}

export interface RecipePlan {
  /** Commands that apply cleanly, in order: run them in one Store.batch for one undo step. */
  steps: RecipeStep[];
  /** Parts the layer cannot take (a module it lacks, a full route list), with the reason. */
  skipped: { what: string; reason: string }[];
  /** The document after the steps. */
  doc: Project;
  /** The steps' ops, in order. */
  ops: Op[];
}

/** The full key of `key` in `patch` for kit slot `slot` (a voice key gets the slot's prefix), or
 *  null when the patch has no such value. A 'bands:' key names its band shape. */
function fullKey(patch: Patch, slot: number, key: string): string | null {
  const m = /^(bands:)?(.*)$/.exec(key)!;
  const lay = layoutOf(patch);
  const probe = (k: string) => (m[1] ? `${k}.0` : k);
  const pre = kitPrefix(patch, slot);
  if (pre && lay.index.has(probe(pre + m[2]))) return (m[1] ?? '') + pre + m[2];
  return lay.index.has(probe(m[2])) ? key : null;
}

function freshRouteIds(patch: Patch, base: string, n: number): string[] {
  const used = new Set(allRoutes(patch).map((x) => x.route.id));
  const out: string[] = [];
  for (let i = 1; out.length < n; i++) if (!used.has(`${base}${i}`)) out.push(`${base}${i}`);
  return out;
}

/** The commands that put `recipe` on a layer: its routes (each checked by addRoute; a route whose
 *  target the patch lacks or that the engine refuses is skipped with its reason), then its values
 *  in the edited state (keys the patch lacks are skipped). Pure: returns the plan and the document
 *  it would make. */
export function planRecipe(doc: Project, recipe: VocalRecipe | string, at: RecipeTarget): RecipePlan {
  const rec = typeof recipe === 'string' ? VOCAL_RECIPES.find((r) => r.id === recipe) : recipe;
  if (!rec) throw new RangeError(`there is no recipe "${String(recipe)}"`);
  const layer = doc.layers.find((l) => l.id === at.layer) ?? (() => { throw new RangeError(`unknown layer id "${at.layer}"`); })();
  const slot = at.slot ?? 0;
  const state = at.state ?? layer.states[0]?.id;
  const steps: RecipeStep[] = [];
  const skipped: { what: string; reason: string }[] = [];
  const ops: Op[] = [];
  let working = doc;
  const run = (step: RecipeStep, what: string) => {
    try {
      const o = (commands[step.cmd] as (d: Project, a: unknown) => Op[])(working, step.args);
      if (!o.length) return;
      working = applyOps(working, o).doc;
      ops.push(...o);
      steps.push(step);
    } catch (e) {
      skipped.push({ what, reason: e instanceof Error ? e.message : String(e) });
    }
  };
  const ids = freshRouteIds(layer.patch, rec.id.replace(/[^a-z]/g, '').slice(0, 6) || 'rcp', rec.routes.length);
  rec.routes.forEach((r, n) => {
    const what = `${r.source} → ${r.target}`;
    const patch = working.layers.find((l) => l.id === at.layer)!.patch;
    // A voice route takes its local key (addRoute adds the slot); a layer route needs the full key.
    const target = isLayerSource(r.source) ? fullKey(patch, slot, r.target) : fullKey(patch, slot, r.target) && r.target;
    if (!target) {
      skipped.push({ what, reason: `the layer has no ${r.target.replace(/^bands:/, '')}` });
      return;
    }
    run({ cmd: 'addRoute', args: { layer: at.layer, slot, route: { ...r.fields, id: ids[n], source: r.source, target }, amount: r.amount } }, what);
  });
  if (state) {
    const patch = working.layers.find((l) => l.id === at.layer)!.patch;
    const values: Record<string, number> = {};
    for (const v of rec.values) {
      const k = fullKey(patch, slot, v.key);
      if (k) values[k] = Math.min(1, Math.max(0, v.v));
      else skipped.push({ what: v.key, reason: `the layer has no ${v.key}` });
    }
    if (Object.keys(values).length) run({ cmd: 'setValues', args: { layer: at.layer, state, values } }, 'values');
  }
  return { steps, skipped, doc: working, ops };
}

// ---------- MUTATE

/** A small seeded PRNG (mulberry32): the same seed gives the same mutation. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** How a parameter may move: the most it moves at intensity 1 (normalized) and its bounds. */
interface Rule { span: number; lo: number; hi: number }

/** The rule for a value by its module type and parameter, or null to leave it alone (structure-like
 *  settings, route amounts, pitch steps, the raw input, freeze). */
function ruleOf(type: string | undefined, param: string): Rule | null {
  const r = (span: number, lo = 0, hi = 1): Rule => ({ span, lo, hi });
  if (!type) return param === 'width' ? r(0.3) : null;
  switch (type) {
    case 'partials':
      if (param === 'octave') return null;
      if (param === 'fine') return r(0.1, 0.4, 0.6);
      if (param === 'level') return r(0.3, 0.15);
      if (param.startsWith('tone_bands')) return r(0.35);
      return r(0.5);
    case 'osc':
      if (param === 'octave' || param === 'semi') return null;
      if (param === 'fine') return r(0.1, 0.4, 0.6);
      if (param === 'level') return r(0.3, 0.15);
      if (param === 'pm') return r(0.4, 0, 0.6);
      return r(0.5);
    case 'noise': case 'sampler':
      if (param === 'level') return r(0.3, 0.05);
      if (param === 'colour' || param === 'start' || param === 'loop_start' || param === 'loop_len') return r(0.4);
      if (param === 'fine') return r(0.1, 0.4, 0.6);
      return null;
    case 'click': return r(0.5);
    case 'filter':
      if (param === 'cutoff') return r(0.5, 0.15, 1);
      if (param === 'res') return r(0.5, 0, 0.85);
      return r(0.5);
    // Never mute the voice: an amp keeps at least half its neutral gain.
    case 'amp': return r(0.3, 0.25, 0.85);
    case 'fold': case 'clang': return r(0.6);
    case 'comb':
      if (param === 'decay') return r(0.5, 0, 0.85);
      return r(0.6);
    case 'env':
      if (param === 'mode') return null;
      if (param === 'sustain') return r(0.4, 0.1);
      return r(0.4);
    case 'lfo':
      if (param === 'level') return r(0.3, 0.2);
      return r(0.5);
    case 'shaped_noise':
      if (param === 'level') return r(0.3);
      return r(0.35);
    case 'grains':
      if (param === 'level') return r(0.3);
      return r(0.5);
    case 'crush': return r(0.4, 0.15);
    case 'tape': return r(0.5, 0, 0.9);
    case 'cfilter': return param.includes('cutoff') ? r(0.5, 0.15) : param.includes('res') ? r(0.5, 0, 0.85) : r(0.5);
    case 'delay':
      if (param === 'feedback') return r(0.4, 0, 0.85);
      if (param === 'mix') return r(0.4, 0, 0.8);
      return r(0.5);
    case 'reverb':
      if (param === 'freeze') return null;
      if (param === 'mix') return r(0.4, 0, 0.8);
      return r(0.5);
    default: return null;
  }
}

/** Every module, envelope, LFO, layer source and channel effect id of a patch with its type. */
function typesOf(patch: Patch): Map<string, string> {
  const m = new Map<string, string>();
  for (const v of patch.voices) {
    for (const x of v.modules) m.set(x.id, x.type);
    for (const x of v.mods) m.set(x.id, x.type);
  }
  for (const x of patch.layerSources) m.set(x.id, x.type);
  for (const x of patch.channel) m.set(x.id, x.type);
  for (const x of patch.lfos) m.set(x.id, x.type);
  return m;
}

/** MUTATE: `values` (normalized, by key) moved at random by `intensity01` (0 leaves them; 0.05 a
 *  nudge; 1 wild), the same for the same `seed`. Only tone, filter, fold, comb, clang, envelope,
 *  LFO, noise, grain and effect settings move, within bounds that keep the sound alive (the amp
 *  never drops below half its neutral gain, fine tune stays within about ±20 cents of centre, the
 *  filter never closes, feedback never runs away, reverb freeze stays as it is). Route amounts,
 *  pitch steps and the raw input never move. Keys the patch lacks are kept unchanged. */
export function mutateStateValues(patch: Patch, values: Record<string, number>, intensity01: number, seed = 0x9e3779b9): Record<string, number> {
  const k = Math.min(1, Math.max(0, Number.isFinite(intensity01) ? intensity01 : 0));
  const out = { ...values };
  if (k === 0) return out;
  const rnd = seededRandom(seed);
  const types = typesOf(patch);
  const lay = layoutOf(patch);
  const chance = 0.25 + 0.75 * k;
  lay.keys.forEach((key, i) => {
    const local = key.replace(/^k\d+\./, '');
    const dot = local.indexOf('.');
    // Layer LFO ids carry a dot of their own (layer.lfo1.rate).
    const id = local.startsWith('layer.') ? local.split('.').slice(0, 2).join('.') : dot < 0 ? local : local.slice(0, dot);
    const param = local.slice(id.length + 1);
    const rule = ruleOf(types.get(id), id === local ? local : param);
    // Two draws per key whatever happens, so one key's rule never shifts another's dice.
    const a = rnd(), b = rnd();
    if (!rule || a > chance) return;
    const cur = values[key] ?? lay.init[i];
    const next = cur + (b * 2 - 1) * rule.span * k;
    // A value already outside its bounds is never pushed further out.
    const lo = Math.min(rule.lo, cur), hi = Math.max(rule.hi, cur);
    out[key] = Math.min(hi, Math.max(lo, Math.min(1, Math.max(0, next))));
  });
  return out;
}

// ---------- LEARN RANGE

/** LEARN RANGE on a sung route: push the source while the singer goes soft to loud (or low to high),
 *  then finish for the route's inLo..inHi: the 5th to 95th percentile, widened by `headroom` (a part
 *  of the span on each side). */
export class RangeLearner {
  private samples: number[] = [];
  private seen = 0;
  private rnd = seededRandom(1);
  /** At most `cap` samples are kept (a fair reservoir of the whole take past that). */
  constructor(readonly cap = 8192, readonly minSamples = 16) {}

  get count(): number { return this.samples.length; }

  push(v: number): void {
    if (!Number.isFinite(v)) return;
    this.seen++;
    if (this.samples.length < this.cap) {
      this.samples.push(v);
      return;
    }
    const j = Math.floor(this.rnd() * this.seen);
    if (j < this.cap) this.samples[j] = v;
  }

  reset(): void {
    this.samples = [];
    this.seen = 0;
    this.rnd = seededRandom(1);
  }

  /** The learned range, or null with too few samples or no spread (the singer held still). */
  finish(headroom = 0.05): { inLo: number; inHi: number } | null {
    if (this.samples.length < this.minSamples) return null;
    const s = [...this.samples].sort((x, y) => x - y);
    const at = (q: number) => {
      const x = q * (s.length - 1), i = Math.floor(x), f = x - i;
      return i + 1 < s.length ? s[i] + (s[i + 1] - s[i]) * f : s[i];
    };
    const lo = at(0.05), hi = at(0.95);
    const span = hi - lo;
    if (!(span > 1e-6 * Math.max(1, Math.abs(lo), Math.abs(hi)))) return null;
    const h = Math.max(0, headroom) * span;
    return { inLo: lo - h, inHi: hi + h };
  }
}

// ---------- vowel freeze

export const N_BANDS = 16;
/** The band shape's range, dB (tone_bands and noise bands). */
const BAND_DB = 30;

/** The live 16-band vowel shape (dB) from a meter block (M_VOWEL). Missing bands read 0 dB. */
export function captureVowelBands(meterBlock: ArrayLike<number>, offset = M_VOWEL): number[] {
  return Array.from({ length: N_BANDS }, (_, i) => {
    const v = meterBlock[offset + i];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  });
}

/** A band shape relative to its own mean, so a freeze keeps the vowel and not the loudness. */
function centred(db: ArrayLike<number>): number[] {
  const xs = Array.from({ length: N_BANDS }, (_, i) => (Number.isFinite(db[i]) ? db[i] : 0));
  const mean = xs.reduce((s, x) => s + x, 0) / N_BANDS;
  return xs.map((x) => x - mean);
}

/** Two band shapes (dB) blended: 0 is all `a`, 1 all `b`. */
export function morphVowelBands(a: ArrayLike<number>, b: ArrayLike<number>, mix: number): number[] {
  const m = Math.min(1, Math.max(0, Number.isFinite(mix) ? mix : 0));
  const ca = centred(a), cb = centred(b);
  return ca.map((x, i) => x + (cb[i] - x) * m);
}

/** Values that set band shape `moduleId` (`partials1` → `partials1.tone_bands.0..15`; a shaped
 *  noise bank → its `bands.0..15`; a kit prefix may lead) to a frozen vowel: one shape (dB), or a
 *  pair [Freeze A, Freeze B] blended by `mix`. Normalized, centred on the shape's mean. */
export function vowelBandValues(moduleId: string, bandsDb: ArrayLike<number> | readonly [ArrayLike<number>, ArrayLike<number>], mix = 0): Record<string, number> {
  const pair = typeof bandsDb[0] === 'object' && bandsDb[0] !== null;
  const db = pair
    ? morphVowelBands((bandsDb as readonly [ArrayLike<number>, ArrayLike<number>])[0], (bandsDb as readonly [ArrayLike<number>, ArrayLike<number>])[1], mix)
    : centred(bandsDb as ArrayLike<number>);
  const param = /(^|\.)shaped_noise\d+$/.test(moduleId) ? 'bands' : 'tone_bands';
  const desc = DESC_ID[`${param === 'bands' ? 'noise_bands' : 'tone_bands'}.0`];
  const out: Record<string, number> = {};
  db.forEach((x, i) => {
    const v = Math.max(-BAND_DB, Math.min(BAND_DB, x));
    out[`${moduleId}.${param}.${i}`] = desc !== undefined ? toNorm(desc + i, v) : (v + BAND_DB) / (2 * BAND_DB);
  });
  return out;
}

// ---------- parameter locks

/** A step's span in section units: [start, end). */
function stepSpan(len: number, grid: boolean, step: number, total: number): [number, number] {
  const r = (x: number) => (grid ? Math.round(x) : x);
  return [r((len * step) / total), r((len * (step + 1)) / total)];
}

/** An Elektron-style parameter lock compiled into an automation lane (for setLane): `target` holds
 *  `lockedValue` for step `stepIndex` of `totalSteps` across the clip's loop (the section's length
 *  without a clip), then goes back to what it was: the lane's own value there, or `baseValue` when
 *  the lane is new. Points of the lane inside the step give way to the lock; every other point
 *  stays, and the curve before the step is held so it does not glide into the lock. Values are in
 *  the lane's units. */
export function compileParamLock(clip: Clip | null | undefined, section: Section, stepIndex: number, totalSteps: number, target: string,
  lockedValue: number, baseValue: number): LanePoint[] {
  if (!Number.isInteger(totalSteps) || totalSteps < 1) throw new RangeError('steps must be a whole number of at least 1');
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= totalSteps) throw new RangeError(`step must be a whole number from 0 to ${totalSteps - 1}`);
  if (!Number.isFinite(lockedValue) || !Number.isFinite(baseValue)) throw new RangeError('a lock needs finite values');
  const grid = section.feel === 'grid';
  const len = clip ? clip.loopLen : grid ? section.beats * PPQ : section.seconds;
  const [t0, t1] = stepSpan(len, grid, stepIndex, totalSteps);
  const old: AutoLane | undefined = clip?.auto?.find((l) => l.target === target);
  const pts = (old?.points ?? []).filter((p) => p.t < len).slice().sort((a, b) => a.t - b.t);
  const lane: AutoLane = { target, points: pts };
  const was = (t: number) => (pts.length ? laneValue(lane, len, t) ?? baseValue : baseValue);
  /** The shape of the segment that covers `t` in the old lane. */
  const shapeAt = (t: number): LaneShape => {
    let s: LaneShape = 'step';
    for (const p of pts) if (p.t <= t) s = p.shape;
    return s;
  };
  const out: LanePoint[] = pts.filter((p) => p.t < t0 || p.t >= t1);
  const before = out.filter((p) => p.t < t0);
  const prev = before[before.length - 1];
  if (t0 > 0) {
    if (!prev) {
      // Before the first point a lane holds that point's value: keep what played there.
      out.push({ t: 0, v: was(0), shape: 'step' });
    } else if (prev.shape !== 'step') {
      // Hold the old curve just before the lock instead of gliding into it.
      const hold = grid ? t0 - 1 : t0 - Math.min((t1 - t0) * 0.01, 1e-3);
      if (hold > prev.t) out.push({ t: hold, v: was(hold), shape: 'step' });
      else out[out.indexOf(prev)] = { ...prev, shape: 'step' };
    }
  }
  out.push({ t: t0, v: lockedValue, shape: 'step' });
  if (t1 < len && !out.some((p) => p.t === t1)) out.push({ t: t1, v: was(t1), shape: shapeAt(t1) });
  return out.sort((a, b) => a.t - b.t);
}
