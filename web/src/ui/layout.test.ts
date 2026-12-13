import { describe, expect, it, vi } from 'vitest';
import {
  applyShortcut,
  ChassisLayout,
  clampRatio,
  FULL_MIN_WIDTH,
  isTypingTarget,
  normalizeSides,
  pairKey,
  ratioBounds,
  resolveShortcut,
  SPLIT_MIN_WIDTH,
  tierFor,
  WORM_WIDTH,
  WORM_WIDTH_BANKED,
  wormColumnWidth,
  shortcutForEvent,
} from './layout';

const wide = (init = {}) => new ChassisLayout({ viewportWidth: 1440, ...init });

describe('tiers', () => {
  it('maps widths to full / banked / paged', () => {
    expect(tierFor(1920)).toBe('full');
    expect(tierFor(FULL_MIN_WIDTH)).toBe('full');
    expect(tierFor(FULL_MIN_WIDTH - 1)).toBe('banked');
    expect(tierFor(SPLIT_MIN_WIDTH)).toBe('banked');
    expect(tierFor(SPLIT_MIN_WIDTH - 1)).toBe('paged');
    expect(tierFor(390)).toBe('paged');
  });
});

describe('normalizeSides', () => {
  it('dedupes, drops junk, orders canonically, keeps at most two', () => {
    expect(normalizeSides(['patch', 'main'])).toEqual(['main', 'patch']);
    expect(normalizeSides(['perform', 'perform'])).toEqual(['perform']);
    expect(normalizeSides(['nope', 'patch', 7 as unknown as string])).toEqual(['patch']);
    expect(normalizeSides([])).toEqual([]);
    // three given: the first two the caller listed win
    expect(normalizeSides(['perform', 'patch', 'main'])).toEqual(['patch', 'perform']);
    expect(pairKey(['patch', 'main'])).toBe('main+patch');
  });
});

describe('single side selection', () => {
  it('starts on MAIN alone and switches with a plain select', () => {
    const l = wide();
    expect(l.sides).toEqual(['main']);
    expect(l.split).toBe(false);
    expect(l.selectSide('patch')).toBe(true);
    expect(l.sides).toEqual(['patch']);
    expect(l.focus).toBe('patch');
    expect(l.selectSide('patch')).toBe(false); // no change
  });

  it('ignores an unknown side', () => {
    const l = wide();
    expect(l.selectSide('bogus' as 'main')).toBe(false);
    expect(l.sides).toEqual(['main']);
  });
});

describe('dual side transitions', () => {
  it('Shift+select opens a canonical pair from a single side', () => {
    const l = wide();
    l.selectSide('patch', true);
    expect(l.sides).toEqual(['main', 'patch']);
    expect(l.focus).toBe('patch');

    const p = wide({ sides: ['perform'] });
    p.selectSide('main', true);
    expect(p.sides).toEqual(['main', 'perform']); // canonical order, not click order
  });

  it('Shift on the side already shown stays single', () => {
    const l = wide();
    expect(l.selectSide('main', true)).toBe(false);
    expect(l.sides).toEqual(['main']);
  });

  it('plain select inside a pair returns to that single side', () => {
    const l = wide({ sides: ['main', 'patch'] });
    l.selectSide('patch');
    expect(l.sides).toEqual(['patch']);
  });

  it('Shift on a side already in the pair drops it', () => {
    const l = wide({ sides: ['main', 'patch'] });
    l.selectSide('main', true);
    expect(l.sides).toEqual(['patch']);
    expect(l.focus).toBe('patch');
  });

  it('Shift on the third side replaces the unfocused member', () => {
    const l = wide({ sides: ['main', 'patch'], focus: 'patch' });
    l.selectSide('perform', true);
    expect(l.sides).toEqual(['patch', 'perform']);
    expect(l.focus).toBe('perform');
  });

  it('toggleSplit opens a default partner, then collapses and remembers it', () => {
    const l = wide({ sides: ['perform'] });
    expect(l.toggleSplit()).toBe(true);
    expect(l.sides).toEqual(['patch', 'perform']);
    expect(l.toggleSplit()).toBe(true);
    expect(l.sides).toEqual(['perform']);

    const m = wide();
    m.toggleSplit();
    expect(m.sides).toEqual(['main', 'patch']);
    m.selectSide('perform', true); // replaces unfocused member
    m.toggleSplit(); // collapse
    m.toggleSplit(); // reopen with the remembered partner
    expect(m.sides.length).toBe(2);
    expect(m.sides).toContain(m.focus);
  });

  it('setSides takes 1 or 2 sides, ignores empty/unknown, and clamps to 2', () => {
    const l = wide();
    expect(l.setSides(['perform', 'main'])).toBe(true);
    expect(l.sides).toEqual(['main', 'perform']);
    expect(l.setSides([])).toBe(false);
    expect(l.setSides(['nope' as 'main'])).toBe(false);
    expect(l.sides).toEqual(['main', 'perform']);
    l.setSides(['patch', 'main', 'perform']);
    expect(l.sides).toHaveLength(2);
    l.setSides(['patch']);
    expect(l.sides).toEqual(['patch']);
    expect(l.focus).toBe('patch');
  });
});

describe('viewport guard', () => {
  it('falls back to one side below 1024px and restores the split when widened', () => {
    const l = wide({ sides: ['main', 'patch'], focus: 'patch' });
    expect(l.split).toBe(true);
    l.setViewportWidth(900);
    expect(l.tier).toBe('paged');
    expect(l.canSplit).toBe(false);
    expect(l.sides).toEqual(['patch']); // the focused side keeps the deck
    expect(l.preferredSides).toEqual(['main', 'patch']);
    l.setViewportWidth(1400);
    expect(l.sides).toEqual(['main', 'patch']);
  });

  it('refuses to split while narrow', () => {
    const l = new ChassisLayout({ viewportWidth: 800 });
    expect(l.toggleSplit()).toBe(false);
    l.selectSide('patch', true);
    expect(l.sides).toEqual(['patch']); // Shift acts as a plain select
    expect(l.preferredSides).toEqual(['patch']);
  });

  it('keeps the remembered split when a side inside it is picked while narrow', () => {
    const l = wide({ sides: ['main', 'patch'], focus: 'main' });
    l.setViewportWidth(700);
    l.selectSide('patch');
    expect(l.sides).toEqual(['patch']);
    expect(l.preferredSides).toEqual(['main', 'patch']);
    l.setViewportWidth(1300);
    expect(l.sides).toEqual(['main', 'patch']);
  });

  it('1024 exactly can still split (compact banked)', () => {
    const l = new ChassisLayout({ viewportWidth: 1024 });
    expect(l.toggleSplit()).toBe(true);
    expect(l.tier).toBe('banked');
  });

  it('ignores zero, negative and unchanged widths', () => {
    const l = wide();
    expect(l.setViewportWidth(0)).toBe(false);
    expect(l.setViewportWidth(-5)).toBe(false);
    expect(l.setViewportWidth(1440)).toBe(false);
  });

  it('isCompact: half panes and paged viewports are compact, a lone wide side is not', () => {
    const l = wide();
    expect(l.isCompact('main')).toBe(false);
    l.selectSide('patch', true);
    expect(l.isCompact('main')).toBe(true);
    expect(l.isCompact('patch')).toBe(true);
    expect(l.isCompact('perform')).toBe(false); // not on screen
    l.setViewportWidth(800);
    expect(l.sides).toEqual(['patch']);
    expect(l.isCompact('patch')).toBe(true);
    expect(l.isCompact('main')).toBe(false);
  });

  it('an open Worm below 1360px makes the side beside it compact (Main drops its Sound bay)', () => {
    const l = new ChassisLayout({ viewportWidth: 1100, wormOpen: true });
    expect(l.tier).toBe('banked');
    expect(l.isCompact('main')).toBe(true);
    l.toggleWorm(false);
    expect(l.isCompact('main')).toBe(false);
    l.toggleWorm(true);
    l.setViewportWidth(1359);
    expect(l.isCompact('main')).toBe(true);
    l.setViewportWidth(1360);
    expect(l.isCompact('main')).toBe(false);
    l.setViewportWidth(1440);
    expect(l.isCompact('main')).toBe(false);
    expect(l.isCompact('patch')).toBe(false); // not on screen
  });

  it('a lone side at 1100px is not compact; at 1000px it is', () => {
    const l = new ChassisLayout({ viewportWidth: 1100 });
    expect(l.isCompact('main')).toBe(false);
    l.setViewportWidth(1000);
    expect(l.isCompact('main')).toBe(true);
  });
});

describe('split ratio', () => {
  it('clamps to 35..65 percent on a wide deck', () => {
    const l = wide({ sides: ['main', 'patch'] });
    expect(l.setSplitRatio(0.1)).toBeCloseTo(0.35, 5);
    expect(l.setSplitRatio(0.99)).toBeCloseTo(0.65, 5);
    expect(l.setSplitRatio(0.5)).toBe(0.5);
    expect(l.ratio).toBe(0.5);
  });

  it('never leaves a pane narrower than the minimum width', () => {
    const l = new ChassisLayout({ sides: ['main', 'patch'], viewportWidth: 1100, minPanePx: 480 });
    const { lo, hi } = ratioBounds(1100, 480);
    expect(lo).toBeGreaterThan(0.35);
    expect(l.setSplitRatio(0.35)).toBeCloseTo(lo, 5);
    expect(l.setSplitRatio(0.65)).toBeCloseTo(hi, 5);
    expect(lo * (1100 - 4)).toBeGreaterThanOrEqual(480 - 0.001);
    expect((1 - hi) * (1100 - 4)).toBeGreaterThanOrEqual(480 - 0.001);
  });

  it('centres the seam when the deck is too narrow for two minimum panes', () => {
    expect(ratioBounds(600)).toEqual({ lo: 0.5, hi: 0.5 });
    expect(clampRatio(0.2, 600)).toBe(0.5);
  });

  it('rejects NaN and uses per-pair defaults that are remembered', () => {
    const l = wide({ sides: ['main', 'patch'] });
    expect(l.ratio).toBeCloseTo(0.42, 5);
    l.setSplitRatio(0.6);
    expect(l.setSplitRatio(Number.NaN)).toBeCloseTo(0.6, 5);
    l.setSides(['patch', 'perform']);
    expect(l.ratio).toBeCloseTo(0.54, 5);
    l.setSides(['main', 'patch']);
    expect(l.ratio).toBeCloseTo(0.6, 5);
    expect(l.resetSplitRatio()).toBeCloseTo(0.42, 5);
  });

  it('restores saved ratios, clamped', () => {
    const l = wide({ sides: ['main', 'patch'], ratios: { 'main+patch': 0.9 } });
    expect(l.ratio).toBeCloseTo(0.65, 5);
  });

  it('opening the Worm narrows the deck and tightens the bounds', () => {
    const l = new ChassisLayout({ sides: ['main', 'patch'], viewportWidth: 1280 });
    const open = l.setSplitRatio(0.35);
    expect(open).toBeCloseTo(0.35, 5);
    l.toggleWorm(true);
    expect(l.deckWidth).toBe(1280 - WORM_WIDTH);
    expect(l.ratio).toBeGreaterThan(0.35);
  });
});

describe('Worm dock', () => {
  it('toggles, forces, and reports', () => {
    const l = wide();
    expect(l.wormOpen).toBe(false);
    expect(l.toggleWorm()).toBe(true);
    expect(l.toggleWorm()).toBe(false);
    expect(l.toggleWorm(true)).toBe(true);
    expect(l.toggleWorm(true)).toBe(true);
    expect(l.toggleWorm(false)).toBe(false);
  });

  it('docks beside the deck: the deck loses WORM_WIDTH, never overlaps', () => {
    const l = wide();
    expect(l.deckWidth).toBe(1440);
    l.toggleWorm(true);
    expect(l.deckWidth).toBe(1440 - WORM_WIDTH);
  });

  it('banked widths dock a slimmer 280px Worm; below 1024px it is a slide-over with no column', () => {
    expect(wormColumnWidth(1440)).toBe(WORM_WIDTH);
    expect(wormColumnWidth(1280)).toBe(WORM_WIDTH);
    expect(wormColumnWidth(1279)).toBe(WORM_WIDTH_BANKED);
    expect(wormColumnWidth(1024)).toBe(WORM_WIDTH_BANKED);
    expect(wormColumnWidth(1023)).toBe(0);
    const l = new ChassisLayout({ viewportWidth: 1024, wormOpen: true });
    expect(l.deckWidth).toBe(1024 - WORM_WIDTH_BANKED);
    l.setViewportWidth(800);
    expect(l.deckWidth).toBe(800);
  });

  it('on a phone an open Worm takes the whole width and leaves the deck zero', () => {
    const l = new ChassisLayout({ viewportWidth: 390 });
    expect(l.phone).toBe(true);
    l.toggleWorm(true);
    expect(l.deckWidth).toBe(0);
  });

  it('does not change sides', () => {
    const l = wide({ sides: ['main', 'patch'] });
    l.toggleWorm(true);
    expect(l.sides).toEqual(['main', 'patch']);
  });
});

describe('subscription', () => {
  it('notifies on change only, and stops after unsubscribe', () => {
    const l = wide();
    const fn = vi.fn();
    const off = l.subscribe(fn);
    l.selectSide('patch');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0][0].sides).toEqual(['patch']);
    l.selectSide('patch'); // no-op
    expect(fn).toHaveBeenCalledTimes(1);
    l.toggleWorm();
    expect(fn).toHaveBeenCalledTimes(2);
    l.setViewportWidth(700);
    expect(fn).toHaveBeenCalledTimes(3);
    off();
    l.selectSide('main');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('round-trips through toJSON', () => {
    const a = wide({ sides: ['patch', 'perform'], focus: 'perform', wormOpen: true });
    a.setSplitRatio(0.4);
    const b = new ChassisLayout({ ...a.toJSON(), viewportWidth: 1440 });
    expect(b.sides).toEqual(['patch', 'perform']);
    expect(b.focus).toBe('perform');
    expect(b.wormOpen).toBe(true);
    expect(b.ratio).toBeCloseTo(a.ratio, 5);
  });
});

describe('shortcuts', () => {
  it('Alt+1/2/3 pick sides; Alt+Shift+1/2/3 split', () => {
    expect(resolveShortcut({ altKey: true, code: 'Digit1' })).toEqual({ type: 'side', side: 'main', split: false });
    expect(resolveShortcut({ altKey: true, code: 'Digit2' })).toEqual({ type: 'side', side: 'patch', split: false });
    expect(resolveShortcut({ altKey: true, code: 'Digit3', shiftKey: true })).toEqual({ type: 'side', side: 'perform', split: true });
    expect(resolveShortcut({ altKey: true, code: 'Numpad2' })).toEqual({ type: 'side', side: 'patch', split: false });
  });

  it('Alt+W toggles the Worm; Ctrl/Cmd+K opens and focuses it', () => {
    expect(resolveShortcut({ altKey: true, code: 'KeyW' })).toEqual({ type: 'worm' });
    expect(resolveShortcut({ ctrlKey: true, code: 'KeyK' })).toEqual({ type: 'worm-focus' });
    expect(resolveShortcut({ metaKey: true, code: 'KeyK' })).toEqual({ type: 'worm-focus' });
  });

  it('ignores everything else', () => {
    expect(resolveShortcut({ code: 'Digit1' })).toBeNull();
    expect(resolveShortcut({ altKey: true, code: 'Digit4' })).toBeNull();
    expect(resolveShortcut({ altKey: true, ctrlKey: true, code: 'Digit1' })).toBeNull();
    expect(resolveShortcut({ altKey: true, shiftKey: true, code: 'KeyW' })).toBeNull();
    expect(resolveShortcut({ ctrlKey: true, shiftKey: true, code: 'KeyK' })).toBeNull();
    expect(resolveShortcut({ code: 'KeyK' })).toBeNull();
  });

  it('applies to a layout', () => {
    const l = wide();
    applyShortcut(l, { type: 'side', side: 'patch', split: true });
    expect(l.sides).toEqual(['main', 'patch']);
    applyShortcut(l, { type: 'worm' });
    expect(l.wormOpen).toBe(true);
    applyShortcut(l, { type: 'worm' });
    expect(l.wormOpen).toBe(false);
    applyShortcut(l, { type: 'worm-focus' });
    applyShortcut(l, { type: 'worm-focus' });
    expect(l.wormOpen).toBe(true);
  });

  it('Alt+W, Alt+1/2/3, Alt+Shift+1/2/3 and Ctrl/Cmd+K still fire inside inputs and the Worm rack', () => {
    const input = { tagName: 'INPUT' };
    const rack = { tagName: 'DIV', closest: (s: string) => (s.includes('.worm-rack') ? {} : null) };
    for (const target of [input, rack, { tagName: 'TEXTAREA' }]) {
      expect(shortcutForEvent({ altKey: true, code: 'KeyW', target })).toEqual({ type: 'worm' });
      expect(shortcutForEvent({ altKey: true, code: 'Digit2', target })).toEqual({ type: 'side', side: 'patch', split: false });
      expect(shortcutForEvent({ altKey: true, shiftKey: true, code: 'Digit3', target })).toEqual({ type: 'side', side: 'perform', split: true });
      expect(shortcutForEvent({ ctrlKey: true, code: 'KeyK', target })).toEqual({ type: 'worm-focus' });
      expect(shortcutForEvent({ metaKey: true, code: 'KeyK', target })).toEqual({ type: 'worm-focus' });
    }
  });

  it('plain typing keys never resolve, and composition or a handled event is ignored', () => {
    const input = { tagName: 'INPUT' };
    expect(shortcutForEvent({ code: 'KeyW', key: 'w', target: input })).toBeNull();
    expect(shortcutForEvent({ code: 'Digit1', target: input })).toBeNull();
    expect(shortcutForEvent({ code: 'KeyK', key: 'k', target: input })).toBeNull();
    expect(shortcutForEvent({ altKey: true, code: 'KeyW', isComposing: true })).toBeNull();
    expect(shortcutForEvent({ altKey: true, code: 'KeyW', defaultPrevented: true })).toBeNull();
  });

  it('isTypingTarget recognises fields, contenteditable and the Worm rack', () => {
    expect(isTypingTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isTypingTarget({ tagName: 'textarea' })).toBe(true);
    expect(isTypingTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', closest: (s) => (s.includes('.worm-rack') ? {} : null) })).toBe(true);
    expect(isTypingTarget({ tagName: 'BUTTON', closest: () => null })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});
