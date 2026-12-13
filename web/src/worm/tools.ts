// The Worm's tools (docs/ui-v2/04-the-worm-agent.md §4) and its staged transaction executor
// (docs/ui-v2/05-critique-and-revisions.md P0.3).
//
// Store.batch() is synchronous and cannot stay open across streamed model rounds, so every write
// tool runs the pure commands (project/commands.ts) against a private working copy of the project
// (a Stage), checks that every changed patch still compiles (patchBlob), and records the command.
// store.doc is never touched while the model works. commitStage then checks that nobody edited the
// project meanwhile and replays the recorded commands inside ONE store.batch, so the whole turn is
// one undo step; undoReceipt undoes it only while it is still the newest undo step.
//
// Commands that make fresh ids (a new layer, section, state) call newId, which reads
// crypto.randomUUID. The stage records the ids each command made and hands the same ids back, in
// the same order, during the replay, so later staged ops that name them still find them.

import { ALL_DESCS, MODULE_TYPES } from '../gen/modules';
import { MACRO_NAMES } from '../gen/params';
import { commands, newId, type CommandArgs, type CommandName, type LayerFields, type SectionFields } from '../project/commands';
import { quantizeFlex } from '../project/flex';
import type { Group } from '../project/history';
import { metersOf } from '../project/meter';
import { applyOps, type Op } from '../project/patch';
import type { Store } from '../project/store';
import { INSTRUMENTS, KIT_SLOTS, LANE_FIXED, LANE_SHAPES, MORPH_SHAPES, PPQ } from '../project/types';
import type { CaptureMode, Flex, HitShape, LanePoint, Layer, MorphShape, PerfTarget, Project, Section, State, Tune } from '../project/types';
import { demoPresets } from '../presets/demo-presets';
import { factoryPresets, type PresetFile } from '../presets/presets';
import { vocabFromValues } from '../synth/classic';
import { CAPS, LAYER_SOURCES, VOICE_SOURCES, layoutOf, patchBlob, type ChannelFxType, type Port, type VoiceModuleType } from '../synth/patch';
import { SHAPER_FIELDS, amountKey, amountNorm, findRoute, type RouteFields, type Scope } from '../synth/routes';
import { toNorm, toReal } from '../synth/values';
import { centsToName, clipLines, describeLayer, fmt, fmtReal, untrusted, voiceInfo } from './context';
import { searchManual } from './manual';
import type { AuditionNote, AuditionRequest, ChangeReceipt, SessionHook, StagedOp, StagedPlan, ToolResult, WormMode, WormSide, WormUiState } from './types';
import { WORM_SIDES } from './types';

function fail(msg: string): never { throw new RangeError(msg); }

// =====================================================================================
// Staged transactions
// =====================================================================================

/** What The Worm hands `SessionHook.auditionNotes`: the request plus the document to sound. With
 *  staged changes that is the staged document, which the host must load (waking the engine first if
 *  need be) and in which it finds the layer; without, the project. A host may return false when it
 *  cannot play the request (the layer is in neither document): the audition tool then says so
 *  instead of claiming it played. */
export interface WormAuditionRequest extends AuditionRequest {
  doc?: Project;
}

/** A staged transaction in progress. */
export interface Stage {
  baseDoc: Project;
  workingDoc: Project;
  baseHistoryLen: number;
  ops: StagedOp[];
}

/** The store's undo depth (the history keeps its groups in a JSON-serializable stack). */
export const undoDepth = (store: Store): number => store.history.toJSON().undo.length;

/** Begin a stage on the store's current document. */
export function createStage(store: Store): Stage {
  return { baseDoc: store.doc, workingDoc: store.doc, baseHistoryLen: undoDepth(store), ops: [] };
}

/** The project changed under a staged plan: the user edited it while the Worm was working. */
export class WormConflictError extends Error {
  constructor(message = 'The project changed while The Worm was working (an edit was made mid-turn). Nothing was applied: run the request again to rebuild the plan on the current project.') {
    super(message);
    this.name = 'WormConflictError';
  }
}

type Uuid = () => string;

/** A v4 UUID without crypto.randomUUID (an http:// page that is not localhost has no randomUUID). */
function fallbackUuid(c: { getRandomValues?: (a: Uint8Array) => Uint8Array } | undefined): string {
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Run `fn` while crypto.randomUUID records the ids it hands out, or hands back recorded ones.
 *  newId (project/commands.ts) reads crypto.randomUUID when there is one and otherwise makes an id
 *  from the clock and Math.random, which a replay could never reproduce. So when the page has no
 *  randomUUID (or no crypto at all) one is lent for the call, and recording and replay still pair
 *  up. Only when not even that can be installed does `fn` run bare: then a replay would make fresh
 *  ids, so a stage that recorded none is the only safe case and replay of recorded ids refuses. */
function withUuids<T>(fn: () => T, how: { record: string[] } | { replay: string[] }): T {
  const g = globalThis as { crypto?: { randomUUID?: Uuid; getRandomValues?: (a: Uint8Array) => Uint8Array } };
  let c = g.crypto;
  let lentCrypto = false;
  if (!c) {
    try {
      Object.defineProperty(g, 'crypto', { value: {}, configurable: true, writable: true });
      c = g.crypto;
      lentCrypto = true;
    } catch { /* fall through */ }
  }
  const unpatched = (): T => {
    if ('replay' in how && how.replay.length) fail('The Worm cannot replay the ids it staged in this browser (no crypto). Nothing was applied.');
    return fn();
  };
  if (!c) return unpatched();
  const cc = c;
  const original: Uuid = typeof cc.randomUUID === 'function' ? cc.randomUUID.bind(cc) : () => fallbackUuid(cc);
  const own = Object.getOwnPropertyDescriptor(cc, 'randomUUID');
  let k = 0;
  const patched: Uuid = 'record' in how
    ? () => { const u = original(); how.record.push(u); return u; }
    : () => (k < how.replay.length ? how.replay[k++] : original());
  try {
    Object.defineProperty(cc, 'randomUUID', { value: patched, configurable: true, writable: true });
  } catch {
    if (lentCrypto) delete (g as { crypto?: unknown }).crypto;
    return unpatched();
  }
  try {
    return fn();
  } finally {
    if (own) Object.defineProperty(cc, 'randomUUID', own);
    else delete (cc as { randomUUID?: Uuid }).randomUUID;
    if (lentCrypto) delete (g as { crypto?: unknown }).crypto;
  }
}

/** Every layer whose patch changed between two documents still compiles. */
function checkPatches(before: Project, after: Project): void {
  for (const l of after.layers) {
    const old = before.layers.find((x) => x.id === l.id);
    if (old && old.patch === l.patch) continue;
    try {
      patchBlob(l.patch, 0);
    } catch (e) {
      fail(`layer ${untrusted(l.name)}: the patch would not compile (${e instanceof Error ? e.message.replace(/^patch: /, '') : String(e)})`);
    }
  }
}

/** One tool call's commands, applied atomically to the stage when the whole call succeeds. */
export class Tx {
  doc: Project;
  readonly ops: StagedOp[] = [];
  constructor(start: Project) { this.doc = start; }

  /** Run a command on the working copy. False when it changed nothing. Throws on bad arguments. */
  run<K extends CommandName>(cmd: K, args: CommandArgs<K>, summary: string): boolean {
    const make = commands[cmd] as (d: Project, a: unknown) => Op[];
    const ids: string[] = [];
    const o = withUuids(() => make(this.doc, args), { record: ids });
    const r = applyOps(this.doc, o);
    if (r.doc === this.doc) return false;
    checkPatches(this.doc, r.doc);
    this.doc = r.doc;
    this.ops.push({ cmd, args, summary, ...(ids.length ? { ids } : {}) });
    return true;
  }
}

/** Run one command into a stage (all or nothing). */
export function stageRun<K extends CommandName>(stage: Stage, cmd: K, args: CommandArgs<K>, summary: string = cmd): boolean {
  const tx = new Tx(stage.workingDoc);
  const changed = tx.run(cmd, args, summary);
  applyTx(stage, tx);
  return changed;
}

function applyTx(stage: Stage, tx: Tx): void {
  stage.workingDoc = tx.doc;
  stage.ops.push(...tx.ops);
}

/** The selected layer's voice count in a document. */
function voicesOf(doc: Project, layerId: string): number {
  const l = doc.layers.find((x) => x.id === layerId);
  return l ? voiceInfo(l.patch).voices : 0;
}

/** A one-line summary of staged ops. */
export function summarizeOps(ops: StagedOp[]): string {
  if (!ops.length) return 'no changes';
  const head = ops[0].summary;
  return ops.length === 1 ? head : `${head} (+${ops.length - 1} more)`;
}

/** A snapshot of the stage as a plan for HEAR / A/B / APPLY. */
export function planOf(stage: Stage, layerId: string, summary = summarizeOps(stage.ops)): StagedPlan {
  return {
    baseDoc: stage.baseDoc, workingDoc: stage.workingDoc, baseHistoryLen: stage.baseHistoryLen, ops: stage.ops.slice(), summary,
    voiceDelta: { before: voicesOf(stage.baseDoc, layerId), after: voicesOf(stage.workingDoc, layerId) },
  };
}

/** The undo group each receipt made: a receipt undoes only while its own group is on top. */
const RECEIPT_GROUPS = new WeakMap<ChangeReceipt, Group>();

/** Commit a stage (or a plan) as ONE undo group named `label`. Throws WormConflictError if the
 *  project changed since the stage began. The stage then starts over on the new document. */
export function commitStage(store: Store, stage: Stage | StagedPlan, label: string): ChangeReceipt {
  if (!stage.ops.length) fail('The Worm has nothing staged to apply.');
  if (store.doc !== stage.baseDoc) throw new WormConflictError();
  const ids = stage.ops.flatMap((o) => o.ids ?? []);
  const ops = stage.ops.slice();
  const changed = withUuids(() => store.batch(label, (run) => {
    for (const op of ops) (run as (c: CommandName, a: unknown) => void)(op.cmd, op.args);
  }), { replay: ids });
  if (!changed) fail('The staged plan no longer changes anything.');
  const undo = store.history.toJSON().undo;
  const receipt: ChangeReceipt = {
    id: newId('rcpt'), summary: label, lines: ops.map((o) => o.summary), historyIndex: undo.length, undone: false, timestamp: Date.now(),
  };
  RECEIPT_GROUPS.set(receipt, undo[undo.length - 1]);
  if ('voiceDelta' in stage) return receipt;
  stage.baseDoc = stage.workingDoc = store.doc;
  stage.baseHistoryLen = undo.length;
  stage.ops = [];
  return receipt;
}

/** Where a receipt's undo group is now: `applied` (the newest undo step, so ↶ UNDO may take it),
 *  `buried` (applied, but newer edits sit on top), `undone` (on the redo stack: Ctrl+Z or ↶ UNDO
 *  took it, and Redo may bring it back) or `gone` (in neither stack: a new edit cleared the redo
 *  stack after it was undone, the history dropped it, or the project was swapped). */
export type ReceiptState = 'applied' | 'buried' | 'undone' | 'gone';

/** Read a receipt's state from the store's history (Undo → Redo → Undo keeps working), and keep
 *  `receipt.undone` in step with it. `gone` leaves `undone` as it was last seen. */
export function receiptState(store: Store, receipt: ChangeReceipt): ReceiptState {
  const { undo, redo } = store.history.toJSON();
  const group = RECEIPT_GROUPS.get(receipt);
  let state: ReceiptState;
  if (group) {
    state = undo[undo.length - 1] === group ? 'applied' : undo.includes(group) ? 'buried' : redo.includes(group) ? 'undone' : 'gone';
  } else {
    // A receipt from elsewhere (no group recorded): judge by depth and name.
    const top = undo[undo.length - 1];
    state = undo.length === receipt.historyIndex && top?.name === receipt.summary ? 'applied'
      : undo.length > receipt.historyIndex ? 'buried'
      : redo[redo.length - 1]?.name === receipt.summary ? 'undone' : 'gone';
  }
  if (state === 'applied' || state === 'buried') receipt.undone = false;
  else if (state === 'undone') receipt.undone = true;
  return state;
}

/** Undo a receipt's change, only while it is still the newest undo step (never a newer edit). */
export function undoReceipt(store: Store, receipt: ChangeReceipt): { ok: boolean; message: string } {
  const state = receiptState(store, receipt);
  if (state === 'undone' || (state === 'gone' && receipt.undone)) return { ok: false, message: `"${receipt.summary}" was already undone.` };
  if (state === 'gone') return { ok: false, message: `"${receipt.summary}" is no longer in the undo history, so it cannot be undone by itself.` };
  if (state === 'buried') {
    return { ok: false, message: `Cannot undo "${receipt.summary}" by itself: newer edits were made after it. Undo those first (Ctrl+Z), or ask The Worm for a new change.` };
  }
  store.undo();
  receipt.undone = true;
  return { ok: true, message: `Undid "${receipt.summary}".` };
}

// =====================================================================================
// The session
// =====================================================================================

export interface WormSessionOptions {
  mode: WormMode;
  ui: WormUiState;
  hook?: SessionHook;
  /** The user's saved presets (factory presets are always available). */
  userPresets?: () => PresetFile[];
}

/** One Worm turn's tool executor: a stage over the store plus the UI defaults and session hooks. */
export class WormSession {
  readonly store: Store;
  stage: Stage;
  mode: WormMode;
  ui: WormUiState;
  hook: SessionHook;
  userPresets: () => PresetFile[];

  constructor(store: Store, opts: WormSessionOptions) {
    this.store = store;
    this.stage = createStage(store);
    this.mode = opts.mode;
    this.ui = { ...opts.ui, activeSides: [...opts.ui.activeSides] };
    this.hook = opts.hook ?? {};
    this.userPresets = opts.userPresets ?? (() => []);
  }

  /** The working document: the project as the staged ops leave it. */
  get doc(): Project { return this.stage.workingDoc; }
  get hasChanges(): boolean { return this.stage.ops.length > 0; }

  execute(name: string, args: unknown): ToolResult { return executeToolCall(this, name, args); }

  plan(summary?: string): StagedPlan | null {
    return this.hasChanges ? planOf(this.stage, this.ui.layerId, summary) : null;
  }

  commit(label = `The Worm: ${summarizeOps(this.stage.ops)}`): ChangeReceipt {
    return commitStage(this.store, this.stage, label);
  }

  /** Drop everything staged and start over on the store's current document. */
  discard(): void { this.stage = createStage(this.store); }
}

// =====================================================================================
// Resolving names, keys, notes and times
// =====================================================================================

type Args = Record<string, unknown>;

const isObj = (x: unknown): x is Args => typeof x === 'object' && x !== null && !Array.isArray(x);
const num = (v: unknown, what: string): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : fail(`${what} must be a number`));
const optNum = (v: unknown, what: string): number | undefined => (v === undefined || v === null ? undefined : num(v, what));
const text = (v: unknown, what: string): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : fail(`${what} must be a string`));
const list = <T = unknown>(v: unknown, what: string): T[] => (Array.isArray(v) ? (v as T[]) : v === undefined || v === null ? [] : fail(`${what} must be a list`));
const lower = (s: string) => s.trim().toLowerCase();

function findLayer(doc: Project, ui: WormUiState, ref: unknown): Layer {
  if (ref === undefined || ref === null || ref === '') {
    return doc.layers.find((l) => l.id === ui.layerId) ?? doc.layers[0] ?? fail('the project has no layers');
  }
  const s = String(ref);
  return doc.layers.find((l) => l.id === s) ?? doc.layers.find((l) => lower(l.name) === lower(s))
    ?? (/^\d+$/.test(s) ? doc.layers[Number(s)] : undefined)
    ?? fail(`unknown layer ${untrusted(s)}. Layers: ${doc.layers.map((l) => `${l.id} ${untrusted(l.name)}`).join(', ')}`);
}

function findSection(doc: Project, ui: WormUiState, ref: unknown): Section {
  if (ref === undefined || ref === null || ref === '') {
    return doc.sections.find((x) => x.id === ui.sectionId) ?? doc.sections[0] ?? fail('the project has no sections');
  }
  const s = String(ref);
  return doc.sections.find((x) => x.id === s) ?? doc.sections.find((x) => lower(x.name) === lower(s))
    ?? fail(`unknown section ${untrusted(s)}. Sections: ${doc.sections.map((x) => `${x.id} ${untrusted(x.name)}`).join(', ')}`);
}

function findState(layer: Layer, ui: WormUiState, ref: unknown): State {
  if (ref === undefined || ref === null || ref === '') return layer.states.find((x) => x.id === ui.editStateId) ?? layer.states[0];
  const s = String(ref);
  return layer.states.find((x) => x.id === s) ?? layer.states.find((x) => lower(x.name) === lower(s))
    ?? (/^\d+$/.test(s) ? layer.states[Number(s)] : undefined)
    ?? fail(`unknown state ${untrusted(s)} on layer ${untrusted(layer.name)}. States: ${layer.states.map((x) => `${x.id} ${untrusted(x.name)}`).join(', ')}`);
}

function slotOf(layer: Layer, v: unknown): number {
  if (v === undefined || v === null) return 0;
  const n = num(v, 'slot');
  if (!Number.isInteger(n) || n < 0 || n >= layer.patch.voices.length) {
    fail(layer.patch.voices.length > 1 ? 'slot must be a kit slot 0..3' : `layer ${untrusted(layer.name)} has one voice patch: slot 0`);
  }
  return n;
}

/** A full value key of the layer: `key` as given, or with the kit prefix of `slot`. */
function resolveKey(layer: Layer, key: string, slot?: number): { key: string; desc: number } {
  const lay = layoutOf(layer.patch);
  const tryKey = (k: string) => (lay.index.has(k) ? { key: k, desc: lay.descs[lay.index.get(k)!] } : null);
  const beat = layer.patch.voices.length > 1;
  const found = (beat && slot !== undefined && !/^k\d\./.test(key) ? tryKey(`k${slot + 1}.${key}`) : null) ?? tryKey(key);
  if (found) return found;
  if (beat && !/^k\d\./.test(key) && lay.index.has(`k1.${key}`)) fail(`${key} is per kit slot on beat layer ${untrusted(layer.name)}: write k1.${key} .. k4.${key} or pass slot`);
  const mod = key.replace(/^k\d\./, '').split('.')[0];
  const near = lay.keys.filter((k) => k.replace(/^k\d\./, '').startsWith(`${mod}.`)).slice(0, 12);
  return fail(`layer ${untrusted(layer.name)} has no value ${key}.${near.length ? ` Keys of ${mod}: ${near.join(', ')}` : ` Modules: ${layer.patch.voices.flatMap((v) => v.modules.map((m) => m.id)).join(', ')}`}`);
}

const UNIT_ALIASES: Record<string, string> = {
  ms: 'ms', s: 's', sec: 's', seconds: 's', hz: 'hz', khz: 'khz', db: 'db', st: 'st', semi: 'st', semitones: 'st',
  ct: 'ct', cent: 'ct', cents: 'ct', c: 'ct', oct: 'oct', octaves: 'oct', bits: 'bits', 'db/oct': 'db/oct', '1/s': '1/s', '%': '%',
};

/** A real value in `unit` converted to the descriptor's own unit. */
function convertUnit(real: number, unit: string | undefined, desc: number): number {
  if (!unit) return real;
  const d = ALL_DESCS[desc];
  const want = UNIT_ALIASES[lower(d.unit)] ?? lower(d.unit);
  const have = UNIT_ALIASES[lower(unit)] ?? lower(unit);
  if (have === want) return real;
  if (want === 's' && have === 'ms') return real / 1000;
  if (want === 'hz' && have === 'khz') return real * 1000;
  if (want === 'ct' && have === 'st') return real * 100;
  if (want === 'st' && have === 'ct') return real / 100;
  if (have === '%' && want === '') return real / 100;
  return fail(`${d.id} is in ${d.unit || 'plain numbers'}, not ${unit}`);
}

/** A tool value (normalized number, {norm}, or {real, unit?}) as a normalized 0..1 value. */
function normValue(v: unknown, desc: number, key: string): { norm: number; note?: string } {
  if (typeof v === 'number' || typeof v === 'string') {
    const n = num(v, key);
    if (n < 0 || n > 1) fail(`${key}: normalized values are 0..1 (got ${n}); for real units pass {"real": ${n}${ALL_DESCS[desc]?.unit ? `, "unit": "${ALL_DESCS[desc].unit}"` : ''}}`);
    return { norm: n };
  }
  if (isObj(v)) {
    if (v.norm !== undefined) return normValue(v.norm, desc, key);
    if (v.real !== undefined) {
      const d = ALL_DESCS[desc];
      const real = convertUnit(num(v.real, `${key}.real`), v.unit === undefined ? undefined : text(v.unit, 'unit'), desc);
      const lo = Math.min(d.min, d.max), hi = Math.max(d.min, d.max);
      const norm = toNorm(desc, real);
      return { norm, ...(real < lo || real > hi ? { note: `clamped to ${fmt(lo)}..${fmt(hi)} ${d.unit}` } : {}) };
    }
  }
  return fail(`${key}: give a normalized number 0..1 or {"real": number, "unit"?: string}`);
}

const NOTE_RE = /^([A-Ga-g])([#♯b♭]{0,2})(-?\d+)(?:([+-]\d+)c?)?$/;
const PITCH_CLASS: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

/** A pitch as cents above C0: a note name ("C4", "F#3", "Eb2", "A4+20c") or a number of cents. */
export function parsePitch(v: unknown): number {
  if (typeof v === 'number') return num(v, 'pitch');
  if (isObj(v)) {
    if (v.cents !== undefined) return num(v.cents, 'pitch cents');
    if (v.midi !== undefined) return (num(v.midi, 'pitch midi') - 12) * 100;
    if (v.note !== undefined) return parsePitch(v.note);
  }
  const s = text(v, 'pitch').trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = NOTE_RE.exec(s) ?? fail(`pitch ${JSON.stringify(s)} is not a note name like C4, F#3 or Eb2, nor cents`);
  let semis = PITCH_CLASS[m[1].toLowerCase()];
  for (const ch of m[2]) semis += ch === '#' || ch === '♯' ? 1 : -1;
  return (Number(m[3]) * 12 + semis) * 100 + (m[4] ? Number(m[4]) : 0);
}

/** A time in section units: beats (number or {beats}), {ticks} or {seconds}. Free sections are in
 *  seconds, so beats there go through the section's bpm. */
export function parseTime(v: unknown, s: Section, what: string): number {
  const beatUnits = (b: number) => (s.feel === 'grid' ? b * PPQ : (b * 60) / s.bpm);
  if (isObj(v)) {
    if (v.ticks !== undefined) { const t = num(v.ticks, `${what} ticks`); return s.feel === 'grid' ? t : ((t / PPQ) * 60) / s.bpm; }
    if (v.seconds !== undefined) { const t = num(v.seconds, `${what} seconds`); return s.feel === 'grid' ? (t * s.bpm * PPQ) / 60 : t; }
    if (v.beats !== undefined) return beatUnits(num(v.beats, `${what} beats`));
  }
  return beatUnits(num(v, `${what} (beats)`));
}

const parseShape = <T extends string>(v: unknown, allowed: readonly T[], def: T, what: string): T =>
  v === undefined || v === null ? def : (allowed as readonly string[]).includes(String(v)) ? (v as T) : fail(`${what} must be one of ${allowed.join(', ')}`);

const DEFAULT_SHAPE: HitShape = { attack: 0.004, burst: 0.4, cents: null, bend: 0, hold: 0.05, vowel: 0.4, tone: 0.6, endStop: 0, endClick: 0 };
const SLOT_NAMES = ['kick', 'snare', 'hat', 'open'];

function parseSlot(v: unknown): number {
  if (typeof v === 'string' && !/^\d+$/.test(v.trim())) {
    const i = SLOT_NAMES.indexOf(lower(v).replace(/s$/, '').replace('hihat', 'hat').replace('closed', 'hat'));
    return i >= 0 ? i : fail(`slot must be 0..3 or one of ${SLOT_NAMES.join(', ')}`);
  }
  const n = num(v, 'slot');
  return Number.isInteger(n) && n >= 0 && n < KIT_SLOTS ? n : fail('slot must be 0..3');
}

/** A macro index 0..7 from an index, "macro3", or a name ("bright"). */
function macroIndex(layer: Layer, ref: string): number {
  const s = lower(ref);
  if (/^[0-7]$/.test(s)) return Number(s);
  const m = /^macro([1-8])$/.exec(s);
  if (m) return Number(m[1]) - 1;
  const names = layer.patch.macroNames.length ? layer.patch.macroNames : MACRO_NAMES;
  const i = names.findIndex((n) => lower(n) === s);
  if (i >= 0) return i;
  const j = MACRO_NAMES.findIndex((n) => n === s);
  return j >= 0 ? j : fail(`unknown macro ${untrusted(ref)}. Macros: ${names.map((n, k) => `macro${k + 1} ${untrusted(n)}`).join(', ')}`);
}

function parseScope(layer: Layer, v: unknown, id: string): Scope {
  if (v === 'layer') return 'layer';
  if (v !== undefined && v !== null && v !== '') {
    const n = num(v, 'scope');
    if (!Number.isInteger(n) || n < 0 || n >= layer.patch.voices.length) fail(`scope must be "layer" or a voice patch 0..${layer.patch.voices.length - 1}`);
    return n;
  }
  const found: Scope[] = [];
  layer.patch.voices.forEach((vp, k) => { if (vp.routes.some((r) => r.id === id)) found.push(k); });
  if (layer.patch.routes.some((r) => r.id === id)) found.push('layer');
  if (!found.length) fail(`no route ${id} on layer ${untrusted(layer.name)}`);
  if (found.length > 1) fail(`route ${id} exists in several scopes (${found.join(', ')}); pass scope`);
  return found[0];
}

function shaperFields(v: unknown): RouteFields {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) fail('shaper must be an object');
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Args)) {
    if (!(SHAPER_FIELDS as readonly string[]).includes(k)) fail(`unknown shaper field ${k}; fields: ${SHAPER_FIELDS.join(', ')}`);
    out[k] = x;
  }
  return out as RouteFields;
}

const newModules = (before: Layer | undefined, after: Layer | undefined, slot: number): string[] => {
  const had = new Set(before?.patch.voices[slot]?.modules.map((m) => m.id) ?? []);
  return (after?.patch.voices[slot]?.modules ?? []).filter((m) => !had.has(m.id)).map((m) => m.id);
};

// =====================================================================================
// Tool registry
// =====================================================================================

interface Ctx {
  s: WormSession;
  tx: Tx;
  readonly doc: Project;
  readonly ui: WormUiState;
}

type Out = string | Args;

interface ToolDef {
  name: string;
  description: string;
  kind: 'read' | 'write' | 'session';
  parameters: Args;
  run(ctx: Ctx, a: Args): Out;
}

const S = { type: 'string' } as const;
const N = { type: 'number' } as const;
const B = { type: 'boolean' } as const;
const I = { type: 'integer' } as const;
const obj = (properties: Args, required: string[] = []): Args => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const arr = (items: Args): Args => ({ type: 'array', items });
const en = (values: readonly string[], description?: string): Args => ({ type: 'string', enum: values, ...(description ? { description } : {}) });
const d = (schema: Args, description: string): Args => ({ ...schema, description });

const LAYER = d(S, 'Layer id (or name/index). Default: the selected layer.');
const STATE = d(S, 'State id (or name). Default: the edited state.');
const SECTION = d(S, 'Section id (or name). Default: the selected section.');
const SLOT = d(I, 'Voice patch: kit slot 0..3 on beat layers, otherwise 0.');
const TIME = d({ oneOf: [N, obj({ beats: N, ticks: N, seconds: N })] }, 'Beats (1 = quarter note) as a number, or {ticks}|{seconds}|{beats}.');
const PITCH = d({ oneOf: [S, N, obj({ cents: N, midi: N })] }, 'Note name ("C4", "F#3", "Eb2") or cents above C0 (C4 = 4800).');
const VALUE = d({ oneOf: [N, obj({ real: N, unit: S, norm: N })] }, 'Normalized 0..1, or {"real": number, "unit"?: "Hz"|"kHz"|"ms"|"s"|"dB"|"st"|"ct"}.');

const write = (name: string, description: string, parameters: Args, run: ToolDef['run']): ToolDef => ({ name, description, kind: 'write', parameters, run });
const read = (name: string, description: string, parameters: Args, run: ToolDef['run']): ToolDef => ({ name, description, kind: 'read', parameters, run });
const session = (name: string, description: string, parameters: Args, run: ToolDef['run']): ToolDef => ({ name, description, kind: 'session', parameters, run });

function allPresets(s: WormSession): PresetFile[] {
  let user: PresetFile[] = [];
  try { user = s.userPresets(); } catch { user = []; }
  return [...demoPresets(), ...factoryPresets(), ...user];
}

function findPreset(s: WormSession, name: string): PresetFile {
  const all = allPresets(s);
  const n = lower(name);
  return all.find((p) => lower(p.name) === n) ?? all.find((p) => lower(p.name).includes(n))
    ?? fail(`no preset ${untrusted(name)}. Presets: ${all.map((p) => `${untrusted(p.name)} (${p.kind})`).join(', ')}`);
}

/** Notes for the live host from tool notes. */
function auditionNotes(a: Args, bpm: number): AuditionNote[] {
  const beatMs = 60000 / bpm;
  const notes = list<Args>(a.notes, 'notes');
  if (!notes.length) return [{ cents: 4800, startMs: 0, durMs: 600, vel: 0.8 }];
  if (notes.length > 32) fail('audition at most 32 notes');
  return notes.map((n, i) => {
    if (!isObj(n)) fail(`notes[${i}] must be an object`);
    const startMs = (optNum(n.start, 'start') ?? 0) * beatMs;
    const durMs = (optNum(n.length, 'length') ?? 1) * beatMs;
    if (startMs < 0 || startMs > 16000 || durMs <= 0 || durMs > 8000) fail('audition notes must start within 16 s and last up to 8 s');
    return { cents: parsePitch(n.pitch), startMs, durMs, vel: Math.min(1, Math.max(0, optNum(n.vel, 'vel') ?? 0.8)) };
  });
}

const TOOLS: ToolDef[] = [
  // ---------------------------------------------------------------- Group A: read
  read('inspect_layer', 'Read a layer: patch graph, values (normalized and real), macros, states, routes, voice count. Use filter (key prefixes like ["filter1","env1"]) or all=true for every value.', obj({
    layerId: LAYER, stateId: STATE, slot: d(I, 'Beat layers: list this kit slot\'s voice routes.'),
    all: d(B, 'List every value, not just changed ones.'), filter: d(arr(S), 'Only keys starting with these prefixes.'),
  }), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const st = findState(l, c.ui, a.stateId);
    const filter = list<string>(a.filter, 'filter').map(String);
    return describeLayer(l, st, { all: a.all === true, filter: filter.length ? filter : undefined, slot: a.slot === undefined ? undefined : slotOf(l, a.slot) }).join('\n');
  }),

  read('get_module_catalog', 'Module types with their parameters (ranges, units, neutral values, docs), CPU cost and caps. Omit type for the list of all types.', obj({ type: S }), (_c, a) => {
    if (a.type === undefined || a.type === null || a.type === '') {
      return [
        ...Object.values(MODULE_TYPES).map((m) => `${m.type} (${m.kind}) cost=${m.cost} params: ${m.params.map((p) => p.name).join(' ')}`),
        `caps: ${CAPS.modules} voice modules, ${CAPS.cables} cables, ${CAPS.envs} envs + ${CAPS.lfos} lfos per voice, ${CAPS.routes} voice routes, ${CAPS.layerRoutes} layer routes, ${CAPS.channel} channel fx (${CAPS.delay} delays, ${CAPS.reverb} reverb, 1 input). Per voice: ${Object.entries(CAPS.voice).map(([k, v]) => `${k}≤${v}`).join(' ')}`,
        `voice sources: env1..4 lfo1..4 ${VOICE_SOURCES.join(' ')}`,
        `layer sources: ${LAYER_SOURCES.join(' ')}`,
      ].join('\n');
    }
    const t = MODULE_TYPES[String(a.type)] ?? fail(`unknown module type ${String(a.type)}; types: ${Object.keys(MODULE_TYPES).join(', ')}`);
    return [
      `${t.type} (${t.kind}) cost=${t.cost} ns/sample`,
      ...t.params.map((p) => {
        const x = ALL_DESCS[p.desc];
        return `- ${p.name}${p.count > 1 ? `.0..${p.count - 1}` : ''}: ${x.min}..${x.max}${x.unit ? ` ${x.unit}` : ''} ${x.scale}, neutral ${x.neutral}. ${x.doc}`;
      }),
    ].join('\n');
  }),

  read('list_presets', 'Demo, factory, and user presets (name, kind, folder). Kits need a beat layer; others a melody/texture layer.', obj({}), (c) => {
    let user: PresetFile[] = [];
    try { user = c.s.userPresets(); } catch { user = []; }
    return [
      ...demoPresets().map((p) => `${untrusted(p.name)} (${p.kind}, Demo)`),
      ...factoryPresets().map((p) => `${untrusted(p.name)} (${p.kind}, Factory)`),
      ...user.map((p) => `${untrusted(p.name)} (${p.kind}, ${untrusted(p.folder || 'User')})`),
    ].join('\n');
  }),

  read('inspect_clip', 'Read a clip in full: every note (name, cents, beats) or hit, morph markers, automation lanes, flex and meter lock.', obj({ sectionId: SECTION, layerId: LAYER }), (c, a) => {
    const s = findSection(c.doc, c.ui, a.sectionId);
    const l = findLayer(c.doc, c.ui, a.layerId);
    return [`section ${s.id} ${untrusted(s.name)} ${s.feel === 'grid' ? `grid ${s.beats} beats @${s.bpm}bpm (times in beats)` : `free ${s.seconds}s (times in seconds)`}, layer ${l.id} ${untrusted(l.name)} ${l.kind}`,
      ...clipLines(c.doc, s, l, true)].join('\n');
  }),

  read('search_manual', 'Search Earworm\'s built-in manual and parameter dictionary.', obj({ query: S, limit: I }, ['query']), (_c, a) => {
    const hits = searchManual(text(a.query, 'query'), optNum(a.limit, 'limit') ?? 4);
    return hits.length ? hits.map((h) => `## ${h.title}\n${h.text}`).join('\n\n') : 'No manual entry matches; try other words.';
  }),

  // ---------------------------------------------------------------- Group B: sound
  write('set_params', 'Set patch values of a state. Each value is normalized 0..1 or {"real": x, "unit"?: ...} converted with the parameter\'s own scale (log for Hz, etc.).', obj({
    layerId: LAYER, stateId: STATE, slot: d(I, 'Beat layers: kit slot for keys without a k1..k4 prefix.'),
    values: d({ type: 'object', additionalProperties: VALUE }, 'Map of value key → value, e.g. {"filter1.cutoff": {"real": 1200}, "filter1.res": 0.4}.'),
  }, ['values']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const st = findState(l, c.ui, a.stateId);
    if (!isObj(a.values) || !Object.keys(a.values).length) fail('values must map at least one key to a value');
    const slot = a.slot === undefined ? undefined : slotOf(l, a.slot);
    const values: Record<string, number> = {};
    const report: string[] = [];
    const short: string[] = [];
    for (const [k, v] of Object.entries(a.values)) {
      const { key, desc } = resolveKey(l, k, slot);
      const { norm, note } = normValue(v, desc, key);
      values[key] = norm;
      report.push(`${key} = ${fmt(norm)} (${fmtReal(desc, norm)})${note ? ` [${note}]` : ''}`);
      short.push(`${key} → ${fmtReal(desc, norm)}`);
    }
    const what = short.length > 3 ? `${short.slice(0, 3).join(', ')} +${short.length - 3} more` : short.join(', ');
    const changed = c.tx.run('setValues', { layer: l.id, state: st.id, values }, `Set ${what} on ${l.name}/${st.name}`);
    return { staged: changed, values: report };
  }),

  write('set_macros', 'Set macros of a state by name ("bright"), "macro3" or index 0..7. Values 0..1 (0.5 neutral).', obj({
    layerId: LAYER, stateId: STATE, macros: d({ type: 'object', additionalProperties: N }, 'e.g. {"bright": 0.8, "space": 0.3}'),
  }, ['macros']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const st = findState(l, c.ui, a.stateId);
    if (!isObj(a.macros)) fail('macros must be an object');
    const next = st.macros.slice();
    const done: string[] = [];
    for (const [k, v] of Object.entries(a.macros)) {
      const i = macroIndex(l, k);
      const x = num(v, `macro ${k}`);
      if (x < 0 || x > 1) fail(`macro ${k} must be 0..1`);
      next[i] = x;
      done.push(`${l.patch.macroNames[i] ?? `macro${i + 1}`}=${fmt(x)}`);
    }
    const changed = c.tx.run('setState', { layer: l.id, id: st.id, macros: next }, `Macros ${done.join(' ')} on ${l.name}`);
    return { staged: changed, macros: done };
  }),

  write('set_layer_settings', 'Layer mix and voice settings: name, level (dB -60..12), pan (-1..1), mute, depth (gesture depths loud/open/hard/breath/mouth 0..1), follow (0..1), tune fields, sceneMs, capture {mode mono|poly, instrument guitar|piano|other, channels 1..8}.', obj({
    layerId: LAYER, name: S, level: N, pan: N, mute: B, color: I, follow: N, sceneMs: N,
    depth: obj({ loud: N, open: N, hard: N, breath: N, mouth: N }),
    tune: obj({ snap: N, speedMs: N, slides: I, vibrato: N, levelOut: N, root: I, scale: I, refCents: N, octave: I }),
    capture: obj({ mode: en(['mono', 'poly']), instrument: en(INSTRUMENTS), channels: I }),
  }), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const f: Partial<LayerFields> = {};
    if (a.name !== undefined) f.name = text(a.name, 'name').slice(0, 80);
    if (a.level !== undefined) f.level = num(a.level, 'level');
    if (a.pan !== undefined) f.pan = num(a.pan, 'pan');
    if (a.mute !== undefined) f.mute = a.mute === true;
    if (a.color !== undefined) f.color = num(a.color, 'color');
    if (a.follow !== undefined) f.follow = num(a.follow, 'follow');
    if (a.sceneMs !== undefined) f.sceneMs = num(a.sceneMs, 'sceneMs');
    if (a.depth !== undefined) f.depth = a.depth as LayerFields['depth'];
    if (a.tune !== undefined) f.tune = a.tune as Partial<Tune>;
    if (a.capture !== undefined) {
      const cur: CaptureMode = l.capture ?? { mode: 'mono', instrument: 'other', channels: 8 };
      const cap = isObj(a.capture) ? a.capture : fail('capture must be an object');
      f.capture = { ...cur, ...(cap as Partial<CaptureMode>) };
    }
    const keys = Object.keys(f);
    if (!keys.length) fail('give at least one setting');
    const changed = c.tx.run('setLayer', { id: l.id, ...f }, `Layer ${l.name}: ${keys.join(', ')}`);
    return { staged: changed, changed: keys };
  }),

  write('load_preset', 'Load a demo, factory, or user preset onto a layer (replaces its patch; every state takes the preset values).', obj({ layerId: LAYER, stateId: STATE, presetName: S }, ['presetName']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const st = findState(l, c.ui, a.stateId);
    const p = findPreset(c.s, text(a.presetName, 'presetName'));
    const changed = c.tx.run('loadPreset', { layer: l.id, state: st.id, preset: p }, `Load preset ${p.name} on ${l.name}`);
    return { staged: changed, preset: p.name, voices: voiceInfo(p.patch).voices };
  }),

  write('manage_states', 'Sound states (up to 8 per layer): add (copy of `from` or the first), rename, remove, or select (which state later edits target).', obj({
    action: en(['add', 'rename', 'remove', 'select']), layerId: LAYER, stateId: STATE, name: S, from: d(S, 'State to copy (add).'),
  }, ['action']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    switch (a.action) {
      case 'add': {
        const from = a.from !== undefined ? findState(l, c.ui, a.from).id : undefined;
        const id = newId('st');
        const name = a.name !== undefined ? text(a.name, 'name').slice(0, 40) : undefined;
        c.tx.run('addState', { layer: l.id, id, ...(from ? { from } : {}), ...(name ? { name } : {}) }, `Add state ${name ?? ''} to ${l.name}`.replace('  ', ' '));
        c.s.ui.editStateId = id;
        return { staged: true, stateId: id, note: 'later edits target this state' };
      }
      case 'rename': {
        const st = findState(l, c.ui, a.stateId);
        const name = text(a.name, 'name').slice(0, 40);
        return { staged: c.tx.run('setState', { layer: l.id, id: st.id, name }, `Rename state ${st.name} → ${name}`) };
      }
      case 'remove': {
        const st = findState(l, c.ui, a.stateId ?? fail('which state to remove? pass stateId'));
        const changed = c.tx.run('removeState', { layer: l.id, id: st.id }, `Remove state ${st.name} from ${l.name}`);
        if (c.s.ui.editStateId === st.id) c.s.ui.editStateId = c.tx.doc.layers.find((x) => x.id === l.id)?.states[0]?.id ?? '';
        return { staged: changed };
      }
      case 'select': {
        const st = findState(l, c.ui, a.stateId ?? fail('which state? pass stateId'));
        c.s.ui.editStateId = st.id;
        if (c.s.store.doc.layers.some((x) => x.id === l.id && x.states.some((y) => y.id === st.id))) c.s.hook.selectState?.(l.id, st.id);
        return { selected: st.id };
      }
      default: return fail('action must be add, rename, remove or select');
    }
  }),

  write('manage_kit_slot', 'Beat layers: change a kit slot\'s default pitch, or copy a sound into it from another slot or from another layer\'s state ("use my sound for a kit slot").', obj({
    layerId: LAYER, slot: d({ oneOf: [I, S] }, '0..3 or kick|snare|hat|open'), pitch: PITCH,
    from: obj({ layerId: S, stateId: S, slot: I }),
  }, ['slot']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    if (l.kind !== 'beat') fail(`layer ${untrusted(l.name)} is not a beat layer`);
    const slot = parseSlot(a.slot);
    const st = findState(l, c.ui, undefined);
    let params = vocabFromValues(l.kind, st.values, slot + 1);
    let what = '';
    if (isObj(a.from)) {
      const src = findLayer(c.doc, c.ui, a.from.layerId ?? l.id);
      const sst = findState(src, c.ui, a.from.stateId);
      const set = src.kind === 'beat' ? parseSlot(a.from.slot ?? 0) + 1 : 0;
      params = vocabFromValues(src.kind, sst.values, set);
      what = ` sound from ${src.name}${src.kind === 'beat' ? ` slot ${set - 1}` : ''}`;
    }
    const cents = a.pitch !== undefined ? parsePitch(a.pitch) : l.kit[slot].cents;
    const changed = c.tx.run('setKitSlot', { layer: l.id, slot, params, cents }, `Kit slot ${slot} of ${l.name}:${what}${a.pitch !== undefined ? ` pitch ${centsToName(cents)}` : ''}`);
    return { staged: changed, slot, pitch: centsToName(cents) };
  }),

  write('manage_influence', 'Sound Influence of a layer (set up by capturing a sound in the app): amount (per state, 0..1), mask (aspect groups tone/shape/motion/grit/space), commit (write the blend into the state), or clear.', obj({
    action: en(['amount', 'mask', 'commit', 'clear']), layerId: LAYER, stateId: STATE, amount: N, groups: arr(en(['tone', 'shape', 'motion', 'grit', 'space'])),
  }, ['action']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const st = findState(l, c.ui, a.stateId);
    if (a.action !== 'amount' && !l.influence) fail(`layer ${untrusted(l.name)} has no Influence; capture a sound with Influence in the app first`);
    switch (a.action) {
      case 'amount': return { staged: c.tx.run('setInfluenceAmount', { layer: l.id, state: st.id, amount: num(a.amount, 'amount') }, `Influence amount ${fmt(num(a.amount, 'amount'))} on ${l.name}`) };
      case 'mask': {
        const bits: Record<string, number> = { tone: 1, shape: 2, motion: 4, grit: 8, space: 16 };
        const mask = list<string>(a.groups, 'groups').reduce((m, g) => m | (bits[g] ?? fail(`unknown group ${String(g)}`)), 0);
        return { staged: c.tx.run('setInfluenceMask', { layer: l.id, mask }, `Influence aspects ${list<string>(a.groups, 'groups').join('+') || 'none'} on ${l.name}`) };
      }
      case 'commit': return { staged: c.tx.run('commitInfluence', { layer: l.id, state: st.id }, `Commit Influence into ${l.name}/${st.name}`) };
      case 'clear': return { staged: c.tx.run('setInfluence', { layer: l.id, influence: null }, `Clear Influence on ${l.name}`) };
      default: return fail('action must be amount, mask, commit or clear');
    }
  }),

  // ---------------------------------------------------------------- Group C: patching
  write('edit_voice_modules', 'Add, remove or move a voice module. A new source feeds what the first source feeds; a new processor goes at the end of the voice before the output. Returns the new module id.', obj({
    action: en(['add', 'remove', 'move']), layerId: LAYER, slot: SLOT,
    type: en(Object.keys(CAPS.voice)), id: d(S, 'Module id (remove/move).'), to: d(I, 'Rack position (move).'),
  }, ['action']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const slot = slotOf(l, a.slot);
    switch (a.action) {
      case 'add': {
        const type = text(a.type, 'type') as VoiceModuleType;
        c.tx.run('addModule', { layer: l.id, slot, type }, `Add ${type} to ${l.name}${l.patch.voices.length > 1 ? ` slot ${slot}` : ''}`);
        const after = c.tx.doc.layers.find((x) => x.id === l.id);
        const id = newModules(l, after, slot)[0];
        const vp = after!.patch.voices[slot];
        return { staged: true, id, cables: vp.cables.filter((x) => x.from === id || x.to === id).map((x) => `${x.from}→${x.to}:${x.port}`), out: vp.out, voices: voiceInfo(after!.patch).voices };
      }
      case 'remove': {
        const id = text(a.id, 'id');
        return { staged: c.tx.run('removeModule', { layer: l.id, slot, id }, `Remove ${id} from ${l.name}`) };
      }
      case 'move': {
        const id = text(a.id, 'id');
        return { staged: c.tx.run('moveModule', { layer: l.id, slot, id, to: num(a.to, 'to') }, `Move ${id} to position ${num(a.to, 'to')}`) };
      }
      default: return fail('action must be add, remove or move');
    }
  }),

  write('wire_audio', 'Audio cables of a voice patch: for each module set the full list of modules feeding its input (port "in") or an oscillator\'s phase input (port "pm", audio-rate FM). outputs sets the modules summed into the voice output. Cables may not form loops.', obj({
    layerId: LAYER, slot: SLOT,
    inputs: arr(obj({ id: d(S, 'Module receiving.'), port: en(['in', 'pm']), from: d(arr(S), 'Modules feeding it (replaces the current list; [] unplugs).') }, ['id', 'from'])),
    outputs: d(arr(S), 'Modules summed into the voice output (replaces the list).'),
  }), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const slot = slotOf(l, a.slot);
    const done: string[] = [];
    for (const x of list<Args>(a.inputs, 'inputs')) {
      if (!isObj(x)) fail('each input must be an object');
      const id = text(x.id, 'input id');
      const port = (x.port ?? 'in') as Port;
      const from = list<string>(x.from, 'from').map(String);
      if (c.tx.run('setInputs', { layer: l.id, slot, id, port, from }, `Wire ${from.join('+') || 'nothing'} → ${id}${port === 'pm' ? ':pm' : ''}`)) done.push(`${from.join('+') || '∅'}→${id}:${port}`);
    }
    if (a.outputs !== undefined) {
      const ids = list<string>(a.outputs, 'outputs').map(String);
      if (c.tx.run('setOutputs', { layer: l.id, slot, ids }, `Voice output = ${ids.join('+') || 'nothing'}`)) done.push(`out=${ids.join('+')}`);
    }
    if (!a.inputs && a.outputs === undefined) fail('give inputs and/or outputs');
    const vp = c.tx.doc.layers.find((x) => x.id === l.id)!.patch.voices[slot];
    return { staged: done.length > 0, changes: done, cables: vp.cables.map((x) => `${x.from}→${x.to}${x.port === 'pm' ? ':pm' : ''}`), out: vp.out };
  }),

  write('edit_mod_sources', 'Voice modulation sources: add or remove an envelope or LFO (env1 is required and ends the voice), or set an envelope\'s trigger (note | onset: also restarts at each sung onset).', obj({
    action: en(['add', 'remove', 'trigger']), layerId: LAYER, slot: SLOT, type: en(['env', 'lfo']), id: S, trigger: en(['note', 'onset']),
  }, ['action']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const slot = slotOf(l, a.slot);
    switch (a.action) {
      case 'add': {
        const type = a.type === 'lfo' ? 'lfo' : a.type === 'env' ? 'env' : fail('type must be env or lfo');
        const before = new Set(l.patch.voices[slot].mods.map((m) => m.id));
        c.tx.run('addMod', { layer: l.id, slot, type }, `Add ${type} to ${l.name}`);
        const id = c.tx.doc.layers.find((x) => x.id === l.id)!.patch.voices[slot].mods.find((m) => !before.has(m.id))?.id;
        return { staged: true, id };
      }
      case 'remove': return { staged: c.tx.run('removeMod', { layer: l.id, slot, id: text(a.id, 'id') }, `Remove ${text(a.id, 'id')} from ${l.name}`) };
      case 'trigger': {
        const trigger = a.trigger === 'onset' ? 'onset' : 'note';
        return { staged: c.tx.run('setEnvTrigger', { layer: l.id, slot, env: text(a.id, 'id'), trigger }, `${text(a.id, 'id')} triggers on ${trigger}`) };
      }
      default: return fail('action must be add, remove or trigger');
    }
  }),

  write('edit_channel_fx', 'Channel effects in signal order: add (crush, tape, cfilter, input, delay, reverb), remove, move, bypass, or path (an effect before the input element runs on the synth or the raw input).', obj({
    action: en(['add', 'remove', 'move', 'bypass', 'path']), layerId: LAYER, type: en(['crush', 'tape', 'cfilter', 'input', 'delay', 'reverb']),
    id: S, to: I, bypass: B, path: en(['synth', 'raw']),
  }, ['action']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    switch (a.action) {
      case 'add': {
        const type = text(a.type, 'type') as ChannelFxType;
        const before = new Set(l.patch.channel.map((x) => x.id));
        c.tx.run('addChannelFx', { layer: l.id, type }, `Add ${type} to ${l.name}'s channel`);
        const after = c.tx.doc.layers.find((x) => x.id === l.id)!.patch.channel;
        return { staged: true, id: after.find((x) => !before.has(x.id))?.id, channel: after.map((x) => x.id) };
      }
      case 'remove': return { staged: c.tx.run('removeChannelFx', { layer: l.id, id: text(a.id, 'id') }, `Remove ${text(a.id, 'id')} from ${l.name}'s channel`) };
      case 'move': return { staged: c.tx.run('moveChannelFx', { layer: l.id, id: text(a.id, 'id'), to: num(a.to, 'to') }, `Move ${text(a.id, 'id')} to ${num(a.to, 'to')}`) };
      case 'bypass': return { staged: c.tx.run('setBypass', { layer: l.id, id: text(a.id, 'id'), bypass: a.bypass !== false }, `${a.bypass !== false ? 'Bypass' : 'Enable'} ${text(a.id, 'id')}`) };
      case 'path': {
        const path = a.path === 'raw' ? 'raw' : 'synth';
        return { staged: c.tx.run('setFxPath', { layer: l.id, id: text(a.id, 'id'), path }, `${text(a.id, 'id')} runs on ${path}`) };
      }
      default: return fail('action must be add, remove, move, bypass or path');
    }
  }),

  write('add_mod_route', 'Patch a modulation source to a target with the universal shaper. Per-layer sources (macro1..8, wheel, bend, pressure, layer.lfo1/2, layer.<feature>) make layer routes; per-voice sources (env*, lfo*, note.*, voice.<feature>) make routes in voice patch `slot`. Target: a value key, "pitch", "bands:<key>", "oct:<key>", or "k*.<key>" (layer routes, every kit slot). amount is real -1..1 (pitch: 1 = 48 semitones).', obj({
    layerId: LAYER, slot: SLOT, source: S, target: S, amount: N, id: d(S, 'Optional route id.'),
    shaper: obj({ inLo: N, inHi: N, bend: N, points: arr(arr(N)), riseMs: N, fallMs: N, polarity: en(['up', 'down', 'both']), mode: en(['add', 'scale', 'pull']), latch: B, via: S, group: en(['loud', 'open', 'hard', 'breath', 'mouth', 'follow']), unit: N }),
  }, ['source', 'target']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const slot = slotOf(l, a.slot);
    const source = text(a.source, 'source');
    const target = text(a.target, 'target');
    const before = new Set([...l.patch.routes.map((r) => `layer:${r.id}`), ...l.patch.voices.flatMap((v, k) => v.routes.map((r) => `${k}:${r.id}`))]);
    const amount = optNum(a.amount, 'amount');
    const route = { ...shaperFields(a.shaper), source, target, ...(a.id !== undefined ? { id: text(a.id, 'id') } : {}) };
    c.tx.run('addRoute', { layer: l.id, slot, route, ...(amount !== undefined ? { amount } : {}) }, `Route ${source} → ${target}${amount !== undefined ? ` (${amount >= 0 ? '+' : ''}${fmt(amount)})` : ''} on ${l.name}`);
    const p = c.tx.doc.layers.find((x) => x.id === l.id)!.patch;
    const made = [...p.routes.map((r) => ({ scope: 'layer' as Scope, r })), ...p.voices.flatMap((v, k) => v.routes.map((r) => ({ scope: k as Scope, r })))]
      .find((x) => !before.has(`${x.scope}:${x.r.id}`));
    return { staged: true, id: made?.r.id, scope: made?.scope, voices: voiceInfo(p).voices };
  }),

  write('edit_mod_route', 'Change a route\'s shaper fields (inLo, inHi, bend, points, riseMs, fallMs, polarity, mode, latch, via, group, unit) and/or its amount (real -1..1) in a state or all states.', obj({
    layerId: LAYER, id: S, scope: d({ oneOf: [S, I] }, '"layer" or voice patch index; found automatically when unique.'),
    fields: obj({ inLo: N, inHi: N, bend: N, points: arr(arr(N)), riseMs: N, fallMs: N, polarity: en(['up', 'down', 'both']), mode: en(['add', 'scale', 'pull']), latch: B, via: S, group: en(['loud', 'open', 'hard', 'breath', 'mouth', 'follow']), unit: N }),
    amount: N, stateId: STATE, allStates: B,
  }, ['id']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const id = text(a.id, 'id');
    const scope = parseScope(l, a.scope, id);
    if (!findRoute(l.patch, scope, id)) fail(`no route ${id} in scope ${scope}`);
    let changed = false;
    const fields = shaperFields(a.fields);
    if (Object.keys(fields).length) changed = c.tx.run('setRoute', { layer: l.id, scope, id, fields }, `Shape route ${id}: ${Object.keys(fields).join(', ')}`) || changed;
    if (a.amount !== undefined) {
      const amt = num(a.amount, 'amount');
      if (amt < -1 || amt > 1) fail('amount must be -1..1');
      const lay = c.tx.doc.layers.find((x) => x.id === l.id)!;
      const key = amountKey(lay.patch, scope, id);
      const states = a.allStates === true ? lay.states : [findState(lay, c.ui, a.stateId)];
      for (const st of states) changed = c.tx.run('setValues', { layer: l.id, state: st.id, values: { [key]: amountNorm(amt) } }, `Route ${id} amount ${amt >= 0 ? '+' : ''}${fmt(amt)}${states.length > 1 ? '' : ` (${st.name})`}`) || changed;
    }
    if (!Object.keys(fields).length && a.amount === undefined) fail('give fields and/or amount');
    return { staged: changed };
  }),

  write('remove_mod_route', 'Unplug a modulation route (its amount leaves every state).', obj({ layerId: LAYER, id: S, scope: d({ oneOf: [S, I] }, '"layer" or voice patch index.') }, ['id']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const id = text(a.id, 'id');
    const scope = parseScope(l, a.scope, id);
    const r = findRoute(l.patch, scope, id);
    return { staged: c.tx.run('removeRoute', { layer: l.id, scope, id }, `Unplug route ${id}${r ? ` (${r.source} → ${r.target})` : ''}`) };
  }),

  // ---------------------------------------------------------------- Group D: song
  write('manage_layers', 'Add a layer (melody, beat, texture; optional name and preset), remove one (with its clips), or select one as the default target of later tools.', obj({
    action: en(['add', 'remove', 'select']), kind: en(['melody', 'beat', 'texture']), name: S, presetName: S, layerId: LAYER,
  }, ['action']), (c, a) => {
    switch (a.action) {
      case 'add': {
        const kind = text(a.kind, 'kind') as Layer['kind'];
        const before = new Set(c.doc.layers.map((l) => l.id));
        const name = a.name !== undefined ? text(a.name, 'name').slice(0, 40) : undefined;
        c.tx.run('addLayer', { kind, ...(name ? { name } : {}) }, `Add ${kind} layer${name ? ` ${name}` : ''}`);
        const l = c.tx.doc.layers.find((x) => !before.has(x.id))!;
        if (a.presetName !== undefined) {
          const p = findPreset(c.s, text(a.presetName, 'presetName'));
          c.tx.run('loadPreset', { layer: l.id, state: l.states[0].id, preset: p }, `Load preset ${p.name} on ${l.name}`);
        }
        c.s.ui.layerId = l.id;
        c.s.ui.editStateId = l.states[0].id;
        return { staged: true, layerId: l.id, name: l.name, note: 'later tools target this layer by default' };
      }
      case 'remove': {
        const l = findLayer(c.doc, c.ui, a.layerId ?? fail('which layer to remove? pass layerId'));
        c.tx.run('removeLayer', { id: l.id }, `Remove layer ${l.name} and its clips`);
        if (c.s.ui.layerId === l.id) c.s.ui.layerId = c.tx.doc.layers[0]?.id ?? '';
        return { staged: true };
      }
      case 'select': {
        const l = findLayer(c.doc, c.ui, a.layerId ?? fail('which layer? pass layerId'));
        c.s.ui.layerId = l.id;
        c.s.ui.editStateId = l.states[0].id;
        if (c.s.store.doc.layers.some((x) => x.id === l.id)) c.s.hook.selectLayer?.(l.id);
        return { selected: l.id };
      }
      default: return fail('action must be add, remove or select');
    }
  }),

  write('manage_sections', 'Sections in play order: add (after a section; feel grid|free, beats, seconds, bpm), duplicate, remove, move (to index), set fields (name, feel, beats, seconds, bpm 20..400, repeats, rampMs), or select.', obj({
    action: en(['add', 'duplicate', 'remove', 'move', 'set', 'select']), sectionId: SECTION, after: S, to: I,
    name: S, feel: en(['grid', 'free']), beats: N, seconds: N, bpm: N, repeats: I, rampMs: N,
  }, ['action']), (c, a) => {
    switch (a.action) {
      case 'add': {
        const before = new Set(c.doc.sections.map((s) => s.id));
        const after = a.after !== undefined ? findSection(c.doc, c.ui, a.after).id : undefined;
        const feel = a.feel === 'free' ? 'free' : 'grid';
        c.tx.run('addSection', { feel, ...(after ? { after } : {}), ...(a.beats !== undefined ? { beats: num(a.beats, 'beats') } : {}), ...(a.seconds !== undefined ? { seconds: num(a.seconds, 'seconds') } : {}), ...(a.bpm !== undefined ? { bpm: num(a.bpm, 'bpm') } : {}) }, `Add ${feel} section`);
        const s = c.tx.doc.sections.find((x) => !before.has(x.id))!;
        if (a.name !== undefined || a.repeats !== undefined || a.rampMs !== undefined) {
          c.tx.run('setSection', { id: s.id, ...(a.name !== undefined ? { name: text(a.name, 'name').slice(0, 40) } : {}), ...(a.repeats !== undefined ? { repeats: num(a.repeats, 'repeats') } : {}), ...(a.rampMs !== undefined ? { rampMs: num(a.rampMs, 'rampMs') } : {}) }, `Set up section ${s.name}`);
        }
        c.s.ui.sectionId = s.id;
        return { staged: true, sectionId: s.id, name: c.tx.doc.sections.find((x) => x.id === s.id)!.name };
      }
      case 'duplicate': {
        const s = findSection(c.doc, c.ui, a.sectionId);
        const before = new Set(c.doc.sections.map((x) => x.id));
        c.tx.run('duplicateSection', { id: s.id }, `Duplicate section ${s.name}`);
        const n = c.tx.doc.sections.find((x) => !before.has(x.id))!;
        return { staged: true, sectionId: n.id };
      }
      case 'remove': {
        const s = findSection(c.doc, c.ui, a.sectionId ?? fail('which section to remove? pass sectionId'));
        c.tx.run('removeSection', { id: s.id }, `Remove section ${s.name}`);
        if (c.s.ui.sectionId === s.id) c.s.ui.sectionId = c.tx.doc.sections[0]?.id ?? '';
        return { staged: true };
      }
      case 'move': {
        const s = findSection(c.doc, c.ui, a.sectionId);
        return { staged: c.tx.run('moveSection', { id: s.id, to: num(a.to, 'to') }, `Move section ${s.name} to ${num(a.to, 'to')}`) };
      }
      case 'set': {
        const s = findSection(c.doc, c.ui, a.sectionId);
        const f: Partial<SectionFields> = {};
        for (const k of ['name', 'feel', 'beats', 'seconds', 'bpm', 'repeats', 'rampMs'] as const) if (a[k] !== undefined) (f as Args)[k] = k === 'name' || k === 'feel' ? text(a[k], k) : num(a[k], k);
        if (!Object.keys(f).length) fail('give at least one field');
        return { staged: c.tx.run('setSection', { id: s.id, ...f }, `Section ${s.name}: ${Object.entries(f).map(([k, v]) => `${k}=${v}`).join(' ')}`) };
      }
      case 'select': {
        const s = findSection(c.doc, c.ui, a.sectionId ?? fail('which section? pass sectionId'));
        c.s.ui.sectionId = s.id;
        if (c.s.store.doc.sections.some((x) => x.id === s.id)) c.s.hook.selectSection?.(s.id);
        return { selected: s.id };
      }
      default: return fail('action must be add, duplicate, remove, move, set or select');
    }
  }),

  write('edit_notes', 'Compose or edit notes of a melody/texture clip. Pitches are note names ("C4", "F#3", "Eb2") or cents; times are beats (or {ticks}|{seconds}). Creates the clip if needed. Order: delete, add, move, resize.', obj({
    layerId: LAYER, sectionId: SECTION,
    add: arr(obj({ pitch: PITCH, start: TIME, length: TIME, vel: N, hard: N }, ['pitch', 'start'])),
    move: obj({ ids: arr(S), beats: d(N, 'Shift in beats.'), semitones: N, cents: N }),
    resize: arr(obj({ id: S, length: TIME }, ['id', 'length'])),
    delete: d({ oneOf: [arr(S), en(['all'])] }, 'Note ids, or "all" to clear the clip\'s notes.'),
  }), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const s = findSection(c.doc, c.ui, a.sectionId);
    if (l.kind === 'beat') fail(`layer ${untrusted(l.name)} is a beat layer: use edit_hits`);
    const clipNotes = () => { const cl = c.tx.doc.sections.find((x) => x.id === s.id)!.clips[l.id]; return cl && cl.kind !== 'beat' ? cl.notes : []; };
    const added: string[] = [];
    if (a.delete !== undefined) {
      const ids = a.delete === 'all' ? clipNotes().map((n) => n.id) : list<string>(a.delete, 'delete').map(String);
      if (ids.length) c.tx.run('deleteNotes', { section: s.id, layer: l.id, ids }, `Delete ${ids.length} note${ids.length > 1 ? 's' : ''} in ${s.name}`);
    }
    const adds = list<Args>(a.add, 'add');
    if (adds.length > 256) fail('add at most 256 notes per call');
    for (const [i, n] of adds.entries()) {
      if (!isObj(n)) fail(`add[${i}] must be an object`);
      const cents = parsePitch(n.pitch);
      const t = parseTime(n.start, s, `add[${i}].start`);
      const dur = n.length !== undefined ? parseTime(n.length, s, `add[${i}].length`) : parseTime(1, s, 'length');
      const id = newId('n');
      const vel = optNum(n.vel, 'vel');
      c.tx.run('addNote', { section: s.id, layer: l.id, note: { id, t, dur, cents, hard: optNum(n.hard, 'hard') ?? 0.35, ...(vel !== undefined ? { vel: Math.min(1, Math.max(0, vel)) } : {}) } }, `Note ${centsToName(cents)} at ${fmt(s.feel === 'grid' ? t / PPQ : t)}${s.feel === 'grid' ? 'b' : 's'}`);
      added.push(id);
    }
    if (isObj(a.move)) {
      const ids = list<string>(a.move.ids, 'move.ids').map(String);
      const dt = a.move.beats !== undefined ? parseTime(a.move.beats, s, 'move.beats') : 0;
      const dcents = (optNum(a.move.semitones, 'semitones') ?? 0) * 100 + (optNum(a.move.cents, 'cents') ?? 0);
      c.tx.run('moveNotes', { section: s.id, layer: l.id, ids, dt, dcents }, `Move ${ids.length} note${ids.length > 1 ? 's' : ''}${dcents ? ` ${dcents > 0 ? '+' : ''}${fmt(dcents / 100)} st` : ''}`);
    }
    for (const r of list<Args>(a.resize, 'resize')) {
      if (!isObj(r)) fail('resize items must be objects');
      c.tx.run('resizeNote', { section: s.id, layer: l.id, id: text(r.id, 'id'), dur: parseTime(r.length, s, 'length') }, `Resize note ${text(r.id, 'id')}`);
    }
    if (c.tx.ops.length > 3) {
      // Many notes read better as one receipt line.
      const n = c.tx.ops.length;
      c.tx.ops.forEach((o, i) => { if (i > 0) o.summary = `  ${o.summary}`; });
      c.tx.ops[0].summary = `${c.tx.ops[0].summary} (+${n - 1} note edits on ${l.name}/${s.name})`;
    }
    return { staged: c.tx.ops.length > 0, added, notes: clipNotes().length };
  }),

  write('edit_hits', 'Program beat hits across kit slots (0 kick, 1 snare, 2 hat, 3 open). Times in beats. Creates the clip if needed. Order: delete, add, move, setSlot.', obj({
    layerId: LAYER, sectionId: SECTION,
    add: arr(obj({ slot: d({ oneOf: [I, S] }, '0..3 or kick|snare|hat|open'), start: TIME, length: TIME, strength: N }, ['slot', 'start'])),
    move: obj({ ids: arr(S), beats: N }), setSlot: obj({ ids: arr(S), slot: d({ oneOf: [I, S] }, '0..3') }),
    delete: d({ oneOf: [arr(S), en(['all'])] }, 'Hit ids, or "all".'),
  }), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const s = findSection(c.doc, c.ui, a.sectionId);
    if (l.kind !== 'beat') fail(`layer ${untrusted(l.name)} is a ${l.kind} layer: use edit_notes`);
    const clipHits = () => { const cl = c.tx.doc.sections.find((x) => x.id === s.id)!.clips[l.id]; return cl && cl.kind === 'beat' ? cl.hits : []; };
    const added: string[] = [];
    if (a.delete !== undefined) {
      const ids = a.delete === 'all' ? clipHits().map((h) => h.id) : list<string>(a.delete, 'delete').map(String);
      if (ids.length) c.tx.run('deleteHits', { section: s.id, layer: l.id, ids }, `Delete ${ids.length} hit${ids.length > 1 ? 's' : ''} in ${s.name}`);
    }
    const adds = list<Args>(a.add, 'add');
    if (adds.length > 256) fail('add at most 256 hits per call');
    for (const [i, h] of adds.entries()) {
      if (!isObj(h)) fail(`add[${i}] must be an object`);
      const slot = parseSlot(h.slot);
      const t = parseTime(h.start, s, `add[${i}].start`);
      const dur = h.length !== undefined ? parseTime(h.length, s, 'length') : parseTime(200 / PPQ, s, 'length');
      const id = newId('h');
      c.tx.run('addHit', { section: s.id, layer: l.id, hit: { id, t, dur, slot, strength: Math.min(1, Math.max(0, optNum(h.strength, 'strength') ?? 0.8)), shape: { ...DEFAULT_SHAPE } } }, `Hit ${SLOT_NAMES[slot]} at ${fmt(s.feel === 'grid' ? t / PPQ : t)}${s.feel === 'grid' ? 'b' : 's'}`);
      added.push(id);
    }
    if (isObj(a.move)) {
      const ids = list<string>(a.move.ids, 'move.ids').map(String);
      c.tx.run('moveHits', { section: s.id, layer: l.id, ids, dt: parseTime(a.move.beats ?? 0, s, 'move.beats') }, `Move ${ids.length} hit${ids.length > 1 ? 's' : ''}`);
    }
    if (isObj(a.setSlot)) {
      const ids = list<string>(a.setSlot.ids, 'setSlot.ids').map(String);
      const slot = parseSlot(a.setSlot.slot);
      c.tx.run('setHitSlot', { section: s.id, layer: l.id, ids, slot }, `Move ${ids.length} hit${ids.length > 1 ? 's' : ''} to ${SLOT_NAMES[slot]}`);
    }
    if (c.tx.ops.length > 3) {
      const n = c.tx.ops.length;
      c.tx.ops.forEach((o, i) => { if (i > 0) o.summary = `  ${o.summary}`; });
      c.tx.ops[0].summary = `${c.tx.ops[0].summary} (+${n - 1} hit edits on ${l.name}/${s.name})`;
    }
    return { staged: c.tx.ops.length > 0, added, hits: clipHits().length };
  }),

  write('set_morph_and_automation', 'Morph markers (move the layer to a state over lenMs with a shape) and automation lanes (target: a value key, macro1..8, layer.level dB, layer.pan, wheel, bend, pressure, flex.strength). Lane point v: normalized 0..1 for value keys (or {"real": x}), else the target\'s units. points null or [] removes a lane.', obj({
    layerId: LAYER, sectionId: SECTION,
    addMarkers: arr(obj({ t: TIME, state: S, lenMs: N, shape: en(MORPH_SHAPES) }, ['t', 'state'])),
    removeMarkers: d(arr(I), 'Marker indices (as listed by inspect_clip).'),
    lanes: arr(obj({ target: S, points: { oneOf: [{ type: 'null' }, arr(obj({ t: TIME, v: VALUE, shape: en(LANE_SHAPES) }, ['t', 'v']))] } }, ['target'])),
  }), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const s = findSection(c.doc, c.ui, a.sectionId);
    const removes = list<number>(a.removeMarkers, 'removeMarkers').map((x) => num(x, 'marker index')).sort((x, y) => y - x);
    for (const index of removes) c.tx.run('removeMorphMarker', { section: s.id, layer: l.id, index }, `Remove morph marker #${index}`);
    for (const m of list<Args>(a.addMarkers, 'addMarkers')) {
      if (!isObj(m)) fail('markers must be objects');
      const st = findState(l, c.ui, m.state);
      const t = parseTime(m.t, s, 'marker t');
      c.tx.run('addMorphMarker', { section: s.id, layer: l.id, marker: { t, state: st.id, lenMs: optNum(m.lenMs, 'lenMs') ?? 0, shape: parseShape<MorphShape>(m.shape, MORPH_SHAPES, 'line', 'marker shape') } }, `Morph to ${st.name} at ${fmt(s.feel === 'grid' ? t / PPQ : t)}${s.feel === 'grid' ? 'b' : 's'}`);
    }
    for (const lane of list<Args>(a.lanes, 'lanes')) {
      if (!isObj(lane)) fail('lanes must be objects');
      let target = text(lane.target, 'lane target');
      const fixed = target in LANE_FIXED || target === 'flex.strength';
      let desc = -1;
      if (!fixed) ({ key: target, desc } = resolveKey(l, target));
      const pts = lane.points === null || lane.points === undefined ? null : list<Args>(lane.points, 'points').map((p, i): LanePoint => {
        if (!isObj(p)) fail(`points[${i}] must be an object`);
        const v = desc >= 0 ? normValue(p.v, desc, target).norm : num(p.v, 'v');
        return { t: parseTime(p.t, s, 'point t'), v, shape: parseShape(p.shape, LANE_SHAPES, 'line', 'lane shape') };
      });
      c.tx.run('setLane', { section: s.id, layer: l.id, target, points: pts }, pts && pts.length ? `Automate ${target} (${pts.length} points)` : `Remove lane ${target}`);
    }
    return { staged: c.tx.ops.length > 0 };
  }),

  write('set_groove_and_meter', 'Groove and meter: flex (timing bend at play time; grid/catch/swing unit in beats, e.g. grid 0.25 = 16ths; null removes), quantize (writes note/hit times for good, grid in beats), meter (add/set/remove meters), pattern (a section\'s beat order for a meter, e.g. [1,2,3] or [1,3,4,2]; null = as written), lock (lock the layer\'s clips to a meter or free them).', obj({
    layerId: LAYER, sectionId: SECTION,
    flex: { oneOf: [{ type: 'null' }, obj({ on: B, grid: N, triplets: B, swing: d(N, '0.5 straight .. 0.75'), swingUnit: N, strength: N, catch: N, audio: en(['hits', 'smooth']), slotStrength: arr(N) })] },
    quantize: d(N, 'Grid in beats.'),
    meter: obj({ action: en(['add', 'set', 'remove']), id: S, name: S, beats: I }),
    pattern: obj({ meter: S, play: { oneOf: [{ type: 'null' }, arr(I)] }, all: B }),
    lock: obj({ meter: { oneOf: [{ type: 'null' }, S] }, allSections: B }),
  }), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const s = findSection(c.doc, c.ui, a.sectionId);
    const beats = (v: unknown, what: string) => parseTime(v, s, what);
    if (a.flex !== undefined) {
      const clip = c.tx.doc.sections.find((x) => x.id === s.id)!.clips[l.id];
      if (!clip) fail(`layer ${untrusted(l.name)} has no clip in section ${untrusted(s.name)} to flex`);
      if (a.flex === null) c.tx.run('setFlex', { section: s.id, layer: l.id, flex: null }, `Flex off for ${l.name}/${s.name}`);
      else {
        const f = isObj(a.flex) ? a.flex : fail('flex must be an object or null');
        const grid = f.grid !== undefined ? beats(f.grid, 'flex grid') : clip.flex?.grid ?? beats(0.25, 'grid');
        const base: Flex = quantizeFlex(clip.flex, grid);
        const next: Flex = {
          ...base, on: f.on !== undefined ? f.on === true : true,
          ...(f.triplets !== undefined ? { triplets: f.triplets === true } : {}),
          ...(f.strength !== undefined ? { strength: num(f.strength, 'strength') } : clip.flex ? { strength: clip.flex.strength } : {}),
          ...(f.catch !== undefined ? { catch: beats(f.catch, 'catch') } : {}),
          ...(f.audio !== undefined ? { audio: f.audio === 'hits' ? 'hits' : 'smooth' } : {}),
          ...(f.slotStrength !== undefined ? { slotStrength: list<number>(f.slotStrength, 'slotStrength').map((x) => num(x, 'slot strength')) } : {}),
        };
        if (f.swing !== undefined) {
          const amount = num(f.swing, 'swing');
          next.feel = amount === 0.5 ? { kind: 'straight' } : { kind: 'swing', amount, unit: f.swingUnit !== undefined ? beats(f.swingUnit, 'swingUnit') : grid * 2 };
        }
        c.tx.run('setFlex', { section: s.id, layer: l.id, flex: next }, `Flex ${next.on ? 'on' : 'off'} grid ${fmt(s.feel === 'grid' ? grid / PPQ : grid)}${next.feel.kind === 'swing' ? ` swing ${fmt(next.feel.amount)}` : ''} strength ${fmt(next.strength)}`);
      }
    }
    if (a.quantize !== undefined) c.tx.run('quantize', { section: s.id, layer: l.id, grid: beats(a.quantize, 'quantize') }, `Quantize ${l.name}/${s.name} to ${fmt(num(a.quantize, 'quantize'))} beat`);
    if (isObj(a.meter)) {
      const m = a.meter;
      const fields = { ...(m.name !== undefined ? { name: text(m.name, 'name').slice(0, 30) } : {}), ...(m.beats !== undefined ? { beats: num(m.beats, 'beats') } : {}) };
      if (m.action === 'add') c.tx.run('setMeter', fields, `Add meter${m.beats !== undefined ? ` ${num(m.beats, 'beats')}/bar` : ''}`);
      else if (m.action === 'set') c.tx.run('setMeter', { id: text(m.id, 'meter id'), ...fields }, `Meter ${text(m.id, 'meter id')}: ${Object.keys(fields).join(', ')}`);
      else if (m.action === 'remove') c.tx.run('setMeter', { id: text(m.id, 'meter id'), remove: true }, `Remove meter ${text(m.id, 'meter id')}`);
      else fail('meter action must be add, set or remove');
    }
    if (isObj(a.pattern)) {
      const meters = metersOf(c.tx.doc);
      const meter = a.pattern.meter !== undefined ? text(a.pattern.meter, 'meter') : meters[0]?.id ?? fail('no meter');
      const play = a.pattern.play === null ? null : list<number>(a.pattern.play, 'play').map((x) => num(x, 'beat'));
      c.tx.run('setMeterPlay', { section: s.id, meter, play, all: a.pattern.all === true }, play ? `Play beats [${play.join(',')}] in ${a.pattern.all === true ? 'all sections' : s.name}` : `Play ${s.name} as written`);
    }
    if (isObj(a.lock)) {
      const meter = a.lock.meter === null || a.lock.meter === undefined ? null : text(a.lock.meter, 'meter');
      c.tx.run('lockClips', { layer: l.id, meter, ...(a.lock.allSections === true ? {} : { section: s.id }) }, meter ? `Lock ${l.name} to ${meter}` : `Free ${l.name} from its meter`);
    }
    return { staged: c.tx.ops.length > 0 };
  }),

  write('manage_takes', 'Recorded takes of a clip: list the stack, select an older take (the notes/hits stay; re-capture to rebuild), or forget take records no clip uses.', obj({
    action: en(['list', 'select', 'forget']), layerId: LAYER, sectionId: SECTION, take: S, ids: arr(S),
  }, ['action']), (c, a) => {
    const l = findLayer(c.doc, c.ui, a.layerId);
    const s = findSection(c.doc, c.ui, a.sectionId);
    const clip = s.clips[l.id];
    switch (a.action) {
      case 'list': return { current: clip?.take ?? '', stack: clip?.takes ?? [], all: Object.keys(c.doc.takes) };
      case 'select': return { staged: c.tx.run('selectTake', { section: s.id, layer: l.id, take: text(a.take, 'take') }, `Select take ${text(a.take, 'take')} in ${l.name}/${s.name}`) };
      case 'forget': {
        const ids = list<string>(a.ids, 'ids').map(String);
        return { staged: c.tx.run('forgetTakes', { ids }, `Forget ${ids.length} unused take${ids.length > 1 ? 's' : ''}`) };
      }
      default: return fail('action must be list, select or forget');
    }
  }),

  write('set_perform_and_midi', 'Perform mapping: XY pad targets ([across, up], each {layerId, key} with a value key or macro1..8, or null), which layer a MIDI channel plays, learn or forget a MIDI CC mapping.', obj({
    xy: arr({ oneOf: [{ type: 'null' }, obj({ layerId: S, key: S })] }),
    channel: obj({ channel: d(I, '0..15'), layerId: d(S, 'Layer id, or "" for the selected layer.') }),
    learn: obj({ device: S, channel: I, cc: I, layerId: S, key: S }),
    forget: obj({ device: S, channel: I, cc: I }),
  }), (c, a) => {
    const target = (t: unknown): PerfTarget | null => {
      if (t === null || t === undefined) return null;
      if (!isObj(t)) fail('a target is {layerId, key}');
      const l = findLayer(c.tx.doc, c.ui, t.layerId);
      const k = text(t.key, 'key');
      return { layer: l.id, key: /^macro[1-8]$/.test(k) ? k : resolveKey(l, k).key };
    };
    if (a.xy !== undefined) {
      const xy = list(a.xy, 'xy');
      if (xy.length !== 2) fail('xy needs two targets [across, up] (null for none)');
      const pair: [PerfTarget | null, PerfTarget | null] = [target(xy[0]), target(xy[1])];
      c.tx.run('setPerform', { xy: pair }, `XY pad → ${pair.map((p) => (p ? p.key : '—')).join(' / ')}`);
    }
    if (isObj(a.channel)) {
      const layer = a.channel.layerId ? findLayer(c.tx.doc, c.ui, a.channel.layerId).id : '';
      c.tx.run('setPerform', { channel: num(a.channel.channel, 'channel'), layer }, `MIDI ch ${num(a.channel.channel, 'channel') + 1} plays ${layer || 'the selected layer'}`);
    }
    if (isObj(a.learn)) {
      const t = target({ layerId: a.learn.layerId, key: a.learn.key })!;
      c.tx.run('learnMidi', { device: text(a.learn.device, 'device'), channel: num(a.learn.channel, 'channel'), cc: num(a.learn.cc, 'cc'), target: t }, `MIDI CC ${num(a.learn.cc, 'cc')} → ${t.key}`);
    }
    if (isObj(a.forget)) c.tx.run('forgetMidi', { device: text(a.forget.device, 'device'), channel: num(a.forget.channel, 'channel'), cc: num(a.forget.cc, 'cc') }, `Forget MIDI CC ${num(a.forget.cc, 'cc')}`);
    return { staged: c.tx.ops.length > 0 };
  }),

  write('set_project_settings', 'Project name, loop (back to the first section after the last), and metronome (on, level 0..1, voice tick|kit, layerId, slot 0..3, bar 1..32).', obj({
    name: S, loop: B, metro: obj({ on: B, level: N, voice: en(['tick', 'kit']), layerId: S, slot: I, bar: I }),
  }), (c, a) => {
    if (a.name !== undefined) c.tx.run('renameProject', { name: text(a.name, 'name').slice(0, 80) }, `Rename project to ${text(a.name, 'name').slice(0, 80)}`);
    if (a.loop !== undefined) c.tx.run('setLoop', { loop: a.loop === true }, `Loop ${a.loop === true ? 'on' : 'off'}`);
    if (isObj(a.metro)) {
      const m = { ...a.metro } as Args;
      if (m.layerId !== undefined) { m.layerId = findLayer(c.tx.doc, c.ui, m.layerId).id; }
      c.tx.run('setMetro', m as Parameters<typeof commands.setMetro>[1], `Metronome ${Object.keys(m).join(', ')}`);
    }
    return { staged: c.tx.ops.length > 0 };
  }),

  // ---------------------------------------------------------------- session (never in undo)
  session('audition', 'Live, non-destructive preview: play a note/chord/phrase on a layer (staged changes included), or play/stop the transport. Notes: pitch, start and length in beats.', obj({
    action: en(['notes', 'play', 'stop']), layerId: LAYER, sectionId: SECTION, bpm: N,
    notes: arr(obj({ pitch: PITCH, start: N, length: N, vel: N }, ['pitch'])),
  }, ['action']), (c, a) => {
    const h = c.s.hook;
    switch (a.action) {
      case 'notes': {
        const l = findLayer(c.doc, c.ui, a.layerId);
        const sec = findSection(c.doc, c.ui, a.sectionId);
        const notes = auditionNotes(a, optNum(a.bpm, 'bpm') ?? sec.bpm);
        if (!h.auditionNotes) return { played: false, note: 'audition is not available in this session' };
        const staged = c.doc !== c.s.store.doc;
        const req: WormAuditionRequest = { layerId: l.id, notes, staged, doc: c.doc };
        // The hook is typed void; a host that could not play returns false.
        const ok = (h.auditionNotes(req) as unknown) !== false;
        if (!ok) return { played: false, note: `layer ${untrusted(l.name)} could not be played (it is not in the project the engine holds)` };
        return { played: true, staged, notes: notes.map((n) => centsToName(n.cents)) };
      }
      case 'play': {
        if (!h.playTransport) return { played: false, note: 'transport is not available in this session' };
        const sec = a.sectionId !== undefined ? findSection(c.s.store.doc, c.ui, a.sectionId).id : undefined;
        h.playTransport(sec);
        return { playing: true, note: c.s.hasChanges ? 'the transport plays the committed project, not staged changes' : undefined };
      }
      case 'stop':
        h.stopTransport?.();
        return { playing: false };
      default: return fail('action must be notes, play or stop');
    }
  }),

  session('ui_control', 'Teach and steer the UI without editing: highlight a control (⌖ SHOW ME: a value key, macro, module id, route, or named control), switch the visible side, toggle listening (mic) on a layer, or select a layer/section.', obj({
    action: en(['highlight', 'side', 'listen', 'select_layer', 'select_section']),
    target: obj({ layerId: S, key: S, control: S }), label: S, side: en(WORM_SIDES), on: B, layerId: LAYER, sectionId: SECTION,
  }, ['action']), (c, a) => {
    const h = c.s.hook;
    const missing = (what: string) => ({ done: false, note: `${what} is not available in this session` });
    switch (a.action) {
      case 'highlight': {
        if (!h.highlightControl) return missing('highlighting');
        const t = isObj(a.target) ? a.target : {};
        const target = { ...(t.layerId !== undefined ? { layerId: findLayer(c.doc, c.ui, t.layerId).id } : {}), ...(t.key !== undefined ? { key: text(t.key, 'key') } : {}), ...(t.control !== undefined ? { control: text(t.control, 'control') } : {}) };
        if (!target.key && !target.control) fail('highlight needs target.key or target.control');
        h.highlightControl(target, a.label === undefined ? undefined : text(a.label, 'label').slice(0, 80));
        return { done: true };
      }
      case 'side': {
        if (!h.switchSide) return missing('switching sides');
        const side = (WORM_SIDES as readonly string[]).includes(String(a.side)) ? (a.side as WormSide) : fail(`side must be one of ${WORM_SIDES.join(', ')}`);
        h.switchSide(side);
        c.s.ui.activeSides = side.split('+');
        return { done: true, side };
      }
      case 'listen': {
        if (!h.toggleListen) return missing('listening');
        const l = findLayer(c.s.store.doc, c.ui, a.layerId);
        h.toggleListen(l.id, a.on === undefined ? undefined : a.on === true);
        return { done: true, layerId: l.id };
      }
      case 'select_layer': {
        const l = findLayer(c.s.store.doc, c.ui, a.layerId);
        c.s.ui.layerId = l.id;
        c.s.ui.editStateId = l.states[0].id;
        h.selectLayer?.(l.id);
        return { done: true, layerId: l.id };
      }
      case 'select_section': {
        const sec = findSection(c.s.store.doc, c.ui, a.sectionId);
        c.s.ui.sectionId = sec.id;
        h.selectSection?.(sec.id);
        return { done: true, sectionId: sec.id };
      }
      default: return fail('action must be highlight, side, listen, select_layer or select_section');
    }
  }),
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** Tools that never write the document. */
export const READ_TOOL_NAMES: readonly string[] = TOOLS.filter((t) => t.kind !== 'write').map((t) => t.name);
export const WRITE_TOOL_NAMES: readonly string[] = TOOLS.filter((t) => t.kind === 'write').map((t) => t.name);

export interface OpenAiTool { type: 'function'; function: { name: string; description: string; parameters: Args } }

/** Every tool in OpenAI function-calling form. */
export const WORM_TOOLS: readonly OpenAiTool[] = TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));

/** The tools a mode offers the model: ASK gets read and session tools only. */
export function toolsForMode(mode: WormMode): OpenAiTool[] {
  return WORM_TOOLS.filter((t) => mode !== 'ask' || READ_TOOL_NAMES.includes(t.function.name));
}

const out = (o: Out): string => (typeof o === 'string' ? o : JSON.stringify(o));

/** Run one tool call against the session's stage. Never throws: errors come back for the model to
 *  read, and the stage is left exactly as it was. */
export function executeToolCall(s: WormSession, name: string, rawArgs: unknown): ToolResult {
  const def = BY_NAME.get(name);
  if (!def) return { ok: false, content: out({ error: `unknown tool ${name}. Tools: ${[...BY_NAME.keys()].join(', ')}` }) };
  const write = def.kind === 'write';
  if (write && s.mode === 'ask') {
    return {
      ok: false, write,
      content: out({ error: `${name} edits the project, but The Worm terminal is in read-only ASK mode. Explain the change instead, and suggest switching to DESIGN (stage and preview) or DIRECT (apply with one undo step).` }),
    };
  }
  let args: Args;
  try {
    const parsed = typeof rawArgs === 'string' ? (rawArgs.trim() ? JSON.parse(rawArgs) : {}) : rawArgs ?? {};
    args = isObj(parsed) ? parsed : fail('arguments must be a JSON object');
  } catch (e) {
    return { ok: false, write, content: out({ error: `bad arguments for ${name}: ${e instanceof Error ? e.message : String(e)}` }) };
  }
  const tx = new Tx(s.stage.workingDoc);
  const ctx: Ctx = { s, tx, get doc() { return tx.doc; }, get ui() { return s.ui; } };
  try {
    const result = def.run(ctx, args);
    if (write) applyTx(s.stage, tx);
    const lines = tx.ops.map((o) => o.summary);
    const content = write && isObj(result) && tx.ops.length && !('staged' in result) ? out({ staged: true, ...result }) : out(result);
    return { ok: true, write, content, ...(lines.length ? { lines } : {}) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, write, content: out({ error: msg, note: write ? 'nothing was staged by this call; the project is unchanged' : undefined }) };
  }
}

/** The 0..1 and real value of a key in a state (for tests and the UI's receipts). */
export function valueOf(layer: Layer, st: State, key: string): { norm: number; real: number } {
  const lay = layoutOf(layer.patch);
  const i = lay.index.get(key) ?? fail(`no value ${key}`);
  const norm = st.values[key] ?? lay.init[i];
  return { norm, real: toReal(lay.descs[i], norm) };
}
