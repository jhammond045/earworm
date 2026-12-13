// Side 3 of the hardware UI: PERFORM (docs/ui-v2/02 section 4, 05 "Perform Becomes Genuinely
// Playable"). A drop-in upgrade of app/perform.ts (PerformPanel): everything that panel does is
// kept (Web MIDI, MIDI Learn and the per-device default map in settings, MIDI channel to layer
// routing, QWERTY playing with Z/X for the octave, scenes, the XY pad, the eight macros, the
// wheel / bend / pressure stand-ins, the recording hooks, the note-to-engine timing), on a tactile
// zero-scrollbar stage:
//
//   bezel    layer pads 1..8, LISTEN, ARM, REC, MIDI status, CONNECT, LEARN, MAP (a popover with the
//            learned map, channel routing, MIDI pickup and the latency readout)
//   upper    EXPRESSION & VOCAL (LED meters, BEND / MOD / PRESS ribbons, HOLD, V-FREEZE),
//            X/Y PAD (FREE | SPRING | LATCH, phosphor trail), SCENES (4x2 pads, NOW | BEAT | BAR
//            launch, MORPH knob) and the macro knobs (with VOICE <-> SYNTH when the patch has an input)
//   deck     an overlapping piano (KEYS), a scale-locked pad grid (ISO), or four MPC kit pads
//
// Stable DOM: the structure is built once. A render only paints values and rebuilds the one piece
// whose own signature changed, and never the keys, ribbons or pad while a finger is on them.
// Every key, pad and ribbon owns its pointerId (pointer capture), so a note held with one finger
// survives another finger on the XY pad or a knob.
//
// Colour: amber = active / selected, cyan = modulation / voice / MIDI, violet = special /
// pressure, coral = danger / record, always with a glyph or a label (never red against green).

import { MACRO_NAMES } from '../gen/params';
import { M_BPM, M_LISTEN, M_PLAYING, M_SECTION, M_SECTION_POS, MSG_MORPH_TO, MSG_SET_PERF } from '../m1/protocol';
import { SLOT_NAMES } from '../m2/sounds';
import type { App } from '../m3/app';
import { typingIn } from '../m3/hold';
import { isTypingTarget } from '../ui/layout';
import { applyOps } from '../project/patch';
import { commands } from '../project/commands';
import type { Kv } from '../project/persist';
import { INSTRUMENTS, MAX_CHANNELS, MIDI_CHANNELS, PPQ, SCENE_MS, type CaptureMode, type Instrument, type Layer, type PerfTarget, type Project } from '../project/types';
import { captureOf, patchVoices, polyChannels, withInstrument } from '../record/poly';
import { inputAt, layoutOf } from '../synth/patch';
import { captureVowelBands, vowelBandValues } from '../synth/recipes';
import { HardwareKnob } from '../ui/knob';
import { channelLayer, mappedTarget, MOD_WHEEL_CC, notePlays, noteCents, parseMidi, percentile, toDefault, type DefaultMapping } from '../perform/midi';
import { keyLabel, layerFeature, noteName } from './synth-ui';
import { helpButton } from './help';

// ---------------------------------------------------------------------------------------------
// Pure helpers (unit tested in perform-side.test.ts)
// ---------------------------------------------------------------------------------------------

const clamp01 = (v: number): number => (v > 1 ? 1 : v >= 0 ? v : 0);
const NOTE_LETTERS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BLACK_PC = new Set([1, 3, 6, 8, 10]);

/** The computer keyboard in Perform: a chromatic octave from C on the home row and the row above,
 *  and the first four home keys for a beat layer's kit slots (as in PerformPanel). */
export const QWERTY_KEYS = ['KeyA', 'KeyW', 'KeyS', 'KeyE', 'KeyD', 'KeyF', 'KeyT', 'KeyG', 'KeyY', 'KeyH', 'KeyU', 'KeyJ', 'KeyK'] as const;
export const QWERTY_PADS = ['KeyA', 'KeyS', 'KeyD', 'KeyF'] as const;
const keyLetter = (code: string) => code.slice(3);

/** Velocity from where a key was hit: the top of the key plays soft, the front plays hard.
 *  `y` is the pointer's distance from the key's top, `height` the key's height. Gentle: 0.45..1. */
export function velocityFromY(y: number, height: number, floor = 0.45): number {
  if (!Number.isFinite(y) || !Number.isFinite(height) || height <= 0) return 0.8;
  const u = Math.min(1, Math.max(0, y / height));
  return Math.round((floor + (1 - floor) * u) * 1000) / 1000;
}

export interface PianoKey {
  /** MIDI note number. */
  note: number;
  /** "C#4". */
  name: string;
  black: boolean;
  /** White keys before this key: a black key's `--at` (the boundary it straddles). A white key's own column. */
  at: number;
  /** The computer-keyboard code that plays it, if any. */
  code: string | null;
}
export interface PianoLayout { whites: PianoKey[]; blacks: PianoKey[]; whiteN: number }

/** An overlapping keyboard from C of `octave` for `semitones` keys (13 = C to the C above). A black
 *  key's `at` is the boundary between the white keys it straddles, as hardware.css `--at` wants. */
export function buildPianoLayout(octave: number, semitones = 13): PianoLayout {
  const base = 12 * (Math.round(octave) + 1);
  const whites: PianoKey[] = [];
  const blacks: PianoKey[] = [];
  for (let n = 0; n < Math.max(0, Math.floor(semitones)); n++) {
    const note = base + n;
    if (note < 0 || note > 127) continue;
    const pc = ((note % 12) + 12) % 12;
    const black = BLACK_PC.has(pc);
    const key: PianoKey = {
      note, name: `${NOTE_LETTERS[pc]}${Math.floor(note / 12) - 1}`, black, at: whites.length, code: n < QWERTY_KEYS.length ? QWERTY_KEYS[n] : null,
    };
    (black ? blacks : whites).push(key);
  }
  // A black key with no white key after it would hang off the end.
  return { whites, blacks: blacks.filter((b) => b.at >= 1 && b.at < whites.length), whiteN: whites.length };
}

/** Scale intervals in the order of host/protocol SCALES (chromatic, major, minor, major pentatonic,
 *  minor pentatonic, blues). */
export const SCALE_INTERVALS: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  [0, 2, 4, 5, 7, 9, 11],
  [0, 2, 3, 5, 7, 8, 10],
  [0, 2, 4, 7, 9],
  [0, 3, 5, 7, 10],
  [0, 3, 5, 6, 7, 10],
];

export interface IsoPad { note: number; name: string; degree: number; root: boolean; row: number; col: number }

/** A scale-locked isomorphic grid, top row first. Pad (r, c) is scale degree `c + r * rowStep` from
 *  the bottom left, in `scale` on `root` (a pitch class 0..11) in `octave`: every pad is in key, and
 *  the same shape plays the same chord anywhere. `rowStep` is `cols` for two rows (a plain
 *  two-octave run) and 3 (a third up) for taller grids. */
export function buildIsoGrid(root: number, scale: number, octave: number, rows: number, cols: number, rowStep?: number): IsoPad[][] {
  const iv = SCALE_INTERVALS[Number.isInteger(scale) && scale >= 0 && scale < SCALE_INTERVALS.length ? scale : 0];
  const n = iv.length;
  const pc = ((Math.round(root) % 12) + 12) % 12;
  const base = 12 * (Math.round(octave) + 1) + pc;
  const step = rowStep ?? (rows <= 2 ? cols : 3);
  const out: IsoPad[][] = [];
  for (let r = rows - 1; r >= 0; r--) {
    const line: IsoPad[] = [];
    for (let c = 0; c < cols; c++) {
      const degree = c + r * step;
      const note = Math.min(127, Math.max(0, base + 12 * Math.floor(degree / n) + iv[degree % n]));
      line.push({ note, name: `${NOTE_LETTERS[note % 12]}${Math.floor(note / 12) - 1}`, degree, root: iv[degree % n] === 0, row: r, col: c });
    }
    out.push(line);
  }
  return out;
}

/** Where a controller stands against the value it would set (MIDI pickup mode). */
export interface PickupState { picked: boolean; last: number | null }

/** MIDI pickup: with pickup on, a knob that has not been moved since the layer, state or project
 *  changed is ignored until it reaches the value it would set (within `threshold`, or by crossing
 *  it), so it can never make an abrupt jump. Returns whether to apply `incoming` and the new state. */
export function midiPickupAccept(incoming: number, current: number, st: PickupState, enabled = true, threshold = 0.03): { accept: boolean; state: PickupState } {
  if (!enabled || st.picked) return { accept: true, state: { picked: true, last: incoming } };
  const near = Math.abs(incoming - current) <= threshold;
  const crossed = st.last !== null && (st.last - current) * (incoming - current) <= 0;
  if (near || crossed) return { accept: true, state: { picked: true, last: incoming } };
  return { accept: false, state: { picked: false, last: incoming } };
}

export type SceneQuant = 'now' | 'beat' | 'bar';

/** Milliseconds until a scene tapped now may launch: 0 for NOW, else the time to the next beat or
 *  bar line at `bpm`, from the section position `posTicks` (960 per beat). A tap exactly on the
 *  line launches at once. */
export function quantizedSceneDelayMs(q: SceneQuant, bpm: number, posTicks: number, beatsPerBar = 4, ppq = PPQ): number {
  if (q === 'now' || !(bpm > 0) || !Number.isFinite(bpm) || !Number.isFinite(posTicks)) return 0;
  const unit = q === 'beat' ? ppq : ppq * Math.max(1, beatsPerBar);
  const r = ((posTicks % unit) + unit) % unit;
  if (r < 0.5 || unit - r < 0.5) return 0;
  return Math.round(((unit - r) / ppq) * (60000 / bpm));
}

/** A ribbon's value from the pointer: `top` and `height` are the well's. Bipolar ribbons run -1..+1
 *  with a small detent at the centre. */
export function ribbonValue(clientY: number, top: number, height: number, bipolar: boolean): number {
  if (!(height > 0) || !Number.isFinite(clientY)) return 0;
  const u = clamp01(1 - (clientY - top) / height);
  if (!bipolar) return u;
  const v = u * 2 - 1;
  return Math.abs(v) < 0.04 ? 0 : v;
}

/** The thumb's `top` as a percentage of the well for value `v`. */
export function ribbonThumbPct(v: number, bipolar: boolean): number {
  const u = bipolar ? (clamp01((v + 1) / 2)) : clamp01(v);
  return (1 - u) * 100;
}

/** One animation step of the XY spring: `v` eased toward `target` over about `tauMs`. */
export function springToward(v: number, target: number, dtMs: number, tauMs = 90): number {
  if (!(dtMs > 0)) return v;
  const next = v + (target - v) * (1 - Math.exp(-dtMs / tauMs));
  return Math.abs(next - target) < 0.002 ? target : next;
}

const MORPH_MAX_MS = 4000;
/** The MORPH encoder runs 0..4 s on a curve that is fine at the short end. */
export const morphMsFromKnob = (n: number): number => Math.round((MORPH_MAX_MS * clamp01(n) * clamp01(n)) / 10) * 10;
export const morphKnobFromMs = (ms: number): number => Math.sqrt(clamp01((Number.isFinite(ms) ? ms : SCENE_MS) / MORPH_MAX_MS));

/** `C4 +4¢`, or an em dash with no pitch. */
export function pitchReadout(cents: number): string {
  if (!Number.isFinite(cents)) return '—';
  const dev = Math.round(cents - Math.round(cents / 100) * 100);
  return `${noteName(cents)} ${dev >= 0 ? '+' : '−'}${Math.abs(dev)}¢`;
}

/** A vocal meter's fill (0..1) and text from the meter block's feature value. */
export function vocalMeter(name: string, x: number): { fill: number; text: string } {
  if (!Number.isFinite(x)) return { fill: 0, text: '—' };
  if (name === 'pitch') return { fill: clamp01((x - 3600) / 2400), text: noteName(x) };
  return { fill: clamp01(x), text: x.toFixed(2) };
}

// ---------------------------------------------------------------------------------------------
// Values of the document that Perform moves (as PerformPanel does)
// ---------------------------------------------------------------------------------------------

/** How long a controller must rest before its value is committed (one undo step). */
const REST_MS = 500;
const keysOf = (l: Layer) => layoutOf(l.patch).index;
/** A macro knob's label: the layer's own name for it (as renamed in Patch), else the stock short name. */
export function macroKnobLabel(names: readonly string[] | undefined, k: number): string {
  const own = names?.[k];
  return own && own !== MACRO_NAMES[k] ? own.toUpperCase().slice(0, 8) : MACRO_SHORT[k];
}
/** Least gap between two "wake audio for MIDI" hints. */
const MIDI_WAKE_HINT_MS = 5000;
const MACRO_SHORT = ['BRT', 'BDY', 'WOB', 'GRT', 'SPC', 'PNC', 'AIR', 'LEN'] as const;
const KIND_GLYPH: Record<string, string> = { melody: '●', beat: '■', texture: '◆' };

function targetName(doc: Project, t: PerfTarget): string {
  const l = doc.layers.find((x) => x.id === t.layer);
  const m = /^macro([1-8])$/.exec(t.key);
  const what = m ? `macro ${MACRO_NAMES[Number(m[1]) - 1]}` : keyLabel(t.key);
  return l ? `${l.name}: ${what}` : what;
}

function targetValue(app: App, doc: Project, t: PerfTarget): number {
  const l = doc.layers.find((x) => x.id === t.layer);
  if (!l) return 0;
  const st = app.ui.editState(l);
  const m = /^macro([1-8])$/.exec(t.key);
  if (m) return st.macros[Number(m[1]) - 1] ?? 0.5;
  const lay = layoutOf(l.patch);
  return st.values[t.key] ?? lay.init[lay.index.get(t.key) ?? 0] ?? 0;
}

function withValues(app: App, doc: Project, pending: Map<string, { t: PerfTarget; v: number }>): Project {
  let d = doc;
  const byLayer = new Map<string, { values: Record<string, number>; macros: Map<number, number> }>();
  for (const { t, v } of pending.values()) {
    const e = byLayer.get(t.layer) ?? { values: {} as Record<string, number>, macros: new Map<number, number>() };
    const m = /^macro([1-8])$/.exec(t.key);
    if (m) e.macros.set(Number(m[1]) - 1, v);
    else e.values[t.key] = v;
    byLayer.set(t.layer, e);
  }
  for (const [id, e] of byLayer) {
    const l = d.layers.find((x) => x.id === id);
    if (!l) continue;
    const st = app.ui.editState(l);
    if (Object.keys(e.values).length) d = applyOps(d, commands.setValues(d, { layer: id, state: st.id, values: e.values })).doc;
    if (e.macros.size) {
      const macros = Array.from({ length: 8 }, (_, k) => e.macros.get(k) ?? st.macros[k] ?? 0.5);
      d = applyOps(d, commands.setState(d, { layer: id, id: st.id, macros })).doc;
    }
  }
  return d;
}

// ---------------------------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------------------------

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function btn(cls: string, label: string, onClick: (() => void) | null, title = '', aria = ''): HTMLButtonElement {
  const b = h('button', cls, label);
  b.type = 'button';
  if (title) b.title = title;
  if (aria) b.setAttribute('aria-label', aria);
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

const setText = (e: Element | undefined, text: string) => { if (e && e.textContent !== text) e.textContent = text; };
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

const STYLE_ID = 'perform-side-css';
const CSS = `
.perform-side-host{height:100%;min-height:0;overflow:hidden}
.pf{position:relative;display:grid;grid-template-rows:auto minmax(0,1fr) minmax(96px,36%);gap:6px;width:100%;height:100%;min-height:0;overflow:hidden;color:var(--hw-ink);font:700 var(--hw-fs)/1 var(--hw-mono);container:pf / inline-size}
.pf *{box-sizing:border-box}
.pf button,.pf select{font:inherit}
.pf [hidden]{display:none!important}
.pf-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.pf-bezel{display:flex;flex-wrap:wrap;align-items:center;gap:4px 5px;min-width:0;padding:3px 6px;border:1.5px solid var(--hw-line);border-radius:2px;background:var(--hw-panel-2)}
.pf-lyrs{display:flex;gap:3px;min-width:0;flex:0 1 auto}
.pf-lyrs .hw-btn{padding:0 6px}
.pf-sep{flex:none;width:1px;height:18px;background:var(--hw-etch)}
.pf-status{flex:1 1 60px;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--hw-glass-amber);font:700 var(--hw-fs)/1.2 var(--hw-mono)}
.pf-midi{display:flex;flex:none;align-items:center;gap:4px;margin-left:auto}
.pf-pill{min-height:var(--hw-target);max-width:170px;overflow:hidden;text-overflow:ellipsis;font-size:var(--hw-fs)}
.pf-upper{display:grid;grid-template-columns:minmax(0,24fr) minmax(0,40fr) minmax(0,36fr);gap:6px;min-height:0}
.pf-bay{min-height:0}
.pf-body{display:flex;flex-direction:column;flex:1 1 0;gap:6px;min-height:0;padding:6px}
.pf-vocal{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 8px;flex:none}
.pf-vm{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:4px;color:var(--hw-dim);font:700 10.5px/1 var(--hw-mono)}
.pf-vm b{color:var(--hw-silk);font-weight:800}
.pf-vm .led-meter{width:100%;min-width:20px}
.pf-vm .led-meter>i{width:0;background:var(--hw-cyan)}
.pf-vm output{min-width:2.4em;text-align:right;color:var(--hw-glass-cyan)}
.pf-ribbons{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;flex:1 1 0;min-height:0}
.pf-ribbons .ribbon-well:focus-visible{outline:2px solid var(--hw-focus);outline-offset:1px}
.pf-ribbons .ribbon-col{min-height:0;min-width:0}
.pf-rib-read{color:var(--hw-glass-cyan);font:700 10.5px/1 var(--hw-mono)}
.pf-rib-bend .ribbon-well::before{content:"";position:absolute;left:0;right:0;top:50%;height:1px;background:var(--hw-line-3)}
.pf-rib-mod .ribbon-thumb{background:var(--hw-cyan);box-shadow:0 0 8px var(--hw-cyan)}
.pf-rib-press .ribbon-thumb{background:var(--hw-violet);box-shadow:0 0 8px var(--hw-violet)}
.pf-rib-press .ribbon-thumb::after,.pf-rib-mod .ribbon-thumb::after{content:"";display:block;height:100%;background:repeating-linear-gradient(90deg,rgba(0,0,0,.5) 0 1px,transparent 1px 4px)}
.pf .touch-pads{flex:none;grid-template-columns:repeat(2,minmax(0,1fr))}
.pf .touch-pad{min-width:0;padding:0 6px}
.pf-xy-top{display:flex;align-items:center;gap:6px;flex:none;padding:5px 6px 0;min-width:0}
.pf-xy-top label{display:flex;align-items:center;gap:4px;flex:1 1 0;min-width:0;color:var(--hw-silk)}
.pf select{flex:1 1 0;min-width:0;max-width:100%;min-height:var(--hw-target);padding:0 4px;border:1px solid var(--hw-line-2);border-radius:3px;background:var(--hw-well);color:var(--hw-ink)}
.pf .xy-pad{margin:6px}
.pf .xy-pad:focus-visible{outline:2px solid var(--hw-focus);outline-offset:2px}
.pf .xy-pad.is-empty .xy-dot{display:none}
.pf .xy-dot[data-mode="latch"]{border-style:dashed}
.pf .xy-dot[data-mode="spring"]{border-radius:4px}
.pf-xy-read{position:absolute;right:7px;bottom:5px;left:7px;overflow:hidden;text-align:right;text-overflow:ellipsis;white-space:nowrap;color:var(--hw-amber-hi);font:700 10.5px/1 var(--hw-mono);pointer-events:none}
.pf-xy-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:8px;text-align:center;color:var(--hw-dim);pointer-events:none}
.pf-scenes-body{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px;align-items:stretch;flex:none}
.pf .scene-pads{grid-template-columns:repeat(4,minmax(0,1fr))}
.pf .scene-pad{min-height:max(var(--hw-target),36px);padding:0 3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pf .scene-pad.empty{border-style:dotted;background:var(--hw-well);color:var(--hw-dim);cursor:default}
.pf-macros{display:grid;grid-template-columns:repeat(var(--pf-mcols,4),minmax(0,1fr));gap:4px 2px;flex:1 1 0;min-height:0;align-content:space-around;justify-items:center;padding-top:4px;border-top:1px solid var(--hw-etch)}
.pf-macros .hw-knob{min-width:0}
.pf-hl{outline:2px solid var(--hw-amber);outline-offset:2px;box-shadow:0 0 12px var(--hw-amber)}
.pf .pf-pages{display:none}
.pf-keys{min-height:0}
.pf-keys-ctl{display:flex;flex-direction:column;justify-content:space-between;gap:4px;min-width:64px}
.pf-keys-ctl .seg-mini{width:100%}
.pf-keys-ctl .seg-mini>button{flex:1;min-width:0;padding:0 4px}
.pf-keys-ctl .hw-btn{justify-content:center}
.pf-keys-ctl .oled{justify-content:center;padding:3px 4px}
.pf-surface{position:relative;min-width:0;min-height:0}
.pf .w-key,.pf .b-key{padding-top:0}
.pf .w-key .qk,.pf .b-key .qk{opacity:.6;font-size:10px}
.pf-iso{display:grid;grid-template-columns:repeat(var(--cols,8),minmax(0,1fr));grid-template-rows:repeat(var(--rows,2),minmax(0,1fr));gap:5px;width:100%;height:100%}
.iso-pad,.kit-pad{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;min-width:0;min-height:var(--hw-target);padding:2px;border:1.5px solid var(--hw-line-2);border-radius:7px;background:linear-gradient(180deg,var(--hw-key-top),var(--hw-key-bot));color:var(--hw-ink);font:800 var(--hw-fs-lg)/1 var(--hw-mono);cursor:pointer;touch-action:none;overflow:hidden}
.iso-pad.root{border-color:var(--hw-cyan);box-shadow:inset 0 -3px 0 var(--hw-cyan)}
.iso-pad .qk,.kit-pad .kp-k{font-size:10.5px;color:var(--hw-dim)}
.iso-pad.is-down,.kit-pad.is-down,.kit-pad.hit{background:var(--hw-amber);border-color:var(--hw-amber-hi);color:#1a1000;outline:2px solid var(--hw-ink);outline-offset:-3px}
.iso-pad.is-down .qk,.kit-pad.is-down .kp-k,.kit-pad.hit .kp-k{color:#1a1000}
.pf-kit{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));grid-template-rows:minmax(0,1fr);gap:8px;width:100%;height:100%}
.kit-pad{border-radius:10px;font-size:15px}
.kit-pad .kp-p{font-size:11px;color:var(--hw-glass-cyan)}
.kit-pad.is-down .kp-p,.kit-pad.hit .kp-p{color:#1a1000}
.pf-map{position:absolute;z-index:30;top:42px;right:6px;display:flex;flex-direction:column;gap:6px;width:min(400px,calc(100% - 12px));max-height:calc(100% - 48px);padding:8px;overflow:hidden;border:1.5px solid var(--hw-amber);border-radius:6px;background:var(--hw-panel);box-shadow:0 8px 28px rgba(0,0,0,.7)}
.pf-map[hidden]{display:none}
.pf-map-head,.pf-map-row{display:flex;align-items:center;gap:6px;min-width:0}
.pf-map-head{justify-content:space-between;color:var(--hw-silk);font-weight:800;letter-spacing:.08em}
.pf-map-list{display:flex;flex-direction:column;gap:3px;min-height:0}
.pf-map-item{display:flex;align-items:center;gap:6px;min-width:0;padding:2px 4px;border:1px solid var(--hw-line);border-radius:3px;background:var(--hw-well);color:var(--hw-ink)}
.pf-map-item span{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pf-map-chans{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px}
.pf-map-chans label{display:flex;flex-direction:column;gap:2px;min-width:0;color:var(--hw-dim);font-size:10.5px}
.pf-map-note{margin:0;color:var(--hw-dim);font:700 var(--hw-fs)/1.3 var(--hw-mono)}
.pf-lat{color:var(--hw-glass-cyan)}
.pf[data-compact="true"] .pf-hide-compact{display:none!important}
.pf[data-compact="true"] .pf-upper{grid-template-columns:minmax(0,5fr) minmax(0,6fr);grid-template-rows:minmax(0,1fr) minmax(0,1fr)}
.pf[data-compact="true"] .pf-expr{grid-row:1 / span 2}
.pf[data-compact="true"] .pf-xy{grid-column:2;grid-row:1}
.pf[data-compact="true"] .pf-right{grid-column:2;grid-row:2}
.pf-right>.sec-head{flex-wrap:wrap;height:auto;gap:3px 6px}
.pf[data-compact="true"] .pf-right>.sec-head{padding:3px 5px;gap:3px 4px}
.pf[data-compact="true"] .pf-right>.sec-head>span{display:none}
.pf[data-compact="true"] .pf-right>.sec-head .seg-mini>button{min-height:22px;padding:0 4px}
.pf[data-compact="true"] .pf-pages{display:flex;order:-1;flex:0 1 auto}
.pf[data-compact="true"] .pf-pages>button{flex:1 1 0}
.pf[data-compact="true"] .pf-right[data-bank="scenes"] .pf-macros,.pf[data-compact="true"] .pf-right[data-bank="macros"] .pf-scenes-body{display:none}
.pf[data-compact="true"] .pf-right .pf-body{padding:4px;gap:4px}
.pf[data-compact="true"] .pf-scenes-body{flex:1 1 0;min-height:0;gap:4px;align-items:center}
.pf[data-compact="true"] .scene-pads{height:100%;min-height:0;grid-template-rows:repeat(2,minmax(0,1fr));gap:3px}
.pf[data-compact="true"] .scene-pad{min-height:22px;height:100%;font-size:10px}
@container pf (max-width:480px){
  .pf[data-compact="true"] .pf-upper{grid-template-columns:minmax(0,44fr) minmax(0,56fr)}
  .pf[data-compact="true"] .pf-scenes-body{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto;justify-items:center}
  .pf[data-compact="true"] .pf-scenes-body>.scene-pads{width:100%}
}
.pf[data-compact="true"] .pf-body{padding:4px;gap:4px}
.pf[data-compact="true"] .pf-vm{grid-template-columns:auto minmax(0,1fr)}
.pf[data-compact="true"] .pf-vm output{display:none}
.pf[data-compact="true"] .pf-xy-top{padding:3px 4px 0}
.pf[data-compact="true"] .pf-xy-top label span{display:none}
.pf[data-compact="true"] .xy-pad{margin:4px}
.pf[data-compact="true"] .pf-kit{grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:repeat(2,minmax(0,1fr));gap:6px}
.pf[data-compact="true"] .pf-keys-ctl{min-width:52px}
.pf[data-compact="true"] .pf-lyrs .hw-btn{padding:0 4px;min-width:24px}
@media (prefers-reduced-motion: reduce){.pf *{transition:none!important;animation:none!important}}
@media (forced-colors: active){.pf-hl{outline-color:Highlight}.w-key.is-down,.b-key.is-down,.iso-pad.is-down,.kit-pad.is-down{forced-color-adjust:none;background:Highlight;color:HighlightText}}
`;

function ensureStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  document.head.append(s);
}

// ---------------------------------------------------------------------------------------------
// The side
// ---------------------------------------------------------------------------------------------

export interface PerformSideDeps {
  layer: () => Layer | undefined;
  /** Listen is a session setting kept by the Sound panel. */
  listening: (id: string) => boolean;
  toggleListen: (id: string) => void;
  kv: Kv;
  /** Record a pass (app/capture.ts): press to start, press to stop. */
  toggleRecord: () => void;
  recording: () => boolean;
  onStatus?: (msg: string) => void;
}

/** A sounding note: from a key, a pad or a MIDI device. `sustained` is set when it was let go while HOLD was on. */
interface Voice { layerIdx: number; cents: number; rec: number; sustained: boolean }
interface Presser { held: () => boolean; release: () => void }
interface QKey { press: () => void; release: () => void }
type XyMode = 'free' | 'spring' | 'latch';
type DeckMode = 'keys' | 'iso';
type PerfKey = 'wheel' | 'bend' | 'pressure';
interface RibbonDef { key: PerfKey; idx: 0 | 1 | 2; label: string; aria: string; bipolar: boolean; spring: boolean; cls: string }
interface Ribbon { well: HTMLElement; thumb: HTMLElement; read: HTMLElement; def: RibbonDef; active: () => boolean }

const RIBBONS: readonly RibbonDef[] = [
  { key: 'bend', idx: 1, label: 'BEND', aria: 'Pitch bend', bipolar: true, spring: true, cls: 'pf-rib-bend' },
  { key: 'wheel', idx: 0, label: 'MOD', aria: 'Mod wheel', bipolar: false, spring: false, cls: 'pf-rib-mod' },
  { key: 'pressure', idx: 2, label: 'PRESS', aria: 'Pressure', bipolar: false, spring: false, cls: 'pf-rib-press' },
];

const pctText = (v: number, signed: boolean) => {
  const n = Math.round(v * 100);
  return signed && n > 0 ? `+${n}%` : `${n}%`;
};

export class PerformSide {
  /** Milliseconds from a MIDI note event to its control-ring write, newest last. */
  readonly delays: number[] = [];
  readonly midiAvailable: boolean;
  /** True while the Perform place is on screen: the computer keyboard plays only then. */
  active = false;

  private readonly root: HTMLDivElement;
  private compact = false;
  private narrow = false;
  private built = false;
  private els: Record<string, HTMLElement> = {};
  private cleanups: Array<() => void> = [];
  private ro: ResizeObserver | null = null;

  // values from controllers and the pad
  private pending = new Map<string, { t: PerfTarget; v: number }>();
  private restTimer = 0;

  // MIDI
  private learn: 'off' | 'pick' | PerfTarget = 'off';
  private access: MIDIAccess | null = null;
  private midiError = '';
  private defaults = new Map<string, DefaultMapping[]>();
  private held = new Map<string, Voice>();
  private pickupOn = false;
  private pickup = new Map<string, PickupState>();
  private pickupLayer = '';
  private mapOpen = false;
  private mapPage = 0;
  private mapSig = '';

  // notes
  private voices = new Set<Voice>();
  private sustain = false;
  private presses = new Set<Presser>();
  private qkeys = new Map<string, QKey>();
  private octave = 4;
  private mode: DeckMode = 'keys';
  private kitPads: HTMLElement[] = [];

  // expression
  private ribbons: Partial<Record<PerfKey, Ribbon>> = {};
  private perfVals = new Map<string, [number, number, number]>();
  /** V-FREEZE: each frozen layer's band values from before the freeze, so layers freeze and thaw independently. */
  private readonly frozen = new Map<string, Record<string, number>>();
  private midiWakeHintAt = -Infinity;

  // XY
  private xyMode: XyMode = 'free';
  private xyDrag: number | null = null;
  private xyRaf = 0;
  private xyTrail: Array<{ x: number; y: number; t: number }> = [];
  private xyTrailRaf = 0;

  // scenes
  private scene = new Map<string, number>();
  private quant: SceneQuant = 'now';
  private queued = new Map<string, { k: number; timer: number }>();
  private morph: { layerId: string; k: number; t0: number; ms: number } | null = null;

  // armed layer index, and signatures of what was last built
  private armed = -1;
  private sigs = { bezel: '', deck: '', scenes: '', xy: '', macros: '', deckLayer: '' };
  private captureSig = '';
  private statusText = '';
  private lastPaint = 0;
  private knobs: Array<HardwareKnob | null> = [];
  private blendKnob: HardwareKnob | null = null;
  private morphKnob: HardwareKnob | null = null;
  private lastLayerId = '';
  private lastVocal: Record<string, string> = {};
  private hlTimer = 0;

  constructor(private app: App, private box: HTMLElement, private deps: PerformSideDeps) {
    ensureStyle();
    this.root = h('div', 'pf');
    this.root.dataset.compact = 'false';
    box.classList.add('perform-side-host');
    const nomidi = new URLSearchParams(globalThis.location?.search ?? '').has('nomidi');
    this.midiAvailable = !nomidi && typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function';

    const on = <T extends EventTarget>(t: T, type: string, fn: (e: never) => void, opts?: boolean | AddEventListenerOptions) => {
      t.addEventListener(type, fn as EventListener, opts);
      this.cleanups.push(() => t.removeEventListener(type, fn as EventListener, opts));
    };

    // Learn: the next control touched (pointer or keyboard focus) is the target.
    const pick = (e: Event) => {
      if (this.learn !== 'pick') return;
      const t = this.targetOf(e.target);
      if (!t) return;
      this.learn = t;
      this.paintLearn();
    };
    on(document, 'pointerdown', pick, true);
    on(document, 'focusin', pick, true);
    // Leaving the MAP popover: a press anywhere else closes it.
    on(document, 'pointerdown', (e: PointerEvent) => {
      if (!this.mapOpen) return;
      const t = e.target as Element | null;
      if (t?.closest('.pf-map, [data-fid="map"]')) return;
      this.setMapOpen(false);
    }, true);

    // The computer keyboard presses the on-screen keys, so a note sounds, records and lights up
    // exactly as a tap does. Z and X move the octave.
    on(window, 'keydown', (e: KeyboardEvent) => {
      if (e.key === 'Escape' && this.active && this.mapOpen) { e.preventDefault(); this.setMapOpen(false); return; }
      if (!this.active || e.metaKey || e.ctrlKey || e.altKey || typingIn(e.target) || (e.target instanceof Element && isTypingTarget(e.target)) || document.querySelector('dialog[open]')) return;
      if (e.code === 'KeyZ' || e.code === 'KeyX') {
        e.preventDefault();
        if (e.repeat) return;
        const l = this.deps.layer();
        if (!l || l.kind === 'beat') return;
        this.shiftOctave(e.code === 'KeyX' ? 1 : -1);
        return;
      }
      const k = this.qkeys.get(e.code);
      if (!k) return;
      e.preventDefault();
      if (e.repeat) return;
      k.press();
    });
    on(window, 'keyup', (e: KeyboardEvent) => this.qkeys.get(e.code)?.release());
    on(window, 'blur', () => this.releaseAllPressers());

    if (typeof ResizeObserver === 'function') {
      this.ro = new ResizeObserver(() => {
        const n = box.clientWidth > 0 && box.clientWidth < 720;
        if (n !== this.narrow) { this.narrow = n; this.applyCompact(); }
      });
      this.ro.observe(box);
    }
    void this.loadSettings();
    if (this.midiAvailable) void this.connectIfAllowed();
  }

  // ---- public hooks main.ts / synth-ui.ts expect

  /** Set whether Perform is visible; leaving Perform releases any held QWERTY keys. */
  setActive(on: boolean): void {
    if (this.active === on) return;
    this.active = on;
    if (!on) for (const k of this.qkeys.values()) k.release();
  }

  /** The Dual-Side arrangement: stacked deck, scenes / macros paged, header that wraps instead of clipping. */
  setCompact(compact: boolean): void {
    if (this.compact === compact) return;
    this.compact = compact;
    this.applyCompact();
  }

  private get isCompact(): boolean { return this.compact || this.narrow; }

  private applyCompact(): void {
    this.root.dataset.compact = String(this.isCompact);
    if (this.built) this.render();
  }

  /** Cancel an active MIDI learn session (e.g., on Esc). Returns true if it was active. */
  cancelLearn(): boolean {
    if (this.learn === 'off') return false;
    this.learn = 'off';
    this.status('MIDI learn cancelled.');
    this.paintLearn();
    return true;
  }

  /** The state a tapped scene left the layer in, if any (a recorded pass starts from it). */
  sceneOf(layerId: string): string | undefined {
    const k = this.scene.get(layerId);
    return k === undefined ? undefined : this.app.doc.layers.find((x) => x.id === layerId)?.states[k]?.id;
  }

  /** Names of the connected MIDI inputs, for the transport's audio chip. */
  midiNames(): string[] { return this.inputs().map((x) => x.name ?? x.id); }

  /** Let go of everything: MIDI, pointer, QWERTY and sustained notes; the engine is told too. */
  panic(): void {
    this.sustain = false;
    this.paintHold();
    this.releaseAllPressers();
    for (const v of [...this.voices]) this.stopVoice(v);
    this.held.clear();
    this.app.host?.panic();
    const bend = this.ribbons.bend;
    if (bend && this.curVals()[1] !== 0) this.sendPerf(bend.def, 0);
    this.status('Panic: every note released.');
  }

  /** Light up the on-screen control for `targetId` (a macro "macro3" or "macro.grit", or a patch key) for a moment. */
  highlightControl(targetId: string): void {
    const l = this.deps.layer();
    let key = targetId;
    const named = /^macro\.(\w+)$/.exec(targetId);
    if (named) { const k = MACRO_NAMES.indexOf(named[1].toLowerCase()); if (k >= 0) key = `macro${k + 1}`; }
    if (/^input\./.test(key)) key = 'input.mix';
    let node: HTMLElement | null = null;
    for (const e of this.root.querySelectorAll<HTMLElement>('[data-perf-key]')) if (e.dataset.perfKey === key) node = e;
    if (!node && l) {
      const xy = this.app.doc.perform?.xy ?? [null, null];
      if (xy.some((t) => t && t.layer === l.id && t.key === key)) node = this.els.xy ?? null;
    }
    if (!node) { this.status(`${keyLabel(key)} is not on the Perform stage.`); return; }
    const knob = this.knobs.find((k) => k?.el === node) ?? (this.blendKnob?.el === node ? this.blendKnob : null);
    knob?.setHighlighted(true);
    node.classList.add('pf-hl');
    window.clearTimeout(this.hlTimer);
    this.hlTimer = window.setTimeout(() => {
      this.root.querySelectorAll('.pf-hl').forEach((e) => e.classList.remove('pf-hl'));
      for (const k of this.knobs) k?.setHighlighted(false);
      this.blendKnob?.setHighlighted(false);
    }, 2500);
  }

  destroy(): void {
    this.panic();
    for (const q of this.queued.values()) window.clearTimeout(q.timer);
    this.queued.clear();
    window.clearTimeout(this.restTimer);
    window.clearTimeout(this.hlTimer);
    cancelAnimationFrame(this.xyRaf);
    cancelAnimationFrame(this.xyTrailRaf);
    this.ro?.disconnect();
    for (const fn of this.cleanups.splice(0)) fn();
    this.destroyKnobs();
    this.morphKnob?.destroy();
    document.body.classList.remove('learning');
    this.box.classList.remove('perform-side-host');
    this.root.remove();
    this.built = false;
  }

  // ---- values from controllers and the pad

  /** Set `t` to `v` now (the engine hears it at once) and commit once nothing has moved for REST_MS. */
  setValue(t: PerfTarget, v: number): void {
    this.setValues(t.layer, { [t.key]: v });
  }

  private setValues(layer: string, values: Record<string, number>): void {
    for (const [key, v] of Object.entries(values)) {
      const c = clamp01(v);
      this.app.rec.move(layer, key, c);
      this.pending.set(`${layer}/${key}`, { t: { layer, key }, v: c });
    }
    this.app.previewDoc((d) => withValues(this.app, d, this.pending));
    window.clearTimeout(this.restTimer);
    this.restTimer = window.setTimeout(() => this.commit(), REST_MS);
  }

  private commit(): void {
    if (!this.pending.size) return;
    // While a pass records, where the hand left things is committed with the pass (one undo step).
    if (this.app.rec.recording) { this.pending = new Map(); return; }
    const pending = this.pending;
    this.pending = new Map();
    this.app.runRestoring(() => this.app.store.batch('Controller', (run) => {
      const doc = withValues(this.app, this.app.doc, pending);
      for (const l of doc.layers) {
        const before = this.app.doc.layers.find((x) => x.id === l.id);
        if (!before) continue;
        const st = this.app.ui.editState(before);
        const now = l.states.find((s) => s.id === st.id)!;
        const values: Record<string, number> = {};
        for (const k of Object.keys(now.values)) if (now.values[k] !== st.values[k]) values[k] = now.values[k];
        if (Object.keys(values).length) run('setValues', { layer: l.id, state: st.id, values });
        if (now.macros.some((m, k) => m !== st.macros[k])) run('setState', { layer: l.id, id: st.id, macros: now.macros });
      }
    }));
  }

  /** The value `t` has right now, with moves that are not committed yet. */
  private valueOf(t: PerfTarget): number {
    return targetValue(this.app, withValues(this.app, this.app.doc, this.pending), t);
  }

  /** The value an on-screen control sets, if Learn can map it. */
  private targetOf(el: EventTarget | null): PerfTarget | null {
    if (!(el instanceof Element)) return null;
    const l = this.deps.layer();
    if (!l) return null;
    const perf = el.closest<HTMLElement>('[data-perf-key]');
    if (perf) return { layer: l.id, key: perf.dataset.perfKey! };
    const knob = el.closest<HTMLElement>('.knob[data-key], .hw-knob[data-key]');
    if (knob) return { layer: l.id, key: knob.dataset.key! };
    const macro = /^macro-(\d)$/.exec((el as HTMLElement).id ?? '');
    if (macro) return { layer: l.id, key: `macro${Number(macro[1]) + 1}` };
    return null;
  }

  // ---- settings kept with the browser

  private async loadSettings(): Promise<void> {
    try {
      const s = await this.deps.kv.get('settings', 'perform:side') as { pickup?: boolean; quant?: SceneQuant; xy?: XyMode; mode?: DeckMode } | undefined;
      if (!s || typeof s !== 'object') return;
      this.pickupOn = !!s.pickup;
      if (s.quant === 'now' || s.quant === 'beat' || s.quant === 'bar') this.quant = s.quant;
      if (s.xy === 'free' || s.xy === 'spring' || s.xy === 'latch') this.xyMode = s.xy;
      if (s.mode === 'keys' || s.mode === 'iso') this.mode = s.mode;
      if (this.built) this.render();
    } catch { /* no settings store: the defaults stay */ }
  }

  private saveSettings(): void {
    void this.deps.kv.put('settings', 'perform:side', { pickup: this.pickupOn, quant: this.quant, xy: this.xyMode, mode: this.mode }).catch(() => {});
  }

  // ---- Web MIDI

  private async connectIfAllowed(): Promise<void> {
    try {
      const p = await navigator.permissions?.query({ name: 'midi' as PermissionName });
      if (p?.state === 'granted') await this.connect();
    } catch { /* no permission query for midi: wait for the button */ }
  }

  async connect(): Promise<void> {
    if (!this.midiAvailable || this.access) return;
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      this.midiError = '';
      const hook = () => {
        for (const input of this.access!.inputs.values()) input.onmidimessage = (e) => this.onMidi(input, e);
        this.releaseGone();
        this.render();
      };
      this.access.onstatechange = hook;
      hook();
    } catch (e) {
      this.midiError = e instanceof Error ? e.message : String(e);
      this.render();
    }
  }

  private inputs(): MIDIInput[] {
    return this.access ? [...this.access.inputs.values()].filter((i) => i.state === 'connected') : [];
  }

  /** Notes held on a device that went away are let go. */
  private releaseGone(): void {
    const live = new Set(this.inputs().map((i) => i.id));
    for (const [k, v] of this.held) {
      if (!live.has(k.split('/')[0])) { this.stopVoice(v); this.held.delete(k); }
    }
  }

  private async defaultsFor(device: string): Promise<DefaultMapping[] | undefined> {
    if (!this.defaults.has(device)) {
      try {
        const d = await this.deps.kv.get('settings', `midi:${device}`);
        this.defaults.set(device, Array.isArray(d) ? (d as DefaultMapping[]) : []);
      } catch { this.defaults.set(device, []); }
    }
    return this.defaults.get(device);
  }

  private onMidi(input: MIDIInput, e: MIDIMessageEvent): void {
    const host = this.app.host;
    const ev = e.data ? parseMidi(e.data) : null;
    if (!ev) return;
    if (!host) {
      // A browser only starts audio from a gesture: say so instead of dropping the note silently.
      const now = performance.now();
      if (ev.kind === 'on' && now - this.midiWakeHintAt > MIDI_WAKE_HINT_MS) {
        this.midiWakeHintAt = now;
        this.deps.onStatus?.('Click anywhere on the page to wake audio for MIDI.');
      }
      return;
    }
    const doc = this.app.doc;
    const device = input.name ?? input.id;
    const l = channelLayer(doc, ev.channel, this.app.ui.layerId);
    if (!l) return;
    const i = doc.layers.indexOf(l);
    switch (ev.kind) {
      case 'on': {
        const p = notePlays(l, ev.note);
        if (!p) return;
        const key = `${input.id}/${ev.channel}/${ev.note}`;
        const was = this.held.get(key);
        if (was) this.stopVoice(was);
        const v = this.startVoice(host, i, l.id, p.cents, p.slot, ev.velocity);
        // e.timeStamp is when the browser got the message, on the performance.now() clock.
        if (e.timeStamp > 0) {
          this.delays.push(performance.now() - e.timeStamp);
          if (this.delays.length > 4000) this.delays.splice(0, this.delays.length - 4000);
        }
        this.held.set(key, v);
        if (l.kind === 'beat' && l.id === this.deps.layer()?.id) this.flashKit(p.slot);
        return;
      }
      case 'off': {
        const key = `${input.id}/${ev.channel}/${ev.note}`;
        const v = this.held.get(key);
        if (v) { this.endVoice(v); this.held.delete(key); }
        return;
      }
      case 'bend': this.fromMidiPerf(l, 'bend', i, ev.value); return;
      case 'pressure': this.fromMidiPerf(l, 'pressure', i, ev.value); return;
      case 'cc': {
        if (ev.cc === MOD_WHEEL_CC) { this.fromMidiPerf(l, 'wheel', i, ev.value); return; }
        if (typeof this.learn === 'object') {
          const target = this.learn;
          this.learn = 'off';
          if (this.app.run(() => this.app.store.dispatch('learnMidi', { device, channel: ev.channel, cc: ev.cc, target }))) {
            const d = toDefault(this.app.doc, device);
            this.defaults.set(device, d);
            void this.deps.kv.put('settings', `midi:${device}`, d).catch(() => {});
            this.status(`CC ${ev.cc} on channel ${ev.channel + 1} of ${device} sets ${targetName(this.app.doc, target)}.`);
          }
          this.paintLearn();
          this.render();
          return;
        }
        const own = doc.perform?.map.some((m) => m.device === device);
        const apply = (defs: DefaultMapping[] | undefined) => {
          const t = mappedTarget(this.app.doc, defs, device, ev.channel, ev.cc, keysOf);
          if (!t) return;
          if (this.pickupOn) {
            const id = `${device}/${ev.channel}/${ev.cc}`;
            const r = midiPickupAccept(ev.value, this.valueOf(t), this.pickup.get(id) ?? { picked: false, last: null }, true);
            this.pickup.set(id, r.state);
            if (!r.accept) return;
          }
          this.setValue(t, ev.value);
        };
        if (own || this.defaults.has(device)) apply(this.defaults.get(device));
        else void this.defaultsFor(device).then(apply);
        return;
      }
    }
  }

  private fromMidiPerf(l: Layer, key: PerfKey, i: number, v: number): void {
    const def = RIBBONS.find((r) => r.key === key)!;
    this.app.host?.send(MSG_SET_PERF, i, def.idx, 0, v);
    this.app.rec.move(l.id, key, v);
    this.storePerf(l.id, def.idx, v);
    if (l.id === this.deps.layer()?.id) this.paintRibbon(def, v);
  }

  // ---- notes

  private startVoice(host: NonNullable<App['host']>, layerIdx: number, layerId: string, cents: number, slot: number, vel: number): Voice {
    // The engine releases by layer and pitch, so a pitch sounding twice is let go first.
    for (const o of [...this.voices]) if (o.layerIdx === layerIdx && o.cents === cents) this.stopVoice(o);
    host.noteOn(layerIdx, cents, slot, vel);
    const v: Voice = { layerIdx, cents, rec: this.app.rec.noteOn(layerId, cents, slot, vel), sustained: false };
    this.voices.add(v);
    return v;
  }

  private stopVoice(v: Voice): void {
    this.app.host?.noteOff(v.layerIdx, v.cents);
    this.app.rec.noteOff(v.rec);
    this.voices.delete(v);
  }

  /** Let go of a note: with HOLD on it keeps sounding until HOLD is turned off, or PANIC. */
  private endVoice(v: Voice): void {
    if (this.sustain) v.sustained = true;
    else this.stopVoice(v);
  }

  private setSustain(on: boolean): void {
    this.sustain = on;
    if (!on) for (const v of [...this.voices]) if (v.sustained) this.stopVoice(v);
    this.paintHold();
    this.status(on ? 'HOLD on: released notes keep sounding until HOLD is off.' : 'HOLD off.');
  }

  private paintHold(): void {
    const b = this.els.hold;
    if (!b) return;
    b.classList.toggle('on', this.sustain);
    b.setAttribute('aria-pressed', String(this.sustain));
    setText(b, this.sustain ? '◉ HOLD' : '○ HOLD');
  }

  /** Every key and pad is let go (a pointer lost, the window blurred, a rebuild, PANIC). */
  private releaseAllPressers(): void {
    for (const p of [...this.presses]) p.release();
    for (const k of this.qkeys.values()) k.release();
  }

  /** The note functions of one key: the first press opens the audio and sounds if still held when it is ready. */
  private noteFns(layerId: string, slot: number, cents: number, onHit?: () => void) {
    let voice: Voice | null = null;
    let want = false;
    const start = (host: NonNullable<App['host']>, vel: number) => {
      const i = this.app.doc.layers.findIndex((x) => x.id === layerId);
      if (i < 0) return;
      void host.ctx.resume();
      voice = this.startVoice(host, i, layerId, cents, slot, vel);
    };
    return {
      down: (vel: number) => {
        want = true;
        onHit?.();
        if (this.app.host) { start(this.app.host, vel); return; }
        void this.app.wake().then((host) => { if (host && want && !voice) start(host, vel); });
      },
      up: () => {
        want = false;
        if (voice) { this.endVoice(voice); voice = null; }
      },
    };
  }

  /** Make `b` a key: its own pointer (captured), Space/Enter, and the computer-keyboard `code`. */
  private bindPress(b: HTMLElement, fns: { down: (vel: number) => void; up: () => void }, code?: string): void {
    let pid: number | null = null;
    let held = false;
    const press = (vel: number) => { if (held) return; held = true; b.classList.add('is-down'); fns.down(vel); };
    const release = () => { if (!held) return; held = false; pid = null; b.classList.remove('is-down'); fns.up(); };
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || pid !== null) return;
      e.preventDefault();
      pid = e.pointerId;
      try { b.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer: no capture */ }
      const r = b.getBoundingClientRect();
      press(velocityFromY(e.clientY - r.top, r.height));
    });
    const end = (e: PointerEvent) => { if (e.pointerId === pid) release(); };
    b.addEventListener('pointerup', end);
    b.addEventListener('pointercancel', end);
    b.addEventListener('lostpointercapture', end);
    b.addEventListener('blur', release);
    b.addEventListener('keydown', (e) => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) press(0.8);
    });
    b.addEventListener('keyup', (e) => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      release();
    });
    this.presses.add({ held: () => held, release });
    if (code) {
      this.qkeys.set(code, { press: () => press(0.8), release });
      b.setAttribute('aria-keyshortcuts', keyLetter(code));
    }
  }

  private shiftOctave(d: number): void {
    const next = Math.min(8, Math.max(0, this.octave + d));
    if (next === this.octave) return;
    this.releaseAllPressers();
    this.octave = next;
    this.status(`Keyboard octave C${this.octave} to C${this.octave + 1}.`);
    this.render();
  }

  private flashKit(slot: number): void {
    const p = this.kitPads[slot];
    if (!p) return;
    p.classList.add('hit');
    window.setTimeout(() => p.classList.remove('hit'), 120);
  }

  // ---- status and learn

  private status(text: string): void {
    if (text === this.statusText) return;
    this.statusText = text;
    setText(this.els.status, text);
    setText(this.els.live, text);
    if (text) this.deps.onStatus?.(text);
  }

  private paintLearn(): void {
    document.body.classList.toggle('learning', this.learn === 'pick');
    const b = this.els.learn;
    if (b) {
      b.setAttribute('aria-pressed', String(this.learn !== 'off'));
      b.classList.toggle('on', this.learn !== 'off');
    }
    if (this.learn === 'off') return;
    if (!this.inputs().length) this.status('No MIDI device is connected. Connect one, then press LEARN again.');
    else if (this.learn === 'pick') this.status('MIDI learn: touch a knob here, or in Sound or Patch.');
    else this.status(`MIDI learn: now move a controller for ${targetName(this.app.doc, this.learn)}.`);
  }

  // ---- render

  /** Paint values, and rebuild only the piece whose signature changed (never under a finger). */
  render(force = false): void {
    const l = this.deps.layer();
    if (!l) return;
    if (!this.built) this.buildFrame();
    const doc = this.app.doc;
    const i = doc.layers.indexOf(l);
    const compact = this.isCompact;
    this.root.dataset.compact = String(compact);

    if (l.id !== this.lastLayerId) {
      // Another layer: a morph, a pickup and the pad's spring belong to the one left behind.
      this.lastLayerId = l.id;
      this.pickup.clear();
      cancelAnimationFrame(this.xyRaf);
      this.paintRibbonsFor(l);
    }

    const names = this.inputs().map((x) => x.name ?? x.id).join(',');
    const bezel = [compact, l.id, doc.layers.map((x) => `${x.id}:${x.name}:${x.kind}`).join(','), this.deps.listening(l.id), this.armed === i,
      names, this.access ? 1 : 0, this.midiError, this.midiAvailable].join('|');
    if (force || bezel !== this.sigs.bezel) {
      this.sigs.bezel = bezel;
      this.rebuildKeepingFocus(this.els.bezel, () => this.buildBezel(l, i));
    }

    const xy = [l.id, layoutOf(l.patch).keys.length, JSON.stringify(doc.perform?.xy ?? null)].join('|');
    if (xy !== this.sigs.xy && this.xyDrag === null) { this.sigs.xy = xy; this.refreshXyTargets(l); }

    const scenes = [l.id, l.states.map((s) => `${s.id}:${s.name}`).join(','), this.quant, compact].join('|');
    if (scenes !== this.sigs.scenes) { this.sigs.scenes = scenes; this.buildScenePads(l); }

    const macros = [compact, inputAt(l.patch) >= 0, l.id, (l.patch.macroNames ?? []).join(',')].join('|');
    if (macros !== this.sigs.macros && !this.knobs.some((k) => k?.dragging) && !this.blendKnob?.dragging) {
      this.sigs.macros = macros;
      this.buildMacros(l);
    }

    // The deck: another layer lets go of what it holds and is rebuilt; anything else waits for open hands.
    const deck = [l.id, l.kind, this.mode, this.octave, compact, JSON.stringify(l.kit), l.tune.root, l.tune.scale].join('|');
    if (force || deck !== this.sigs.deck) {
      const layerKey = `${l.id}:${l.kind}`;
      const switched = layerKey !== this.sigs.deckLayer;
      if (switched) this.releaseAllPressers();
      if (switched || ![...this.presses].some((p) => p.held())) {
        this.sigs.deck = deck;
        this.sigs.deckLayer = layerKey;
        this.rebuildKeepingFocus(this.els.deck, () => this.buildDeck(l));
      }
    }

    if (this.mapOpen) this.paintMap();
    this.paintValues(l);
    this.paintLearn();
  }

  /** Rebuild `host`'s children, handing keyboard focus back to the control with the same `data-fid`. */
  private rebuildKeepingFocus(host: HTMLElement | undefined, build: () => void): void {
    if (!host) return;
    const a = document.activeElement;
    const fid = a instanceof HTMLElement && host.contains(a) ? a.dataset.fid : undefined;
    build();
    if (fid) host.querySelector<HTMLElement>(`[data-fid="${fid}"]`)?.focus();
  }

  // ---- the frame (built once)

  private buildFrame(): void {
    this.built = true;
    const live = h('div', 'pf-sr');
    live.setAttribute('role', 'status');
    this.els.live = live;
    const bezel = h('div', 'pf-bezel');
    bezel.setAttribute('role', 'toolbar');
    bezel.setAttribute('aria-label', 'Perform bezel');
    this.els.bezel = bezel;
    const upper = h('div', 'pf-upper');
    upper.append(this.buildExpr(), this.buildXy(), this.buildRight());
    const deck = h('div', 'keys-deck pf-keys');
    this.els.deck = deck;
    this.root.append(bezel, upper, deck, this.buildMapShell(), live);
    this.box.replaceChildren(this.root);
  }

  // ---- bezel

  private buildBezel(l: Layer, i: number): void {
    const app = this.app;
    const doc = app.doc;
    const compact = this.isCompact;
    const bz = this.els.bezel;
    bz.replaceChildren();

    const lyrs = h('div', 'pf-lyrs');
    lyrs.setAttribute('role', 'group');
    lyrs.setAttribute('aria-label', 'Layer to play');
    doc.layers.slice(0, 8).forEach((x, k) => {
      const b = btn(`hw-btn sm${x.id === l.id ? ' on' : ''}`, compact ? `${k + 1}` : `${KIND_GLYPH[x.kind] ?? '●'}${k + 1} ${x.name.slice(0, 4)}`, () => { app.ui.layerId = x.id; app.ui.changed(); });
      b.setAttribute('aria-label', `Play layer ${k + 1}, ${x.name}`);
      b.setAttribute('aria-pressed', String(x.id === l.id));
      b.dataset.fid = `lyr${k}`;
      lyrs.append(b);
    });
    bz.append(lyrs, h('span', 'pf-sep'));

    const listening = this.deps.listening(l.id);
    const listen = btn(`hw-btn sm${listening ? ' cyan-on' : ''}`, '', () => { this.deps.toggleListen(l.id); this.render(true); },
      'The mic drives this layer\'s sung features while its notes come from MIDI or the keys.');
    listen.append(h('span', 'led'), compact ? 'LSN' : 'LISTEN');
    listen.setAttribute('aria-pressed', String(listening));
    listen.dataset.fid = 'listen';
    this.els.listen = listen;
    const arm = btn(`hw-btn sm${this.armed === i ? ' on' : ''}`, '', () => {
      const host = app.host;
      // The first press turns the mic on; the next one arms.
      if (!host || !app.stream) { void app.micOn(); return; }
      const on = this.armed !== i;
      if (this.armed >= 0) host.arm(this.armed, false);
      if (on) host.arm(i, true);
      this.armed = on ? i : -1;
      this.render(true);
    }, 'Live follow: your voice plays this layer.');
    arm.append(h('span', 'led'), 'ARM');
    arm.setAttribute('aria-pressed', String(this.armed === i));
    arm.dataset.fid = 'arm';
    const rec = btn('hw-btn sm pf-hide-compact', '● REC', () => this.deps.toggleRecord(), 'Record a pass: press to start, press to stop.');
    rec.setAttribute('aria-pressed', String(this.deps.recording()));
    rec.classList.toggle('rec-on', this.deps.recording());
    rec.dataset.fid = 'rec';
    this.els.record = rec;
    bz.append(listen, arm, rec);

    const status = h('span', 'pf-status pf-hide-compact', this.statusText);
    this.els.status = status;
    bz.append(status);

    // MIDI.
    const midi = h('div', 'pf-midi');
    const names = this.inputs().map((x) => x.name ?? x.id);
    let pill: string;
    if (!this.midiAvailable) pill = '✕ MIDI n/a';
    else if (!this.access) pill = this.midiError ? '✕ MIDI error' : '○ MIDI off';
    else pill = names.length ? `● ${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ''}` : '○ no device';
    const pillEl = h('span', 'oled cyan dim pf-pill', compact && names.length ? `● ${names.length}` : pill);
    pillEl.title = !this.midiAvailable ? 'This browser has no Web MIDI (Safari, for one). The keys, pad, ribbons and macros still play.'
      : this.midiError ? `MIDI: ${this.midiError}` : names.length ? `MIDI: ${names.join(', ')}` : 'MIDI: no device connected.';
    pillEl.setAttribute('role', 'img');
    pillEl.setAttribute('aria-label', pillEl.title);
    midi.append(pillEl);
    if (this.midiAvailable && !this.access) {
      const c = btn('hw-btn sm cyan-on', 'CONNECT', () => { void this.connect(); }, 'The browser asks before a page may use MIDI devices.');
      c.dataset.fid = 'connect';
      midi.append(c);
    }
    const learn = btn(`hw-btn sm${this.learn !== 'off' ? ' on' : ''}`, '', () => {
      this.learn = this.learn === 'off' ? 'pick' : 'off';
      if (this.learn === 'off') this.status('');
      this.paintLearn();
    }, 'Press LEARN, touch a control on screen, then move a controller.');
    learn.append(h('span', 'led'), 'LEARN');
    learn.setAttribute('aria-pressed', String(this.learn !== 'off'));
    learn.disabled = !this.midiAvailable;
    learn.dataset.fid = 'learn';
    this.els.learn = learn;
    const map = btn('hw-btn sm', 'MAP', () => this.setMapOpen(!this.mapOpen), 'The learned controllers, channel routing, pickup and timing.');
    map.setAttribute('aria-expanded', String(this.mapOpen));
    map.setAttribute('aria-haspopup', 'dialog');
    map.dataset.fid = 'map';
    this.els.mapBtn = map;
    midi.append(learn, map);
    bz.append(midi);
  }

  // ---- MAP popover

  private buildMapShell(): HTMLElement {
    const m = h('div', 'pf-map');
    m.hidden = true;
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-label', 'MIDI map');
    this.els.map = m;
    return m;
  }

  private setMapOpen(on: boolean): void {
    this.mapOpen = on;
    this.els.map.hidden = !on;
    this.els.mapBtn?.setAttribute('aria-expanded', String(on));
    this.els.mapBtn?.classList.toggle('on', on);
    this.mapSig = '';
    if (on) { this.paintMap(); this.els.map.querySelector<HTMLElement>('button, select')?.focus(); }
    else if (this.els.map.contains(document.activeElement)) this.els.mapBtn?.focus();
  }

  private paintMap(): void {
    const m = this.els.map;
    const doc = this.app.doc;
    const l = this.deps.layer();
    const sig = [JSON.stringify(doc.perform ?? null), this.pickupOn, this.mapPage, doc.layers.map((x) => x.id + x.name).join(',')].join('|');
    if (sig !== this.mapSig && !m.contains(document.activeElement as Node | null)) {
      this.mapSig = sig;
      m.replaceChildren();
      const head = h('div', 'pf-map-head');
      head.append(h('span', '', 'MIDI MAP'));
      const close = btn('hw-btn sm', '×', () => this.setMapOpen(false), 'Close the MIDI map', 'Close the MIDI map');
      head.append(close);
      const row = h('div', 'pf-map-row');
      const pick = btn(`hw-btn sm${this.pickupOn ? ' cyan-on' : ''}`, '', () => {
        this.pickupOn = !this.pickupOn;
        this.pickup.clear();
        this.saveSettings();
        this.mapSig = '';
        this.paintMap();
        this.status(this.pickupOn ? 'MIDI pickup on: a knob waits until it reaches the value.' : 'MIDI pickup off: knobs set the value outright.');
      }, 'Pickup: a controller is ignored until it reaches the value it would set, so nothing jumps.');
      pick.append(h('span', 'led'), 'PICKUP');
      pick.setAttribute('aria-pressed', String(this.pickupOn));
      const lat = h('span', 'oled cyan pf-lat');
      lat.setAttribute('aria-live', 'off');
      this.els.lat = lat;
      row.append(pick, lat, btn('hw-btn sm', 'CLEAR', () => { this.delays.length = 0; this.paintLatency(); }, 'Forget the timings so far'));
      m.append(head, row);

      const map = doc.perform?.map ?? [];
      const per = 4;
      const pages = Math.max(1, Math.ceil(map.length / per));
      this.mapPage = Math.min(this.mapPage, pages - 1);
      const list = h('div', 'pf-map-list');
      if (!map.length) list.append(h('p', 'pf-map-note', 'No controllers learned yet. Press LEARN, touch a knob, move a controller.'));
      map.slice(this.mapPage * per, this.mapPage * per + per).forEach((x) => {
        const it = h('div', 'pf-map-item');
        const t = `${x.device} · ch${x.channel + 1} · CC${x.cc} → ${targetName(doc, x.target)}`;
        const s = h('span', '', t);
        s.title = t;
        const f = btn('hw-btn sm', '×', () => { this.app.run(() => this.app.store.dispatch('forgetMidi', { device: x.device, channel: x.channel, cc: x.cc })); this.render(); }, `Forget ${t}`, `Forget ${t}`);
        it.append(s, f);
        list.append(it);
      });
      m.append(list);
      if (pages > 1) {
        const pg = h('div', 'pf-map-row');
        const prev = btn('hw-btn sm', '‹', () => { this.mapPage = Math.max(0, this.mapPage - 1); this.mapSig = ''; this.paintMap(); }, 'Previous controllers');
        const next = btn('hw-btn sm', '›', () => { this.mapPage = Math.min(pages - 1, this.mapPage + 1); this.mapSig = ''; this.paintMap(); }, 'Next controllers');
        prev.disabled = this.mapPage === 0;
        next.disabled = this.mapPage >= pages - 1;
        pg.append(prev, h('span', 'oled dim', `${this.mapPage + 1}/${pages}`), next);
        m.append(pg);
      }
      m.append(h('p', 'pf-map-note', 'MIDI channel → layer'));
      const grid = h('div', 'pf-map-chans');
      for (let c = 0; c < MIDI_CHANNELS; c++) {
        const lab = h('label');
        lab.append(`CH ${c + 1}`);
        const sel = h('select');
        sel.name = `midi-ch-${c + 1}`;
        sel.setAttribute('aria-label', `Layer MIDI channel ${c + 1} plays`);
        sel.append(new Option('· selected', ''));
        doc.layers.forEach((x, k) => sel.append(new Option(`${k + 1} ${x.name}`, x.id)));
        sel.value = doc.perform?.channels[c] ?? '';
        sel.addEventListener('change', () => { this.app.run(() => this.app.store.dispatch('setPerform', { channel: c, layer: sel.value })); });
        lab.append(sel);
        grid.append(lab);
      }
      m.append(grid);
      void l;
    }
    this.paintLatency();
  }

  private paintLatency(): void {
    const d = this.delays;
    setText(this.els.lat, d.length ? `p95 ${percentile(d, 95).toFixed(2)} ms · n=${d.length}` : 'p95 — ms · no notes yet');
  }

  // ---- expression & vocal bay

  private buildExpr(): HTMLElement {
    const bay = h('div', 'hw-section pf-bay pf-expr');
    const head = h('div', 'sec-head');
    head.append(h('span', '', 'EXPRESSION & VOCAL'));
    const pitch = h('span', 'oled cyan', '—');
    pitch.style.minHeight = '0';
    pitch.style.padding = '2px 6px';
    pitch.title = 'The pitch you are singing';
    this.els.pitch = pitch;
    head.append(pitch);
    const body = h('div', 'pf-body');

    const vocal = h('div', 'pf-vocal');
    vocal.setAttribute('role', 'group');
    vocal.setAttribute('aria-label', 'Sung features');
    for (const [name, label] of [['volume', 'VOL'], ['intensity', 'INT'], ['hardness', 'HRD'], ['pitch', 'PIT']] as const) {
      const m = h('div', 'pf-vm');
      m.dataset.feature = name;
      const meter = h('span', 'led-meter');
      const fill = h('i');
      meter.append(fill);
      const out = h('output', '', '—');
      m.append(h('b', '', label), meter, out);
      m.title = name;
      this.els[`vm-${name}`] = fill;
      this.els[`vo-${name}`] = out;
      vocal.append(m);
    }

    const ribbons = h('div', 'pf-ribbons');
    for (const def of RIBBONS) ribbons.append(this.buildRibbon(def));

    const pads = h('div', 'touch-pads');
    const hold = btn('touch-pad', '○ HOLD', () => this.setSustain(!this.sustain), 'Sustain: released notes keep sounding until HOLD is off, or PANIC.');
    hold.setAttribute('aria-pressed', 'false');
    this.els.hold = hold;
    const freeze = btn('touch-pad', '◈ V-FREEZE', () => this.toggleFreeze(), 'Freeze the vowel you are singing into the layer\'s band shape. Press again to put it back.');
    freeze.setAttribute('aria-pressed', 'false');
    this.els.freeze = freeze;
    pads.append(hold, freeze);

    body.append(vocal, ribbons, pads);
    bay.append(head, body);
    return bay;
  }

  private buildRibbon(def: RibbonDef): HTMLElement {
    const col = h('div', `ribbon-col ${def.cls}`);
    const well = h('div', 'ribbon-well');
    well.tabIndex = 0;
    well.setAttribute('role', 'slider');
    well.setAttribute('aria-label', def.aria);
    well.setAttribute('aria-orientation', 'vertical');
    well.setAttribute('aria-valuemin', def.bipolar ? '-100' : '0');
    well.setAttribute('aria-valuemax', '100');
    const thumb = h('div', 'ribbon-thumb');
    well.append(thumb);
    const read = h('span', 'pf-rib-read');
    col.append(well, read, h('span', '', def.label));
    let pid: number | null = null;
    const from = (e: PointerEvent) => { const r = well.getBoundingClientRect(); this.sendPerf(def, ribbonValue(e.clientY, r.top, r.height, def.bipolar)); };
    well.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || pid !== null) return;
      e.preventDefault();
      pid = e.pointerId;
      try { well.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer: no capture */ }
      from(e);
    });
    well.addEventListener('pointermove', (e) => { if (e.pointerId === pid) from(e); });
    const end = (e: PointerEvent) => {
      if (e.pointerId !== pid) return;
      pid = null;
      if (def.spring) this.sendPerf(def, 0);
    };
    well.addEventListener('pointerup', end);
    well.addEventListener('pointercancel', end);
    well.addEventListener('lostpointercapture', end);
    well.addEventListener('keydown', (e) => {
      const cur = this.curVals()[def.idx];
      const step = e.shiftKey ? 0.2 : 0.05;
      let v: number | null = null;
      if (e.key === 'ArrowUp' || e.key === 'ArrowRight') v = cur + step;
      else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') v = cur - step;
      else if (e.key === 'Home') v = def.bipolar ? -1 : 0;
      else if (e.key === 'End') v = 1;
      else if (e.key === 'PageUp') v = cur + 0.25;
      else if (e.key === 'PageDown') v = cur - 0.25;
      if (v === null) return;
      e.preventDefault();
      this.sendPerf(def, Math.max(def.bipolar ? -1 : 0, Math.min(1, v)));
    });
    // The bend springs back to the centre when let go (pointer, cancel, or keyboard).
    if (def.spring) well.addEventListener('keyup', (e) => { if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) this.sendPerf(def, 0); });
    this.ribbons[def.key] = { well, thumb, read, def, active: () => pid !== null };
    this.paintRibbon(def, 0);
    return col;
  }

  private curVals(): [number, number, number] {
    const l = this.deps.layer();
    return (l && this.perfVals.get(l.id)) || [0, 0, 0];
  }

  private storePerf(layerId: string, idx: number, v: number): void {
    const a = this.perfVals.get(layerId) ?? [0, 0, 0];
    a[idx] = v;
    this.perfVals.set(layerId, a);
  }

  /** The ribbon moved `def` to `v`: the engine hears it and a pass records it. */
  private sendPerf(def: RibbonDef, v: number): void {
    const l = this.deps.layer();
    if (!l) return;
    const i = this.app.doc.layers.indexOf(l);
    this.app.host?.send(MSG_SET_PERF, i, def.idx, 0, v);
    this.app.rec.move(l.id, def.key, v);
    this.storePerf(l.id, def.idx, v);
    this.paintRibbon(def, v);
  }

  private paintRibbon(def: RibbonDef, v: number): void {
    const r = this.ribbons[def.key];
    if (!r) return;
    const top = `${ribbonThumbPct(v, def.bipolar).toFixed(1)}%`;
    if (r.thumb.style.top !== top) r.thumb.style.top = top;
    const txt = pctText(v, def.bipolar);
    setText(r.read, txt);
    r.well.setAttribute('aria-valuenow', String(Math.round(v * 100)));
    r.well.setAttribute('aria-valuetext', txt);
  }

  private paintRibbonsFor(l: Layer): void {
    const vals = this.perfVals.get(l.id) ?? [0, 0, 0];
    for (const def of RIBBONS) if (!this.ribbons[def.key]?.active()) this.paintRibbon(def, vals[def.idx]);
  }

  /** V-FREEZE: the vowel being sung becomes the layer's band shape; again puts it back. */
  private toggleFreeze(): void {
    const l = this.deps.layer();
    if (!l) return;
    const saved = this.frozen.get(l.id);
    if (saved) {
      this.frozen.delete(l.id);
      this.setValues(l.id, saved);
      this.paintFreeze();
      this.status('Vowel released.');
      return;
    }
    const m = this.app.haveMeters ? this.app.meters : null;
    const bands = m ? captureVowelBands(m) : null;
    if (!bands || bands.every((x) => x === 0)) { this.status('No vowel heard yet: sing a vowel, then press V-FREEZE.'); return; }
    const keys = layoutOf(l.patch).keys;
    let module = '';
    for (const k of keys) {
      const p = /^(.*(?:^|\.)partials\d+)\.tone_bands\.0$/.exec(k);
      if (p) { module = p[1]; break; }
    }
    if (!module) for (const k of keys) {
      const s = /^(.*(?:^|\.)shaped_noise\d+)\.bands\.0$/.exec(k);
      if (s) { module = s[1]; break; }
    }
    if (!module) { this.status('This layer has no band shape to freeze a vowel into.'); return; }
    const lay = layoutOf(l.patch);
    const values = Object.fromEntries(Object.entries(vowelBandValues(module, bands)).filter(([k]) => lay.index.has(k)));
    if (!Object.keys(values).length) { this.status('This layer has no band shape to freeze a vowel into.'); return; }
    const prev: Record<string, number> = {};
    for (const k of Object.keys(values)) prev[k] = this.valueOf({ layer: l.id, key: k });
    this.frozen.set(l.id, prev);
    this.setValues(l.id, values);
    this.paintFreeze();
    this.status(`Vowel frozen into ${keyLabel(module)}. Press V-FREEZE again to put it back.`);
  }

  private paintFreeze(): void {
    const l = this.deps.layer();
    const b = this.els.freeze;
    if (!b) return;
    const on = !!l && this.frozen.has(l.id);
    b.classList.toggle('violet-on', on);
    b.setAttribute('aria-pressed', String(on));
    setText(b, on ? '◈ FROZEN' : '◈ V-FREEZE');
  }

  // ---- XY pad

  private buildXy(): HTMLElement {
    const bay = h('div', 'hw-section pf-bay pf-xy');
    const head = h('div', 'sec-head');
    head.append(h('span', '', 'X/Y PAD'));
    const seg = h('div', 'seg-mini');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'XY pad mode');
    const titles: Record<XyMode, string> = {
      free: 'FREE: the dot jumps to your finger and stays where you leave it.',
      spring: 'SPRING: the dot jumps to your finger and springs back to the centre when you let go.',
      latch: 'LATCH: the dot moves with your finger from where it is (no jump) and stays when you let go.',
    };
    for (const m of ['free', 'spring', 'latch'] as const) {
      const b = btn('', m.toUpperCase(), () => {
        this.xyMode = m;
        this.saveSettings();
        this.paintXyMode();
        this.status(titles[m]);
      }, titles[m]);
      b.setAttribute('aria-label', `${m.toUpperCase()}. ${titles[m]}`);
      b.dataset.mode = m;
      seg.append(b);
    }
    this.els.xySeg = seg;
    head.append(seg);

    const top = h('div', 'pf-xy-top');
    const axes = [0, 1].map((a) => {
      const sel = h('select');
      sel.name = a === 0 ? 'xyAcross' : 'xyUp';
      sel.setAttribute('aria-label', a === 0 ? 'What the pad moves across' : 'What the pad moves up');
      sel.addEventListener('change', () => {
        const l = this.deps.layer();
        if (!l) return;
        const t = (s: HTMLSelectElement) => (s.value ? { layer: l.id, key: s.value } : null);
        this.app.run(() => this.app.store.dispatch('setPerform', { xy: [t(axes[0]), t(axes[1])] }));
      });
      const lab = h('label');
      lab.append(h('span', '', a === 0 ? 'X:' : 'Y:'), sel);
      top.append(lab);
      return sel;
    });
    this.els.xyX = axes[0];
    this.els.xyY = axes[1];

    const pad = h('div', 'xy-pad');
    pad.tabIndex = 0;
    pad.setAttribute('role', 'group');
    pad.setAttribute('aria-label', 'XY pad. Drag, or use the arrow keys.');
    this.els.xy = pad;
    const trail = h('canvas', 'xy-trail');
    trail.setAttribute('aria-hidden', 'true');
    const dot = h('span', 'xy-dot');
    this.els.xyDot = dot;
    const empty = h('span', 'pf-xy-empty', 'Pick X or Y above, then drag.');
    this.els.xyEmpty = empty;
    const read = h('span', 'pf-xy-read');
    this.els.xyRead = read;
    pad.append(trail, dot, empty, read);
    this.els.xyTrail = trail;
    this.wireXy(pad);
    bay.append(head, top, pad);
    this.paintXyMode();
    return bay;
  }

  private paintXyMode(): void {
    this.els.xySeg?.querySelectorAll<HTMLElement>('button').forEach((b) => {
      const on = b.dataset.mode === this.xyMode;
      b.setAttribute('aria-pressed', String(on));
      b.classList.toggle('on', on);
    });
    if (this.els.xyDot) this.els.xyDot.dataset.mode = this.xyMode;
  }

  private xyTargets(l: Layer): [PerfTarget | null, PerfTarget | null] {
    const xy = this.app.doc.perform?.xy ?? [null, null];
    return [xy[0] && xy[0].layer === l.id ? xy[0] : null, xy[1] && xy[1].layer === l.id ? xy[1] : null];
  }

  private refreshXyTargets(l: Layer): void {
    const cur = this.xyTargets(l);
    [this.els.xyX, this.els.xyY].forEach((e, a) => {
      const sel = e as HTMLSelectElement;
      if (document.activeElement === sel) return;
      sel.replaceChildren(new Option('(nothing)', ''));
      MACRO_NAMES.forEach((name, k) => sel.append(new Option(`macro ${name}`, `macro${k + 1}`)));
      for (const key of layoutOf(l.patch).keys) sel.append(new Option(keyLabel(key), key));
      sel.value = cur[a]?.key ?? '';
    });
  }

  private wireXy(pad: HTMLElement): void {
    const move = (x: number, y: number, trail = true) => {
      const l = this.deps.layer();
      if (!l) return;
      const [tx, ty] = this.xyTargets(l);
      const v: Record<string, number> = {};
      if (tx) v[tx.key] = x;
      if (ty) v[ty.key] = y;
      if (Object.keys(v).length) this.setValues(l.id, v);
      this.placeDot(x, y);
      if (trail) this.pushTrail(x, y);
    };
    const norm = (e: PointerEvent) => {
      const r = pad.getBoundingClientRect();
      return { x: clamp01((e.clientX - r.left) / r.width), y: clamp01(1 - (e.clientY - r.top) / r.height) };
    };
    let anchor: { fx: number; fy: number; x0: number; y0: number } | null = null;
    pad.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.xyDrag !== null) return;
      const l = this.deps.layer();
      if (!l) return;
      const [tx, ty] = this.xyTargets(l);
      if (!tx && !ty) { this.status('Pick what the pad moves first (X: or Y:).'); return; }
      cancelAnimationFrame(this.xyRaf);
      this.xyDrag = e.pointerId;
      try { pad.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer: no capture */ }
      const p = norm(e);
      if (this.xyMode === 'latch') {
        anchor = { fx: p.x, fy: p.y, x0: tx ? this.valueOf(tx) : 0.5, y0: ty ? this.valueOf(ty) : 0.5 };
        this.xyTrail = [];
      } else { anchor = null; move(p.x, p.y); }
    });
    pad.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.xyDrag) return;
      const p = norm(e);
      if (anchor) move(clamp01(anchor.x0 + p.x - anchor.fx), clamp01(anchor.y0 + p.y - anchor.fy));
      else move(p.x, p.y);
    });
    const end = (e: PointerEvent) => {
      if (e.pointerId !== this.xyDrag) return;
      this.xyDrag = null;
      anchor = null;
      if (this.xyMode === 'spring') this.springHome(move);
    };
    pad.addEventListener('pointerup', end);
    pad.addEventListener('pointercancel', end);
    pad.addEventListener('lostpointercapture', end);
    pad.addEventListener('keydown', (e) => {
      const d = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] } as Record<string, number[]>)[e.key];
      if (!d) return;
      e.preventDefault();
      const l = this.deps.layer();
      if (!l) return;
      const [tx, ty] = this.xyTargets(l);
      const step = e.shiftKey ? 0.1 : 0.02;
      const x = tx ? this.valueOf(tx) : 0.5;
      const y = ty ? this.valueOf(ty) : 0.5;
      move(clamp01(x + d[0] * step), clamp01(y + d[1] * step), false);
    });
  }

  /** SPRING: ease both axes back to the centre. */
  private springHome(move: (x: number, y: number, trail?: boolean) => void): void {
    const l = this.deps.layer();
    if (!l) return;
    const [tx, ty] = this.xyTargets(l);
    if (!tx && !ty) return;
    let x = tx ? this.valueOf(tx) : 0.5;
    let y = ty ? this.valueOf(ty) : 0.5;
    let last = performance.now();
    cancelAnimationFrame(this.xyRaf);
    const step = (now: number) => {
      const dt = now - last;
      last = now;
      x = springToward(x, 0.5, dt);
      y = springToward(y, 0.5, dt);
      move(x, y, false);
      if (x !== 0.5 || y !== 0.5) this.xyRaf = requestAnimationFrame(step);
    };
    this.xyRaf = requestAnimationFrame(step);
  }

  private placeDot(x: number, y: number): void {
    const dot = this.els.xyDot;
    if (!dot) return;
    dot.style.left = `${(x * 100).toFixed(2)}%`;
    dot.style.top = `${((1 - y) * 100).toFixed(2)}%`;
    this.paintXyRead(x, y);
  }

  private paintXyRead(x: number, y: number): void {
    const l = this.deps.layer();
    if (!l) return;
    const [tx, ty] = this.xyTargets(l);
    const part = (lab: string, t: PerfTarget | null, v: number) => (t ? `${lab} ${keyLabel(t.key)} ${Math.round(v * 100)}%` : '');
    setText(this.els.xyRead, [part('X', tx, x), part('Y', ty, y)].filter(Boolean).join(' · '));
  }

  /** A phosphor trail behind the dot; off with prefers-reduced-motion. */
  private pushTrail(x: number, y: number): void {
    if (reducedMotion()) return;
    const now = performance.now();
    this.xyTrail.push({ x, y, t: now });
    if (this.xyTrail.length > 64) this.xyTrail.shift();
    if (!this.xyTrailRaf) this.xyTrailRaf = requestAnimationFrame(this.drawTrail);
  }

  private drawTrail = (): void => {
    this.xyTrailRaf = 0;
    const c = this.els.xyTrail as HTMLCanvasElement | undefined;
    let ctx: CanvasRenderingContext2D | null = null;
    try { ctx = c?.getContext('2d') ?? null; } catch { ctx = null; }
    if (!c || !ctx) { this.xyTrail = []; return; }
    const w = c.clientWidth;
    const hh = c.clientHeight;
    const dpr = globalThis.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(hh * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(hh * dpr); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hh);
    const now = performance.now();
    this.xyTrail = this.xyTrail.filter((p) => now - p.t < 700);
    const pts = this.xyTrail;
    ctx.lineCap = 'round';
    ctx.strokeStyle = getComputedStyle(c).getPropertyValue('--hw-amber').trim() || '#ff9f1c';
    for (let k = 1; k < pts.length; k++) {
      ctx.globalAlpha = Math.max(0, 1 - (now - pts[k].t) / 700) * 0.7;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(pts[k - 1].x * w, (1 - pts[k - 1].y) * hh);
      ctx.lineTo(pts[k].x * w, (1 - pts[k].y) * hh);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (pts.length) this.xyTrailRaf = requestAnimationFrame(this.drawTrail);
  };

  // ---- scenes and macros

  private buildRight(): HTMLElement {
    const bay = h('div', 'hw-section pf-bay pf-right');
    bay.dataset.bank = 'scenes';
    this.els.right = bay;
    const head = h('div', 'sec-head');
    head.append(h('span', '', 'SCENES'));
    const quant = h('div', 'seg-mini');
    quant.setAttribute('role', 'group');
    quant.setAttribute('aria-label', 'Scene launch quantize');
    for (const q of ['now', 'beat', 'bar'] as const) {
      const b = btn('', q.toUpperCase(), () => {
        this.quant = q;
        this.saveSettings();
        this.paintQuant();
        this.status(q === 'now' ? 'Scenes launch at once.' : `Scenes launch on the next ${q} line.`);
      }, q === 'now' ? 'Launch at once' : `Launch on the next ${q}`);
      b.dataset.q = q;
      quant.append(b);
    }
    this.els.quant = quant;
    const pages = h('div', 'seg-mini pf-pages');
    pages.setAttribute('role', 'group');
    pages.setAttribute('aria-label', 'Right bay page');
    for (const [bank, label] of [['scenes', 'SCN'], ['macros', 'MAC']] as const) {
      const b = btn('', label, () => { bay.dataset.bank = bank; this.paintBank(); }, bank === 'scenes' ? 'Scene pads' : 'Macro knobs');
      b.dataset.bank = bank;
      pages.append(b);
    }
    this.els.pages = pages;
    head.append(quant, pages);

    const body = h('div', 'pf-body');
    const sb = h('div', 'pf-scenes-body');
    const pads = h('div', 'scene-pads');
    pads.setAttribute('role', 'group');
    pads.setAttribute('aria-label', 'Scenes');
    this.els.scenePads = pads;
    this.morphKnob = new HardwareKnob({
      size: 'std', label: 'MORPH', value: morphKnobFromMs(SCENE_MS), defaultValue: morphKnobFromMs(SCENE_MS),
      format: (v) => `${morphMsFromKnob(v)}ms`, ariaLabel: 'Scene morph time in milliseconds',
      onCommit: (v) => {
        const l = this.deps.layer();
        if (l) this.app.run(() => this.app.store.dispatch('setLayer', { id: l.id, sceneMs: morphMsFromKnob(v) }));
      },
    });
    sb.append(pads, this.morphKnob.el);
    const macros = h('div', 'pf-macros');
    this.els.macros = macros;
    body.append(sb, macros);
    bay.append(head, body);
    this.paintQuant();
    this.paintBank();
    return bay;
  }

  private paintQuant(): void {
    this.els.quant?.querySelectorAll<HTMLElement>('button').forEach((b) => {
      const on = b.dataset.q === this.quant;
      b.setAttribute('aria-pressed', String(on));
      b.classList.toggle('on', on);
    });
  }

  private paintBank(): void {
    const bank = this.els.right?.dataset.bank;
    this.els.pages?.querySelectorAll<HTMLElement>('button').forEach((b) => {
      const on = b.dataset.bank === bank;
      b.setAttribute('aria-pressed', String(on));
      b.classList.toggle('on', on);
    });
  }

  private buildScenePads(l: Layer): void {
    const pads = this.els.scenePads;
    pads.replaceChildren();
    for (let k = 0; k < 8; k++) {
      const s = l.states[k];
      if (!s) {
        const e = h('button', 'scene-pad empty', '—');
        e.type = 'button';
        e.disabled = true;
        e.setAttribute('aria-label', `Scene ${k + 1}: empty. Add a state in Sound, States.`);
        pads.append(e);
        continue;
      }
      const b = h('button', 'scene-pad');
      b.type = 'button';
      b.dataset.k = String(k);
      b.title = `Scene ${k + 1}: ${s.name || `State ${k + 1}`}`;
      b.setAttribute('aria-label', b.title);
      b.addEventListener('click', () => this.launchScene(k));
      pads.append(b);
    }
    this.paintScenes(l);
  }

  /** Current / queued / morphing, each with a glyph as well as a style. */
  private paintScenes(l: Layer): void {
    const cur = this.scene.get(l.id) ?? -1;
    const q = this.queued.get(l.id)?.k ?? -1;
    const m = this.morph && this.morph.layerId === l.id ? this.morph.k : -1;
    this.els.scenePads?.querySelectorAll<HTMLElement>('.scene-pad:not(.empty)').forEach((b) => {
      const k = Number(b.dataset.k);
      const s = l.states[k];
      b.classList.toggle('current', k === cur);
      b.classList.toggle('queued', k === q);
      b.classList.toggle('morphing', k === m);
      if (k !== m) b.style.removeProperty('--prog');
      b.setAttribute('aria-pressed', String(k === cur));
      const glyph = k === q ? '◌ ' : k === m ? '≈ ' : k === cur ? '▶ ' : '';
      setText(b, `${glyph}${k + 1} ${(s?.name || `State ${k + 1}`).toUpperCase()}`);
    });
  }

  /** Tap a scene: morph to its state over the layer's scene time, on the next beat or bar if asked. */
  private launchScene(k: number): void {
    const l = this.deps.layer();
    if (!l || !l.states[k]) return;
    if (!this.app.host) {
      // Cold engine: wake it, then launch this very tap's scene (not just the next one).
      void this.app.wake().then((h2) => { if (h2) this.launchScene(k); });
      return;
    }
    const old = this.queued.get(l.id);
    if (old) { window.clearTimeout(old.timer); this.queued.delete(l.id); }
    const m = this.app.haveMeters ? this.app.meters : null;
    let delay = 0;
    if (m && m[M_PLAYING] === 1 && this.app.doc.sections[Math.round(m[M_SECTION])]?.feel === 'grid') {
      delay = quantizedSceneDelayMs(this.quant, m[M_BPM], m[M_SECTION_POS], 4);
    }
    const id = l.id;
    const fire = () => {
      this.queued.delete(id);
      const now = this.app.doc.layers.find((x) => x.id === id);
      const st = now?.states[k];
      const h2 = this.app.host;
      if (!now || !st || !h2) return;
      const ms = now.sceneMs ?? SCENE_MS;
      h2.send(MSG_MORPH_TO, this.app.doc.layers.indexOf(now), k, 0, ms);
      this.app.rec.scene(id, st.id, ms);
      this.scene.set(id, k);
      this.morph = { layerId: id, k, t0: performance.now(), ms };
      if (this.deps.layer()?.id === id) this.paintScenes(now);
    };
    if (delay > 0) {
      this.queued.set(id, { k, timer: window.setTimeout(fire, delay) });
      this.status(`Scene ${k + 1} queued for the next ${this.quant}.`);
      this.paintScenes(l);
    } else fire();
  }

  private destroyKnobs(): void {
    for (const k of this.knobs) k?.destroy();
    this.knobs = [];
    this.blendKnob?.destroy();
    this.blendKnob = null;
  }

  /** The eight macro knobs (and VOICE <-> SYNTH when the patch has an input), 1:1 with the state's macros. */
  private buildMacros(l: Layer): void {
    this.destroyKnobs();
    const wrap = this.els.macros;
    wrap.replaceChildren();
    const size = this.isCompact ? 'trim' : 'std';
    MACRO_NAMES.forEach((name, k) => {
      const key = `macro${k + 1}`;
      const knob = new HardwareKnob({
        size, label: macroKnobLabel(l.patch.macroNames, k), value: 0.5, defaultValue: 0.5, perfKey: key, ariaLabel: `${(l.patch.macroNames?.[k] || name).toLowerCase()} macro`,
        onInput: (v) => { const cur = this.deps.layer(); if (cur) this.setValue({ layer: cur.id, key }, v); },
      });
      this.knobs.push(knob);
      wrap.append(knob.el);
    });
    const hasInput = inputAt(l.patch) >= 0 && layoutOf(l.patch).index.has('input.mix');
    wrap.style.setProperty('--pf-mcols', hasInput && !this.isCompact ? '5' : '4');
    if (hasInput) {
      this.blendKnob = new HardwareKnob({
        size, label: 'V◄►S', value: 0, defaultValue: 0, perfKey: 'input.mix', dataKey: 'input.mix', ariaLabel: 'Voice to synth blend',
        format: (v) => (v < 0.02 ? 'SYNTH' : v > 0.98 ? 'VOICE' : `${Math.round(v * 100)}% voice`),
        onInput: (v) => { const cur = this.deps.layer(); if (cur) this.setValue({ layer: cur.id, key: 'input.mix' }, v); },
      });
      wrap.append(this.blendKnob.el);
    }
  }

  // ---- the deck: keys, iso pads, kit pads

  private buildDeck(l: Layer): void {
    const deck = this.els.deck;
    deck.replaceChildren();
    this.presses.clear();
    this.qkeys.clear();
    this.kitPads = [];
    const ctl = h('div', 'pf-keys-ctl');
    const surface = h('div', 'pf-surface');
    const compact = this.isCompact;

    if (l.kind === 'beat') {
      const lab = h('div', 'oled dim', 'KIT');
      lab.title = 'Four kit pads. A S D F on the computer keyboard; the harder you hit the lower on the pad, the louder.';
      ctl.append(lab, h('div', 'oled cyan', 'A S D F'));
      const kit = h('div', 'pf-kit');
      kit.setAttribute('role', 'group');
      kit.setAttribute('aria-label', 'Kit pads');
      SLOT_NAMES.forEach((name, k) => {
        const cents = l.kit[k]?.cents ?? 4800;
        const b = h('button', 'kit-pad');
        b.type = 'button';
        b.setAttribute('aria-label', `Hit ${name}`);
        b.append(h('span', 'kp-n', `${k + 1} ${name.toUpperCase()}`), h('span', 'kp-k', `[${keyLetter(QWERTY_PADS[k])}]`), h('span', 'kp-p', noteName(cents)));
        const fns = this.noteFns(l.id, k, cents, () => this.flashKit(k));
        this.bindPress(b, fns, QWERTY_PADS[k]);
        this.kitPads.push(b);
        kit.append(b);
      });
      surface.append(kit);
    } else {
      const seg = h('div', 'seg-mini');
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', 'Keyboard layout');
      for (const [m, label] of [['keys', 'KEYS'], ['iso', 'ISO']] as const) {
        const b = btn(this.mode === m ? 'on' : '', label, () => {
          if (this.mode === m) return;
          this.releaseAllPressers();
          this.mode = m;
          this.saveSettings();
          this.render();
        }, m === 'keys' ? 'A piano keyboard' : 'A scale-locked pad grid in the layer\'s root and scale');
        b.setAttribute('aria-pressed', String(this.mode === m));
        b.dataset.fid = `mode-${m}`;
        seg.append(b);
      }
      const up = btn('hw-btn sm', 'OCT +', () => this.shiftOctave(1), this.octave >= 8 ? 'Already at the highest octave' : 'Move the keys up an octave (X)');
      up.disabled = this.octave >= 8;
      up.dataset.fid = 'oct-up';
      const range = h('div', 'oled', `C${this.octave}–C${this.octave + 1}`);
      range.setAttribute('aria-live', 'polite');
      const down = btn('hw-btn sm', 'OCT −', () => this.shiftOctave(-1), this.octave <= 0 ? 'Already at the lowest octave' : 'Move the keys down an octave (Z)');
      down.disabled = this.octave <= 0;
      down.dataset.fid = 'oct-down';
      ctl.append(seg, up, range, down);

      if (this.mode === 'keys') surface.append(this.buildPiano(l, compact));
      else surface.append(this.buildIso(l, compact));
    }
    deck.append(ctl, surface);
  }

  private buildPiano(l: Layer, compact: boolean): HTMLElement {
    // Full width has room for two octaves; the computer keyboard plays the first octave and a note.
    const lay = buildPianoLayout(this.octave, compact ? 13 : 25);
    const wrap = h('div', 'piano-wrap');
    wrap.style.setProperty('--white-n', String(lay.whiteN));
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Keys');
    const keys = h('div', 'white-keys');
    const make = (k: (typeof lay.whites)[number], cls: string) => {
      const b = h('button', cls);
      b.type = 'button';
      b.setAttribute('aria-label', `Play ${k.name}`);
      b.append(h('span', '', k.black ? k.name.replace(/\d+$/, '') : k.name));
      if (k.code) { const q = h('span', 'qk', keyLetter(k.code)); q.setAttribute('aria-hidden', 'true'); b.append(q); }
      this.bindPress(b, this.noteFns(l.id, 0, noteCents(k.note)), k.code ?? undefined);
      return b;
    };
    for (const k of lay.whites) keys.append(make(k, 'w-key'));
    wrap.append(keys);
    for (const k of lay.blacks) {
      const b = make(k, 'b-key');
      b.style.setProperty('--at', String(k.at));
      wrap.append(b);
    }
    return wrap;
  }

  private buildIso(l: Layer, compact: boolean): HTMLElement {
    const rows = compact ? 4 : 2;
    const cols = compact ? 4 : 8;
    const grid = buildIsoGrid(l.tune.root, l.tune.scale, this.octave, rows, cols);
    const el = h('div', 'pf-iso');
    el.style.setProperty('--rows', String(rows));
    el.style.setProperty('--cols', String(cols));
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'Scale pads');
    // The computer keyboard takes the lowest pads, bottom row first.
    const order = grid.flat().sort((a, b) => a.note - b.note || a.degree - b.degree);
    const codes = new Map<IsoPad, string>();
    order.slice(0, QWERTY_KEYS.length).forEach((p, n) => codes.set(p, QWERTY_KEYS[n]));
    for (const row of grid) {
      for (const p of row) {
        const b = h('button', `iso-pad${p.root ? ' root' : ''}`);
        b.type = 'button';
        b.setAttribute('aria-label', `Play ${p.name}${p.root ? ' (root)' : ''}`);
        b.append(h('span', '', `${p.root ? '◆ ' : ''}${p.name}`));
        const code = codes.get(p);
        if (code) { const q = h('span', 'qk', keyLetter(code)); q.setAttribute('aria-hidden', 'true'); b.append(q); }
        this.bindPress(b, this.noteFns(l.id, 0, noteCents(p.note)), code);
        el.append(b);
      }
    }
    return el;
  }

  // ---- paint

  private paintValues(l: Layer): void {
    const doc = withValues(this.app, this.app.doc, this.pending);
    const cur = doc.layers.find((x) => x.id === l.id) ?? l;
    const st = this.app.ui.editState(cur);
    this.knobs.forEach((k, n) => k?.setValue(st.macros[n] ?? 0.5));
    if (this.blendKnob) this.blendKnob.setValue(st.values['input.mix'] ?? 0);
    const ms = l.sceneMs ?? SCENE_MS;
    this.morphKnob?.setValue(morphKnobFromMs(ms), `${ms}ms`);

    const [tx, ty] = this.xyTargets(l);
    const none = !tx && !ty;
    this.els.xy?.classList.toggle('is-empty', none);
    if (this.els.xyEmpty) this.els.xyEmpty.hidden = !none;
    if (this.els.xyDot) this.els.xyDot.hidden = none;
    if (!none && this.xyDrag === null) {
      const x = tx ? targetValue(this.app, doc, tx) : 0.5;
      const y = ty ? targetValue(this.app, doc, ty) : 0.5;
      this.placeDot(x, y);
    } else if (none) setText(this.els.xyRead, '');
    for (const [e, t] of [[this.els.xyX, tx], [this.els.xyY, ty]] as const) {
      const sel = e as HTMLSelectElement | undefined;
      if (sel && document.activeElement !== sel && sel.value !== (t?.key ?? '')) sel.value = t?.key ?? '';
    }
    this.paintHold();
    this.paintFreeze();
    this.paintScenes(l);
    this.paintQuant();
    this.paintXyMode();
    if (this.mapOpen) this.paintLatency();
  }

  /** Every animation frame: the vocal meters, the Listen light and the morph progress; the values a few times a second. */
  frame(m: Float32Array | null): void {
    const l = this.deps.layer();
    if (!l || !this.built) return;
    const rec = this.els.record;
    if (rec) {
      const on = this.deps.recording();
      if (rec.getAttribute('aria-pressed') !== String(on)) { rec.setAttribute('aria-pressed', String(on)); rec.classList.toggle('rec-on', on); }
    }
    if (m) {
      for (const name of ['volume', 'intensity', 'hardness', 'pitch'] as const) {
        const r = vocalMeter(name, layerFeature(m, name));
        const w = `${(r.fill * 100).toFixed(1)}%`;
        const fill = this.els[`vm-${name}`];
        if (fill && this.lastVocal[name] !== w) { this.lastVocal[name] = w; fill.style.width = w; }
        setText(this.els[`vo-${name}`], r.text);
      }
      setText(this.els.pitch, pitchReadout(layerFeature(m, 'pitch')));
      const i = this.app.doc.layers.indexOf(l);
      const down = ((m[M_LISTEN] >>> 0) & (1 << i)) !== 0;
      const lb = this.els.listen;
      if (lb && lb.classList.contains('down') !== down) lb.classList.toggle('down', down);
    }
    if (this.morph) {
      const mo = this.morph;
      const prog = mo.ms > 0 ? Math.min(1, (performance.now() - mo.t0) / mo.ms) : 1;
      if (mo.layerId === l.id) {
        const pad = this.els.scenePads?.querySelector<HTMLElement>(`.scene-pad[data-k="${mo.k}"]`);
        if (pad) {
          const p = prog.toFixed(3);
          if (pad.style.getPropertyValue('--prog') !== p) pad.style.setProperty('--prog', p);
          pad.classList.toggle('morphing', prog < 1);
        }
      }
      if (prog >= 1) { this.morph = null; this.paintScenes(l); }
    }
    // Values a controller is moving, the pad's dot and the timing, a few times a second.
    if (performance.now() - this.lastPaint > 100) {
      this.lastPaint = performance.now();
      this.paintValues(l);
    }
  }

  // ---- the capture-mode row (drawn in the Layers panel, as PerformPanel does)

  /** The capture-mode row, drawn in the Layers panel (it decides how every take into the layer is
   *  read, so it sits with the layer, not with the play surface). Rebuilt only when it changes. */
  renderCaptureMode(box: HTMLElement, l: Layer): void {
    const sig = l.kind === 'beat' ? 'beat' : [l.id, JSON.stringify(l.capture ?? null), patchVoices(l)].join('|');
    if (sig === this.captureSig && (l.kind === 'beat' || box.firstChild)) return;
    this.captureSig = sig;
    box.replaceChildren(...(l.kind === 'beat' ? [] : [this.captureRow(l)]));
  }

  private captureRow(l: Layer): HTMLElement {
    const app = this.app;
    const c = captureOf(l);
    const set = (next: CaptureMode) => { app.run(() => app.store.dispatch('setLayer', { id: l.id, capture: next })); };
    const field = (name: string, control: HTMLElement) => {
      const lab = h('label', 'field');
      lab.append(name, control);
      return lab;
    };
    const mode = h('select');
    mode.name = 'captureMode';
    mode.setAttribute('aria-label', 'Takes into this layer');
    mode.append(new Option('Mono (one line)', 'mono', false, c.mode === 'mono'), new Option('Poly (chords)', 'poly', false, c.mode === 'poly'));
    mode.addEventListener('change', () => set({ ...c, mode: mode.value === 'poly' ? 'poly' : 'mono' }));
    const kids: HTMLElement[] = [field('Takes', mode)];
    let help: string;
    if (c.mode === 'poly') {
      const inst = h('select');
      inst.name = 'polyInstrument';
      inst.setAttribute('aria-label', 'Instrument');
      const names: Record<Instrument, string> = { guitar: 'guitar (E2–E6)', piano: 'piano (A0–C8)', other: 'other (A1–C7)' };
      for (const k of INSTRUMENTS) inst.append(new Option(names[k], k, false, k === c.instrument));
      inst.addEventListener('change', () => set(withInstrument(c, inst.value as Instrument)));
      const voices = patchVoices(l);
      const ch = h('select');
      ch.name = 'polyChannels';
      ch.setAttribute('aria-label', 'Notes at once');
      for (let k = 1; k <= MAX_CHANNELS; k++) {
        const o = new Option(String(k), String(k), false, k === c.channels);
        o.disabled = k > voices && k !== c.channels;
        ch.append(o);
      }
      ch.addEventListener('change', () => set({ ...c, channels: Number(ch.value) }));
      kids.push(field('Instrument', inst), field('At once', ch));
      const used = polyChannels(l);
      help = `Poly reads chords and other notes played together from a take: a few seconds after you stop, it comes back as notes, each with its own curve. Instrument sets the range listened to; At once is how many notes may sound together${used < c.channels ? ` (this patch plays ${voices} voices, so ${used})` : ''}. There is no live poly sound yet: the layer is silent while you play.`;
    } else {
      help = 'How a take into this layer is read. Mono hears one line of notes, as sung. Poly reads chords and other notes played together (a guitar, a piano).';
    }
    const fields = h('div', 'fields one');
    fields.append(...kids);
    // The help sits with the field's name, so the select keeps the control column.
    const name = h('span');
    name.append('Takes ', helpButton(help, 'how takes are read'));
    kids[0].replaceChild(name, kids[0].firstChild!);
    fields.dataset.tour = 'capture-mode';
    return fields;
  }
}
