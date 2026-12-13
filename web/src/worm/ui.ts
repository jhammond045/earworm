// The Worm's hardware co-processor terminal (docs/ui-v2/04-the-worm-agent.md §2, 05 §2.6): a docked
// rack bay (shell.worm) with a header + ASK | DESIGN | DIRECT switch, an inline KEY / PROXY fold (no
// modal), an engine-aware diagnostics strip, an OLED transcript with a staged-diff / change-receipt
// box, a 3x2 deck of action keys (HEAR, A/B, APPLY, UNDO, SHOW, STOP) and a one-line command bar.
//
// Colours follow the red/green-safe palette: violet = The Worm, cyan = diagnostics and diffs,
// amber = active / apply, coral = abort and errors, and every state also carries a glyph or text
// ("!", "■ STOP", "◐ STAGED"), never colour alone.
//
// The panel builds its DOM once. `render()` only touches the diagnostics strip, the key deck and the
// mode switch, so a half-typed command, the open settings fold and the transcript's scroll and page
// survive every document change. The pure formatting and state helpers are exported for tests.

import type { App } from '../m3/app';
import type { PresetFile } from '../presets/presets';
import type { Layer, Project } from '../project/types';
import { PPQ } from '../project/types';
import { audibleModules, voiceInfo } from './context';
import { searchManual, type ManualHit } from './manual';
import { WormClient, WormError, isKeySafeUrl, normalizeBaseUrl, type WormErrorKind } from './client';
import { WormConflictError, WormSession, commitStage, receiptState, undoReceipt, type WormAuditionRequest } from './tools';
import { OPENAI_BASE_URL, WORM_MODES } from './types';
import type {
  AuditionNote, ChangeReceipt, SessionHook, StagedPlan, ToolResult, WormMessage, WormMode, WormSettings, WormUiState,
} from './types';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================

export type KeyState = 'session' | 'saved' | 'proxy' | 'offline';

/** What kind of access The Worm has: a key in memory, a saved key, a non-OpenAI endpoint, or none. */
export function keyStateOf(s: Pick<WormSettings, 'apiKey' | 'persistKey' | 'baseUrl'>): KeyState {
  if (normalizeBaseUrl(s.baseUrl || OPENAI_BASE_URL) !== OPENAI_BASE_URL) return 'proxy';
  if (s.apiKey) return s.persistKey ? 'saved' : 'session';
  return 'offline';
}

export type OutHealth = 'ok' | 'none' | 'muted';

const SOURCE_TYPES = new Set(['partials', 'osc', 'noise', 'sampler', 'click']);
const outCache = new WeakMap<object, boolean>();

/** Whether a layer can be heard: not muted, and some source reaches a voice output (or a layer
 *  source feeds the channel). Cached per patch object: a patch is immutable once in the store. */
export function outHealthOf(layer: Layer | undefined): OutHealth {
  if (!layer) return 'none';
  if (layer.mute) return 'muted';
  let heard = outCache.get(layer.patch);
  if (heard === undefined) {
    heard = layer.patch.layerSources.length > 0
      || layer.patch.voices.some((vp) => {
        const reach = audibleModules(vp);
        return vp.modules.some((m) => SOURCE_TYPES.has(m.type) && reach.has(m.id));
      });
    outCache.set(layer.patch, heard);
  }
  return heard ? 'ok' : 'none';
}

const voiceCache = new WeakMap<object, number>();
/** Voices the layer may sound at once (cached per patch object). */
export function voicesOfLayer(layer: Layer | undefined): number {
  if (!layer) return 0;
  let v = voiceCache.get(layer.patch);
  if (v === undefined) {
    v = voiceInfo(layer.patch).voices;
    voiceCache.set(layer.patch, v);
  }
  return v;
}

export interface DiagnosticsInput {
  /** 0-based layer index: shown as L1, L2, ... */
  layerIndex: number;
  layerName: string;
  out: OutHealth;
  voices: number;
  /** A staged plan's voice count for this layer, when it differs: shown as `8 → 7 VOX`. */
  voicesAfter?: number;
  keyState: KeyState;
}

export type DiagTone = 'cyan' | 'warn' | 'violet' | 'dim';

export interface Diagnostics {
  layer: string;
  out: string;
  outOk: boolean;
  vox: string;
  key: string;
  keyTone: DiagTone;
  /** The whole strip as one line: `L1 Melody · OUT ✓ · 8 VOX · KEY: SESSION ●`. */
  text: string;
}

const KEY_TEXT: Record<KeyState, { text: string; tone: DiagTone }> = {
  session: { text: 'KEY: SESSION ●', tone: 'cyan' },
  saved: { text: 'KEY: SAVED ●', tone: 'cyan' },
  proxy: { text: 'PROXY ●', tone: 'cyan' },
  offline: { text: 'OFFLINE MANUAL ○', tone: 'dim' },
};

/** A user-authored name as one short plain line. */
export function shortName(s: string, max = 14): string {
  const t = String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, Math.max(1, max - 1))}…` : t;
}

/** The engine-aware strip: selected layer, audible-output health, voice budget, key state. */
export function formatDiagnostics(i: DiagnosticsInput): Diagnostics {
  const name = shortName(i.layerName);
  const layer = `L${i.layerIndex + 1}${name ? ` ${name}` : ''}`;
  const out = i.out === 'ok' ? 'OUT ✓' : i.out === 'muted' ? '! MUTED' : '! NO OUT';
  const vox = i.voicesAfter !== undefined && i.voicesAfter !== i.voices ? `${i.voices} → ${i.voicesAfter} VOX` : `${i.voices} VOX`;
  const k = KEY_TEXT[i.keyState];
  return { layer, out, outOk: i.out === 'ok', vox, key: k.text, keyTone: k.tone, text: `${layer} · ${out} · ${vox} · ${k.text}` };
}

export type ReceiptStatus = 'staged' | 'committed' | 'undone' | 'stale' | 'discarded';

/** STAGED while the plan waits, COMMITTED once applied, UNDONE after ↶ UNDO. A plan the project has
 *  moved on from is STALE; one replaced or thrown away is DISCARDED. */
export function receiptStatus(o: { plan: StagedPlan | null; receipt: ChangeReceipt | null; active: boolean; stale: boolean }): ReceiptStatus {
  if (o.receipt) return o.receipt.undone ? 'undone' : 'committed';
  if (!o.plan || !o.active) return 'discarded';
  return o.stale ? 'stale' : 'staged';
}

const STATUS_BADGE: Record<ReceiptStatus, string> = {
  staged: '◐ STAGED', committed: '● COMMITTED', undone: '↶ UNDONE', stale: '! STALE', discarded: '! DISCARDED',
};

export interface ReceiptInput {
  status: ReceiptStatus;
  summary: string;
  /** One plain line per staged / committed op. */
  ops: readonly string[];
  voice?: { before: number; after: number } | null;
}

export interface ReceiptLines {
  status: ReceiptStatus;
  /** Glyph + word, so the state never rests on colour: `◐ STAGED`. */
  badge: string;
  title: string;
  /** `8 → 7 VOX ▼`, `8 VOX · unchanged`, or null when unknown. */
  voice: string | null;
  /** `+ summary` per op (capped), with a final `+ N more` line when capped. */
  ops: string[];
  /** Everything above as plain text lines, for a screen reader and for tests. */
  lines: string[];
}

export function formatVoiceDelta(v: { before: number; after: number }): string {
  if (v.before === v.after) return `${v.after} VOX · unchanged`;
  return `${v.before} → ${v.after} VOX ${v.after < v.before ? '▼' : '▲'}`;
}

/** The change receipt as text: status, voice-budget delta and every op summary line. */
export function formatReceiptLines(i: ReceiptInput, maxOps = 30): ReceiptLines {
  const badge = STATUS_BADGE[i.status];
  const shown = i.ops.slice(0, maxOps).map((o) => `+ ${o}`);
  if (i.ops.length > maxOps) shown.push(`+ ${i.ops.length - maxOps} more`);
  const voice = i.voice ? formatVoiceDelta(i.voice) : null;
  const title = i.summary.replace(/\s+/g, ' ').trim() || 'no changes';
  return { status: i.status, badge, title, voice, ops: shown, lines: [`${badge} · ${title}`, ...(voice ? [`VOX ${voice}`] : []), ...shown] };
}

export interface OfflineHelpItem { id: string; title: string; snippet: string }
export interface OfflineHelp { query: string; heading: string; items: OfflineHelpItem[]; footer: string }

const OFFLINE_FOOTER = 'Add an OpenAI key or a local proxy URL (⚙ KEY) to let The Worm design and edit patches.';

/** A manual passage cut to a short readout: whole sentences when they fit, else a word boundary. */
export function snippetOf(text: string, max = 200): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const stop = Math.max(head.lastIndexOf('. '), head.lastIndexOf('; '));
  if (stop > max * 0.45) return head.slice(0, stop + 1);
  const sp = head.lastIndexOf(' ');
  return `${head.slice(0, sp > 20 ? sp : max)}…`;
}

/** Instant hardware help from `searchManual` hits: a heading, a few short items and a footer. */
export function formatOfflineHelp(query: string, hits: readonly Pick<ManualHit, 'id' | 'title' | 'text'>[], limit = 3): OfflineHelp {
  const q = shortName(query, 40);
  const items = hits.slice(0, Math.max(1, limit)).map((h) => ({ id: h.id, title: h.title, snippet: snippetOf(h.text) }));
  const heading = !q ? 'OFFLINE MANUAL · TYPE A QUESTION'
    : items.length ? `OFFLINE MANUAL · ${items.length} MATCH${items.length > 1 ? 'ES' : ''} FOR "${q}"`
      : `OFFLINE MANUAL · NO MATCH FOR "${q}"`;
  const footer = q && !items.length ? `Try a module (filter, osc), a macro, or a control name. ${OFFLINE_FOOTER}` : OFFLINE_FOOTER;
  return { query, heading, items, footer };
}

export type AbSide = 'A' | 'B';

export interface AbPreview { side: AbSide; doc: Project; label: string }

/** The next A/B step for a staged plan: A is the project as it is (`baseDoc`), B the staged
 *  `workingDoc`. From nothing (or A) the first press goes to B. */
export function nextAbPreviewDoc(plan: Pick<StagedPlan, 'baseDoc' | 'workingDoc'> | null, current: AbSide | null): AbPreview | null {
  if (!plan) return null;
  const side: AbSide = current === 'B' ? 'A' : 'B';
  return side === 'A'
    ? { side, doc: plan.baseDoc, label: 'A · CURRENT PROJECT' }
    : { side, doc: plan.workingDoc, label: 'B · STAGED PLAN' };
}

/** Keep the last `max` messages without splitting a turn: always starts at a user message. */
export function trimHistory(messages: readonly WormMessage[], max = 60): WormMessage[] {
  let m = messages.slice();
  while (m.length > max) {
    const i = m.findIndex((x, idx) => idx > 0 && x.role === 'user');
    if (i < 0) break;
    m = m.slice(i);
  }
  return m;
}

/** Strip anything that looks like an OpenAI key from text before it is shown. */
export function redactKeys(s: string): string {
  return s.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-…');
}

const ID_LIKE = /^[A-Za-z][\w.:-]{0,60}$/;
const QUIET_TOOLS = /^(list_|search_manual|get_module_catalog)/;

/** The control a tool call pointed at (`filter1.cutoff`, `macro2`, `osc1`, `route.r3`): what ⌖ SHOW highlights. */
export function highlightTargetOf(name: string, args: unknown): string | null {
  if (QUIET_TOOLS.test(name) || typeof args !== 'object' || args === null || Array.isArray(args)) return null;
  const a = args as Record<string, unknown>;
  const idOf = (v: unknown): string | null => (typeof v === 'string' && ID_LIKE.test(v) ? v : null);
  if (name === 'ui_control') {
    const t = a.target;
    if (typeof t === 'object' && t !== null) {
      const o = t as Record<string, unknown>;
      return idOf(o.key) ?? idOf(o.control) ?? idOf(o.layerId);
    }
    return null;
  }
  if (name === 'set_params' && typeof a.values === 'object' && a.values !== null) {
    return idOf(Object.keys(a.values as object)[0]);
  }
  if (name === 'set_macros' && typeof a.macros === 'object' && a.macros !== null) {
    const k = Object.keys(a.macros as object)[0];
    if (k !== undefined && /^\d+$/.test(k)) return `macro${Number(k) + 1}`;
    return idOf(k);
  }
  for (const f of ['key', 'target', 'moduleId', 'module', 'id', 'to', 'from', 'source']) {
    const v = a[f];
    const s = idOf(v) ?? (typeof v === 'object' && v !== null ? idOf((v as Record<string, unknown>).key) : null);
    if (s) return s;
  }
  return null;
}

/** A short trace-badge label for a tool call: `set_params filter1.cutoff`. */
export function toolBadgeLabel(name: string, args: unknown): string {
  const t = highlightTargetOf(name, args);
  const s = t ? `${name} ${t}` : name;
  return s.length > 30 ? `${s.slice(0, 29)}…` : s;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** A short phrase to play for ▶ HEAR: the layer's own first notes in the selected section, else a
 *  small arpeggio (melody / texture) or four hits (beat). Times are ms from now. */
export function auditionPhrase(doc: Project, sectionId: string, layer: Layer): AuditionNote[] {
  const sec = doc.sections.find((s) => s.id === sectionId) ?? doc.sections[0];
  const clip = sec?.clips[layer.id];
  if (sec && clip && clip.kind !== 'beat' && clip.notes.length) {
    const toMs = (t: number) => (sec.feel === 'grid' ? (t / PPQ) * (60000 / (sec.bpm || 120)) : t * 1000);
    const notes = [...clip.notes].sort((a, b) => a.t - b.t).slice(0, 8);
    const t0 = toMs(notes[0].t);
    const out: AuditionNote[] = [];
    for (const n of notes) {
      const startMs = toMs(n.t) - t0;
      if (startMs > 4000) break;
      out.push({ cents: n.cents, startMs: Math.round(startMs), durMs: Math.round(clamp(toMs(n.dur), 80, 1500)), vel: clamp(n.vel ?? 0.8, 0.1, 1) });
    }
    if (out.length) return out;
  }
  if (layer.kind === 'beat') return [0, 1, 2, 3].map((i) => ({ cents: 4800, startMs: i * 250, durMs: 120, vel: 0.9 }));
  return [4800, 5200, 5500, 6000].map((cents, i) => ({ cents, startMs: i * 300, durMs: 280, vel: 0.8 }));
}

/** How long a phrase sounds, ms. */
export const phraseLengthMs = (notes: readonly AuditionNote[]): number => notes.reduce((m, n) => Math.max(m, n.startMs + n.durMs), 0);

export const MODEL_CHOICES: readonly string[] = ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini'];
export const MAX_HISTORY = 60;

export interface Starter { label: string; prompt: string; mode: WormMode }

/** One-click commands for the idle readout. Each says which mode it runs in. */
export function startersFor(keyState: KeyState): Starter[] {
  if (keyState === 'offline') {
    return [
      { label: 'How does the filter work?', prompt: 'how does the filter work', mode: 'ask' },
      { label: 'What are the macros?', prompt: 'macros', mode: 'ask' },
      { label: 'How do I patch a CV route?', prompt: 'modulation route amount shaper', mode: 'ask' },
    ];
  }
  return [
    { label: 'Patch vocal intensity → filter cutoff', prompt: 'Patch my sung intensity (voice.hum or voice.effort) to the filter cutoff on this layer so singing louder opens the filter. Keep it musical.', mode: 'design' },
    { label: 'Build a 2-osc FM bass', prompt: 'Build a 2-oscillator FM bass on this layer: one oscillator phase-modulating the other, a low-pass filter, and a tight envelope. Keep the voice count high.', mode: 'design' },
    { label: 'Explain current patch', prompt: 'Explain the current patch: signal flow, what each module does, and whether anything keeps it from being heard.', mode: 'ask' },
  ];
}

export const MODE_HELP: Record<WormMode, string> = {
  ask: 'ASK: explains and diagnoses. Read-only, never edits the project.',
  design: 'DESIGN: stages edits on a private copy. HEAR, A/B, then APPLY.',
  direct: 'DIRECT: applies edits at once as one undo step, with a UNDO receipt.',
};

// =====================================================================================
// DOM helpers
// =====================================================================================

let uid = 0;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string, attrs: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k]);
  return e;
}

const CSS = `
.worm-rack .worm-head{flex:none;flex-wrap:wrap;row-gap:6px}
.ww-title{display:inline-flex;align-items:center;gap:7px;flex:1 1 0;min-width:0}
.ww-glyph{color:#edd3ff;letter-spacing:.08em;white-space:nowrap}
.ww-status{min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--hw-glass-cyan);font:700 var(--hw-fs)/1 var(--hw-mono);letter-spacing:.05em;white-space:nowrap}
.ww-pulse{color:var(--hw-glass-violet)}
.ww-pulse.lit{animation:hw-pulse 1s ease-in-out infinite}
.ww-head-tools{display:inline-flex;align-items:center;gap:4px}
.ww-modebar{flex:1 0 100%;display:flex}
.ww-modebar .seg-mini{flex:1 1 auto}
.ww-modebar .seg-mini>button{flex:1 1 0;min-width:0}
.ww-settings{flex:none;max-height:min(420px,60vh);overflow:auto;display:flex;flex-direction:column;gap:8px;padding:8px;background:#0b0813;border-bottom:1px solid #482d69;font:400 var(--hw-fs)/1.35 var(--hw-mono);color:#e2daf0}
.ww-settings[hidden]{display:none}
.ww-field{display:flex;flex-direction:column;gap:3px;min-width:0}
.ww-lbl{color:#d9c8f0;font-weight:700;letter-spacing:.05em}
.ww-row{display:flex;gap:4px;align-items:center;min-width:0}
.ww-note{color:#b3a8c9}
.ww-warn{color:var(--hw-glass-coral)}
.ww-cyan{color:var(--hw-glass-cyan)}
.ww-check{display:flex;gap:7px;align-items:center;min-height:var(--hw-target);cursor:pointer}
.ww-check input{flex:none;width:16px;height:16px;accent-color:var(--hw-amber)}
.ww-check.is-off{opacity:.55}
.worm-rack .worm-diag{flex:none;flex-wrap:wrap;row-gap:2px}
.ww-diag-l{display:inline-flex;flex-wrap:wrap;gap:0 6px}
.ww-tone-cyan{color:var(--hw-glass-cyan)}
.ww-tone-warn{color:var(--hw-glass-coral);font-weight:700}
.ww-tone-violet{color:var(--hw-glass-violet)}
.ww-tone-dim{color:#8a9ab0}
.worm-rack .worm-oled{overflow-x:hidden;overflow-y:auto;scrollbar-width:thin}
.ww-turn{display:flex;flex-direction:column;gap:7px;min-width:0}
.ww-user{color:var(--hw-glass-violet);white-space:pre-wrap;overflow-wrap:anywhere}
.ww-text{white-space:pre-wrap;overflow-wrap:anywhere}
.ww-cursor{display:inline-block;width:.55em;height:1em;margin-left:2px;vertical-align:text-bottom;background:var(--hw-glass-amber);animation:hw-pulse 1s ease-in-out infinite}
.ww-dim{color:#8a9ab0}
.ww-tools{display:flex;flex-wrap:wrap;gap:4px}
.ww-badge{padding:1px 5px;border:1px solid var(--hw-glass-cyan);border-radius:3px;color:var(--hw-glass-cyan);font:700 var(--hw-fs)/1.3 var(--hw-mono);overflow-wrap:anywhere}
.ww-badge.run{border-style:dotted}
.ww-badge.err{border:1px dashed var(--hw-coral);color:var(--hw-glass-coral)}
.worm-diff{display:flex;flex-direction:column;gap:4px;min-width:0}
.ww-diffhead{display:flex;align-items:flex-start;justify-content:space-between;gap:6px}
.ww-stamp{flex:none;padding:1px 6px;border:1px solid currentColor;border-radius:3px;font-weight:800;letter-spacing:.05em;white-space:nowrap}
.ww-stamp.staged{color:var(--hw-glass-amber)}
.ww-stamp.committed{color:var(--hw-glass-cyan);background:rgba(56,217,255,.12)}
.ww-stamp.undone{color:#8a9ab0;border-style:dashed;text-decoration:line-through}
.ww-stamp.stale,.ww-stamp.discarded{color:var(--hw-glass-coral);border-style:dashed}
.ww-title-line{overflow-wrap:anywhere;color:#e2daf0}
.ww-vox{color:var(--hw-glass-amber);font-weight:700}
.ww-ops{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:2px}
.ww-ops li{overflow-wrap:anywhere}
.ww-err{padding:6px 8px;border:1px dashed var(--hw-coral);border-radius:4px;color:var(--hw-glass-coral);white-space:pre-wrap;overflow-wrap:anywhere}
.ww-info{color:var(--hw-glass-cyan);white-space:pre-wrap;overflow-wrap:anywhere}
.ww-help{display:flex;flex-direction:column;gap:6px;padding:6px 8px;border:1px solid #354c61;border-radius:5px;background:#090d14}
.ww-help-h{color:var(--hw-glass-cyan);font-weight:800;letter-spacing:.04em;overflow-wrap:anywhere}
.ww-help-i{display:flex;flex-direction:column;gap:1px}
.ww-help-t{color:var(--hw-glass-amber);font-weight:700;overflow-wrap:anywhere}
.ww-start{display:flex;flex-direction:column;gap:4px}
.ww-start .hw-btn,.ww-act.hw-btn{justify-content:flex-start;white-space:normal;text-align:left;line-height:1.25;min-height:var(--hw-target);padding:4px 8px}
.ww-pager{flex:none;display:flex;align-items:center;justify-content:space-between;gap:6px;padding:2px 8px;background:#05070b;border-top:1px solid #1d2635;color:#8a9ab0;font:700 var(--hw-fs)/1 var(--hw-mono)}
.ww-pager[hidden]{display:none}
.worm-rack .worm-keys .hw-btn{min-width:0;padding:0 4px}
.worm-rack .hw-btn.ww-amber{border-color:var(--hw-amber);background:repeating-linear-gradient(135deg,rgba(255,159,28,.16) 0 3px,transparent 3px 7px),var(--hw-amber-dim);color:var(--hw-amber-hi);box-shadow:inset 0 0 0 1px var(--hw-amber)}
.ww-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
@media (prefers-reduced-motion: reduce){.ww-pulse.lit,.ww-cursor{animation:none}}
`;

function ensureStyle(): void {
  if (document.head.querySelector('style[data-worm-ui]')) return;
  const s = document.createElement('style');
  s.setAttribute('data-worm-ui', '');
  s.textContent = CSS;
  document.head.append(s);
}

// =====================================================================================
// The panel
// =====================================================================================

export interface WormPanelDeps {
  app: App;
  getUiState: () => WormUiState;
  sessionHook: SessionHook;
  onStatus: (msg: string) => void;
  onClose: () => void;
  /** Preview a staged document through the engine (HEAR, A/B); null puts the project back. May
   *  return a promise that settles once the engine holds `doc` (it may have to wake first): HEAR and
   *  A/B wait for it before they play, so a cold engine still sounds the staged patch. */
  onPreviewStaged?: (doc: Project | null) => void | Promise<void>;
  /** ⌖ SHOW: point at a control (`filter1.cutoff`, `macro2`, `osc1`, `route.r3`). */
  onHighlight?: (targetId: string) => void;
  /** Injected for tests or a host that wraps the client; default a fresh WormClient. */
  client?: WormClient;
  /** The user's saved presets from the Preset Library. */
  userPresets?: () => PresetFile[];
}

interface ToolBadge { name: string; label: string; state: 'run' | 'ok' | 'err' }

interface Turn {
  id: number;
  kind: 'ai' | 'manual';
  user: string;
  mode: WormMode;
  text: string;
  tools: ToolBadge[];
  plan: StagedPlan | null;
  /** The layer the plan was staged for (its voice delta belongs to it). */
  layerId: string;
  receipt: ChangeReceipt | null;
  error: string | null;
  errorKind: WormErrorKind | null;
  help: OfflineHelp | null;
  notes: { text: string; warn: boolean }[];
  status: 'streaming' | 'done' | 'aborted' | 'error';
}

const KEY_ERRORS = new Set<WormErrorKind>(['no_key', 'key_endpoint', 'auth']);
const HEAR_TAIL_MS = 1200;
const AB_HOLD_MS = 20000;
const NEW_CONFIRM_MS = 3500;

export class WormPanel {
  private readonly app: App;
  private readonly deps: WormPanelDeps;
  private readonly client: WormClient;
  private readonly container: HTMLElement;
  private readonly id = ++uid;

  private mode: WormMode = 'design';
  private running = false;
  private phase = '';
  private turns: Turn[] = [];
  /** Shown turn index, or null to follow the newest. */
  private page: number | null = null;
  private history: WormMessage[] = [];
  private session: WormSession | null = null;
  private plan: StagedPlan | null = null;
  private planTurn: Turn | null = null;
  private receipt: ChangeReceipt | null = null;
  private receiptTurn: Turn | null = null;
  private lastTarget: string | null = null;
  private ab: AbSide | null = null;
  private previewing = false;
  private auditioning = false;
  private playedTransport = false;
  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by every preview start and end: a HEAR or A/B still waiting for the engine plays only
   *  if nothing ended or replaced its preview meanwhile. */
  private previewSeq = 0;
  private newTimer: ReturnType<typeof setTimeout> | null = null;
  private newArmed = false;
  private settingsOpen = false;
  private turnSeq = 0;
  private destroyed = false;
  private lastApplied = 0;
  private renderedTurnId = -1;
  private live: { turn: Turn; node: Text; cursor: HTMLElement } | null = null;
  private stamps: { turn: Turn; el: HTMLElement }[] = [];

  // ---- elements
  private pulse!: HTMLElement;
  private statusEl!: HTMLElement;
  private modeBtns = new Map<WormMode, HTMLButtonElement>();
  private keyBtn!: HTMLButtonElement;
  private newBtn!: HTMLButtonElement;
  private settingsEl!: HTMLElement;
  private keyInput!: HTMLInputElement;
  private keyState!: HTMLElement;
  private persistBox!: HTMLInputElement;
  private modelSel!: HTMLSelectElement;
  private modelCustom!: HTMLInputElement;
  private urlInput!: HTMLInputElement;
  private urlWarn!: HTMLElement;
  private autoBox!: HTMLInputElement;
  private autoLabel!: HTMLElement;
  private diagLayer!: HTMLElement;
  private diagOut!: HTMLElement;
  private diagVox!: HTMLElement;
  private diagKey!: HTMLElement;
  private oled!: HTMLElement;
  private pager!: HTMLElement;
  private pageLbl!: HTMLElement;
  private prevBtn!: HTMLButtonElement;
  private nextBtn!: HTMLButtonElement;
  private hearBtn!: HTMLButtonElement;
  private abBtn!: HTMLButtonElement;
  private applyBtn!: HTMLButtonElement;
  private undoBtn!: HTMLButtonElement;
  private showBtn!: HTMLButtonElement;
  private stopBtn!: HTMLButtonElement;
  private input!: HTMLInputElement;
  private runBtn!: HTMLButtonElement;
  private sr!: HTMLElement;

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || e.isComposing) return;
    if (this.running) { e.preventDefault(); e.stopPropagation(); this.abort(); return; }
    if (this.settingsOpen) { e.preventDefault(); e.stopPropagation(); this.toggleSettings(false); this.keyBtn.focus(); return; }
    if (this.previewing) { e.preventDefault(); e.stopPropagation(); this.stopPreview(); this.refreshKeys(); return; }
    if (document.activeElement === this.input) { e.stopPropagation(); this.input.blur(); }
  };

  constructor(container: HTMLElement, deps: WormPanelDeps) {
    this.container = container;
    this.deps = deps;
    this.app = deps.app;
    this.client = deps.client ?? new WormClient();
    ensureStyle();
    this.build();
    container.addEventListener('keydown', this.onKeyDown);
    this.syncSettingsFields();
    this.render();
    this.renderPage();
  }

  // ---- public API --------------------------------------------------------------------------

  /** Refresh the diagnostics strip, key deck and mode switch from the current document. Never
   *  rebuilds the transcript or the settings fold, so typing, scroll and page are kept. */
  render(): void {
    if (this.destroyed) return;
    this.refreshDiagnostics();
    this.refreshModes();
    this.refreshKeys();
    this.refreshHeader();
    this.updateStamps();
    this.refreshKeyNotes();
  }

  focusInput(): void {
    this.input.focus({ preventScroll: true });
  }

  isBusy(): boolean { return this.running; }

  /** ■ STOP: end the running turn (nothing is committed) and silence any audition. */
  abort(): void {
    const wasRunning = this.running;
    if (wasRunning) this.client.abort();
    this.stopPreview();
    if (this.auditioning) {
      const layerId = this.deps.getUiState().layerId;
      this.deps.sessionHook.auditionNotes?.({ layerId, notes: [], staged: false });
      this.auditioning = false;
    }
    if (this.playedTransport) {
      this.deps.sessionHook.stopTransport?.();
      this.playedTransport = false;
    }
    this.announce(wasRunning ? '■ STOPPED · nothing was applied.' : '■ STOPPED · audition off.');
    this.refreshKeys();
    this.refreshHeader();
  }

  /** End any HEAR / A/B preview now: the engine goes back to the project (the Worm closing, PANIC). */
  endPreview(): void {
    this.stopPreview();
    if (this.destroyed) return;
    this.refreshKeys();
    this.refreshHeader();
  }

  /** The project was swapped (Open, New, Import, a demo): stop the running turn without letting it
   *  commit, end the preview and any audition, and drop the staged plan and the UNDO receipt, which
   *  both belong to the old project's store and history. The transcript stays as a record; the
   *  conversation the model sees starts over, as its ids named the old project. */
  resetForProjectSwap(): void {
    if (this.destroyed) return;
    if (this.running) this.client.abort();
    this.stopPreview();
    if (this.auditioning) {
      this.deps.sessionHook.auditionNotes?.({ layerId: this.deps.getUiState().layerId, notes: [], staged: false });
      this.auditioning = false;
    }
    this.playedTransport = false;
    if (this.newTimer) { clearTimeout(this.newTimer); this.newTimer = null; }
    this.newArmed = false;
    const hadPlan = this.plan !== null;
    this.plan = null;
    this.planTurn = null;
    this.session = null;
    this.receipt = null;
    this.receiptTurn = null;
    this.history = [];
    this.lastTarget = null;
    this.live = null;
    if (hadPlan || this.turns.length) this.note(null, 'Another project is open: the staged plan and ↶ UNDO were dropped, and the conversation starts over.', true);
    this.afterChange();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.running) this.client.abort();
    this.stopPreview();
    if (this.newTimer) clearTimeout(this.newTimer);
    this.container.removeEventListener('keydown', this.onKeyDown);
    this.container.replaceChildren();
  }

  // ---- building the DOM --------------------------------------------------------------------

  private build(): void {
    const c = this.container;
    c.replaceChildren();

    // Header: glyph + status, tools, then the mode switch on its own row.
    const head = h('div', 'worm-head');
    const title = h('span', 'ww-title');
    title.append(h('span', 'ww-glyph', '✦ THE WORM'));
    this.pulse = h('span', 'led ww-pulse', '', { 'aria-hidden': 'true' });
    this.statusEl = h('span', 'ww-status', 'IDLE');
    title.append(this.pulse, this.statusEl);

    const tools = h('span', 'ww-head-tools');
    this.keyBtn = h('button', 'hw-btn sm', '⚙ KEY', { type: 'button', 'aria-expanded': 'false', 'aria-controls': `ww-settings-${this.id}`, title: 'OpenAI key, model and endpoint' });
    this.keyBtn.addEventListener('click', () => this.toggleSettings());
    this.newBtn = h('button', 'hw-btn sm', 'NEW', { type: 'button', title: 'Start a new conversation' });
    this.newBtn.addEventListener('click', () => this.newConversation());
    const close = h('button', 'hw-btn sm', '×', { type: 'button', 'aria-label': 'Close The Worm', title: 'Close The Worm' });
    close.addEventListener('click', () => { this.stopPreview(); this.refreshKeys(); this.deps.onClose(); });
    tools.append(this.keyBtn, this.newBtn, close);

    const modebar = h('div', 'ww-modebar');
    const seg = h('div', 'seg-mini', '', { role: 'group', 'aria-label': 'Worm mode' });
    for (const m of ['ask', 'design', 'direct'] as WormMode[]) {
      const b = h('button', '', m.toUpperCase(), { type: 'button', title: MODE_HELP[m], 'aria-label': `${m.toUpperCase()}. ${MODE_HELP[m]}` });
      b.addEventListener('click', () => this.setMode(m));
      this.modeBtns.set(m, b);
      seg.append(b);
    }
    modebar.append(seg);
    head.append(title, tools, modebar);

    c.append(head, this.buildSettings(), this.buildDiag(), this.buildOled(), this.buildPager(), this.buildKeys(), this.buildCmd());
    this.sr = h('div', 'ww-sr', '', { role: 'status', 'aria-live': 'polite' });
    c.append(this.sr);
  }

  private buildSettings(): HTMLElement {
    const box = h('section', 'ww-settings', '', { id: `ww-settings-${this.id}`, hidden: '', 'aria-label': 'The Worm settings' });
    this.settingsEl = box;

    // API key
    const keyField = h('div', 'ww-field');
    const keyId = `ww-key-${this.id}`;
    keyField.append(h('label', 'ww-lbl', 'OPENAI API KEY', { for: keyId }));
    const keyRow = h('div', 'ww-row');
    this.keyInput = h('input', 'hw-input', '', { id: keyId, type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'sk-…', 'aria-describedby': `ww-keynote-${this.id}` });
    this.keyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); this.applyConnection(); } });
    this.keyInput.addEventListener('input', () => this.refreshUrlWarn());
    const setBtn = h('button', 'hw-btn sm on', 'SET', { type: 'button', title: 'Use this key' });
    setBtn.addEventListener('click', () => this.applyConnection());
    keyRow.append(this.keyInput, setBtn);
    this.keyState = h('div', 'ww-cyan');
    keyField.append(keyRow, this.keyState, h('div', 'ww-note', 'Kept in session memory only: cleared when this tab closes. Never saved in projects, presets, exports or logs.', { id: `ww-keynote-${this.id}` }));

    // Persist opt-in
    const persist = h('label', 'ww-check');
    this.persistBox = h('input', '', '', { type: 'checkbox' });
    this.persistBox.addEventListener('change', () => {
      this.client.update({ persistKey: this.persistBox.checked });
      this.announce(this.persistBox.checked ? 'Key will be remembered in this browser (local storage).' : 'Key is kept in session memory only.');
      this.syncSettingsFields();
      this.render();
    });
    persist.append(this.persistBox, h('span', '', 'Remember key in this browser'));
    const persistNote = h('div', 'ww-note', '! Off by default. On writes the key to this browser\'s local storage for this endpoint only.');

    // Model
    const modelField = h('div', 'ww-field');
    const modelId = `ww-model-${this.id}`;
    modelField.append(h('label', 'ww-lbl', 'MODEL', { for: modelId }));
    const modelRow = h('div', 'ww-row');
    this.modelSel = h('select', 'hw-input', '', { id: modelId });
    for (const m of MODEL_CHOICES) this.modelSel.append(h('option', '', m, { value: m }));
    this.modelSel.append(h('option', '', 'custom…', { value: '__custom' }));
    this.modelSel.addEventListener('change', () => {
      if (this.modelSel.value === '__custom') { this.modelCustom.hidden = false; this.modelCustom.focus(); return; }
      this.modelCustom.hidden = true;
      this.client.update({ model: this.modelSel.value });
      this.render();
    });
    this.modelCustom = h('input', 'hw-input', '', { type: 'text', placeholder: 'model name', spellcheck: 'false', 'aria-label': 'Custom model name', hidden: '' });
    const commitModel = () => {
      const v = this.modelCustom.value.trim();
      if (v) { this.client.update({ model: v }); this.announce(`Model: ${v}`); }
    };
    this.modelCustom.addEventListener('change', commitModel);
    this.modelCustom.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); commitModel(); } });
    modelRow.append(this.modelSel, this.modelCustom);
    modelField.append(modelRow);

    // Base URL
    const urlField = h('div', 'ww-field');
    const urlId = `ww-url-${this.id}`;
    urlField.append(h('label', 'ww-lbl', 'BASE URL (OPTIONAL)', { for: urlId }));
    const urlRow = h('div', 'ww-row');
    this.urlInput = h('input', 'hw-input', '', { id: urlId, type: 'text', spellcheck: 'false', placeholder: OPENAI_BASE_URL, 'aria-describedby': `ww-urlnote-${this.id}` });
    this.urlInput.addEventListener('input', () => this.refreshUrlWarn());
    this.urlInput.addEventListener('change', () => this.applyConnection());
    this.urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); this.applyConnection(); } });
    const resetUrl = h('button', 'hw-btn sm', 'OPENAI', { type: 'button', title: `Use ${OPENAI_BASE_URL}` });
    resetUrl.addEventListener('click', () => { this.urlInput.value = OPENAI_BASE_URL; this.applyConnection(); });
    urlRow.append(this.urlInput, resetUrl);
    this.urlWarn = h('div', 'ww-warn');
    urlField.append(urlRow, this.urlWarn, h('div', 'ww-note', 'Local Ollama, LM Studio or your own proxy, e.g. http://localhost:11434/v1. Changing the URL clears the OpenAI key: a key is never sent to another endpoint.', { id: `ww-urlnote-${this.id}` }));

    // Auto-audition + actions
    this.autoLabel = h('label', 'ww-check');
    this.autoBox = h('input', '', '', { type: 'checkbox' });
    this.autoBox.addEventListener('change', () => { this.client.update({ autoAudition: this.autoBox.checked }); this.announce(`Auto-audition in DESIGN ${this.autoBox.checked ? 'on' : 'off'}.`); });
    this.autoLabel.append(this.autoBox, h('span', '', 'Auto-audition in DESIGN'));

    const actions = h('div', 'ww-row');
    const clear = h('button', 'hw-btn sm', 'Clear Key', { type: 'button', title: 'Forget the API key (also removes a saved copy)' });
    clear.addEventListener('click', () => {
      this.client.clearKey();
      this.keyInput.value = '';
      this.announce('API key cleared.');
      this.syncSettingsFields();
      this.render();
    });
    const done = h('button', 'hw-btn sm', 'DONE', { type: 'button' });
    done.addEventListener('click', () => { this.toggleSettings(false); this.keyBtn.focus(); });
    actions.append(clear, done);

    box.append(keyField, persist, persistNote, modelField, urlField, this.autoLabel, actions);
    return box;
  }

  private buildDiag(): HTMLElement {
    const d = h('div', 'worm-diag', '', { role: 'group', 'aria-label': 'Engine diagnostics' });
    const left = h('span', 'ww-diag-l');
    this.diagLayer = h('span', 'ww-tone-cyan');
    this.diagOut = h('span', 'ww-tone-cyan');
    this.diagVox = h('span', 'ww-tone-cyan');
    left.append(this.diagLayer, h('span', 'ww-tone-dim', '·', { 'aria-hidden': 'true' }), this.diagOut, h('span', 'ww-tone-dim', '·', { 'aria-hidden': 'true' }), this.diagVox);
    this.diagKey = h('span', 'ww-tone-cyan');
    d.append(left, this.diagKey);
    return d;
  }

  private buildOled(): HTMLElement {
    this.oled = h('div', 'worm-oled', '', { tabindex: '0', role: 'log', 'aria-label': 'The Worm readout', 'aria-live': 'off' });
    return this.oled;
  }

  private buildPager(): HTMLElement {
    this.pager = h('div', 'ww-pager', '', { hidden: '', role: 'group', 'aria-label': 'Readout pages' });
    this.prevBtn = h('button', 'hw-btn sm', '◂', { type: 'button', 'aria-label': 'Previous page' });
    this.nextBtn = h('button', 'hw-btn sm', '▸', { type: 'button', 'aria-label': 'Next page' });
    this.pageLbl = h('span', '', 'PG 1/1');
    this.prevBtn.addEventListener('click', () => this.gotoPage(this.currentIndex() - 1));
    this.nextBtn.addEventListener('click', () => this.gotoPage(this.currentIndex() + 1));
    this.pager.append(this.prevBtn, this.pageLbl, this.nextBtn);
    return this.pager;
  }

  private buildKeys(): HTMLElement {
    const keys = h('div', 'worm-keys', '', { role: 'group', 'aria-label': 'Worm actions' });
    const key = (label: string, fn: () => void, title: string) => {
      const b = h('button', 'hw-btn sm', label, { type: 'button', title });
      b.addEventListener('click', fn);
      return b;
    };
    this.hearBtn = key('▶ HEAR', () => { void this.hear(); }, 'Play the staged plan, or this layer\'s sound');
    this.abBtn = key('A/B', () => { void this.toggleAb(); }, 'Switch between the project (A) and the staged plan (B)');
    this.applyBtn = key('✓ APPLY', () => this.apply(), 'Apply the staged plan as one undo step');
    this.undoBtn = key('↶ UNDO', () => this.undo(), 'Undo the last Worm change (only while it is the newest edit)');
    this.showBtn = key('⌖ SHOW', () => this.show(), 'Highlight the control The Worm last mentioned');
    this.stopBtn = key('■ STOP', () => this.abort(), 'Stop the request and any audition');
    keys.append(this.hearBtn, this.abBtn, this.applyBtn, this.undoBtn, this.showBtn, this.stopBtn);
    return keys;
  }

  private buildCmd(): HTMLElement {
    const cmd = h('div', 'worm-cmd');
    this.input = h('input', '', '', { type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Command line', placeholder: 'Describe a sound, route, or ask how a module works…' });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void this.submit(); }
    });
    this.runBtn = h('button', 'hw-btn violet-on sm', 'RUN', { type: 'button', title: 'Send (Enter)' });
    this.runBtn.addEventListener('click', () => void this.submit());
    cmd.append(this.input, this.runBtn);
    return cmd;
  }

  // ---- header, mode, settings --------------------------------------------------------------

  private setMode(m: WormMode): void {
    this.mode = m;
    this.refreshModes();
    this.announce(`Mode ${m.toUpperCase()} · ${MODE_HELP[m]}`);
    this.renderPageIfIdle();
  }

  private refreshModes(): void {
    for (const m of WORM_MODES) {
      const b = this.modeBtns.get(m);
      if (!b) continue;
      const on = m === this.mode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  private refreshHeader(): void {
    const label = this.running ? (this.phase || 'WORKING') : this.previewing ? (this.ab ? `A/B · ${this.ab}` : 'PREVIEW') : this.livePlan() ? 'STAGED' : 'IDLE';
    if (this.statusEl.textContent !== label) this.statusEl.textContent = label;
    this.pulse.classList.toggle('lit', this.running);
    this.runBtn.disabled = this.running;
    this.newBtn.textContent = this.newArmed ? 'NEW?' : 'NEW';
    this.newBtn.title = this.newArmed ? 'Press again to discard the staged plan and start over' : 'Start a new conversation';
    const placeholder = this.client.ready
      ? 'Describe a sound, route, or ask how a module works…'
      : 'Ask the offline manual, e.g. "how does the filter work?"';
    if (this.input.placeholder !== placeholder) this.input.placeholder = placeholder;
  }

  private toggleSettings(force?: boolean): void {
    const open = force ?? !this.settingsOpen;
    this.settingsOpen = open;
    this.settingsEl.hidden = !open;
    this.keyBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    this.keyBtn.classList.toggle('on', open);
    if (open) {
      this.syncSettingsFields();
      this.keyInput.focus({ preventScroll: true });
    }
  }

  /** Copy the client's settings into the fold's fields (never the key itself). */
  private syncSettingsFields(): void {
    const s = this.client.settings;
    this.persistBox.checked = s.persistKey;
    this.autoBox.checked = s.autoAudition;
    const known = MODEL_CHOICES.includes(s.model);
    this.modelSel.value = known ? s.model : '__custom';
    this.modelCustom.hidden = known;
    if (!known) this.modelCustom.value = s.model;
    this.urlInput.value = s.baseUrl;
    this.refreshKeyNotes();
    this.refreshUrlWarn();
  }

  private refreshKeyNotes(): void {
    const s = this.client.settings;
    const ks = keyStateOf(s);
    const txt = !this.client.hasKey
      ? (ks === 'proxy' ? 'KEY: none · using the endpoint below without a key (proxy).' : 'KEY: none · offline manual only.')
      : `KEY: loaded · ${s.persistKey ? 'saved in this browser' : 'session memory'} · for ${s.baseUrl}`;
    if (this.keyState.textContent !== txt) this.keyState.textContent = txt;
    this.autoLabel.classList.toggle('is-off', this.mode !== 'design');
    this.autoLabel.title = this.mode !== 'design' ? 'Applies when the mode is DESIGN' : '';
  }

  private refreshUrlWarn(): void {
    const typed = normalizeBaseUrl(this.urlInput.value || OPENAI_BASE_URL);
    const changing = typed !== this.client.settings.baseUrl;
    const keyed = this.client.hasKey || !!this.keyInput.value.trim();
    const insecure = keyed && !isKeySafeUrl(typed);
    const msg = insecure
      ? '! This is plain http:// to another machine: The Worm will not send an API key there. Use https://, or http://localhost for a proxy on this machine.'
      : changing && this.client.hasKey && !this.keyInput.value.trim() ? '! Applying this URL clears the OpenAI key. Type a key for the new endpoint to keep one.' : '';
    if (this.urlWarn.textContent !== msg) this.urlWarn.textContent = msg;
  }

  /** Apply the URL and key fields together, so a key is always bound to the URL beside it. */
  private applyConnection(): void {
    const url = this.urlInput.value.trim() || OPENAI_BASE_URL;
    const key = this.keyInput.value.trim();
    const cur = this.client.settings;
    const urlChanged = normalizeBaseUrl(url) !== cur.baseUrl;
    const patch: Partial<WormSettings> = {};
    if (urlChanged) patch.baseUrl = url;
    if (key) patch.apiKey = key;
    if (!Object.keys(patch).length) {
      // A blur-triggered apply and the SET click that follows it arrive together: stay quiet on the second.
      if (Date.now() - this.lastApplied > 600) this.announce(key ? 'No change.' : 'Type a key first.');
      return;
    }
    this.lastApplied = Date.now();
    const hadKey = this.client.hasKey;
    this.client.update(patch);
    this.keyInput.value = '';
    this.syncSettingsFields();
    let msg: string;
    if (key) msg = `✓ Key set for ${this.client.settings.baseUrl}.`;
    else if (hadKey && !this.client.hasKey) msg = '! Base URL changed: the API key was cleared (keys never follow a new endpoint). Enter a key for it if it needs one.';
    else msg = `Base URL: ${this.client.settings.baseUrl}`;
    this.announce(msg);
    this.render();
    this.renderPageIfIdle();
  }

  // ---- diagnostics, keys -------------------------------------------------------------------

  private livePlan(): StagedPlan | null {
    const p = this.plan;
    return p && this.app.store.doc === p.baseDoc ? p : null;
  }

  private refreshDiagnostics(): void {
    const ui = this.deps.getUiState();
    const doc = this.app.doc;
    const index = Math.max(0, doc.layers.findIndex((l) => l.id === ui.layerId));
    const layer = doc.layers[index];
    const plan = this.livePlan();
    const after = plan && this.planTurn && this.planTurn.layerId === layer?.id ? plan.voiceDelta.after : undefined;
    const d = formatDiagnostics({
      layerIndex: index, layerName: layer?.name ?? '', out: outHealthOf(layer), voices: voicesOfLayer(layer),
      voicesAfter: after, keyState: keyStateOf(this.client.settings),
    });
    this.setText(this.diagLayer, d.layer);
    this.setText(this.diagOut, d.out);
    this.diagOut.className = d.outOk ? 'ww-tone-cyan' : 'ww-tone-warn';
    this.setText(this.diagVox, d.vox);
    this.setText(this.diagKey, d.key);
    this.diagKey.className = `ww-tone-${d.keyTone}`;
  }

  private setText(el: HTMLElement, t: string): void {
    if (el.textContent !== t) el.textContent = t;
  }

  private refreshKeys(): void {
    const plan = this.plan;
    const live = this.livePlan();
    const stale = !!plan && !live;
    const set = (b: HTMLButtonElement, enabled: boolean, title: string) => {
      b.disabled = !enabled;
      b.title = title;
    };
    set(this.hearBtn, true, live ? 'Play the staged plan through the engine' : 'Play a short phrase on the selected layer');
    set(this.abBtn, !!live, live ? 'Switch between the project (A) and the staged plan (B)' : 'Needs a staged DESIGN plan');
    set(this.applyBtn, !!live && !this.running, live ? 'Apply the staged plan as one undo step' : stale ? 'The project changed since staging. Ask again.' : 'Nothing staged');
    // Read from the history each time: Ctrl+Z, then Redo, puts the receipt's step back on top.
    const canUndo = !!this.receipt && receiptState(this.app.store, this.receipt) === 'applied' && !this.running;
    set(this.undoBtn, canUndo, canUndo ? `Undo "${this.receipt!.summary}"` : 'No Worm change to undo');
    set(this.showBtn, !!this.lastTarget, this.lastTarget ? `Highlight ${this.lastTarget}` : 'The Worm has not mentioned a control yet');
    const stoppable = this.running || this.previewing || this.auditioning;
    set(this.stopBtn, stoppable, stoppable ? 'Stop the request and any audition' : 'Nothing running');
    this.applyBtn.classList.toggle('ww-amber', !!live && !this.running);
    this.hearBtn.classList.toggle('cyan-on', this.previewing && this.ab !== 'A');
    this.abBtn.classList.toggle('violet-on', this.ab !== null);
    this.abBtn.setAttribute('aria-pressed', this.ab ? 'true' : 'false');
    this.abBtn.textContent = this.ab ? `A/B · ${this.ab}` : 'A/B';
    this.stopBtn.classList.toggle('rec-on', stoppable);
  }

  // ---- HEAR / A/B / APPLY / UNDO / SHOW ----------------------------------------------------

  private playPhrase(doc: Project, staged: boolean): number {
    const ui = this.deps.getUiState();
    const layer = doc.layers.find((l) => l.id === ui.layerId) ?? doc.layers[0];
    if (!layer) { this.announce('! No layer to audition.'); return 0; }
    const notes = auditionPhrase(doc, ui.sectionId, layer);
    const hook = this.deps.sessionHook;
    if (!hook.auditionNotes) { this.announce('! Audition is not available in this session.'); return 0; }
    // The document goes with the request, so the host plays this layer as `doc` has it.
    const req: WormAuditionRequest = { layerId: layer.id, notes, staged, doc };
    hook.auditionNotes(req);
    this.auditioning = true;
    return phraseLengthMs(notes);
  }

  private armPreviewTimer(ms: number): void {
    if (this.previewTimer) clearTimeout(this.previewTimer);
    this.previewTimer = setTimeout(() => {
      this.previewTimer = null;
      this.auditioning = false;
      if (this.previewing) { this.stopPreview(); this.announce('Preview ended · project restored.'); }
      this.refreshKeys();
      this.refreshHeader();
    }, ms);
  }

  /** Stop previewing a staged document: the engine goes back to the project. */
  private stopPreview(): void {
    if (this.previewTimer) { clearTimeout(this.previewTimer); this.previewTimer = null; }
    this.previewSeq++;
    if (this.previewing) {
      this.previewing = false;
      void this.deps.onPreviewStaged?.(null);
    }
    this.ab = null;
  }

  /** Put `doc` in the engine and wait until it is there (waking the engine first if need be). False
   *  when the preview was ended or replaced while waiting: then nothing should play. */
  private async startPreview(doc: Project): Promise<boolean> {
    const seq = ++this.previewSeq;
    try {
      await this.deps.onPreviewStaged?.(doc);
    } catch (e) {
      if (seq === this.previewSeq) this.announce(`! The preview could not load: ${redactKeys(e instanceof Error ? e.message : String(e))}`);
      return false;
    }
    return seq === this.previewSeq && this.previewing && !this.destroyed;
  }

  private async hear(): Promise<void> {
    const plan = this.livePlan();
    if (plan) {
      if (this.previewTimer) { clearTimeout(this.previewTimer); this.previewTimer = null; }
      this.previewing = true;
      this.ab = 'B';
      this.announce('▶ HEAR · staged plan (B)');
      this.refreshKeys();
      this.refreshHeader();
      // Wait for the engine to hold the staged document (a cold engine wakes on the project first).
      if (!(await this.startPreview(plan.workingDoc))) return;
      const len = this.playPhrase(plan.workingDoc, true);
      this.armPreviewTimer(len + HEAR_TAIL_MS);
    } else {
      this.stopPreview();
      if (this.plan) this.announce('! The staged plan is stale (the project changed). Playing the current sound.');
      const len = this.playPhrase(this.app.doc, false);
      if (len) {
        this.announce('▶ HEAR · current layer');
        this.armPreviewTimer(len + HEAR_TAIL_MS);
      }
    }
    this.refreshKeys();
    this.refreshHeader();
  }

  private async toggleAb(): Promise<void> {
    const plan = this.livePlan();
    const next = nextAbPreviewDoc(plan, this.ab);
    if (!plan || !next) { this.announce('! A/B needs a staged DESIGN plan.'); return; }
    if (this.previewTimer) { clearTimeout(this.previewTimer); this.previewTimer = null; }
    this.ab = next.side;
    this.previewing = true;
    this.announce(`A/B · ${next.label}`);
    this.refreshKeys();
    this.refreshHeader();
    if (!(await this.startPreview(next.doc))) return;
    this.playPhrase(next.doc, next.side === 'B');
    this.armPreviewTimer(AB_HOLD_MS);
  }

  private apply(): void {
    const plan = this.livePlan();
    const turn = this.planTurn;
    if (!plan) {
      this.announce('! Nothing staged to apply, or the project changed since it was staged. Ask again.');
      return;
    }
    this.stopPreview();
    try {
      const receipt = commitStage(this.app.store, plan, `The Worm: ${plan.summary}`.slice(0, 120));
      this.receipt = receipt;
      this.receiptTurn = turn;
      if (turn) turn.receipt = receipt;
      this.plan = null;
      this.session = null;
      this.app.refreshAll();
      this.announce(`✓ Applied: ${plan.summary} · one undo step.`);
    } catch (e) {
      const conflict = e instanceof WormConflictError;
      if (conflict) { this.plan = null; this.session = null; }
      this.note(turn, `! ${redactKeys(e instanceof Error ? e.message : String(e))}`, true);
      this.announce(conflict ? '! The project changed while The Worm was working. Nothing was applied.' : '! Could not apply the plan.');
    }
    this.afterChange();
  }

  private undo(): void {
    const r = this.receipt;
    if (!r) return;
    const wasUndone = r.undone;
    if (receiptState(this.app.store, r) === 'undone' && !wasUndone) {
      this.note(this.receiptTurn, '! That change is no longer applied (it was undone with Ctrl+Z).', true);
      this.announce('! That change is no longer applied.');
      this.afterChange();
      return;
    }
    const res = undoReceipt(this.app.store, r);
    if (res.ok) this.app.refreshAll();
    this.note(this.receiptTurn, res.ok ? `↶ ${res.message}` : `! ${res.message}`, !res.ok);
    this.announce(res.ok ? `↶ ${res.message}` : `! ${res.message}`);
    this.afterChange();
  }

  private show(): void {
    const t = this.lastTarget;
    if (!t) return;
    if (this.deps.onHighlight) this.deps.onHighlight(t);
    else if (this.deps.sessionHook.highlightControl) this.deps.sessionHook.highlightControl({ layerId: this.deps.getUiState().layerId, key: t }, t);
    else { this.announce('! Highlighting is not available in this session.'); return; }
    this.announce(`⌖ SHOW · ${t}`);
  }

  private afterChange(): void {
    this.render();
    this.renderPage();
  }

  // ---- conversation ------------------------------------------------------------------------

  private newConversation(): void {
    if (this.plan && !this.newArmed) {
      this.newArmed = true;
      this.newTimer = setTimeout(() => { this.newArmed = false; this.newTimer = null; this.refreshHeader(); }, NEW_CONFIRM_MS);
      this.announce('NEW will discard the staged plan. Press NEW again to confirm.');
      this.refreshHeader();
      return;
    }
    if (this.newTimer) { clearTimeout(this.newTimer); this.newTimer = null; }
    this.newArmed = false;
    if (this.running) this.client.abort();
    this.stopPreview();
    this.turns = [];
    this.page = null;
    this.history = [];
    this.session = null;
    this.plan = null;
    this.planTurn = null;
    this.receipt = null;
    this.receiptTurn = null;
    this.lastTarget = null;
    this.live = null;
    this.announce('New conversation.');
    this.afterChange();
    this.focusInput();
  }

  private async submit(raw?: string): Promise<void> {
    const text = (raw ?? this.input.value).trim();
    if (!text) return;
    if (this.running) { this.announce('! The Worm is busy. Press ■ STOP first.'); return; }
    this.input.value = '';
    this.page = null;
    if (!this.client.ready) { this.offlineAnswer(text); return; }
    await this.runTurn(text);
  }

  private newTurn(kind: Turn['kind'], user: string): Turn {
    const turn: Turn = {
      id: ++this.turnSeq, kind, user, mode: this.mode, text: '', tools: [], plan: null, layerId: this.deps.getUiState().layerId,
      receipt: null, error: null, errorKind: null, help: null, notes: [], status: 'streaming',
    };
    this.turns.push(turn);
    return turn;
  }

  /** No key and the default endpoint: answer from the built-in manual, no network. */
  private offlineAnswer(text: string): void {
    const turn = this.newTurn('manual', text);
    turn.status = 'done';
    turn.help = formatOfflineHelp(text, searchManual(text, 5));
    this.announce(turn.help.heading);
    this.afterChange();
  }

  private async runTurn(text: string): Promise<void> {
    const app = this.app;
    const mode = this.mode;
    const ui = this.deps.getUiState();
    const turn = this.newTurn('ai', text);
    const reuse = mode === 'design' && this.session !== null && this.livePlan() !== null && this.session.stage.baseDoc === app.store.doc;
    if (mode === 'design' && !reuse && this.plan) this.dropPlan();
    const session = reuse ? this.session! : new WormSession(app.store, {
      mode, ui, hook: this.deps.sessionHook, userPresets: this.deps.userPresets,
    });
    session.ui = { ...ui, activeSides: [...ui.activeSides] };
    if (mode === 'design') this.session = session;
    this.running = true;
    this.phase = 'THINKING';
    this.live = null;
    this.announce(`${mode.toUpperCase()} · working…`);
    this.afterChange();
    const startAuto = () => this.client.settings.autoAudition && mode === 'design';
    let planned = false;
    try {
      const result = await this.client.runTurn({
        store: app.store, mode, ui, prompt: text, history: this.history, hook: this.deps.sessionHook, session,
        callbacks: {
          onRound: (n) => { this.phase = n > 1 ? `ROUND ${n}` : 'THINKING'; this.refreshHeader(); },
          onText: (d) => {
            this.phase = 'STREAMING';
            turn.text += d;
            this.streamText(turn);
          },
          onToolCall: (name, args) => {
            this.phase = `TOOL ${name}`;
            turn.tools.push({ name, label: toolBadgeLabel(name, args), state: 'run' });
            const t = highlightTargetOf(name, args);
            if (t) this.lastTarget = t;
            if (name === 'audition') {
              this.auditioning = true;
              if ((args as { action?: unknown } | null)?.action === 'play') this.playedTransport = true;
            }
            this.refreshHeader();
            this.refreshKeys();
            this.renderPage();
          },
          onToolResult: (name, r: ToolResult) => {
            const b = [...turn.tools].reverse().find((x) => x.name === name && x.state === 'run');
            if (b) b.state = r.ok ? 'ok' : 'err';
            this.renderPage();
          },
          onPlan: (plan) => {
            planned = true;
            this.setPlan(plan, turn);
            this.renderPage();
          },
          onReceipt: (r) => {
            this.receipt = r;
            this.receiptTurn = turn;
            turn.receipt = r;
            app.refreshAll();
          },
        },
      });
      if (result.stopped !== 'aborted') this.history = trimHistory(result.messages, MAX_HISTORY);
      if (result.text) turn.text = result.text;
      if (result.plan) {
        turn.plan = result.plan;
        if (mode === 'design' && !planned) this.setPlan(result.plan, turn);
      }
      if (result.receipt) { turn.receipt = result.receipt; this.receipt = result.receipt; this.receiptTurn = turn; }
      if (result.error) turn.error = `! ${redactKeys(result.error)}`;
      turn.status = result.stopped === 'aborted' ? 'aborted' : result.error ? 'error' : 'done';
      if (result.stopped === 'aborted') turn.notes.push({ text: '■ STOPPED · nothing was applied.', warn: true });
      this.announce(this.summaryLine(turn));
    } catch (e) {
      turn.status = 'error';
      turn.error = `! ${redactKeys(e instanceof Error ? e.message : String(e))}`;
      turn.errorKind = e instanceof WormError ? e.kind : null;
      if (!this.input.value) this.input.value = text;
      this.announce(turn.error);
    } finally {
      this.running = false;
      this.phase = '';
      this.live = null;
      this.session = this.plan ? this.session : null;
      if (!this.destroyed) {
        this.afterChange();
        if (planned && startAuto() && this.livePlan()) void this.hear();
      }
    }
  }

  private summaryLine(turn: Turn): string {
    if (turn.error) return turn.error;
    if (turn.status === 'aborted') return '■ STOPPED · nothing was applied.';
    if (turn.receipt) return `✓ Applied: ${turn.receipt.summary.replace(/^The Worm: /, '')} · ↶ UNDO available.`;
    if (this.plan && this.planTurn === turn) return `◐ STAGED · ${this.plan.ops.length} op${this.plan.ops.length === 1 ? '' : 's'} · ▶ HEAR / A/B / ✓ APPLY`;
    return 'Done.';
  }

  private setPlan(plan: StagedPlan, turn: Turn): void {
    this.stopPreview();
    this.plan = plan;
    this.planTurn = turn;
    turn.plan = plan;
    this.ab = null;
  }

  private dropPlan(): void {
    this.stopPreview();
    this.plan = null;
    this.planTurn = null;
    this.session = null;
  }

  private note(turn: Turn | null, text: string, warn: boolean): void {
    const t = turn ?? this.turns[this.turns.length - 1] ?? this.newTurn('manual', '');
    t.notes.push({ text, warn });
    if (t.kind === 'manual' && !t.help) t.status = 'done';
  }

  // ---- transcript --------------------------------------------------------------------------

  private currentIndex(): number {
    return Math.min(this.turns.length - 1, Math.max(0, this.page ?? this.turns.length - 1));
  }

  private gotoPage(i: number): void {
    if (!this.turns.length) return;
    const n = Math.min(this.turns.length - 1, Math.max(0, i));
    this.page = n === this.turns.length - 1 ? null : n;
    this.renderPage();
  }

  /** Repaint the idle card (its text depends on the key state and mode) when nothing else is shown. */
  private renderPageIfIdle(): void {
    if (!this.turns.length) this.renderPage();
  }

  private atBottom(): boolean {
    const o = this.oled;
    return o.scrollHeight - o.scrollTop - o.clientHeight < 24;
  }

  /** Append streamed text to the live node without rebuilding the page. */
  private streamText(turn: Turn): void {
    const shown = this.turns[this.currentIndex()];
    if (!this.live || this.live.turn !== turn || shown !== turn) {
      this.refreshHeader();
      return;
    }
    const stick = this.atBottom();
    this.live.node.data = turn.text;
    if (stick) this.oled.scrollTop = this.oled.scrollHeight;
    this.refreshHeader();
  }

  private renderPage(): void {
    if (this.destroyed) return;
    const o = this.oled;
    const idx = this.turns.length ? this.currentIndex() : -1;
    const turn = idx >= 0 ? this.turns[idx] : null;
    const samePage = (turn?.id ?? 0) === this.renderedTurnId;
    const prevTop = o.scrollTop;
    const stick = samePage && this.atBottom();
    this.stamps = [];
    this.live = null;
    const body = turn ? this.buildTurn(turn) : this.buildIdle();
    o.replaceChildren(body);
    this.renderedTurnId = turn?.id ?? 0;
    if (!samePage) o.scrollTop = turn && this.page === null ? o.scrollHeight : 0;
    else o.scrollTop = stick ? o.scrollHeight : prevTop;
    // pager
    const many = this.turns.length > 1;
    this.pager.hidden = !many;
    if (many) {
      this.pageLbl.textContent = `PG ${idx + 1}/${this.turns.length}${this.page === null ? ' · LIVE' : ''}`;
      this.prevBtn.disabled = idx <= 0;
      this.nextBtn.disabled = idx >= this.turns.length - 1;
    }
    this.refreshKeys();
    this.refreshHeader();
  }

  private buildIdle(): HTMLElement {
    const root = h('div', 'ww-turn');
    const ks = keyStateOf(this.client.settings);
    const ui = this.deps.getUiState();
    const layer = this.app.doc.layers.find((l) => l.id === ui.layerId) ?? this.app.doc.layers[0];
    const where = layer ? `L${this.app.doc.layers.indexOf(layer) + 1} ${shortName(layer.name)}` : 'the project';
    root.append(h('div', 'ww-dim', `STAGED TRANSACTION ENGINE · MODE: ${this.mode.toUpperCase()}`));
    if (ks === 'offline') {
      root.append(h('div', 'ww-text', `OFFLINE MANUAL · No API key. Type a question below to search Earworm's built-in guide, with no network. Add an OpenAI key or a local proxy to let The Worm design sounds on ${where}.`));
      root.append(this.settingsButton('⚙ ADD OPENAI KEY OR PROXY'));
    } else {
      root.append(h('div', 'ww-text', `Ready on ${where}. ${MODE_HELP[this.mode]}`));
    }
    root.append(h('div', 'ww-info', ks === 'offline' ? 'Try:' : 'Quick commands:'));
    const list = h('div', 'ww-start');
    for (const s of startersFor(ks)) {
      const b = h('button', 'hw-btn sm violet-on', `${s.mode.toUpperCase()} ▸ ${s.label}`, { type: 'button' });
      b.addEventListener('click', () => {
        if (this.running) return;
        this.setMode(s.mode);
        void this.submit(s.prompt);
      });
      list.append(b);
    }
    root.append(list);
    return root;
  }

  private settingsButton(label: string): HTMLButtonElement {
    const b = h('button', 'hw-btn sm on ww-act', label, { type: 'button' });
    b.addEventListener('click', () => this.toggleSettings(true));
    return b;
  }

  private buildTurn(turn: Turn): HTMLElement {
    const root = h('div', 'ww-turn');
    if (turn.user) root.append(h('div', 'ww-user', `❯ ${turn.user}`));
    if (turn.tools.length) {
      const row = h('div', 'ww-tools', '', { role: 'list', 'aria-label': 'Tool calls' });
      for (const t of turn.tools) {
        const glyph = t.state === 'ok' ? '✓' : t.state === 'err' ? '!' : '…';
        row.append(h('span', `ww-badge ${t.state}`, `${glyph} ${t.label}`, { role: 'listitem' }));
      }
      root.append(row);
    }
    if (turn.kind === 'ai' && (turn.text || turn.status === 'streaming')) {
      const t = h('div', 'ww-text');
      const node = document.createTextNode(turn.text);
      t.append(node);
      if (turn.status === 'streaming') {
        const cursor = h('span', 'ww-cursor', '', { 'aria-hidden': 'true' });
        t.append(cursor);
        this.live = { turn, node, cursor };
      }
      root.append(t);
    }
    if (turn.help) root.append(this.buildHelp(turn.help));
    if (turn.plan || turn.receipt) root.append(this.buildDiff(turn));
    for (const n of turn.notes) root.append(h('div', n.warn ? 'ww-err' : 'ww-info', n.text));
    if (turn.error) {
      root.append(h('div', 'ww-err', turn.error, { role: 'alert' }));
      if (turn.errorKind && KEY_ERRORS.has(turn.errorKind)) root.append(this.settingsButton('⚙ OPEN KEY / PROXY SETTINGS'));
    }
    return root;
  }

  private buildHelp(help: OfflineHelp): HTMLElement {
    const box = h('div', 'ww-help');
    box.append(h('div', 'ww-help-h', help.heading));
    for (const it of help.items) {
      const row = h('div', 'ww-help-i');
      row.append(h('div', 'ww-help-t', it.title), h('div', 'ww-text', it.snippet));
      box.append(row);
    }
    box.append(h('div', 'ww-dim', help.footer));
    if (keyStateOf(this.client.settings) === 'offline') box.append(this.settingsButton('⚙ ADD OPENAI KEY OR PROXY'));
    return box;
  }

  private statusOf(turn: Turn): ReceiptStatus {
    return receiptStatus({
      plan: turn.plan, receipt: turn.receipt, active: this.plan !== null && this.plan === turn.plan,
      stale: !!this.plan && this.plan === turn.plan && this.app.store.doc !== this.plan.baseDoc,
    });
  }

  private buildDiff(turn: Turn): HTMLElement {
    const status = this.statusOf(turn);
    const f = formatReceiptLines({
      status, summary: turn.receipt?.summary.replace(/^The Worm: /, '') ?? turn.plan?.summary ?? '',
      ops: turn.receipt ? turn.receipt.lines : (turn.plan?.ops.map((o) => o.summary) ?? []),
      voice: turn.plan?.voiceDelta ?? null,
    });
    const box = h('div', 'worm-diff', '', { role: 'group', 'aria-label': 'Change receipt' });
    const head = h('div', 'ww-diffhead');
    const stamp = h('span', `ww-stamp ${f.status}`, f.badge);
    head.append(h('span', 'ww-title-line', f.title), stamp);
    box.append(head);
    if (f.voice) box.append(h('div', 'ww-vox', `VOX ${f.voice}`));
    const ul = h('ul', 'ww-ops');
    for (const o of f.ops) ul.append(h('li', '', o));
    box.append(ul);
    this.stamps.push({ turn, el: stamp });
    return box;
  }

  /** Re-read each shown stamp (a plan can go stale, a receipt can be undone) without a rebuild. */
  private updateStamps(): void {
    for (const t of new Set(this.stamps.map((x) => x.turn.receipt))) if (t) receiptState(this.app.store, t);
    for (const s of this.stamps) {
      const st = this.statusOf(s.turn);
      const badge = formatReceiptLines({ status: st, summary: '', ops: [] }).badge;
      if (s.el.textContent !== badge) {
        s.el.textContent = badge;
        s.el.className = `ww-stamp ${st}`;
      }
    }
  }

  private announce(msg: string): void {
    this.sr.textContent = msg;
    this.deps.onStatus(msg);
  }
}
