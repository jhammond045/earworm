/* Earworm faceplate displays (docs/ui-v2/03 §2).
   MiniScope: a light canvas oscilloscope for Patch Output and Main.
   SpectralBars: a 16-bar OLED graphic EQ you can read, and draw on to edit partials/noise bands.

   Both keep one stable DOM/canvas for their whole life. The maths lives in exported pure
   functions so it is testable in Node. */

// ---- shared helpers -------------------------------------------------------------------

export const clamp01 = (v: number): number => (v > 1 ? 1 : v >= 0 ? v : 0);

export function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// ---- mini scope -----------------------------------------------------------------------

export interface ScopeParams {
  /** Filter cutoff, normalized 0..1. */
  cutoff: number;
  /** Resonance, 0..1. */
  res: number;
  /** Wavefold amount, 0..1. */
  fold: number;
  /** FM / PM depth, 0..1. */
  fm: number;
  /** Output level, 0..1. */
  level: number;
  /** True while the layer is sounding (or auditioning). False draws an idle flat trace. */
  active: boolean;
  /** CSS colour for the trace. Defaults to audio amber. */
  accent?: string;
  /** Optional real time-domain samples (-1..1), e.g. from an AnalyserNode. Wins over the model. */
  samples?: ArrayLike<number>;
}

const HARMONICS = 14;
const CYCLES = 3;

/** Model of the Earworm voice path: a saw-ish harmonic series through the resonant low pass,
 *  phase-modulated, wavefolded and scaled. One scope width shows CYCLES periods.
 *  Output is always within -1..1. `phase` is in cycles (any real number). */
export function scopeSamples(p: ScopeParams, n: number, phase = 0): Float32Array {
  const out = new Float32Array(Math.max(0, n | 0));
  if (out.length === 0 || !p.active) return out;
  const cutoff = clamp01(p.cutoff);
  const res = clamp01(p.res);
  const fold = clamp01(p.fold);
  const fm = clamp01(p.fm);
  const level = clamp01(p.level);
  if (level === 0) return out;

  // Harmonic magnitudes: 1/k saw rolled off by a 2-pole low pass with a resonance peak.
  const corner = 1 + cutoff * (HARMONICS - 1);
  const mag = new Float64Array(HARMONICS + 1);
  let norm = 0;
  for (let k = 1; k <= HARMONICS; k++) {
    const h = k / corner;
    const lp = 1 / Math.sqrt(1 + h ** 4);
    const peak = 1 + res * 2.4 * Math.exp(-(((h - 1) * 2.2) ** 2));
    mag[k] = (1 / k) * lp * peak;
    norm += mag[k];
  }
  const foldGain = 1 + fold * 4;
  const fmDepth = fm * 2.4;

  for (let i = 0; i < out.length; i++) {
    const t = (i / out.length) * CYCLES + phase;
    const ph = 2 * Math.PI * t;
    const x = ph + fmDepth * Math.sin(ph * 2.01);
    let y = 0;
    for (let k = 1; k <= HARMONICS; k++) y += mag[k] * Math.sin(k * x);
    y /= norm;
    if (fold > 0) y = Math.sin(y * foldGain * (Math.PI / 2));
    y *= level;
    out[i] = y > 1 ? 1 : y < -1 ? -1 : y;
  }
  return out;
}

export interface MiniScopeOptions {
  /** Existing canvas to take over. A new one is created otherwise. */
  canvas?: HTMLCanvasElement;
  ariaLabel?: string;
}

const SCOPE_BG = '#020406';
const SCOPE_GRID = 'rgba(160, 190, 220, 0.11)';
const SCOPE_AXIS = 'rgba(160, 190, 220, 0.22)';
const SCOPE_IDLE = 'rgba(190, 205, 225, 0.5)';

export class MiniScope {
  readonly el: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private phase = 0;
  private lastT = 0;
  private reduced = prefersReducedMotion();
  private ro: ResizeObserver | null = null;
  private mq: MediaQueryList | null = null;
  private readonly onMq = (e: MediaQueryListEvent): void => {
    this.reduced = e.matches;
  };

  constructor(opts: MiniScopeOptions = {}) {
    this.el = opts.canvas ?? document.createElement('canvas');
    this.el.classList.add('hw-scope__canvas');
    this.el.setAttribute('role', 'img');
    this.el.setAttribute('aria-label', opts.ariaLabel ?? 'Output oscilloscope');
    this.ctx = this.el.getContext('2d');
    if (typeof ResizeObserver === 'function') {
      this.ro = new ResizeObserver(() => this.fit());
      this.ro.observe(this.el);
    }
    if (typeof matchMedia === 'function') {
      this.mq = matchMedia('(prefers-reduced-motion: reduce)');
      this.mq.addEventListener?.('change', this.onMq);
    }
  }

  /** Match the backing store to the CSS size and device pixel ratio. Cheap when unchanged. */
  fit(): void {
    const w = Math.max(1, Math.round(this.el.clientWidth));
    const h = Math.max(1, Math.round(this.el.clientHeight));
    const dpr = Math.min(3, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1);
    if (w === this.w && h === this.h && dpr === this.dpr && this.el.width) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.el.width = Math.round(w * dpr);
    this.el.height = Math.round(h * dpr);
  }

  /** Draw one frame. Call at animation rate while visible, or once per parameter change when
   *  motion is reduced (the trace then holds a fixed phase). */
  draw(p: ScopeParams, now: number = typeof performance !== 'undefined' ? performance.now() : 0): void {
    const ctx = this.ctx;
    if (!ctx) return;
    this.fit();
    const { w, h, dpr } = this;
    if (this.el.width === 0) return;

    const dt = this.lastT ? Math.min(0.1, (now - this.lastT) / 1000) : 0;
    this.lastT = now;
    if (!this.reduced && p.active) this.phase = (this.phase + dt * 0.7) % 1;
    const phase = this.reduced ? 0 : this.phase;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // phosphor persistence when animating; a clean clear when motion is reduced
    ctx.globalAlpha = 1;
    ctx.fillStyle = this.reduced ? SCOPE_BG : 'rgba(2, 4, 6, 0.55)';
    ctx.fillRect(0, 0, w, h);

    // graticule: 4 × 2 divisions + centre axis
    ctx.lineWidth = 1;
    ctx.strokeStyle = SCOPE_GRID;
    ctx.beginPath();
    for (let i = 1; i < 4; i++) {
      const x = Math.round((w * i) / 4) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    ctx.stroke();
    ctx.strokeStyle = SCOPE_AXIS;
    ctx.beginPath();
    const mid = Math.round(h / 2) + 0.5;
    ctx.moveTo(0, mid);
    ctx.lineTo(w, mid);
    ctx.stroke();

    const n = Math.max(32, Math.min(256, Math.floor(w / 1.5)));
    const data = p.samples && p.samples.length > 1 ? p.samples : scopeSamples(p, n, phase);
    const len = data.length;
    const amp = (h / 2) * 0.86;

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (!p.active && !(p.samples && p.samples.length > 1)) {
      // idle: a dashed flat line, distinguishable from a live trace by pattern, not colour
      ctx.strokeStyle = SCOPE_IDLE;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, mid);
      ctx.lineTo(w, mid);
      ctx.stroke();
      ctx.setLineDash([]);
      return;
    }

    const trace = (): void => {
      ctx.beginPath();
      for (let i = 0; i < len; i++) {
        const x = (i / (len - 1)) * w;
        const y = h / 2 - data[i] * amp;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };
    const color = p.accent || '#ff9f1c';
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.28; // glow pass
    ctx.lineWidth = 4;
    trace();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.6;
    trace();
  }

  destroy(): void {
    this.ro?.disconnect();
    this.ro = null;
    this.mq?.removeEventListener?.('change', this.onMq);
    this.mq = null;
    this.ctx = null;
  }
}

// ---- spectral bars --------------------------------------------------------------------

/** Which band a horizontal position falls in. Clamped, so dragging past the edge sticks. */
export function bandIndexAt(x: number, width: number, bands: number): number {
  if (!(width > 0) || bands <= 0) return 0;
  const i = Math.floor((x / width) * bands);
  return i < 0 ? 0 : i >= bands ? bands - 1 : i;
}

/** Bar value for a vertical position: top = 1, bottom = 0. Clamped. */
export function valueAtY(y: number, height: number): number {
  if (!(height > 0)) return 0;
  return clamp01(1 - y / height);
}

/** Bands touched by a stroke from (i0, v0) to (i1, v1): every band in between gets a
 *  linearly interpolated value, so a fast drag never leaves gaps. */
export function strokeBands(i0: number, v0: number, i1: number, v1: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const step = i1 >= i0 ? 1 : -1;
  const span = Math.abs(i1 - i0);
  for (let k = 0; k <= span; k++) {
    const i = i0 + k * step;
    out.push([i, span === 0 ? v1 : clamp01(v0 + ((v1 - v0) * k) / span)]);
  }
  return out;
}

export interface SpectralBarsOptions {
  bands?: number;
  /** Present = interactive (pointer draw + keyboard). Absent = read-only display. */
  onEdit?: (bandIndex: number, value01: number) => void;
  /** One call when a stroke or key press ends, for undo coalescing. */
  onCommit?: () => void;
  ariaLabel?: string;
  /** Names for screen readers, one per band (e.g. "band 3, 450 Hz"). */
  bandLabel?: (i: number) => string;
}

export class SpectralBars {
  readonly el: HTMLElement;
  readonly bands: number;
  private readonly bars: HTMLElement[] = [];
  private readonly fills: HTMLElement[] = [];
  private readonly vals: Float32Array;
  private readonly shown: Float32Array;
  private readonly opts: SpectralBarsOptions;
  private readonly interactive: boolean;
  private activeBand = 0;
  private dragId: number | null = null;
  private lastBand = -1;
  private lastVal = 0;
  private dirty = false;
  private readonly cleanups: Array<() => void> = [];

  constructor(opts: SpectralBarsOptions = {}) {
    this.opts = opts;
    this.bands = Math.max(1, Math.floor(opts.bands ?? 16));
    this.interactive = !!opts.onEdit;
    this.vals = new Float32Array(this.bands);
    this.shown = new Float32Array(this.bands).fill(-1);

    const el = document.createElement('div');
    el.className = 'hw-bars' + (this.interactive ? ' hw-bars--edit' : '');
    el.style.setProperty('--bands', String(this.bands));
    const label = opts.ariaLabel ?? 'Spectral bands';
    if (this.interactive) {
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', `${label}. Left and right choose a band, up and down change it.`);
    } else {
      el.setAttribute('role', 'img');
      el.setAttribute('aria-label', label);
    }
    for (let i = 0; i < this.bands; i++) {
      const b = document.createElement('span');
      b.className = 'hw-bars__bar';
      const fill = document.createElement('i');
      fill.className = 'hw-bars__fill';
      b.append(fill);
      this.fills.push(fill);
      if (this.interactive) {
        b.setAttribute('role', 'slider');
        b.tabIndex = i === 0 ? 0 : -1;
        b.setAttribute('aria-label', opts.bandLabel?.(i) ?? `Band ${i + 1}`);
        b.setAttribute('aria-valuemin', '0');
        b.setAttribute('aria-valuemax', '1');
        b.setAttribute('aria-valuenow', '0');
        b.setAttribute('aria-orientation', 'vertical');
        b.addEventListener('focus', () => this.setActive(i, false));
      }
      this.bars.push(b);
      el.append(b);
    }
    this.el = el;
    this.paint();
    if (this.interactive) this.wire();
  }

  /** Push new band magnitudes (0..1). Ignored while the user is drawing. Only changed bars
   *  touch the DOM, so this is safe at frame rate. */
  update(bands01: ArrayLike<number>): void {
    if (this.dragId != null) return;
    const n = Math.min(this.bands, bands01.length);
    for (let i = 0; i < n; i++) this.vals[i] = clamp01(Number.isFinite(bands01[i]) ? bands01[i] : 0);
    this.paint();
  }

  get values(): Float32Array {
    return this.vals;
  }

  destroy(): void {
    for (const fn of this.cleanups.splice(0)) fn();
    this.el.remove();
  }

  private paint(): void {
    for (let i = 0; i < this.bands; i++) {
      const q = Math.round(this.vals[i] * 200) / 200; // 0.5% steps
      if (q === this.shown[i]) continue;
      this.shown[i] = q;
      this.fills[i].style.height = `${q * 100}%`;
      if (this.interactive) this.bars[i].setAttribute('aria-valuenow', String(q));
    }
  }

  private setActive(i: number, focus: boolean): void {
    if (i === this.activeBand && !focus) return;
    this.bars[this.activeBand].tabIndex = -1;
    this.activeBand = i;
    this.bars[i].tabIndex = 0;
    if (focus) this.bars[i].focus();
  }

  private edit(i: number, v: number): void {
    const q = clamp01(v);
    if (this.vals[i] === q) return;
    this.vals[i] = q;
    this.dirty = true;
    this.paint();
    this.opts.onEdit?.(i, q);
  }

  private wire(): void {
    const el = this.el;
    const add = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void): void => {
      el.addEventListener(type, fn as EventListener);
      this.cleanups.push(() => el.removeEventListener(type, fn as EventListener));
    };

    const at = (e: PointerEvent): [number, number] => {
      const r = el.getBoundingClientRect();
      return [bandIndexAt(e.clientX - r.left, r.width, this.bands), valueAtY(e.clientY - r.top, r.height)];
    };
    const draw = (e: PointerEvent): void => {
      const [i, v] = at(e);
      const from = this.lastBand < 0 ? i : this.lastBand;
      const fromVal = this.lastBand < 0 ? v : this.lastVal;
      for (const [bi, bv] of strokeBands(from, fromVal, i, v)) this.edit(bi, bv);
      this.lastBand = i;
      this.lastVal = v;
      this.setActive(i, false);
    };

    add('pointerdown', (e) => {
      if (this.dragId != null || (e.button !== 0 && e.pointerType === 'mouse')) return;
      this.dragId = e.pointerId;
      this.lastBand = -1;
      this.dirty = false;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic */
      }
      el.classList.add('is-drawing');
      e.preventDefault();
      draw(e);
    });
    add('pointermove', (e) => {
      if (e.pointerId === this.dragId) draw(e);
    });
    const end = (e: PointerEvent): void => {
      if (e.pointerId !== this.dragId) return;
      this.dragId = null;
      this.lastBand = -1;
      el.classList.remove('is-drawing');
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {
        /* released */
      }
      if (this.dirty) this.opts.onCommit?.();
      this.dirty = false;
    };
    add('pointerup', end);
    add('pointercancel', end);
    add('lostpointercapture', end);

    add('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const i = this.activeBand;
      const small = e.shiftKey ? 0.01 : 0.05;
      switch (e.key) {
        case 'ArrowLeft':
          this.setActive(Math.max(0, i - 1), true);
          break;
        case 'ArrowRight':
          this.setActive(Math.min(this.bands - 1, i + 1), true);
          break;
        case 'ArrowUp':
          this.edit(i, this.vals[i] + small);
          break;
        case 'ArrowDown':
          this.edit(i, this.vals[i] - small);
          break;
        case 'PageUp':
          this.edit(i, this.vals[i] + 0.25);
          break;
        case 'PageDown':
          this.edit(i, this.vals[i] - 0.25);
          break;
        case 'Home':
          this.edit(i, 0);
          break;
        case 'End':
          this.edit(i, 1);
          break;
        default:
          return;
      }
      e.preventDefault();
      if (this.dirty) {
        this.opts.onCommit?.();
        this.dirty = false;
      }
    });
  }
}
