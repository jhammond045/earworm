// Main's structured SYNTH tab (docs/ui-v2/02 §3, 05 "True 100% Main <-> Patch parity").
//
// Everything Patch does with cables, Main does with lists: the same commands on the same store,
// the same Routing Capability API (synth/capability.ts) that Patch's jack highlighting uses, so an
// edit made here shows up on Patch at once and the other way round. Four compact pages fit the
// Right Sound Console with no scrolling: `MODS | WIRE | ROUTES | FX` (plus a kit slot bar on a
// beat layer). Anything longer than its bay is paged with a `‹ n/m ›` stepper, never scrolled.
//
// Stable DOM: pages rebuild only when the patch's structure or the selection changes (an object
// identity check on `layer.patch` and a short signature), never on a value edit, so a knob under a
// finger is never replaced. Live parts (modulation dots, route output bars) are imperative and
// run from `frame()`.

import { ALL_DESCS, DESC_ID } from '../gen/modules';
import { M_LIVE, M_ROUTES, M_STORED } from '../m1/protocol';
import { SLOT_NAMES } from '../m2/sounds';
import type { App } from '../m3/app';
import { commands, type CommandArgs, type CommandName } from '../project/commands';
import { applyOps } from '../project/patch';
import type { Layer, Section } from '../project/types';
import { HardwareKnob } from '../ui/knob';
import { SpectralBars } from '../ui/scope';
import { canConnectAudio, canConnectMod, detectAudibleModules, listCompatibleAudioTargets, listCompatibleModTargets, listSources, parameterOwnership,
  VOICE_OUT } from '../synth/capability';
import { CAPS, layoutOf, moduleKeys, type ChannelFxType, type Patch, type Port, type Route, type VoiceModuleType } from '../synth/patch';
import { allRoutes, amountKey, findRoute, nextRouteId, routesInto, type RouteFields, type Scope } from '../synth/routes';
import { toReal } from '../synth/values';
import { keyLabel, moduleLabel, sourceName } from './synth-ui';

// ---- small DOM helpers (shared with main-side.ts) ---------------------------------------

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string, attrs?: Record<string, string>): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  if (attrs) for (const k of Object.keys(attrs)) el.setAttribute(k, attrs[k]);
  return el;
}

/** A small hardware button. `aria-pressed` carries the on state so it is never colour alone. */
export function hwButton(label: string, title: string, onClick: () => void, cls = 'hw-btn sm'): HTMLButtonElement {
  const b = h('button', cls, label, { type: 'button', title });
  b.addEventListener('click', onClick);
  return b;
}

export function setPressed(b: HTMLElement, on: boolean, onCls = 'on'): void {
  b.classList.toggle(onCls, on);
  b.setAttribute('aria-pressed', String(on));
}

/** Insert a stylesheet once. Done lazily so importing this module touches no DOM. */
export function injectStyle(id: string, css: string): void {
  if (typeof document === 'undefined' || document.getElementById(id)) return;
  const s = document.createElement('style');
  s.id = id;
  s.textContent = css;
  document.head.append(s);
}

/** `‹ 2/5 ›` page count for a list of `n` items, `per` to a page. */
export function pageCount(n: number, per: number): number {
  return Math.max(1, Math.ceil(n / Math.max(1, per)));
}

/** A real value read as its unit, e.g. `440 Hz`, `0.25`, `sine`. */
const WAVES = ['sine', 'triangle', 'saw', 'square', 'random steps', 'drift'];
const ENV_MODES = ['ADSR', 'decay', 'one-shot'];
export function fmtDesc(desc: number, norm: number): string {
  const d = ALL_DESCS[desc];
  if (!d) return `${Math.round(norm * 100)}%`;
  const r = toReal(desc, norm);
  if (d.id === 'lfo.wave') return WAVES[Math.round(r * 5)] ?? String(r);
  if (d.id === 'env.mode') return ENV_MODES[Math.round(r)] ?? String(r);
  if (d.id === 'osc.wave') {
    const x = r * 3, k = Math.round(x);
    const names = ['sine', 'triangle', 'saw', 'square'];
    return Math.abs(x - k) < 0.03 ? names[k] : `${names[Math.floor(x)]}-${names[Math.ceil(x)]}`;
  }
  if (d.id === 'noise.colour') return r < 0.03 ? 'white' : Math.abs(r - 0.5) < 0.03 ? 'pink' : r > 0.97 ? 'brown' : r.toFixed(2);
  if (d.id === 'sampler.loop') return r >= 0.5 ? 'on' : 'off';
  const a = Math.abs(r);
  const n = a >= 100 ? r.toFixed(0) : a >= 10 ? r.toFixed(1) : a >= 1 ? r.toFixed(2) : r.toFixed(3);
  return d.unit ? `${n} ${d.unit}` : n;
}

/** A 7-8 character silkscreen label for a value's local key (`filter1.cutoff` -> `CUTOFF`). */
export function paramShort(local: string): string {
  const p = local.split('.').slice(1).join(' ') || local;
  return p.replace(/_/g, ' ').toUpperCase().slice(0, 8);
}

/** The strongest non-"stored" ownership of a value, as a knob glyph name, or null. */
const OWN_PRIORITY = ['mod', 'override', 'rec', 'auto', 'morph'] as const;

/** A route target as a person reads it. */
export function targetLabel(t: string): string {
  if (t === 'pitch') return 'Pitch';
  if (t.startsWith('bands:')) return `${keyLabel(`${t.slice(6)}.0`).replace(/ 1$/, '')} (shape)`;
  if (t.startsWith('oct:')) return `${keyLabel(t.slice(4))} (octaves)`;
  return keyLabel(t);
}

const SIGNED = (n: number): string => `${n >= 0 ? '+' : '-'}${Math.abs(n).toFixed(2)}`;

// ---- styles ----------------------------------------------------------------------------

const CSS = `
.ms-synth{display:flex;flex-direction:column;gap:4px;min-height:0;flex:1;font:var(--hw-fs,11px)/1.2 var(--hw-mono,monospace);color:var(--hw-ink)}
.ms-synth [hidden]{display:none!important}
.ms-synth__top{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.ms-synth__top .seg-mini{flex:1}
.ms-synth__slots{display:flex;gap:2px}
.ms-synth__pane{display:flex;flex-direction:column;gap:4px;min-height:0;flex:1;overflow:hidden}
.ms-chips{display:flex;flex-wrap:wrap;gap:3px;align-content:flex-start}
.ms-chips .hw-btn{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ms-row{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.ms-row>.grow{flex:1;min-width:0}
.ms-note{color:var(--hw-dim);font-size:var(--hw-fs,11px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ms-note.warn{color:var(--hw-coral-hi)}
.ms-note.ok{color:var(--hw-cyan)}
.ms-knobs{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px 2px;justify-items:center;align-content:start}
.ms-pager{display:flex;align-items:center;justify-content:center;gap:6px;color:var(--hw-dim)}
.ms-synth select.hw-input,.ms-synth input.hw-input{min-width:0;max-width:100%}
.ms-field{display:flex;flex-direction:column;gap:1px;min-width:0}
.ms-field>span{color:var(--hw-dim);font-size:10px;letter-spacing:.04em}
.ms-fields{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:3px}
.ms-route{display:flex;align-items:center;gap:4px;width:100%;text-align:left;justify-content:flex-start}
.ms-route>.t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ms-route>.a{color:var(--hw-cyan)}
.ms-route>.bar{flex:none;width:22px;height:5px;background:var(--hw-well);border:1px solid var(--hw-line)}
.ms-route>.bar>i{display:block;height:100%;width:0;background:var(--hw-cyan)}
.ms-led{display:inline-block;width:8px;height:8px;margin-right:3px;border:1px solid var(--hw-line-3);border-radius:50%;background:transparent}
.ms-led.lit{background:var(--hw-amber);border-color:var(--hw-amber)}
.ms-led.sq{border-radius:1px}
.ms-led.byp{background:transparent;border-color:var(--hw-coral);background:repeating-linear-gradient(135deg,var(--hw-coral) 0 2px,transparent 2px 4px)}
`;

// ---- model helpers (pure, exported for tests) -----------------------------------------

const MODULE_TYPES_ORDER: readonly VoiceModuleType[] = ['partials', 'osc', 'noise', 'sampler', 'click', 'filter', 'amp', 'fold', 'clang', 'comb'];
const FX_TYPES_ORDER: readonly ChannelFxType[] = ['input', 'crush', 'tape', 'cfilter', 'delay', 'reverb'];

/** Why a voice module of `type` cannot be added to voice patch `slot` now, or null. */
export function whyNoModule(patch: Patch, slot: number, type: VoiceModuleType): string | null {
  const vp = patch.voices[slot];
  if (!vp) return `there is no voice patch ${slot}`;
  if (vp.modules.length >= CAPS.modules) return `a voice has at most ${CAPS.modules} modules`;
  const have = vp.modules.filter((m) => m.type === type).length;
  const cap = CAPS.voice[type];
  if (have >= cap) return `a voice has at most ${cap} ${type}${cap === 1 ? '' : 's'}`;
  return null;
}

/** Why a channel effect of `type` cannot be added now, or null. */
export function whyNoFx(patch: Patch, type: ChannelFxType): string | null {
  if (patch.channel.length >= CAPS.channel) return `a channel has at most ${CAPS.channel} effects`;
  const have = patch.channel.filter((x) => x.type === type).length;
  if (type === 'input' && have >= 1) return 'a channel has at most one input';
  if (type === 'delay' && have >= CAPS.delay) return `a channel has at most ${CAPS.delay} delays`;
  if (type === 'reverb' && have >= CAPS.reverb) return `a channel has at most ${CAPS.reverb} reverb`;
  return null;
}

/** Audio cables as toggle rows for a source module: each target it may feed (or already feeds). */
export interface WireRow { to: string; port: Port; connected: boolean; label: string }
export function wireRows(patch: Patch, slot: number, from: string): { rows: WireRow[]; blocked: { to: string; port: Port; reason: string }[] } {
  const vp = patch.voices[slot];
  if (!vp || !vp.modules.some((m) => m.id === from)) return { rows: [], blocked: [] };
  const ok = new Set(listCompatibleAudioTargets(patch, slot, from).map((t) => `${t.to}|${t.port}`));
  const rows: WireRow[] = [];
  const blocked: { to: string; port: Port; reason: string }[] = [];
  const cand: { to: string; port: Port }[] = [];
  for (const m of vp.modules) {
    if (m.id === from) continue;
    cand.push({ to: m.id, port: 'in' });
    if (m.type === 'osc') cand.push({ to: m.id, port: 'pm' });
  }
  cand.push({ to: VOICE_OUT, port: 'in' });
  for (const c of cand) {
    const connected = c.to === VOICE_OUT ? vp.out.includes(from) : vp.cables.some((x) => x.from === from && x.to === c.to && x.port === c.port);
    const label = c.to === VOICE_OUT ? 'VOICE OUT' : `${moduleLabel(c.to)}${c.port === 'pm' ? ' PM' : ''}`;
    if (connected || ok.has(`${c.to}|${c.port}`)) rows.push({ ...c, connected, label });
    else blocked.push({ ...c, reason: canConnectAudio(patch, slot, from, c.to, c.port).reason ?? 'not allowed' });
  }
  return { rows, blocked };
}

/** One line on what reaches the voice output. */
export function audibleSummary(patch: Patch, slot: number): { text: string; ok: boolean; silent: string[] } {
  const vp = patch.voices[slot];
  if (!vp) return { text: 'no voice patch', ok: false, silent: [] };
  const audible = detectAudibleModules(patch, slot);
  const silent = vp.modules.filter((m) => !audible.has(m.id)).map((m) => m.id);
  if (!vp.out.length) return { text: '! NOTHING GOES TO VOICE OUT', ok: false, silent };
  if (!audible.size) return { text: '! VOICE OUT HEARS NOTHING', ok: false, silent };
  return { text: silent.length ? `♪ ${audible.size}/${vp.modules.length} AUDIBLE · SILENT: ${silent.map(moduleLabel).join(', ')}` : `♪ ALL ${vp.modules.length} MODULES AUDIBLE`, ok: true, silent };
}

// ---- the tab ---------------------------------------------------------------------------

export type SynthPage = 'mods' | 'wire' | 'routes' | 'fx';
const PAGES: { id: SynthPage; label: string; title: string }[] = [
  { id: 'mods', label: 'MODS', title: 'Modules, envelopes and LFOs, and their parameters' },
  { id: 'wire', label: 'WIRE', title: 'Audio wiring between modules and to the voice output' },
  { id: 'routes', label: 'ROUTES', title: 'Modulation matrix and shapers' },
  { id: 'fx', label: 'FX', title: 'Channel effects, in signal order' },
];

export interface MainSynthTabDeps {
  app: App;
  layer: () => Layer | undefined;
  section?: () => Section | undefined;
  /** First look at every knob move (key is a value key of the patch). Return true when the host
   *  took the move itself (a P-LOCK), so the tab writes nothing. */
  onParam?: (key: string, norm: number, phase: 'input' | 'commit') => boolean;
  onStatus?: (msg: string) => void;
}

interface Entry { knob: HardwareKnob; key: string; idx: number; desc: number }

const KNOBS_PER_PAGE = 8;
const ROUTES_PER_PAGE = 3;
const MODES: Route['mode'][] = ['add', 'scale', 'pull'];
const GROUPS: (Route['group'])[] = [null, 'loud', 'open', 'hard', 'breath', 'mouth', 'follow'];
const POLARITIES: Route['polarity'][] = ['up', 'down', 'both'];

export class MainSynthTab {
  readonly el: HTMLElement;
  private readonly app: App;
  private readonly deps: MainSynthTabDeps;

  private pageId: SynthPage = 'mods';
  private slot = 0;
  private sel = '';          // MODS: selected module / env / lfo id
  private wireFrom = '';     // WIRE: the module whose outputs are edited
  private fxSel = '';        // FX: selected effect id
  private routeSel = '';     // ROUTES: selected route id (scope in routeScope)
  private routeScope: Scope = 0;
  private knobPage = 0;
  private fxKnobPage = 0;
  private routePage = 0;
  private routeFilter: 'all' | 'src' = 'all';
  private srcPick = '';
  private tgtPick = '';
  private modePick: Route['mode'] | '' = '';

  private readonly seg: HTMLButtonElement[] = [];
  private readonly slotBar = h('div', 'ms-synth__slots');
  private readonly panes: Record<SynthPage, HTMLElement> = { mods: h('div', 'ms-synth__pane'), wire: h('div', 'ms-synth__pane'), routes: h('div', 'ms-synth__pane'), fx: h('div', 'ms-synth__pane') };
  private readonly entries: Record<SynthPage, Map<string, Entry>> = { mods: new Map(), wire: new Map(), routes: new Map(), fx: new Map() };
  private readonly sigs: Record<SynthPage, string> = { mods: '', wire: '', routes: '', fx: '' };
  private readonly bands = new Map<string, SpectralBars>();
  private routeBars: { el: HTMLElement; scope: Scope; index: number }[] = [];
  private hl: { key: string; at: number } | null = null;
  private targetCache: { ref: Patch; src: string; slot: number; list: ReturnType<typeof listCompatibleModTargets> } | null = null;
  private lastLayerId = '';

  constructor(container: HTMLElement, deps: MainSynthTabDeps) {
    injectStyle('ms-synth-style', CSS);
    this.app = deps.app;
    this.deps = deps;
    this.el = h('div', 'ms-synth');
    this.el.dataset.msSynth = '';
    const top = h('div', 'ms-synth__top');
    const seg = h('div', 'seg-mini', undefined, { role: 'tablist', 'aria-label': 'Synth pages' });
    for (const p of PAGES) {
      const b = h('button', '', p.label, { type: 'button', role: 'tab', title: p.title });
      b.addEventListener('click', () => this.setPage(p.id));
      seg.append(b);
      this.seg.push(b);
    }
    top.append(seg, this.slotBar);
    this.el.append(top, ...Object.values(this.panes));
    container.append(this.el);
    this.paintPage();
  }

  get page(): SynthPage { return this.pageId; }

  setPage(p: SynthPage): void {
    if (p === this.pageId) return;
    this.pageId = p;
    this.paintPage();
    this.render();
  }

  /** The kit slot (voice patch) being edited. */
  get kitSlot(): number { return this.slot; }
  setSlot(n: number): void {
    const l = this.deps.layer();
    const max = (l?.patch.voices.length ?? 1) - 1;
    const s = Math.max(0, Math.min(max, Math.floor(n)));
    if (s === this.slot) return;
    this.slot = s;
    this.sel = this.wireFrom = this.srcPick = this.tgtPick = this.routeSel = '';
    this.knobPage = this.routePage = 0;
    this.render();
  }

  private paintPage(): void {
    PAGES.forEach((p, i) => {
      const on = p.id === this.pageId;
      this.seg[i].classList.toggle('on', on);
      this.seg[i].setAttribute('aria-selected', String(on));
      this.panes[p.id].hidden = !on;
    });
  }

  // ---- shared model reads

  private get layer(): Layer | undefined { return this.deps.layer(); }
  private stateOf(l: Layer) { return this.app.ui.editState(l); }
  private pre(l: Layer): string { return l.patch.voices.length > 1 ? `k${this.slot + 1}.` : ''; }

  private exec<K extends CommandName>(name: K, args: CommandArgs<K>): boolean {
    return this.app.run(() => this.app.store.dispatch(name, args));
  }

  /** A knob move: the host may take it (P-LOCK), else preview it, else commit it. */
  writeValue(key: string, norm: number, commit: boolean): void {
    const l = this.layer;
    if (!l) return;
    if (this.deps.onParam?.(key, norm, commit ? 'commit' : 'input')) return;
    const state = this.stateOf(l).id;
    if (!commit) {
      this.app.rec.move(l.id, key, norm);
      this.app.previewDoc((d) => applyOps(d, commands.setValues(d, { layer: l.id, state, values: { [key]: norm } })).doc);
      return;
    }
    if (this.app.rec.recording) return; // committed with the pass
    this.app.runRestoring(() => this.app.store.dispatch('setValues', { layer: l.id, state, values: { [key]: norm } }));
  }

  private makeKnob(into: HTMLElement, page: SynthPage, key: string, label: string, size: 'std' | 'trim' = 'std'): Entry | null {
    const l = this.layer;
    if (!l) return null;
    const lay = layoutOf(l.patch);
    const idx = lay.index.get(key);
    if (idx === undefined) return null;
    const desc = lay.descs[idx];
    const v = this.stateOf(l).values[key] ?? lay.init[idx];
    const knob = new HardwareKnob({
      size, label, value: v, defaultValue: lay.init[idx], dataKey: key, perfKey: key, ariaLabel: keyLabel(key),
      format: (n) => fmtDesc(desc, n),
      onInput: (n) => this.writeValue(key, n, false),
      onCommit: (n) => this.writeValue(key, n, true),
    });
    into.append(knob.el);
    const e: Entry = { knob, key, idx, desc };
    this.entries[page].set(key, e);
    return e;
  }

  private killKnobs(page: SynthPage): void {
    for (const e of this.entries[page].values()) e.knob.destroy();
    this.entries[page].clear();
    this.bands.clear();
  }

  /** A 16-band shape as editable spectral bars (partials tone_bands, noise bands). */
  private makeBands(into: HTMLElement, id: string, param: string, l: Layer): void {
    const lay = layoutOf(l.patch);
    const pre = this.pre(l);
    const keys = Array.from({ length: 16 }, (_, i) => `${pre}${id}.${param}.${i}`);
    const st = this.stateOf(l);
    const bars = new SpectralBars({
      bands: 16, ariaLabel: `${moduleLabel(id)} ${param.replace(/_/g, ' ')} shape`,
      onEdit: (i, v) => {
        const l2 = this.layer;
        if (!l2) return;
        if (this.deps.onParam?.(keys[i], v, 'input')) return;
        const values: Record<string, number> = {};
        const b = this.bands.get(`${id}.${param}`);
        for (let k = 0; k < 16; k++) values[keys[k]] = k === i ? v : (b?.values[k] ?? 0);
        this.app.previewDoc((d) => applyOps(d, commands.setValues(d, { layer: l2.id, state: this.stateOf(l2).id, values })).doc);
      },
      onCommit: () => {
        const l2 = this.layer;
        const b = this.bands.get(`${id}.${param}`);
        if (!l2 || !b || this.app.rec.recording) return;
        const values: Record<string, number> = {};
        for (let k = 0; k < 16; k++) values[keys[k]] = b.values[k];
        this.app.runRestoring(() => this.app.store.dispatch('setValues', { layer: l2.id, state: this.stateOf(l2).id, values }));
      },
    });
    bars.update(keys.map((k) => st.values[k] ?? lay.init[lay.index.get(k) ?? 0] ?? 0));
    this.bands.set(`${id}.${param}`, bars);
    const wrap = h('div', 'ms-field');
    wrap.append(h('span', '', `${param.replace(/_/g, ' ').toUpperCase()} (16 BANDS)`), bars.el);
    wrap.style.gridColumn = '1 / -1';
    into.append(wrap);
  }

  private pager(into: HTMLElement, page: number, count: number, set: (p: number) => void): void {
    if (count <= 1) return;
    const row = h('div', 'ms-pager');
    const prev = hwButton('‹', 'Previous page', () => set(Math.max(0, page - 1)));
    const next = hwButton('›', 'Next page', () => set(Math.min(count - 1, page + 1)));
    prev.disabled = page <= 0;
    next.disabled = page >= count - 1;
    row.append(prev, h('span', '', `${page + 1}/${count}`), next);
    into.append(row);
  }

  // ---- render

  /** Re-read the layer. Rebuilds a page only when its structure or selection changed. */
  render(): void {
    const l = this.layer;
    if (!l) { this.el.hidden = true; return; }
    this.el.hidden = false;
    if (l.id !== this.lastLayerId) {
      this.lastLayerId = l.id;
      this.slot = 0;
      this.sel = this.wireFrom = this.fxSel = this.routeSel = this.srcPick = this.tgtPick = '';
      this.knobPage = this.fxKnobPage = this.routePage = 0;
      for (const p of Object.keys(this.sigs) as SynthPage[]) this.sigs[p] = '';
    }
    if (this.slot >= l.patch.voices.length) this.slot = 0;
    this.renderSlots(l);
    switch (this.pageId) {
      case 'mods': this.renderMods(l); break;
      case 'wire': this.renderWire(l); break;
      case 'routes': this.renderRoutes(l); break;
      case 'fx': this.renderFx(l); break;
    }
    this.refreshKnobs(l);
  }

  private renderSlots(l: Layer): void {
    const n = l.patch.voices.length;
    this.slotBar.hidden = n < 2;
    if (this.slotBar.childElementCount !== (n < 2 ? 0 : n)) {
      this.slotBar.replaceChildren();
      if (n > 1) {
        for (let i = 0; i < n; i++) {
          const b = hwButton(`${i + 1} ${(SLOT_NAMES[i] ?? '').slice(0, 4).toUpperCase()}`, `Kit slot ${i + 1}`, () => this.setSlot(i));
          this.slotBar.append(b);
        }
      }
    }
    [...this.slotBar.children].forEach((b, i) => setPressed(b as HTMLElement, i === this.slot));
  }

  /** Values, ownership glyphs and modulation reach on the visible knobs. */
  private refreshKnobs(l: Layer): void {
    const lay = layoutOf(l.patch);
    const st = this.stateOf(l);
    const sec = this.deps.section?.();
    const entries = this.entries[this.pageId];
    for (const e of entries.values()) {
      const v = st.values[e.key] ?? lay.init[e.idx];
      e.knob.setValue(v, fmtDesc(e.desc, v));
      const own = sec ? parameterOwnership(this.app.doc, sec.id, l.id, e.key, this.app.rec.recording) : [];
      const top = OWN_PRIORITY.find((o) => own.includes(o));
      e.knob.setOwnership(top ?? null);
      const into = routesInto(l.patch, e.key);
      if (into.length) {
        const rdesc = DESC_ID['route.amount'];
        let reach = 0;
        let macro = false;
        for (const r of into) {
          const ak = amountKey(l.patch, r.scope, r.route.id);
          reach += Math.abs(toReal(rdesc, st.values[ak] ?? 0.5));
          if (/^macro[1-8]$/.test(r.route.source)) macro = true;
        }
        const s = Math.min(0.5, reach * 0.5);
        e.knob.setModRange(v - s, v + s, into.length, macro);
      } else e.knob.setModRange(0, 0, 0, false);
    }
    if (this.hl && performance.now() - this.hl.at > 2600) {
      entries.get(this.hl.key)?.knob.setHighlighted(false);
      this.hl = null;
    }
  }

  // ---- MODS

  private ids(l: Layer): { modules: string[]; mods: string[] } {
    const vp = l.patch.voices[this.slot];
    return { modules: vp.modules.map((m) => m.id), mods: vp.mods.map((m) => m.id) };
  }

  private renderMods(l: Layer): void {
    const vp = l.patch.voices[this.slot];
    const { modules, mods } = this.ids(l);
    if (!this.sel || ![...modules, ...mods].includes(this.sel)) this.sel = modules[0] ?? mods[0] ?? '';
    const selMod = vp.modules.find((m) => m.id === this.sel);
    const selEnv = vp.mods.find((m) => m.id === this.sel);
    const params = selMod ? moduleKeys(selMod.id, selMod.type) : selEnv ? moduleKeys(selEnv.id, selEnv.type) : [];
    const singles = params.filter((p) => !/\.\d+$/.test(p.local));
    const pages = pageCount(singles.length, KNOBS_PER_PAGE);
    if (this.knobPage >= pages) this.knobPage = pages - 1;
    const sig = [l.id, this.slot, vp.modules.map((m) => m.id + m.type).join(','), vp.mods.map((m) => `${m.id}${m.trigger ?? ''}`).join(','), this.sel, this.knobPage, l.patch.voices.length].join('|');
    if (sig === this.sigs.mods) return;
    this.sigs.mods = sig;
    this.killKnobs('mods');
    const pane = this.panes.mods;
    pane.replaceChildren();

    const chips = h('div', 'ms-chips', undefined, { role: 'listbox', 'aria-label': 'Modules' });
    for (const m of vp.modules) {
      const b = hwButton(moduleLabel(m.id).toUpperCase(), `Select ${moduleLabel(m.id)}`, () => { this.sel = m.id; this.knobPage = 0; this.render(); });
      b.setAttribute('role', 'option');
      setPressed(b, m.id === this.sel);
      chips.append(b);
    }
    pane.append(chips);

    const tool = h('div', 'ms-row');
    const add = h('select', 'hw-input', undefined, { 'aria-label': 'Add a module' });
    add.append(new Option('+ ADD MODULE', ''));
    for (const t of MODULE_TYPES_ORDER) {
      const why = whyNoModule(l.patch, this.slot, t);
      const o = new Option(why ? `${t} (full)` : t, t);
      o.disabled = !!why;
      if (why) o.title = why;
      add.append(o);
    }
    add.addEventListener('change', () => {
      const type = add.value as VoiceModuleType;
      add.value = '';
      if (!type) return;
      const before = new Set(this.layer?.patch.voices[this.slot].modules.map((m) => m.id));
      if (this.exec('addModule', { layer: l.id, slot: this.slot, type })) {
        const made = this.layer?.patch.voices[this.slot].modules.find((m) => !before.has(m.id));
        if (made) { this.sel = made.id; this.knobPage = 0; }
        this.render();
      }
    });
    add.classList.add('grow');
    const i = selMod ? vp.modules.findIndex((m) => m.id === selMod.id) : -1;
    const up = hwButton('↑', 'Move this module earlier in the rack', () => this.exec('moveModule', { layer: l.id, slot: this.slot, id: this.sel, to: i - 1 }));
    const down = hwButton('↓', 'Move this module later in the rack', () => this.exec('moveModule', { layer: l.id, slot: this.slot, id: this.sel, to: i + 1 }));
    const rm = hwButton('×', 'Remove this module and its cables', () => { if (this.exec('removeModule', { layer: l.id, slot: this.slot, id: this.sel })) this.sel = ''; });
    up.disabled = !selMod || i <= 0;
    down.disabled = !selMod || i < 0 || i >= vp.modules.length - 1;
    rm.disabled = !selMod;
    rm.setAttribute('aria-label', 'Remove module');
    tool.append(add, up, down, rm);
    pane.append(tool);

    const modRow = h('div', 'ms-chips', undefined, { 'aria-label': 'Envelopes and LFOs' });
    for (const m of vp.mods) {
      const b = hwButton(`${m.type === 'env' ? '∧' : '∿'} ${m.id.toUpperCase()}`, `Select ${moduleLabel(m.id)}`, () => { this.sel = m.id; this.knobPage = 0; this.render(); });
      setPressed(b, m.id === this.sel, 'cyan-on');
      modRow.append(b);
    }
    const addMod = (type: 'env' | 'lfo') => () => {
      const before = new Set(this.layer?.patch.voices[this.slot].mods.map((m) => m.id));
      if (this.exec('addMod', { layer: l.id, slot: this.slot, type })) {
        const made = this.layer?.patch.voices[this.slot].mods.find((m) => !before.has(m.id));
        if (made) { this.sel = made.id; this.knobPage = 0; }
        this.render();
      }
    };
    const envFull = vp.mods.filter((m) => m.type === 'env').length >= CAPS.envs;
    const lfoFull = vp.mods.filter((m) => m.type === 'lfo').length >= CAPS.lfos;
    const aE = hwButton('+ ENV', envFull ? `A voice has at most ${CAPS.envs} envelopes` : 'Add an envelope', addMod('env'));
    const aL = hwButton('+ LFO', lfoFull ? `A voice has at most ${CAPS.lfos} LFOs` : 'Add an LFO', addMod('lfo'));
    aE.disabled = envFull;
    aL.disabled = lfoFull;
    modRow.append(aE, aL);
    if (selEnv) {
      if (selEnv.type === 'env') {
        const onset = (selEnv.trigger ?? 'note') === 'onset';
        const trig = hwButton(onset ? 'ONSET' : 'NOTE', 'Restart this envelope at each sung onset, or only at the note', () => this.exec('setEnvTrigger', { layer: l.id, slot: this.slot, env: selEnv.id, trigger: onset ? 'note' : 'onset' }));
        setPressed(trig, onset);
        modRow.append(trig);
      }
      const rmMod = hwButton('× REMOVE', 'Remove this envelope or LFO and its routes', () => { if (this.exec('removeMod', { layer: l.id, slot: this.slot, id: selEnv.id })) this.sel = ''; });
      rmMod.disabled = vp.mods[0]?.id === selEnv.id;
      if (rmMod.disabled) rmMod.title = 'The first envelope ends the voice, so it stays';
      modRow.append(rmMod);
    }
    pane.append(modRow);

    const grid = h('div', 'ms-knobs');
    const pre = this.pre(l);
    const shown = singles.slice(this.knobPage * KNOBS_PER_PAGE, (this.knobPage + 1) * KNOBS_PER_PAGE);
    for (const p of shown) this.makeKnob(grid, 'mods', pre + p.local, paramShort(p.local));
    const bandParams = [...new Set(params.filter((p) => /\.\d+$/.test(p.local)).map((p) => p.local.replace(/\.\d+$/, '').split('.').slice(1).join('.')))];
    if (this.knobPage === pages - 1) for (const bp of bandParams) this.makeBands(grid, this.sel, bp, l);
    pane.append(grid);
    this.pager(pane, this.knobPage, pages, (p) => { this.knobPage = p; this.render(); });
  }

  // ---- WIRE

  private renderWire(l: Layer): void {
    const vp = l.patch.voices[this.slot];
    if (!this.wireFrom || !vp.modules.some((m) => m.id === this.wireFrom)) this.wireFrom = vp.modules[0]?.id ?? '';
    const sig = [l.id, this.slot, this.wireFrom, JSON.stringify(vp.cables), vp.out.join(','), vp.modules.map((m) => m.id).join(',')].join('|');
    if (sig === this.sigs.wire) return;
    this.sigs.wire = sig;
    const pane = this.panes.wire;
    pane.replaceChildren();
    const sum = audibleSummary(l.patch, this.slot);
    const audible = detectAudibleModules(l.patch, this.slot);

    const status = h('div', `ms-note ${sum.ok ? 'ok' : 'warn'}`, sum.text, { role: 'status' });
    status.title = sum.ok ? 'Modules whose sound reaches the voice output' : 'Patch a module into VOICE OUT to hear it';
    pane.append(status);

    const chips = h('div', 'ms-chips', undefined, { role: 'listbox', 'aria-label': 'Wire from module' });
    for (const m of vp.modules) {
      const b = hwButton(`${audible.has(m.id) ? '♪' : '·'} ${moduleLabel(m.id).toUpperCase()}`, `${moduleLabel(m.id)}: edit where its sound goes${audible.has(m.id) ? '' : ' (silent now)'}`, () => { this.wireFrom = m.id; this.render(); });
      b.setAttribute('role', 'option');
      setPressed(b, m.id === this.wireFrom);
      chips.append(b);
    }
    pane.append(chips);

    if (this.wireFrom) {
      const { rows, blocked } = wireRows(l.patch, this.slot, this.wireFrom);
      const feeds = vp.cables.filter((c) => c.to === this.wireFrom);
      pane.append(h('div', 'ms-note', `${moduleLabel(this.wireFrom).toUpperCase()} FEEDS →`));
      const grid = h('div', 'ms-chips');
      for (const r of rows) {
        const b = hwButton(`${r.connected ? '●' : '○'} ${r.label.toUpperCase()}`, `${r.connected ? 'Unplug' : 'Plug'} ${moduleLabel(this.wireFrom)} ${r.connected ? 'from' : 'into'} ${r.label}`, () => this.toggleWire(l, r));
        setPressed(b, r.connected);
        grid.append(b);
      }
      pane.append(grid);
      if (blocked.length) {
        const n = h('div', 'ms-note', `${blocked.length} blocked`, { tabindex: '0' });
        n.title = blocked.map((b) => `${b.to === VOICE_OUT ? 'VOICE OUT' : moduleLabel(b.to)}${b.port === 'pm' ? ' PM' : ''}: ${b.reason}`).join('\n');
        pane.append(n);
      }
      pane.append(h('div', 'ms-note', feeds.length ? `FED BY: ${feeds.map((c) => `${moduleLabel(c.from)}${c.port === 'pm' ? ' (PM)' : ''}`).join(', ')}` : 'FED BY: nothing (or it makes its own sound)'));
    }
    pane.append(h('div', 'ms-note', `CABLES ${vp.cables.length}/${CAPS.cables}`));
  }

  private toggleWire(l: Layer, r: WireRow): void {
    const vp = l.patch.voices[this.slot];
    const from = this.wireFrom;
    if (r.to === VOICE_OUT) {
      const ids = r.connected ? vp.out.filter((x) => x !== from) : [...vp.out, from];
      this.exec('setOutputs', { layer: l.id, slot: this.slot, ids });
      return;
    }
    const cur = vp.cables.filter((c) => c.to === r.to && c.port === r.port).map((c) => c.from);
    const next = r.connected ? cur.filter((x) => x !== from) : [...cur, from];
    this.exec('setInputs', { layer: l.id, slot: this.slot, id: r.to, port: r.port, from: next });
  }

  // ---- ROUTES

  private targets(l: Layer, src: string) {
    const c = this.targetCache;
    if (c && c.ref === l.patch && c.src === src && c.slot === this.slot) return c.list;
    const list = listCompatibleModTargets(l.patch, this.slot, src);
    this.targetCache = { ref: l.patch, src, slot: this.slot, list };
    return list;
  }

  private visibleRoutes(l: Layer): { route: Route; scope: Scope }[] {
    const all = allRoutes(l.patch).filter((r) => r.scope === this.slot || r.scope === 'layer');
    return this.routeFilter === 'src' && this.srcPick ? all.filter((r) => r.route.source === this.srcPick) : all;
  }

  private renderRoutes(l: Layer): void {
    const patch = l.patch;
    const sources = listSources(patch, this.slot);
    if (!this.srcPick || !sources.includes(this.srcPick)) this.srcPick = sources[0] ?? '';
    const tlist = this.srcPick ? this.targets(l, this.srcPick) : [];
    if (!this.tgtPick || !tlist.some((t) => t.target === this.tgtPick)) this.tgtPick = tlist[0]?.target ?? '';
    const routes = this.visibleRoutes(l);
    const pages = pageCount(routes.length, ROUTES_PER_PAGE);
    if (this.routePage >= pages) this.routePage = pages - 1;
    const sel = this.routeSel ? findRoute(patch, this.routeScope, this.routeSel) : null;
    if (this.routeSel && !sel) this.routeSel = '';
    const pickAllowed = tlist.find((t) => t.target === this.tgtPick)?.allowedModes ?? [];
    if (this.modePick && !pickAllowed.includes(this.modePick)) this.modePick = '';
    const sig = [l.id, this.slot, this.srcPick, this.tgtPick, this.modePick, this.routeFilter, this.routePage, this.routeSel, String(this.routeScope), JSON.stringify(patch.voices[this.slot].routes), JSON.stringify(patch.routes), patch.voices[this.slot].mods.map((m) => m.id).join(',')].join('|');
    if (sig === this.sigs.routes) return;
    this.sigs.routes = sig;
    this.killKnobs('routes');
    this.routeBars = [];
    const pane = this.panes.routes;
    pane.replaceChildren();

    // pick source + target (validated by canConnectMod) and add
    const pick = h('div', 'ms-row');
    const srcSel = h('select', 'hw-input grow', undefined, { 'aria-label': 'Modulation source' });
    for (const s of sources) srcSel.append(new Option(sourceName(s, patch), s, false, s === this.srcPick));
    srcSel.addEventListener('change', () => { this.srcPick = srcSel.value; this.tgtPick = ''; this.routePage = 0; this.render(); });
    const tgtSel = h('select', 'hw-input grow', undefined, { 'aria-label': 'Modulation target' });
    for (const t of tlist) tgtSel.append(new Option(targetLabel(t.target), t.target, false, t.target === this.tgtPick));
    if (!tlist.length) tgtSel.append(new Option('(no target)', ''));
    tgtSel.addEventListener('change', () => { this.tgtPick = tgtSel.value; this.render(); });
    pick.append(srcSel, h('span', 'ms-note', '→'), tgtSel);
    pane.append(pick);

    const verdict = this.srcPick && this.tgtPick ? canConnectMod(patch, this.slot, this.srcPick, this.tgtPick, this.modePick || undefined) : { ok: false, reason: 'pick a source and a target' };
    const add = h('div', 'ms-row');
    const modeSel = h('select', 'hw-input', undefined, { 'aria-label': 'Route mode' });
    modeSel.append(new Option('MODE: AUTO', ''));
    for (const m of MODES) {
      const o = new Option(m.toUpperCase(), m, false, m === this.modePick);
      o.disabled = !pickAllowed.includes(m);
      modeSel.append(o);
    }
    modeSel.addEventListener('change', () => { this.modePick = modeSel.value as Route['mode'] | ''; this.render(); });
    const addBtn = hwButton('+ ADD ROUTE', verdict.ok ? 'Add this modulation route' : verdict.reason ?? 'Not allowed', () => {
      const id = nextRouteId(patch);
      const route: RouteFields & { source: string; target: string } = { source: this.srcPick, target: this.tgtPick, ...(this.modePick ? { mode: this.modePick } : {}) };
      if (this.exec('addRoute', { layer: l.id, slot: this.slot, route })) {
        this.routeSel = id;
        this.routeScope = verdict.scope ?? this.slot;
        this.render();
      }
    }, 'hw-btn sm cyan-on');
    addBtn.disabled = !verdict.ok;
    const note = h('span', `ms-note grow ${verdict.ok ? '' : 'warn'}`, verdict.ok ? `cost +${(verdict.costDelta ?? 0).toFixed(2)} ns${verdict.scope === 'layer' ? ' · layer route' : ''}` : (verdict.reason ?? ''));
    note.title = note.textContent ?? '';
    add.append(modeSel, addBtn, note);
    pane.append(add);

    // list
    const head = h('div', 'ms-row');
    const f = hwButton(this.routeFilter === 'all' ? 'ALL' : 'FROM SRC', 'Show every route, or only those from the source above', () => { this.routeFilter = this.routeFilter === 'all' ? 'src' : 'all'; this.routePage = 0; this.render(); });
    setPressed(f, this.routeFilter === 'src');
    head.append(f, h('span', 'ms-note grow', `${routes.length} ROUTE${routes.length === 1 ? '' : 'S'} · ${patch.voices[this.slot].routes.length}/${CAPS.routes} VOICE · ${patch.routes.length}/${CAPS.layerRoutes} LAYER`));
    pane.append(head);
    const list = h('div', 'ms-chips', undefined, { role: 'listbox', 'aria-label': 'Routes' });
    list.style.flexDirection = 'column';
    const st = this.stateOf(l);
    const rdesc = DESC_ID['route.amount'];
    for (const { route, scope } of routes.slice(this.routePage * ROUTES_PER_PAGE, (this.routePage + 1) * ROUTES_PER_PAGE)) {
      const amt = toReal(rdesc, st.values[amountKey(patch, scope, route.id)] ?? 0.5);
      const b = h('button', 'hw-btn sm ms-route', undefined, { type: 'button', role: 'option', title: `${sourceName(route.source, patch)} → ${targetLabel(route.target)}` });
      const bar = h('span', 'bar');
      bar.append(h('i'));
      b.append(h('span', 't', `${route.source} → ${route.target}`), h('span', 'a', SIGNED(amt)), bar);
      setPressed(b, route.id === this.routeSel && scope === this.routeScope);
      b.addEventListener('click', () => { this.routeSel = route.id; this.routeScope = scope; this.render(); });
      list.append(b);
      const idx = scope === 'layer' ? patch.routes.findIndex((r) => r.id === route.id) : patch.voices[scope].routes.findIndex((r) => r.id === route.id);
      this.routeBars.push({ el: bar.firstElementChild as HTMLElement, scope, index: idx });
    }
    if (!routes.length) list.append(h('div', 'ms-note', 'No routes yet. Pick a source and a target, then + ADD ROUTE.'));
    pane.append(list);
    this.pager(pane, this.routePage, pages, (p) => { this.routePage = p; this.render(); });

    if (sel) this.buildShaper(pane, l, sel, this.routeScope);
  }

  private buildShaper(pane: HTMLElement, l: Layer, r: Route, scope: Scope): void {
    const patch = l.patch;
    const wrap = h('div', 'ms-row');
    wrap.style.alignItems = 'flex-start';
    const key = amountKey(patch, scope, r.id);
    const kbox = h('div');
    wrap.append(kbox);
    this.makeKnob(kbox, 'routes', key, 'AMOUNT');
    // the amount shows as a signed real number, not the generic reading
    const e = this.entries.routes.get(key);
    if (e) e.knob.setValue(this.stateOf(l).values[key] ?? 0.5, SIGNED(toReal(DESC_ID['route.amount'], this.stateOf(l).values[key] ?? 0.5)));

    const set = (fields: RouteFields) => { this.exec('setRoute', { layer: l.id, scope, id: r.id, fields }); };
    const num = (label: string, v: number, k: 'inLo' | 'inHi' | 'bend' | 'riseMs' | 'fallMs', step: string) => {
      const f = h('label', 'ms-field');
      const inp = h('input', 'hw-input', undefined, { type: 'number', step, 'aria-label': `${label} of this route` });
      inp.value = String(Math.round(v * 1000) / 1000);
      inp.addEventListener('change', () => { const x = Number(inp.value); if (Number.isFinite(x)) set({ [k]: x } as RouteFields); else inp.value = String(v); });
      f.append(h('span', '', label), inp);
      return f;
    };
    const sel = <T extends string | null>(label: string, cur: T, opts: { v: T; l: string }[], k: keyof RouteFields) => {
      const f = h('label', 'ms-field');
      const s = h('select', 'hw-input', undefined, { 'aria-label': `${label} of this route` });
      for (const o of opts) s.append(new Option(o.l, o.v ?? '', false, o.v === cur));
      s.addEventListener('change', () => set({ [k]: s.value === '' ? null : s.value } as RouteFields));
      f.append(h('span', '', label), s);
      return f;
    };
    const fields = h('div', 'ms-fields');
    fields.style.flex = '1';
    fields.append(
      num('IN LO', r.inLo, 'inLo', 'any'), num('IN HI', r.inHi, 'inHi', 'any'), num('BEND', r.bend, 'bend', '0.1'), num('RISE ms', r.riseMs, 'riseMs', '1'),
      num('FALL ms', r.fallMs, 'fallMs', '1'),
      sel('POLARITY', r.polarity, POLARITIES.map((v) => ({ v, l: v.toUpperCase() })), 'polarity'),
      sel('MODE', r.mode, MODES.map((v) => ({ v, l: v.toUpperCase() })), 'mode'),
      sel('GROUP', r.group, GROUPS.map((v) => ({ v, l: v ? v.toUpperCase() : 'NONE' })), 'group'),
    );
    const viaOpts = [{ v: null as string | null, l: 'NONE' }, ...listSources(patch, this.slot).filter((s) => scope !== 'layer' || !s.startsWith('note.') && !s.startsWith('voice.')).map((v) => ({ v: v as string | null, l: v.toUpperCase() }))];
    fields.append(sel('VIA', r.via, viaOpts, 'via'));
    const latch = hwButton(r.latch ? '◆ LATCH' : '◇ LATCH', 'Hold the source value from the note start', () => set({ latch: !r.latch }));
    setPressed(latch, r.latch);
    const rm = hwButton('× REMOVE', 'Remove this route', () => { if (this.exec('removeRoute', { layer: l.id, scope, id: r.id })) this.routeSel = ''; }, 'hw-btn sm');
    const col = h('div', 'ms-field');
    col.append(latch, rm);
    fields.append(col);
    wrap.append(fields);
    pane.append(wrap);
  }

  // ---- FX

  private renderFx(l: Layer): void {
    const ch = l.patch.channel;
    if (!this.fxSel || !ch.some((x) => x.id === this.fxSel)) this.fxSel = ch[0]?.id ?? '';
    const fx = ch.find((x) => x.id === this.fxSel);
    const params = fx ? moduleKeys(fx.id, fx.type).filter((p) => !/\.\d+$/.test(p.local)) : [];
    const pages = pageCount(params.length, KNOBS_PER_PAGE - 1);
    if (this.fxKnobPage >= pages) this.fxKnobPage = pages - 1;
    const sig = [l.id, JSON.stringify(ch), this.fxSel, this.fxKnobPage].join('|');
    if (sig === this.sigs.fx) return;
    this.sigs.fx = sig;
    this.killKnobs('fx');
    const pane = this.panes.fx;
    pane.replaceChildren();
    const inputAt = ch.findIndex((x) => x.type === 'input');

    const chips = h('div', 'ms-chips', undefined, { role: 'listbox', 'aria-label': 'Channel effects in signal order' });
    ch.forEach((x, i) => {
      const b = h('button', 'hw-btn sm', undefined, { type: 'button', role: 'option', title: `${moduleLabel(x.id)}${x.bypass ? ' (bypassed)' : ''}${x.path ? `, runs on the ${x.path} path` : ''}` });
      b.append(h('span', `ms-led sq${x.bypass ? ' byp' : ' lit'}`, undefined, { 'aria-hidden': 'true' }), `${i + 1} ${moduleLabel(x.id).toUpperCase()}${x.bypass ? ' ⌀' : ''}${x.path === 'raw' ? ' R' : ''}`);
      setPressed(b, x.id === this.fxSel);
      b.addEventListener('click', () => { this.fxSel = x.id; this.fxKnobPage = 0; this.render(); });
      chips.append(b);
    });
    if (!ch.length) chips.append(h('span', 'ms-note', 'No channel effects.'));
    pane.append(chips);

    const tool = h('div', 'ms-row');
    const add = h('select', 'hw-input grow', undefined, { 'aria-label': 'Add an effect' });
    add.append(new Option('+ ADD FX', ''));
    for (const t of FX_TYPES_ORDER) {
      const why = whyNoFx(l.patch, t);
      const o = new Option(why ? `${moduleLabel(t)} (full)` : moduleLabel(t), t);
      o.disabled = !!why;
      if (why) o.title = why;
      add.append(o);
    }
    add.addEventListener('change', () => {
      const type = add.value as ChannelFxType;
      add.value = '';
      if (!type) return;
      const before = new Set(this.layer?.patch.channel.map((x) => x.id));
      if (this.exec('addChannelFx', { layer: l.id, type })) {
        const made = this.layer?.patch.channel.find((x) => !before.has(x.id));
        if (made) { this.fxSel = made.id; this.fxKnobPage = 0; }
        this.render();
      }
    });
    tool.append(add);
    if (fx) {
      const i = ch.findIndex((x) => x.id === fx.id);
      const byp = hwButton(fx.bypass ? '⌀ BYP' : '○ BYP', fx.type === 'input' ? 'The input cannot be bypassed' : 'Bypass this effect', () => this.exec('setBypass', { layer: l.id, id: fx.id, bypass: !fx.bypass }));
      setPressed(byp, fx.bypass, 'rec-on');
      byp.disabled = fx.type === 'input';
      const up = hwButton('↑', 'Earlier in the signal chain', () => this.exec('moveChannelFx', { layer: l.id, id: fx.id, to: i - 1 }));
      const down = hwButton('↓', 'Later in the signal chain', () => this.exec('moveChannelFx', { layer: l.id, id: fx.id, to: i + 1 }));
      up.disabled = i <= 0;
      down.disabled = i >= ch.length - 1;
      const rm = hwButton('×', 'Remove this effect', () => { if (this.exec('removeChannelFx', { layer: l.id, id: fx.id })) this.fxSel = ''; });
      rm.setAttribute('aria-label', 'Remove effect');
      tool.append(byp);
      if (fx.type !== 'input' && inputAt >= 0 && i < inputAt) {
        const raw = fx.path === 'raw';
        const seg = h('div', 'seg-mini', undefined, { role: 'group', 'aria-label': 'Path before the input' });
        const s = hwButton('SYNTH', 'Run this effect on the synth alone', () => this.exec('setFxPath', { layer: l.id, id: fx.id, path: 'synth' }), '');
        const r = hwButton('RAW', 'Run this effect on the raw input alone', () => this.exec('setFxPath', { layer: l.id, id: fx.id, path: 'raw' }), '');
        s.classList.toggle('on', !raw);
        r.classList.toggle('on', raw);
        seg.append(s, r);
        tool.append(seg);
      }
      tool.append(up, down, rm);
    }
    pane.append(tool);

    const grid = h('div', 'ms-knobs');
    const shown = params.slice(this.fxKnobPage * (KNOBS_PER_PAGE - 1), (this.fxKnobPage + 1) * (KNOBS_PER_PAGE - 1));
    for (const p of shown) this.makeKnob(grid, 'fx', p.local, paramShort(p.local));
    this.makeKnob(grid, 'fx', 'width', 'WIDTH');
    pane.append(grid);
    this.pager(pane, this.fxKnobPage, pages, (p) => { this.fxKnobPage = p; this.render(); });
  }

  // ---- live

  /** 60 fps: modulation dots and route outputs. Touches attributes only. */
  frame(m: Float32Array | null): void {
    if (!m || this.el.hidden) return;
    for (const e of this.entries[this.pageId].values()) {
      const live = m[M_LIVE + e.idx];
      const stored = m[M_STORED + e.idx];
      e.knob.setLiveValue(Number.isFinite(live) && Math.abs(live - stored) >= 1e-4 ? live : null);
    }
    if (this.pageId === 'routes') {
      for (const b of this.routeBars) {
        const off = b.scope === 'layer' ? 192 + b.index : this.slot * 48 + b.index;
        const y = m[M_ROUTES + off];
        const w = Number.isFinite(y) ? `${Math.max(0, Math.min(1, y)) * 100}%` : '0%';
        if (b.el.style.width !== w) b.el.style.width = w;
      }
    }
  }

  /** Bring the control for value `key` into view (module, effect or route amount) and light it.
   *  Returns false when this layer has no such control. */
  highlight(key: string): boolean {
    const l = this.layer;
    if (!l) return false;
    const lay = layoutOf(l.patch);
    const m = /^(?:k(\d)\.)?(.*)$/.exec(key)!;
    const local = m[2];
    if (m[1] && l.patch.voices.length > 1) this.slot = Math.max(0, Math.min(l.patch.voices.length - 1, Number(m[1]) - 1));
    if (!lay.index.has(m[1] && l.patch.voices.length > 1 ? `k${this.slot + 1}.${local}` : local) && !lay.index.has(key)) return false;
    const owner = local.split('.')[0];
    const vp = l.patch.voices[this.slot];
    const full = `${this.pre(l)}${local}`;
    if (local === 'width' || l.patch.channel.some((x) => x.id === owner)) {
      this.fxSel = local === 'width' ? this.fxSel : owner;
      this.setPageQuiet('fx');
      const fx = l.patch.channel.find((x) => x.id === this.fxSel);
      const singles = fx ? moduleKeys(fx.id, fx.type).filter((p) => !/\.\d+$/.test(p.local)) : [];
      const at = singles.findIndex((p) => p.local === local);
      this.fxKnobPage = at < 0 ? 0 : Math.floor(at / (KNOBS_PER_PAGE - 1));
      this.render();
      this.lit(local === 'width' ? 'width' : local);
      return true;
    }
    if (vp.modules.some((x) => x.id === owner) || vp.mods.some((x) => x.id === owner)) {
      this.sel = owner;
      const mod = vp.modules.find((x) => x.id === owner) ?? vp.mods.find((x) => x.id === owner)!;
      const singles = moduleKeys(mod.id, mod.type).filter((p) => !/\.\d+$/.test(p.local));
      const at = singles.findIndex((p) => p.local === local);
      this.knobPage = at < 0 ? 0 : Math.floor(at / KNOBS_PER_PAGE);
      this.setPageQuiet('mods');
      this.render();
      this.lit(full);
      return true;
    }
    return false;
  }

  private setPageQuiet(p: SynthPage): void {
    this.pageId = p;
    this.paintPage();
  }

  private lit(key: string): void {
    const e = this.entries[this.pageId].get(key);
    if (!e) return;
    e.knob.setHighlighted(true);
    this.hl = { key, at: performance.now() };
  }

  destroy(): void {
    for (const p of Object.keys(this.entries) as SynthPage[]) this.killKnobs(p);
    this.el.remove();
  }
}

