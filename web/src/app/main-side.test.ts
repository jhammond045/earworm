// Main side: the pure helpers behind the 16 step keys, the A..H bank, the layer slots, and the
// P-LOCK pipeline from "hold a step and turn a knob" to the lane the store holds. The DOM parts of
// MainSide are thin glue over these and over app.store.dispatch; the model rules live here.
import { describe, expect, it } from 'vitest';
import { MACRO_NAMES } from '../gen/params';
import { commands, newProject } from '../project/commands';
import { Store } from '../project/store';
import { PPQ, type Clip, type Project, type Section } from '../project/types';
import { classicPatch } from '../synth/classic';
import { layoutOf } from '../synth/patch';
import { setOutputs } from '../synth/structure';
import { audibleSummary, whyNoFx, whyNoModule, wireRows } from './main-synth-tab';
import {
  STEP_KEYS, STEP_MODES, SOUND_TABS, currentLaneValue, formatSlotSummary, laneUnits, lockableTarget, macroLabel, peakToLed, planParamLock, playheadKey, sectionBankItems,
  sectionLetter, shouldReleaseHold, stepLocks, stepOccupiedState, stepPageCount, stepTicksForSection, unlockedPoints,
} from './main-side';
import { rowCount } from './pattern';

const HIT = { attack: 0.01, burst: 0.5, cents: null, bend: 0, hold: 0.2, vowel: 0.5, tone: 0.5, endStop: 0, endClick: 0 };
const note = (id: string, t: number) => ({ id, t, dur: 240, cents: 4800, hard: 0.35 });
const hit = (id: string, t: number, slot: number) => ({ id, t, dur: 200, slot, strength: 0.8, shape: HIT });

function setup(): { store: Store; doc: Project; sec: Section; melody: string; beat: string } {
  const doc = newProject('t');
  return { store: new Store(doc), doc, sec: doc.sections[0], melody: doc.layers[0].id, beat: doc.layers[1].id };
}

describe('step keys', () => {
  it('sixteen keys over a 4-beat grid section are the sixteenths', () => {
    const s = { ...newProject('t').sections[0], beats: 4 };
    const cells = stepTicksForSection(s);
    expect(cells).toHaveLength(STEP_KEYS);
    expect(cells.map((c) => c.t)).toEqual(Array.from({ length: 16 }, (_, i) => i * (PPQ / 4)));
    expect(cells.every((c) => c.valid && c.len === PPQ / 4)).toBe(true);
    expect(cells.map((c) => c.row)).toEqual(Array.from({ length: 16 }, (_, i) => i));
    expect(stepPageCount(s)).toBe(1);
  });

  it('a longer section pages through the keys; the last page marks the missing keys invalid', () => {
    const s = { ...newProject('t').sections[0], beats: 10 }; // 40 rows
    expect(stepPageCount(s)).toBe(3);
    const p1 = stepTicksForSection(s, 1);
    expect(p1[0]).toMatchObject({ row: 16, t: 16 * (PPQ / 4), valid: true });
    const p2 = stepTicksForSection(s, 2);
    expect(p2.filter((c) => c.valid)).toHaveLength(8);
    expect(p2[8].valid).toBe(false);
    // out of range pages clamp
    expect(stepTicksForSection(s, 99)[0].row).toBe(32);
    expect(stepTicksForSection(s, -3)[0].row).toBe(0);
  });

  it('a short or odd section keeps whole ticks; a free section is four keys a second', () => {
    const three = { ...newProject('t').sections[0], beats: 3 };
    const c3 = stepTicksForSection(three);
    expect(c3.filter((c) => c.valid)).toHaveLength(12);
    expect(c3[11].t + c3[11].len).toBe(3 * PPQ);
    const free: Section = { ...newProject('t').sections[0], feel: 'free', seconds: 2 };
    const cf = stepTicksForSection(free);
    expect(cf.filter((c) => c.valid)).toHaveLength(8);
    expect(cf[1].t).toBeCloseTo(0.25, 9);
    expect(cf[7].t + cf[7].len).toBeCloseTo(2, 9);
  });

  it('a melody step is on when a note starts in its row; toggling goes through addNote and deleteNotes', () => {
    const { store, melody, sec } = setup();
    expect(stepOccupiedState(sec, { id: melody, kind: 'melody' }, 2)).toEqual({ on: false, ids: [], kind: null, cents: null });
    store.dispatch('addNote', { section: sec.id, layer: melody, note: note('n1', 2 * 240) });
    store.dispatch('addNote', { section: sec.id, layer: melody, note: note('n2', 2 * 240 + 100) });
    store.dispatch('addNote', { section: sec.id, layer: melody, note: note('n3', 5 * 240) });
    const s = store.doc.sections[0];
    const st = stepOccupiedState(s, { id: melody, kind: 'melody' }, 2);
    expect(st).toMatchObject({ on: true, kind: 'note', cents: 4800 });
    expect(st.ids.sort()).toEqual(['n1', 'n2']);
    expect(stepOccupiedState(s, { id: melody, kind: 'melody' }, 3).on).toBe(false);
    expect(stepOccupiedState(s, { id: melody, kind: 'melody' }, 5).ids).toEqual(['n3']);
    // toggle off: the step's ids delete cleanly
    store.dispatch('deleteNotes', { section: sec.id, layer: melody, ids: st.ids });
    expect(stepOccupiedState(store.doc.sections[0], { id: melody, kind: 'melody' }, 2).on).toBe(false);
    expect(stepOccupiedState(store.doc.sections[0], { id: melody, kind: 'melody' }, 5).on).toBe(true);
  });

  it('a beat step reads one kit slot, so each drum has its own pattern', () => {
    const { store, beat, sec } = setup();
    store.dispatch('addHit', { section: sec.id, layer: beat, hit: hit('h1', 0, 0) });
    store.dispatch('addHit', { section: sec.id, layer: beat, hit: hit('h2', 0, 1) });
    store.dispatch('addHit', { section: sec.id, layer: beat, hit: hit('h3', 4 * 240, 0) });
    const s = store.doc.sections[0];
    const l = { id: beat, kind: 'beat' as const };
    expect(stepOccupiedState(s, l, 0, 0)).toMatchObject({ on: true, kind: 'hit', ids: ['h1'] });
    expect(stepOccupiedState(s, l, 0, 1).ids).toEqual(['h2']);
    expect(stepOccupiedState(s, l, 0, 2).on).toBe(false);
    expect(stepOccupiedState(s, l, 4, 0).ids).toEqual(['h3']);
    expect(stepOccupiedState(s, l, 4, 1).on).toBe(false);
    store.dispatch('deleteHits', { section: sec.id, layer: beat, ids: stepOccupiedState(s, l, 0, 1).ids });
    expect(stepOccupiedState(store.doc.sections[0], l, 0, 1).on).toBe(false);
    expect(stepOccupiedState(store.doc.sections[0], l, 0, 0).on).toBe(true);
  });

  it('a layer with no clip has nothing on any key', () => {
    const { sec, melody } = setup();
    expect(stepOccupiedState(sec, { id: melody, kind: 'melody' }, 0).on).toBe(false);
  });

  it('the playhead key is on the visible page only', () => {
    expect(playheadKey(3, 0)).toBe(3);
    expect(playheadKey(16, 0)).toBe(-1);
    expect(playheadKey(17, 1)).toBe(1);
    expect(playheadKey(-1, 0)).toBe(-1);
  });
});

describe('section bank', () => {
  it('letters A..Z then numbers, with the active one marked', () => {
    expect(sectionLetter(0)).toBe('A');
    expect(sectionLetter(7)).toBe('H');
    expect(sectionLetter(25)).toBe('Z');
    expect(sectionLetter(26)).toBe('27');
    const doc = newProject('t');
    const s = new Store(doc);
    s.dispatch('addSection', { after: doc.sections[0].id, feel: 'grid', beats: 4, bpm: 90 });
    s.dispatch('addSection', { feel: 'free', seconds: 3 });
    const items = sectionBankItems(s.doc, s.doc.sections[1].id);
    expect(items.map((x) => x.letter)).toEqual(['A', 'B', 'C']);
    expect(items.map((x) => x.active)).toEqual([false, true, false]);
    expect(items[0].title).toMatch(/8 beats at 100 bpm/);
    expect(items[1].title).toMatch(/4 beats at 90 bpm/);
    expect(items[2].title).toMatch(/3 s free/);
    expect(sectionBankItems(s.doc, 'nope').some((x) => x.active)).toBe(false);
  });
});

describe('layer slot summary', () => {
  it('shows number, kind glyph, name, lock and mute, and reads aloud', () => {
    const a = formatSlotSummary({ name: 'Melody', kind: 'melody', mute: false }, 0, 'M1');
    expect(a).toMatchObject({ slot: 1, glyph: '●', text: '1 Melody', lock: 'M1', muted: false, empty: false });
    expect(a.aria).toBe('Slot 1, Melody, melody layer, meter lock M1');
    const b = formatSlotSummary({ name: 'Beat', kind: 'beat', mute: true }, 1);
    expect(b.glyph).toBe('■');
    expect(b.aria).toBe('Slot 2, Beat, beat layer, muted');
    expect(formatSlotSummary({ name: 'Pad', kind: 'texture', mute: false }, 2).glyph).toBe('◆');
    expect(formatSlotSummary({ name: '  ', kind: 'melody', mute: false }, 3).name).toBe('Layer 4');
  });

  it('an empty slot is a numbered socket', () => {
    const e = formatSlotSummary(undefined, 4);
    expect(e).toMatchObject({ empty: true, slot: 5, text: '5', aria: 'Slot 5, empty', glyph: '' });
  });

  it('the LED ladder runs -48 dB to 0 dB and never goes off the end', () => {
    expect(peakToLed(0)).toBe(0);
    expect(peakToLed(NaN)).toBe(0);
    expect(peakToLed(1)).toBe(1);
    expect(peakToLed(5)).toBe(1);
    expect(peakToLed(10 ** (-24 / 20))).toBeCloseTo(0.5, 6);
    expect(peakToLed(10 ** (-60 / 20))).toBe(0);
  });

  it('the strips are the ones the spec names', () => {
    expect(STEP_MODES.map((m) => m.label)).toEqual(['PATTERN', 'FEEL', 'METER', 'MORPH', 'P-LOCK', 'AUTO']);
    expect(SOUND_TABS.map((t) => t.label)).toEqual(['MACROS', 'SYNTH', 'TUNE', 'INFL', 'KIT']);
  });
});

describe('P-LOCK: hold a step, turn a knob', () => {
  const KEY = 'filter1.cutoff';

  it('knows what can be locked and in what units', () => {
    const { doc } = setup();
    const l = doc.layers[0];
    expect(layoutOf(l.patch).index.has(KEY)).toBe(true);
    expect(lockableTarget(l, KEY)).toBe(true);
    expect(lockableTarget(l, 'macro3')).toBe(true);
    expect(lockableTarget(l, 'layer.level')).toBe(true);
    expect(lockableTarget(l, 'layer.pan')).toBe(true);
    expect(lockableTarget(l, 'nope.nothing')).toBe(false);
    expect(laneUnits(KEY, 0.37)).toBe(0.37);
    expect(laneUnits('macro1', 2)).toBe(1);
    expect(laneUnits('layer.level', 0)).toBe(-60);
    expect(laneUnits('layer.level', 1)).toBe(12);
    expect(laneUnits('layer.pan', 0.5)).toBe(0);
    expect(currentLaneValue(l, l.states[0], 'macro2')).toBe(l.states[0].macros[1] ?? 0.5);
    expect(currentLaneValue(l, l.states[0], 'layer.level')).toBe(l.level);
    expect(currentLaneValue(l, l.states[0], KEY)).toBeGreaterThanOrEqual(0);
  });

  it('turning a knob on a held step writes a step-shaped lane that returns to the stored value', () => {
    const { store, doc, sec, melody } = setup();
    const l = doc.layers[0];
    const base = currentLaneValue(l, l.states[0], KEY);
    const plan = planParamLock(store.doc, { section: sec.id, layer: melody, row: 4, target: KEY, norm: 0.9 });
    expect(plan.totalSteps).toBe(rowCount(sec));
    expect(plan.baseValue).toBe(base);
    expect(plan.lockedValue).toBe(0.9);
    expect(plan.points.find((p) => p.t === 4 * 240)).toEqual({ t: 4 * 240, v: 0.9, shape: 'step' });
    expect(plan.points.find((p) => p.t === 5 * 240)).toMatchObject({ v: base, shape: 'step' });
    expect(store.dispatch('setLane', { section: sec.id, layer: melody, target: KEY, points: plan.points })).toBe(true);
    const clip = store.doc.sections[0].clips[melody];
    expect(clip.auto?.find((x) => x.target === KEY)?.points).toEqual(plan.points);
    // the key shows its step in cyan
    expect([...stepLocks(clip, store.doc.sections[0]).entries()]).toEqual([[4, [KEY]]]);
    // the whole thing is one undo step
    store.undo();
    expect(store.doc).toEqual(doc);
  });

  it('several locks live side by side; a second turn on the same step replaces the first', () => {
    const { store, sec, melody } = setup();
    const lock = (row: number, target: string, norm: number) => {
      const plan = planParamLock(store.doc, { section: sec.id, layer: melody, row, target, norm });
      store.dispatch('setLane', { section: sec.id, layer: melody, target, points: plan.points });
    };
    lock(2, KEY, 0.8);
    lock(9, KEY, 0.1);
    lock(2, 'macro1', 0.75);
    let clip = store.doc.sections[0].clips[melody];
    const locks = stepLocks(clip, store.doc.sections[0]);
    expect(locks.get(2)?.sort()).toEqual([KEY, 'macro1'].sort());
    expect(locks.get(9)).toEqual([KEY]);
    expect(locks.size).toBe(2);
    // turning again on step 2 moves its lock instead of stacking one
    lock(2, KEY, 0.4);
    clip = store.doc.sections[0].clips[melody];
    const lane = clip.auto!.find((x) => x.target === KEY)!;
    expect(lane.points.filter((p) => p.t === 2 * 240)).toEqual([{ t: 2 * 240, v: 0.4, shape: 'step' }]);
    expect(stepLocks(clip, store.doc.sections[0]).get(9)).toEqual([KEY]);
  });

  it('level and pan lock in dB and pan units; a macro locks 0..1', () => {
    const { store, sec, melody } = setup();
    const lv = planParamLock(store.doc, { section: sec.id, layer: melody, row: 0, target: 'layer.level', norm: 1 });
    expect(lv.lockedValue).toBe(12);
    expect(lv.points[0]).toEqual({ t: 0, v: 12, shape: 'step' });
    const pn = planParamLock(store.doc, { section: sec.id, layer: melody, row: 1, target: 'layer.pan', norm: 0 });
    expect(pn.lockedValue).toBe(-1);
    const mc = planParamLock(store.doc, { section: sec.id, layer: melody, row: 1, target: 'macro4', norm: 0.2 });
    expect(mc.lockedValue).toBe(0.2);
    expect(mc.baseValue).toBe(0.5);
    for (const p of [lv, pn, mc]) expect(store.dispatch('setLane', { section: sec.id, layer: melody, target: p.target, points: p.points })).toBe(true);
    expect(store.doc.sections[0].clips[melody].auto?.map((x) => x.target).sort()).toEqual(['layer.level', 'layer.pan', 'macro4']);
  });

  it('a step on the second page of a long section locks at the right time', () => {
    const { store, sec, melody } = setup(); // 8 beats: 32 rows, 2 pages
    expect(stepPageCount(sec)).toBe(2);
    const cell = stepTicksForSection(sec, 1)[3];
    expect(cell.row).toBe(19);
    const plan = planParamLock(store.doc, { section: sec.id, layer: melody, row: cell.row, target: KEY, norm: 0.7 });
    expect(plan.points.find((p) => p.v === 0.7)?.t).toBe(cell.t);
  });

  it('lights only the keys whose lane is a real lock', () => {
    const { store, sec, melody } = setup();
    const plan = planParamLock(store.doc, { section: sec.id, layer: melody, row: 6, target: KEY, norm: 0.6 });
    store.dispatch('setLane', { section: sec.id, layer: melody, target: KEY, points: plan.points });
    // a plain drawn ramp is not a lock
    store.dispatch('setLane', { section: sec.id, layer: melody, target: 'macro2', points: [{ t: 0, v: 0, shape: 'line' }, { t: 3840, v: 1, shape: 'line' }] });
    const clip = store.doc.sections[0].clips[melody];
    expect([...stepLocks(clip, store.doc.sections[0]).keys()]).toEqual([6]);
    expect(stepLocks(null, sec).size).toBe(0);
    expect(stepLocks(undefined, sec).size).toBe(0);
  });

  it('clearing a step takes its lock out and the lane before it carries on', () => {
    const { store, sec, melody } = setup();
    for (const row of [3, 8]) {
      const plan = planParamLock(store.doc, { section: sec.id, layer: melody, row, target: KEY, norm: 0.95 });
      store.dispatch('setLane', { section: sec.id, layer: melody, target: KEY, points: plan.points });
    }
    let s = store.doc.sections[0];
    let clip = s.clips[melody] as Clip;
    const lane = clip.auto!.find((x) => x.target === KEY)!;
    const pts = unlockedPoints(lane, clip, s, 3)!;
    expect(pts.some((p) => p.t === 3 * 240)).toBe(false);
    store.dispatch('setLane', { section: sec.id, layer: melody, target: KEY, points: pts });
    s = store.doc.sections[0];
    clip = s.clips[melody] as Clip;
    expect([...stepLocks(clip, s).keys()]).toEqual([8]);
    // the last lock out leaves nothing to keep
    const lane2 = clip.auto!.find((x) => x.target === KEY)!;
    const rest = unlockedPoints(lane2, clip, s, 8)!;
    expect(rest === null || rest.every((p) => p.v !== 0.95)).toBe(true);
    const only = { target: KEY, points: [{ t: 8 * 240, v: 0.9, shape: 'step' as const }] };
    expect(unlockedPoints(only, clip, s, 8)).toBeNull();
  });

  it('says why a lock cannot be made', () => {
    const { store, sec, melody } = setup();
    expect(() => planParamLock(store.doc, { section: sec.id, layer: melody, row: 0, target: 'nope', norm: 0.5 })).toThrow(/cannot be locked/);
    expect(() => planParamLock(store.doc, { section: 'zz', layer: melody, row: 0, target: KEY, norm: 0.5 })).toThrow(/no section/);
    expect(() => planParamLock(store.doc, { section: sec.id, layer: 'zz', row: 0, target: KEY, norm: 0.5 })).toThrow(/no layer/);
    expect(() => planParamLock(store.doc, { section: sec.id, layer: melody, row: 99, target: KEY, norm: 0.5 })).toThrow(/step must be/);
  });

  it('a lock on a layer that already has a clip keeps the clip and its notes', () => {
    const { store, sec, melody } = setup();
    store.dispatch('addNote', { section: sec.id, layer: melody, note: note('n1', 0) });
    const plan = planParamLock(store.doc, { section: sec.id, layer: melody, row: 5, target: KEY, norm: 0.3 });
    store.dispatch('setLane', { section: sec.id, layer: melody, target: KEY, points: plan.points });
    const clip = store.doc.sections[0].clips[melody];
    expect(clip.kind === 'beat' ? 0 : clip.notes.length).toBe(1);
    expect(clip.auto).toHaveLength(1);
    // and commands reject nothing the plan made
    expect(() => commands.setLane(store.doc, { section: sec.id, layer: melody, target: KEY, points: plan.points })).not.toThrow();
  });
});

describe('SYNTH tab parity helpers', () => {
  const patch = classicPatch('melody');

  it('stops an add the caps forbid, with the reason', () => {
    const have = patch.voices[0].modules.map((m) => m.type);
    const one = (['partials', 'fold', 'clang', 'comb', 'sampler', 'click'] as const).find((t) => have.includes(t));
    expect(one).toBeDefined();
    expect(whyNoModule(patch, 0, one!)).toMatch(/at most/);
    expect(whyNoModule(patch, 0, 'osc')).toBeNull();
    expect(whyNoModule(patch, 9, 'osc')).toMatch(/no voice patch/);
  });

  it('one input and the delay and reverb caps hold for channel effects', () => {
    expect(whyNoFx({ ...patch, channel: [{ id: 'input1', type: 'input', bypass: false }] }, 'input')).toMatch(/one input/);
    expect(whyNoFx({ ...patch, channel: [] }, 'input')).toBeNull();
    const full = { ...patch, channel: Array.from({ length: 8 }, (_, i) => ({ id: `crush${i + 1}`, type: 'crush' as const, bypass: false })) };
    expect(whyNoFx(full, 'tape')).toMatch(/at most 8/);
  });

  it('wiring rows list what a module may feed and what is blocked, and the voice output', () => {
    const vp = patch.voices[0];
    const src = vp.modules[0].id;
    const { rows, blocked } = wireRows(patch, 0, src);
    expect(rows.some((r) => r.to === '@out')).toBe(true);
    expect(rows.every((r) => r.to !== src)).toBe(true);
    // a source module's own feed shows as connected when it goes to the output
    for (const r of rows) expect(r.connected).toBe(r.to === '@out' ? vp.out.includes(src) : vp.cables.some((c) => c.from === src && c.to === r.to && c.port === r.port));
    // sound sources have no inputs, so cables into them are blocked with a reason
    const sources = vp.modules.filter((m) => ['partials', 'noise', 'sampler', 'click'].includes(m.type));
    if (sources.length) expect(blocked.some((b) => sources.some((s) => s.id === b.to) && b.reason.length > 0)).toBe(true);
    expect(wireRows(patch, 0, 'nope')).toEqual({ rows: [], blocked: [] });
  });

  it('says what reaches the voice output, and warns when nothing does', () => {
    const ok = audibleSummary(patch, 0);
    expect(ok.ok).toBe(true);
    expect(ok.text).toMatch(/AUDIBLE/);
    const muted = setOutputs(patch, 0, []);
    const bad = audibleSummary(muted, 0);
    expect(bad.ok).toBe(false);
    expect(bad.text).toMatch(/NOTHING GOES TO VOICE OUT/);
    expect(audibleSummary(patch, 5).ok).toBe(false);
  });
});

describe('held step pointer', () => {
  it('only the finger holding the step ends the hold; a second finger on a knob does not', () => {
    expect(shouldReleaseHold(3, 7, 7)).toBe(true);
    expect(shouldReleaseHold(3, 7, 9)).toBe(false);
  });

  it('blur, or a source with no pointer id, always ends it; nothing held means nothing to end', () => {
    expect(shouldReleaseHold(3, 7, undefined)).toBe(true);
    expect(shouldReleaseHold(3, null, 9)).toBe(true);
    expect(shouldReleaseHold(null, 7, 7)).toBe(false);
  });
});

describe('macroLabel', () => {
  it('shows a renamed macro and falls back to the stock name', () => {
    expect(macroLabel(['', 'Grit'], 0)).toBe(MACRO_NAMES[0].toUpperCase());
    expect(macroLabel(['', 'Grit'], 1)).toBe('GRIT');
    expect(macroLabel(undefined, 2)).toBe(MACRO_NAMES[2].toUpperCase());
  });
});
