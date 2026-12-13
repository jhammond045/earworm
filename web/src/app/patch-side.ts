// Side 2: the Pulsar-23-inspired modular Patch faceplate (docs/ui-v2/03-patch-panel-spec.md,
// 05-critique-and-revisions.md, wireframes.html).
//
// Patch is not a second synth. Every knob, jack, cable and pad here reads and writes the same
// Layer.patch, State.values, State.macros and Layer fields as Main and Perform, through
// commands.ts, and every "may this connect?" question goes to the Routing Capability API
// (synth/capability.ts) so jack highlighting and refusals say exactly what the commands would.
//
// Layout: a utility bezel on top, then four fixed zones: A (left) sung CV, note/perf and macros;
// B (centre top) the voice audio graph with a permanent VOICE OUT bus; C (centre bottom) the
// modulators and layer sources; D (right) the channel FX and the hero OUTPUT / BLEND bay. An SVG
// overlay draws the cables; a temporary Shaper drawer edits the clicked CV route. In a half-width
// pane (setCompact) one bank shows at a time (VOICE+OUT | SUNG CV | MODS | FX+MIX) under a
// persistent signal strip that always carries the VOICE OUT and PITCH CV sockets.
//
// Stable DOM: render() rebuilds only when the patch structure, slot, bank or scope changes, and
// never while a knob, curve, band stroke or cable is in the hand; everything else (values, rings,
// badges, ownership, patched jacks, cost, LEDs) is updated in place. frame() touches attributes only.
//
// Colour is never alone: audio = amber + solid cable + circle jack; CV = cyan + dashed cable +
// diamond jack; audio-rate PM = violet + double-line cable + concentric jack; the 16-band vowel bus
// and band-shape inputs are striped multi-contact sockets. Refusals start with "!".

import { ALL_DESCS } from '../gen/modules';
import { M_LAYER_PEAK, M_LISTEN, M_LIVE, M_ROUTES, M_STORED } from '../m1/protocol';
import type { App } from '../m3/app';
import { commands } from '../project/commands';
import { applyOps } from '../project/patch';
import type { Layer, Project } from '../project/types';
import { VOICE_OUT, canConnectAudio, canConnectMod, detectAudibleModules, listCompatibleModTargets } from '../synth/capability';
import { classicPatch } from '../synth/classic';
import { CAPS, SOURCE_TYPES, isLayerSource, layerBudget, layerCost, layoutOf, maxVoiceCost, moduleKeys, runOrder, voiceCount,
  type ChannelFxType, type Layout, type Patch, type Port, type Route, type VoiceModuleType } from '../synth/patch';
import { RangeLearner, VOCAL_RECIPES, captureVowelBands, mutateStateValues, planRecipe, vowelBandValues } from '../synth/recipes';
import { SHAPER_FIELDS, allRoutes, amountKey, amountNorm, checkRoute, findRoute, kitPrefix, routesInto, type RouteFields, type Scope } from '../synth/routes';
import { toNorm, toReal } from '../synth/values';
import { HardwareKnob, type KnobSize } from '../ui/knob';
import { MiniScope, SpectralBars } from '../ui/scope';
import { curveAt, keyLabel, layerFeature, moduleLabel, noteName, sourceName } from './synth-ui';

// =============================================================================================
// Pure helpers (exported for tests)
// =============================================================================================

export type CableKind = 'audio' | 'pm' | 'cv';
export type CableMode = 'signal' | 'focus' | 'all' | 'audio' | 'cv' | 'hide';
export const CABLE_MODES: readonly CableMode[] = ['signal', 'focus', 'all', 'audio', 'cv', 'hide'];
export type CompactBank = 'voice' | 'cv' | 'mods' | 'fx';
export const COMPACT_BANKS: readonly { id: CompactBank; label: string }[] = [
  { id: 'voice', label: 'VOICE+OUT' }, { id: 'cv', label: 'SUNG CV' }, { id: 'mods', label: 'MODS' }, { id: 'fx', label: 'FX+MIX' },
];

export interface Pt { x: number; y: number }

/** How far a cable of chord length `dist` (px) hangs below its chord at the middle (spec 03 §1). */
export function catenaryDroop(dist: number): number {
  return Math.min(70, 18 + Math.max(0, Number.isFinite(dist) ? dist : 0) * 0.16);
}

/** The quadratic control point that makes a cable from `a` to `b` sag `catenaryDroop × gravity`
 *  below its chord midpoint (a quadratic's middle sits halfway between that midpoint and its
 *  control point, so the control point hangs at twice the sag). */
export function catenaryControl(a: Pt, b: Pt, gravity = 1): Pt {
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const sag = catenaryDroop(dist) * Math.max(0, Number.isFinite(gravity) ? gravity : 1);
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 + 2 * sag };
}

const r2 = (n: number): string => (Math.round(n * 100) / 100).toString();

/** SVG path of a draped patch cable from `a` to `b`. '' when a coordinate is not a number. */
export function computeCatenaryPath(a: Pt, b: Pt, gravity = 1): string {
  if (![a.x, a.y, b.x, b.y].every(Number.isFinite)) return '';
  const c = catenaryControl(a, b, gravity);
  return `M${r2(a.x)} ${r2(a.y)}Q${r2(c.x)} ${r2(c.y)} ${r2(b.x)} ${r2(b.y)}`;
}

/** A cable as the overlay knows it: its kind, its two jack ids and the modules at its ends. */
export interface CableSpec {
  id: string;
  kind: CableKind;
  /** Jack ids: the output it leaves and the input it enters. */
  from: string;
  to: string;
  /** Module ids at either end, for SIGNAL and FOCUS. */
  modules: readonly string[];
  /** Macro and beat hit-shape routes: collapsed unless MACROS is on (or a jack peeks them). */
  collapsed?: boolean;
}

export interface CableFilter {
  mode: CableMode;
  /** The selected or hovered module. */
  focus?: string | null;
  showMacros?: boolean;
  /** A jack held down: every cable on it shows, whatever the mode. */
  peek?: string | null;
  /** The selected cable always shows. */
  selected?: string | null;
}

/** The cables a mode shows (spec 03 §4). SIGNAL: audio and PM, plus CV on the focused module.
 *  FOCUS: only the focused module's cables. ALL, AUDIO (audio + PM), CV, HIDE. Collapsed (macro,
 *  hit-shape) cables show only with MACROS on, in a mode that shows CV. A peeked jack's cables and
 *  the selected cable always show. Order is kept. */
export function filterVisibleCables<T extends CableSpec>(cables: readonly T[], f: CableFilter): T[] {
  const focus = f.focus ?? null;
  const touches = (c: CableSpec) => focus !== null && c.modules.includes(focus);
  return cables.filter((c) => {
    if (f.selected && c.id === f.selected) return true;
    if (f.peek && (c.from === f.peek || c.to === f.peek)) return true;
    if (c.collapsed) return !!f.showMacros && f.mode !== 'hide' && f.mode !== 'audio' && (f.mode !== 'focus' || touches(c));
    switch (f.mode) {
      case 'hide': return false;
      case 'all': return true;
      case 'audio': return c.kind !== 'cv';
      case 'cv': return c.kind === 'cv';
      case 'focus': return touches(c);
      case 'signal':
      default: return c.kind !== 'cv' || touches(c);
    }
  });
}

const VOICE_TYPES = new Set(['partials', 'osc', 'noise', 'sampler', 'click', 'filter', 'amp', 'fold', 'clang', 'comb']);
const MOD_TYPES = new Set(['env', 'lfo', 'shaped_noise', 'grains']);
const FX_TYPES = new Set(['crush', 'tape', 'cfilter', 'delay', 'reverb', 'input']);

/** The compact bank that holds a module, value key, jack id or source (`filter1`,
 *  `k2.filter1.cutoff`, `mod:bands:partials1.tone_bands`, `src:voice.pitch`, `macro3`, `@out`). */
export function compactBankForModule(id: string): CompactBank {
  const s = id.trim().replace(/^(in|out|pm|mod|src):/, '').replace(/^(bands|oct):/, '').replace(/^k[1-4*]\./, '');
  if (s === '@out' || s === 'pitch' || s === 'voicing' || s.startsWith('voicing.')) return 'voice';
  if (/^layer\.lfo[12](\.|$)/.test(s)) return 'mods';
  if (/^(voice|layer|note)\./.test(s) || /^macro[1-8]$/.test(s) || /^(wheel|bend|pressure|sung|perf|macros)$/.test(s)) return 'cv';
  if (/^(width|output|level|pan|mute)$/.test(s)) return 'fx';
  const t = /^([a-z_]+?)\d+(\.|$)/.exec(s)?.[1] ?? s.split('.')[0];
  if (MOD_TYPES.has(t)) return 'mods';
  if (FX_TYPES.has(t)) return 'fx';
  if (t === 'route') return 'cv';
  if (VOICE_TYPES.has(t)) return 'voice';
  return 'voice';
}

export interface BypassToggle {
  /** The route amount to store (real, -1..1). */
  amount: number;
  /** What to remember for the next toggle (null: nothing). */
  remembered: number | null;
  /** The route is bypassed after the toggle. */
  bypassed: boolean;
  /** False when there was nothing to do (an amount of 0 and nothing remembered). */
  changed: boolean;
}

const BYPASS_EPS = 1e-6;

/** Is a route bypassed: its amount is 0 and a prior amount is remembered. */
export function isRouteBypassed(amount: number, remembered: number | null | undefined): boolean {
  return remembered !== null && remembered !== undefined && Number.isFinite(remembered) && Math.abs(amount) < BYPASS_EPS;
}

/** Route BYPASS: a live route goes to 0 and its amount is remembered; a bypassed route gets its
 *  remembered amount back. A remembered amount is forgotten when the hand has moved the amount
 *  since (that route is live again, and bypassing remembers the new amount). */
export function computeRouteBypassToggle(amount: number, remembered: number | null | undefined): BypassToggle {
  const cur = Number.isFinite(amount) ? amount : 0;
  if (isRouteBypassed(cur, remembered)) return { amount: remembered as number, remembered: null, bypassed: false, changed: true };
  if (Math.abs(cur) < BYPASS_EPS) return { amount: cur, remembered: null, bypassed: false, changed: false };
  return { amount: 0, remembered: cur, bypassed: true, changed: true };
}

/** Spatial memory (spec 03 "Signal Flow, Spatial Memory"): modules keep the faceplate slot they
 *  had; a removed module leaves its slot vacant; a new one takes the lowest vacant slot. With no
 *  memory (or after TIDY) modules pack in the order given (signal order). */
export function assignSpatialSlots(prev: ReadonlyMap<string, number> | null | undefined, ids: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  const used = new Set<number>();
  for (const id of ids) {
    const s = prev?.get(id);
    if (s !== undefined && Number.isInteger(s) && s >= 0 && !used.has(s) && !out.has(id)) {
      out.set(id, s);
      used.add(s);
    }
  }
  let next = 0;
  for (const id of ids) {
    if (out.has(id)) continue;
    while (used.has(next)) next++;
    out.set(id, next);
    used.add(next);
  }
  return out;
}

/** Faceplate columns for `n` compartments: two rows, between 2 and 6 columns (fewer for 1–2). */
export function gridColumns(n: number, max = 6): number {
  if (n <= 2) return Math.max(1, n);
  return Math.min(max, Math.max(2, Math.ceil(n / 2)));
}

/** The M_ROUTES meter slot of route `index` of `scope`. */
export const routeMeterSlot = (scope: Scope, index: number): number => (scope === 'layer' ? 192 + index : scope * 48 + index);

// =============================================================================================
// Labels and readouts
// =============================================================================================

const WAVES = ['sine', 'triangle', 'saw', 'square', 'random steps', 'drift'];
const ENV_MODES = ['ADSR', 'decay', 'one-shot'];

function readout(desc: number, norm: number): string {
  const d = ALL_DESCS[desc];
  if (!d) return norm.toFixed(2);
  const r = toReal(desc, norm);
  if (d.id === 'lfo.wave') return WAVES[Math.round(r * 5)] ?? String(r);
  if (d.id === 'env.mode') return ENV_MODES[Math.round(r)] ?? String(r);
  if (d.id === 'osc.wave') {
    const x = r * 3, k = Math.round(x);
    const names = ['sine', 'triangle', 'saw', 'square'];
    return Math.abs(x - k) < 0.03 ? names[k] : `${names[Math.floor(x)]}–${names[Math.ceil(x)]}`;
  }
  if (d.id === 'noise.colour') return r < 0.03 ? 'white' : Math.abs(r - 0.5) < 0.03 ? 'pink' : r > 0.97 ? 'brown' : r.toFixed(2);
  if (d.id === 'sampler.loop') return r >= 0.5 ? 'on' : 'off';
  const a = Math.abs(r);
  const n = a >= 100 ? r.toFixed(0) : a >= 10 ? r.toFixed(1) : a >= 1 ? r.toFixed(2) : r.toFixed(3);
  return d.unit ? `${n} ${d.unit}` : n;
}

const SHORT: Record<string, string> = {
  cutoff: 'CUTOFF', res: 'RES', morph: 'MORPH', track: 'TRACK', level: 'LVL', tilt: 'TILT', oddeven: 'O/E', damp: 'DAMP',
  stretch: 'STRCH', jitter: 'JITR', modal: 'MODAL', f1_freq: 'F1 HZ', f1_gain: 'F1 DB', f2_freq: 'F2 HZ', f2_gain: 'F2 DB',
  octave: 'OCT', fine: 'FINE', wave: 'WAVE', pw: 'PW', semi: 'SEMI', pm: 'PM', colour: 'COLR', start: 'STRT', loop: 'LOOP',
  loop_start: 'L.STR', loop_len: 'L.LEN', follow: 'FOLW', end: 'END', gain: 'GAIN', amount: 'AMT', bias: 'BIAS', ratio: 'RATIO',
  tune: 'TUNE', decay: 'DEC', mode: 'MODE', attack: 'ATK', hold: 'HOLD', sustain: 'SUS', release: 'REL', rate: 'RATE',
  size: 'SIZE', density: 'DENS', pos: 'POS', spray: 'SPRAY', scatter: 'SCAT', bits: 'BITS', feedback: 'FDBK', shift: 'SHIFT',
  mix: 'MIX', freeze: 'FRZ', trim: 'TRIM', depth: 'DEPTH',
};
const shortParam = (key: string): string => {
  const p = key.slice(key.lastIndexOf('.') + 1);
  return SHORT[p] ?? p.toUpperCase().slice(0, 6);
};
const pillLabel = (id: string): string => moduleLabel(id).toUpperCase();

/** What each module shows on its face (size tier per knob); the rest go behind [ MORE ]. */
const FACE: Record<string, [string, KnobSize][]> = {
  partials: [['level', 'std'], ['tilt', 'std'], ['oddeven', 'trim'], ['damp', 'trim']],
  osc: [['wave', 'std'], ['pw', 'trim'], ['level', 'trim']],
  noise: [['level', 'std'], ['colour', 'trim']],
  sampler: [['level', 'std'], ['start', 'trim'], ['follow', 'trim']],
  click: [['start', 'std'], ['end', 'trim'], ['colour', 'trim']],
  filter: [['cutoff', 'hero'], ['res', 'std'], ['morph', 'trim']],
  amp: [['gain', 'std']],
  fold: [['amount', 'std'], ['bias', 'trim']],
  clang: [['amount', 'std'], ['ratio', 'trim']],
  comb: [['amount', 'std'], ['tune', 'trim'], ['decay', 'trim']],
  env: [['attack', 'trim'], ['decay', 'trim'], ['sustain', 'trim'], ['release', 'trim']],
  lfo: [['rate', 'trim'], ['wave', 'trim'], ['level', 'trim']],
  shaped_noise: [['level', 'std']],
  grains: [['level', 'std'], ['size', 'trim'], ['density', 'trim']],
  crush: [['bits', 'trim'], ['rate', 'trim']],
  tape: [['amount', 'trim']],
  cfilter: [['cutoff', 'trim'], ['res', 'trim'], ['morph', 'trim']],
  delay: [['time', 'trim'], ['feedback', 'trim'], ['mix', 'trim']],
  reverb: [['size', 'trim'], ['damp', 'trim'], ['mix', 'trim']],
  input: [],
};
/** Params never shown as knobs (a selector or a band strip shows them). */
const NOT_KNOBS: Record<string, string[]> = { env: ['mode'], partials: ['tone_bands'], shaped_noise: ['bands'], input: ['mix', 'trim'] };

/** How many knobs (in order) sit wholly inside a card whose knob area is `limit` tall: `bottoms` are their bottom
 *  edges from the area's top. Returns 0 when not even the first knob fits cleanly (so [ MORE ] takes over). */
export function visibleKnobCount(bottoms: readonly number[], limit: number): number {
  let n = 0;
  while (n < bottoms.length && bottoms[n] <= limit + 1) n++;
  return n;
}

/** After a cold wake: is anyone still holding the C4 note (HOLD on, or TRIG down)? */
export function noteStillWanted(holding: boolean, trigDown: boolean): boolean {
  return holding || trigDown;
}

/** The params behind a module's [ MORE ] popover. */
function moreParams(type: string): string[] {
  const face = new Set((FACE[type] ?? []).map(([p]) => p));
  const skip = new Set(NOT_KNOBS[type] ?? []);
  return moduleKeys('x', type).map((k) => k.local.slice(2)).filter((p) => !p.includes('.') && !face.has(p) && !skip.has(p));
}

const SUNG = ['pitch', 'volume', 'intensity', 'openness', 'breath', 'hardness', 'onset', 'voicing'] as const;
const SUNG_SHORT: Record<string, string> = { pitch: 'PITCH', volume: 'VOL', intensity: 'INTENS', openness: 'OPEN', breath: 'BREATH', hardness: 'HARD', onset: 'ONSET', voicing: 'VOICING' };
const PERF: [string, string][] = [['note.pitch', 'N.PT'], ['note.velocity', 'VEL'], ['note.hardness', 'HARD'], ['wheel', 'WHL'], ['bend', 'BEND'], ['pressure', 'PRS']];
const HIT_SHAPE: [string, string][] = [['note.attack', 'ATK'], ['note.burst', 'BURST'], ['note.bend', 'H.BEND'], ['note.hold', 'HOLD'], ['note.vowel', 'VOWEL'], ['note.tone', 'TONE'], ['note.endClick', 'END CLK']];
const HIT_SET = new Set(HIT_SHAPE.map(([s]) => s));
const KIT_NAMES = ['KICK', 'SNARE', 'HAT', 'OPEN'];
const C4 = 4800;
const MODULE_MENU: Record<VoiceModuleType, string> = {
  partials: 'PARTIAL BANK', osc: 'OSCILLATOR', noise: 'NOISE', sampler: 'SAMPLER', click: 'CLICK',
  filter: 'FILTER', amp: 'AMP', fold: 'WAVEFOLDER', clang: 'CLANG', comb: 'COMB',
};
const FX_MENU: Record<ChannelFxType, string> = { crush: 'BITCRUSH', tape: 'TAPE', cfilter: 'CHANNEL FILTER', delay: 'DELAY', reverb: 'REVERB', input: 'VOICE BLEND (RAW INPUT)' };

let budgetCache = 0;
const layerBudgetNow = (): number => budgetCache || (budgetCache = layerBudget([classicPatch('melody'), classicPatch('beat')]));

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^patch: /, '');
const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const featureOf = (source: string): string | null => {
  const m = /^(voice|layer)\.(\w+)$/.exec(source);
  return m && m[2] !== 'vowel' && /^(pitch|volume|openness|breath|hardness|onset|voicing|intensity)$/.test(m[2]) ? m[2] : null;
};
/** The other scope's socket for a sung feature (the VOX | LAY switch shows one set of jacks). */
const sungAlias = (jack: string): string | null => {
  const m = /^src:(voice|layer)\.(\w+)$/.exec(jack);
  if (!m || /^lfo[12]$/.test(m[2])) return null;
  return `src:${m[1] === 'voice' ? 'layer' : 'voice'}.${m[2]}`;
};

// =============================================================================================
// DOM helpers and the faceplate's own layout sheet
// =============================================================================================

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

function button(cls: string, text: string, title?: string, onClick?: (e: MouseEvent) => void): HTMLButtonElement {
  const b = h('button', cls, text);
  b.type = 'button';
  if (title) {
    b.title = title;
    b.setAttribute('aria-label', title);
  }
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const k of Object.keys(attrs)) el.setAttribute(k, String(attrs[k]));
  return el;
}

const STYLE_ID = 'patch-side-style';
const STYLE = `
.ps-root{position:relative;display:grid;grid-template-rows:auto minmax(0,1fr);width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--hw-bg);color:var(--hw-ink);font:700 var(--hw-fs,11px)/1.15 var(--hw-mono,monospace)}
.ps-bezel{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;height:auto;min-height:30px;padding:3px 8px;border-bottom:1px solid var(--hw-etch);background:var(--hw-panel);overflow:visible;white-space:nowrap}
.ps-bezel>.ps-grow{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.ps-bezel .hw-btn,.ps-bezel .seg-mini>button{padding:0 7px}
.ps-grow{margin-left:auto}
.ps-sep{flex:none;align-self:stretch;width:1px;margin:4px 2px;background:var(--hw-etch)}
.ps-cost{display:inline-flex;align-items:center;gap:5px;flex:none;color:var(--hw-amber-hi)}
.ps-cost-bar{display:inline-flex;width:52px;height:8px;overflow:hidden;border:1px solid var(--hw-line-2);border-radius:2px;background:var(--hw-well)}
.ps-cost-bar>i{display:block;height:100%;background:var(--hw-amber)}
.ps-cost.over .ps-cost-bar>i{background:repeating-linear-gradient(135deg,var(--hw-coral) 0 2px,var(--hw-coral-hi) 2px 4px)}
.ps-board{position:relative;display:grid;grid-template-columns:minmax(168px,19%) minmax(0,1fr) minmax(196px,23%);gap:8px;min-width:0;min-height:0;padding:8px 8px 14px;overflow:hidden}
.ps-zones{display:contents}
.ps-col{display:flex;flex-direction:column;gap:14px;min-width:0;min-height:0}
.ps-center{display:grid;grid-template-rows:minmax(0,58fr) minmax(0,42fr);gap:14px;min-width:0;min-height:0}
.ps-grid{display:grid;grid-template-columns:repeat(var(--cols,4),minmax(0,1fr));grid-auto-rows:minmax(0,1fr);gap:14px 6px;min-width:0;min-height:0}
.ps-board.is-compact{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);gap:8px}
.ps-bank{display:grid;gap:14px 6px;min-width:0;min-height:0}
.ps-bank.cv{grid-template-columns:1.4fr 1fr 1fr}
.ps-bank.fx{grid-template-columns:minmax(0,1.3fr) minmax(0,1fr)}
.ps-strip{display:flex;align-items:center;gap:8px;min-height:26px;padding:2px 8px;overflow:hidden;border:1px solid var(--hw-line);border-radius:4px;background:var(--hw-panel-2);color:var(--hw-dim);white-space:nowrap}
.ps-strip .ps-chain{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ps-strip strong{color:var(--hw-amber-hi)}
.ps-edge{color:var(--hw-cyan)}
.ps-root .mod-box{gap:3px;padding:6px 7px 15px}
.ps-mod-head{display:flex;flex:none;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:2px 4px;min-width:0}
.ps-ports{display:inline-flex;flex-wrap:wrap;align-items:center;gap:2px 4px;min-width:0}
.ps-mod-head>.jack-item,.ps-mod-head>.ps-ports:last-child,.ps-mod-head>.ps-x:last-child{margin-left:auto}
.ps-mod-head .seg-mini>button,.ps-mod-head .ps-mini{min-height:18px;padding:0 4px}
.ps-knobs{display:flex;flex:1 1 0;flex-wrap:wrap;align-items:flex-start;justify-content:center;gap:2px 4px;min-width:0;min-height:0;overflow:hidden}
.ps-knobs>[hidden]{display:none!important}
.ps-foot{display:flex;flex:none;align-items:center;justify-content:space-between;gap:4px;min-width:0}
.ps-foot:not(:has(>:not([hidden]))){display:none}
.ps-x{flex:none;min-width:18px;min-height:18px;padding:0 2px;border:0;background:transparent;color:var(--hw-dim);font:800 12px/1 var(--hw-mono);cursor:pointer}
.ps-x:hover{color:var(--hw-ink)}
.ps-x:disabled{opacity:.3;cursor:not-allowed}
.ps-mini{min-height:20px;padding:0 6px;border:1px solid var(--hw-line-2);border-radius:3px;background:var(--hw-well);color:var(--hw-silk);font:700 var(--hw-fs) / 1 var(--hw-mono);cursor:pointer;white-space:nowrap}
.ps-mini:hover{border-color:var(--hw-ink)}
.ps-mini:disabled{opacity:.4;border-style:dashed;cursor:not-allowed}
.ps-mini.on{background:var(--hw-ink);color:var(--hw-pill-fg)}
.ps-mini.cyan-on{background:var(--hw-cyan-dim);border-color:var(--hw-cyan);color:var(--hw-cyan-hi)}
.ps-silent-tag{color:var(--hw-dim)}
.mod-box.ps-silent{border-style:dashed}
.mod-box.ps-out{border-color:var(--hw-amber)}
.mod-box.ps-out>.mod-pill{background:var(--hw-amber);color:var(--hw-pill-fg)}
.ps-cv-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px 8px;min-width:0}
.ps-cv-pin{display:flex;align-items:center;justify-content:space-between;gap:4px;min-width:0;color:var(--hw-silk)}
.ps-cv-pin>span:first-child{overflow:hidden;text-overflow:ellipsis}
.ps-cv-pin .led-meter{width:24px}
.ps-root .jack-item{gap:3px}
.ps-macro{display:flex;flex-direction:column;align-items:center;gap:2px;min-width:0}
.ps-macro .hw-knob__label{cursor:text}
.ps-rename{width:64px;padding:1px 3px;border:1px solid var(--hw-cyan);border-radius:3px;background:var(--hw-glass);color:var(--hw-glass-ink);font:700 var(--hw-fs) / 1 var(--hw-mono)}
.ps-fx-list{display:grid;grid-auto-rows:minmax(0,1fr);gap:14px 6px;flex:1 1 0;min-height:0}
.ps-fx-list.two{grid-template-columns:1fr 1fr}
.ps-join{display:flex;align-items:center;justify-content:center;gap:6px;border:1px dashed var(--hw-line-2);border-radius:6px;color:var(--hw-dim)}
.ps-hero{flex:none;border-color:var(--hw-amber)}
.ps-hero>.mod-pill{background:var(--hw-amber);color:var(--hw-pill-fg)}
.ps-hero .hw-scope{height:40px}
.ps-hero-row{display:flex;align-items:flex-start;justify-content:space-around;gap:4px;min-width:0}
.ps-root .touch-pad{min-height:26px;padding:0 8px}
.ps-pop{position:absolute;z-index:22;display:flex;flex-direction:column;gap:6px;max-width:min(420px,calc(100% - 16px));padding:8px 10px 10px;border:1.5px solid var(--hw-silk);border-radius:10px;background:var(--hw-metal);box-shadow:0 10px 28px rgba(0,0,0,.6)}
.ps-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--hw-silk)}
.ps-pop .ps-knobs{flex-wrap:wrap;overflow:visible}
.ps-menu{position:absolute;z-index:30;display:flex;flex-direction:column;gap:2px;min-width:170px;padding:5px;border:1.5px solid var(--hw-silk);border-radius:8px;background:var(--hw-metal);box-shadow:0 10px 28px rgba(0,0,0,.6)}
.ps-menu>button{justify-content:flex-start;text-align:left}
.ps-menu>button[aria-disabled="true"]{opacity:.45;border-style:dashed;cursor:not-allowed}
.ps-root .shaper-drawer{color:var(--hw-ink)}
.ps-curve{display:block;width:100%;height:100%;touch-action:none;cursor:crosshair}
.ps-dcol{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-width:0}
.ps-fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px 8px;align-content:start;min-width:0;overflow:hidden}
.ps-field{display:flex;flex-direction:column;gap:2px;min-width:0;color:var(--hw-dim)}
.ps-field .hw-input{min-height:22px;width:100%;padding:2px 5px}
.ps-field .seg-mini>button{min-width:0;padding:0 6px;min-height:22px}
.ps-dtitle{grid-column:1/-1;overflow:hidden;color:var(--hw-cyan-hi);text-overflow:ellipsis;white-space:nowrap}
.ps-actions{display:grid;grid-auto-rows:minmax(0,1fr);gap:4px;min-width:0}
.ps-root .cable-pm{stroke-dasharray:none;stroke-width:4.6}
.ps-pm-core{fill:none;stroke:var(--hw-bg);stroke-width:1.6;stroke-linecap:round;pointer-events:none}
.ps-root.is-patching .cable-path{opacity:.45}
.ps-flash{outline:2px solid var(--hw-amber-hi)!important;outline-offset:3px;animation:ps-flash .45s ease-in-out 4}
@keyframes ps-flash{50%{outline-color:var(--hw-ink)}}
.ps-empty{display:flex;align-items:center;justify-content:center;color:var(--hw-dim)}
`;

function ensureStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = STYLE;
  document.head.append(s);
}

// =============================================================================================
// The side
// =============================================================================================

export interface PatchSideDeps {
  app: App;
  layer: () => Layer | undefined;
  listening: (layerId: string) => boolean;
  toggleListen: (layerId: string) => void;
  onStatus: (msg: string) => void;
  onInspectMatrix?: () => void;
  onOpenPresets?: () => void;
}

type JackDir = 'in' | 'out';
interface JackInfo { el: HTMLElement; kind: CableKind; dir: JackDir; module: string; label: string }
type KnobKind = 'value' | 'macro' | 'level' | 'pan' | 'follow' | 'bend';
interface KnobEntry { knob: HardwareKnob; kind: KnobKind; key: string; index?: number; fmt?: (v: number) => string }
interface CableView extends CableSpec { label: string; route?: { scope: Scope; id: string }; port?: Port; src?: string; dst?: string }
interface BandStrip { bars: SpectralBars; keys: string[]; pending: Record<string, number> }
interface Press { id: string; pointerId: number; x: number; y: number; moved: boolean; peeked: boolean; timer: ReturnType<typeof setTimeout> | null }
interface ShaperView {
  scope: Scope; id: string; route: Route; canvas: HTMLCanvasElement; pts: [number, number][] | null;
  drag: number; lastY: string; colors: { line: string; curve: string; point: string; live: string; grid: string };
  inLo: HTMLInputElement; inHi: HTMLInputElement; rise: HTMLInputElement; fall: HTMLInputElement; bypass: HTMLButtonElement; learn: HTMLButtonElement;
}

export class PatchSide {
  private readonly app: App;
  private readonly root: HTMLElement;
  private readonly bezel: HTMLElement;
  private readonly board: HTMLElement;
  private zones: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly ghost: SVGPathElement;
  private readonly drawer: HTMLElement;

  private _slot = 0;
  private compact = false;
  private bank: CompactBank = 'voice';
  private cvScope: 'voice' | 'layer' = 'voice';
  private cableMode: CableMode = 'signal';
  private showMacros = false;
  private builtSig = '';
  private layerId = '';
  private layIndex = -1;
  private ready = false;
  private destroyed = false;

  private knobs = new Map<string, KnobEntry>();
  private drawerKnobs = new Map<string, KnobEntry>();
  private jacks = new Map<string, JackInfo>();
  private readonly wired = new WeakSet<HTMLElement>();
  private boxes = new Map<string, HTMLElement>();
  private bands: BandStrip[] = [];
  private meters: { feature: string; fill: HTMLElement; el: HTMLElement }[] = [];
  private scope: MiniScope | null = null;
  private refs: {
    cost?: HTMLElement; costFill?: HTMLElement; costText?: HTMLElement; ab?: HTMLButtonElement; listen?: HTMLButtonElement;
    learn?: HTMLButtonElement; frz?: Record<'A' | 'B', HTMLButtonElement>; mute?: HTMLButtonElement; hold?: HTMLButtonElement;
    edge?: HTMLElement; chain?: HTMLElement; macroLabels?: HTMLElement[];
  } = {};

  // spatial memory per layer/slot, and its version (TIDY bumps it)
  private slotMemory = new Map<string, Map<string, number>>();
  private slotsVersion = 0;

  // cables and patching
  private cables: CableView[] = [];
  private visibleSig = '';
  private layoutDirty = true;
  private raf = 0;
  private ro: ResizeObserver | null = null;
  private liveCables: { el: SVGPathElement; scope: Scope; id: string }[] = [];
  private focusMod: string | null = null;
  private hoverMod: string | null = null;
  private peek: string | null = null;
  private armed: string | null = null;
  private press: Press | null = null;
  private selectedCable: string | null = null;
  private routeIdx: { patch: Patch; map: Map<string, number> } | null = null;
  private layCache: { patch: Patch; lay: Layout } | null = null;

  // shaper
  private selectedRoute: { scope: Scope; id: string } | null = null;
  private shaper: ShaperView | null = null;
  private clipboard: RouteFields | null = null;
  private bypassMem = new Map<string, number>();
  private learning: { scope: Scope; id: string; feature: string; learner: RangeLearner; until: number } | null = null;

  // popovers
  private pop: { el: HTMLElement; keys: string[]; anchor: HTMLElement } | null = null;
  private menu: { el: HTMLElement; anchor: HTMLElement } | null = null;
  private readonly docDown = (e: PointerEvent): void => this.onDocDown(e);

  // tools
  private ab: { layerId: string; stateId: string; values: Record<string, number>; macros: number[]; showing: 'live' | 'a'; doc: Project | null } | null = null;
  private frz: { A: number[] | null; B: number[] | null; last: 'A' | 'B' | null } = { A: null, B: null, last: null };
  private holding = false;
  private trigDown = false;
  private sounding: { layer: number; slot: number } | null = null;
  private pendingRebuild = false;
  private scopeParams = { cutoff: 0.6, res: 0.2, fold: 0, fm: 0, level: 0.8 };

  constructor(container: HTMLElement, private readonly deps: PatchSideDeps) {
    ensureStyle();
    this.app = deps.app;
    this.root = h('div', 'ps-root');
    this.root.dataset.side = 'patch';
    this.root.setAttribute('role', 'region');
    this.root.setAttribute('aria-label', 'Patch: modular faceplate');
    this.bezel = h('div', 'ps-bezel');
    this.bezel.setAttribute('role', 'toolbar');
    this.bezel.setAttribute('aria-label', 'Patch utility bezel');
    this.board = h('div', 'ps-board');
    this.zones = h('div', 'ps-zones');
    this.svg = svgEl('svg', { class: 'cable-svg', 'aria-hidden': 'true' });
    this.ghost = svgEl('path', { class: 'cable-ghost', d: '' });
    this.ghost.setAttribute('visibility', 'hidden');
    this.drawer = h('div', 'shaper-drawer hidden');
    this.drawer.setAttribute('role', 'dialog');
    this.drawer.setAttribute('aria-label', 'Route shaper');
    this.board.append(this.zones, this.svg, this.drawer);
    this.root.append(this.bezel, this.board);
    container.append(this.root);

    this.root.addEventListener('keydown', (e) => this.onKey(e));
    this.svg.addEventListener('click', (e) => this.onCableClick(e));
    this.svg.addEventListener('dblclick', (e) => this.onCableDblClick(e));
    document.addEventListener('pointerdown', this.docDown, true);
    if (typeof ResizeObserver === 'function') {
      this.ro = new ResizeObserver(() => { this.fit(); this.scheduleCables(); });
      this.ro.observe(this.board);
    }
    this.ready = true;
    this.render();
  }

  // ---- public API -----------------------------------------------------------------------------

  /** Kit slot (voice patch) shown on a beat layer, 0..3. */
  get slot(): number { return this._slot; }
  set slot(v: number) {
    const n = Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
    if (n === this._slot) return;
    this._slot = n;
    this.focusMod = null;
    this.closeDrawer();
    this.disarm();
    if (this.ready) this.render();
  }

  /** Re-read the document. Cheap when the structure, slot, bank and scope are unchanged. */
  render(): void {
    if (this.destroyed) return;
    const l = this.deps.layer();
    if (!l) {
      this.showEmpty();
      return;
    }
    if (l.id !== this.layerId) this.switchLayer(l);
    if (this._slot >= l.patch.voices.length) this._slot = 0;
    this.layIndex = this.app.doc.layers.indexOf(l);
    const sig = this.signature(l);
    if (sig !== this.builtSig) {
      if (this.handsBusy()) this.pendingRebuild = true;
      else {
        this.build(l);
        this.builtSig = sig;
        this.pendingRebuild = false;
      }
    }
    this.refresh(l);
  }

  /** 60 fps: live modulation dots, sung CV meters, the scope, the shaper's live output, cable glow
   *  and LEARN sampling. Attributes only. */
  frame(m: Float32Array | null): void {
    if (this.destroyed) return;
    if (this.pendingRebuild && !this.handsBusy()) this.render();
    const l = this.deps.layer();
    if (!l) return;
    const sounding = !!m && this.layIndex >= 0 && (m[M_LAYER_PEAK + this.layIndex] ?? 0) > 0.0008;
    this.scope?.draw({ ...this.scopeParams, active: sounding || this.holding || this.trigDown });
    if (!m) return;
    for (const e of this.knobs.values()) {
      if (e.kind !== 'value' || e.index === undefined) continue;
      const live = m[M_LIVE + e.index];
      const show = Number.isFinite(live) && Math.abs(live - m[M_STORED + e.index]) >= 1e-4;
      e.knob.setLiveValue(show ? live : null);
    }
    for (const mt of this.meters) {
      const x = layerFeature(m, mt.feature);
      const v = !Number.isFinite(x) ? 0 : mt.feature === 'pitch' ? clamp01((x - 3600) / 2400) : mt.feature === 'voicing' ? clamp01(x / 2) : clamp01(x);
      const w = `${(v * 100).toFixed(1)}%`;
      if (mt.fill.style.width !== w) mt.fill.style.width = w;
      const t = !Number.isFinite(x) ? `${mt.feature}: no signal` : mt.feature === 'pitch' ? `${mt.feature}: ${noteName(x)}` : `${mt.feature}: ${x.toFixed(2)}`;
      if (mt.el.title !== t) mt.el.title = t;
    }
    if (this.refs.listen && this.layIndex >= 0) {
      const down = ((m[M_LISTEN] >>> 0) & (1 << this.layIndex)) !== 0;
      const led = this.refs.listen.querySelector('.led');
      if (led && led.classList.contains('lit') !== down) led.classList.toggle('lit', down);
    }
    const p = l.patch;
    for (const c of this.liveCables) {
      const i = this.routeIndex(p, c.scope, c.id);
      const y = i < 0 ? NaN : m[M_ROUTES + routeMeterSlot(c.scope, i)];
      const live = Number.isFinite(y) ? clamp01(y) : 0;
      const s = live.toFixed(2);
      if (c.el.style.getPropertyValue('--live') !== s) c.el.style.setProperty('--live', s);
      const on = live > 0.02;
      if (c.el.classList.contains('is-sounding') !== on) c.el.classList.toggle('is-sounding', on);
    }
    const sh = this.shaper;
    if (sh && sh.drag < 0) {
      const i = this.routeIndex(p, sh.scope, sh.id);
      const y = i < 0 ? NaN : m[M_ROUTES + routeMeterSlot(sh.scope, i)];
      const key = Number.isFinite(y) ? y.toFixed(3) : 'NaN';
      if (key !== sh.lastY) {
        sh.lastY = key;
        this.paintCurve(sh, y);
      }
    }
    const lr = this.learning;
    if (lr) {
      const x = layerFeature(m, lr.feature);
      if (Number.isFinite(x)) lr.learner.push(x);
      if (performance.now() > lr.until) this.finishLearn();
    }
  }

  /** Full 4-zone faceplate, or the compact banked faceplate (Dual-Side Split). */
  setCompact(compact: boolean): void {
    if (compact === this.compact) return;
    this.compact = compact;
    this.root.dataset.compact = String(compact);
    this.closePop();
    this.render();
  }

  /** `! PANIC` on the rail: let go of TRIG and the HOLD drone. The host silences the engine. */
  panic(): void {
    this.trigDown = false;
    this.releaseNote();
    this.setHold(false);
  }

  /** Flash a module or a parameter (The Worm's ⌖ SHOW ME). Accepts module ids, value keys (with or
   *  without the kit prefix), jack ids, macro1..8, route ids and source names. */
  highlightControl(targetId: string): void {
    const l = this.deps.layer();
    if (!l) return;
    const id = targetId.trim().replace(/^(in|out|pm|mod|src):/, '');
    const route = allRoutes(l.patch).find((x) => x.route.id === id || `route.${x.route.id}` === id);
    if (route && !/\./.test(id.replace(/^route\./, ''))) {
      this.openRoute(route.scope, route.route.id);
      this.status(`⌖ ${sourceName(route.route.source, l.patch)} → ${route.route.target}`);
      return;
    }
    if (this.compact) {
      const b = compactBankForModule(id);
      if (b !== this.bank) {
        this.bank = b;
        this.render();
      }
    }
    const pre = kitPrefix(l.patch, this._slot);
    const macro = /^macro([1-8])$/.exec(id);
    const knob = macro ? this.knobs.get(`macro:${Number(macro[1]) - 1}`)
      : this.knobs.get(`v:${id}`) ?? this.knobs.get(`v:${pre}${id}`) ?? this.knobs.get(`v:${id.replace(/^k\d\./, pre)}`)
        ?? (id === 'level' || id === 'output' ? this.knobs.get('level') : id === 'pan' ? this.knobs.get('pan') : undefined);
    const modId = id.replace(/^k[1-4]\./, '').replace(/^(layer\.lfo[12]).*$/, '$1').split('.')[0];
    const box = this.boxes.get(id.replace(/^k[1-4]\./, '')) ?? this.boxes.get(modId);
    const jack = this.jacks.get(targetId) ?? this.jacks.get(`src:${id}`);
    const el = knob?.knob.el ?? jack?.el ?? box;
    if (!el) {
      this.status(`! there is no ${id} on this faceplate`);
      return;
    }
    if (box && this.boxes.has(modId)) {
      this.focusMod = modId;
      this.markSelected();
      this.scheduleCables();
    }
    knob?.knob.setHighlighted(true);
    this.flash(el, () => knob?.knob.setHighlighted(false));
    this.status(`⌖ ${macro ? `MACRO ${macro[1]}` : knob ? keyLabel(knob.key) : moduleLabel(modId)}`);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.releaseNote();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.ro?.disconnect();
    this.ro = null;
    document.removeEventListener('pointerdown', this.docDown, true);
    this.closePop();
    this.closeMenu();
    this.teardownBuild();
    for (const e of this.knobs.values()) e.knob.destroy();
    for (const e of this.drawerKnobs.values()) e.knob.destroy();
    this.knobs.clear();
    this.drawerKnobs.clear();
    this.root.remove();
  }

  // ---- render plumbing --------------------------------------------------------------------------

  private status(msg: string): void {
    this.deps.onStatus(msg);
  }

  private lay(p: Patch): Layout {
    if (!this.layCache || this.layCache.patch !== p) this.layCache = { patch: p, lay: layoutOf(p) };
    return this.layCache.lay;
  }

  private routeIndex(p: Patch, scope: Scope, id: string): number {
    if (!this.routeIdx || this.routeIdx.patch !== p) {
      const map = new Map<string, number>();
      p.voices.forEach((v, k) => v.routes.forEach((r, i) => map.set(`${k}/${r.id}`, i)));
      p.routes.forEach((r, i) => map.set(`layer/${r.id}`, i));
      this.routeIdx = { patch: p, map };
    }
    return this.routeIdx.map.get(`${scope}/${id}`) ?? -1;
  }

  private handsBusy(): boolean {
    for (const e of this.knobs.values()) if (e.knob.dragging) return true;
    for (const e of this.drawerKnobs.values()) if (e.knob.dragging) return true;
    if (this.press?.moved) return true;
    if (this.shaper && this.shaper.drag >= 0) return true;
    for (const b of this.bands) if (Object.keys(b.pending).length) return true;
    return false;
  }

  private switchLayer(l: Layer): void {
    this.releaseNote();
    this.holding = false;
    this.layerId = l.id;
    this._slot = 0;
    this.focusMod = null;
    this.selectedCable = null;
    this.learning = null;
    this.ab = null;
    this.frz = { A: null, B: null, last: null };
    this.closeDrawer();
    this.disarm();
  }

  private showEmpty(): void {
    this.closePop();
    this.closeMenu();
    this.closeDrawer();
    this.teardownBuild();
    for (const e of this.knobs.values()) e.knob.destroy();
    this.knobs.clear();
    this.builtSig = '';
    this.bezel.replaceChildren(h('span', 'silk silk-dim', 'PATCH · NO LAYER'));
    const empty = h('div', 'ps-empty', 'Add or select a layer to patch its sound.');
    this.zones.replaceChildren(empty);
    this.cables = [];
    this.scheduleCables();
  }

  private signature(l: Layer): string {
    const p = l.patch;
    const vp = p.voices[this._slot];
    return [
      l.id, l.kind, this._slot, p.voices.length, this.compact ? 1 : 0, this.compact ? this.bank : '', this.cvScope, this.slotsVersion,
      vp.modules.map((m) => `${m.id}:${m.type}`).join(','),
      vp.mods.map((m) => `${m.id}:${m.type}:${m.trigger ?? ''}`).join(','),
      p.layerSources.filter((s) => s.voice === this._slot).map((s) => `${s.id}:${s.drive}`).join(','),
      p.channel.map((x) => `${x.id}:${x.bypass ? 1 : 0}:${x.path ?? ''}`).join(','),
      p.lfos.map((m) => m.id).join(','),
      this.deps.onInspectMatrix ? 1 : 0,
      this.deps.onOpenPresets ? 1 : 0,
    ].join('#');
  }

  private teardownBuild(): void {
    for (const b of this.bands) b.bars.destroy();
    this.bands = [];
    this.scope?.destroy();
    this.scope = null;
    this.meters = [];
    this.jacks.clear();
    this.boxes.clear();
    this.refs = {};
  }

  // ---- build ------------------------------------------------------------------------------------

  private knobPool: Map<string, KnobEntry> | null = null;

  private build(l: Layer): void {
    this.closePop();
    this.closeMenu();
    this.teardownBuild();
    this.knobPool = this.knobs;
    this.knobs = new Map();
    this.buildBezel(l);
    const zones = h('div', 'ps-zones');
    this.board.classList.toggle('is-compact', this.compact);
    if (this.compact) {
      zones.append(this.signalStrip(l));
      const bank = h('div', `ps-bank ${this.bank}`);
      if (this.bank === 'voice') {
        bank.style.gridTemplateColumns = '1fr';
        bank.append(this.voiceGraph(l));
      } else if (this.bank === 'cv') bank.append(this.sungBox(l), this.perfBox(l), this.macroBox(l));
      else if (this.bank === 'mods') {
        bank.style.gridTemplateColumns = '1fr';
        bank.append(this.modGrid(l));
      } else {
        const fx = h('div', 'ps-col');
        fx.append(this.fxList(l));
        bank.append(fx, this.heroBox(l));
      }
      zones.append(bank);
    } else {
      const a = h('div', 'ps-col');
      a.setAttribute('aria-label', 'Zone A: sung CV, note and macros');
      const sung = this.sungBox(l);
      sung.style.flex = '1.5 1 0';
      const perf = this.perfBox(l);
      perf.style.flex = '0.8 1 0';
      const mac = this.macroBox(l);
      mac.style.flex = '1.1 1 0';
      a.append(sung, perf, mac);
      const center = h('div', 'ps-center');
      center.append(this.voiceGraph(l), this.modGrid(l));
      const d = h('div', 'ps-col');
      d.setAttribute('aria-label', 'Zone D: channel effects and output');
      d.append(this.fxList(l), this.heroBox(l));
      zones.append(a, center, d);
    }
    this.zones.replaceWith(zones);
    this.zones = zones;
    for (const e of this.knobPool.values()) e.knob.destroy();
    this.knobPool = null;
    this.markSelected();
    this.fit();
    this.layoutDirty = true;
    this.visibleSig = '';
    this.scheduleCables();
  }

  /** A knob for entry `key`: the one already built for it when its size matches, else a new one. */
  private knobFor(entry: string, size: KnobSize, make: () => HardwareKnob): HardwareKnob {
    const old = this.knobPool?.get(entry);
    if (old && old.knob.size === size) {
      this.knobPool!.delete(entry);
      return old.knob;
    }
    return make();
  }

  // ---- bezel --------------------------------------------------------------------------------------

  private buildBezel(l: Layer): void {
    const p = l.patch;
    const vp = p.voices[this._slot];
    const items: HTMLElement[] = [];
    const sep = () => h('span', 'ps-sep');

    if (p.voices.length > 1) {
      const kit = h('div', 'seg-mini');
      kit.setAttribute('role', 'group');
      kit.setAttribute('aria-label', 'Kit slot');
      p.voices.forEach((_, k) => {
        const b = button('', `${k + 1} ${KIT_NAMES[k] ?? ''}`.trim(), `Kit slot ${k + 1}${KIT_NAMES[k] ? ` (${KIT_NAMES[k].toLowerCase()})` : ''}`, () => { this.slot = k; });
        b.setAttribute('aria-pressed', String(k === this._slot));
        kit.append(b);
      });
      items.push(kit, sep());
    }

    if (this.compact) {
      const banks = h('div', 'seg-mini');
      banks.setAttribute('role', 'group');
      banks.setAttribute('aria-label', 'Faceplate bank');
      for (const b of COMPACT_BANKS) {
        const el = button('', b.label, `Show the ${b.label} bank`, () => { this.bank = b.id; this.closeDrawer(); this.render(); });
        el.setAttribute('aria-pressed', String(b.id === this.bank));
        banks.append(el);
      }
      items.push(banks, sep());
    }

    const room = vp.modules.length < CAPS.modules;
    const addVoice = button('hw-btn sm', '+ VOICE ▾', 'Add a voice module', (e) => this.openMenu(e.currentTarget as HTMLElement,
      (Object.keys(CAPS.voice) as VoiceModuleType[]).map((t) => {
        const n = vp.modules.filter((m) => m.type === t).length;
        const ok = room && n < CAPS.voice[t];
        return { label: MODULE_MENU[t], disabled: !ok, why: !room ? `a voice has at most ${CAPS.modules} modules` : `a voice has at most ${CAPS.voice[t]} ${t}`, run: () => this.edit('addModule', { slot: this._slot, type: t }, `+ ${MODULE_MENU[t]}`) };
      })));
    const envs = vp.mods.filter((m) => m.type === 'env').length;
    const addMod = button('hw-btn sm', '+ MOD ▾', 'Add an envelope or LFO', (e) => this.openMenu(e.currentTarget as HTMLElement, [
      { label: 'ENVELOPE', disabled: envs >= CAPS.envs, why: `a voice has at most ${CAPS.envs} envelopes`, run: () => this.edit('addMod', { slot: this._slot, type: 'env' }, '+ ENVELOPE') },
      { label: 'LFO', disabled: vp.mods.length - envs >= CAPS.lfos, why: `a voice has at most ${CAPS.lfos} LFOs`, run: () => this.edit('addMod', { slot: this._slot, type: 'lfo' }, '+ LFO') },
    ]));
    const addFx = button('hw-btn sm', '+ FX ▾', 'Add a channel effect', (e) => this.openMenu(e.currentTarget as HTMLElement,
      (Object.keys(FX_MENU) as ChannelFxType[]).map((t) => {
        const full = p.channel.length >= CAPS.channel;
        const ok = !full && (t !== 'delay' || p.channel.filter((x) => x.type === 'delay').length < CAPS.delay)
          && (t !== 'reverb' || !p.channel.some((x) => x.type === 'reverb')) && (t !== 'input' || !p.channel.some((x) => x.type === 'input'));
        const why = full ? `a channel has at most ${CAPS.channel} effects` : t === 'delay' ? `a channel has at most ${CAPS.delay} delays` : `a channel has at most one ${t}`;
        return { label: FX_MENU[t], disabled: !ok, why, run: () => this.edit('addChannelFx', { type: t }, `+ ${FX_MENU[t]}`) };
      })));
    items.push(addVoice, addMod, addFx, sep());

    const mutate = button('hw-btn sm violet-on', '✦ MUTATE', 'Mutate: nudge the sound at random (Shift for a wilder move). One undo step.', (e) => this.mutate(e.shiftKey ? 0.5 : 0.18));
    const ab = button('hw-btn sm', 'A/B', 'A/B compare: store A, then toggle between A and the live sound. Shift keeps A; double-click forgets it.', (e) => this.toggleAB(e.shiftKey));
    ab.addEventListener('dblclick', () => this.clearAB());
    this.refs.ab = ab;
    const recipes = button('hw-btn sm', 'VOCAL RECIPES ▾', 'Vocal recipes: wire your voice into the patch in one step', (e) => this.openMenu(e.currentTarget as HTMLElement,
      VOCAL_RECIPES.map((r) => ({ label: r.name.toUpperCase(), title: r.blurb, run: () => this.applyRecipe(r.id) }))));
    const presetsBtn = this.deps.onOpenPresets
      ? [button('hw-btn sm cyan-on', 'PRESETS', 'Open Preset Library (Demo, Factory, and User folders)', () => this.deps.onOpenPresets?.())]
      : [];
    const tidy = button('hw-btn sm', 'TIDY', 'Tidy: repack the modules in signal order (forgets vacant sockets)', () => this.tidy());
    items.push(mutate, ab, recipes, ...presetsBtn, tidy, sep());

    const cost = h('span', 'ps-cost');
    cost.setAttribute('role', 'meter');
    const bar = h('span', 'ps-cost-bar');
    const fill = h('i');
    bar.append(fill);
    const text = h('span', '');
    cost.append(h('span', 'silk silk-dim', 'COST'), bar, text);
    this.refs.cost = cost;
    this.refs.costFill = fill;
    this.refs.costText = text;
    items.push(cost);

    const right = h('div', 'ps-grow');
    const modes = h('div', 'seg-mini');
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', 'Cable visibility');
    const hints: Record<CableMode, string> = {
      signal: 'Audio and PM cables, plus the selected module\'s CV', focus: 'Only the hovered or selected module\'s cables',
      all: 'Every audio and CV cable', audio: 'Audio and PM paths only', cv: 'Modulation cables only', hide: 'No cables; patched jacks glow',
    };
    for (const m of CABLE_MODES) {
      const b = button('', m.toUpperCase(), `Cables: ${hints[m]}`, () => { this.cableMode = m; this.syncModeButtons(modes); this.scheduleCables(); });
      b.dataset.mode = m;
      modes.append(b);
    }
    this.syncModeButtons(modes);
    const mac = button('hw-btn sm', 'MACROS', 'Show macro and hit-shape cables', () => {
      this.showMacros = !this.showMacros;
      mac.classList.toggle('cyan-on', this.showMacros);
      mac.setAttribute('aria-pressed', String(this.showMacros));
      this.scheduleCables();
    });
    mac.prepend(h('span', 'led'));
    mac.classList.toggle('cyan-on', this.showMacros);
    mac.setAttribute('aria-pressed', String(this.showMacros));
    right.append(modes, mac);
    if (this.deps.onInspectMatrix) right.append(button('hw-btn sm', 'MATRIX', 'Open the route matrix', () => this.deps.onInspectMatrix?.()));
    items.push(right);
    this.bezel.replaceChildren(...items);
  }

  private syncModeButtons(group: HTMLElement): void {
    for (const b of group.querySelectorAll<HTMLButtonElement>('button[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === this.cableMode));
  }

  // ---- zone A -------------------------------------------------------------------------------------

  private sungBox(l: Layer): HTMLElement {
    const box = h('div', 'mod-box ps-sung');
    box.dataset.mod = 'sung';
    this.boxes.set('sung', box);
    const head = h('div', 'ps-mod-head');
    const scope = h('div', 'seg-mini');
    scope.setAttribute('role', 'group');
    scope.setAttribute('aria-label', 'Sung CV scope');
    for (const [s, t, title] of [['voice', 'VOX', 'Per note (voice.*)'], ['layer', 'LAY', 'Whole layer (layer.*)']] as const) {
      const b = button('', t, `Sung CV jacks: ${title}`, () => { this.cvScope = s; this.render(); });
      b.setAttribute('aria-pressed', String(this.cvScope === s));
      scope.append(b);
    }
    const listen = button('hw-btn sm', 'LISTEN', 'Listen: the mic drives this layer\'s sung features', () => {
      const cur = this.deps.layer();
      if (!cur) return;
      this.deps.toggleListen(cur.id);
      this.syncListen(cur);
    });
    listen.prepend(h('span', 'led'));
    this.refs.listen = listen;
    const learn = button('hw-btn sm', 'LEARN', 'Learn range: sing soft → loud, press again to set the selected (or next) sung route\'s range', () => this.toggleLearn());
    this.refs.learn = learn;
    head.append(scope, listen, learn);
    const grid = h('div', 'ps-cv-grid');
    for (const f of SUNG) {
      const src = `${this.cvScope}.${f}`;
      const pin = h('div', 'ps-cv-pin');
      const meter = h('span', 'led-meter');
      const fill = h('i');
      fill.style.width = '0%';
      meter.append(fill);
      pin.append(h('span', '', SUNG_SHORT[f]), meter, this.makeJack(`src:${src}`, 'cv', 'out', 'sung', sourceName(src, l.patch)));
      this.meters.push({ feature: f, fill, el: pin });
      grid.append(pin);
    }
    const vowel = h('div', 'ps-cv-pin');
    vowel.style.gridColumn = '1 / -1';
    const vsrc = `${this.cvScope}.vowel`;
    vowel.append(h('span', '', 'VOWEL 16-PIN'), this.makeJack(`src:${vsrc}`, 'cv', 'out', 'sung', `${sourceName(vsrc, l.patch)} (16-band bus: pulls band shapes)`, 'vowel-bus'));
    grid.append(vowel);
    const pads = h('div', 'touch-pads');
    const frz = {} as Record<'A' | 'B', HTMLButtonElement>;
    for (const k of ['A', 'B'] as const) {
      const b = button('touch-pad', `FRZ ${k}`, `Vowel freeze ${k}: capture the vowel you are singing into the partial bank's tone bands`, () => this.freezeVowel(k));
      frz[k] = b;
      pads.append(b);
    }
    this.refs.frz = frz;
    box.append(head, grid, pads, h('span', 'mod-pill', 'SUNG CV'));
    return box;
  }

  private perfBox(l: Layer): HTMLElement {
    const box = h('div', 'mod-box ps-perf');
    box.dataset.mod = 'perf';
    this.boxes.set('perf', box);
    const grid = h('div', 'ps-cv-grid');
    for (const [s, t] of PERF) {
      const pin = h('div', 'ps-cv-pin');
      pin.append(h('span', '', t), this.makeJack(`src:${s}`, 'cv', 'out', 'perf', sourceName(s, l.patch)));
      grid.append(pin);
    }
    box.append(grid);
    if (l.kind === 'beat') {
      const b = button('ps-mini', 'HIT SHAPE ▸', 'Beat hit shape: the hit fields as CV, and how far hits follow your voice', () => this.openHitShape(b));
      const foot = h('div', 'ps-foot');
      foot.append(b);
      box.append(foot);
    }
    box.append(h('span', 'mod-pill', 'NOTE / PERF'));
    return box;
  }

  private macroBox(l: Layer): HTMLElement {
    const box = h('div', 'mod-box ps-macros');
    box.dataset.mod = 'macros';
    this.boxes.set('macros', box);
    const grid = h('div', 'macro-grid');
    this.refs.macroLabels = [];
    for (let k = 0; k < 8; k++) {
      const cell = h('div', 'ps-macro');
      const name = () => (this.deps.layer()?.patch.macroNames?.[k] || `M${k + 1}`).toUpperCase().slice(0, 8);
      const knob = this.knobFor(`macro:${k}`, 'trim', () => new HardwareKnob({
        size: 'trim', label: name(), ariaLabel: `Macro ${k + 1}`, value: 0.5, defaultValue: 0.5, perfKey: `macro${k + 1}`,
        onInput: (v) => this.previewMacro(k, v), onCommit: (v) => this.commitMacro(k, v),
      }));
      this.knobs.set(`macro:${k}`, { knob, kind: 'macro', key: `macro${k + 1}` });
      const lab = knob.el.querySelector<HTMLElement>('.hw-knob__label');
      if (lab) {
        lab.textContent = name();
        lab.title = 'Double-click to rename';
        if (!this.wired.has(lab)) {
          this.wired.add(lab);
          lab.addEventListener('dblclick', (e) => { e.stopPropagation(); this.renameMacro(k, lab); });
        }
        this.refs.macroLabels.push(lab);
      }
      cell.append(knob.el, this.makeJack(`src:macro${k + 1}`, 'cv', 'out', 'macros', sourceName(`macro${k + 1}`, l.patch), 'mini'));
      grid.append(cell);
    }
    box.append(grid, h('span', 'mod-pill', 'MACROS 1–8'));
    return box;
  }

  // ---- zone B -------------------------------------------------------------------------------------

  private voiceGraph(l: Layer): HTMLElement {
    const p = l.patch;
    const vp = p.voices[this._slot];
    const lay = this.lay(p);
    const memKey = `${l.id}/${this._slot}`;
    let order: string[];
    try {
      order = runOrder(vp).map((m) => m.id);
    } catch {
      order = vp.modules.map((m) => m.id);
    }
    const slots = assignSpatialSlots(this.slotMemory.get(memKey), order);
    this.slotMemory.set(memKey, slots);
    const used = Math.max(0, ...[...slots.values()].map((s) => s + 1));
    const cols = gridColumns(used + 1);
    const rows = Math.max(1, Math.ceil((used + 1) / cols));
    const grid = h('div', 'ps-grid ps-voice');
    grid.setAttribute('aria-label', 'Zone B: voice audio graph');
    grid.style.setProperty('--cols', String(cols));
    const bySlot = new Map([...slots].map(([id, s]) => [s, id]));
    const total = Math.max(used, rows * cols - 1);
    for (let s = 0; s < total; s++) {
      const id = bySlot.get(s);
      const m = id ? vp.modules.find((x) => x.id === id) : undefined;
      grid.append(m ? this.moduleBox(l, lay, m) : this.vacantBox());
    }
    grid.append(this.voiceOutBox(l, lay));
    return grid;
  }

  private vacantBox(): HTMLElement {
    const box = h('div', 'mod-box vacant ps-empty');
    box.setAttribute('aria-hidden', 'true');
    box.append(h('span', 'silk silk-dim', 'EMPTY SOCKET'));
    return box;
  }

  private moduleBox(l: Layer, lay: Layout, m: { id: string; type: VoiceModuleType }): HTMLElement {
    const p = l.patch;
    const vp = p.voices[this._slot];
    const pre = kitPrefix(p, this._slot);
    const box = h('div', 'mod-box ps-mod');
    box.dataset.mod = m.id;
    this.boxes.set(m.id, box);
    this.wireBox(box, m.id);
    const label = moduleLabel(m.id);
    const head = h('div', 'ps-mod-head');
    const left = h('span', 'ps-ports');
    if (!SOURCE_TYPES.includes(m.type)) left.append(this.jackItem('IN', this.makeJack(`in:${m.id}`, 'audio', 'in', m.id, `${label} audio input`), 'in'));
    if (m.type === 'osc') left.append(this.jackItem('PM', this.makeJack(`pm:${m.id}`, 'pm', 'in', m.id, `${label} phase-mod input (audio rate)`, 'pm'), 'in'));
    if (SOURCE_TYPES.includes(m.type) && m.type !== 'osc') left.append(h('span', 'silk silk-dim', 'SRC'));
    const right = h('span', 'ps-ports');
    const silent = h('span', 'ps-silent-tag', '◌ SILENT');
    silent.hidden = true;
    silent.title = 'Patched but silent: nothing carries it to VOICE OUT';
    const x = button('ps-x', '×', `Remove ${label} and the routes into it`, () => this.edit('removeModule', { slot: this._slot, id: m.id }, `× ${pillLabel(m.id)}`));
    x.disabled = vp.modules.length <= 1;
    right.append(silent, this.jackItem('OUT', this.makeJack(`out:${m.id}`, 'audio', 'out', m.id, `${label} audio output`), 'out'), x);
    head.append(left, right);
    const knobs = this.faceKnobs(lay, m.type, (param) => `${pre}${m.id}.${param}`);
    box.append(head, knobs);
    const foot = h('div', 'ps-foot');
    if (m.type === 'partials') box.append(this.bandStrip(lay, `${pre}${m.id}`, 'tone_bands', `${label} tone bands`));
    if (m.type === 'partials') foot.append(this.makeJack(`mod:bands:${pre}${m.id}.tone_bands`, 'cv', 'in', m.id, `${label} tone band shape input (16-band)`, 'vowel-bus'));
    foot.append(this.moreButton(label, m.id, m.type, `${pre}${m.id}`));
    if (m.type === 'sampler' && !l.influence?.grain) foot.append(h('span', 'silk silk-dim', '! NO SOUND YET'));
    if (foot.childElementCount) box.append(foot);
    box.append(h('span', 'mod-pill', pillLabel(m.id)));
    return box;
  }

  /** The face knobs of a module on one flex-wrap row; [ fit() ] hides the ones that do not fit. */
  private faceKnobs(lay: Layout, type: string, keyOf: (param: string) => string): HTMLElement {
    const knobs = h('div', 'ps-knobs');
    knobs.dataset.fit = '1';
    for (const [param, size] of FACE[type] ?? []) {
      const el = this.valueKnob(lay, keyOf(param), size);
      if (el) {
        el.dataset.param = param;
        knobs.append(el);
      }
    }
    return knobs;
  }

  /** The [ MORE ] button: always built, shown whenever a param is not on the face (or the face had to drop one). */
  private moreButton(label: string, id: string, type: string, base: string): HTMLButtonElement {
    const b = button('ps-mini', '[ MORE ]', `More ${label} controls`, () => this.openMore(b, id, type, base));
    b.dataset.more = '1';
    b.dataset.type = type;
    b.hidden = !moreParams(type).length;
    return b;
  }

  /**
   * Make every module card show only whole rows of knobs: knobs that overflow the card are hidden, and the
   * card's [ MORE ] button (built hidden when the face already shows everything) takes them over.
   */
  private fit(): void {
    for (const knobs of this.root.querySelectorAll<HTMLElement>('.ps-knobs[data-fit]')) {
      const box = knobs.parentElement;
      if (!box || box.clientHeight <= 0 || knobs.closest('.ps-pop')) continue;
      const btn = box.querySelector<HTMLButtonElement>('[data-more]');
      const kids = [...knobs.children].filter((c): c is HTMLElement => c instanceof HTMLElement);
      const gone = knobs.dataset.gone ?? '';
      const hasExtra = Boolean(moreParams(btn?.dataset.type ?? '').length || gone);
      for (const k of kids) k.hidden = false;
      if (btn) btn.hidden = !hasExtra;
      const measure = (): number => {
        if (knobs.clientHeight <= 0) return 0;
        const top = knobs.getBoundingClientRect().top;
        return visibleKnobCount(kids.map((k) => k.getBoundingClientRect().bottom - top), knobs.clientHeight);
      };
      let shown = measure();
      if (shown < kids.length && btn && btn.hidden) {
        btn.hidden = false;
        shown = measure();
      }
      kids.forEach((k, i) => { k.hidden = i >= shown; });
      if (btn) btn.hidden = !(hasExtra || shown < kids.length);
    }
    this.layoutDirty = true;
  }

  private voiceOutBox(l: Layer, lay: Layout): HTMLElement {
    const pre = kitPrefix(l.patch, this._slot);
    const box = h('div', 'mod-box ps-out');
    box.dataset.mod = '@out';
    this.boxes.set('@out', box);
    this.wireBox(box, '@out');
    if (!this.compact) {
      const sum = h('div', 'jack-row');
      sum.style.justifyContent = 'center';
      sum.append(this.jackItem('SUM', this.makeJack(`in:${VOICE_OUT}`, 'audio', 'in', '@out', 'Voice output sum'), 'in'));
      const pitch = h('div', 'jack-row');
      pitch.style.justifyContent = 'center';
      pitch.append(this.jackItem('PITCH CV', this.makeJack('mod:pitch', 'cv', 'in', '@out', 'Pitch CV input (per voice)'), 'in'));
      box.append(sum, pitch);
    } else {
      box.append(h('span', 'silk silk-dim', 'SUM + PITCH ON STRIP ▲'));
    }
    const knobs = h('div', 'ps-knobs');
    const v = this.valueKnob(lay, `${pre}voicing.depth`, 'trim', 'VOICING');
    if (v) knobs.append(v);
    box.append(knobs, h('span', 'mod-pill', 'VOICE OUT'));
    return box;
  }

  // ---- zone C -------------------------------------------------------------------------------------

  private modGrid(l: Layer): HTMLElement {
    const p = l.patch;
    const vp = p.voices[this._slot];
    const lay = this.lay(p);
    const pre = kitPrefix(p, this._slot);
    const cells: HTMLElement[] = [];
    vp.mods.forEach((m, i) => cells.push(this.modBox(l, lay, m, i === 0)));
    for (const id of ['layer.lfo1', 'layer.lfo2']) cells.push(this.layerLfoBox(l, lay, id));
    for (const s of p.layerSources.filter((x) => x.voice === this._slot)) cells.push(this.sourceBox(lay, s, pre));
    const grid = h('div', 'ps-grid ps-mods');
    grid.setAttribute('aria-label', 'Zone C: modulators and layer sources');
    grid.style.setProperty('--cols', String(gridColumns(cells.length)));
    grid.append(...cells);
    return grid;
  }

  private modBox(l: Layer, lay: Layout, m: { id: string; type: 'env' | 'lfo'; trigger?: 'note' | 'onset' }, first: boolean): HTMLElement {
    const pre = kitPrefix(l.patch, this._slot);
    const box = h('div', 'mod-box ps-mod');
    box.dataset.mod = m.id;
    this.boxes.set(m.id, box);
    this.wireBox(box, m.id);
    const label = moduleLabel(m.id);
    const head = h('div', 'ps-mod-head');
    const left = h('span', 'ps-ports');
    if (m.type === 'env') {
      const key = `${pre}${m.id}.mode`;
      const i = lay.index.get(key);
      if (i !== undefined) {
        const seg = h('div', 'seg-mini');
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', `${label} mode`);
        seg.dataset.modeKey = key;
        ['ADSR', 'DEC', '1SH'].forEach((t, k) => {
          const b = button('ps-mini', t, `${label}: ${ENV_MODES[k]}`, () => this.commitValue(key, toNorm(lay.descs[i], k), true));
          b.dataset.mode = String(k);
          seg.append(b);
        });
        left.append(seg);
      }
      const ons = button('ps-mini', 'ONS', `${label}: also restart at each sung onset`, () => {
        this.edit('setEnvTrigger', { slot: this._slot, env: m.id, trigger: m.trigger === 'onset' ? 'note' : 'onset' }, `${label} onset trigger`);
      });
      ons.setAttribute('aria-pressed', String(m.trigger === 'onset'));
      ons.classList.toggle('cyan-on', m.trigger === 'onset');
      left.append(ons);
    } else left.append(h('span', 'silk silk-dim', 'LFO'));
    const x = button('ps-x', '×', first ? 'The first envelope ends the voice and cannot be removed' : `Remove ${label} and its routes`, () => this.edit('removeMod', { slot: this._slot, id: m.id }, `× ${pillLabel(m.id)}`));
    x.disabled = first;
    const right = h('span', 'ps-ports');
    right.append(this.jackItem('OUT', this.makeJack(`src:${m.id}`, 'cv', 'out', m.id, `${label} CV output`), 'out'), x);
    head.append(left, right);
    const knobs = this.faceKnobs(lay, m.type, (param) => `${pre}${m.id}.${param}`);
    box.append(head, knobs);
    const foot = h('div', 'ps-foot');
    foot.append(this.moreButton(label, m.id, m.type, `${pre}${m.id}`));
    box.append(foot);
    box.append(h('span', 'mod-pill', pillLabel(m.id)));
    return box;
  }

  private layerLfoBox(l: Layer, lay: Layout, id: string): HTMLElement {
    const present = l.patch.lfos.some((m) => m.id === id);
    const box = h('div', `mod-box ps-mod${present ? '' : ' vacant'}`);
    box.dataset.mod = id;
    this.boxes.set(id, box);
    this.wireBox(box, id);
    const head = h('div', 'ps-mod-head');
    head.append(h('span', 'silk silk-dim', present ? 'LAYER' : 'PATCH TO ADD'), this.jackItem('OUT', this.makeJack(`src:${id}`, 'cv', 'out', id, `${moduleLabel(id)} CV output (one per layer)`), 'out'));
    const knobs = present ? this.faceKnobs(lay, 'lfo', (param) => `${id}.${param}`) : h('div', 'ps-knobs');
    box.append(head, knobs);
    if (present) {
      const foot = h('div', 'ps-foot');
      foot.append(this.moreButton(moduleLabel(id), id, 'lfo', id));
      box.append(foot);
    }
    box.append(h('span', 'mod-pill', pillLabel(id)));
    return box;
  }

  private sourceBox(lay: Layout, s: { id: string; type: 'shaped_noise' | 'grains'; drive: string }, pre: string): HTMLElement {
    const box = h('div', 'mod-box ps-mod');
    box.dataset.mod = s.id;
    this.boxes.set(s.id, box);
    this.wireBox(box, s.id);
    const label = moduleLabel(s.id);
    const head = h('div', 'ps-mod-head');
    head.append(h('span', 'silk silk-dim', `◇ ${pillLabel(s.drive)}`));
    if (s.type === 'shaped_noise') head.append(this.makeJack(`mod:bands:${pre}${s.id}.bands`, 'cv', 'in', s.id, `${label} band shape input (16-band)`, 'vowel-bus'));
    const knobs = this.faceKnobs(lay, s.type, (param) => `${pre}${s.id}.${param}`);
    box.append(head, knobs);
    if (s.type === 'shaped_noise') box.append(this.bandStrip(lay, `${pre}${s.id}`, 'bands', `${label} noise bands`));
    const foot = h('div', 'ps-foot');
    foot.append(this.moreButton(label, s.id, s.type, `${pre}${s.id}`));
    box.append(foot);
    box.append(h('span', 'mod-pill', pillLabel(s.id)));
    return box;
  }

  // ---- zone D -------------------------------------------------------------------------------------

  private fxList(l: Layer): HTMLElement {
    const p = l.patch;
    const lay = this.lay(p);
    const input = p.channel.findIndex((x) => x.type === 'input');
    const list = h('div', 'ps-fx-list');
    list.setAttribute('aria-label', 'Channel effects, in signal order');
    if (p.channel.length > 4 || this.compact) list.classList.add('two');
    p.channel.forEach((fx, i) => {
      if (fx.type === 'input') {
        const join = h('div', 'ps-join');
        join.append(h('span', '', '◆ RAW VOICE JOINS'));
        join.append(button('ps-mini', '↑', 'Move the voice join earlier', () => this.edit('moveChannelFx', { id: fx.id, to: i - 1 }, 'Move voice join')), button('ps-mini', '↓', 'Move the voice join later', () => this.edit('moveChannelFx', { id: fx.id, to: i + 1 }, 'Move voice join')));
        (join.lastElementChild as HTMLButtonElement).disabled = i === p.channel.length - 1;
        (join.children[1] as HTMLButtonElement).disabled = i === 0;
        list.append(join);
        return;
      }
      const label = moduleLabel(fx.id);
      const box = h('div', `mod-box ps-mod${fx.bypass ? ' bypassed' : ''}`);
      box.dataset.mod = fx.id;
      this.boxes.set(fx.id, box);
      this.wireBox(box, fx.id);
      const head = h('div', 'ps-mod-head');
      const byp = button(`ps-mini${fx.bypass ? ' on' : ''}`, 'BYP', `Bypass ${label} (tails ring on)`, () => this.edit('setBypass', { id: fx.id, bypass: !fx.bypass }, `${label} ${fx.bypass ? 'on' : 'bypassed'}`));
      byp.prepend(h('span', `led${fx.bypass ? ' lit' : ''}`));
      byp.style.display = 'inline-flex';
      byp.style.alignItems = 'center';
      byp.style.gap = '3px';
      byp.setAttribute('aria-pressed', String(fx.bypass));
      const moves = h('span', 'ps-ports');
      const up = button('ps-mini', '↑', `Move ${label} earlier`, () => this.edit('moveChannelFx', { id: fx.id, to: i - 1 }, `Move ${label}`));
      up.disabled = i === 0;
      const down = button('ps-mini', '↓', `Move ${label} later`, () => this.edit('moveChannelFx', { id: fx.id, to: i + 1 }, `Move ${label}`));
      down.disabled = i === p.channel.length - 1;
      moves.append(up, down);
      head.append(byp, moves);
      if (input > i) {
        const path = h('div', 'seg-mini');
        path.setAttribute('role', 'group');
        path.setAttribute('aria-label', `${label} path`);
        for (const [v, t] of [['synth', 'SYNTH'], ['raw', 'RAW']] as const) {
          const b = button('', t, `${label} runs on the ${v === 'raw' ? 'raw voice' : 'synth'} only`, () => this.edit('setFxPath', { id: fx.id, path: v }, `${label} on ${t}`));
          b.setAttribute('aria-pressed', String((fx.path ?? 'synth') === v));
          path.append(b);
        }
        head.append(path);
      }
      const x = button('ps-x', '×', `Remove ${label} and the routes into it`, () => this.edit('removeChannelFx', { id: fx.id }, `× ${pillLabel(fx.id)}`));
      head.append(x);
      const knobs = this.faceKnobs(lay, fx.type, (param) => `${fx.id}.${param}`);
      box.append(head, knobs);
      const foot = h('div', 'ps-foot');
      foot.append(this.moreButton(label, fx.id, fx.type, fx.id));
      box.append(foot);
      box.append(h('span', 'mod-pill', `${pillLabel(fx.id)}${fx.bypass ? ' · BYP' : ''}`));
      list.append(box);
    });
    if (!p.channel.length) list.append(h('div', 'mod-box vacant ps-empty', 'NO CHANNEL FX · + FX ▾'));
    return list;
  }

  private heroBox(l: Layer): HTMLElement {
    const p = l.patch;
    const lay = this.lay(p);
    const box = h('div', 'mod-box ps-hero');
    box.dataset.mod = 'output';
    this.boxes.set('output', box);
    const input = p.channel.find((x) => x.type === 'input');
    const top = h('div', 'ps-hero-row');
    if (input) {
      const blend = this.valueKnob(lay, `${input.id}.mix`, 'hero', 'VOICE ◄─► SYNTH');
      if (blend) top.append(blend);
      const trim = this.valueKnob(lay, `${input.id}.trim`, 'trim', 'V.TRIM');
      if (trim) top.append(trim);
    } else {
      const en = button('hw-btn sm cyan-on', '+ ENABLE VOICE BLEND', 'Add the raw-voice blend (an input element) to the channel', () => this.edit('addChannelFx', { type: 'input' }, '+ VOICE BLEND'));
      top.append(en);
    }
    const level = this.knobFor('level', 'std', () => new HardwareKnob({
      size: 'std', label: 'OUTPUT', ariaLabel: 'Output level', value: 0.83, defaultValue: 60 / 72,
      format: (v) => `${(v * 72 - 60).toFixed(1)} dB`,
      onInput: (v) => this.previewLayer({ level: v * 72 - 60 }), onCommit: (v) => this.commitLayer({ level: v * 72 - 60 }),
    }));
    this.knobs.set('level', { knob: level, kind: 'level', key: 'level' });
    top.append(level.el);
    const row = h('div', 'ps-hero-row');
    const pan = this.knobFor('pan', 'trim', () => new HardwareKnob({
      size: 'trim', label: 'PAN', ariaLabel: 'Pan', value: 0.5, defaultValue: 0.5,
      format: (v) => { const x = v * 2 - 1; return Math.abs(x) < 0.01 ? 'C' : `${x < 0 ? 'L' : 'R'}${Math.round(Math.abs(x) * 100)}`; },
      onInput: (v) => this.previewLayer({ pan: v * 2 - 1 }), onCommit: (v) => this.commitLayer({ pan: v * 2 - 1 }),
    }));
    this.knobs.set('pan', { knob: pan, kind: 'pan', key: 'pan' });
    row.append(pan.el);
    const width = this.valueKnob(lay, 'width', 'trim', 'WIDTH');
    if (width) row.append(width);
    const mute = button('ps-mini', 'MUTE', 'Mute this layer', () => {
      const cur = this.deps.layer();
      if (cur) this.edit('setLayer', { id: cur.id, mute: !cur.mute }, cur.mute ? 'Unmuted' : 'Muted', true);
    });
    this.refs.mute = mute;
    row.append(mute);
    const scopeWrap = h('div', 'hw-scope');
    this.scope = new MiniScope({ ariaLabel: 'Output oscilloscope' });
    scopeWrap.append(this.scope.el, h('span', 'hw-scope__tag', 'SCOPE'));
    const pads = h('div', 'touch-pads');
    const trig = button('touch-pad', '▸ TRIG', 'Trigger: play C4 through this patch while held');
    trig.addEventListener('pointerdown', (e) => { e.preventDefault(); this.trig(true); });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave'] as const) trig.addEventListener(ev, () => { if (this.trigDown) this.trig(false); });
    trig.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); this.trig(true); } });
    trig.addEventListener('keyup', (e) => { if (e.key === 'Enter' || e.key === ' ') this.trig(false); });
    const hold = button('touch-pad', '● HOLD', 'Hold (drone): keep C4 sounding while you patch', () => this.toggleHold());
    hold.setAttribute('aria-pressed', String(this.holding));
    hold.classList.toggle('on', this.holding);
    this.refs.hold = hold;
    pads.append(trig, hold);
    box.append(top, row, scopeWrap, pads, h('span', 'mod-pill', 'OUTPUT / BLEND'));
    return box;
  }

  // ---- compact strip -----------------------------------------------------------------------------

  private signalStrip(l: Layer): HTMLElement {
    const strip = h('div', 'ps-strip');
    const chain = h('span', 'ps-chain');
    this.refs.chain = chain;
    const edge = h('span', 'ps-edge', 'EDGE CV: 0');
    edge.dataset.edge = '1';
    edge.title = 'Cables whose other end sits in another bank plug in here';
    this.refs.edge = edge;
    strip.append(chain,
      this.jackItem('VOICE OUT', this.makeJack(`in:${VOICE_OUT}`, 'audio', 'in', '@out', 'Voice output sum'), 'in'),
      this.jackItem('PITCH CV', this.makeJack('mod:pitch', 'cv', 'in', '@out', 'Pitch CV input (per voice)'), 'in'),
      edge);
    this.fillChain(l);
    return strip;
  }

  private fillChain(l: Layer): void {
    const chain = this.refs.chain;
    if (!chain) return;
    const vp = l.patch.voices[this._slot];
    const audible = detectAudibleModules(l.patch, this._slot);
    let order: string[];
    try { order = runOrder(vp).map((m) => m.id); } catch { order = vp.modules.map((m) => m.id); }
    const names = order.filter((id) => audible.has(id)).map((id) => pillLabel(id).replace(/ /g, ''));
    const text = `CHAIN: ${names.length ? names.join(' → ') : '(silent)'} → OUT`;
    if (chain.textContent !== text) {
      chain.replaceChildren('CHAIN: ', ...(names.length ? names.flatMap((n, i) => (i ? [' → ', n] : [n])) : ['(silent)']), ' → ', h('strong', '', 'OUT'));
      chain.title = text;
    }
  }

  // ---- knobs ----------------------------------------------------------------------------------

  private valueKnob(lay: Layout, key: string, size: KnobSize, label?: string): HTMLElement | null {
    const i = lay.index.get(key);
    if (i === undefined) return null;
    const desc = lay.descs[i];
    const entry = `v:${key}`;
    const knob = this.knobFor(entry, size, () => new HardwareKnob({
      size, label: label ?? shortParam(key), ariaLabel: keyLabel(key), value: lay.init[i], defaultValue: lay.init[i],
      format: (v) => readout(desc, v), dataKey: key, modJack: { id: `mod:${key}` },
      onInput: (v) => this.previewValue(key, v), onCommit: (v) => this.commitValue(key, v),
    }));
    this.knobs.set(entry, { knob, kind: 'value', key, index: i });
    const jack = knob.el.querySelector<HTMLElement>('.hw-knob__jack');
    if (jack) this.registerJack(jack, `mod:${key}`, 'cv', 'in', this.moduleOfKey(key), `${keyLabel(key)} modulation input`);
    return knob.el;
  }

  private valueArgs(doc: Project, layerId: string, values: Record<string, number>) {
    const cur = doc.layers.find((x) => x.id === layerId)!;
    return { layer: cur.id, state: this.app.ui.editState(cur).id, values };
  }

  private previewValue(key: string, v: number): void {
    const l = this.deps.layer();
    if (!l) return;
    this.app.rec.move(l.id, key, v);
    this.app.previewDoc((d) => applyOps(d, commands.setValues(d, this.valueArgs(d, l.id, { [key]: v }))).doc);
  }

  private commitValue(key: string, v: number, immediate = false): void {
    const l = this.deps.layer();
    if (!l) return;
    if (this.app.rec.recording && !immediate) return; // the pass commits where the hand left it
    this.app.runRestoring(() => this.app.store.dispatch('setValues', this.valueArgs(this.app.doc, l.id, { [key]: v })));
  }

  private commitValues(values: Record<string, number>, what: string): boolean {
    const l = this.deps.layer();
    if (!l || !Object.keys(values).length) return false;
    return this.exec(what, () => this.app.store.dispatch('setValues', this.valueArgs(this.app.doc, l.id, values)));
  }

  private withMacro(l: Layer, k: number, v: number): number[] {
    const cur = this.app.ui.editState(l).macros;
    return Array.from({ length: 8 }, (_, j) => (j === k ? v : cur[j] ?? 0.5));
  }

  private previewMacro(k: number, v: number): void {
    const l = this.deps.layer();
    if (!l) return;
    this.app.previewDoc((d) => applyOps(d, commands.setState(d, { layer: l.id, id: this.app.ui.editState(l).id, macros: this.withMacro(l, k, v) })).doc);
  }

  private commitMacro(k: number, v: number): void {
    const l = this.deps.layer();
    if (!l) return;
    this.app.runRestoring(() => this.app.store.dispatch('setState', { layer: l.id, id: this.app.ui.editState(l).id, macros: this.withMacro(l, k, v) }));
  }

  private previewLayer(f: { level?: number; pan?: number; follow?: number }): void {
    const l = this.deps.layer();
    if (!l) return;
    this.app.previewDoc((d) => applyOps(d, commands.setLayer(d, { id: l.id, ...f })).doc);
  }

  private commitLayer(f: { level?: number; pan?: number; follow?: number }): void {
    const l = this.deps.layer();
    if (!l) return;
    this.app.runRestoring(() => this.app.store.dispatch('setLayer', { id: l.id, ...f }));
  }

  private renameMacro(k: number, lab: HTMLElement): void {
    const l = this.deps.layer();
    if (!l) return;
    const input = h('input', 'ps-rename');
    input.value = l.patch.macroNames?.[k] ?? '';
    input.maxLength = 24;
    input.setAttribute('aria-label', `Name of macro ${k + 1}`);
    input.placeholder = `M${k + 1}`;
    const prev = lab.textContent ?? '';
    lab.replaceChildren(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      lab.textContent = save ? (name || `M${k + 1}`).toUpperCase().slice(0, 8) : prev;
      const cur = this.deps.layer();
      if (save && cur && name !== (cur.patch.macroNames?.[k] ?? '')) this.edit('renameMacro', { index: k, name }, `Macro ${k + 1} renamed`);
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  private bandStrip(lay: Layout, base: string, param: 'tone_bands' | 'bands', label: string): HTMLElement {
    const keys = Array.from({ length: 16 }, (_, i) => `${base}.${param}.${i}`).filter((k) => lay.index.has(k));
    const strip: BandStrip = { bars: null as unknown as SpectralBars, keys, pending: {} };
    strip.bars = new SpectralBars({
      bands: keys.length || 16,
      ariaLabel: label,
      bandLabel: (i) => `${label}, band ${i + 1}`,
      onEdit: (i, v) => {
        const key = keys[i];
        if (!key) return;
        strip.pending[key] = v;
        const l = this.deps.layer();
        if (!l) return;
        const values = { ...strip.pending };
        this.app.previewDoc((d) => applyOps(d, commands.setValues(d, this.valueArgs(d, l.id, values))).doc);
      },
      onCommit: () => {
        const values = strip.pending;
        strip.pending = {};
        this.commitValues(values, `${label} drawn`);
      },
    });
    strip.bars.el.style.setProperty('--hw-bars-h', '24px');
    this.bands.push(strip);
    return strip.bars.el;
  }

  // ---- refresh (imperative, every render) ---------------------------------------------------

  private refresh(l: Layer): void {
    const p = l.patch;
    const lay = this.lay(p);
    const st = this.app.ui.editState(l);
    const section = this.app.doc.sections.find((s) => s.id === this.app.ui.sectionId);
    const clip = section && Object.prototype.hasOwnProperty.call(section.clips, l.id) ? section.clips[l.id] : undefined;
    const lanes = new Set((clip?.auto ?? []).filter((x) => x.points.length > 0).map((x) => x.target));
    const morph = [...new Set((clip?.morph ?? []).map((m) => m.state))].map((id) => l.states.find((s) => s.id === id)).filter((s) => s !== undefined);
    const recording = this.app.rec.recording;

    const updateValue = (e: KnobEntry) => {
      const i = lay.index.get(e.key);
      e.index = i;
      if (i === undefined) return;
      const v = st.values[e.key] ?? lay.init[i];
      e.knob.setValue(v, e.fmt?.(v));
      const into = routesInto(p, e.key);
      const reach = into.length ? this.modReach(l, lay, e.key, v, into) : null;
      e.knob.setModRange(reach ? reach[0] : v, reach ? reach[1] : v, into.length, into.some((x) => x.route.source.startsWith('macro')));
      let own = '';
      if (into.length) own = 'mod';
      else if (recording && e.knob.dragging) own = 'rec';
      else if (e.knob.dragging) own = 'override';
      else if (lanes.has(e.key)) own = 'auto';
      else if (morph.length > 1) {
        const vals = morph.map((s) => s.values[e.key]).filter((x): x is number => typeof x === 'number');
        if (vals.length > 1 && Math.max(...vals) - Math.min(...vals) > 1e-6) own = 'morph';
      }
      e.knob.setOwnership(own || null);
    };

    for (const e of this.knobs.values()) {
      switch (e.kind) {
        case 'value': updateValue(e); break;
        case 'macro': {
          const k = Number(e.key.slice(5)) - 1;
          e.knob.setValue(st.macros[k] ?? 0.5);
          const n = allRoutes(p).filter((x) => x.route.source === e.key).length;
          e.knob.setModRange(0, 0, 0, false);
          e.knob.setOwnership(lanes.has(e.key) ? 'auto' : null);
          e.knob.el.title = n ? `${n} route${n === 1 ? '' : 's'} from this macro` : 'No routes yet: patch its CV jack';
          break;
        }
        case 'level': e.knob.setValue((l.level + 60) / 72); break;
        case 'pan': e.knob.setValue((l.pan + 1) / 2); break;
        case 'follow': e.knob.setValue(l.follow); break;
        default: break;
      }
    }
    this.refs.macroLabels?.forEach((lab, k) => {
      if (lab.querySelector('input')) return;
      const t = (p.macroNames?.[k] || `M${k + 1}`).toUpperCase().slice(0, 8);
      if (lab.textContent !== t) lab.textContent = t;
    });

    // silent modules
    const audible = detectAudibleModules(p, this._slot);
    for (const m of p.voices[this._slot].modules) {
      const box = this.boxes.get(m.id);
      if (!box) continue;
      const silent = !audible.has(m.id);
      box.classList.toggle('ps-silent', silent);
      const tag = box.querySelector<HTMLElement>('.ps-silent-tag');
      if (tag) tag.hidden = !silent;
    }
    this.fillChain(l);

    // cost and voices
    const budget = layerBudgetNow();
    const share = (layerCost(p) + 8 * maxVoiceCost(p)) / budget;
    const voices = voiceCount(p, budget);
    if (this.refs.cost && this.refs.costFill && this.refs.costText) {
      const over = share > 1;
      this.refs.cost.classList.toggle('over', over);
      this.refs.costFill.style.width = `${Math.min(100, share * 100).toFixed(0)}%`;
      this.refs.costText.textContent = `${over ? '! ' : ''}${Math.round(share * 100)}% · ● ${voices} VOX`;
      this.refs.cost.setAttribute('aria-label', `Cost ${Math.round(share * 100)} percent of the layer budget at 8 voices; ${voices} voice${voices === 1 ? '' : 's'} at once`);
      this.refs.cost.title = 'A layer may spend what the classic patch spends with 8 voices. A heavier patch plays fewer voices at once.';
    }

    // env mode selectors
    for (const seg of this.root.querySelectorAll<HTMLElement>('[data-mode-key]')) {
      const key = seg.dataset.modeKey!;
      const i = lay.index.get(key);
      if (i === undefined) continue;
      const real = Math.round(toReal(lay.descs[i], st.values[key] ?? lay.init[i]));
      for (const b of seg.querySelectorAll<HTMLButtonElement>('button[data-mode]')) {
        const on = Number(b.dataset.mode) === real;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
      }
    }

    for (const b of this.bands) b.bars.update(b.keys.map((k) => st.values[k] ?? lay.init[lay.index.get(k)!]));
    this.syncListen(l);
    if (this.refs.mute) {
      this.refs.mute.classList.toggle('on', l.mute);
      this.refs.mute.setAttribute('aria-pressed', String(l.mute));
      this.refs.mute.textContent = l.mute ? '! MUTED' : 'MUTE';
    }
    if (this.refs.learn) {
      this.refs.learn.classList.toggle('cyan-on', !!this.learning);
      this.refs.learn.textContent = this.learning ? '● LEARNING' : 'LEARN';
    }
    if (this.refs.frz) for (const k of ['A', 'B'] as const) this.refs.frz[k].classList.toggle('violet-on', this.frz.last === k);
    if (this.ab && this.ab.showing === 'a' && this.app.doc !== this.ab.doc) this.ab.showing = 'live';
    if (this.ab && this.ab.layerId !== l.id) this.ab = null;
    this.syncAB();

    // scope model
    const pre = kitPrefix(p, this._slot);
    const vp = p.voices[this._slot];
    const norm = (key: string, fb: number) => {
      const i = lay.index.get(key);
      return i === undefined ? fb : st.values[key] ?? lay.init[i];
    };
    const filter = vp.modules.find((m) => m.type === 'filter');
    const fold = vp.modules.find((m) => m.type === 'fold');
    const osc = vp.modules.find((m) => m.type === 'osc');
    this.scopeParams = {
      cutoff: filter ? norm(`${pre}${filter.id}.cutoff`, 0.6) : 0.8,
      res: filter ? norm(`${pre}${filter.id}.res`, 0.2) : 0,
      fold: fold ? norm(`${pre}${fold.id}.amount`, 0) : 0,
      fm: osc ? norm(`${pre}${osc.id}.pm`, 0) : 0,
      level: l.mute ? 0 : clamp01((l.level + 60) / 72),
    };

    // cables and the shaper
    this.cables = this.buildCables(l);
    this.markPatched();
    this.syncDrawer(l);
    this.scheduleCables();
  }

  /** How far the routes into `key` can move it (normalized), as the Sound panel's ring computes it. */
  private modReach(l: Layer, lay: Layout, key: string, v: number, into: { route: Route; scope: Scope }[]): [number, number] {
    const st = this.app.ui.editState(l);
    const desc = lay.descs[lay.index.get(key)!];
    let lo = v, hi = v;
    for (const { route, scope } of into) {
      const ak = amountKey(l.patch, scope, route.id);
      const ai = lay.index.get(ak);
      if (ai === undefined) continue;
      const amt = toReal(lay.descs[ai], st.values[ak] ?? lay.init[ai]) * (route.unit ?? 1) * (route.group ? (route.group === 'follow' ? l.follow : l.depth[route.group]) : 1);
      const [c0, c1] = route.polarity === 'up' ? [0, 1] : route.polarity === 'down' ? [-1, 0] : [-1, 1];
      if (route.mode === 'pull') {
        const a = toNorm(desc, route.inLo), b = toNorm(desc, route.inHi);
        lo = Math.min(lo, v + Math.abs(amt) * (Math.min(a, b) - v));
        hi = Math.max(hi, v + Math.abs(amt) * (Math.max(a, b) - v));
      } else if (route.mode === 'scale') {
        lo = Math.min(lo, v * (1 + Math.min(amt * c0, amt * c1)));
        hi = Math.max(hi, v * (1 + Math.max(amt * c0, amt * c1)));
      } else {
        const d = ALL_DESCS[desc];
        const k = route.target.startsWith('oct:') && d.scale === 'log' ? amt / Math.log2(d.max / d.min) : amt;
        lo += Math.min(k * c0, k * c1);
        hi += Math.max(k * c0, k * c1);
      }
    }
    return [Math.max(0, lo), Math.min(1, hi)];
  }

  private syncListen(l: Layer): void {
    const b = this.refs.listen;
    if (!b) return;
    const on = this.deps.listening(l.id);
    b.classList.toggle('cyan-on', on);
    b.setAttribute('aria-pressed', String(on));
  }

  // ---- cables -----------------------------------------------------------------------------------

  /** Which module a value key belongs to (for SIGNAL / FOCUS). */
  private moduleOfKey(key: string): string {
    const s = key.replace(/^(bands|oct):/, '').replace(/^k[1-4*]\./, '');
    if (s === 'pitch' || s.startsWith('voicing.')) return '@out';
    if (s === 'width') return 'output';
    const lfo = /^(layer\.lfo[12])/.exec(s);
    if (lfo) return lfo[1];
    if (/^input\d*\./.test(s)) return 'output';
    return s.split('.')[0];
  }

  private moduleOfSource(source: string): string {
    if (/^macro[1-8]$/.test(source)) return 'macros';
    if (/^(voice|layer)\.(pitch|volume|openness|breath|hardness|onset|voicing|vowel|intensity)$/.test(source)) return 'sung';
    if (source.startsWith('note.') || /^(wheel|bend|pressure)$/.test(source)) return 'perf';
    return source;
  }

  /** The jack a route enters, as this faceplate names its mod inputs. */
  private targetJack(p: Patch, r: Route, scope: Scope): string {
    if (r.target === 'pitch') return 'mod:pitch';
    const pre = scope === 'layer' ? '' : kitPrefix(p, scope);
    const m = /^(bands:|oct:)?(.*)$/.exec(r.target)!;
    let t = m[2];
    if (t.startsWith('k*.')) t = kitPrefix(p, this._slot) + t.slice(3);
    else t = pre + t;
    return m[1] === 'bands:' ? `mod:bands:${t}` : `mod:${t}`;
  }

  private buildCables(l: Layer): CableView[] {
    const p = l.patch;
    const vp = p.voices[this._slot];
    const out: CableView[] = [];
    for (const c of vp.cables) {
      const pm = c.port === 'pm';
      out.push({
        id: `a:${c.from}>${c.to}:${c.port}`, kind: pm ? 'pm' : 'audio', from: `out:${c.from}`, to: `${pm ? 'pm' : 'in'}:${c.to}`,
        modules: [c.from, c.to], label: `${moduleLabel(c.from)} → ${moduleLabel(c.to)}${pm ? ' (phase)' : ''}`, port: c.port, src: c.from, dst: c.to,
      });
    }
    for (const id of vp.out) {
      out.push({ id: `a:${id}>${VOICE_OUT}:in`, kind: 'audio', from: `out:${id}`, to: `in:${VOICE_OUT}`, modules: [id, '@out'], label: `${moduleLabel(id)} → voice out`, port: 'in', src: id, dst: VOICE_OUT });
    }
    const pre = kitPrefix(p, this._slot);
    for (const { route, scope } of allRoutes(p)) {
      if (scope !== 'layer' && scope !== this._slot) continue;
      // a layer route shows on this slot's faceplate unless it names another kit slot
      if (scope === 'layer' && pre && /^k[1-4]\./.test(route.target.replace(/^(bands|oct):/, '')) && !route.target.replace(/^(bands|oct):/, '').startsWith(pre)) continue;
      const to = this.targetJack(p, route, scope);
      out.push({
        id: `r:${scope}:${route.id}`, kind: 'cv', from: `src:${route.source}`, to,
        modules: [this.moduleOfSource(route.source), this.moduleOfKey(to.slice(4))],
        collapsed: /^macro[1-8]$/.test(route.source) || HIT_SET.has(route.source),
        label: `${sourceName(route.source, p)} → ${route.target === 'pitch' ? 'pitch' : keyLabel(route.target.replace(/^(bands|oct):/, ''))}`,
        route: { scope, id: route.id },
      });
    }
    return out;
  }

  private resolveJack(id: string): JackInfo | undefined {
    const j = this.jacks.get(id);
    if (j) return j;
    const alias = sungAlias(id);
    return alias ? this.jacks.get(alias) : undefined;
  }

  /** Glow every jack that carries a cable (visible or not), so HIDE still reads. */
  private markPatched(): void {
    const patched = new Map<HTMLElement, CableKind>();
    for (const c of this.cables) {
      for (const id of [c.from, c.to]) {
        const j = this.resolveJack(id);
        if (j && !patched.has(j.el)) patched.set(j.el, c.kind);
      }
    }
    for (const j of this.jacks.values()) {
      const k = patched.get(j.el);
      j.el.classList.toggle('patched-audio', k === 'audio');
      j.el.classList.toggle('patched-cv', k === 'cv');
      j.el.classList.toggle('patched-pm', k === 'pm');
    }
  }

  private scheduleCables(): void {
    if (this.raf || this.destroyed) return;
    if (typeof requestAnimationFrame !== 'function') return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.drawCables();
    });
  }

  private visibleCables(): CableView[] {
    return filterVisibleCables(this.cables, {
      mode: this.cableMode, focus: this.hoverMod ?? this.focusMod, showMacros: this.showMacros, peek: this.peek, selected: this.selectedCable,
    });
  }

  private drawCables(): void {
    const vis = this.visibleCables();
    const sig = `${vis.map((c) => c.id).join(',')}|${this.selectedCable ?? ''}|${this.compact ? this.bank : ''}`;
    if (sig === this.visibleSig && !this.layoutDirty) return;
    this.visibleSig = sig;
    this.layoutDirty = false;
    const box = this.board.getBoundingClientRect();
    const centre = (el: HTMLElement): Pt | null => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return { x: r.left + r.width / 2 - box.left, y: r.top + r.height / 2 - box.top };
    };
    const edgeEl = this.compact ? this.refs.edge ?? null : null;
    let edges = 0;
    const nodes: SVGElement[] = [];
    this.liveCables = [];
    for (const c of vis) {
      const a = this.resolveJack(c.from);
      const b = this.resolveJack(c.to);
      let pa = a ? centre(a.el) : null;
      let pb = b ? centre(b.el) : null;
      if ((!pa || !pb) && edgeEl && (pa || pb)) {
        const pe = centre(edgeEl);
        if (pe) {
          edges++;
          if (!pa) pa = pe;
          else pb = pe;
        }
      }
      if (!pa || !pb) continue;
      const d = computeCatenaryPath(pa, pb, c.kind === 'audio' ? 0.9 : 1);
      if (!d) continue;
      const g = svgEl('g');
      g.dataset.cable = c.id;
      const sel = c.id === this.selectedCable;
      const cls = `cable-path cable-${c.kind}${sel ? ' cable-selected' : ''}${c.kind === 'cv' ? ' cable-live' : ''}`;
      const path = svgEl('path', { d, class: cls });
      g.append(path);
      if (c.kind === 'pm') g.append(svgEl('path', { d, class: 'ps-pm-core' }));
      g.append(this.plug(pa, c.kind), this.plug(pb, c.kind));
      const hit = svgEl('path', { d, class: 'cable-hit' });
      hit.dataset.cable = c.id;
      const title = svgEl('title');
      title.textContent = `${c.kind === 'cv' ? 'CV' : c.kind === 'pm' ? 'Phase mod' : 'Audio'}: ${c.label}${c.kind === 'cv' ? ' (click for the shaper)' : ' (double-click to unplug)'}`;
      hit.append(title);
      g.append(hit);
      nodes.push(g);
      if (c.route) this.liveCables.push({ el: path, scope: c.route.scope, id: c.route.id });
    }
    if (this.refs.edge) this.refs.edge.textContent = `EDGE CV: ${edges}`;
    nodes.push(this.ghost);
    this.svg.replaceChildren(...nodes);
  }

  private plug(p: Pt, kind: CableKind): SVGElement {
    if (kind === 'cv') return svgEl('rect', { x: p.x - 3.5, y: p.y - 3.5, width: 7, height: 7, class: 'plug-cv', transform: `rotate(45 ${r2(p.x)} ${r2(p.y)})` });
    if (kind === 'pm') {
      const g = svgEl('g');
      g.append(svgEl('circle', { cx: p.x, cy: p.y, r: 5, class: 'plug-pm' }), svgEl('circle', { cx: p.x, cy: p.y, r: 2.2, class: 'plug-pm' }));
      return g;
    }
    return svgEl('circle', { cx: p.x, cy: p.y, r: 4.2, class: 'plug-audio' });
  }

  private onCableClick(e: MouseEvent): void {
    const id = (e.target as Element | null)?.closest('[data-cable]')?.getAttribute('data-cable');
    if (!id) return;
    const c = this.cables.find((x) => x.id === id);
    if (!c) return;
    this.selectedCable = id;
    if (c.route) this.openRoute(c.route.scope, c.route.id);
    else {
      this.status(`${c.kind === 'pm' ? 'PHASE MOD' : 'AUDIO'} · ${c.label} · double-click the cable (or press Delete) to unplug`);
      this.visibleSig = '';
      this.scheduleCables();
    }
  }

  private onCableDblClick(e: MouseEvent): void {
    const id = (e.target as Element | null)?.closest('[data-cable]')?.getAttribute('data-cable');
    const c = id ? this.cables.find((x) => x.id === id) : undefined;
    if (c && !c.route) this.unplug(c);
  }

  private unplug(c: CableView): void {
    const l = this.deps.layer();
    if (!l) return;
    if (c.route) {
      if (this.edit('removeRoute', { scope: c.route.scope, id: c.route.id }, `UNPLUGGED · ${c.label}`)) {
        if (this.selectedRoute?.id === c.route.id) this.closeDrawer();
        this.selectedCable = null;
      }
      return;
    }
    const vp = l.patch.voices[this._slot];
    if (c.dst === VOICE_OUT) this.edit('setOutputs', { slot: this._slot, ids: vp.out.filter((x) => x !== c.src) }, `UNPLUGGED · ${c.label}`);
    else {
      const port = c.port ?? 'in';
      const from = vp.cables.filter((x) => x.to === c.dst && x.port === port).map((x) => x.from).filter((x) => x !== c.src);
      this.edit('setInputs', { slot: this._slot, id: c.dst, port, from }, `UNPLUGGED · ${c.label}`);
    }
    this.selectedCable = null;
  }

  // ---- jacks and patching --------------------------------------------------------------------

  private jackItem(label: string, jack: HTMLElement, dir: JackDir): HTMLElement {
    const item = h('span', 'jack-item');
    const tri = h('span', 'jack-tri', '▸');
    tri.setAttribute('aria-hidden', 'true');
    if (dir === 'in') item.append(tri, jack, h('span', '', label));
    else item.append(h('span', '', label), jack, tri);
    return item;
  }

  private makeJack(id: string, kind: CableKind, dir: JackDir, module: string, label: string, extra = ''): HTMLButtonElement {
    const b = h('button');
    b.type = 'button';
    const shape = extra.includes('vowel-bus') ? '' : kind === 'cv' ? 'cv-sock' : kind === 'pm' && !extra.includes('pm') ? 'pm' : '';
    b.className = ['jack', shape, extra].filter(Boolean).join(' ');
    this.registerJack(b, id, kind, dir, module, label);
    return b;
  }

  private registerJack(el: HTMLElement, id: string, kind: CableKind, dir: JackDir, module: string, label: string): void {
    el.dataset.jack = id;
    el.dataset.jkind = kind;
    el.dataset.jdir = dir;
    if (!(el instanceof HTMLButtonElement)) {
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
    }
    const kindWord = kind === 'cv' ? 'CV' : kind === 'pm' ? 'phase-mod' : 'audio';
    el.setAttribute('aria-label', `${label} (${kindWord} ${dir === 'out' ? 'output' : 'input'})`);
    el.title = `${label} · tap or drag to patch, hold to peek`;
    this.jacks.set(id, { el, kind, dir, module, label });
    if (this.wired.has(el)) return;
    this.wired.add(el);
    el.addEventListener('pointerdown', (e) => this.onJackDown(e, el));
    el.addEventListener('pointermove', (e) => this.onJackMove(e));
    el.addEventListener('pointerup', (e) => this.onJackUp(e, el));
    el.addEventListener('pointercancel', () => this.cancelPress());
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.detail === 0 && el.dataset.jack) this.tapJack(el.dataset.jack); // keyboard activation
    });
    if (!(el instanceof HTMLButtonElement)) {
      el.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && el.dataset.jack) {
          e.preventDefault();
          this.tapJack(el.dataset.jack);
        }
      });
    }
  }

  private onJackDown(e: PointerEvent, el: HTMLElement): void {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const id = el.dataset.jack;
    if (!id || this.press) return;
    e.preventDefault();
    e.stopPropagation();
    try { el.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    const press: Press = { id, pointerId: e.pointerId, x: e.clientX, y: e.clientY, moved: false, peeked: false, timer: null };
    press.timer = setTimeout(() => {
      press.timer = null;
      if (this.press !== press || press.moved) return;
      press.peeked = true;
      this.peek = id;
      this.status(`PEEK · cables on ${this.resolveJack(id)?.label ?? id}`);
      this.scheduleCables();
    }, 380);
    this.press = press;
  }

  private onJackMove(e: PointerEvent): void {
    const p = this.press;
    if (!p || e.pointerId !== p.pointerId) return;
    if (!p.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 6) {
      p.moved = true;
      if (p.timer) clearTimeout(p.timer);
      p.timer = null;
      if (p.peeked) {
        p.peeked = false;
        this.peek = null;
        this.scheduleCables();
      }
      this.arm(p.id, true);
    }
    if (p.moved) {
      const from = this.resolveJack(p.id);
      if (!from) return;
      const box = this.board.getBoundingClientRect();
      const r = from.el.getBoundingClientRect();
      const a = { x: r.left + r.width / 2 - box.left, y: r.top + r.height / 2 - box.top };
      const b = { x: e.clientX - box.left, y: e.clientY - box.top };
      this.ghost.setAttribute('d', computeCatenaryPath(a, b, 0.6));
      this.ghost.setAttribute('visibility', 'visible');
      if (this.ghost.parentNode !== this.svg) this.svg.append(this.ghost);
    }
  }

  private onJackUp(e: PointerEvent, el: HTMLElement): void {
    const p = this.press;
    if (!p || e.pointerId !== p.pointerId) return;
    if (p.timer) clearTimeout(p.timer);
    this.press = null;
    try { el.releasePointerCapture(e.pointerId); } catch { /* released */ }
    this.ghost.setAttribute('visibility', 'hidden');
    if (p.peeked) {
      this.peek = null;
      this.scheduleCables();
      return;
    }
    if (p.moved) {
      const under = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-jack]');
      const target = under?.dataset.jack;
      if (target && target !== p.id && this.root.contains(under!)) this.connect(p.id, target);
      else this.status('Cable returned to its socket. Nothing changed.');
      this.disarm();
      if (this.pendingRebuild) this.render();
      return;
    }
    this.tapJack(p.id);
  }

  private cancelPress(): void {
    const p = this.press;
    if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    this.press = null;
    this.ghost.setAttribute('visibility', 'hidden');
    if (p.peeked) this.peek = null;
    if (p.moved) this.disarm();
    this.scheduleCables();
  }

  private tapJack(id: string): void {
    if (this.armed === null) {
      this.arm(id, false);
      return;
    }
    if (this.armed === id) {
      this.disarm();
      this.status('Patching cancelled.');
      return;
    }
    const a = this.armed;
    const src = this.resolveJack(a);
    const ok = this.connect(a, id);
    // multi-patch: an armed output stays armed for the next destination
    if (ok && src?.dir === 'out' && this.jacks.has(a)) {
      this.arm(a, true);
      this.status(`${this.lastStatus} · tap more inputs, Esc to finish`);
    } else if (ok) this.disarm();
  }

  private lastStatus = '';

  private arm(id: string, quiet: boolean): void {
    const l = this.deps.layer();
    const src = this.resolveJack(id);
    if (!l || !src) return;
    this.disarm(false);
    this.armed = id;
    this.root.classList.add('is-patching');
    src.el.classList.add('armed-src');
    const p = l.patch;
    const slot = this._slot;
    let compatible = 0;
    let modTargets: Set<string> | null = null;
    const pre = kitPrefix(p, slot);
    if (src.kind === 'cv' && src.dir === 'out') {
      const source = id.slice(4);
      modTargets = new Set(listCompatibleModTargets(p, slot, source).map((t) => t.target));
    }
    for (const [jid, j] of this.jacks) {
      if (jid === id || j.dir === src.dir) continue;
      let ok = false;
      if ((src.kind === 'cv') !== (j.kind === 'cv')) ok = false;
      else if (src.kind !== 'cv' || j.kind !== 'cv') {
        const [from, to] = src.dir === 'out' ? [id, jid] : [jid, id];
        ok = this.audioVerdict(p, from, to).ok;
      } else if (modTargets) {
        const t = jid.slice(4);
        const local = t.replace(/^(bands:)?(.*)$/, (_m, b: string | undefined, k: string) => (b ?? '') + (pre && k.startsWith(pre) ? k.slice(pre.length) : k));
        ok = modTargets.has(t) || modTargets.has(local);
      } else {
        ok = canConnectMod(p, slot, jid.slice(4), id.slice(4)).ok;
      }
      j.el.classList.toggle(src.kind === 'cv' ? 'valid-tgt' : 'valid-tgt-audio', ok);
      j.el.classList.toggle('invalid-tgt', !ok);
      if (ok) compatible++;
    }
    if (!quiet) {
      this.status(`PATCHING · ${src.label} · ${compatible} compatible ${src.dir === 'out' ? 'input' : 'output'}${compatible === 1 ? '' : 's'} lit · tap one (Esc cancels)`);
    }
  }

  private disarm(redraw = true): void {
    if (this.armed === null && !this.root.classList.contains('is-patching')) return;
    this.armed = null;
    this.root.classList.remove('is-patching');
    for (const j of this.jacks.values()) j.el.classList.remove('armed-src', 'valid-tgt', 'valid-tgt-audio', 'invalid-tgt');
    if (redraw) this.scheduleCables();
  }

  private audioVerdict(p: Patch, fromJack: string, toJack: string): { ok: boolean; reason?: string; from: string; to: string; port: Port } {
    const from = fromJack.replace(/^out:/, '');
    const port: Port = toJack.startsWith('pm:') ? 'pm' : 'in';
    const to = toJack.replace(/^(in|pm):/, '');
    if (!fromJack.startsWith('out:')) return { ok: false, reason: 'start from a module\'s audio OUT', from, to, port };
    return { ...canConnectAudio(p, this._slot, from, to, port), from, to, port };
  }

  /** Patch jack `a` to jack `b`, in either direction. Every check is the Routing Capability API's. */
  private connect(a: string, b: string): boolean {
    const l = this.deps.layer();
    const A = this.resolveJack(a);
    const B = this.resolveJack(b);
    if (!l || !A || !B) return false;
    if (A.dir === B.dir) {
      this.say(`! ${A.dir === 'out' ? 'both are outputs' : 'both are inputs'}: patch an output (▸ after the socket) into an input (▸ before it)`);
      return false;
    }
    const [sId, dId] = A.dir === 'out' ? [a, b] : [b, a];
    const S = A.dir === 'out' ? A : B;
    const D = A.dir === 'out' ? B : A;
    if ((S.kind === 'cv') !== (D.kind === 'cv')) {
      this.say(S.kind === 'cv'
        ? `! ${S.label} is CV (◇): it drives a knob's MOD input or PITCH CV, not an audio input`
        : `! ${S.label} is audio (○): it feeds an audio IN, a PM input or VOICE OUT, not a CV input`);
      return false;
    }
    const p = l.patch;
    const vp = p.voices[this._slot];
    if (S.kind !== 'cv') {
      const v = this.audioVerdict(p, sId, dId);
      if (!v.ok) {
        this.say(`! ${v.reason ?? 'that cable is not allowed'}`);
        return false;
      }
      const label = `${moduleLabel(v.from)} → ${v.to === VOICE_OUT ? 'VOICE OUT' : moduleLabel(v.to)}${v.port === 'pm' ? ' (phase)' : ''}`;
      if (v.to === VOICE_OUT) return this.edit('setOutputs', { slot: this._slot, ids: [...vp.out, v.from] }, `PATCHED · ${label}`);
      const from = vp.cables.filter((c) => c.to === v.to && c.port === v.port).map((c) => c.from);
      return this.edit('setInputs', { slot: this._slot, id: v.to, port: v.port, from: [...from, v.from] }, `PATCHED · ${label}`);
    }
    const source = sId.slice(4);
    const target = dId.slice(4);
    const v = canConnectMod(p, this._slot, source, target);
    if (!v.ok || !v.target) {
      this.say(`! ${v.reason ?? 'that route is not allowed'}`);
      return false;
    }
    const before = new Set(allRoutes(p).map((x) => `${x.scope}/${x.route.id}`));
    const tLabel = target === 'pitch' ? 'PITCH' : keyLabel(target.replace(/^bands:/, ''));
    const ok = this.edit('addRoute', { slot: this._slot, route: { source, target: v.target, mode: v.mode } },
      `PATCHED · ${sourceName(source, p)} → ${tLabel}${v.mode && v.mode !== 'add' ? ` (${v.mode})` : ''} · click the cable to shape it`);
    if (ok) {
      const now = this.deps.layer();
      const added = now ? allRoutes(now.patch).find((x) => !before.has(`${x.scope}/${x.route.id}`)) : undefined;
      if (added) {
        this.selectedCable = `r:${added.scope}:${added.route.id}`;
        this.scheduleCables();
      }
    }
    return ok;
  }

  private say(msg: string): void {
    this.lastStatus = msg;
    this.status(msg);
  }

  // ---- selection / hover --------------------------------------------------------------------

  private wireBox(box: HTMLElement, id: string): void {
    box.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      if (t.closest('.hw-knob, .jack, button, .hw-bars, input, select')) return;
      this.focusMod = this.focusMod === id ? null : id;
      this.markSelected();
      this.visibleSig = '';
      this.scheduleCables();
    });
    box.addEventListener('pointerenter', () => {
      this.hoverMod = id;
      if (this.cableMode === 'focus') this.scheduleCables();
    });
    box.addEventListener('pointerleave', () => {
      if (this.hoverMod === id) this.hoverMod = null;
      if (this.cableMode === 'focus') this.scheduleCables();
    });
  }

  private markSelected(): void {
    for (const [id, box] of this.boxes) box.classList.toggle('selected-mod', id === this.focusMod);
  }

  private flash(el: HTMLElement, done?: () => void): void {
    el.classList.remove('ps-flash');
    void el.offsetWidth;
    el.classList.add('ps-flash');
    setTimeout(() => { el.classList.remove('ps-flash'); done?.(); }, 1800);
  }

  // ---- edits --------------------------------------------------------------------------------

  /** A structural edit on the current layer, one undo step. A refusal goes to the telemetry strip
   *  with a leading "!". `id` instead of `layer` for setLayer. */
  private edit(name: string, args: Record<string, unknown>, ok: string, asId = false): boolean {
    const l = this.deps.layer();
    if (!l) return false;
    const full = asId ? args : { layer: l.id, ...args };
    return this.exec(ok, () => this.app.store.dispatch(name as never, full as never));
  }

  private exec(ok: string, fn: () => unknown): boolean {
    try {
      fn();
      this.say(ok);
      return true;
    } catch (e) {
      this.say(`! ${errText(e)}`);
      this.render();
      return false;
    }
  }

  private mutate(k: number): void {
    const l = this.deps.layer();
    if (!l) return;
    const st = this.app.ui.editState(l);
    const lay = this.lay(l.patch);
    const full: Record<string, number> = {};
    lay.keys.forEach((key, i) => { full[key] = st.values[key] ?? lay.init[i]; });
    const seed = ((Date.now() & 0xffffffff) ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
    const next = mutateStateValues(l.patch, full, k, seed);
    const changed: Record<string, number> = {};
    for (const [key, v] of Object.entries(next)) if (Math.abs(v - full[key]) > 1e-6) changed[key] = v;
    const n = Object.keys(changed).length;
    if (!n) {
      this.say('✦ MUTATE · nothing to move on this patch');
      return;
    }
    this.commitValues(changed, `✦ MUTATED ${Math.round(k * 100)}% · ${n} value${n === 1 ? '' : 's'} moved · undo to go back`);
  }

  private toggleAB(keepA: boolean): void {
    const l = this.deps.layer();
    if (!l) return;
    const st = this.app.ui.editState(l);
    if (!this.ab || this.ab.stateId !== st.id) {
      const lay = this.lay(l.patch);
      const values: Record<string, number> = {};
      lay.keys.forEach((key, i) => { values[key] = st.values[key] ?? lay.init[i]; });
      this.ab = { layerId: l.id, stateId: st.id, values, macros: st.macros.slice(), showing: 'live', doc: null };
      this.say('A/B · A stored. Keep editing; press A/B to hear A (Shift+A/B keeps A, double-click forgets)');
    } else if (keepA) {
      const ab = this.ab;
      this.ab = null;
      this.exec('A/B · kept A (one undo step)', () => this.app.store.batch('Keep A', (run) => {
        run('setValues', { layer: l.id, state: ab.stateId, values: ab.values });
        run('setState', { layer: l.id, id: ab.stateId, macros: ab.macros });
      }));
    } else if (this.ab.showing === 'live') {
      const ab = this.ab;
      this.app.previewDoc((d) => {
        const one = applyOps(d, commands.setValues(d, { layer: l.id, state: ab.stateId, values: ab.values })).doc;
        return applyOps(one, commands.setState(one, { layer: l.id, id: ab.stateId, macros: ab.macros })).doc;
      });
      ab.showing = 'a';
      ab.doc = this.app.doc;
      this.say('A/B · hearing A');
    } else {
      this.app.previewDoc((d) => d);
      this.ab.showing = 'live';
      this.say('A/B · hearing B (live)');
    }
    this.syncAB();
  }

  private clearAB(): void {
    if (!this.ab) return;
    if (this.ab.showing === 'a') this.app.previewDoc((d) => d);
    this.ab = null;
    this.syncAB();
    this.say('A/B · forgot A');
  }

  private syncAB(): void {
    const b = this.refs.ab;
    if (!b) return;
    const t = !this.ab ? 'A/B' : this.ab.showing === 'a' ? 'A/B · A' : 'A/B · B';
    if (b.textContent !== t) b.textContent = t;
    b.classList.toggle('cyan-on', this.ab?.showing === 'a');
    b.classList.toggle('on', !!this.ab && this.ab.showing === 'live');
    b.setAttribute('aria-pressed', String(!!this.ab));
  }

  private applyRecipe(id: string): void {
    const l = this.deps.layer();
    if (!l) return;
    const rec = VOCAL_RECIPES.find((r) => r.id === id);
    if (!rec) return;
    let plan;
    try {
      plan = planRecipe(this.app.doc, rec, { layer: l.id, state: this.app.ui.editState(l).id, slot: this._slot });
    } catch (e) {
      this.say(`! ${errText(e)}`);
      return;
    }
    if (!plan.steps.length) {
      this.say(`! ${rec.name}: nothing applies to this patch${plan.skipped[0] ? ` (${plan.skipped[0].reason})` : ''}`);
      return;
    }
    const skipped = plan.skipped.length ? ` · ${plan.skipped.length} part${plan.skipped.length === 1 ? '' : 's'} skipped (${plan.skipped[0].reason})` : '';
    this.exec(`RECIPE · ${rec.name}: ${rec.blurb}${skipped}`, () => this.app.store.batch(`Recipe: ${rec.name}`, (run) => {
      for (const s of plan.steps) run(s.cmd, s.args as never);
    }));
  }

  private tidy(): void {
    const l = this.deps.layer();
    if (!l) return;
    this.slotMemory.delete(`${l.id}/${this._slot}`);
    this.slotsVersion++;
    this.say('TIDY · modules repacked in signal order');
    this.render();
  }

  private freezeVowel(k: 'A' | 'B'): void {
    const l = this.deps.layer();
    if (!l) return;
    const m = this.app.readMeters();
    if (!m) {
      this.say('! no live meters yet: start the audio and sing, then freeze');
      return;
    }
    const p = l.patch;
    const pre = kitPrefix(p, this._slot);
    const partials = p.voices[this._slot].modules.find((x) => x.type === 'partials');
    const noise = p.layerSources.find((s) => s.voice === this._slot && s.type === 'shaped_noise');
    const target = partials ? `${pre}${partials.id}` : noise ? `${pre}${noise.id}` : null;
    if (!target) {
      this.say('! add a partial bank (or shaped noise) to freeze a vowel into');
      return;
    }
    const bands = captureVowelBands(m);
    this.frz[k] = bands;
    const lay = this.lay(p);
    const values = Object.fromEntries(Object.entries(vowelBandValues(target, bands)).filter(([key]) => lay.index.has(key)));
    if (this.commitValues(values, `FRZ ${k} · vowel frozen into ${moduleLabel(target.replace(/^k\d\./, ''))}`)) this.frz.last = k;
    this.render();
  }

  // ---- LEARN RANGE --------------------------------------------------------------------------

  private learnRoute(l: Layer): { scope: Scope; id: string; feature: string } | null {
    const pick = (scope: Scope, id: string) => {
      const r = findRoute(l.patch, scope, id);
      const f = r ? featureOf(r.source) : null;
      return r && f ? { scope, id, feature: f } : null;
    };
    if (this.selectedRoute) {
      const s = pick(this.selectedRoute.scope, this.selectedRoute.id);
      if (s) return s;
    }
    for (const { route, scope } of allRoutes(l.patch)) {
      if (scope !== 'layer' && scope !== this._slot) continue;
      const f = featureOf(route.source);
      if (f) return { scope, id: route.id, feature: f };
    }
    return null;
  }

  private toggleLearn(): void {
    if (this.learning) {
      this.finishLearn();
      return;
    }
    const l = this.deps.layer();
    if (!l) return;
    const t = this.learnRoute(l);
    if (!t) {
      this.say('! LEARN needs a sung route: patch a SUNG CV jack (pitch … voicing) into a knob first');
      return;
    }
    this.learning = { ...t, learner: new RangeLearner(), until: performance.now() + 12000 };
    this.say(`● LEARN · sing ${t.feature === 'pitch' ? 'low → high' : 'soft → loud'} now; press LEARN again to set the range (12 s max)`);
    this.render();
  }

  private finishLearn(): void {
    const lr = this.learning;
    this.learning = null;
    const l = this.deps.layer();
    if (!lr || !l) {
      this.render();
      return;
    }
    const range = lr.learner.finish();
    if (!range) {
      this.say(`! LEARN heard too little ${lr.feature} movement (${lr.learner.count} samples). Listen on? Sing a wider range and try again.`);
      this.render();
      return;
    }
    const lo = Math.round(range.inLo * 1000) / 1000, hi = Math.round(range.inHi * 1000) / 1000;
    this.edit('setRoute', { scope: lr.scope, id: lr.id, fields: { inLo: lo, inHi: hi } }, `LEARNED · ${lr.feature} range ${fmtNum(lo)} to ${fmtNum(hi)}`);
  }

  // ---- TRIG / HOLD --------------------------------------------------------------------------

  private async startNote(): Promise<boolean> {
    const app = this.app;
    const host = app.host ?? (await app.wake());
    if (!host || this.destroyed) {
      if (!host) this.say('! the audio is off: press Start (or any play key) first');
      return false;
    }
    if (this.layIndex < 0) return false;
    // The wake above can take a while on a cold engine: if HOLD was switched off (or TRIG released) in the
    // meantime, nobody wants this note any more; starting it would leave a stuck C4 drone with the LED off.
    if (!noteStillWanted(this.holding, this.trigDown)) return false;
    if (this.sounding) host.noteOff(this.sounding.layer, C4);
    host.noteOn(this.layIndex, C4, this._slot, 0.8);
    this.sounding = { layer: this.layIndex, slot: this._slot };
    return true;
  }

  private releaseNote(): void {
    const s = this.sounding;
    this.sounding = null;
    if (s) this.app.host?.noteOff(s.layer, C4);
  }

  private trig(down: boolean): void {
    this.trigDown = down;
    if (down) {
      void this.startNote().then((ok) => {
        if (ok && !this.trigDown && !this.holding) this.releaseNote();
      });
      this.status('▸ TRIG · C4');
    } else if (!this.holding) this.releaseNote();
  }

  private toggleHold(): void {
    this.holding = !this.holding;
    if (this.holding) void this.startNote().then((ok) => { if (!ok) this.setHold(false); });
    else this.releaseNote();
    this.setHold(this.holding);
    this.status(this.holding ? '● HOLD · C4 drones while you patch' : 'HOLD off');
  }

  private setHold(on: boolean): void {
    this.holding = on;
    const b = this.refs.hold;
    if (b) {
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  // ---- popovers and menus -------------------------------------------------------------------

  private openPop(anchor: HTMLElement, title: string, fill: (body: HTMLElement) => void): void {
    this.closePop();
    this.closeMenu();
    const before = new Set(this.knobs.keys());
    const el = h('div', 'ps-pop');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', title);
    const head = h('div', 'ps-pop-head');
    head.append(h('span', 'silk', title), button('ps-mini', '×', `Close ${title}`, () => this.closePop()));
    const body = h('div', 'ps-knobs');
    el.append(head, body);
    fill(body);
    this.board.append(el);
    const box = this.board.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    const w = el.offsetWidth, ht = el.offsetHeight;
    let x = a.left - box.left + a.width / 2 - w / 2;
    let y = a.bottom - box.top + 6;
    if (y + ht > box.height - 6) y = Math.max(6, a.top - box.top - ht - 6);
    x = Math.min(Math.max(6, x), Math.max(6, box.width - w - 6));
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    this.pop = { el, keys: [...this.knobs.keys()].filter((k) => !before.has(k)), anchor };
    const l = this.deps.layer();
    if (l) this.refresh(l);
    this.layoutDirty = true;
    this.scheduleCables();
    (el.querySelector<HTMLElement>('[role="slider"], button') ?? el).focus();
  }

  private closePop(): void {
    const pop = this.pop;
    if (!pop) return;
    this.pop = null;
    for (const k of pop.keys) {
      this.knobs.get(k)?.knob.destroy();
      this.knobs.delete(k);
    }
    for (const [id, j] of [...this.jacks]) if (pop.el.contains(j.el)) this.jacks.delete(id);
    pop.el.remove();
    this.layoutDirty = true;
    this.scheduleCables();
    if (pop.anchor.isConnected) pop.anchor.focus();
  }

  private openMore(anchor: HTMLElement, id: string, type: string, base: string): void {
    const l = this.deps.layer();
    if (!l) return;
    const lay = this.lay(l.patch);
    // Face knobs that did not fit the card move into the popover: retire their face twin first so each
    // key has exactly one live knob (and one registered modulation jack).
    const knobsEl = anchor.closest('.ps-mod')?.querySelector<HTMLElement>(':scope > .ps-knobs[data-fit]');
    const dropped = (knobsEl?.dataset.gone ?? '').split(',').filter(Boolean);
    for (const el of knobsEl ? [...knobsEl.children] : []) {
      if (!(el instanceof HTMLElement) || !el.dataset.param || !el.hidden) continue;
      const param = el.dataset.param;
      if (!dropped.includes(param)) dropped.push(param);
      this.knobs.get(`v:${base}.${param}`)?.knob.destroy();
      this.knobs.delete(`v:${base}.${param}`);
      this.jacks.delete(`mod:${base}.${param}`);
    }
    if (knobsEl) knobsEl.dataset.gone = dropped.join(',');
    this.openPop(anchor, `${pillLabel(id)} · MORE`, (body) => {
      for (const param of [...dropped, ...moreParams(type)]) {
        const el = this.valueKnob(lay, `${base}.${param}`, 'trim');
        if (el) body.append(el);
      }
    });
  }

  private openHitShape(anchor: HTMLElement): void {
    const l = this.deps.layer();
    if (!l) return;
    this.openPop(anchor, 'HIT SHAPE', (body) => {
      const grid = h('div', 'ps-cv-grid');
      grid.style.width = '220px';
      for (const [s, t] of HIT_SHAPE) {
        const pin = h('div', 'ps-cv-pin');
        pin.append(h('span', '', t), this.makeJack(`src:${s}`, 'cv', 'out', 'perf', sourceName(s, l.patch)));
        grid.append(pin);
      }
      const follow = new HardwareKnob({
        size: 'trim', label: 'FOLLOW', ariaLabel: 'Hit-shape follow', value: l.follow, defaultValue: 0,
        onInput: (v) => this.previewLayer({ follow: v }), onCommit: (v) => this.commitLayer({ follow: v }),
      });
      this.knobs.set('follow', { knob: follow, kind: 'follow', key: 'follow' });
      body.append(grid, follow.el);
    });
  }

  private openMenu(anchor: HTMLElement, items: { label: string; disabled?: boolean; why?: string; title?: string; run: () => void }[]): void {
    if (this.menu?.anchor === anchor) {
      this.closeMenu();
      return;
    }
    this.closeMenu();
    const el = h('div', 'ps-menu');
    el.setAttribute('role', 'menu');
    for (const it of items) {
      const b = button('hw-btn sm', it.label);
      b.setAttribute('role', 'menuitem');
      if (it.title) b.title = it.title;
      if (it.disabled) {
        b.setAttribute('aria-disabled', 'true');
        b.title = `! ${it.why ?? 'not available'}`;
      }
      b.addEventListener('click', () => {
        if (it.disabled) {
          this.say(`! ${it.why ?? 'not available'}`);
          return;
        }
        this.closeMenu();
        it.run();
      });
      el.append(b);
    }
    el.addEventListener('keydown', (e) => {
      const btns = [...el.querySelectorAll<HTMLButtonElement>('button')];
      const i = btns.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length]?.focus(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length]?.focus(); }
    });
    this.root.append(el);
    const box = this.root.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    el.style.left = `${Math.min(Math.max(4, a.left - box.left), Math.max(4, box.width - el.offsetWidth - 4))}px`;
    el.style.top = `${a.bottom - box.top + 4}px`;
    anchor.setAttribute('aria-expanded', 'true');
    this.menu = { el, anchor };
    el.querySelector<HTMLButtonElement>('button')?.focus();
  }

  private closeMenu(): void {
    const m = this.menu;
    if (!m) return;
    this.menu = null;
    m.anchor.setAttribute('aria-expanded', 'false');
    m.el.remove();
  }

  private onDocDown(e: PointerEvent): void {
    const t = e.target as Node | null;
    if (this.menu && t && !this.menu.el.contains(t) && !this.menu.anchor.contains(t)) this.closeMenu();
    if (this.pop && t && !this.pop.el.contains(t) && !this.pop.anchor.contains(t) && !(t instanceof Element && t.closest('[data-jack]'))) this.closePop();
  }

  private onKey(e: KeyboardEvent): void {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement;
    if (e.key === 'Escape') {
      if (this.menu) { this.closeMenu(); e.preventDefault(); return; }
      if (this.armed !== null) { this.disarm(); this.status('Patching cancelled.'); e.preventDefault(); return; }
      if (this.pop) { this.closePop(); e.preventDefault(); return; }
      if (this.selectedRoute && this.drawer.contains(e.target as Node)) { this.closeDrawer(); e.preventDefault(); return; }
      if (this.selectedCable) { this.selectedCable = null; this.scheduleCables(); }
      return;
    }
    if (e.key === 'Delete' && !typing && this.selectedCable) {
      const c = this.cables.find((x) => x.id === this.selectedCable);
      if (c) {
        e.preventDefault();
        this.unplug(c);
      }
    }
  }

  // ---- shaper drawer ------------------------------------------------------------------------

  private openRoute(scope: Scope, id: string): void {
    this.selectedRoute = { scope, id };
    this.selectedCable = `r:${scope}:${id}`;
    if (typeof scope === 'number' && scope !== this._slot) this.slot = scope;
    const l = this.deps.layer();
    if (l) this.syncDrawer(l);
    this.visibleSig = '';
    this.scheduleCables();
    this.drawer.querySelector<HTMLElement>('[role="slider"]')?.focus({ preventScroll: true });
  }

  private closeDrawer(): void {
    if (this.learning && this.selectedRoute && this.learning.id === this.selectedRoute.id) this.learning = null;
    this.selectedRoute = null;
    this.shaper = null;
    for (const e of this.drawerKnobs.values()) e.knob.destroy();
    this.drawerKnobs.clear();
    this.drawer.replaceChildren();
    this.drawer.classList.add('hidden');
  }

  private syncDrawer(l: Layer): void {
    const sel = this.selectedRoute;
    if (!sel) {
      if (!this.drawer.classList.contains('hidden')) this.closeDrawer();
      return;
    }
    const r = findRoute(l.patch, sel.scope, sel.id);
    if (!r) {
      this.closeDrawer();
      return;
    }
    const busy = (this.shaper?.drag ?? -1) >= 0 || [...this.drawerKnobs.values()].some((e) => e.knob.dragging);
    if (!this.shaper || this.shaper.id !== sel.id || this.shaper.scope !== sel.scope || (this.shaper.route !== r && !busy)) this.buildDrawer(l, sel.scope, r);
    const sh = this.shaper;
    if (!sh) return;
    const lay = this.lay(l.patch);
    const st = this.app.ui.editState(l);
    for (const e of this.drawerKnobs.values()) {
      if (e.kind === 'value') {
        const i = lay.index.get(e.key);
        if (i === undefined) continue;
        const v = st.values[e.key] ?? lay.init[i];
        e.knob.setValue(v, e.fmt?.(v));
      } else if (e.kind === 'bend') e.knob.setValue((r.bend + 1) / 2);
    }
    const ak = amountKey(l.patch, sel.scope, sel.id);
    const ai = lay.index.get(ak);
    const amount = ai === undefined ? 0 : toReal(lay.descs[ai], st.values[ak] ?? lay.init[ai]);
    const bypassed = isRouteBypassed(amount, this.bypassMem.get(`${l.id}/${sel.scope}/${sel.id}`));
    sh.bypass.classList.toggle('on', bypassed);
    sh.bypass.setAttribute('aria-pressed', String(bypassed));
    sh.bypass.textContent = bypassed ? '● BYPASSED' : 'BYPASS';
    sh.learn.classList.toggle('cyan-on', this.learning?.id === sel.id);
    sh.learn.textContent = this.learning?.id === sel.id ? '● LEARN' : 'LEARN';
  }

  private buildDrawer(l: Layer, scope: Scope, r: Route): void {
    for (const e of this.drawerKnobs.values()) e.knob.destroy();
    this.drawerKnobs.clear();
    const p = l.patch;
    const lay = this.lay(p);
    const d = this.drawer;
    d.classList.remove('hidden');
    const set = (fields: RouteFields, commit: boolean, what = 'Shaper') => {
      const args = { layer: l.id, scope, id: r.id, fields };
      if (commit) return this.exec(`${what} · ${sourceName(r.source, p)}`, () => this.app.store.dispatch('setRoute', args));
      this.app.previewDoc((doc) => applyOps(doc, commands.setRoute(doc, args)).doc);
      return true;
    };

    // 1. curve OLED
    const curveBox = h('div', 'shaper-curve-box');
    const canvas = h('canvas', 'ps-curve');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Shaper curve. Click to add a point, drag to move it, double-click to remove it. The dashed line is the live output.');
    curveBox.append(canvas);
    const css = getComputedStyle(this.root);
    const col = (v: string, fb: string) => css.getPropertyValue(v).trim() || fb;
    const sh: ShaperView = {
      scope, id: r.id, route: r, canvas, pts: r.points ? r.points.map((q) => [q[0], q[1]] as [number, number]) : null, drag: -1, lastY: '',
      colors: { line: col('--hw-glass-line', '#2d3c50'), curve: col('--hw-glass-cyan', '#38d9ff'), point: col('--hw-glass-ink', '#eef2f6'), live: col('--hw-glass-amber', '#ffd166'), grid: 'rgba(160,190,220,0.12)' },
      inLo: h('input', 'hw-input'), inHi: h('input', 'hw-input'), rise: h('input', 'hw-input'), fall: h('input', 'hw-input'),
      bypass: button('shaper-pill', 'BYPASS', 'Bypass this route (remembers its amount)', () => this.toggleBypass()),
      learn: button('shaper-pill', 'LEARN', 'Learn the input range from your voice', () => {
        if (this.learning) { this.finishLearn(); return; }
        const f = featureOf(r.source);
        if (!f) { this.say(`! LEARN reads a sung feature; ${sourceName(r.source, p)} is not one`); return; }
        this.learning = { scope, id: r.id, feature: f, learner: new RangeLearner(), until: performance.now() + 12000 };
        this.say(`● LEARN · sing ${f === 'pitch' ? 'low → high' : 'soft → loud'}; press LEARN again to set the range`);
        this.render();
      }),
    };
    this.shaper = sh;
    const at = (e: PointerEvent): [number, number] => {
      const b = canvas.getBoundingClientRect();
      return [clamp01((e.clientX - b.left) / Math.max(1, b.width)), clamp01(1 - (e.clientY - b.top) / Math.max(1, b.height))];
    };
    const near = (x: number, y: number) => (sh.pts ?? []).findIndex((q) => Math.abs(q[0] - x) < 0.05 && Math.abs(q[1] - y) < 0.08);
    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      const [x, y] = at(e);
      sh.pts ??= [[0, 0], [1, 1]];
      sh.drag = near(x, y);
      if (sh.drag < 0 && sh.pts.length < 8) {
        sh.pts.push([x, y]);
        sh.pts.sort((a, b) => a[0] - b[0]);
        sh.drag = sh.pts.findIndex((q) => q[0] === x && q[1] === y);
      }
      try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
      this.paintCurve(sh, NaN);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (sh.drag < 0 || !sh.pts) return;
      const [x, y] = at(e);
      const lo = sh.drag > 0 ? sh.pts[sh.drag - 1][0] : 0, hi = sh.drag < sh.pts.length - 1 ? sh.pts[sh.drag + 1][0] : 1;
      sh.pts[sh.drag] = [Math.min(hi, Math.max(lo, x)), y];
      this.paintCurve(sh, NaN);
      set({ points: sh.pts.map((q) => [q[0], q[1]]) }, false);
    });
    const up = () => {
      if (sh.drag < 0) return;
      sh.drag = -1;
      set({ points: sh.pts ? sh.pts.map((q) => [q[0], q[1]]) : null }, true, 'Curve');
    };
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('dblclick', (e) => {
      if (!sh.pts) return;
      const b = canvas.getBoundingClientRect();
      const x = clamp01((e.clientX - b.left) / Math.max(1, b.width)), y = clamp01(1 - (e.clientY - b.top) / Math.max(1, b.height));
      const k = near(x, y);
      if (k >= 0 && sh.pts.length > 2) {
        sh.pts.splice(k, 1);
        set({ points: sh.pts.map((q) => [q[0], q[1]]) }, true, 'Point removed');
      }
    });

    // 2. hero amount
    const amountCol = h('div', 'ps-dcol');
    const ak = amountKey(p, scope, r.id);
    const ai = lay.index.get(ak);
    if (ai !== undefined) {
      const desc = lay.descs[ai];
      const fmt = (v: number) => { const x = toReal(desc, v); return `${x >= 0 ? '+' : ''}${x.toFixed(2)}${r.mode === 'scale' ? ' ×' : ''}`; };
      const k = new HardwareKnob({
        size: 'hero', label: 'AMOUNT', ariaLabel: 'Route amount, -1 to +1', value: lay.init[ai], defaultValue: amountNorm(0), format: fmt,
        onInput: (v) => this.previewValue(ak, v), onCommit: (v) => this.commitValue(ak, v),
      });
      this.drawerKnobs.set('amount', { knob: k, kind: 'value', key: ak, fmt });
      amountCol.append(k.el);
    }
    const bend = new HardwareKnob({
      size: 'trim', label: 'BEND', ariaLabel: 'Curve bend', value: (r.bend + 1) / 2, defaultValue: 0.5,
      format: (v) => `${v * 2 - 1 >= 0 ? '+' : ''}${(v * 2 - 1).toFixed(2)}`,
      onInput: (v) => {
        sh.route = { ...sh.route, bend: v * 2 - 1 };
        this.paintCurve(sh, NaN);
        set({ bend: v * 2 - 1 }, false);
      },
      onCommit: (v) => set({ bend: Math.round((v * 2 - 1) * 1000) / 1000 }, true, 'Bend'),
    });
    this.drawerKnobs.set('bend', { knob: bend, kind: 'bend', key: 'bend' });
    amountCol.append(bend.el);

    // 3. fields
    const fields = h('div', 'ps-fields');
    const title = h('div', 'ps-dtitle', `◇ ${sourceName(r.source, p)} → ${r.target === 'pitch' ? 'PITCH' : keyLabel(r.target.replace(/^(bands|oct):/, ''))}${scope === 'layer' ? ' · LAYER' : ''}`);
    fields.append(title);
    const field = (label: string, ...els: HTMLElement[]) => {
      const f = h('label', 'ps-field');
      f.append(h('span', 'silk silk-dim', label), ...els);
      fields.append(f);
      return f;
    };
    const num = (input: HTMLInputElement, v: number, step: number, name: 'inLo' | 'inHi' | 'riseMs' | 'fallMs', label: string) => {
      input.type = 'number';
      input.step = String(step);
      input.value = String(v);
      input.name = `ps-shaper-${name}`;
      input.addEventListener('change', () => {
        const x = Number(input.value);
        if (!Number.isFinite(x)) { this.say(`! ${label} must be a number`); return; }
        set({ [name]: x } as RouteFields, true, label);
      });
      input.addEventListener('keydown', (e) => e.stopPropagation());
    };
    const pitchy = /pitch/.test(r.source);
    num(sh.inLo, r.inLo, pitchy ? 100 : 0.01, 'inLo', 'IN LO');
    num(sh.inHi, r.inHi, pitchy ? 100 : 0.01, 'inHi', 'IN HI');
    num(sh.rise, r.riseMs, 1, 'riseMs', 'RISE ms');
    num(sh.fall, r.fallMs, 1, 'fallMs', 'FALL ms');
    field('IN LO', sh.inLo);
    field('IN HI', sh.inHi);
    const learnWrap = h('div', 'ps-field');
    learnWrap.append(h('span', 'silk silk-dim', 'RANGE'), sh.learn);
    fields.append(learnWrap);
    field('RISE ms', sh.rise);
    field('FALL ms', sh.fall);
    const seg = <T extends string>(label: string, value: T, opts: [T, string, string][], pick: (v: T) => void, allowed?: (v: T) => string | null) => {
      const g = h('div', 'seg-mini');
      g.setAttribute('role', 'group');
      g.setAttribute('aria-label', label);
      for (const [v, t, long] of opts) {
        const why = allowed?.(v) ?? null;
        const b = button('', t, why ? `! ${why}` : long, () => (why ? this.say(`! ${why}`) : pick(v)));
        b.setAttribute('aria-pressed', String(v === value));
        if (why) b.setAttribute('aria-disabled', 'true');
        g.append(b);
      }
      const wrap = h('div', 'ps-field');
      wrap.append(h('span', 'silk silk-dim', label), g);
      fields.append(wrap);
    };
    seg('POL', r.polarity, [['up', 'UP', 'Up: 0 to +1'], ['down', 'DN', 'Down: -1 to 0'], ['both', '±', 'Both: -1 to +1']], (v) => set({ polarity: v }, true, 'Polarity'));
    const modeWhy = (m: Route['mode']): string | null => {
      try {
        checkRoute(p, { ...r, mode: m }, scope);
        return null;
      } catch (e) {
        return errText(e);
      }
    };
    seg('MODE', r.mode, [['add', 'ADD', 'Add to the value'], ['scale', 'SCL', 'Scale a gain, level or mix'], ['pull', 'PUL', 'Pull toward the source']], (v) => set({ mode: v }, true, 'Mode'), modeWhy);
    if (scope !== 'layer') {
      seg('LATCH', r.latch ? 'on' : 'off', [['off', 'FREE', 'Follow the source all through the note'], ['on', 'LATCH', 'Hold the value from the note start']], (v) => set({ latch: v === 'on' }, true, 'Latch'));
    }
    const select = (label: string, value: string, opts: [string, string][], name: 'group' | 'via') => {
      const s = h('select', 'hw-input');
      s.name = `ps-shaper-${name}`;
      s.setAttribute('aria-label', label);
      for (const [v, t] of opts) {
        const o = h('option', '', t);
        o.value = v;
        s.append(o);
      }
      s.value = value;
      s.addEventListener('change', () => set({ [name]: s.value === '' ? null : s.value } as RouteFields, true, label));
      s.addEventListener('keydown', (e) => e.stopPropagation());
      field(label, s);
    };
    select('GROUP', r.group ?? '', [['', 'none'], ['loud', 'loud'], ['open', 'open'], ['hard', 'hard'], ['breath', 'breath'], ['mouth', 'mouth'], ['follow', 'follow']], 'group');
    const vp = p.voices[typeof scope === 'number' ? scope : this._slot];
    const vias = [...vp.mods.map((m) => m.id), ...['note.velocity', 'note.hardness', 'voice.volume', 'voice.openness', 'voice.breath', 'voice.hardness', 'voice.intensity'],
      ...['macro1', 'macro2', 'macro3', 'macro4', 'macro5', 'macro6', 'macro7', 'macro8', 'wheel', 'pressure', 'layer.lfo1', 'layer.lfo2', 'layer.volume', 'layer.openness', 'layer.intensity']]
      .filter((s) => s !== r.source && (scope !== 'layer' || isLayerSource(s)));
    select('VIA', r.via ?? '', [['', 'none'], ...vias.map((s) => [s, sourceName(s, p)] as [string, string])], 'via');

    // 4. actions
    const actions = h('div', 'ps-actions');
    const copy = button('shaper-pill', 'COPY', 'Copy this shaper', () => {
      const f: Record<string, unknown> = {};
      for (const k of SHAPER_FIELDS) {
        const v = (sh.route as unknown as Record<string, unknown>)[k];
        if (v !== undefined) f[k] = k === 'points' && Array.isArray(v) ? v.map((q: [number, number]) => [q[0], q[1]]) : v;
      }
      this.clipboard = f as RouteFields;
      this.say('SHAPER COPIED');
    });
    const paste = button('shaper-pill', 'PASTE', 'Paste the copied shaper onto this route', () => {
      if (!this.clipboard) { this.say('! nothing copied yet: COPY a shaper first'); return; }
      const all = { ...this.clipboard };
      if (scope === 'layer') delete all.latch;
      try {
        this.app.store.dispatch('setRoute', { layer: l.id, scope, id: r.id, fields: all });
        this.say('SHAPER PASTED');
      } catch {
        const safe = { ...all };
        delete safe.mode;
        delete safe.via;
        delete safe.unit;
        this.exec('SHAPER PASTED (range and curve; mode and via did not fit this route)', () => this.app.store.dispatch('setRoute', { layer: l.id, scope, id: r.id, fields: safe }));
      }
    });
    const unplug = button('shaper-pill', '! UNPLUG', 'Remove this route', () => {
      if (this.edit('removeRoute', { scope, id: r.id }, `UNPLUGGED · ${sourceName(r.source, p)}`)) {
        this.selectedCable = null;
        this.closeDrawer();
      }
    });
    const close = button('shaper-pill', '× CLOSE', 'Close the shaper', () => { this.closeDrawer(); this.scheduleCables(); });
    actions.append(sh.bypass, copy, paste, unplug, close);

    d.replaceChildren(curveBox, amountCol, fields, actions);
    requestAnimationFrame(() => this.paintCurve(sh, NaN));
  }

  private toggleBypass(): void {
    const l = this.deps.layer();
    const sel = this.selectedRoute;
    if (!l || !sel) return;
    const lay = this.lay(l.patch);
    const ak = amountKey(l.patch, sel.scope, sel.id);
    const ai = lay.index.get(ak);
    if (ai === undefined) return;
    const st = this.app.ui.editState(l);
    const cur = toReal(lay.descs[ai], st.values[ak] ?? lay.init[ai]);
    const memKey = `${l.id}/${sel.scope}/${sel.id}`;
    const t = computeRouteBypassToggle(cur, this.bypassMem.get(memKey));
    if (!t.changed) {
      this.say('! this route\'s amount is already 0: turn AMOUNT up first');
      return;
    }
    if (this.commitValues({ [ak]: amountNorm(t.amount) }, t.bypassed ? `ROUTE BYPASSED · amount ${fmtNum(cur)} remembered` : `ROUTE ON · amount ${fmtNum(t.amount)} restored`)) {
      if (t.remembered === null) this.bypassMem.delete(memKey);
      else this.bypassMem.set(memKey, t.remembered);
      this.render();
    }
  }

  private paintCurve(sh: ShaperView, liveY: number): void {
    const c = sh.canvas;
    const g = c.getContext('2d');
    if (!g) return;
    const dpr = Math.min(3, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1);
    const w = Math.max(1, Math.round(c.clientWidth)), ht = Math.max(1, Math.round(c.clientHeight));
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(ht * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(ht * dpr);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, ht);
    g.strokeStyle = sh.colors.grid;
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 1; i < 4; i++) {
      const x = Math.round((w * i) / 4) + 0.5, y = Math.round((ht * i) / 4) + 0.5;
      g.moveTo(x, 0); g.lineTo(x, ht);
      g.moveTo(0, y); g.lineTo(w, y);
    }
    g.stroke();
    const r = { bend: sh.route.bend, points: sh.pts };
    g.strokeStyle = sh.colors.curve;
    g.lineWidth = 2;
    g.beginPath();
    for (let x = 0; x <= w; x++) {
      const y = curveAt(r, x / w);
      if (x === 0) g.moveTo(x, ht - y * ht);
      else g.lineTo(x, ht - y * ht);
    }
    g.stroke();
    g.fillStyle = sh.colors.point;
    for (const q of sh.pts ?? []) g.fillRect(q[0] * w - 3, ht - q[1] * ht - 3, 6, 6);
    if (Number.isFinite(liveY)) {
      // the live output: a dashed line (pattern, not colour alone) with a diamond on the left edge
      const y = ht - clamp01(liveY) * ht;
      g.strokeStyle = sh.colors.live;
      g.setLineDash([4, 3]);
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(w, y);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = sh.colors.live;
      g.beginPath();
      g.moveTo(4, y - 4); g.lineTo(8, y); g.lineTo(4, y + 4); g.lineTo(0, y);
      g.closePath();
      g.fill();
    }
  }
}

const fmtNum = (x: number): string => (Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 1 ? x.toFixed(2) : x.toFixed(3));
