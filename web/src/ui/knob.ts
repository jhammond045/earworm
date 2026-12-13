/* Earworm hardware knob (docs/ui-v2/02 §1, 03 §1).
   A crisp SVG knurled Bakelite cap with a value arc, a cyan modulation reach arc, a live
   modulation dot, a mod-count badge, an `M` macro tick and a value-ownership glyph.

   Stable DOM: the constructor builds every node once. Drags, wheel turns, key presses and
   60 fps live frames only ever touch attributes and text of existing nodes. Nothing is
   created, removed or re-parented after construction, so held notes and multi-touch
   gestures on other controls never break.

   The math lives in exported pure functions so it can be tested in Node without a DOM. */

// ---- pure geometry & value math -------------------------------------------------------

/** Pointer sweep in degrees, 0 = straight up, clockwise positive. 270° total. */
export const ANGLE_MIN = -135;
export const ANGLE_MAX = 135;

export type KnobSize = 'hero' | 'std' | 'trim';
/** Three intentional physical sizes so hands know where to go (docs/ui-v2/02 §1). */
export const KNOB_PX: Readonly<Record<KnobSize, number>> = { hero: 50, std: 38, trim: 28 };

/** Full travel takes this many vertical pixels; Shift divides the rate by FINE_DIVISOR. */
export const DRAG_PX_PER_FULL = 160;
export const FINE_DIVISOR = 10;
/** Wheel: normalized change per CSS pixel of delta. */
export const WHEEL_PER_PX = 0.0025;

export const clamp01 = (v: number): number => (v > 1 ? 1 : v >= 0 ? v : 0);

/** NaN-safe clamp: anything non-finite becomes `fallback`. */
export function safeNorm(v: number, fallback = 0): number {
  return Number.isFinite(v) ? clamp01(v) : fallback;
}

export function valueToAngle(v: number): number {
  return ANGLE_MIN + clamp01(v) * (ANGLE_MAX - ANGLE_MIN);
}

export function angleToValue(deg: number): number {
  return clamp01((deg - ANGLE_MIN) / (ANGLE_MAX - ANGLE_MIN));
}

/** Point on a circle. 0° is straight up, positive is clockwise (SVG y grows down). */
export function polar(cx: number, cy: number, r: number, deg: number): { x: number; y: number } {
  const rad = (deg * Math.PI) / 180;
  return { x: cx + r * Math.sin(rad), y: cy - r * Math.cos(rad) };
}

const f2 = (n: number): string => (Math.round(n * 100) / 100).toString();

/** SVG arc path between two normalized values on a knob of centre (cx, cy) and radius r.
 *  Returns '' when the span is empty so a hidden arc costs nothing. */
export function arcPath(cx: number, cy: number, r: number, v0: number, v1: number): string {
  const a = clamp01(Math.min(v0, v1));
  const b = clamp01(Math.max(v0, v1));
  if (b - a < 0.0005) return '';
  const p0 = polar(cx, cy, r, valueToAngle(a));
  const p1 = polar(cx, cy, r, valueToAngle(b));
  const large = (b - a) * (ANGLE_MAX - ANGLE_MIN) > 180 ? 1 : 0;
  return `M${f2(p0.x)} ${f2(p0.y)}A${f2(r)} ${f2(r)} 0 ${large} 1 ${f2(p1.x)} ${f2(p1.y)}`;
}

/** Incremental vertical drag. `dyPx` is the upward pointer travel since the last event
 *  (positive = up = increase). Incremental so toggling Shift mid-drag never jumps. */
export function dragValue(value: number, dyPx: number, fine = false): number {
  const rate = (fine ? 1 / FINE_DIVISOR : 1) / DRAG_PX_PER_FULL;
  return clamp01(value + dyPx * rate);
}

/** Wheel turn. `deltaY` follows the DOM: negative (scroll up) increases the value. */
export function wheelValue(value: number, deltaY: number, fine = false): number {
  const rate = (fine ? 1 / FINE_DIVISOR : 1) * WHEEL_PER_PX;
  return clamp01(value - deltaY * rate);
}

/** Keyboard step for the slider role. Returns null for keys the knob does not handle. */
export function keyValue(value: number, key: string, fine = false): number | null {
  const small = fine ? 0.001 : 0.01;
  switch (key) {
    case 'ArrowUp':
    case 'ArrowRight':
      return clamp01(value + small);
    case 'ArrowDown':
    case 'ArrowLeft':
      return clamp01(value - small);
    case 'PageUp':
      return clamp01(value + 0.1);
    case 'PageDown':
      return clamp01(value - 0.1);
    case 'Home':
      return 0;
    case 'End':
      return 1;
    default:
      return null;
  }
}

// ---- ownership glyphs -----------------------------------------------------------------

/** Value ownership (docs/ui-v2/02 §1): what currently drives a parameter. Every state has a
 *  distinct glyph so nothing depends on colour. */
export const OWNERSHIP = {
  stored: { glyph: '◆', label: 'stored state' },
  morph: { glyph: '↔', label: 'morphing' },
  auto: { glyph: '≋', label: 'automation lane' },
  override: { glyph: '✋', label: 'manual override' },
  rec: { glyph: '◉', label: 'recording' },
  mod: { glyph: '∿', label: 'modulated' },
} as const;

export type OwnershipKind = keyof typeof OWNERSHIP;
export type OwnershipGlyph = (typeof OWNERSHIP)[OwnershipKind]['glyph'];

const GLYPH_TO_KIND = new Map<string, OwnershipKind>(
  (Object.keys(OWNERSHIP) as OwnershipKind[]).map((k) => [OWNERSHIP[k].glyph, k]),
);

export function isOwnershipGlyph(g: unknown): g is OwnershipGlyph {
  return typeof g === 'string' && GLYPH_TO_KIND.has(g);
}

/** Accepts a glyph or a kind name; anything else (including null) means "no glyph". */
export function ownershipKind(input: string | null | undefined): OwnershipKind | null {
  if (!input) return null;
  if (GLYPH_TO_KIND.has(input)) return GLYPH_TO_KIND.get(input)!;
  return input in OWNERSHIP ? (input as OwnershipKind) : null;
}

export function ownershipLabel(input: string | null | undefined): string {
  const k = ownershipKind(input);
  return k ? OWNERSHIP[k].label : '';
}

/** aria-valuetext: the readout, plus what drives the value when that is worth saying. */
export function valueText(formatted: string, own: string | null | undefined): string {
  const k = ownershipKind(own);
  if (!k || k === 'stored') return formatted;
  return `${formatted}, ${OWNERSHIP[k].label}`;
}

// ---- the widget -----------------------------------------------------------------------

export interface HardwareKnobOptions {
  size?: KnobSize;
  label: string;
  /** Normalized 0..1. */
  value?: number;
  /** Double-click / double-tap target, normalized. Defaults to 0. */
  defaultValue?: number;
  format?: (v: number) => string;
  /** Fires on every change while turning (drag, wheel, key). */
  onInput?: (v: number) => void;
  /** Fires once when a gesture ends (pointer up, key press, reset, debounced wheel). */
  onCommit?: (v: number) => void;
  /** Small diamond CV pin tucked above the knob (Pulsar-23 `MOD ↳` grammar). */
  modJack?: { id: string; onClick?: () => void };
  ariaLabel?: string;
  /** Opaque keys the host uses to find this knob again (P-LOCK, Perform mapping). */
  perfKey?: string;
  dataKey?: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const DOUBLE_TAP_MS = 320;
const TAP_SLOP_PX = 4;
const WHEEL_COMMIT_MS = 240;

let uid = 0;

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const k of Object.keys(attrs)) el.setAttribute(k, String(attrs[k]));
  return el;
}

function html<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

export class HardwareKnob {
  /** Root element: append it where the knob belongs. */
  readonly el: HTMLElement;
  readonly size: KnobSize;
  readonly px: number;

  private v: number;
  private readonly def: number;
  private readonly fmt: (v: number) => string;
  private readonly opts: HardwareKnobOptions;

  private readonly dial: HTMLElement; // role=slider
  private readonly out: HTMLOutputElement;
  private readonly own: HTMLElement;
  private readonly badge: HTMLElement;
  private readonly macro: HTMLElement;
  private readonly pointer: SVGGElement;
  private readonly valArc: SVGPathElement;
  private readonly modArc: SVGPathElement;
  private readonly liveDot: SVGCircleElement;
  private readonly jackEl: HTMLButtonElement | null = null;

  private readonly c: number; // centre
  private readonly trackR: number;
  private readonly modR: number;

  private text = '';
  private ownGlyph = '';
  private live: number | null = null;
  private modKey = '';

  // gesture state
  private dragId: number | null = null;
  private lastY = 0;
  private downY = 0;
  private downX = 0;
  private dragStart = 0;
  private moved = false;
  private lastTapAt = 0;
  private wheelTimer: ReturnType<typeof setTimeout> | null = null;
  private wheelDirty = false;
  private readonly cleanups: Array<() => void> = [];

  constructor(opts: HardwareKnobOptions) {
    this.opts = opts;
    this.size = opts.size ?? 'std';
    this.px = KNOB_PX[this.size];
    this.fmt = opts.format ?? ((v) => `${Math.round(v * 100)}%`);
    this.def = safeNorm(opts.defaultValue ?? 0);
    this.v = safeNorm(opts.value ?? this.def);

    const S = this.px;
    this.c = S / 2;
    this.modR = S / 2 - 1.2;
    const modW = 1.8;
    const trackW = this.size === 'hero' ? 3 : this.size === 'std' ? 2.6 : 2.2;
    this.trackR = this.modR - modW / 2 - trackW / 2 - 1;
    const capR = this.trackR - trackW / 2 - 1.6;
    const id = ++uid;

    // ---- root + label + readout
    this.el = html('div', `hw-knob hw-knob--${this.size}`);
    if (opts.dataKey) this.el.dataset.key = opts.dataKey;
    if (opts.perfKey) this.el.dataset.perfKey = opts.perfKey;

    const dialWrap = html('div', 'hw-knob__dial');
    dialWrap.style.width = `${S}px`;
    dialWrap.style.height = `${S}px`;

    this.dial = html('div', 'hw-knob__slider');
    this.dial.tabIndex = 0;
    this.dial.setAttribute('role', 'slider');
    this.dial.setAttribute('aria-label', opts.ariaLabel ?? opts.label);
    this.dial.setAttribute('aria-valuemin', '0');
    this.dial.setAttribute('aria-valuemax', '1');
    this.dial.setAttribute('aria-orientation', 'vertical');

    // ---- svg
    const root = svg('svg', { viewBox: `0 0 ${S} ${S}`, width: S, height: S, 'aria-hidden': 'true', focusable: 'false' });
    root.setAttribute('class', 'hw-knob__svg');
    const defs = svg('defs', {});
    const grad = svg('radialGradient', { id: `hwk-g${id}`, cx: '35%', cy: '28%', r: '80%' });
    grad.append(
      svg('stop', { offset: '0', 'stop-color': 'var(--hw-cap-hi, #6b7686)' }),
      svg('stop', { offset: '0.45', 'stop-color': 'var(--hw-cap-mid, #262d38)' }),
      svg('stop', { offset: '1', 'stop-color': 'var(--hw-cap-lo, #0a0c10)' }),
    );
    defs.append(grad);
    root.append(defs);

    root.append(svg('circle', { class: 'hw-knob__track', cx: this.c, cy: this.c, r: this.trackR, 'stroke-width': trackW }));
    this.modArc = svg('path', { class: 'hw-knob__mod', 'stroke-width': modW });
    this.valArc = svg('path', { class: 'hw-knob__val', 'stroke-width': trackW });
    root.append(this.modArc, this.valArc);

    // knurled cap: a dashed ring gives N evenly spaced teeth
    root.append(svg('circle', { class: 'hw-knob__cap-rim', cx: this.c, cy: this.c, r: capR + 0.8 }));
    root.append(svg('circle', { class: 'hw-knob__cap', cx: this.c, cy: this.c, r: capR, fill: `url(#hwk-g${id})` }));
    const teeth = this.size === 'hero' ? 28 : this.size === 'std' ? 22 : 16;
    const dash = (2 * Math.PI * (capR - 0.3)) / teeth / 2;
    root.append(
      svg('circle', {
        class: 'hw-knob__knurl',
        cx: this.c,
        cy: this.c,
        r: capR - 0.3,
        'stroke-width': Math.max(1.4, capR * 0.14),
        'stroke-dasharray': `${f2(dash)} ${f2(dash)}`,
      }),
    );
    root.append(svg('circle', { class: 'hw-knob__shine', cx: this.c, cy: this.c, r: capR * 0.62 }));

    this.pointer = svg('g', {});
    this.pointer.setAttribute('class', 'hw-knob__pointer');
    this.pointer.append(
      svg('line', {
        x1: this.c,
        y1: this.c - capR * 0.34,
        x2: this.c,
        y2: this.c - capR + 1,
        'stroke-width': this.size === 'trim' ? 1.8 : 2.2,
        'stroke-linecap': 'round',
      }),
    );
    root.append(this.pointer);

    this.liveDot = svg('circle', { class: 'hw-knob__live', r: this.size === 'hero' ? 2.6 : this.size === 'std' ? 2.3 : 2 });
    this.liveDot.setAttribute('visibility', 'hidden');
    root.append(this.liveDot);
    dialWrap.append(root);

    this.badge = html('span', 'hw-knob__badge');
    this.badge.hidden = true;
    this.macro = html('span', 'hw-knob__macro', 'M');
    this.macro.hidden = true;
    this.macro.title = 'Driven by a macro';
    dialWrap.append(this.badge, this.macro);

    // the slider covers the dial so pointer + focus ring share one hit target
    this.dial.append(dialWrap);

    const lab = html('span', 'hw-knob__label', opts.label);
    this.own = html('span', 'hw-knob__own');
    this.own.setAttribute('aria-hidden', 'true');
    this.own.hidden = true;
    const labRow = html('span', 'hw-knob__labrow');
    labRow.append(lab, this.own);

    this.out = document.createElement('output');
    this.out.className = 'hw-knob__out';
    this.out.setAttribute('aria-hidden', 'true');

    if (opts.modJack) {
      const j = html('button', 'jack cv-sock hw-knob__jack');
      j.type = 'button';
      j.dataset.jackId = opts.modJack.id;
      j.setAttribute('aria-label', `Modulation input for ${opts.ariaLabel ?? opts.label}`);
      j.title = 'MOD ↳';
      const onClick = opts.modJack.onClick;
      this.listen(j, 'pointerdown', (e) => e.stopPropagation());
      this.listen(j, 'click', (e) => {
        e.stopPropagation();
        onClick?.();
      });
      this.jackEl = j;
      this.el.append(j);
    }

    this.el.append(this.dial, labRow, this.out);

    this.wire();
    this.render(true);
  }

  // ---- public imperative API (all cheap, no DOM creation) ----------------------------

  get value(): number {
    return this.v;
  }

  get dragging(): boolean {
    return this.dragId != null;
  }

  /** Set the value from the model. Ignored while the user is dragging this knob so a store
   *  echo can never fight the hand. `formatted` overrides the format() text for this call. */
  setValue(norm: number, formatted?: string): void {
    if (this.dragId != null) return;
    const n = safeNorm(norm, this.v);
    const changed = n !== this.v;
    this.v = n;
    this.render(changed, formatted);
  }

  /** Modulation reach (normalized lo..hi), route count for the `∿N` badge, and the `M` tick. */
  setModRange(lo: number, hi: number, count: number, hasMacro: boolean): void {
    const key = `${f2(lo)}|${f2(hi)}|${count}|${hasMacro ? 1 : 0}`;
    if (key === this.modKey) return;
    this.modKey = key;
    const a = safeNorm(lo);
    const b = safeNorm(hi);
    const d = arcPath(this.c, this.c, this.modR, a, b);
    this.modArc.setAttribute('d', d);
    this.modArc.setAttribute('visibility', d ? 'visible' : 'hidden');
    const n = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
    this.badge.hidden = n === 0;
    this.badge.textContent = n ? `∿${n}` : '';
    this.badge.title = n ? `${n} modulation ${n === 1 ? 'route' : 'routes'}` : '';
    this.macro.hidden = !hasMacro;
    this.el.classList.toggle('is-modulated', n > 0 || !!d);
  }

  /** Live modulated value (the loudest sounding voice) as a moving dot, or null to hide. */
  setLiveValue(norm: number | null): void {
    if (norm == null || !Number.isFinite(norm)) {
      if (this.live != null) {
        this.live = null;
        this.liveDot.setAttribute('visibility', 'hidden');
      }
      return;
    }
    const n = clamp01(norm);
    if (this.live != null && Math.abs(n - this.live) < 0.002) return;
    if (this.live == null) this.liveDot.setAttribute('visibility', 'visible');
    this.live = n;
    const p = polar(this.c, this.c, this.modR, valueToAngle(n));
    this.liveDot.setAttribute('cx', f2(p.x));
    this.liveDot.setAttribute('cy', f2(p.y));
  }

  /** `◆ ↔ ≋ ✋ ◉ ∿` (or the kind name). Anything else clears the glyph. */
  setOwnership(glyph: string | null | undefined): void {
    const k = ownershipKind(glyph);
    const g = k ? OWNERSHIP[k].glyph : '';
    if (g === this.ownGlyph) return;
    this.ownGlyph = g;
    this.own.textContent = g;
    this.own.hidden = !g;
    this.own.title = k ? OWNERSHIP[k].label : '';
    if (k) this.el.dataset.own = k;
    else delete this.el.dataset.own;
    this.dial.setAttribute('aria-valuetext', valueText(this.text, g));
  }

  /** Selection / P-LOCK / "the Worm is editing this" highlight. */
  setHighlighted(on: boolean): void {
    this.el.classList.toggle('is-hl', on);
  }

  focus(): void {
    this.dial.focus();
  }

  destroy(): void {
    if (this.wheelTimer) clearTimeout(this.wheelTimer);
    this.wheelTimer = null;
    for (const fn of this.cleanups.splice(0)) fn();
    this.el.remove();
  }

  // ---- rendering -----------------------------------------------------------------------

  private render(valueChanged: boolean, formatted?: string): void {
    const text = formatted ?? this.fmt(this.v);
    if (valueChanged) {
      this.valArc.setAttribute('d', arcPath(this.c, this.c, this.trackR, 0, this.v));
      this.pointer.setAttribute('transform', `rotate(${f2(valueToAngle(this.v))} ${this.c} ${this.c})`);
      this.dial.setAttribute('aria-valuenow', String(Math.round(this.v * 10000) / 10000));
    }
    if (text !== this.text) {
      this.text = text;
      this.out.textContent = text;
      this.dial.setAttribute('aria-valuetext', valueText(text, this.ownGlyph));
    }
  }

  // ---- gestures ------------------------------------------------------------------------

  private listen<K extends keyof HTMLElementEventMap>(
    el: HTMLElement,
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
    opt?: AddEventListenerOptions,
  ): void {
    el.addEventListener(type, fn as EventListener, opt);
    this.cleanups.push(() => el.removeEventListener(type, fn as EventListener, opt));
  }

  /** User-driven change: update the view, tell the host. */
  private turn(next: number): boolean {
    if (next === this.v) return false;
    this.v = next;
    this.render(true);
    this.opts.onInput?.(next);
    return true;
  }

  private commit(): void {
    this.opts.onCommit?.(this.v);
  }

  private wire(): void {
    const d = this.dial;

    this.listen(d, 'pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (this.dragId != null) return; // a second finger on the same knob is ignored
      this.dragId = e.pointerId;
      this.lastY = this.downY = e.clientY;
      this.downX = e.clientX;
      this.dragStart = this.v;
      this.moved = false;
      try {
        d.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic events have no active pointer */
      }
      this.el.classList.add('is-dragging');
      d.focus({ preventScroll: true });
      e.preventDefault();
    });

    this.listen(d, 'pointermove', (e) => {
      if (e.pointerId !== this.dragId) return;
      if (!this.moved && Math.hypot(e.clientX - this.downX, e.clientY - this.downY) > TAP_SLOP_PX) this.moved = true;
      const dy = this.lastY - e.clientY;
      this.lastY = e.clientY;
      if (dy !== 0) this.turn(dragValue(this.v, dy, e.shiftKey));
    });

    const end = (e: PointerEvent): void => {
      if (e.pointerId !== this.dragId) return;
      this.dragId = null;
      this.el.classList.remove('is-dragging');
      try {
        d.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      if (this.moved) {
        this.lastTapAt = 0;
        if (this.v !== this.dragStart) this.commit();
        return;
      }
      // a tap: two within DOUBLE_TAP_MS reset to the default (mouse and touch alike)
      const now = e.timeStamp;
      if (this.lastTapAt && now - this.lastTapAt <= DOUBLE_TAP_MS) {
        this.lastTapAt = 0;
        this.reset();
      } else {
        this.lastTapAt = now;
      }
    };
    this.listen(d, 'pointerup', end);
    this.listen(d, 'pointercancel', (e) => {
      if (e.pointerId !== this.dragId) return;
      end(e);
      this.lastTapAt = 0;
    });
    this.listen(d, 'lostpointercapture', (e) => {
      if (e.pointerId === this.dragId) end(e);
    });

    this.listen(
      d,
      'wheel',
      (e) => {
        e.preventDefault();
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1;
        if (this.turn(wheelValue(this.v, e.deltaY * unit, e.shiftKey))) {
          this.wheelDirty = true;
          if (this.wheelTimer) clearTimeout(this.wheelTimer);
          this.wheelTimer = setTimeout(() => {
            this.wheelTimer = null;
            if (this.wheelDirty) {
              this.wheelDirty = false;
              this.commit();
            }
          }, WHEEL_COMMIT_MS);
        }
      },
      { passive: false },
    );

    this.listen(d, 'keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const next = keyValue(this.v, e.key, e.shiftKey);
      if (next == null) return;
      e.preventDefault();
      e.stopPropagation();
      if (this.turn(next)) this.commit();
    });

    // Native double-click: mouse users on browsers that synthesize it before our own timing.
    this.listen(d, 'dblclick', (e) => {
      e.preventDefault();
      if (this.lastTapAt === 0 && this.v === this.def) return; // our tap logic already reset
      this.reset();
    });
  }

  /** Reset to the default value (double-click / double-tap). */
  reset(): void {
    if (this.turn(this.def)) this.commit();
  }
}
