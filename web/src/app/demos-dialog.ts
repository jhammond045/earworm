// Hardware-styled Demos hub: the showcase songs, the starter projects and the Demo sound presets in
// one modal. Same look as the Preset Library (hardware.css tokens, viewport-locked, only the body
// scrolls). It owns no document state: opening a song and loading a preset go through the callbacks.

import type { Layer } from '../project/types';
import type { PresetFile } from '../presets/presets';
import type { BuiltDemo } from './demos';

export interface DemosDialogDeps {
  demos: readonly BuiltDemo[];
  demoPresets: () => readonly PresetFile[];
  layer: () => Layer | undefined;
  onOpenDemo: (id: string, autoPlay: boolean) => void | Promise<void>;
  /** Load a preset onto the active layer; false when it could not be loaded. */
  onLoadDemoPreset: (preset: PresetFile) => boolean;
  onOpenPresetLibrary: () => void;
  onStartTour?: () => void;
}

const STYLE_ID = 'demos-dialog-style';
const CSS = `
dialog.dm-dialog{
  padding:0;
  margin:auto;
  width:min(760px,94dvw);
  max-width:94dvw;
  height:min(86dvh,780px);
  max-height:90dvh;
  border:1.5px solid var(--hw-line-3);
  border-radius:8px;
  background:var(--hw-metal);
  color:var(--hw-ink);
  font:400 var(--hw-fs,11px)/1.3 var(--hw-mono,monospace);
  box-shadow:0 18px 48px rgba(0,0,0,.72);
  overflow:hidden;
}
dialog.dm-dialog[open]{display:flex;flex-direction:column}
dialog.dm-dialog::backdrop{background:rgba(4,6,10,.72);backdrop-filter:blur(2px)}
dialog.dm-dialog *{box-sizing:border-box}
dialog.dm-dialog [hidden]{display:none!important}
.dm-dialog button:focus-visible{outline:2px solid var(--hw-focus);outline-offset:1px}
.dm-head{
  flex:none;
  display:flex;
  align-items:center;
  gap:10px;
  padding:8px 10px;
  background:linear-gradient(180deg,var(--hw-rail-top),var(--hw-rail-bot));
  border-bottom:1px solid var(--hw-line);
}
.dm-title{font:800 12px/1 var(--hw-mono,monospace);letter-spacing:.12em;color:var(--hw-amber);white-space:nowrap}
.dm-head .hw-btn{margin-left:auto}
.dm-hint{flex:1 1 0;min-width:0;color:var(--hw-dim);font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dm-body{
  flex:1 1 0;
  min-height:0;
  overflow-y:auto;
  overflow-x:hidden;
  padding:10px;
  display:flex;
  flex-direction:column;
  gap:14px;
  background:var(--hw-face);
  scrollbar-width:thin;
}
.dm-sec-head{display:flex;align-items:center;gap:8px;min-height:24px;margin:0 0 6px}
.dm-sec-title{margin:0;font:800 11px/1.2 var(--hw-mono,monospace);letter-spacing:.1em;color:var(--hw-silk)}
.dm-sec-count{color:var(--hw-dim);font-size:10.5px}
.dm-sec-sp{flex:1 1 0}
.dm-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.dm-card{
  display:flex;
  flex-direction:column;
  gap:6px;
  min-width:0;
  padding:8px 9px 9px;
  border:1px solid var(--hw-line);
  border-radius:5px;
  background:linear-gradient(180deg,var(--hw-panel-2),var(--hw-panel));
}
.dm-card:hover{border-color:var(--hw-line-3)}
.dm-grid>.dm-card:last-child:nth-child(odd){grid-column:1/-1}
.dm-card-top{display:flex;align-items:center;gap:6px;min-width:0}
.dm-name{flex:1 1 0;min-width:0;font:800 12.5px/1.2 var(--hw-mono,monospace);color:var(--hw-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dm-badges{display:flex;flex-wrap:wrap;gap:4px}
.dm-badge{
  flex:none;
  padding:1px 5px;
  border:1px solid var(--hw-line-2);
  border-radius:2px;
  background:var(--hw-well);
  color:var(--hw-dim);
  font:800 9.5px/1.2 var(--hw-mono,monospace);
  letter-spacing:.06em;
  white-space:nowrap;
}
.dm-badge.bpm{border-color:var(--hw-cyan);background:var(--hw-cyan-dim);color:var(--hw-cyan-hi)}
.dm-badge.lay{border-color:var(--hw-violet);background:var(--hw-violet-dim);color:var(--hw-violet-hi)}
.dm-layers{display:flex;flex-wrap:wrap;gap:2px 10px;color:var(--hw-silk);font-size:10.5px}
.dm-layers span{white-space:nowrap}
.dm-layers i{font-style:normal;color:var(--hw-dim);margin-right:3px}
.dm-blurb{margin:0;color:var(--hw-dim);font-size:10.5px;line-height:1.4}
.dm-acts{display:flex;gap:6px;margin-top:auto;padding-top:2px}
.dm-acts .hw-btn{flex:1 1 0}
.dm-acts .hw-btn.dm-play{flex:2 1 0}
.dm-starters{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.dm-start{
  display:flex;
  flex-direction:column;
  gap:5px;
  min-width:0;
  padding:7px 8px;
  border:1px solid var(--hw-line);
  border-radius:5px;
  background:var(--hw-panel);
}
.dm-start .dm-name{flex:none;font-size:11.5px}
.dm-start .dm-blurb{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dm-chips{display:flex;flex-wrap:wrap;gap:5px}
.dm-chip{
  display:inline-flex;
  align-items:center;
  gap:5px;
  min-height:var(--hw-target,24px);
  padding:0 8px;
  border:1px solid var(--hw-line-2);
  border-radius:4px;
  background:var(--hw-well);
  color:var(--hw-ink);
  font:700 10.5px/1 var(--hw-mono,monospace);
  cursor:pointer;
}
.dm-chip:hover{border-color:var(--hw-amber)}
.dm-chip .k{padding:1px 3px;border:1px solid var(--hw-line);border-radius:2px;color:var(--hw-dim);font-size:9px}
.dm-chip.kit .k{border-color:var(--hw-violet);color:var(--hw-violet-hi)}
.dm-chip[aria-disabled="true"]{opacity:.45;cursor:not-allowed;border-style:dashed}
.dm-chip[aria-disabled="true"]:hover{border-color:var(--hw-line-2)}
.dm-note{margin:6px 0 0;color:var(--hw-dim);font-size:10.5px}
.dm-lib{width:100%;margin-top:8px;min-height:calc(var(--hw-target,24px) + 6px);letter-spacing:.06em}
.dm-status{
  flex:none;
  min-height:22px;
  padding:4px 10px;
  background:var(--hw-panel);
  border-top:1px solid var(--hw-etch);
  color:var(--hw-cyan-hi);
  font-size:var(--hw-fs,11px);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.dm-status.is-err{background:var(--hw-coral-dim);color:var(--hw-coral-hi);border-top-color:var(--hw-coral)}
@media (max-width:620px){
  .dm-grid,.dm-starters{grid-template-columns:minmax(0,1fr)}
  .dm-hint{display:none}
}
`;

function ensureStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  document.head.append(s);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string, attrs: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k]);
  return e;
}

const KIND_GLYPH: Record<string, string> = { melody: '●', beat: '■', texture: '◆' };
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export class DemosDialog {
  private readonly deps: DemosDialogDeps;
  private readonly dlg: HTMLDialogElement;
  private readonly body: HTMLElement;
  private readonly status: HTMLElement;
  private lastFocus: HTMLElement | null = null;

  constructor(deps: DemosDialogDeps, host: HTMLElement = document.body) {
    ensureStyle();
    this.deps = deps;
    this.dlg = el('dialog', 'dm-dialog', undefined, { 'aria-label': 'Demos' });

    const closeBtn = el('button', 'hw-btn sm', '×', { type: 'button', 'aria-label': 'Close Demos', title: 'Close (Esc)' });
    closeBtn.addEventListener('click', () => this.close());
    const head = el('div', 'dm-head');
    head.append(
      el('span', 'dm-title', 'DEMOS'),
      el('span', 'dm-hint', 'Your current song is kept — return anytime from the status bar'),
      closeBtn,
    );
    this.body = el('div', 'dm-body');
    this.status = el('div', 'dm-status', '', { role: 'status', 'aria-live': 'polite' });
    this.dlg.append(head, this.body, this.status);
    host.append(this.dlg);

    // A click on the backdrop (the dialog element itself, outside its box) closes it.
    this.dlg.addEventListener('click', (e) => {
      if (e.target !== this.dlg) return;
      const r = this.dlg.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) this.close();
    });
    // Escape: the browser closes the modal; hand focus back to where it was.
    this.dlg.addEventListener('cancel', () => this.restoreFocus());
  }

  get isOpen(): boolean {
    return this.dlg.open || this.dlg.hasAttribute('open');
  }

  open(): void {
    this.lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.setStatus('');
    this.render();
    if (!this.isOpen) {
      if (typeof this.dlg.showModal === 'function') this.dlg.showModal();
      else this.dlg.setAttribute('open', '');
    }
    this.body.scrollTop = 0;
    this.dlg.querySelector<HTMLElement>('.dm-play')?.focus();
  }

  close(): void {
    if (typeof this.dlg.close === 'function' && this.dlg.open) this.dlg.close();
    else this.dlg.removeAttribute('open');
    this.restoreFocus();
  }

  destroy(): void {
    this.close();
    this.dlg.remove();
  }

  /** Rebuild the body from the current deps (the active layer decides which presets fit). */
  render(): void {
    const showcase = this.deps.demos.filter((d) => d.category === 'showcase');
    const starters = this.deps.demos.filter((d) => d.category === 'starter');
    this.body.replaceChildren();
    if (showcase.length) this.body.append(this.showcaseSection(showcase));
    if (starters.length) this.body.append(this.starterSection(starters));
    this.body.append(this.presetSection());
  }

  // ---- sections ----

  private showcaseSection(demos: BuiltDemo[]): HTMLElement {
    const sec = el('section', '', undefined, { 'aria-label': 'Showcase demo songs' });
    sec.append(this.sectionHead('SHOWCASE DEMO SONGS', plural(demos.length, 'song', 'songs')));
    const grid = el('div', 'dm-grid');
    for (const d of demos) grid.append(this.card(d));
    sec.append(grid);
    return sec;
  }

  private card(d: BuiltDemo): HTMLElement {
    const card = el('article', 'dm-card', undefined, { 'aria-label': d.name });
    const layers = d.doc.layers;
    const bpm = d.doc.sections[0]?.bpm;

    const top = el('div', 'dm-card-top');
    top.append(el('span', 'dm-name', d.name, { title: d.name }));
    if (bpm) top.append(el('span', 'dm-badge bpm', `${Math.round(bpm)} BPM`));

    const badges = el('div', 'dm-badges');
    badges.append(
      el('span', 'dm-badge', `${d.doc.sections.length} SEC`, { title: `${plural(d.doc.sections.length, 'section', 'sections')}` }),
      el('span', 'dm-badge lay', plural(layers.length, 'LAYER', 'LAYERS'), { title: plural(layers.length, 'layer', 'layers') }),
    );

    const names = el('div', 'dm-layers');
    for (const l of layers) {
      const s = el('span');
      s.append(el('i', '', KIND_GLYPH[l.kind] ?? '●', { 'aria-hidden': 'true' }), document.createTextNode(l.name));
      names.append(s);
    }

    card.append(top, badges, names, el('p', 'dm-blurb', d.blurb), this.actions(d, '▶ PLAY DEMO'));
    return card;
  }

  private starterSection(demos: BuiltDemo[]): HTMLElement {
    const sec = el('section', '', undefined, { 'aria-label': 'Starter demos' });
    const head = this.sectionHead('STARTER DEMOS', 'small projects for the tutorials');
    if (this.deps.onStartTour) {
      const tour = el('button', 'hw-btn cyan-on sm', 'TAKE TOUR', { type: 'button', title: 'Start the guided tour' });
      tour.addEventListener('click', () => {
        this.close();
        this.deps.onStartTour?.();
      });
      head.append(tour);
    }
    sec.append(head);
    const row = el('div', 'dm-starters');
    for (const d of demos) {
      const c = el('article', 'dm-start', undefined, { 'aria-label': d.name });
      c.append(el('span', 'dm-name', d.name), el('p', 'dm-blurb', d.blurb), this.actions(d, '▶ PLAY'));
      row.append(c);
    }
    sec.append(row);
    return sec;
  }

  private presetSection(): HTMLElement {
    const sec = el('section', '', undefined, { 'aria-label': 'Demo sound presets' });
    const presets = this.deps.demoPresets();
    const l = this.deps.layer();
    sec.append(this.sectionHead('DEMO SOUND PRESETS', l ? `for ${KIND_GLYPH[l.kind] ?? '●'} ${l.name}` : 'select a layer first'));
    const chips = el('div', 'dm-chips');
    for (const p of presets) {
      const fits = !!l && (p.kind === 'beat') === (l.kind === 'beat');
      const why = !l ? 'Select a layer to load a preset onto it' : p.kind === 'beat' ? 'A kit needs a beat layer' : 'Needs a melody or texture layer, not a beat layer';
      const chip = el('button', `dm-chip${p.kind === 'beat' ? ' kit' : ''}`, undefined, {
        type: 'button',
        title: fits ? `Load "${p.name}" onto ${l!.name}` : why,
        'aria-disabled': String(!fits),
      });
      chip.append(el('span', 'k', p.kind === 'beat' ? 'KIT' : 'MEL'), document.createTextNode(p.name));
      chip.addEventListener('click', () => {
        if (!fits) {
          this.setStatus(why, true);
          return;
        }
        if (this.deps.onLoadDemoPreset(p)) {
          this.close();
        } else {
          this.setStatus(`Could not load "${p.name}"`, true);
        }
      });
      chips.append(chip);
    }
    sec.append(chips);
    sec.append(el('p', 'dm-note', 'Dimmed presets do not fit the active layer: kits need a beat layer, the rest need a melody or texture layer.'));
    const lib = el('button', 'hw-btn cyan-on dm-lib', 'OPEN PRESET LIBRARY (DEMO · FACTORY · USER) →', { type: 'button' });
    lib.addEventListener('click', () => {
      this.close();
      this.deps.onOpenPresetLibrary();
    });
    sec.append(lib);
    return sec;
  }

  // ---- pieces ----

  private sectionHead(title: string, count: string): HTMLElement {
    const head = el('div', 'dm-sec-head');
    head.append(el('h2', 'dm-sec-title', title), el('span', 'dm-sec-count', count), el('span', 'dm-sec-sp'));
    return head;
  }

  private actions(d: BuiltDemo, playLabel: string): HTMLElement {
    const acts = el('div', 'dm-acts');
    const play = el('button', 'hw-btn on dm-play', playLabel, { type: 'button', 'aria-label': `Play demo ${d.name}`, title: `Open "${d.name}" and start playing` });
    play.addEventListener('click', () => this.openDemo(d.id, true));
    const load = el('button', 'hw-btn', 'LOAD', { type: 'button', 'aria-label': `Load demo ${d.name} without playing`, title: `Open "${d.name}" without playing` });
    load.addEventListener('click', () => this.openDemo(d.id, false));
    acts.append(play, load);
    return acts;
  }

  /** Close first so the song, not the dialog, is what the user sees, then hand over to the app. */
  private openDemo(id: string, autoPlay: boolean): void {
    this.close();
    void Promise.resolve(this.deps.onOpenDemo(id, autoPlay)).catch((e: unknown) => {
      console.error(`could not open demo "${id}"`, e);
    });
  }

  private setStatus(msg: string, err = false): void {
    this.status.textContent = msg;
    this.status.classList.toggle('is-err', err && !!msg);
  }

  private restoreFocus(): void {
    const target = this.lastFocus;
    this.lastFocus = null;
    if (target && target.isConnected) requestAnimationFrame(() => target.focus());
  }
}
