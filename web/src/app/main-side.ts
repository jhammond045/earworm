// Side 1: the Main workstation (docs/ui-v2/02 §3, 05 "Main Becomes a Real Hardware Workstation").
//
// Three bays and no scrollbars anywhere. LEFT: eight permanent recessed layer slots with live LED
// meters, an inline mute and the selected layer's micro-bay. CENTER: the A..H section bank, the OLED
// bezel, the OLED itself (a `timelineHost` and a `patternTable` that switch without either
// collapsing), sixteen physical step keys and the paged mode strip
// `PATTERN | FEEL | METER | MORPH | P-LOCK | AUTO`. RIGHT: the Sound Command Console, paged
// `MACROS | SYNTH | TUNE | INFL | KIT`, hidden by `setCompact(true)` in a dual-side split so the
// layers and the track get the whole pane.
//
// Everything edits the document through the same `app.store` commands as the old panels and Patch,
// so every edit reflects 1:1 everywhere. Audio-engine glue that already lives in main.ts (the GL
// timeline, the pitch ribbon, Influence matching, kit teaching) is reached through the optional
// hooks in `MainSideDeps`; this module duplicates none of it.
//
// Stable DOM: the constructor builds every bay once. `render()` and `frame()` only change
// attributes, classes and text of existing nodes (the section bank, state pads and chip lists are
// plain buttons that rebuild only when their content changes), so a knob under a finger, a held
// step key or a held LISTEN button is never replaced.

import { MACRO_NAMES, N_MACROS } from '../gen/params';
import { SCALES } from '../host/protocol';
import {
  LAYER_DEPTH_BREATH, LAYER_DEPTH_HARD, LAYER_DEPTH_LOUD, LAYER_DEPTH_MOUTH, LAYER_DEPTH_OPEN, LAYER_FOLLOW, LAYER_INFLUENCE_AMOUNT, LAYER_LEVEL, LAYER_PAN,
  M_LAYER_PEAK, M_LAYER_VOICES, M_MACRO_LIVE, M_PLAYING, M_SECTION, M_SECTION_POS, M_VOWEL,
  TUNE_OCTAVE, TUNE_REF_CENTS, TUNE_SCALE, TUNE_SLIDES, TUNE_SNAP, TUNE_SPEED, TUNE_VIBRATO, TUNE_ROOT,
} from '../m1/protocol';
import { SLOT_NAMES } from '../m2/sounds';
import { snapChoices } from '../m3/geometry';
import type { App } from '../m3/app';
import { commands, newId, type CommandArgs, type CommandName } from '../project/commands';
import { sectionUnitsPerSec } from '../project/compile';
import { quantizeFlex } from '../project/flex';
import { MAX_METER_BEATS, MIN_METER_BEATS, MAX_PATTERN, metersOf, patternOf, presets as meterPresets, writtenAt } from '../project/meter';
import { applyOps } from '../project/patch';
import {
  KIT_SLOTS, LANE_FIXED, MAX_LAYERS, MORPH_SHAPES, PPQ,
  type AutoLane, type Clip, type Flex, type Influence, type LanePoint, type Layer, type LayerKind, type MorphShape, type Project, type Section, type State, type Tune,
} from '../project/types';
import { INSTRUMENTS, MAX_CHANNELS, type Instrument } from '../project/types';
import { captureOf, patchVoices, withInstrument } from '../record/poly';
import { presetMatches, type PresetFile } from '../presets/presets';
import type { PresetFolderGroup } from '../presets/library';
import { compileParamLock, mutateStateValues } from '../synth/recipes';
import { inputAt, layoutOf } from '../synth/patch';
import { vocabFromValues } from '../synth/classic';
import { HardwareKnob, type HardwareKnobOptions } from '../ui/knob';
import { SpectralBars } from '../ui/scope';
import { h, hwButton, injectStyle, MainSynthTab, setPressed } from './main-synth-tab';
import { lockTag, trackLock } from './meter-ui';
import { centsToName, playRow, rowCount, rowStart, sectionLength, STEPS_PER_BEAT } from './pattern';
import { tuneFromTake } from './tune';
import { keyLabel } from './synth-ui';

// ============================================================================================
// Pure helpers (exported for tests)
// ============================================================================================

/** Physical step keys across the OLED. A longer section pages through them. */
export const STEP_KEYS = 16;

export type StepMode = 'pattern' | 'feel' | 'meter' | 'morph' | 'plock' | 'auto';
export const STEP_MODES: readonly { id: StepMode; label: string; hint: string }[] = [
  { id: 'pattern', label: 'PATTERN', hint: 'Step entry: press a key to toggle a note or hit' },
  { id: 'feel', label: 'FEEL', hint: 'Quantize: grid, swing, strength' },
  { id: 'meter', label: 'METER', hint: 'Meter lock and the beats it plays; keys 1-N repeat a beat' },
  { id: 'morph', label: 'MORPH', hint: 'Press a key to drop a state marker there' },
  { id: 'plock', label: 'P-LOCK', hint: 'Pick a step, then turn any knob to lock it for that step' },
  { id: 'auto', label: 'AUTO', hint: 'Automation lane for the target below' },
];

export type SoundTab = 'macros' | 'synth' | 'tune' | 'infl' | 'kit';
export const SOUND_TABS: readonly { id: SoundTab; label: string }[] = [
  { id: 'macros', label: 'MACROS' }, { id: 'synth', label: 'SYNTH' }, { id: 'tune', label: 'TUNE' }, { id: 'infl', label: 'INFL' }, { id: 'kit', label: 'KIT' },
];

const clamp01 = (v: number): number => (v > 1 ? 1 : v >= 0 ? v : 0);

/** Should a pointerup/pointercancel/blur end the held step? Only the finger holding the step may: a second
 *  finger finishing a knob drag (a different pointerId) must leave the hold, and its P-Lock, alone. */
export function shouldReleaseHold(held: number | null, heldPointerId: number | null, pointerId: number | undefined): boolean {
  if (held == null) return false;
  if (heldPointerId == null || pointerId == null) return true; // blur, or a source with no pointer id
  return pointerId === heldPointerId;
}

/** A macro knob's label: the layer's own name for it, else the stock one. */
export function macroLabel(names: readonly string[] | undefined, k: number): string {
  return (names?.[k] || MACRO_NAMES[k] || `M${k + 1}`).toUpperCase();
}

export interface StepCell {
  /** Key position 0..keys-1. */
  index: number;
  /** Pattern row (4 per beat, or 4 per second in a free section). */
  row: number;
  /** Start in section units (ticks or seconds). */
  t: number;
  /** Length in section units. */
  len: number;
  /** False for keys past the end of a short section. */
  valid: boolean;
}

/** How many pages of `keys` steps a section has. */
export function stepPageCount(section: Section, keys = STEP_KEYS): number {
  return Math.max(1, Math.ceil(rowCount(section) / keys));
}

/** The step keys of page `page`: where each starts in the section's own units. A 4-beat grid
 *  section is exactly 16 sixteenths; 8 beats is two pages. */
export function stepTicksForSection(section: Section, page = 0, keys = STEP_KEYS): StepCell[] {
  const grid = section.feel === 'grid';
  const total = rowCount(section);
  const r = (x: number) => (grid ? Math.round(x) : x);
  const pg = Math.max(0, Math.min(stepPageCount(section, keys) - 1, Math.floor(page)));
  return Array.from({ length: keys }, (_, i) => {
    const row = pg * keys + i;
    const t = r(rowStart(section, row));
    const end = r(rowStart(section, Math.min(row + 1, total)));
    return { index: i, row, t, len: Math.max(0, end - t), valid: row < total };
  });
}

export interface StepState {
  on: boolean;
  /** Ids of the notes (melody, texture) or hits (beat, in the asked kit slot) in the row. */
  ids: string[];
  kind: 'note' | 'hit' | null;
  /** First note's pitch, for the key's title. */
  cents: number | null;
}

/** What a step key shows for `layer` at pattern `row`: is something there, and what. A beat layer
 *  looks at one kit slot, so the keys read as that drum's pattern. */
export function stepOccupiedState(section: Section, layer: Pick<Layer, 'id' | 'kind'>, row: number, slot = 0): StepState {
  const none: StepState = { on: false, ids: [], kind: null, cents: null };
  const clip: Clip | undefined = section.clips[layer.id];
  if (!clip) return none;
  const a = rowStart(section, row);
  const b = rowStart(section, row + 1);
  const inRow = (t: number) => t >= a && t < b;
  if (clip.kind === 'beat') {
    const ids = clip.hits.filter((x) => inRow(x.t) && x.slot === slot).map((x) => x.id);
    return { on: ids.length > 0, ids, kind: 'hit', cents: null };
  }
  const notes = clip.notes.filter((x) => inRow(x.t));
  return { on: notes.length > 0, ids: notes.map((x) => x.id), kind: 'note', cents: notes[0]?.cents ?? null };
}

export interface SectionBankItem { id: string; letter: string; name: string; index: number; active: boolean; title: string }

/** `A`..`Z` for the first 26 sections, then the 1-based number. */
export function sectionLetter(i: number): string {
  return i >= 0 && i < 26 ? String.fromCharCode(65 + i) : String(i + 1);
}

/** The A..H bank (it keeps going past H when a song has more sections). */
export function sectionBankItems(doc: Pick<Project, 'sections'>, activeId: string): SectionBankItem[] {
  return doc.sections.map((s, i) => ({
    id: s.id, letter: sectionLetter(i), name: s.name, index: i, active: s.id === activeId,
    title: `Section ${sectionLetter(i)}: ${s.name}, ${s.feel === 'grid' ? `${s.beats} beats at ${Math.round(s.bpm)} bpm` : `${s.seconds} s free`}${s.repeats > 1 ? `, x${s.repeats}` : ''}`,
  }));
}

export const KIND_GLYPH: Readonly<Record<LayerKind, string>> = { melody: '●', beat: '■', texture: '◆' };
const KIND_NAME: Readonly<Record<LayerKind, string>> = { melody: 'melody', beat: 'beat', texture: 'texture' };

export interface SlotSummary {
  /** 1-based slot number on the faceplate. */
  slot: number;
  empty: boolean;
  glyph: string;
  kind: LayerKind | null;
  name: string;
  /** `M1`, `M mixed` or ''. */
  lock: string;
  muted: boolean;
  /** `2 Beat`, the line a slot shows. */
  text: string;
  /** What a screen reader hears. */
  aria: string;
}

/** The words on one layer slot. `index` is 0-based. */
export function formatSlotSummary(layer: Pick<Layer, 'name' | 'kind' | 'mute'> | undefined, index: number, lock = ''): SlotSummary {
  const slot = index + 1;
  if (!layer) return { slot, empty: true, glyph: '', kind: null, name: '', lock: '', muted: false, text: `${slot}`, aria: `Slot ${slot}, empty` };
  const name = layer.name.trim() || `Layer ${slot}`;
  return {
    slot, empty: false, glyph: KIND_GLYPH[layer.kind], kind: layer.kind, name, lock, muted: layer.mute,
    text: `${slot} ${name}`,
    aria: `Slot ${slot}, ${name}, ${KIND_NAME[layer.kind]} layer${layer.mute ? ', muted' : ''}${lock ? `, meter lock ${lock}` : ''}`,
  };
}

/** A layer's linear peak as 0..1 across the LED ladder (-48 dB to 0 dB). */
export function peakToLed(peak: number): number {
  if (!(peak > 0)) return 0;
  return clamp01((20 * Math.log10(peak) + 48) / 48);
}

/** The step key the playhead is on, or -1 when it is on another page. */
export function playheadKey(row: number, page: number, keys = STEP_KEYS): number {
  const i = row - page * keys;
  return row >= 0 && i >= 0 && i < keys ? i : -1;
}

// ---- parameter locks -------------------------------------------------------------------

/** A value in the units of an automation lane (types.ts AutoLane) from a knob's 0..1 position. */
export function laneUnits(target: string, norm: number): number {
  const r = LANE_FIXED[target];
  return r ? r[0] + clamp01(norm) * (r[1] - r[0]) : clamp01(norm);
}

/** Can `target` be parameter-locked: a value key of the layer's patch, a macro, level, pan, wheel,
 *  bend or pressure. */
export function lockableTarget(layer: Pick<Layer, 'patch'>, target: string): boolean {
  return target in LANE_FIXED || layoutOf(layer.patch).index.has(target);
}

/** Where `target` sits now, in lane units: the edited state's own value. */
export function currentLaneValue(layer: Layer, state: State, target: string): number {
  const macro = /^macro([1-8])$/.exec(target);
  if (macro) return state.macros[Number(macro[1]) - 1] ?? 0.5;
  if (target === 'layer.level') return layer.level;
  if (target === 'layer.pan') return layer.pan;
  if (target in LANE_FIXED) return 0;
  const lay = layoutOf(layer.patch);
  const i = lay.index.get(target);
  return state.values[target] ?? (i === undefined ? 0 : lay.init[i]);
}

export interface ParamLockPlan {
  target: string;
  /** Points for `setLane`. */
  points: LanePoint[];
  /** The locked value and the one it goes back to, in lane units. */
  lockedValue: number;
  baseValue: number;
  stepIndex: number;
  totalSteps: number;
}

/** The lane edit for "hold step `row` and turn `target` to `norm`" (a knob position 0..1):
 *  `compileParamLock` over the section's own steps. Throws a RangeError for an unknown section,
 *  layer or target, or a step outside the section. */
export function planParamLock(doc: Project, o: { section: string; layer: string; state?: string; row: number; target: string; norm: number }): ParamLockPlan {
  const section = doc.sections.find((s) => s.id === o.section);
  if (!section) throw new RangeError(`no section ${o.section}`);
  const layer = doc.layers.find((l) => l.id === o.layer);
  if (!layer) throw new RangeError(`no layer ${o.layer}`);
  if (!lockableTarget(layer, o.target)) throw new RangeError(`${o.target} cannot be locked to a step`);
  const state = layer.states.find((s) => s.id === o.state) ?? layer.states[0];
  const total = rowCount(section);
  const clip: Clip | null = Object.prototype.hasOwnProperty.call(section.clips, layer.id) ? section.clips[layer.id] : null;
  const lockedValue = laneUnits(o.target, o.norm);
  const baseValue = currentLaneValue(layer, state, o.target);
  const points = compileParamLock(clip, section, o.row, total, o.target, lockedValue, baseValue);
  return { target: o.target, points, lockedValue, baseValue, stepIndex: o.row, totalSteps: total };
}

function stepBounds(len: number, grid: boolean, i: number, total: number): [number, number] {
  const r = (x: number) => (grid ? Math.round(x) : x);
  return [r((len * i) / total), r((len * (i + 1)) / total)];
}

/** Which steps a clip's lanes hold a parameter lock on, by pattern row: the lane has a step-shaped
 *  point at the step's start, a point (the return) at its end, nothing between, and a value that
 *  differs from what came before. A lane an author drew to land on a step looks the same. */
export function stepLocks(clip: Clip | null | undefined, section: Section, total = rowCount(section)): Map<number, string[]> {
  const out = new Map<number, string[]>();
  if (!clip?.auto) return out;
  const grid = section.feel === 'grid';
  const len = clip.loopLen;
  for (const lane of clip.auto) {
    const pts = lane.points.filter((p) => p.t < len).slice().sort((a, b) => a.t - b.t);
    for (let i = 0; i < total; i++) {
      const [t0, t1] = stepBounds(len, grid, i, total);
      const at = pts.findIndex((p) => p.t === t0);
      if (at < 0 || pts[at].shape !== 'step') continue;
      if (pts.some((p) => p.t > t0 && p.t < t1)) continue;
      if (t1 < len && !pts.some((p) => p.t === t1)) continue;
      const prev = at > 0 ? pts[at - 1] : null;
      const after = pts.find((p) => p.t >= t1) ?? null;
      const ref = prev ?? after;
      if (ref && Math.abs(ref.v - pts[at].v) < 1e-9) continue;
      const list = out.get(i) ?? [];
      list.push(lane.target);
      out.set(i, list);
    }
  }
  return out;
}

/** A lane with the lock on step `row` taken out, or null when nothing else is left in it. The lane
 *  before the step then carries on through it. */
export function unlockedPoints(lane: AutoLane, clip: Clip, section: Section, row: number, total = rowCount(section)): LanePoint[] | null {
  const [t0, t1] = stepBounds(clip.loopLen, section.feel === 'grid', row, total);
  const pts = lane.points.filter((p) => !(p.t >= t0 && p.t < t1));
  return pts.length ? pts : null;
}

// ============================================================================================
// Hooks and options
// ============================================================================================

export interface MainSideDeps {
  app: App;
  section: () => Section | undefined;
  layer: () => Layer | undefined;
  presets: () => { demo?: PresetFile[]; factory: PresetFile[]; user: PresetFile[]; groups?: PresetFolderGroup[] };
  onOpenPresets?: (mode?: 'browse' | 'save') => void;
  onSavePreset: () => void;
  onExportPreset: () => void;
  onImportPreset: (file: File) => void;
  onImportAudio: (file: File) => void;
  /** Open Patch: `split` shows it beside Main. */
  onOpenPatch: (split: boolean) => void;
  onStatus: (msg: string) => void;
  /** Mount the GL timeline into `host`. Called once, after the DOM exists. */
  onMountTimeline?: (host: HTMLElement) => void;
  /** Mount the live pitch ribbon into `host`. Called once. */
  onMountRibbon?: (host: HTMLElement) => void;
  /** Influence audio glue. `commit` and `clear` are notifications: MainSide has already run the
   *  command. The rest need the matcher, the mic or the engine and are done by the host. */
  onInfluenceAction?: (action: 'file' | 'listenStart' | 'listenStop' | 'useSaved' | 'commit' | 'clear' | 'playSource' | 'holdStart' | 'holdStop', payload?: unknown) => void;
  /** Kit audio glue for kit slot `slot` (0..3). */
  onKitAction?: (action: 'file' | 'record' | 'hear' | 'teachStart' | 'teachStop', slot: number, file?: File) => void;
  /** The AUTO page picked a lane target (so the timeline can show it). */
  onLaneTarget?: (target: string) => void;
}

// ============================================================================================
// Styles
// ============================================================================================

const CSS = `
.ms-root{display:flex;flex-direction:column;gap:6px;height:100%;min-height:0;padding:6px;box-sizing:border-box;color:var(--hw-ink);font:var(--hw-fs,11px)/1.2 var(--hw-mono,monospace);container:ms-root / inline-size}
.ms-mbar{display:none;align-items:center;gap:6px;flex:none;padding:3px 6px;border:1px solid var(--hw-line);border-radius:4px;background:var(--hw-panel)}
.ms-mbar>.seg-mini{flex:0 0 auto}
.ms-mbar-lay{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--hw-amber-hi);text-align:right}
.ms-grid{display:grid;grid-template-columns:196px minmax(0,1fr) 320px;gap:6px;flex:1 1 0;min-height:0;min-width:0}
.ms-root.ms-compact .ms-grid{grid-template-columns:196px minmax(0,1fr)}
.ms-root.ms-compact .ms-right{display:none}
.ms-root [hidden]{display:none!important}
.ms-grid>.hw-section{min-height:0;min-width:0;overflow:hidden}
@container ms-root (max-width:680px){.ms-root.ms-compact .ms-grid{grid-template-columns:148px minmax(0,1fr)}}
@container ms-root (max-width:520px){
  .ms-mbar{display:flex}
  .ms-grid,.ms-root.ms-compact .ms-grid{grid-template-columns:minmax(0,1fr)}
  .ms-root[data-mpane="track"] .ms-left{display:none}
  .ms-root[data-mpane="layers"] .ms-center{display:none}
}
.ms-left,.ms-center,.ms-right{display:flex;flex-direction:column}
.ms-center{position:relative;container:ms-center / inline-size}
.ms-root .layer-slot{padding:0 4px 0 0}
.ms-slotsel{display:flex;align-items:center;gap:6px;flex:1;min-width:0;height:100%;padding:0 0 0 6px;background:none;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer}
.ms-slotsel:focus-visible,.ms-root button:focus-visible,.ms-root select:focus-visible,.ms-root input:focus-visible{outline:2px solid var(--hw-ink);outline-offset:1px}
.ms-glyph{flex:none;width:12px;text-align:center}
.ms-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ms-lock{flex:none;color:var(--hw-cyan);font-size:10px}
.ms-blank-n{flex:none;width:10px;color:var(--hw-dim);padding-left:6px}
.ms-blank-b{display:flex;gap:2px;flex:1;min-width:0}
.ms-blank-b .hw-btn{flex:1;min-width:0;padding-left:2px;padding-right:2px}
.layer-slot.blank{padding-right:2px}
.layer-slot.sel .ms-slotsel{color:var(--hw-amber-hi)}
.ms-micro{display:flex;flex-direction:column;gap:4px;padding:6px;border-top:1px solid var(--hw-etch);background:var(--hw-panel)}
.ms-micro .hw-input{width:100%;box-sizing:border-box}
.ms-knob-row{display:flex;justify-content:space-around;align-items:flex-start;gap:2px}
.ms-center>.sec-bank{flex-wrap:nowrap;overflow:hidden}
.ms-secs{display:flex;gap:3px;min-width:0;overflow:hidden}
.ms-pop{position:absolute;top:36px;left:6px;right:6px;z-index:6;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px 6px;padding:6px;border:1px solid var(--hw-line-3);border-radius:4px;background:var(--hw-panel);box-shadow:0 8px 24px rgba(0,0,0,.6)}
.ms-pop .wide{grid-column:1/-1;display:flex;gap:4px;flex-wrap:wrap}
.ms-field{display:flex;flex-direction:column;gap:1px;min-width:0}
.ms-field>span{color:var(--hw-dim);font-size:10px;letter-spacing:.04em}
.ms-field .hw-input{min-width:0;width:100%;box-sizing:border-box}
.ms-bezel{display:flex;flex-wrap:wrap;align-items:center;gap:3px 4px;height:auto;padding:3px 7px;border-bottom:1px solid var(--hw-etch);background:var(--hw-metal);overflow:visible}
.ms-bezel>.seg-mini{flex:0 1 auto;max-width:100%;flex-wrap:wrap;height:auto}
.ms-bezel select.hw-input{width:auto;max-width:92px}
.ms-ribbon{position:relative;flex:1;min-width:90px;height:28px;overflow:hidden}
.ms-oled{position:relative;flex:1 1 0;min-height:120px;min-width:0}
.ms-tl,.ms-tbl{position:absolute;inset:0}
.ms-tl{overflow:hidden}
.ms-tbl{overflow:auto;scrollbar-width:none}
.ms-tbl::-webkit-scrollbar{display:none}
.ms-tbl table{width:100%;border-collapse:collapse;font:var(--hw-fs,11px)/1.3 var(--hw-mono,monospace);color:var(--hw-ink)}
.ms-modebar{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;height:auto}
.ms-modebar>.seg-mini{flex:0 1 auto;max-width:100%;flex-wrap:wrap;height:auto}
.ms-modebar>.seg-mini>button{flex:0 0 auto;padding:0 5px}
.ms-modebar>.ms-hint{flex:1 1 90px}
.ms-center .step-key{min-width:0;padding:2px 1px}
@container ms-center (max-width:560px){.ms-center .step-keys{grid-template-columns:repeat(8,minmax(0,1fr));gap:3px}}
@container ms-center (max-width:420px){.ms-center .step-key{font-size:9.5px}}
.ms-hint{flex:1;min-width:0;color:var(--hw-cyan);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ms-pg{display:flex;align-items:center;gap:3px;color:var(--hw-dim)}
.ms-modepane{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-height:34px;max-height:68px;overflow:hidden}
.ms-modepane>.ms-sub{display:flex;align-items:center;gap:5px;flex-wrap:wrap;width:100%}
.ms-modepane .hw-input{width:auto;max-width:96px}
.ms-modepane input[type=number].hw-input{width:56px}
.ms-chips{display:flex;flex-wrap:wrap;gap:3px;align-items:center;min-width:0}
.ms-note{color:var(--hw-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ms-note.warn{color:var(--hw-coral-hi)}
.ms-right{padding-bottom:5px}
.ms-rhead{display:flex;flex-direction:column;gap:4px;padding:0 7px}
.ms-rrow{display:flex;align-items:center;gap:3px;min-width:0}
.ms-rrow .oled{flex:1;min-width:0;max-width:none;width:auto}
.ms-states{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:2px}
.ms-states .state-pad{padding:2px 0;min-width:0}
.ms-rbody{flex:1;min-height:0;display:flex;flex-direction:column;padding:0 7px;overflow:hidden}
.ms-page{display:flex;flex-direction:column;gap:6px;flex:1;min-height:0;overflow:hidden}
.ms-trims{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:3px;justify-items:center}
.ms-spec{height:26px}
.ms-spec .hw-bars{height:100%}
.ms-grid4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px 2px;justify-items:center}
.ms-foot{display:flex;gap:4px;padding:0 7px}
.ms-foot .hw-btn{flex:1;justify-content:center}
.ms-kitpads{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:3px}
.ms-kitpads .state-pad{min-height:40px;display:flex;flex-direction:column;gap:2px;align-items:center;justify-content:center}
.ms-aspects{display:flex;flex-wrap:wrap;gap:3px}
.ms-big{flex:1;justify-content:center}
.ms-bead{display:inline-block;min-width:22px;text-align:center}
.step-key.sel{outline:2px solid var(--hw-amber-hi);outline-offset:1px}
.step-key:disabled{opacity:.35;cursor:default}
@media (pointer:coarse){.ms-root .hw-btn.sm{min-height:44px}}
`;

// ============================================================================================
// The side
// ============================================================================================

const ASPECTS: { bit: number; label: string }[] = [
  { bit: 1, label: 'TONE' }, { bit: 2, label: 'SHAPE' }, { bit: 4, label: 'MOTION' }, { bit: 8, label: 'GRIT' }, { bit: 16, label: 'SPACE' },
];
const FLEX_GRIDS = [{ label: 'BEAT', value: PPQ }, { label: '1/2', value: PPQ / 2 }, { label: '1/4', value: PPQ / 4 }, { label: '1/8', value: PPQ / 8 }];
const ZOOMS = [{ label: '½×', value: 0.5 }, { label: 'FIT', value: 1 }, { label: '2×', value: 2 }, { label: '4×', value: 4 }];
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const GESTURES: { key: 'loud' | 'open' | 'hard' | 'breath' | 'mouth'; label: string; field: number }[] = [
  { key: 'loud', label: 'LOUD', field: LAYER_DEPTH_LOUD },
  { key: 'open', label: 'OPEN', field: LAYER_DEPTH_OPEN },
  { key: 'hard', label: 'HARD', field: LAYER_DEPTH_HARD },
  { key: 'breath', label: 'BREATH', field: LAYER_DEPTH_BREATH },
  { key: 'mouth', label: 'MOUTH', field: LAYER_DEPTH_MOUTH },
];
const MAX_CENTS = 12000;
const DEFAULT_NOTE_CENTS = 4800;
const HIT_SHAPE = { attack: 0.01, burst: 0.5, cents: null, bend: 0, hold: 0.2, vowel: 0.5, tone: 0.5, endStop: 0, endClick: 0 };

function setText(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}
function setTitle(el: HTMLElement, title: string): void {
  if (el.title !== title) el.title = title;
}

/** `+/-N dB`. */
const dbText = (db: number): string => `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
const panText = (p: number): string => (Math.abs(p) < 0.015 ? 'C' : p < 0 ? `L${Math.round(-p * 100)}` : `R${Math.round(p * 100)}`);
const pctText = (v: number): string => `${Math.round(v * 100)}%`;

interface LayerSlotEls {
  root: HTMLElement;
  sel: HTMLButtonElement;
  glyph: HTMLElement;
  name: HTMLElement;
  meter: HTMLElement;
  fill: HTMLElement;
  lock: HTMLElement;
  mute: HTMLButtonElement;
  num: HTMLElement;
  adds: HTMLElement;
  lastPct: number;
  lastVoices: number;
}

export class MainSide {
  readonly slots: { timelineHost: HTMLElement; ribbonHost: HTMLElement; patternTable: HTMLTableElement };

  private readonly app: App;
  private readonly deps: MainSideDeps;
  private readonly root: HTMLElement;
  private readonly knobs = new Map<string, HardwareKnob>();
  private readonly cleanups: Array<() => void> = [];
  private tab: MainSynthTab;

  // ui state
  private compact = false;
  private mobilePane: 'track' | 'layers' = 'track';
  private mobileBtns: HTMLButtonElement[] = [];
  private readonly mobileLay = h('span', 'ms-mbar-lay');
  private view: 'timeline' | 'pattern' = 'timeline';
  private mode: StepMode = 'pattern';
  private soundTab: SoundTab = 'macros';
  private stepPage = 0;
  private held: number | null = null;
  /** The pointer holding the step: only its release ends the hold (a second finger on a knob must not). */
  private heldStepPointerId: number | null = null;
  /** A knob P-Locked while the step was held: the step's release is then not a click-toggle. */
  private heldStepUsedForPlock = false;
  private selStep: number | null = null;
  private popOpen = false;
  private kitSlot = 0;
  private chipSel = -1;
  private laneTarget = '';
  private hlTimer: ReturnType<typeof setTimeout> | null = null;
  private hlKnob: HardwareKnob | null = null;
  private lastPlayKey = -2;

  // left
  private readonly slotEls: LayerSlotEls[] = [];
  private readonly microName = h('input', 'hw-input', undefined, { type: 'text', 'aria-label': 'Layer name', maxlength: '40', name: 'layerName' });
  private readonly capMode = h('select', 'hw-input', undefined, { 'aria-label': 'Takes into this layer', name: 'captureMode' });
  private readonly capInst = h('select', 'hw-input', undefined, { 'aria-label': 'Instrument', name: 'polyInstrument' });
  private readonly capCh = h('select', 'hw-input', undefined, { 'aria-label': 'Notes at once', name: 'polyChannels' });
  private readonly capRow = h('div', 'ms-knob-row');
  private readonly removeLayerBtn = hwButton('REMOVE', 'Remove this layer (undo brings it back)', () => this.removeLayer());
  private readonly takesNote = h('span', 'ms-note');
  private lvl!: HardwareKnob;
  private pan!: HardwareKnob;
  private wid!: HardwareKnob;

  // center
  private readonly secBank = h('div', 'ms-secs', undefined, { role: 'group', 'aria-label': 'Sections' });
  private secSig = '';
  private readonly pop = h('div', 'ms-pop', undefined, { role: 'group', 'aria-label': 'Section settings' });
  private readonly popEls: Record<string, HTMLInputElement | HTMLSelectElement | HTMLButtonElement | HTMLElement> = {};
  private readonly popBtn = hwButton('⚙', 'Section settings', () => this.togglePop(), 'hw-btn sm');
  private viewBtns: HTMLButtonElement[] = [];
  private readonly zoomSel = h('select', 'hw-input', undefined, { 'aria-label': 'Timeline zoom' });
  private readonly snapSel = h('select', 'hw-input', undefined, { 'aria-label': 'Timeline snap' });
  private readonly takeSel = h('select', 'hw-input', undefined, { 'aria-label': 'Which take the ribbon follows' });
  private readonly quantBtn = hwButton('QUANTIZE', 'Turn Feel on for this lane at the Snap grid', () => this.quantize(), 'hw-btn sm cyan-on');
  private readonly oledEl = h('div', 'ms-oled');
  private readonly tlHost = h('div', 'ms-tl');
  private readonly tblWrap = h('div', 'ms-tbl');
  private readonly tbl = document.createElement('table');
  private readonly ribbon = h('div', 'ms-ribbon');
  private modeBtns: HTMLButtonElement[] = [];
  private readonly hint = h('span', 'ms-hint', '', { role: 'status' });
  private readonly pgBar = h('div', 'ms-pg');
  private readonly pgLabel = h('span');
  private pgPrev!: HTMLButtonElement;
  private pgNext!: HTMLButtonElement;
  private readonly keysEl = h('div', 'step-keys', undefined, { role: 'group', 'aria-label': 'Sequence step keys' });
  private readonly keyBtns: HTMLButtonElement[] = [];
  private readonly modePane = h('div', 'ms-modepane');
  private readonly sub: Record<StepMode, HTMLElement> = {
    pattern: h('div', 'ms-sub'), feel: h('div', 'ms-sub'), meter: h('div', 'ms-sub'), morph: h('div', 'ms-sub'), plock: h('div', 'ms-sub'), auto: h('div', 'ms-sub'),
  };
  private feel!: {
    on: HTMLButtonElement; grid: HTMLSelectElement; trip: HTMLButtonElement; swing: HTMLButtonElement; straight: HTMLButtonElement; amt: HTMLInputElement;
    strength: HardwareKnob; catchMs: HTMLInputElement; audio: HTMLSelectElement; note: HTMLElement;
  };
  private meterEls!: { lock: HTMLSelectElement; bar: HTMLInputElement; chips: HTMLElement; preset: HTMLSelectElement; ops: HTMLButtonElement[]; note: HTMLElement };
  private meterSig = '';
  private morphEls!: { shape: HTMLSelectElement; len: HTMLInputElement; chips: HTMLElement };
  private morphSig = '';
  private autoEls!: { target: HTMLSelectElement; clear: HTMLButtonElement; chips: HTMLElement };
  private autoSig = '';
  private plockChips = h('div', 'ms-chips');
  private plockSig = '';
  private patSlotBar = h('div', 'ms-chips');

  // right
  private readonly rTitle = h('span');
  private readonly presetSel = h('select', 'oled', undefined, { 'aria-label': 'Preset' });
  private presetSig = '';
  private readonly states = h('div', 'ms-states', undefined, { role: 'group', 'aria-label': 'Sound states' });
  private stateSig = '';
  private stateBtns: HTMLElement[] = [];
  private tabBtns: HTMLButtonElement[] = [];
  private readonly pages: Record<SoundTab, HTMLElement> = { macros: h('div', 'ms-page'), synth: h('div', 'ms-page'), tune: h('div', 'ms-page'), infl: h('div', 'ms-page'), kit: h('div', 'ms-page') };
  private macroKnobs: HardwareKnob[] = [];
  private blend!: HardwareKnob;
  private readonly blendEnable = hwButton('+ ENABLE VOICE BLEND', 'Add the raw input to this layer so you can blend your voice with the synth', () => this.enableBlend(), 'hw-btn sm cyan-on');
  private blendKey = '';
  private gestKnobs: HardwareKnob[] = [];
  private followKnob!: HardwareKnob;
  private readonly gestTag = h('span', 'ms-note', 'GEST');
  private spec!: SpectralBars;
  private tune!: { knobs: HardwareKnob[]; slides: HTMLButtonElement[]; oct: HTMLElement; root: HTMLSelectElement; scale: HTMLSelectElement; fill: HTMLButtonElement; note: HTMLElement };
  private infl!: {
    status: HTMLElement; listen: HTMLButtonElement; aspects: HTMLButtonElement[]; amount: HardwareKnob; use: HTMLButtonElement; commit: HTMLButtonElement;
    clear: HTMLButtonElement; play: HTMLButtonElement; hold: HTMLButtonElement; saved: HTMLButtonElement; file: HTMLButtonElement;
  };
  private kit!: { pads: HTMLButtonElement[]; pitch: HardwareKnob; note: HTMLElement; btns: HTMLButtonElement[] };

  constructor(container: HTMLElement, deps: MainSideDeps) {
    injectStyle('ms-main-style', CSS);
    this.app = deps.app;
    this.deps = deps;
    this.tab = undefined as unknown as MainSynthTab;

    this.root = h('div', 'main-side ms-root');
    this.root.dataset.side = 'main';
    this.root.dataset.mpane = this.mobilePane;
    const mbar = h('div', 'ms-mbar');
    const mseg = h('div', 'seg-mini', undefined, { role: 'group', 'aria-label': 'Main view pane' });
    for (const [id, label] of [['track', 'TRACK'], ['layers', 'LAYERS']] as const) {
      const b = hwButton(label, `Show ${label.toLowerCase()} pane`, () => this.setMobilePane(id), '');
      b.dataset.mpane = id;
      b.setAttribute('aria-pressed', String(id === this.mobilePane));
      this.mobileBtns.push(b);
      mseg.append(b);
    }
    mbar.append(mseg, this.mobileLay);
    const grid = h('div', 'ms-grid');
    const left = this.buildLeft();
    const center = this.buildCenter();
    const right = this.buildRight();
    grid.append(left, center, right);
    this.root.append(mbar, grid);
    container.append(this.root);
    this.slots = { timelineHost: this.tlHost, ribbonHost: this.ribbon, patternTable: this.tbl };

    const onUp = (e: Event): void => this.releaseHold((e as Partial<PointerEvent>).pointerId);
    // A hold must never stick: end it on any release, even one outside the page, and on losing focus.
    for (const t of ['pointerup', 'pointercancel', 'blur'] as const) window.addEventListener(t, onUp, true);
    this.cleanups.push(() => { for (const t of ['pointerup', 'pointercancel', 'blur'] as const) window.removeEventListener(t, onUp, true); });
    const onDoc = (e: PointerEvent): void => {
      if (this.popOpen && e.target instanceof Node && !this.pop.contains(e.target) && !this.popBtn.contains(e.target)) this.togglePop(false);
    };
    document.addEventListener('pointerdown', onDoc);
    this.cleanups.push(() => document.removeEventListener('pointerdown', onDoc));

    // Re-read on any document or selection change (coalesced to one render per task), so the keys,
    // slots and pads stay true even when the host forgets to call render().
    this.cleanups.push(this.app.store.subscribe(() => this.schedule()));
    this.cleanups.push(this.app.ui.subscribe(() => this.schedule()));

    this.deps.onMountTimeline?.(this.tlHost);
    this.deps.onMountRibbon?.(this.ribbon);
    this.paintView();
    this.paintMode();
    this.paintTab();
    this.render();
  }

  // ---------------------------------------------------------------------------------------
  // shared reads and writes
  // ---------------------------------------------------------------------------------------

  private get sec(): Section | undefined { return this.deps.section(); }
  private get lay(): Layer | undefined { return this.deps.layer(); }
  private get edit(): State | undefined { const l = this.lay; return l ? this.app.ui.editState(l) : undefined; }

  private exec<K extends CommandName>(name: K, args: CommandArgs<K>): boolean {
    return this.app.run(() => this.app.store.dispatch(name, args));
  }

  private status(msg: string): void { this.deps.onStatus(msg); }

  private layerIndex(l: Layer): number { return this.app.doc.layers.findIndex((x) => x.id === l.id); }

  private knob(id: string, o: HardwareKnobOptions): HardwareKnob {
    const k = new HardwareKnob({ ...o, dataKey: id });
    this.knobs.set(id, k);
    return k;
  }

  private field(label: string, control: HTMLElement): HTMLElement {
    const f = h('label', 'ms-field');
    f.append(h('span', '', label), control);
    return f;
  }

  private selectLayer(id: string): void {
    this.app.ui.layerId = id;
    this.app.ui.changed();
    this.render();
  }

  private selectSection(id: string): void {
    this.app.ui.sectionId = id;
    this.app.ui.changed();
    this.render();
  }

  // ---------------------------------------------------------------------------------------
  // LEFT BAY
  // ---------------------------------------------------------------------------------------

  private buildLeft(): HTMLElement {
    const sec = h('div', 'hw-section ms-left');
    const head = h('div', 'sec-head');
    head.append(h('span', '', 'LAYERS 1–8'), this.takesNote);
    const slots = h('div', 'layer-slots', undefined, { role: 'list', 'aria-label': 'Layer slots' });
    for (let i = 0; i < MAX_LAYERS; i++) {
      const root = h('div', 'layer-slot blank', undefined, { role: 'listitem' });
      const sel = h('button', 'ms-slotsel', undefined, { type: 'button' });
      const glyph = h('span', 'ms-glyph', undefined, { 'aria-hidden': 'true' });
      const name = h('span', 'ms-name');
      sel.append(glyph, name);
      sel.addEventListener('click', () => { const l = this.app.doc.layers[i]; if (l) this.selectLayer(l.id); });
      const fill = h('i');
      const meter = h('span', 'led-meter', undefined, { role: 'meter', 'aria-label': `Layer ${i + 1} level`, 'aria-valuemin': '0', 'aria-valuemax': '1', 'aria-valuenow': '0' });
      meter.append(fill);
      const lock = h('span', 'ms-lock');
      const mute = h('button', 'mute-mini', 'M', { type: 'button', 'aria-pressed': 'false' });
      mute.addEventListener('click', () => {
        const l = this.app.doc.layers[i];
        if (l) this.exec('setLayer', { id: l.id, mute: !l.mute });
      });
      const num = h('span', 'ms-blank-n', String(i + 1));
      const adds = h('span', 'ms-blank-b');
      for (const [label, kind, title] of [['+ MEL', 'melody', 'Add a melody layer'], ['+ BEAT', 'beat', 'Add a beat layer'], ['+ TEX', 'texture', 'Add a texture layer']] as const) {
        adds.append(hwButton(label, title, () => this.addLayer(kind)));
      }
      root.append(num, adds, sel, meter, lock, mute);
      slots.append(root);
      this.slotEls.push({ root, sel, glyph, name, meter, fill, lock, mute, num, adds, lastPct: -1, lastVoices: -1 });
    }

    // selected-layer micro-bay
    const micro = h('div', 'ms-micro');
    this.microName.addEventListener('change', () => {
      const l = this.lay;
      const name = this.microName.value.trim();
      if (!l) return;
      if (!name) { this.microName.value = l.name; return; }
      this.exec('setLayer', { id: l.id, name });
    });
    for (const [v, l] of [['mono', 'MONO (1 LINE)'], ['poly', 'POLY (CHORDS)']]) this.capMode.append(new Option(l, v));
    this.capMode.addEventListener('change', () => this.setCapture({ mode: this.capMode.value === 'poly' ? 'poly' : 'mono' }));
    for (const k of INSTRUMENTS) this.capInst.append(new Option(k.toUpperCase(), k));
    this.capInst.addEventListener('change', () => { const l = this.lay; if (l) this.exec('setLayer', { id: l.id, capture: withInstrument(captureOf(l), this.capInst.value as Instrument) }); });
    for (let k = 1; k <= MAX_CHANNELS; k++) this.capCh.append(new Option(String(k), String(k)));
    this.capCh.addEventListener('change', () => this.setCapture({ channels: Number(this.capCh.value) }));
    this.capRow.append(this.field('TAKES', this.capMode), this.field('INSTR', this.capInst), this.field('NOTES', this.capCh));
    this.capRow.style.display = 'grid';
    this.capRow.style.gridTemplateColumns = 'repeat(3,minmax(0,1fr))';
    this.capRow.style.gap = '3px';

    this.lvl = this.knob('layer.level', {
      size: 'trim', label: 'LVL', value: (0 + 60) / 72, defaultValue: 60 / 72, ariaLabel: 'Layer level', format: (v) => dbText(v * 72 - 60),
      onInput: (v) => this.levelMove(v, false), onCommit: (v) => this.levelMove(v, true),
    });
    this.pan = this.knob('layer.pan', {
      size: 'trim', label: 'PAN', value: 0.5, defaultValue: 0.5, ariaLabel: 'Layer pan', format: (v) => panText(v * 2 - 1),
      onInput: (v) => this.panMove(v, false), onCommit: (v) => this.panMove(v, true),
    });
    this.wid = this.knob('width', {
      size: 'trim', label: 'WID', value: 0.5, defaultValue: 0.5, ariaLabel: 'Stereo width', format: pctText,
      onInput: (v) => this.tab.writeValue('width', v, false), onCommit: (v) => this.tab.writeValue('width', v, true),
    });
    const knobs = h('div', 'ms-knob-row');
    knobs.append(this.lvl.el, this.pan.el, this.wid.el);
    micro.append(this.microName, this.capRow, knobs, this.removeLayerBtn);
    sec.append(head, slots, micro);
    return sec;
  }

  private addLayer(kind: LayerKind): void {
    const before = new Set(this.app.doc.layers.map((l) => l.id));
    if (!this.exec('addLayer', { kind })) return;
    const made = this.app.doc.layers.find((l) => !before.has(l.id));
    if (made) this.selectLayer(made.id);
  }

  private removeLayer(): void {
    const l = this.lay;
    if (!l) return;
    if (this.exec('removeLayer', { id: l.id })) this.status(`Removed the layer ${l.name}. Undo brings it back.`);
  }

  private setCapture(change: Partial<{ mode: 'mono' | 'poly'; channels: number }>): void {
    const l = this.lay;
    if (!l) return;
    const c = captureOf(l);
    this.exec('setLayer', { id: l.id, capture: { ...c, ...change } });
  }

  private levelMove(v: number, commit: boolean): void {
    const l = this.lay;
    if (!l) return;
    const db = Math.round((v * 72 - 60) * 10) / 10;
    if (this.tryLock('layer.level', v, commit ? 'commit' : 'input')) return;
    if (!commit) {
      const i = this.layerIndex(l);
      if (i >= 0) this.app.host?.setLayer(i, LAYER_LEVEL, db);
      this.app.rec.move(l.id, 'layer.level', db);
    } else if (!this.app.rec.recording) this.exec('setLayer', { id: l.id, level: db });
  }

  private panMove(v: number, commit: boolean): void {
    const l = this.lay;
    if (!l) return;
    const pan = Math.round((v * 2 - 1) * 100) / 100;
    if (this.tryLock('layer.pan', v, commit ? 'commit' : 'input')) return;
    if (!commit) {
      const i = this.layerIndex(l);
      if (i >= 0) this.app.host?.setLayer(i, LAYER_PAN, pan);
      this.app.rec.move(l.id, 'layer.pan', pan);
    } else if (!this.app.rec.recording) this.exec('setLayer', { id: l.id, pan });
  }

  private setMobilePane(pane: 'track' | 'layers'): void {
    this.mobilePane = pane;
    this.root.dataset.mpane = pane;
    for (const b of this.mobileBtns) b.setAttribute('aria-pressed', String(b.dataset.mpane === pane));
  }

  private renderLeft(): void {
    const doc = this.app.doc;
    const sel = this.lay;
    setText(this.mobileLay, sel ? sel.name.toUpperCase() : '');
    const sections = doc.layers.length;
    setText(this.takesNote, sel ? (sel.kind === 'beat' ? 'KIT' : captureOf(sel).mode === 'poly' ? 'TAKES: POLY' : 'TAKES: MONO') : '');
    this.slotEls.forEach((s, i) => {
      const l = doc.layers[i];
      const sum = formatSlotSummary(l, i, l ? lockTag(doc, l.id) : '');
      const blank = sum.empty;
      s.root.classList.toggle('blank', blank);
      s.root.classList.toggle('sel', !!l && l.id === sel?.id);
      s.sel.hidden = blank;
      s.meter.hidden = blank;
      s.lock.hidden = blank || !sum.lock;
      s.mute.hidden = blank;
      s.num.hidden = !blank;
      s.adds.hidden = !blank;
      (s.adds.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).forEach((b) => { b.disabled = sections >= MAX_LAYERS; });
      if (blank) {
        s.root.removeAttribute('aria-label');
        return;
      }
      setText(s.glyph, sum.glyph);
      s.glyph.style.color = l ? `#${(l.color & 0xffffff).toString(16).padStart(6, '0')}` : '';
      setText(s.name, sum.text);
      setText(s.lock, sum.lock);
      setTitle(s.sel, sum.aria);
      s.sel.setAttribute('aria-current', String(l.id === sel?.id));
      s.root.classList.toggle('muted', l.mute);
      s.mute.classList.toggle('on', l.mute);
      s.mute.setAttribute('aria-pressed', String(l.mute));
      setTitle(s.mute, l.mute ? `Unmute ${sum.name} (muted)` : `Mute ${sum.name}`);
      s.mute.setAttribute('aria-label', l.mute ? `Unmute ${sum.name}` : `Mute ${sum.name}`);
      s.mute.textContent = l.mute ? '∅M' : 'M';
    });

    // micro-bay
    if (!sel) return;
    if (document.activeElement !== this.microName && this.microName.value !== sel.name) this.microName.value = sel.name;
    const beat = sel.kind === 'beat';
    this.capRow.hidden = beat;
    if (!beat) {
      const c = captureOf(sel);
      if (document.activeElement !== this.capMode) this.capMode.value = c.mode;
      this.capInst.disabled = c.mode !== 'poly';
      this.capCh.disabled = c.mode !== 'poly';
      if (document.activeElement !== this.capInst) this.capInst.value = c.instrument;
      const max = Math.min(MAX_CHANNELS, Math.max(1, patchVoices(sel)));
      [...this.capCh.options].forEach((o) => { o.disabled = Number(o.value) > max; });
      if (document.activeElement !== this.capCh) this.capCh.value = String(Math.min(c.channels, max));
    }
    this.lvl.setValue((sel.level + 60) / 72);
    this.pan.setValue((sel.pan + 1) / 2);
    const st = this.edit;
    const lay = layoutOf(sel.patch);
    const wi = lay.index.get('width');
    this.wid.setValue(st?.values.width ?? (wi === undefined ? 0.5 : lay.init[wi]));
    this.removeLayerBtn.disabled = doc.layers.length < 2;
  }

  // ---------------------------------------------------------------------------------------
  // CENTER DECK
  // ---------------------------------------------------------------------------------------

  private buildCenter(): HTMLElement {
    const sec = h('div', 'hw-section ms-center');

    // section bank
    const bank = h('div', 'sec-bank');
    const add = h('button', 'sec-pad', '+', { type: 'button', title: 'Add a section after this one', 'aria-label': 'Add a section' });
    add.style.borderStyle = 'dashed';
    add.addEventListener('click', () => this.addSection());
    bank.append(h('span', '', 'SECT'), this.secBank, add, this.popBtn);
    this.popBtn.setAttribute('aria-expanded', 'false');
    this.popBtn.style.marginLeft = 'auto';
    this.buildPop();
    this.pop.hidden = true;

    // bezel
    const bezel = h('div', 'ms-bezel');
    const seg = h('div', 'seg-mini', undefined, { role: 'group', 'aria-label': 'Main screen' });
    for (const [v, label] of [['timeline', 'TIMELINE'], ['pattern', 'PATTERN']] as const) {
      const b = h('button', '', label, { type: 'button' });
      b.addEventListener('click', () => { this.view = v; this.paintView(); });
      seg.append(b);
      this.viewBtns.push(b);
    }
    for (const z of ZOOMS) this.zoomSel.append(new Option(z.label, String(z.value)));
    this.zoomSel.value = '1';
    this.zoomSel.addEventListener('change', () => {
      const z = Number(this.zoomSel.value);
      this.app.ui.zoom = Number.isFinite(z) && z > 0 ? z : 1;
      this.app.ui.changed();
    });
    this.snapSel.addEventListener('change', () => {
      const s = this.sec, l = this.lay;
      if (!s || !l || !s.clips[l.id]) return;
      this.exec('setClipFields', { section: s.id, layer: l.id, timeSnap: Number(this.snapSel.value) });
    });
    this.takeSel.addEventListener('change', () => {
      const s = this.sec, l = this.lay;
      if (s && l && this.takeSel.value) this.exec('selectTake', { section: s.id, layer: l.id, take: this.takeSel.value });
    });
    const file = h('input', '', undefined, { type: 'file', accept: 'audio/*,.wav,.mp3,.m4a,.ogg,.flac', hidden: '', 'aria-label': 'Import audio as a take' });
    file.addEventListener('change', () => { const f = file.files?.[0]; file.value = ''; if (f) this.deps.onImportAudio(f); });
    const audio = hwButton('+ AUDIO', 'Import an audio file as a take on this layer', () => file.click());
    bezel.append(seg, this.field('ZOOM', this.zoomSel), this.field('SNAP', this.snapSel), this.quantBtn, this.field('TAKE', this.takeSel), audio, file, this.ribbon);

    // OLED
    const oled = h('div', 'track-oled');
    this.tbl.className = 'ms-pattern-table';
    this.tbl.append(document.createElement('thead'), document.createElement('tbody'));
    this.tblWrap.append(this.tbl);
    this.oledEl.append(this.tlHost, this.tblWrap);
    oled.append(this.oledEl);

    // step console
    const cons = h('div', 'step-console');
    const bar = h('div', 'ms-modebar');
    const modes = h('div', 'seg-mini', undefined, { role: 'tablist', 'aria-label': 'Step key mode' });
    for (const m of STEP_MODES) {
      const b = h('button', '', m.label, { type: 'button', role: 'tab', title: m.hint });
      b.addEventListener('click', () => { this.mode = m.id; this.paintMode(); this.render(); });
      modes.append(b);
      this.modeBtns.push(b);
    }
    this.pgPrev = hwButton('‹', 'Previous 16 steps', () => { this.stepPage = Math.max(0, this.stepPage - 1); this.render(); });
    this.pgNext = hwButton('›', 'Next 16 steps', () => { this.stepPage += 1; this.render(); });
    this.pgBar.append(this.pgPrev, this.pgLabel, this.pgNext);
    bar.append(modes, this.hint, this.pgBar);

    for (let i = 0; i < STEP_KEYS; i++) {
      const b = h('button', `step-key${i % 4 === 0 ? ' beat-head' : ''}`, undefined, { type: 'button', 'aria-pressed': 'false' });
      b.append(h('span', 'step-led'), h('span', '', String(i + 1)));
      b.addEventListener('pointerdown', (e) => this.pressStep(i, e.pointerId));
      b.addEventListener('click', () => this.clickStep(i));
      this.keysEl.append(b);
      this.keyBtns.push(b);
    }
    this.buildSubPanes();
    this.modePane.append(...STEP_MODES.map((m) => this.sub[m.id]));
    cons.append(bar, this.modePane, this.keysEl);

    sec.append(bank, this.pop, bezel, oled, cons);
    return sec;
  }

  private paintView(): void {
    ['timeline', 'pattern'].forEach((v, i) => {
      const on = this.view === v;
      this.viewBtns[i].classList.toggle('on', on);
      this.viewBtns[i].setAttribute('aria-pressed', String(on));
    });
    // both stay laid out at full size; only the shown one is visible and hit-testable
    this.tlHost.style.visibility = this.view === 'timeline' ? 'visible' : 'hidden';
    this.tlHost.style.pointerEvents = this.view === 'timeline' ? 'auto' : 'none';
    this.tblWrap.style.visibility = this.view === 'pattern' ? 'visible' : 'hidden';
    this.tblWrap.style.pointerEvents = this.view === 'pattern' ? 'auto' : 'none';
    this.tlHost.setAttribute('aria-hidden', String(this.view !== 'timeline'));
    this.tblWrap.setAttribute('aria-hidden', String(this.view !== 'pattern'));
  }

  private paintMode(): void {
    STEP_MODES.forEach((m, i) => {
      const on = m.id === this.mode;
      this.modeBtns[i].classList.toggle('on', on);
      this.modeBtns[i].setAttribute('aria-selected', String(on));
      this.sub[m.id].hidden = !on;
    });
  }

  // ---- section bank + settings popover

  private addSection(): void {
    const s = this.sec;
    const before = new Set(this.app.doc.sections.map((x) => x.id));
    if (!this.exec('addSection', { after: s?.id, feel: 'grid', beats: s?.beats ?? 8, bpm: s?.bpm ?? 100 })) return;
    const made = this.app.doc.sections.find((x) => !before.has(x.id));
    if (made) this.selectSection(made.id);
  }

  private togglePop(open = !this.popOpen): void {
    this.popOpen = open;
    this.pop.hidden = !open;
    this.popBtn.setAttribute('aria-expanded', String(open));
    setPressed(this.popBtn, open);
    if (open) this.renderPop();
  }

  private buildPop(): void {
    const num = (key: string, label: string, step: string, min: string, apply: (s: Section, v: number) => void): HTMLElement => {
      const i = h('input', 'hw-input', undefined, { type: 'number', step, min, 'aria-label': label });
      i.addEventListener('change', () => {
        const s = this.sec;
        const v = Number(i.value);
        if (s && Number.isFinite(v)) apply(s, v);
        else this.renderPop();
      });
      this.popEls[key] = i;
      return this.field(label, i);
    };
    const name = h('input', 'hw-input', undefined, { type: 'text', 'aria-label': 'Section name', maxlength: '40' });
    name.addEventListener('change', () => { const s = this.sec; const v = name.value.trim(); if (s && v) this.exec('setSection', { id: s.id, name: v }); else this.renderPop(); });
    this.popEls.name = name;
    const feel = h('select', 'hw-input', undefined, { 'aria-label': 'Grid or free time' });
    feel.append(new Option('GRID (BEATS)', 'grid'), new Option('FREE (SECONDS)', 'free'));
    feel.addEventListener('change', () => { const s = this.sec; if (s) this.exec('setSection', { id: s.id, feel: feel.value === 'free' ? 'free' : 'grid' }); });
    this.popEls.feel = feel;
    const beats = num('beats', 'BEATS', '1', '1', (s, v) => this.exec('setSection', { id: s.id, beats: v }));
    const secs = num('seconds', 'SECONDS', '0.5', '0.5', (s, v) => this.exec('setSection', { id: s.id, seconds: v }));
    const bpm = num('bpm', 'BPM', '1', '30', (s, v) => this.exec('setSection', { id: s.id, bpm: v }));
    const rep = num('repeats', 'REPEATS', '1', '1', (s, v) => this.exec('setSection', { id: s.id, repeats: Math.round(v) }));
    const ramp = num('ramp', 'RAMP ms', '50', '0', (s, v) => this.exec('setSection', { id: s.id, rampMs: v }));
    this.popEls.beatsF = beats;
    this.popEls.secsF = secs;
    this.popEls.bpmF = bpm;
    const ops = h('div', 'wide');
    const earlier = hwButton('◂ EARLIER', 'Move this section earlier in the song', () => this.moveSection(-1));
    const later = hwButton('LATER ▸', 'Move this section later in the song', () => this.moveSection(1));
    const copy = hwButton('⧉ COPY', 'Duplicate this section', () => {
      const s = this.sec;
      if (!s) return;
      const before = new Set(this.app.doc.sections.map((x) => x.id));
      if (this.exec('duplicateSection', { id: s.id })) { const made = this.app.doc.sections.find((x) => !before.has(x.id)); if (made) this.selectSection(made.id); }
    });
    const rm = hwButton('× REMOVE', 'Remove this section (undo brings it back)', () => {
      const s = this.sec;
      if (s && this.exec('removeSection', { id: s.id })) { this.app.ui.fit(this.app.doc); this.app.ui.changed(); this.render(); }
    });
    this.popEls.earlier = earlier;
    this.popEls.later = later;
    this.popEls.remove = rm;
    ops.append(earlier, later, copy, rm);
    this.pop.append(this.field('NAME', name), this.field('TIME', feel), beats, secs, bpm, rep, ramp, ops);
  }

  private moveSection(d: number): void {
    const s = this.sec;
    if (!s) return;
    const i = this.app.doc.sections.findIndex((x) => x.id === s.id);
    const to = i + d;
    if (i >= 0 && to >= 0 && to < this.app.doc.sections.length) this.exec('moveSection', { id: s.id, to });
  }

  private renderPop(): void {
    const s = this.sec;
    if (!s) return;
    const set = (k: string, v: string): void => {
      const e = this.popEls[k] as HTMLInputElement;
      if (document.activeElement !== e && e.value !== v) e.value = v;
    };
    set('name', s.name);
    set('feel', s.feel);
    set('beats', String(s.beats));
    set('seconds', String(s.seconds));
    set('bpm', String(Math.round(s.bpm * 100) / 100));
    set('repeats', String(s.repeats));
    set('ramp', String(Math.round(s.rampMs)));
    const grid = s.feel === 'grid';
    this.popEls.beatsF.hidden = !grid;
    this.popEls.secsF.hidden = grid;
    this.popEls.bpmF.hidden = !grid;
    const i = this.app.doc.sections.findIndex((x) => x.id === s.id);
    (this.popEls.earlier as HTMLButtonElement).disabled = i <= 0;
    (this.popEls.later as HTMLButtonElement).disabled = i < 0 || i >= this.app.doc.sections.length - 1;
    (this.popEls.remove as HTMLButtonElement).disabled = this.app.doc.sections.length < 2;
  }

  private renderBank(): void {
    const items = sectionBankItems(this.app.doc, this.sec?.id ?? '');
    const sig = items.map((x) => `${x.id}${x.letter}${x.active ? '*' : ''}${x.title}`).join('|');
    if (sig === this.secSig) return;
    this.secSig = sig;
    this.secBank.replaceChildren(...items.map((x) => {
      const b = h('button', `sec-pad${x.active ? ' on' : ''}`, x.letter, { type: 'button', title: x.title, 'aria-label': x.title, 'aria-pressed': String(x.active) });
      b.addEventListener('click', () => this.selectSection(x.id));
      b.addEventListener('dblclick', () => { this.selectSection(x.id); this.togglePop(true); });
      return b;
    }));
  }

  // ---- bezel

  private quantize(): void {
    const s = this.sec, l = this.lay;
    if (!s || !l) return;
    const clip = s.clips[l.id];
    if (!clip) { this.app.fail(`${l.name} has nothing to quantize in this section yet.`); return; }
    if (s.feel !== 'grid') { this.app.fail('Quantize needs a grid section; free sections have no grid.'); return; }
    const grid = clip.timeSnap > 0 ? clip.timeSnap : PPQ / 4;
    if (this.exec('setFlex', { section: s.id, layer: l.id, flex: quantizeFlex(clip.flex, grid) })) {
      this.status('Quantized: it now plays on the grid. Strength, under FEEL, lets some of your own timing back in.');
    }
  }

  private renderBezel(): void {
    const s = this.sec, l = this.lay;
    const clip = s && l ? s.clips[l.id] : undefined;
    // snap
    const feel = s?.feel ?? 'grid';
    const bar = metersOf(this.app.doc)[0]?.bars.beats ?? 4;
    const key = `${feel}:${bar}`;
    if (this.snapSel.dataset.k !== key) {
      this.snapSel.dataset.k = key;
      this.snapSel.replaceChildren(...snapChoices(feel, bar).map((c) => new Option(c.label.toUpperCase(), String(c.value))));
    }
    const choices = snapChoices(feel, bar);
    const cur = clip ? clip.timeSnap : Number(this.snapSel.value || 0);
    const match = choices.find((c) => c.value === cur) ?? choices.find((c) => c.value === 0) ?? choices[0];
    if (document.activeElement !== this.snapSel && match && this.snapSel.value !== String(match.value)) this.snapSel.value = String(match.value);
    this.snapSel.disabled = !clip;
    // zoom
    if (document.activeElement !== this.zoomSel && this.zoomSel.value !== String(this.app.ui.zoom) && ZOOMS.some((z) => z.value === this.app.ui.zoom)) this.zoomSel.value = String(this.app.ui.zoom);
    // takes
    const takes = clip?.takes ?? [];
    const sig = takes.join(',');
    if (this.takeSel.dataset.t !== sig) {
      this.takeSel.dataset.t = sig;
      this.takeSel.replaceChildren(...(takes.length ? takes.map((id, i) => new Option(String(i + 1), id)) : [new Option('NONE', '')]));
    }
    this.takeSel.disabled = takes.length === 0;
    if (clip?.take && document.activeElement !== this.takeSel && this.takeSel.value !== clip.take && takes.includes(clip.take)) this.takeSel.value = clip.take;
    this.quantBtn.disabled = !clip || s?.feel !== 'grid';
    setPressed(this.quantBtn, !!clip?.flex?.on);
  }

  // ---- step keys

  private pageSteps(): StepCell[] {
    const s = this.sec;
    return s ? stepTicksForSection(s, this.stepPage) : [];
  }

  private activeLockRow(): number | null {
    if (this.held != null) return this.held;
    return this.mode === 'plock' ? this.selStep : null;
  }

  private pressStep(i: number, pointerId: number | null = null): void {
    const cell = this.pageSteps()[i];
    if (!cell?.valid) return;
    this.held = cell.row;
    this.heldStepPointerId = pointerId;
    this.heldStepUsedForPlock = false;
    if (this.mode === 'plock') { this.selStep = cell.row; this.render(); }
  }

  private releaseHold(pointerId?: number): void {
    if (!shouldReleaseHold(this.held, this.heldStepPointerId, pointerId)) return;
    this.held = null;
    this.heldStepPointerId = null;
    // the click event follows pointerup; clear the suppress flag on the next task
    setTimeout(() => { this.heldStepUsedForPlock = false; }, 0);
  }

  private clickStep(i: number): void {
    const cell = this.pageSteps()[i];
    const s = this.sec, l = this.lay;
    if (!cell?.valid || !s || !l) return;
    if (this.heldStepUsedForPlock) return; // the hold wrote a lock; this release is not a toggle
    switch (this.mode) {
      case 'pattern': this.toggleStep(s, l, cell); break;
      case 'plock': this.selStep = cell.row; this.render(); break;
      case 'morph': this.addMarker(cell.row); break;
      case 'meter': this.repeatBeat(i + 1); break;
      case 'feel':
      case 'auto': this.selStep = cell.row; this.render(); break;
    }
  }

  private toggleStep(s: Section, l: Layer, cell: StepCell): void {
    const st = stepOccupiedState(s, l, cell.row, this.kitSlot);
    if (l.kind === 'beat') {
      if (st.on) { this.exec('deleteHits', { section: s.id, layer: l.id, ids: st.ids }); return; }
      const hit = { id: newId('h'), t: cell.t, dur: 200, slot: this.kitSlot, strength: 0.8, shape: HIT_SHAPE };
      if (this.exec('addHit', { section: s.id, layer: l.id, hit })) this.status(`Hit on ${SLOT_NAMES[this.kitSlot] ?? 'slot'}, step ${cell.row + 1}.`);
      return;
    }
    if (st.on) { this.exec('deleteNotes', { section: s.id, layer: l.id, ids: st.ids }); return; }
    const root = l.tune.scale === 0 && l.tune.root === 0 ? DEFAULT_NOTE_CENTS : DEFAULT_NOTE_CENTS + l.tune.root * 100;
    const dur = Math.max(1, cell.len || (s.feel === 'grid' ? PPQ / STEPS_PER_BEAT : 0.25));
    const note = { id: newId('n'), t: cell.t, dur, cents: root, hard: 0.35 };
    if (this.exec('addNote', { section: s.id, layer: l.id, note })) this.status(`${centsToName(root)} at step ${cell.row + 1}.`);
  }

  private renderSteps(): void {
    const s = this.sec, l = this.lay;
    const pages = s ? stepPageCount(s) : 1;
    if (this.stepPage >= pages) this.stepPage = pages - 1;
    if (this.stepPage < 0) this.stepPage = 0;
    this.pgBar.hidden = pages < 2;
    setText(this.pgLabel, `${this.stepPage + 1}/${pages}`);
    this.pgPrev.disabled = this.stepPage <= 0;
    this.pgNext.disabled = this.stepPage >= pages - 1;
    const cells = this.pageSteps();
    const clip = s && l ? s.clips[l.id] : undefined;
    const locks = s && clip ? stepLocks(clip, s) : new Map<number, string[]>();
    const lockRow = this.activeLockRow();
    this.keyBtns.forEach((b, i) => {
      const c = cells[i];
      const valid = !!c?.valid && !!l;
      b.disabled = !valid;
      if (!valid || !s || !l || !c) { b.classList.remove('lit', 'plock', 'sel'); return; }
      const occ = stepOccupiedState(s, l, c.row, this.kitSlot);
      const locked = (locks.get(c.row)?.length ?? 0) > 0;
      b.classList.toggle('lit', occ.on);
      b.classList.toggle('plock', locked);
      b.classList.toggle('sel', lockRow === c.row);
      const parts = [`Step ${c.row + 1}`];
      if (occ.on) parts.push(occ.kind === 'note' && occ.cents != null ? centsToName(occ.cents) : l.kind === 'beat' ? SLOT_NAMES[this.kitSlot] ?? 'hit' : 'on');
      if (locked) parts.push(`locked: ${locks.get(c.row)!.map((t) => this.targetName(t)).join(', ')}`);
      const t = parts.join(', ');
      setTitle(b, t);
      b.setAttribute('aria-label', t);
      b.setAttribute('aria-pressed', String(occ.on));
    });
    const info = STEP_MODES.find((m) => m.id === this.mode)!;
    let hint = info.hint;
    if (this.mode === 'plock') hint = lockRow == null ? 'P-LOCK: pick a step, then turn any knob' : `P-LOCK step ${lockRow + 1}: turn any knob to lock it here`;
    if (this.mode === 'pattern' && l?.kind === 'beat') hint = `STEP ENTRY on ${(SLOT_NAMES[this.kitSlot] ?? 'slot').toUpperCase()}: press a key to toggle a hit`;
    setText(this.hint, hint);
  }

  private targetName(t: string): string {
    const m = /^macro([1-8])$/.exec(t);
    if (m) return `macro ${macroLabel(this.lay?.patch.macroNames, Number(m[1]) - 1).toLowerCase()}`;
    return t === 'layer.level' ? 'level' : t === 'layer.pan' ? 'pan' : keyLabel(t);
  }

  // ---- P-LOCK

  /** The hook every knob passes through. With a step held (or picked in P-LOCK mode) the move is
   *  written as a step-shaped lane instead of changing the stored value. Returns true when taken. */
  private tryLock(target: string, norm: number, phase: 'input' | 'commit'): boolean {
    const row = this.activeLockRow();
    if (row == null) return false;
    const s = this.sec, l = this.lay;
    if (!s || !l) return false;
    if (!lockableTarget(l, target)) {
      if (phase === 'commit') this.status(`${this.targetName(target)} cannot be locked to a step.`);
      return false;
    }
    let plan: ParamLockPlan;
    try {
      plan = planParamLock(this.app.doc, { section: s.id, layer: l.id, state: this.app.ui.editState(l).id, row, target, norm });
    } catch (e) {
      this.status(e instanceof Error ? e.message : String(e));
      return true;
    }
    if (this.held != null) this.heldStepUsedForPlock = true;
    const args = { section: s.id, layer: l.id, target, points: plan.points };
    if (phase === 'input') {
      this.app.previewDoc((d) => applyOps(d, commands.setLane(d, args)).doc);
      return true;
    }
    if (this.app.runRestoring(() => this.app.store.dispatch('setLane', args))) this.status(`P-LOCK step ${row + 1}: ${this.targetName(target)} locked.`);
    return true;
  }

  // ---- mode sub-panes

  private buildSubPanes(): void {
    // PATTERN: kit slot chips on a beat layer
    this.sub.pattern.append(h('span', 'ms-note', 'ENTRY'), this.patSlotBar);
    // FEEL
    const f = this.sub.feel;
    const setFlex = (change: (fl: Flex) => Flex): void => {
      const s = this.sec, l = this.lay;
      const clip = s && l ? s.clips[l.id] : undefined;
      if (!s || !l || !clip) return;
      const grid = clip.timeSnap > 0 ? clip.timeSnap : PPQ / 4;
      this.exec('setFlex', { section: s.id, layer: l.id, flex: change(clip.flex ?? { ...quantizeFlex(undefined, grid), on: false }) });
    };
    const on = hwButton('ON', 'Play this lane on the grid', () => setFlex((x) => ({ ...x, on: !x.on })));
    const grid = h('select', 'hw-input', undefined, { 'aria-label': 'Feel grid' });
    for (const g of FLEX_GRIDS) grid.append(new Option(g.label, String(g.value)));
    grid.addEventListener('change', () => { const g = Number(grid.value); setFlex((x) => ({ ...x, grid: g, catch: x.catch === x.grid / 2 ? g / 2 : x.catch, feel: x.feel.kind === 'swing' ? { ...x.feel, unit: g } : x.feel })); });
    const trip = hwButton('TRIP', 'Add the triplet slots too', () => setFlex((x) => ({ ...x, triplets: !x.triplets })));
    const straight = hwButton('STRAIGHT', 'No swing', () => setFlex((x) => ({ ...x, feel: { kind: 'straight' } })));
    const swing = hwButton('SWING', 'Swing every second slot', () => setFlex((x) => ({ ...x, feel: { kind: 'swing', amount: x.feel.kind === 'swing' ? x.feel.amount : 0.58, unit: x.grid } })));
    const amt = h('input', 'hw-input', undefined, { type: 'number', min: '50', max: '75', step: '1', 'aria-label': 'Swing amount, percent' });
    amt.addEventListener('change', () => { const a = Math.min(0.75, Math.max(0.5, Number(amt.value) / 100 || 0.5)); setFlex((x) => (x.feel.kind === 'swing' ? { ...x, feel: { ...x.feel, amount: a } } : x)); });
    const strength = this.knob('feel.strength', {
      size: 'trim', label: 'STRENGTH', value: 1, defaultValue: 1, format: pctText,
      onCommit: (v) => setFlex((x) => ({ ...x, strength: v })),
    });
    const catchMs = h('input', 'hw-input', undefined, { type: 'number', min: '0', step: '5', 'aria-label': 'Catch range, milliseconds' });
    catchMs.addEventListener('change', () => { const s = this.sec; const ms = Math.max(0, Number(catchMs.value) || 0); if (s) setFlex((x) => ({ ...x, catch: (ms / 1000) * sectionUnitsPerSec(s) })); });
    const audio = h('select', 'hw-input', undefined, { 'aria-label': 'Audio stretch' });
    audio.append(new Option('AUDIO: SMOOTH', 'smooth'), new Option('AUDIO: HITS', 'hits'));
    audio.addEventListener('change', () => setFlex((x) => ({ ...x, audio: audio.value === 'hits' ? 'hits' : 'smooth' })));
    const note = h('span', 'ms-note');
    f.append(on, this.field('GRID', grid), trip, straight, swing, this.field('SWING %', amt), strength.el, this.field('CATCH ±ms', catchMs), audio, note);
    this.feel = { on, grid, trip, swing, straight, amt, strength, catchMs, audio, note };

    // METER
    const lock = h('select', 'hw-input', undefined, { 'aria-label': 'Meter lock for this layer' });
    lock.addEventListener('change', () => { const l = this.lay; if (l && lock.value !== 'mixed') this.exec('lockClips', { layer: l.id, meter: lock.value || null }); });
    const bar = h('input', 'hw-input', undefined, { type: 'number', min: String(MIN_METER_BEATS), max: String(MAX_METER_BEATS), step: '1', 'aria-label': 'Beats per bar' });
    bar.addEventListener('change', () => {
      const m = this.meterNow();
      const v = Number(bar.value);
      if (!m || !Number.isInteger(v) || v < MIN_METER_BEATS || v > MAX_METER_BEATS) { this.meterSig = ''; this.render(); return; }
      this.exec('setMeter', { id: m.id, beats: v });
    });
    const chips = h('div', 'ms-chips', undefined, { role: 'listbox', 'aria-label': 'Beats this meter plays, in order' });
    const op = (label: string, title: string, fn: () => void): HTMLButtonElement => hwButton(label, title, fn);
    const ops = [
      op('◂', 'Move the picked beat earlier', () => this.chipEdit((p, i) => { if (i > 0) { [p[i - 1], p[i]] = [p[i], p[i - 1]]; return i - 1; } return i; })),
      op('▸', 'Move the picked beat later', () => this.chipEdit((p, i) => { if (i < p.length - 1) { [p[i + 1], p[i]] = [p[i], p[i + 1]]; return i + 1; } return i; })),
      op('REPEAT', 'Play the picked beat twice', () => this.chipEdit((p, i) => { p.splice(i, 0, p[i]); return i + 1; })),
      op('DROP', 'Drop the picked beat', () => this.chipEdit((p, i) => { if (p.length > 1) p.splice(i, 1); return Math.min(i, p.length - 1); })),
      op('+ BEAT', 'Add the next beat', () => this.chipEdit((p) => { const m = this.meterNow(); const missing = m ? Array.from({ length: m.bars.beats }, (_, k) => k + 1).find((b) => !p.includes(b)) : undefined; p.push(missing ?? p[p.length - 1] ?? 1); return p.length - 1; })),
      op('COPY ALL', 'Use this pattern in every section', () => {
        const s = this.sec, m = this.meterNow();
        if (s && m) this.exec('setMeterPlay', { section: s.id, meter: m.id, play: patternOf(s, m.id) ?? null, all: true });
      }),
    ];
    const preset = h('select', 'hw-input', undefined, { 'aria-label': 'Beat pattern presets' });
    preset.addEventListener('change', () => {
      const m = this.meterNow();
      const pick = m ? meterPresets(m.bars.beats)[Number(preset.value)] : undefined;
      preset.value = '';
      if (pick) this.setPlay(pick.play);
    });
    chips.addEventListener('keydown', (e) => {
      const t = e.target;
      if (!(t instanceof HTMLElement) || t.dataset.i === undefined) return;
      const i = Number(t.dataset.i);
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); this.chipSel = i; ops[3].click(); }
      else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.shiftKey) { e.preventDefault(); this.chipSel = i; (e.key === 'ArrowLeft' ? ops[0] : ops[1]).click(); }
    });
    const mnote = h('span', 'ms-note');
    this.sub.meter.append(this.field('LOCK', lock), this.field('BAR', bar), chips, ...ops, preset, mnote);
    this.meterEls = { lock, bar, chips, preset, ops, note: mnote };

    // MORPH
    const shape = h('select', 'hw-input', undefined, { 'aria-label': 'Morph shape' });
    for (const m of MORPH_SHAPES) shape.append(new Option(m.toUpperCase(), m));
    const len = h('input', 'hw-input', undefined, { type: 'number', min: '0', step: '50', value: '800', 'aria-label': 'Morph length, milliseconds' });
    const mchips = h('div', 'ms-chips');
    const addM = hwButton('+ MARKER', 'Drop a marker at the picked step moving to the state being edited', () => this.addMarker(this.selStep ?? 0), 'hw-btn sm cyan-on');
    this.sub.morph.append(addM, this.field('SHAPE', shape), this.field('LEN ms', len), mchips);
    this.morphEls = { shape, len, chips: mchips };

    // P-LOCK
    const clr = hwButton('CLEAR STEP', 'Remove every lock on the picked step', () => this.clearLocks(), 'hw-btn sm');
    this.sub.plock.append(clr, this.plockChips);

    // AUTO
    const tsel = h('select', 'hw-input', undefined, { 'aria-label': 'Automation lane target' });
    tsel.addEventListener('change', () => { this.laneTarget = tsel.value; this.deps.onLaneTarget?.(this.laneTarget); this.render(); });
    const aclr = hwButton('CLEAR LANE', 'Remove the lane for this target', () => {
      const s = this.sec, l = this.lay;
      if (s && l && this.laneTarget) this.exec('setLane', { section: s.id, layer: l.id, target: this.laneTarget, points: null });
    });
    const achips = h('div', 'ms-chips');
    this.sub.auto.append(this.field('LANE TARGET', tsel), aclr, achips);
    this.autoEls = { target: tsel, clear: aclr, chips: achips };
  }

  private meterNow() {
    const doc = this.app.doc;
    const l = this.lay;
    const lock = l ? trackLock(doc, l.id) : '';
    return metersOf(doc).find((m) => m.id === lock) ?? metersOf(doc)[0];
  }

  private patternNow(): number[] {
    const s = this.sec, m = this.meterNow();
    const p = s && m ? patternOf(s, m.id) : undefined;
    return p ? [...p] : m ? Array.from({ length: m.bars.beats }, (_, i) => i + 1) : [];
  }

  private setPlay(play: number[] | null): void {
    const s = this.sec, m = this.meterNow();
    if (!s || !m) return;
    const plain = play && play.length === m.bars.beats && play.every((b, i) => b === i + 1);
    this.exec('setMeterPlay', { section: s.id, meter: m.id, play: plain ? null : play });
  }

  private chipEdit(change: (p: number[], i: number) => number): void {
    const p = this.patternNow();
    const i = Math.max(0, Math.min(p.length - 1, this.chipSel < 0 ? p.length - 1 : this.chipSel));
    this.chipSel = change(p, i);
    if (!p.length || p.length > MAX_PATTERN) return;
    this.setPlay(p);
  }

  private repeatBeat(beat: number): void {
    const s = this.sec, m = this.meterNow();
    if (!s || !m || s.feel !== 'grid' || beat > m.bars.beats) return;
    const p = this.patternNow();
    p.push(beat);
    if (p.length <= MAX_PATTERN) this.setPlay(p);
  }

  private addMarker(row: number): void {
    const s = this.sec, l = this.lay;
    if (!s || !l) return;
    const t = rowStart(s, row);
    const shape = this.morphEls.shape.value as MorphShape;
    const lenMs = Math.max(0, Number(this.morphEls.len.value) || 0);
    this.exec('addMorphMarker', { section: s.id, layer: l.id, marker: { t: s.feel === 'grid' ? Math.round(t) : t, state: this.app.ui.editState(l).id, lenMs, shape } });
  }

  private clearLocks(): void {
    const s = this.sec, l = this.lay;
    const row = this.selStep;
    const clip = s && l ? s.clips[l.id] : undefined;
    if (!s || !l || !clip || row == null) return;
    const targets = stepLocks(clip, s).get(row) ?? [];
    if (!targets.length) return;
    this.app.run(() => this.app.store.batch('Clear step locks', (run) => {
      for (const t of targets) {
        const lane = clip.auto?.find((x) => x.target === t);
        if (lane) run('setLane', { section: s.id, layer: l.id, target: t, points: unlockedPoints(lane, clip, s, row) });
      }
    }));
  }

  private renderModePane(): void {
    const s = this.sec, l = this.lay;
    const clip = s && l ? s.clips[l.id] : undefined;
    switch (this.mode) {
      case 'pattern': this.renderPatternPane(l); break;
      case 'feel': this.renderFeel(s, l, clip); break;
      case 'meter': this.renderMeter(s, l); break;
      case 'morph': this.renderMorph(s, l, clip); break;
      case 'plock': this.renderPlock(s, l, clip); break;
      case 'auto': this.renderAuto(s, l, clip); break;
    }
  }

  private renderPatternPane(l: Layer | undefined): void {
    const beat = l?.kind === 'beat';
    this.patSlotBar.hidden = !beat;
    if (!beat) {
      if (this.patSlotBar.childElementCount) this.patSlotBar.replaceChildren();
      return;
    }
    if (this.patSlotBar.childElementCount !== KIT_SLOTS) {
      this.patSlotBar.replaceChildren(...Array.from({ length: KIT_SLOTS }, (_, i) => hwButton(`${i + 1} ${(SLOT_NAMES[i] ?? '').toUpperCase()}`, `Enter hits on ${SLOT_NAMES[i]}`, () => this.setKitSlot(i))));
    }
    [...this.patSlotBar.children].forEach((b, i) => setPressed(b as HTMLElement, i === this.kitSlot));
  }

  private setKitSlot(i: number): void {
    this.kitSlot = Math.max(0, Math.min(KIT_SLOTS - 1, i));
    this.tab.setSlot(this.kitSlot);
    this.render();
  }

  private renderFeel(s: Section | undefined, l: Layer | undefined, clip: Clip | undefined): void {
    const f = this.feel;
    const fl = clip?.flex;
    const grid = s?.feel === 'grid';
    const editing = !!clip && grid;
    for (const el of [f.on, f.grid, f.trip, f.swing, f.straight, f.amt, f.catchMs, f.audio]) (el as HTMLButtonElement).disabled = !editing;
    f.strength.el.style.opacity = editing ? '' : '0.45';
    setPressed(f.on, !!fl?.on);
    if (document.activeElement !== f.grid) f.grid.value = String(FLEX_GRIDS.some((g) => g.value === (fl?.grid ?? (clip?.timeSnap || PPQ / 4))) ? (fl?.grid ?? (clip?.timeSnap || PPQ / 4)) : PPQ / 4);
    setPressed(f.trip, !!fl?.triplets);
    const sw = fl?.feel.kind === 'swing';
    setPressed(f.swing, sw);
    setPressed(f.straight, !sw);
    f.amt.parentElement!.hidden = !sw;
    if (document.activeElement !== f.amt) f.amt.value = String(Math.round((fl?.feel.kind === 'swing' ? fl.feel.amount : 0.58) * 100));
    f.strength.setValue(fl?.strength ?? 1);
    const ups = s ? sectionUnitsPerSec(s) : 1;
    if (document.activeElement !== f.catchMs) f.catchMs.value = String(Math.round(((fl?.catch ?? PPQ / 8) / ups) * 1000));
    const aud = fl?.audio ?? (l?.kind === 'beat' ? 'hits' : 'smooth');
    if (document.activeElement !== f.audio) f.audio.value = aud;
    setText(f.note, !clip ? 'nothing on this layer in this section yet' : !grid ? 'a free section has no grid' : fl?.on ? '' : 'off: plays as performed');
  }

  private renderMeter(s: Section | undefined, l: Layer | undefined): void {
    const doc = this.app.doc;
    const e = this.meterEls;
    const meters = metersOf(doc);
    const lock = l ? trackLock(doc, l.id) : '';
    const m = this.meterNow();
    const p = this.patternNow();
    const grid = s?.feel === 'grid';
    const sig = [lock, meters.map((x) => `${x.id}${x.name}${x.bars.beats}`).join(','), p.join(','), this.chipSel, s?.id, grid].join('|');
    if (sig !== this.meterSig) {
      this.meterSig = sig;
      e.lock.replaceChildren(new Option('FREE', ''), ...meters.map((x) => new Option(x.name.toUpperCase(), x.id)), ...(lock === 'mixed' ? [new Option('MIXED', 'mixed')] : []));
      e.lock.value = lock;
      e.chips.replaceChildren(...p.map((beat, i) => {
        const b = h('button', 'hw-btn sm', String(beat), { type: 'button', role: 'option', 'data-i': String(i), title: `Beat ${beat}, position ${i + 1}. Shift+arrows move it, Delete drops it.` });
        setPressed(b, i === this.chipSel);
        b.addEventListener('click', () => { this.chipSel = i; this.meterSig = ''; this.render(); });
        return b;
      }));
      e.preset.replaceChildren(new Option('PRESET', ''), ...(m ? meterPresets(m.bars.beats).map((x, i) => new Option(x.name.toUpperCase(), String(i))) : []));
      e.preset.value = '';
    }
    if (document.activeElement !== e.bar) e.bar.value = String(m?.bars.beats ?? 4);
    for (const x of [e.lock, e.bar, e.preset, ...e.ops]) (x as HTMLButtonElement).disabled = !grid || !l;
    e.ops[0].disabled = e.ops[0].disabled || this.chipSel <= 0;
    e.ops[1].disabled = e.ops[1].disabled || this.chipSel < 0 || this.chipSel >= p.length - 1;
    e.ops[2].disabled = e.ops[2].disabled || this.chipSel < 0;
    e.ops[3].disabled = e.ops[3].disabled || this.chipSel < 0 || p.length < 2;
    setText(e.note, grid ? '' : 'a free section has no beats');
  }

  private renderMorph(s: Section | undefined, l: Layer | undefined, clip: Clip | undefined): void {
    const e = this.morphEls;
    const sig = [s?.id, l?.id, JSON.stringify(clip?.morph ?? []), JSON.stringify(l?.states.map((x) => x.name))].join('|');
    if (sig === this.morphSig) return;
    this.morphSig = sig;
    const markers = clip?.morph ?? [];
    e.chips.replaceChildren(...markers.map((m, i) => {
      const k = Math.max(0, l?.states.findIndex((x) => x.id === m.state) ?? 0);
      const name = l?.states.find((x) => x.id === m.state)?.name ?? '?';
      const at = s ? this.posText(s, m.t) : '';
      const b = hwButton(`${'▮'.repeat(Math.min(k + 1, 4))} ${at} ${name} ×`, `Remove the marker at ${at}, to ${name}`, () => {
        if (s && l) this.exec('removeMorphMarker', { section: s.id, layer: l.id, index: i });
      });
      return b;
    }));
    if (!markers.length) e.chips.replaceChildren(h('span', 'ms-note', 'no markers'));
  }

  private posText(s: Section, t: number): string {
    if (s.feel === 'free') return `${t.toFixed(2)}s`;
    return `${Math.floor(t / PPQ) + 1}.${Math.floor((t % PPQ) / (PPQ / STEPS_PER_BEAT)) + 1}`;
  }

  private renderPlock(s: Section | undefined, l: Layer | undefined, clip: Clip | undefined): void {
    const row = this.selStep;
    const locks = s && clip && row != null ? stepLocks(clip, s).get(row) ?? [] : [];
    const sig = [row, locks.join(','), s?.id].join('|');
    if (sig === this.plockSig) return;
    this.plockSig = sig;
    this.plockChips.replaceChildren(...(locks.length ? locks.map((t) => h('span', 'hw-btn sm cyan-on', `◇ ${this.targetName(t).toUpperCase()}`)) : [h('span', 'ms-note', row == null ? 'no step picked' : `step ${row + 1}: no locks`)]));
    (this.sub.plock.firstElementChild as HTMLButtonElement).disabled = locks.length === 0;
    void l;
  }

  private renderAuto(s: Section | undefined, l: Layer | undefined, clip: Clip | undefined): void {
    const e = this.autoEls;
    if (!s || !l) return;
    const have = (clip?.auto ?? []).map((a) => a.target);
    const keys = layoutOf(l.patch).keys;
    const sig = [l.id, have.join(','), keys.length, this.laneTarget].join('|');
    if (sig !== this.autoSig) {
      this.autoSig = sig;
      const fixed = [...Array.from({ length: 8 }, (_, k) => `macro${k + 1}`), 'layer.level', 'layer.pan', 'wheel', 'bend', 'pressure'];
      e.target.replaceChildren(new Option('(NOTHING)', ''));
      const group = (label: string, list: string[]): void => {
        if (!list.length) return;
        const g = document.createElement('optgroup');
        g.label = label;
        for (const k of list) g.append(new Option(this.targetName(k), k));
        e.target.append(g);
      };
      group('Lanes in this clip', have);
      group('Layer', fixed.filter((k) => !have.includes(k)));
      group('Values', keys.filter((k) => !have.includes(k)));
      e.target.value = this.laneTarget;
      e.chips.replaceChildren(...have.map((t) => {
        const b = hwButton(`≋ ${this.targetName(t).toUpperCase()}`, `Show the lane for ${this.targetName(t)}`, () => { this.laneTarget = t; this.deps.onLaneTarget?.(t); this.autoSig = ''; this.render(); });
        setPressed(b, t === this.laneTarget, 'cyan-on');
        return b;
      }));
      if (!have.length) e.chips.replaceChildren(h('span', 'ms-note', 'no lanes yet'));
    }
    e.clear.disabled = !have.includes(this.laneTarget);
  }

  // ---------------------------------------------------------------------------------------
  // RIGHT BAY
  // ---------------------------------------------------------------------------------------

  private buildRight(): HTMLElement {
    const sec = h('div', 'hw-section ms-right');
    const head = h('div', 'sec-head');
    const tools = h('div');
    tools.style.display = 'flex';
    tools.style.gap = '3px';
    const mut = hwButton('✦ MUT', 'Mutate this sound a little (one undo step)', () => this.mutate(), 'hw-btn sm violet-on');
    const patch = hwButton('◫ PATCH', 'Open Patch beside Main', () => this.deps.onOpenPatch(true), 'hw-btn sm cyan-on');
    tools.append(mut, patch);
    head.append(h('span', '', 'SOUND · '), tools);
    head.firstElementChild!.append(this.rTitle);

    const rhead = h('div', 'ms-rhead');
    // preset row
    const prow = h('div', 'ms-rrow');
    this.presetSel.addEventListener('change', () => this.pickPreset(this.presetSel.value));
    const imp = h('input', '', undefined, { type: 'file', accept: '.json,application/json', multiple: '', hidden: '', 'aria-label': 'Upload preset files' });
    imp.addEventListener('change', () => {
      const files = imp.files ? Array.from(imp.files) : [];
      imp.value = '';
      for (const f of files) this.deps.onImportPreset(f);
    });
    const libBtn = hwButton('LIB', 'Open Preset Library (Demo, Factory, and User folders)', () => this.deps.onOpenPresets?.('browse'), 'hw-btn sm cyan-on');
    const saveBtn = hwButton('SAVE', 'Save this sound as a preset', () => (this.deps.onOpenPresets ? this.deps.onOpenPresets('save') : this.deps.onSavePreset()));
    const upBtn = hwButton('↑', 'Upload preset file(s)', () => imp.click());
    upBtn.setAttribute('aria-label', 'Upload preset file');
    const dnBtn = hwButton('↓', 'Download this sound as a preset file', () => this.deps.onExportPreset());
    dnBtn.setAttribute('aria-label', 'Download preset file');
    prow.append(
      hwButton('‹', 'Previous preset', () => this.stepPreset(-1)), this.presetSel, hwButton('›', 'Next preset', () => this.stepPreset(1)),
      ...(this.deps.onOpenPresets ? [libBtn] : []),
      saveBtn, upBtn, imp, dnBtn,
    );
    // states
    const ctl = h('div', 'ms-rrow');
    ctl.append(
      hwButton('+', 'Add a new sound state', () => this.stateOp('add')),
      hwButton('COPY', 'Copy the state being edited into a new one', () => this.stateOp('copy')),
      hwButton('DEL', 'Delete the state being edited', () => this.stateOp('del')),
    );
    ctl.style.justifyContent = 'flex-end';
    const tabs = h('div', 'seg-mini', undefined, { role: 'tablist', 'aria-label': 'Sound pages' });
    for (const t of SOUND_TABS) {
      const b = h('button', '', t.label, { type: 'button', role: 'tab' });
      b.style.flex = '1';
      b.addEventListener('click', () => { this.soundTab = t.id; this.paintTab(); this.render(); });
      tabs.append(b);
      this.tabBtns.push(b);
    }
    rhead.append(prow, this.states, ctl, tabs);

    const body = h('div', 'ms-rbody');
    this.buildMacros();
    this.buildSynth();
    this.buildTune();
    this.buildInfl();
    this.buildKit();
    body.append(...SOUND_TABS.map((t) => this.pages[t.id]));

    const foot = h('div', 'ms-foot');
    foot.append(hwButton('⎋ PATCH VIEW', 'Show Patch full size', () => this.deps.onOpenPatch(false)), hwButton('◫ SPLIT PATCH', 'Show Patch beside Main', () => this.deps.onOpenPatch(true), 'hw-btn sm cyan-on'));
    sec.append(head, rhead, body, foot);
    return sec;
  }

  private paintTab(): void {
    SOUND_TABS.forEach((t, i) => {
      const on = t.id === this.soundTab;
      this.tabBtns[i].classList.toggle('on', on);
      this.tabBtns[i].setAttribute('aria-selected', String(on));
      this.pages[t.id].hidden = !on;
    });
  }

  // ---- preset / states / mutate

  private fits(p: PresetFile, l: Layer): boolean { return (p.kind === 'beat') === (l.kind === 'beat'); }

  private presetGroups(l: Layer): { label: string; items: { value: string; p: PresetFile }[] }[] {
    const src = this.deps.presets();
    if (src.groups) {
      return src.groups
        .map((g) => ({
          label: g.name,
          items: g.presets.filter((e) => this.fits(e.preset, l)).map((e) => ({ value: e.id, p: e.preset })),
        }))
        .filter((g) => g.items.length > 0);
    }
    const out: { label: string; items: { value: string; p: PresetFile }[] }[] = [];
    if (src.demo?.length) {
      const items = src.demo.map((p, i) => ({ value: `d${i}`, p })).filter((x) => this.fits(x.p, l));
      if (items.length) out.push({ label: 'Demo', items });
    }
    const fac = src.factory.map((p, i) => ({ value: `f${i}`, p })).filter((x) => this.fits(x.p, l));
    if (fac.length) out.push({ label: 'Factory', items: fac });
    const byFolder = new Map<string, { value: string; p: PresetFile }[]>();
    src.user.forEach((p, i) => {
      if (!this.fits(p, l)) return;
      const folder = p.folder || 'User';
      const arr = byFolder.get(folder) ?? [];
      arr.push({ value: `u${i}`, p });
      byFolder.set(folder, arr);
    });
    for (const [label, items] of byFolder) out.push({ label, items });
    return out;
  }

  private presetList(l: Layer): { value: string; p: PresetFile }[] {
    return this.presetGroups(l).flatMap((g) => g.items);
  }

  private pickPreset(v: string): void {
    const l = this.lay, st = this.edit;
    if (!l || !st || !v) return;
    const found = this.presetList(l).find((x) => x.value === v);
    if (found) this.exec('loadPreset', { layer: l.id, state: st.id, preset: found.p });
  }

  private stepPreset(d: number): void {
    const l = this.lay;
    if (!l) return;
    const list = this.presetList(l);
    if (!list.length) return;
    const i = list.findIndex((x) => x.value === this.presetSel.value);
    const next = list[(i + d + list.length) % list.length];
    this.pickPreset(next.value);
  }

  private stateOp(op: 'add' | 'copy' | 'del'): void {
    const l = this.lay;
    if (!l) return;
    const id = this.app.ui.editState(l).id;
    if (op === 'del') {
      if (l.states.length >= 2) this.exec('removeState', { layer: l.id, id });
      return;
    }
    if (this.exec('addState', op === 'copy' ? { layer: l.id, from: id } : { layer: l.id })) {
      const added = this.app.doc.layers.find((x) => x.id === l.id)?.states.at(-1);
      if (added) this.app.ui.setEditState(l, added.id);
    }
  }

  private mutate(): void {
    const l = this.lay, st = this.edit;
    if (!l || !st) return;
    const values = mutateStateValues(l.patch, st.values, 0.3, (Date.now() & 0x7fffffff) || 1);
    if (this.exec('setValues', { layer: l.id, state: st.id, values })) this.status('Mutated this sound a little. Undo puts it back.');
  }

  private renderPresetAndStates(): void {
    const l = this.lay, st = this.edit;
    if (!l || !st) return;
    setText(this.rTitle, l.name.toUpperCase());
    const groups = this.presetGroups(l);
    const list = groups.flatMap((g) => g.items);
    const sig = `${l.kind}|${groups.map((g) => `${g.label}:${g.items.map((x) => `${x.value}=${x.p.name}`).join(',')}`).join('|')}`;
    if (sig !== this.presetSig) {
      this.presetSig = sig;
      const custom = new Option('CUSTOM', '');
      const optgroups = groups.map((g) => {
        const og = document.createElement('optgroup');
        og.label = g.label;
        for (const x of g.items) og.append(new Option(x.p.name, x.value));
        return og;
      });
      this.presetSel.replaceChildren(custom, ...optgroups);
    }
    const cur = list.find((x) => presetMatches(l, st, x.p))?.value ?? '';
    if (document.activeElement !== this.presetSel && this.presetSel.value !== cur) this.presetSel.value = cur;

    const ssig = l.states.map((x) => `${x.id}:${x.name}`).join('|') + `#${st.id}`;
    if (ssig !== this.stateSig) {
      this.stateSig = ssig;
      this.stateBtns = l.states.map((x, i) => {
        const on = x.id === st.id;
        const b = h('button', `state-pad${on ? ' on' : ''}`, String(i + 1), { type: 'button', title: `State ${i + 1}: ${x.name}`, 'aria-label': `State ${i + 1}, ${x.name}`, 'aria-pressed': String(on) });
        b.addEventListener('click', () => { this.app.ui.setEditState(l, x.id); this.render(); });
        return b;
      });
      this.states.replaceChildren(...this.stateBtns);
    }
    const ctl = this.states.nextElementSibling as HTMLElement;
    const btns = ctl.querySelectorAll('button');
    btns[0].disabled = l.states.length >= 8;
    btns[1].disabled = l.states.length >= 8;
    btns[2].disabled = l.states.length < 2;
  }

  // ---- MACROS

  private buildMacros(): void {
    const page = this.pages.macros;
    const grid = h('div', 'macro-grid');
    this.macroKnobs = MACRO_NAMES.map((name, k) => this.knob(`macro${k + 1}`, {
      size: 'std', label: name.toUpperCase(), value: 0.5, defaultValue: 0.5, ariaLabel: `${name} macro`, format: pctText,
      onInput: (v) => this.macroMove(k, v, false), onCommit: (v) => this.macroMove(k, v, true),
    }));
    grid.append(...this.macroKnobs.map((k) => k.el));

    const blendRow = h('div', 'blend-row');
    this.blend = this.knob('input.mix', {
      size: 'hero', label: 'VOICE◄►SYNTH', value: 1, defaultValue: 1, ariaLabel: 'Voice to synth blend', format: (v) => `${Math.round((1 - v) * 100)}% VOX`,
      onInput: (v) => this.blendMove(v, false), onCommit: (v) => this.blendMove(v, true),
    });
    blendRow.append(this.blend.el, this.blendEnable);
    const trims = h('div', 'ms-trims');
    this.gestKnobs = GESTURES.map((g) => this.knob(`gest.${g.key}`, {
      size: 'trim', label: g.label, value: 0, defaultValue: 0, ariaLabel: `${g.label.toLowerCase()} gesture depth`, format: pctText,
      onInput: (v) => { const l = this.lay; const i = l ? this.layerIndex(l) : -1; if (i >= 0) this.app.host?.setLayer(i, g.field, v); },
      onCommit: (v) => { const l = this.lay; if (l) this.exec('setLayer', { id: l.id, depth: { [g.key]: v } }); },
    }));
    this.followKnob = this.knob('gest.follow', {
      size: 'trim', label: '+FOLLOW', value: 0, defaultValue: 0, ariaLabel: 'How far a hit follows the sung shape', format: pctText,
      onInput: (v) => { const l = this.lay; const i = l ? this.layerIndex(l) : -1; if (i >= 0) this.app.host?.setLayer(i, LAYER_FOLLOW, v); },
      onCommit: (v) => { const l = this.lay; if (l) this.exec('setLayer', { id: l.id, follow: v }); },
    });
    trims.append(...this.gestKnobs.map((k) => k.el), this.followKnob.el, this.gestTag);
    blendRow.append(trims);
    blendRow.style.flexWrap = 'wrap';
    blendRow.style.justifyContent = 'center';
    this.spec = new SpectralBars({ bands: 16, ariaLabel: 'Live vowel shape' });
    const specBox = h('div', 'ms-spec');
    specBox.append(this.spec.el);
    page.append(grid, blendRow, specBox);
  }

  private macroMove(k: number, v: number, commit: boolean): void {
    const l = this.lay, st = this.edit;
    if (!l || !st) return;
    if (this.tryLock(`macro${k + 1}`, v, commit ? 'commit' : 'input')) return;
    const macros = st.macros.slice();
    while (macros.length < N_MACROS) macros.push(0.5);
    macros[k] = v;
    if (!commit) {
      this.app.rec.move(l.id, `macro${k + 1}`, v);
      this.app.previewDoc((d) => applyOps(d, commands.setState(d, { layer: l.id, id: st.id, macros })).doc);
    } else if (!this.app.rec.recording) {
      this.app.runRestoring(() => this.app.store.dispatch('setState', { layer: l.id, id: st.id, macros }));
    }
  }

  private blendMove(v: number, commit: boolean): void {
    if (!this.blendKey) return;
    this.tab.writeValue(this.blendKey, 1 - v, commit);
  }

  private enableBlend(): void {
    const l = this.lay;
    if (l && this.exec('addChannelFx', { layer: l.id, type: 'input' })) this.status('Voice blend on: the raw input now joins the synth. Turn it to taste.');
  }

  private renderMacros(l: Layer, st: State): void {
    this.macroKnobs.forEach((k, i) => {
      k.setValue(st.macros[i] ?? 0.5);
      // a renamed macro (Patch: double-click its label) shows its own name here at once
      const label = macroLabel(l.patch.macroNames, i);
      const lab = k.el.querySelector('.hw-knob__label');
      if (lab && lab.textContent !== label) lab.textContent = label;
      const slider = k.el.querySelector('[role="slider"]');
      const aria = `${label.toLowerCase()} macro`;
      if (slider && slider.getAttribute('aria-label') !== aria) slider.setAttribute('aria-label', aria);
    });
    const lay = layoutOf(l.patch);
    const input = l.patch.channel.find((x) => x.type === 'input');
    this.blendKey = input ? `${input.id}.mix` : '';
    this.blend.el.hidden = !input;
    this.blendEnable.hidden = !!input;
    if (input) {
      const i = lay.index.get(this.blendKey);
      const mix = st.values[this.blendKey] ?? (i === undefined ? 0 : lay.init[i]);
      this.blend.setValue(1 - mix);
    }
    GESTURES.forEach((g, i) => this.gestKnobs[i].setValue(l.depth[g.key]));
    const beat = l.kind === 'beat';
    this.followKnob.el.hidden = !beat;
    this.gestTag.hidden = beat;
    this.followKnob.setValue(l.follow);
  }

  // ---- SYNTH

  private buildSynth(): void {
    this.tab = new MainSynthTab(this.pages.synth, {
      app: this.app,
      layer: () => this.lay,
      section: () => this.sec,
      onParam: (key, norm, phase) => this.tryLock(key, norm, phase),
      onStatus: (m) => this.status(m),
    });
  }

  // ---- TUNE

  private buildTune(): void {
    const page = this.pages.tune;
    const knobs = [
      this.knob('tune.snap', { size: 'std', label: 'SNAP', value: 0, defaultValue: 0, ariaLabel: 'Pitch snap', format: pctText, onInput: (n) => this.tuneMove({ snap: n }, false), onCommit: (n) => this.tuneMove({ snap: n }, true) }),
      this.knob('tune.speedMs', { size: 'std', label: 'SPEED', value: 0, defaultValue: 0, ariaLabel: 'Snap speed', format: (n) => `${Math.round(n * 250)} ms`, onInput: (n) => this.tuneMove({ speedMs: Math.round(n * 250) }, false), onCommit: (n) => this.tuneMove({ speedMs: Math.round(n * 250) }, true) }),
      this.knob('tune.vibrato', { size: 'std', label: 'VIBRATO', value: 0, defaultValue: 0, ariaLabel: 'Vibrato', format: (n) => `${Math.round(n * 200)}%`, onInput: (n) => this.tuneMove({ vibrato: n * 2 }, false), onCommit: (n) => this.tuneMove({ vibrato: n * 2 }, true) }),
      this.knob('tune.levelOut', { size: 'std', label: 'LEVEL', value: 0, defaultValue: 0, ariaLabel: 'Tune level', format: pctText, onInput: (n) => this.tuneMove({ levelOut: n }, false), onCommit: (n) => this.tuneMove({ levelOut: n }, true) }),
    ];
    const grid = h('div', 'ms-grid4');
    grid.style.gridTemplateColumns = 'repeat(2,minmax(0,1fr))';
    grid.append(...knobs.map((k) => k.el));

    const slideRow = h('div', 'seg-mini', undefined, { role: 'group', 'aria-label': 'How pitch moves between notes' });
    const slides = (['GLIDE', 'GLISS', 'JUMP'] as const).map((label, i) => {
      const b = h('button', '', label, { type: 'button', title: ['Slide smoothly', 'Slide through the scale steps', 'Jump straight to the next note'][i] });
      b.addEventListener('click', () => this.tuneMove({ slides: i as 0 | 1 | 2 }, true));
      slideRow.append(b);
      return b;
    });
    const oct = h('span', 'ms-bead', '0');
    const octRow = h('div', 'ms-rrow');
    octRow.append(h('span', 'ms-note', 'OCTAVE'), hwButton('−', 'Down an octave', () => this.octave(-1)), oct, hwButton('+', 'Up an octave', () => this.octave(1)));
    const root = h('select', 'hw-input', undefined, { 'aria-label': 'Root note' });
    NOTE_NAMES.forEach((n, i) => root.append(new Option(n, String(i))));
    root.addEventListener('change', () => this.tuneMove({ root: Number(root.value) }, true));
    const scale = h('select', 'hw-input', undefined, { 'aria-label': 'Scale' });
    SCALES.forEach((n, i) => scale.append(new Option(n.toUpperCase(), String(i))));
    scale.addEventListener('change', () => this.tuneMove({ scale: Number(scale.value) }, true));
    const rs = h('div', 'ms-rrow');
    rs.append(this.field('ROOT', root), this.field('SCALE', scale));
    rs.style.display = 'grid';
    rs.style.gridTemplateColumns = '1fr 2fr';
    const fill = hwButton('FILL FROM TAKE', 'Set root, scale and the reference from this layer\'s take', () => this.fillTune(), 'hw-btn sm cyan-on');
    const note = h('span', 'ms-note');
    page.append(grid, slideRow, octRow, rs, fill, note);
    this.tune = { knobs, slides, oct, root, scale, fill, note };
  }

  private pushTune(l: Layer, patch: Partial<Tune>): void {
    const host = this.app.host;
    const i = this.layerIndex(l);
    if (!host || i < 0) return;
    const t = { ...l.tune, ...patch };
    host.setTune(i, TUNE_SNAP, t.snap);
    host.setTune(i, TUNE_SPEED, t.speedMs);
    host.setTune(i, TUNE_SLIDES, t.slides);
    host.setTune(i, TUNE_VIBRATO, t.vibrato);
    host.setTune(i, TUNE_ROOT, t.root);
    host.setTune(i, TUNE_SCALE, t.scale);
    host.setTune(i, TUNE_REF_CENTS, t.refCents);
    host.setTune(i, TUNE_OCTAVE, t.octave);
  }

  private tuneMove(tune: Partial<Tune>, commit: boolean, _field: number | null = null): void {
    const l = this.lay;
    if (!l) return;
    this.pushTune(l, tune);
    if (commit) this.exec('setLayer', { id: l.id, tune });
  }

  private octave(d: number): void {
    const l = this.lay;
    if (!l) return;
    const octave = l.tune.octave + d;
    if (octave < -4 || octave > 4) return;
    this.tuneMove({ octave }, true);
  }

  private fillTune(): void {
    const s = this.sec, l = this.lay;
    const id = s && l ? s.clips[l.id]?.take : '';
    const take = id ? this.app.doc.takes[id] : undefined;
    if (!l || !take) { this.app.fail('This layer has no take to fill Tune from.'); return; }
    this.tuneMove(tuneFromTake(take), true);
  }

  private renderTune(l: Layer): void {
    const t = l.tune;
    const beat = l.kind === 'beat';
    const vals = [t.snap, t.speedMs / 250, t.vibrato / 2, t.levelOut];
    this.tune.knobs.forEach((k, i) => { k.setValue(vals[i]); k.el.style.opacity = beat ? '0.4' : ''; });
    this.tune.slides.forEach((b, i) => { b.classList.toggle('on', t.slides === i); b.setAttribute('aria-pressed', String(t.slides === i)); b.disabled = beat; });
    setText(this.tune.oct, `${t.octave > 0 ? '+' : ''}${t.octave}`);
    if (document.activeElement !== this.tune.root) this.tune.root.value = String(t.root);
    if (document.activeElement !== this.tune.scale) this.tune.scale.value = String(Math.min(this.tune.scale.options.length - 1, t.scale));
    this.tune.root.disabled = beat;
    this.tune.scale.disabled = beat;
    const s = this.sec;
    const take = s?.clips[l.id]?.take;
    this.tune.fill.disabled = !take || beat;
    setTitle(this.tune.fill, take ? 'Set root, scale and the reference from this layer\'s take' : 'Capture or import a take on this layer first');
    setText(this.tune.note, beat ? 'Tune is for melody and texture layers.' : '');
  }

  // ---- INFL

  private buildInfl(): void {
    const page = this.pages.infl;
    const hold = (b: HTMLButtonElement, start: () => void, end: () => void): void => {
      let down = false;
      const up = (): void => { if (down) { down = false; b.classList.remove('rec-on'); end(); } };
      b.addEventListener('pointerdown', (e) => { if (e.button !== 0 && e.pointerType === 'mouse') return; down = true; b.classList.add('rec-on'); try { b.setPointerCapture(e.pointerId); } catch { /* synthetic */ } start(); });
      b.addEventListener('pointerup', up);
      b.addEventListener('pointercancel', up);
      b.addEventListener('lostpointercapture', up);
      b.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat && !down) { e.preventDefault(); down = true; b.classList.add('rec-on'); start(); } });
      b.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') up(); });
    };
    const act = (a: Parameters<NonNullable<MainSideDeps['onInfluenceAction']>>[0], p?: unknown): void => this.deps.onInfluenceAction?.(a, p);
    const listen = h('button', 'hw-btn sm ms-big', '◉ LISTEN (HOLD)', { type: 'button', title: 'Hold and make the sound you want this layer to move toward' });
    hold(listen, () => act('listenStart'), () => act('listenStop'));
    const fileIn = h('input', '', undefined, { type: 'file', accept: 'audio/*', hidden: '', 'aria-label': 'Influence from an audio file' });
    fileIn.addEventListener('change', () => { const f = fileIn.files?.[0]; fileIn.value = ''; if (f) act('file', f); });
    const file = hwButton('FILE', 'Match a sound from an audio file', () => fileIn.click());
    const saved = hwButton('SAVED ▾', 'Match a saved source', () => act('useSaved'));
    const row1 = h('div', 'ms-rrow');
    row1.append(listen, file, saved, fileIn);
    const status = h('div', 'ms-note', 'No Influence yet.', { role: 'status' });
    const aspects = ASPECTS.map((a) => {
      const b = hwButton(a.label, `${a.label.toLowerCase()} aspect of the match`, () => this.toggleAspect(a.bit));
      return b;
    });
    const chips = h('div', 'ms-aspects');
    chips.append(...aspects);
    const amount = this.knob('influence.amount', {
      size: 'hero', label: 'AMOUNT', value: 0, defaultValue: 0, ariaLabel: 'How far the sound moves toward the match', format: pctText,
      onInput: (v) => { const l = this.lay; const i = l ? this.layerIndex(l) : -1; if (i >= 0) this.app.host?.setLayer(i, LAYER_INFLUENCE_AMOUNT, v); },
      onCommit: (v) => { const l = this.lay; if (l) this.exec('setInfluenceAmount', { layer: l.id, state: this.app.ui.editState(l).id, amount: v }); },
    });
    const knobRow = h('div', 'ms-rrow');
    knobRow.style.justifyContent = 'center';
    const use = hwButton('USE SOUND', 'Play the source sound itself through the grain cloud', () => this.toggleUseSound());
    knobRow.append(amount.el, use);
    const commit = hwButton('COMMIT', 'Write the current blend into this state', () => {
      const l = this.lay;
      if (l?.influence && this.exec('commitInfluence', { layer: l.id, state: this.app.ui.editState(l).id })) act('commit');
    }, 'hw-btn sm on');
    const clear = hwButton('CLEAR', 'Remove the Influence match', () => { const l = this.lay; if (l && this.exec('setInfluence', { layer: l.id, influence: null })) act('clear'); });
    const play = hwButton('PLAY SRC', 'Play the source sound', () => act('playSource'));
    const holdNote = h('button', 'hw-btn sm', 'HOLD NOTE', { type: 'button', title: 'Hold to sound a note through the match' });
    hold(holdNote, () => act('holdStart'), () => act('holdStop'));
    const row3 = h('div', 'ms-rrow');
    row3.style.flexWrap = 'wrap';
    row3.append(commit, clear, play, holdNote);
    page.append(row1, status, chips, knobRow, row3);
    this.infl = { status, listen, aspects, amount, use, commit, clear, play, hold: holdNote, saved, file };
  }

  private toggleAspect(bit: number): void {
    const l = this.lay;
    if (!l?.influence) return;
    this.exec('setInfluenceMask', { layer: l.id, mask: l.influence.mask ^ bit });
  }

  private toggleUseSound(): void {
    const l = this.lay;
    const infl = l?.influence;
    if (!l || !infl) return;
    if (!infl.useSound && !infl.grain) { this.status('This match has no steady region to play. Match from a file first.'); return; }
    const next: Influence = { ...infl, useSound: !infl.useSound };
    this.exec('setInfluence', { layer: l.id, influence: next });
  }

  private renderInfl(l: Layer, st: State): void {
    const e = this.infl;
    const infl = l.influence;
    setText(e.status, infl ? `${infl.sourceName} · ${Math.round(st.influenceAmount * 100)}% toward it` : 'No Influence yet.');
    e.amount.setValue(st.influenceAmount);
    e.aspects.forEach((b, i) => {
      const on = !!infl && (infl.mask & ASPECTS[i].bit) !== 0;
      setPressed(b, on);
      b.disabled = !infl;
      b.textContent = `${on ? '◆' : '◇'} ${ASPECTS[i].label}`;
    });
    setPressed(e.use, !!infl?.useSound);
    e.use.disabled = !infl;
    e.commit.disabled = !infl;
    e.clear.disabled = !infl;
    setTitle(e.commit, infl ? 'Write the current blend into this state' : 'Match a sound from a file, Saved, or Listen first');
    setTitle(e.clear, infl ? 'Remove the Influence match from this layer' : 'No Influence match to clear');
    const wired = !!this.deps.onInfluenceAction;
    for (const b of [e.listen, e.play, e.hold, e.saved, e.file]) b.disabled = !wired;
    e.play.disabled = !wired || !infl;
  }

  // ---- KIT

  private buildKit(): void {
    const page = this.pages.kit;
    const pads = Array.from({ length: KIT_SLOTS }, (_, i) => {
      const b = h('button', 'state-pad', undefined, { type: 'button', 'aria-pressed': 'false' });
      b.append(h('span', '', String(i + 1)), h('span', '', (SLOT_NAMES[i] ?? '').toUpperCase()));
      b.addEventListener('click', () => this.setKitSlot(i));
      return b;
    });
    const padBox = h('div', 'ms-kitpads', undefined, { role: 'group', 'aria-label': 'Kit slots' });
    padBox.append(...pads);
    const pitch = this.knob('kit.pitch', {
      size: 'std', label: 'PITCH', value: 0.4, defaultValue: 0.4, ariaLabel: 'Pitch of the kit slot', format: (v) => centsToName(Math.round(v * MAX_CENTS)),
      onCommit: (v) => this.kitPitch(v),
    });
    const act = (a: 'file' | 'record' | 'hear' | 'teachStart' | 'teachStop', f?: File): void => this.deps.onKitAction?.(a, this.kitSlot, f);
    const fileIn = h('input', '', undefined, { type: 'file', accept: 'audio/*', hidden: '', 'aria-label': 'Kit slot sound from an audio file' });
    fileIn.addEventListener('change', () => { const f = fileIn.files?.[0]; fileIn.value = ''; if (f) act('file', f); });
    const rec = hwButton('REC HIT', 'Record one hit for this slot', () => act('record'), 'hw-btn sm rec-on');
    const file = hwButton('FILE', 'Set this slot from an audio file', () => fileIn.click());
    const hear = hwButton('HEAR', 'Hear this slot', () => act('hear'));
    const teach = h('button', 'hw-btn sm cyan-on', 'TEACH (HOLD)', { type: 'button', title: 'Hold and repeat one sound to teach this slot' });
    let down = false;
    const up = (): void => { if (down) { down = false; teach.classList.remove('rec-on'); act('teachStop'); } };
    teach.addEventListener('pointerdown', (e) => { if (e.button !== 0 && e.pointerType === 'mouse') return; down = true; try { teach.setPointerCapture(e.pointerId); } catch { /* synthetic */ } act('teachStart'); });
    teach.addEventListener('pointerup', up);
    teach.addEventListener('pointercancel', up);
    teach.addEventListener('lostpointercapture', up);
    const row = h('div', 'ms-rrow');
    row.style.flexWrap = 'wrap';
    row.append(rec, file, hear, teach, fileIn);
    const note = h('div', 'ms-note');
    const pr = h('div', 'ms-rrow');
    pr.style.justifyContent = 'center';
    pr.append(pitch.el);
    page.append(padBox, pr, row, note);
    this.kit = { pads, pitch, note, btns: [rec, file, hear, teach] };
  }

  private kitPitch(v: number): void {
    const l = this.lay, st = this.edit;
    if (!l || !st || l.kind !== 'beat') return;
    const cents = Math.round(v * MAX_CENTS);
    this.exec('setKitSlot', { layer: l.id, slot: this.kitSlot, params: vocabFromValues(l.kind, st.values, this.kitSlot + 1), cents });
  }

  private renderKit(l: Layer): void {
    const beat = l.kind === 'beat';
    this.kit.pads.forEach((b, i) => {
      const c = l.kit[i]?.cents;
      const on = i === this.kitSlot;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
      b.disabled = !beat;
      setTitle(b, `Kit slot ${i + 1}, ${SLOT_NAMES[i] ?? ''}${c != null ? `, pitch ${centsToName(c)}` : ''}`);
    });
    const c = l.kit[this.kitSlot]?.cents ?? DEFAULT_NOTE_CENTS;
    this.kit.pitch.setValue(c / MAX_CENTS);
    this.kit.pitch.el.style.opacity = beat ? '' : '0.4';
    const wired = !!this.deps.onKitAction;
    for (const b of this.kit.btns) b.disabled = !beat || !wired;
    setText(this.kit.note, beat ? '' : 'The kit is for beat layers.');
  }

  // ---------------------------------------------------------------------------------------
  // public API
  // ---------------------------------------------------------------------------------------

  private queued = false;
  private dead = false;
  private schedule(): void {
    if (this.queued || this.dead) return;
    this.queued = true;
    queueMicrotask(() => { this.queued = false; if (!this.dead) this.render(); });
  }

  /** Hide the Sound Console (Dual-Side Split) so the layers and the track get the whole pane. */
  setCompact(compact: boolean): void {
    if (compact === this.compact) return;
    this.compact = compact;
    this.root.classList.toggle('ms-compact', compact);
    if (!compact) this.render();
  }

  /** Re-read the document into every bay. Cheap and idempotent; nothing it touches is rebuilt
   *  unless its content changed, so it is safe to call while a knob is being turned. */
  render(): void {
    const doc = this.app.doc;
    if (this.sec && this.selStep != null && this.selStep >= rowCount(this.sec)) this.selStep = null;
    this.renderLeft();
    this.renderBank();
    if (this.popOpen) this.renderPop();
    this.renderBezel();
    this.renderSteps();
    this.renderModePane();
    void doc;
    if (this.compact) return;
    const l = this.lay, st = this.edit;
    if (!l || !st) return;
    this.renderPresetAndStates();
    // SYNTH's kit slot follows the KIT page and the pattern slot chips
    for (const t of SOUND_TABS) this.tabBtns[SOUND_TABS.indexOf(t)].hidden = t.id === 'kit' && l.kind !== 'beat';
    if (this.soundTab === 'kit' && l.kind !== 'beat') { this.soundTab = 'macros'; this.paintTab(); }
    if (l.kind !== 'beat') this.kitSlot = 0;
    else if (this.tab.kitSlot !== this.kitSlot && this.soundTab !== 'synth') this.tab.setSlot(this.kitSlot);
    switch (this.soundTab) {
      case 'macros': this.renderMacros(l, st); break;
      case 'synth': this.tab.render(); break;
      case 'tune': this.renderTune(l); break;
      case 'infl': this.renderInfl(l, st); break;
      case 'kit': this.renderKit(l); break;
    }
  }

  /** 60 fps, imperative: layer LED meters, the playhead step key, live knob dots and the spectral
   *  display. Changes attributes only. */
  frame(m: Float32Array | null): void {
    if (!m) return;
    const doc = this.app.doc;
    this.slotEls.forEach((s, i) => {
      if (!doc.layers[i]) return;
      const level = peakToLed(m[M_LAYER_PEAK + i]);
      const pct = Math.round(level * 20) * 5;
      if (pct !== s.lastPct) {
        s.lastPct = pct;
        s.fill.style.width = `${pct}%`;
        s.meter.classList.toggle('hot', level >= 0.98);
        s.meter.setAttribute('aria-valuenow', (pct / 100).toFixed(2));
      }
      const v = Math.round(m[M_LAYER_VOICES + i] ?? 0);
      if (v !== s.lastVoices) {
        s.lastVoices = v;
        s.meter.title = v ? `${v} voice${v === 1 ? '' : 's'} sounding` : '';
      }
    });

    // playhead
    const sec = this.sec;
    let key = -1;
    if (sec && m[M_PLAYING] === 1 && doc.sections[Math.round(m[M_SECTION])]?.id === sec.id) {
      key = playheadKey(playRow(sec, writtenAt(doc, sec, m[M_SECTION_POS])), this.stepPage);
    }
    if (key !== this.lastPlayKey) {
      if (this.lastPlayKey >= 0) this.keyBtns[this.lastPlayKey]?.classList.remove('playhead');
      if (key >= 0) this.keyBtns[key]?.classList.add('playhead');
      this.lastPlayKey = key;
    }

    if (this.compact) return;
    if (this.soundTab === 'macros') {
      this.macroKnobs.forEach((k, i) => {
        const live = m[M_MACRO_LIVE + i];
        k.setLiveValue(Number.isFinite(live) && Math.abs(live - k.value) > 0.004 ? live : null);
      });
      const bands = new Array<number>(16);
      for (let i = 0; i < 16; i++) { const db = m[M_VOWEL + i]; bands[i] = clamp01(((Number.isFinite(db) ? db : -30) + 30) / 60); }
      this.spec.update(bands);
    } else if (this.soundTab === 'synth') this.tab.frame(m);
  }

  /** Light the knob for a control id (macro1..8, macro.bright, layer.level, layer.pan, width,
   *  input.mix, gest.loud, tune.snap, influence.amount, or any value key of the patch), switching
   *  to the page that has it. For The Worm's "show me" and keyboard patching. */
  highlightControl(targetId: string): void {
    const id = targetId.trim();
    let knob: HardwareKnob | null = null;
    const show = (t: SoundTab): void => { this.soundTab = t; this.paintTab(); };
    const macro = /^macro([1-8])$/.exec(id) ?? /^macros?\.(\w+)$/.exec(id);
    if (macro) {
      const k = /^\d$/.test(macro[1]) ? Number(macro[1]) - 1 : MACRO_NAMES.indexOf(macro[1].toLowerCase());
      if (k >= 0 && k < N_MACROS) { show('macros'); knob = this.macroKnobs[k]; }
    } else if (id === 'layer.level' || id === 'layer.pan' || id === 'width') knob = this.knobs.get(id) ?? null;
    else if (id === 'input.mix' || /^input\d*\.mix$/.test(id)) { show('macros'); knob = this.blend; }
    else if (/^(gest|depth)\.\w+$/.test(id)) { show('macros'); knob = this.knobs.get(`gest.${id.split('.')[1]}`) ?? null; }
    else if (/^tune\./.test(id)) { show('tune'); knob = this.knobs.get(id) ?? null; }
    else if (id === 'influence.amount') { show('infl'); knob = this.infl.amount; }
    else if (id === 'kit.pitch') { show('kit'); knob = this.kit.pitch; }
    else {
      show('synth');
      this.render();
      if (this.tab.highlight(id)) return;
    }
    this.render();
    if (!knob) return;
    this.hlKnob?.setHighlighted(false);
    knob.setHighlighted(true);
    this.hlKnob = knob;
    if (this.hlTimer) clearTimeout(this.hlTimer);
    this.hlTimer = setTimeout(() => { knob?.setHighlighted(false); if (this.hlKnob === knob) this.hlKnob = null; this.hlTimer = null; }, 2600);
  }

  destroy(): void {
    this.dead = true;
    if (this.hlTimer) clearTimeout(this.hlTimer);
    for (const fn of this.cleanups.splice(0)) fn();
    this.tab.destroy();
    for (const k of this.knobs.values()) k.destroy();
    this.knobs.clear();
    this.root.remove();
  }
}

