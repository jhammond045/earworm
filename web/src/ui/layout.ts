/* Earworm chassis layout (docs/ui-v2/02 §2).
   Three sides (MAIN, PATCH, PERFORM), a single-side or dual-side split deck with a draggable
   seam, and a docked, non-overlapping Worm rack.

   `ChassisLayout` is pure state: no DOM, so Vitest can drive every transition.
   `mountChassis` builds the chassis shell once and only ever flips attributes afterwards, so
   the three side panes (and anything playing in them) are never rebuilt. */

// ---- model ------------------------------------------------------------------------------

export type Side = 'main' | 'patch' | 'perform';
/** Canonical left-to-right order. A dual split always shows its two sides in this order. */
export const SIDES: readonly Side[] = ['main', 'patch', 'perform'];

export type Tier = 'full' | 'banked' | 'paged';

/** `>= FULL_MIN_WIDTH`: full dual-side split. `>= SPLIT_MIN_WIDTH`: compact banked dual split.
 *  Below that: one clean paged side, never a split. */
export const FULL_MIN_WIDTH = 1280;
export const SPLIT_MIN_WIDTH = 1024;
/** Widest viewport that still counts as a phone, where an open Worm replaces the deck. */
export const PHONE_MAX_WIDTH = 719;

export const WORM_WIDTH = 340;
/** 1024..1279: the docked Worm is a slimmer 280px bay so the deck is never crushed. */
export const WORM_WIDTH_BANKED = 280;
/** While the Worm is open, a side narrower than this drops its secondary bays (Main hides its
 *  right Sound bay) so Track and Layers keep generous width with nothing clipped. */
export const WORM_COMPACT_BELOW = 1360;
export const SEAM_WIDTH = 4;
export const RATIO_MIN = 0.35;
export const RATIO_MAX = 0.65;
/** Each pane keeps at least this many pixels so a compact pane never clips. */
export const MIN_PANE_PX = 380;

/** Starting split per pair, the left pane's share (docs/ui-v2 wireframes). */
const DEFAULT_RATIO: Readonly<Record<string, number>> = {
  'main+patch': 0.42,
  'main+perform': 0.45,
  'patch+perform': 0.54,
};

/** Who joins you when the split toggle opens from a single side. */
const DEFAULT_PARTNER: Readonly<Record<Side, Side>> = { main: 'patch', patch: 'main', perform: 'patch' };

export function isSide(v: unknown): v is Side {
  return v === 'main' || v === 'patch' || v === 'perform';
}

/** Width of the Worm column docked beside the deck. Below 1024 it is a slide-over (or, on a
 *  phone, it replaces the deck), so it takes no column at all. */
export function wormColumnWidth(width: number): number {
  return width >= FULL_MIN_WIDTH ? WORM_WIDTH : width >= SPLIT_MIN_WIDTH ? WORM_WIDTH_BANKED : 0;
}

export function tierFor(width: number): Tier {
  return width >= FULL_MIN_WIDTH ? 'full' : width >= SPLIT_MIN_WIDTH ? 'banked' : 'paged';
}

/** Dedupe, drop unknown names, order canonically, keep at most two. */
export function normalizeSides(input: readonly unknown[]): Side[] {
  const seen = new Set<Side>();
  for (const s of input) if (isSide(s)) seen.add(s);
  const list = SIDES.filter((s) => seen.has(s));
  // more than two: keep the first two the caller listed
  if (list.length > 2) {
    const firstTwo: Side[] = [];
    for (const s of input) if (isSide(s) && !firstTwo.includes(s) && firstTwo.length < 2) firstTwo.push(s);
    return SIDES.filter((s) => firstTwo.includes(s));
  }
  return list;
}

export function pairKey(sides: readonly Side[]): string {
  return normalizeSides(sides).join('+');
}

/** Allowed left-pane share for a deck of `deckWidth` px: 35..65 %, and never leaving a pane
 *  narrower than MIN_PANE_PX. When the deck is too narrow for that, the seam centres. */
export function ratioBounds(deckWidth: number, minPanePx = MIN_PANE_PX): { lo: number; hi: number } {
  if (!(deckWidth > 0)) return { lo: RATIO_MIN, hi: RATIO_MAX };
  const usable = Math.max(1, deckWidth - SEAM_WIDTH);
  const px = minPanePx / usable;
  let lo = Math.max(RATIO_MIN, px);
  let hi = Math.min(RATIO_MAX, 1 - px);
  if (lo > hi) lo = hi = 0.5;
  return { lo, hi };
}

export function clampRatio(ratio: number, deckWidth = 0, minPanePx = MIN_PANE_PX): number {
  const { lo, hi } = ratioBounds(deckWidth, minPanePx);
  if (!Number.isFinite(ratio)) return Math.min(hi, Math.max(lo, 0.5));
  return Math.min(hi, Math.max(lo, ratio));
}

export interface ChassisState {
  /** What is on screen: length 1, or 2 in canonical order. */
  sides: Side[];
  /** What the user asked for. Survives a narrow window so the split comes back on resize. */
  preferredSides: Side[];
  /** The side that gets the whole deck when the split collapses. */
  focus: Side;
  split: boolean;
  ratio: number;
  wormOpen: boolean;
  viewportWidth: number;
  tier: Tier;
  /** The split toggle is usable (viewport >= 1024). */
  canSplit: boolean;
  phone: boolean;
}

export interface ChassisLayoutInit {
  sides?: readonly Side[];
  focus?: Side;
  wormOpen?: boolean;
  viewportWidth?: number;
  /** Per-pair ratios to restore, keyed like `main+patch`. */
  ratios?: Record<string, number>;
  minPanePx?: number;
}

export class ChassisLayout {
  private preferred: Side[];
  private focusSide: Side;
  private width: number;
  private worm: boolean;
  private ratios = new Map<string, number>();
  private readonly minPane: number;
  private lastPair: Side[] | null = null;
  private readonly subs = new Set<(s: ChassisState) => void>();

  constructor(init: ChassisLayoutInit = {}) {
    const sides = normalizeSides(init.sides ?? ['main']);
    this.preferred = sides.length ? sides : ['main'];
    this.focusSide = init.focus && this.preferred.includes(init.focus) ? init.focus : this.preferred[0];
    this.width = init.viewportWidth && init.viewportWidth > 0 ? init.viewportWidth : FULL_MIN_WIDTH;
    this.worm = !!init.wormOpen;
    this.minPane = init.minPanePx ?? MIN_PANE_PX;
    if (this.preferred.length === 2) this.lastPair = [...this.preferred];
    if (init.ratios) {
      for (const k of Object.keys(init.ratios)) {
        const r = init.ratios[k];
        if (Number.isFinite(r)) this.ratios.set(k, clampRatio(r, 0, this.minPane));
      }
    }
  }

  // ---- reads ------------------------------------------------------------------------

  get tier(): Tier {
    return tierFor(this.width);
  }

  get canSplit(): boolean {
    return this.width >= SPLIT_MIN_WIDTH;
  }

  get phone(): boolean {
    return this.width <= PHONE_MAX_WIDTH;
  }

  /** The sides actually shown. */
  get sides(): Side[] {
    if (this.preferred.length === 2 && this.canSplit) return [...this.preferred];
    return [this.focusSide];
  }

  get preferredSides(): Side[] {
    return [...this.preferred];
  }

  get focus(): Side {
    return this.focusSide;
  }

  get split(): boolean {
    return this.sides.length === 2;
  }

  get wormOpen(): boolean {
    return this.worm;
  }

  get viewportWidth(): number {
    return this.width;
  }

  /** Width the deck gets after the docked Worm takes its column (340px, 280px banked, none as a
   *  slide-over below 1024px). */
  get deckWidth(): number {
    return this.phone && this.worm ? 0 : Math.max(0, this.width - (this.worm ? wormColumnWidth(this.width) : 0));
  }

  /** The left pane's share of the deck for the current (or preferred) pair. */
  get ratio(): number {
    const pair = this.preferred.length === 2 ? this.preferred : this.lastPair;
    const key = pair ? pairKey(pair) : '';
    const stored = this.ratios.get(key) ?? DEFAULT_RATIO[key] ?? 0.5;
    return clampRatio(stored, this.deckWidth, this.minPane);
  }

  /** True when `side` is on screen in a half-width pane, or the whole viewport is paged
   *  (< 1024px). Compact sides drop secondary bays (Main hides its Sound console) and bank
   *  what is left behind page keys. An open Worm below 1360px squeezes the deck the same way,
   *  so the side beside it goes compact too. A side that is not on screen is never compact. */
  isCompact(side: Side): boolean {
    const shown = this.sides;
    if (!shown.includes(side)) return false;
    return shown.length === 2 || this.tier === 'paged' || (this.worm && this.width < WORM_COMPACT_BELOW);
  }

  snapshot(): ChassisState {
    return {
      sides: this.sides,
      preferredSides: this.preferredSides,
      focus: this.focusSide,
      split: this.split,
      ratio: this.ratio,
      wormOpen: this.worm,
      viewportWidth: this.width,
      tier: this.tier,
      canSplit: this.canSplit,
      phone: this.phone,
    };
  }

  /** Persistable form: preferences only, never the viewport. */
  toJSON(): { sides: Side[]; focus: Side; wormOpen: boolean; ratios: Record<string, number> } {
    return {
      sides: this.preferredSides,
      focus: this.focusSide,
      wormOpen: this.worm,
      ratios: Object.fromEntries(this.ratios),
    };
  }

  // ---- writes (each returns true when something changed) -------------------------------

  /** Side key press. Plain: that side alone. Shift: split with it. Below 1024px a split is
   *  not possible, so Shift behaves like a plain press and the preference is left alone. */
  selectSide(side: Side, shift = false): boolean {
    if (!isSide(side)) return false;
    const before = this.key();
    const pair = this.preferred.length === 2;

    if (!shift || !this.canSplit) {
      this.focusSide = side;
      if (!this.canSplit && pair) {
        // keep the remembered split; only the focus (what the narrow window shows) moves.
        // Picking a side outside the pair is a real change of mind: the pair is remembered
        // for the split toggle but no longer preferred.
        if (!this.preferred.includes(side)) {
          this.rememberPair();
          this.preferred = [side];
        }
      } else {
        this.rememberPair();
        this.preferred = [side];
      }
    } else if (!pair) {
      // single -> dual, unless that is the side already shown
      if (side !== this.preferred[0]) {
        this.preferred = normalizeSides([this.preferred[0], side]);
        this.focusSide = side;
      }
    } else if (this.preferred.includes(side)) {
      // shift on a side already in the pair: drop it, the other keeps the deck
      this.rememberPair();
      const other = this.preferred.find((s) => s !== side)!;
      this.preferred = [other];
      this.focusSide = other;
    } else {
      // shift on the third side: it replaces the pair member that is not focused
      const keep = this.preferred.includes(this.focusSide) ? this.focusSide : this.preferred[0];
      this.preferred = normalizeSides([keep, side]);
      this.focusSide = side;
    }
    if (this.preferred.length === 1) this.focusSide = this.preferred[0];
    return this.commit(before);
  }

  /** `[ ◫ ]`: collapse to the focused side, or open the remembered (or default) pair. */
  toggleSplit(): boolean {
    if (!this.canSplit) return false;
    const before = this.key();
    if (this.preferred.length === 2) {
      this.rememberPair();
      this.preferred = [this.focusSide];
    } else {
      const f = this.preferred[0];
      const partner = this.lastPair?.includes(f) ? this.lastPair.find((s) => s !== f)! : DEFAULT_PARTNER[f];
      this.preferred = normalizeSides([f, partner]);
      this.focusSide = f;
    }
    return this.commit(before);
  }

  /** Set the shown sides outright. Accepts 1 or 2 sides; empty or unknown input is ignored. */
  setSides(sides: readonly Side[]): boolean {
    const next = normalizeSides(sides);
    if (next.length === 0) return false;
    const before = this.key();
    if (this.preferred.length === 2 && next.length === 1) this.rememberPair();
    this.preferred = next;
    if (!next.includes(this.focusSide)) this.focusSide = next[0];
    return this.commit(before);
  }

  toggleWorm(force?: boolean): boolean {
    const next = force ?? !this.worm;
    if (next !== this.worm) {
      this.worm = next;
      this.emit();
    }
    return this.worm;
  }

  /** Move the seam. Clamped to 35..65 % and to the min pane width. Returns the applied ratio. */
  setSplitRatio(ratio: number): number {
    const pair = this.preferred.length === 2 ? this.preferred : this.lastPair;
    if (!pair || !Number.isFinite(ratio)) return this.ratio;
    const r = clampRatio(ratio, this.deckWidth, this.minPane);
    const key = pairKey(pair);
    const prev = this.ratios.get(key);
    this.ratios.set(key, r);
    if (prev !== r) this.emit();
    return r;
  }

  resetSplitRatio(): number {
    const pair = this.preferred.length === 2 ? this.preferred : this.lastPair;
    if (!pair) return this.ratio;
    this.ratios.delete(pairKey(pair));
    this.emit();
    return this.ratio;
  }

  /** Viewport width guard. Narrowing below 1024px collapses to the focused side but keeps the
   *  preferred pair, so widening again restores the split. */
  setViewportWidth(width: number): boolean {
    if (!(width > 0) || width === this.width) return false;
    const before = this.key();
    this.width = width;
    return this.commit(before);
  }

  subscribe(fn: (s: ChassisState) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  // ---- internals ---------------------------------------------------------------------

  private rememberPair(): void {
    if (this.preferred.length === 2) this.lastPair = [...this.preferred];
  }

  private key(): string {
    return `${this.preferred.join('+')}|${this.focusSide}|${this.width}|${this.sides.join('+')}`;
  }

  private commit(before: string): boolean {
    const changed = before !== this.key();
    if (changed) this.emit();
    return changed;
  }

  private emit(): void {
    if (this.subs.size === 0) return;
    const s = this.snapshot();
    for (const fn of [...this.subs]) fn(s);
  }
}

// ---- keyboard shortcuts (pure) --------------------------------------------------------

export type ShortcutAction =
  | { type: 'side'; side: Side; split: boolean }
  | { type: 'worm' }
  | { type: 'worm-focus' };

export interface KeyLike {
  key?: string;
  code?: string;
  altKey?: boolean;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
}

const DIGIT_SIDE: Readonly<Record<string, Side>> = {
  Digit1: 'main',
  Numpad1: 'main',
  Digit2: 'patch',
  Numpad2: 'patch',
  Digit3: 'perform',
  Numpad3: 'perform',
};

/** `Alt+1/2/3` pick a side, `Alt+Shift+1/2/3` split with it, `Alt+W` toggles the Worm and
 *  `Ctrl/Cmd+K` opens it and focuses its command line. Uses `code`, not `key`, because
 *  Alt/Shift change what `key` reports. */
export function resolveShortcut(e: KeyLike): ShortcutAction | null {
  const mod = !!(e.ctrlKey || e.metaKey);
  if (e.altKey && !mod) {
    const side = e.code ? DIGIT_SIDE[e.code] : undefined;
    if (side) return { type: 'side', side, split: !!e.shiftKey };
    if (e.code === 'KeyW' && !e.shiftKey) return { type: 'worm' };
    return null;
  }
  if (mod && !e.altKey && !e.shiftKey && (e.code === 'KeyK' || (!e.code && e.key?.toLowerCase() === 'k'))) {
    return { type: 'worm-focus' };
  }
  return null;
}

/** Structural so it runs in Node tests. Matches an <input>, <textarea>, <select>, anything
 *  contenteditable, or anything inside the Worm rack. */
export interface TypingTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

export const WORM_SELECTOR = '[data-worm], .worm-rack';

export function isTypingTarget(t: TypingTargetLike | null | undefined): boolean {
  if (!t) return false;
  const tag = (t.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (t.isContentEditable) return true;
  return !!t.closest?.(`${WORM_SELECTOR}, [contenteditable="true"], [contenteditable=""]`);
}

export interface ShortcutEventLike extends KeyLike {
  target?: TypingTargetLike | null;
  defaultPrevented?: boolean;
  isComposing?: boolean;
}

/** The shortcut a keydown means, or null. Alt+W, Alt+1/2/3, Alt+Shift+1/2/3 and Ctrl/Cmd+K stay
 *  live inside text fields and the Worm rack (so Alt+W can close the Worm while its command line
 *  has focus). A key with no Alt/Ctrl/Cmd held is typing and never resolves in a typing target. */
export function shortcutForEvent(e: ShortcutEventLike): ShortcutAction | null {
  if (e.defaultPrevented || e.isComposing) return null;
  const action = resolveShortcut(e);
  if (!action) return null;
  const modified = !!(e.altKey || e.ctrlKey || e.metaKey);
  if (!modified && isTypingTarget(e.target)) return null;
  return action;
}

/** Apply a resolved shortcut. Returns the side/worm state as a convenience. */
export function applyShortcut(layout: ChassisLayout, a: ShortcutAction): void {
  switch (a.type) {
    case 'side':
      layout.selectSide(a.side, a.split);
      break;
    case 'worm':
      layout.toggleWorm();
      break;
    case 'worm-focus':
      layout.toggleWorm(true);
      break;
  }
}

// ---- DOM controller -----------------------------------------------------------------

export const SIDE_LABEL: Readonly<Record<Side, string>> = { main: 'MAIN', patch: 'PATCH', perform: 'PERFORM' };

export interface ChassisShell {
  root: HTMLElement;
  rail: HTMLElement;
  /** Slots inside the rail for the brand/file controls, transport, and the right-hand tools. */
  railLeft: HTMLElement;
  railCenter: HTMLElement;
  railRight: HTMLElement;
  body: HTMLElement;
  deck: HTMLElement;
  seam: HTMLElement;
  /** One persistent pane per side. Mount each side's faceplate into its pane once. */
  panes: Record<Side, HTMLElement>;
  worm: HTMLElement;
  telemetry: HTMLElement;
  telemetryLeft: HTMLElement;
  telemetryStatus: HTMLElement;
  telemetryRight: HTMLElement;
}

export interface MountChassisOptions {
  /** Element that becomes `.chassis`. Its contents are replaced once. */
  root: HTMLElement;
  layout?: ChassisLayout;
  /** Called after every state change has been applied to the DOM. */
  onChange?: (state: ChassisState) => void;
  /** Called when Ctrl/Cmd+K opens the Worm, so its owner can focus the command line. */
  onWormFocus?: () => void;
  /** localStorage-style key. When set, layout preferences are restored and saved. */
  persistKey?: string;
  /** Where shortcuts are listened for. Defaults to `document`. */
  keyTarget?: Pick<Document, 'addEventListener' | 'removeEventListener'>;
}

export interface ChassisController {
  layout: ChassisLayout;
  shell: ChassisShell;
  destroy(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, attrs: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k]);
  return e;
}

/** Build the chassis frame: rail, deck with three persistent panes and a seam, Worm rack,
 *  telemetry strip. Built once. */
export function buildChassisShell(root: HTMLElement): ChassisShell {
  root.classList.add('chassis');
  root.replaceChildren();

  const rail = el('header', 'rail', { role: 'banner' });
  const railLeft = el('div', 'rail-group rail-left');
  const railCenter = el('div', 'rail-group rail-center');
  const railRight = el('div', 'rail-group rail-right');

  const bank = el('div', 'side-bank', { role: 'group', 'aria-label': 'Side' });
  SIDES.forEach((s, i) => {
    const b = el('button', 'side-btn', { type: 'button', 'data-chassis-side': s, 'aria-pressed': 'false' });
    b.title = `${SIDE_LABEL[s]} (Alt+${i + 1}). Shift+click to split.`;
    const name = el('span', 'side-name');
    name.textContent = SIDE_LABEL[s];
    const tag = el('span', 'side-tag');
    tag.hidden = true;
    b.append(name, tag);
    bank.append(b);
  });
  const split = el('button', 'hw-btn side-split', { type: 'button', 'data-chassis-action': 'split', 'aria-pressed': 'false' });
  split.title = 'Split: two sides at once (Alt+Shift+1/2/3)';
  split.innerHTML = '<span class="led" aria-hidden="true"></span><span>◫ SPLIT</span>';
  railCenter.append(bank, split);
  rail.append(railLeft, railCenter, railRight);

  const body = el('div', 'body-grid');
  const deck = el('main', 'deck', { 'data-mode': 'single' });
  const panes = {} as Record<Side, HTMLElement>;
  for (const s of SIDES) {
    const p = el('section', 'pane', { 'data-side': s, 'aria-label': SIDE_LABEL[s] });
    panes[s] = p;
    deck.append(p);
  }
  const seam = el('div', 'seam', {
    role: 'separator',
    'aria-orientation': 'vertical',
    'aria-label': 'Resize the split',
    tabindex: '0',
  });
  deck.append(seam);

  const worm = el('aside', 'worm-rack hidden', { 'data-worm': '', 'aria-label': 'The Worm' });
  body.append(deck, worm);

  const telemetry = el('footer', 'telemetry', { role: 'contentinfo' });
  const telemetryLeft = el('div', 'tel-group tel-left');
  const telemetryStatus = el('div', 'tel-status', { role: 'status', 'aria-live': 'polite' });
  const telemetryRight = el('div', 'tel-group tel-right');
  telemetry.append(telemetryLeft, telemetryStatus, telemetryRight);

  root.append(rail, body, telemetry);
  return { root, rail, railLeft, railCenter, railRight, body, deck, seam, panes, worm, telemetry, telemetryLeft, telemetryStatus, telemetryRight };
}

const STORE_VERSION = 1;

function loadInit(key: string | undefined): ChassisLayoutInit | undefined {
  if (!key) return undefined;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return undefined;
    const j = JSON.parse(raw) as { v?: number; sides?: unknown[]; focus?: unknown; wormOpen?: unknown; ratios?: Record<string, number> };
    if (j.v !== STORE_VERSION) return undefined;
    return {
      sides: normalizeSides(Array.isArray(j.sides) ? j.sides : []),
      focus: isSide(j.focus) ? j.focus : undefined,
      wormOpen: j.wormOpen === true,
      ratios: j.ratios && typeof j.ratios === 'object' ? j.ratios : undefined,
    };
  } catch {
    return undefined;
  }
}

function saveState(key: string | undefined, layout: ChassisLayout): void {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify({ v: STORE_VERSION, ...layout.toJSON() }));
  } catch {
    /* private mode or full: the layout still works, it just is not remembered */
  }
}

/** Build the shell inside `opts.root` and wire it to a ChassisLayout. */
export function mountChassis(opts: MountChassisOptions): ChassisController {
  const root = opts.root;
  const layout = opts.layout ?? new ChassisLayout(loadInit(opts.persistKey));
  const shell = buildChassisShell(root);
  const cleanups: Array<() => void> = [];
  const on = <T extends EventTarget>(t: T, type: string, fn: (e: never) => void, o?: AddEventListenerOptions): void => {
    t.addEventListener(type, fn as unknown as EventListener, o);
    cleanups.push(() => t.removeEventListener(type, fn as unknown as EventListener, o));
  };

  // ---- paint: attributes only -----------------------------------------------------------
  const paint = (s: ChassisState): void => {
    root.dataset.tier = s.tier;
    root.dataset.phone = s.phone ? 'true' : 'false';
    root.dataset.worm = s.wormOpen ? 'open' : 'closed';
    shell.body.classList.toggle('worm-docked', s.wormOpen);
    shell.worm.classList.toggle('hidden', !s.wormOpen);
    shell.worm.hidden = !s.wormOpen;

    shell.deck.dataset.mode = s.split ? 'dual' : 'single';
    shell.deck.dataset.pair = s.sides.join('-');
    shell.deck.style.setProperty('--hw-split', s.ratio.toFixed(4));
    shell.deck.className = `deck${s.split ? ` dual-${s.sides.join('-')}` : ''}`;

    for (const side of SIDES) {
      const p = shell.panes[side];
      const idx = s.sides.indexOf(side);
      p.hidden = idx < 0;
      p.dataset.pos = idx < 0 ? 'off' : s.split ? (idx === 0 ? 'left' : 'right') : 'solo';
      p.dataset.compact = layout.isCompact(side) ? 'true' : 'false';
      p.classList.toggle('compact', layout.isCompact(side));
    }
    shell.seam.hidden = !s.split;
    const lo = ratioBounds(layout.deckWidth, MIN_PANE_PX);
    shell.seam.setAttribute('aria-valuemin', String(Math.round(lo.lo * 100)));
    shell.seam.setAttribute('aria-valuemax', String(Math.round(lo.hi * 100)));
    shell.seam.setAttribute('aria-valuenow', String(Math.round(s.ratio * 100)));

    // side keys: L/R badges so the pair never depends on colour
    root.querySelectorAll<HTMLElement>('[data-chassis-side]').forEach((b) => {
      const side = b.dataset.chassisSide as Side;
      const idx = s.sides.indexOf(side);
      const shown = idx >= 0;
      b.classList.toggle('active', shown && (!s.split || idx === 0));
      b.classList.toggle('active-r', shown && s.split && idx === 1);
      b.setAttribute('aria-pressed', shown ? 'true' : 'false');
      const tag = b.querySelector<HTMLElement>('.side-tag');
      if (tag) {
        tag.hidden = !(shown && s.split);
        tag.textContent = idx === 0 ? 'L' : idx === 1 ? 'R' : '';
      }
    });
    root.querySelectorAll<HTMLElement>('[data-chassis-action="split"]').forEach((b) => {
      b.classList.toggle('on', s.split);
      b.setAttribute('aria-pressed', s.split ? 'true' : 'false');
      (b as HTMLButtonElement).disabled = !s.canSplit;
      b.title = s.canSplit ? 'Split: two sides at once (Alt+Shift+1/2/3)' : 'Split needs a window at least 1024px wide';
    });
    root.querySelectorAll<HTMLElement>('[data-chassis-action="worm"]').forEach((b) => {
      b.classList.toggle('violet-on', s.wormOpen);
      b.setAttribute('aria-pressed', s.wormOpen ? 'true' : 'false');
    });
  };

  const apply = (s: ChassisState): void => {
    paint(s);
    saveState(opts.persistKey, layout);
    opts.onChange?.(s);
  };
  cleanups.push(layout.subscribe(apply));

  // ---- clicks: delegated so rail buttons that other code adds later still work ----------
  on(root, 'click', (e: MouseEvent) => {
    const t = e.target as Element | null;
    const sideBtn = t?.closest<HTMLElement>('[data-chassis-side]');
    if (sideBtn && root.contains(sideBtn)) {
      layout.selectSide(sideBtn.dataset.chassisSide as Side, e.shiftKey);
      return;
    }
    const act = t?.closest<HTMLElement>('[data-chassis-action]');
    if (act && root.contains(act)) {
      const kind = act.dataset.chassisAction;
      if (kind === 'split') layout.toggleSplit();
      else if (kind === 'worm') layout.toggleWorm();
    }
  });

  // ---- seam: pointer drag + keyboard ----------------------------------------------------
  let seamId: number | null = null;
  const seamTo = (clientX: number): void => {
    const r = shell.deck.getBoundingClientRect();
    if (r.width <= 0) return;
    layout.setSplitRatio((clientX - r.left - SEAM_WIDTH / 2) / Math.max(1, r.width - SEAM_WIDTH));
  };
  on(shell.seam, 'pointerdown', (e: PointerEvent) => {
    if (seamId != null || (e.button !== 0 && e.pointerType === 'mouse')) return;
    seamId = e.pointerId;
    try {
      shell.seam.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic */
    }
    shell.seam.classList.add('is-dragging');
    root.classList.add('is-seam-drag');
    e.preventDefault();
    seamTo(e.clientX);
  });
  on(shell.seam, 'pointermove', (e: PointerEvent) => {
    if (e.pointerId === seamId) seamTo(e.clientX);
  });
  const seamEnd = (e: PointerEvent): void => {
    if (e.pointerId !== seamId) return;
    seamId = null;
    shell.seam.classList.remove('is-dragging');
    root.classList.remove('is-seam-drag');
  };
  on(shell.seam, 'pointerup', seamEnd);
  on(shell.seam, 'pointercancel', seamEnd);
  on(shell.seam, 'lostpointercapture', seamEnd);
  on(shell.seam, 'dblclick', () => {
    layout.resetSplitRatio();
  });
  on(shell.seam, 'keydown', (e: KeyboardEvent) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = layout.ratio - step;
    else if (e.key === 'ArrowRight') next = layout.ratio + step;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = 1;
    else if (e.key === 'Enter') {
      e.preventDefault();
      layout.resetSplitRatio();
      return;
    }
    if (next == null) return;
    e.preventDefault();
    layout.setSplitRatio(next);
  });

  // ---- width guard ------------------------------------------------------------------------
  const measure = (): void => {
    const w = root.clientWidth || (typeof innerWidth === 'number' ? innerWidth : 0);
    if (w > 0) layout.setViewportWidth(w);
  };
  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(measure);
    ro.observe(root);
    cleanups.push(() => ro?.disconnect());
  } else {
    on(window, 'resize', measure);
  }

  // ---- shortcuts --------------------------------------------------------------------------
  const keyTarget = opts.keyTarget ?? document;
  const onKey = (e: KeyboardEvent): void => {
    const action = shortcutForEvent({ target: e.target as Element | null, altKey: e.altKey, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, code: e.code, key: e.key, defaultPrevented: e.defaultPrevented, isComposing: e.isComposing });
    if (!action) return;
    e.preventDefault();
    applyShortcut(layout, action);
    if (action.type === 'worm-focus') opts.onWormFocus?.();
  };
  keyTarget.addEventListener('keydown', onKey as EventListener);
  cleanups.push(() => keyTarget.removeEventListener('keydown', onKey as EventListener));

  measure();
  paint(layout.snapshot());
  opts.onChange?.(layout.snapshot());

  return {
    layout,
    shell,
    destroy(): void {
      for (const fn of cleanups.splice(0)) fn();
    },
  };
}
