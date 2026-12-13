// Small built-in projects. Each one is an ordinary document, so opening it is the same as Open.

import { soundToSet } from '../m1/layer';
import { BEAT_KITS, MELODY_SOUNDS } from '../m2/sounds';
import { newProject } from '../project/commands';
import { Store } from '../project/store';
import { PPQ, type HitShape, type LanePoint, type MorphShape, type Project } from '../project/types';
import { demoPresets } from '../presets/demo-presets';
import { factoryPresets, type PresetFile } from '../presets/presets';

export interface BuiltDemo {
  id: string;
  name: string;
  blurb: string;
  /** Showcase songs are the curated multi-layer pieces; starters are the tiny tutorial projects. */
  category: 'showcase' | 'starter';
  tags?: string[];
  doc: Project;
  blobs: Record<string, Float32Array>;
}

const SHAPE: HitShape = { attack: 0.004, burst: 0.4, cents: null, bend: 0, hold: 0.05, vowel: 0.4, tone: 0.6, endStop: 0, endClick: 0 };

function base(name: string, bpm: number, beats: number): { store: Store; sec: string } {
  const store = new Store(newProject(name));
  const sec = store.doc.sections[0].id;
  store.dispatch('setSection', { id: sec, name: 'A', bpm, beats });
  return { store, sec };
}

function setSound(store: Store, layerId: string, index: number, kind: 'melody' | 'beat'): void {
  const sound = kind === 'beat' ? BEAT_KITS[index].base : MELODY_SOUNDS[index].sound;
  const kit = kind === 'beat' ? BEAT_KITS[index].kit.map((s, i) => ({ params: Array.from(soundToSet(s)), cents: BEAT_KITS[index].kitCents[i] })) : undefined;
  store.dispatch('setLayerSound', { id: layerId, base: Array.from(soundToSet(sound)), kit });
}

/** A four-bar hum: C D E G, then the same a step up. */
export function melodyDemo(): BuiltDemo {
  const { store, sec } = base('Demo: Melody', 96, 8);
  const mel = store.doc.layers[0].id;
  setSound(store, mel, 0, 'melody');
  const tune = [6000, 6200, 6400, 6700, 6200, 6400, 6700, 6900];
  tune.forEach((cents, i) => {
    store.dispatch('addNote', { section: sec, layer: mel, note: { id: `n${i}`, t: i * PPQ, dur: PPQ * 0.9, cents, hard: 0.35 } });
  });
  store.dispatch('setMetro', { on: true, level: 0.55, bar: 4 });
  return { id: 'melody', name: 'Melody', blurb: 'Eight notes on a choir pad, click on.', category: 'starter', tags: ['melody', 'tutorial'], doc: store.doc, blobs: {} };
}

/** Kick, snare and hats for two bars. */
export function beatDemo(): BuiltDemo {
  const { store, sec } = base('Demo: Beat', 108, 4);
  const beat = store.doc.layers[1].id;
  setSound(store, beat, 0, 'beat');
  const hits: { t: number; slot: number }[] = [];
  for (let step = 0; step < 16; step++) {
    const t = step * (PPQ / 4);
    if (step % 8 === 0) hits.push({ t, slot: 0 });
    else if (step % 8 === 4) hits.push({ t, slot: 1 });
    if (step % 2 === 0) hits.push({ t, slot: 2 });
  }
  hits.forEach((h, i) => {
    store.dispatch('addHit', { section: sec, layer: beat, hit: { id: `h${i}`, t: h.t, dur: 200, slot: h.slot, strength: h.slot === 2 ? 0.45 : 0.85, shape: SHAPE } });
  });
  store.dispatch('setMetro', { on: true, voice: 'kit', layerId: beat, slot: 2, level: 0.35, bar: 4 });
  return { id: 'beat', name: 'Beat', blurb: 'Kick, snare and hats. The click uses the hat slot.', category: 'starter', tags: ['beat', 'tutorial'], doc: store.doc, blobs: {} };
}

/** A texture, two states, a morph, and an Influence target made from a short tone. */
export function statesDemo(): BuiltDemo {
  const { store, sec } = base('Demo: States', 80, 8);
  store.dispatch('addLayer', { kind: 'texture', name: 'Pad', sound: 4 });
  const pad = store.doc.layers[store.doc.layers.length - 1].id;
  store.dispatch('addNote', { section: sec, layer: pad, note: { id: 'pad', t: 0, dur: 8 * PPQ, cents: 4800, hard: 0.2 } });
  store.dispatch('addState', { layer: pad, name: 'Bright', id: 'bright' });
  const bright = Array.from(soundToSet(MELODY_SOUNDS[1].sound));
  store.dispatch('setState', { layer: pad, id: 'bright', base: bright, macros: [0.7, 0.6, 0.5, 0.5, 0.5, 0.5, 0.4, 0.5] });
  store.dispatch('addMorphMarker', { section: sec, layer: pad, marker: { t: 0, state: store.doc.layers.find((l) => l.id === pad)!.states[0].id, lenMs: 0, shape: 'step' } });
  store.dispatch('addMorphMarker', { section: sec, layer: pad, marker: { t: 4 * PPQ, state: 'bright', lenMs: 600, shape: 'ease' } });
  const n = 4800;
  const tone = new Float32Array(n);
  for (let i = 0; i < n; i++) tone[i] = Math.sin((2 * Math.PI * 660 * i) / 48000) * 0.35;
  const target = Array.from(soundToSet(MELODY_SOUNDS[2].sound));
  store.dispatch('setInfluence', {
    layer: pad,
    influence: { target, mask: 0x1f, source: 'grain-demo-glass', sourceName: 'Glass tone', sourceRate: 48000, grain: { start: 0, end: n, refCents: 6400 }, useSound: false },
  });
  store.dispatch('setInfluenceAmount', { layer: pad, state: 'bright', amount: 0.65 });
  store.dispatch('setMetro', { on: false, bar: 4 });
  return {
    id: 'states', name: 'States', blurb: 'A pad that morphs, with an Influence target on the second state.',
    category: 'starter', tags: ['states', 'morph', 'tutorial'], doc: store.doc, blobs: { 'grain-demo-glass': tone },
  };
}


// ---------------------------------------------------------------------------------------------
// Showcase songs: three layers, two sections (A and B), built from the Demo and factory presets.
// Pitch is "cents above C0" (C4 = 4800), so a note name is octave * 1200 + semitone * 100.
// Layer levels were set by rendering each song and balancing the three layers' loudness, so the mix peaks
// well under full scale (demos.test.ts checks it).
// ---------------------------------------------------------------------------------------------

const STEP = PPQ / 4; // one sixteenth, in ticks
const SEMI: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** "A3" -> 4500, "C#4" -> 4900, "Eb2" -> 2700. */
function pitch(name: string): number {
  const m = /^([A-G])([#b]?)(\d)$/.exec(name);
  if (!m) throw new RangeError(`bad note name "${name}"`);
  return Number(m[3]) * 1200 + (SEMI[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0)) * 100;
}

function preset(name: string): PresetFile {
  const p = [...demoPresets(), ...factoryPresets()].find((x) => x.name === name);
  if (!p) throw new RangeError(`no preset named "${name}"`);
  return p;
}

interface Song { store: Store; a: string; b: string }

/** Two grid sections A and B of `beats` beats each, on an empty project (no default layers). */
function songBase(name: string, bpm: number, beats: number): Song {
  const store = new Store(newProject(name));
  for (const l of [...store.doc.layers]) store.dispatch('removeLayer', { id: l.id });
  const a = store.doc.sections[0].id;
  store.dispatch('setSection', { id: a, name: 'A', bpm, beats });
  store.dispatch('addSection', { after: a, feel: 'grid', beats, bpm });
  return { store, a, b: store.doc.sections[1].id };
}

/** A layer that sounds like a preset: its patch, values and macros, at a level and pan. */
function addVoice(s: Song, presetName: string, level: number, pan = 0, layerName?: string): string {
  const p = preset(presetName);
  s.store.dispatch('addLayer', { kind: p.kind === 'beat' ? 'beat' : 'melody', name: layerName ?? p.name });
  const l = s.store.doc.layers[s.store.doc.layers.length - 1];
  s.store.dispatch('loadPreset', { layer: l.id, state: l.states[0].id, preset: p });
  s.store.dispatch('setLayer', { id: l.id, level, pan });
  return l.id;
}

const layerOf = (s: Song, id: string) => s.store.doc.layers.find((l) => l.id === id)!;

/** Set values of a state by key (real normalized 0..1, not changes). */
function tweak(s: Song, layer: string, state: string, values: Record<string, number>): void {
  s.store.dispatch('setValues', { layer, state, values });
}

/** A second state copied from the first, named, with values set. Returns its id. */
function addMood(s: Song, layer: string, id: string, name: string, values: Record<string, number>, macros?: number[]): string {
  s.store.dispatch('addState', { layer, id, name });
  tweak(s, layer, id, values);
  if (macros) s.store.dispatch('setState', { layer, id, macros });
  return id;
}

/** A morph marker in a section: from beat `beat` the layer moves to `state` over `lenMs`. */
function morph(s: Song, section: string, layer: string, beat: number, state: string, lenMs: number, shape: MorphShape): void {
  s.store.dispatch('addMorphMarker', { section, layer, marker: { t: beat * PPQ, state, lenMs, shape } });
}

/** An automation lane from [beat, value, shape] points. */
function lane(s: Song, section: string, layer: string, target: string, pts: [number, number, LanePoint['shape']?][]): void {
  s.store.dispatch('setLane', { section, layer, target, points: pts.map(([beat, v, shape]) => ({ t: beat * PPQ, v, shape: shape ?? 'ease' })) });
}

type NoteSpec = [beat: number, dur: number, note: string, hard?: number];

/** Notes at beat positions, e.g. a held chord or a bass line. */
function notes(s: Song, section: string, layer: string, tag: string, list: NoteSpec[]): void {
  list.forEach(([beat, dur, note, hard], i) => {
    s.store.dispatch('addNote', { section, layer, note: { id: `${tag}${i}`, t: Math.round(beat * PPQ), dur: Math.round(dur * PPQ), cents: pitch(note), hard: hard ?? 0.4 } });
  });
}

/** Chords: each entry is a bar-length (`beats`) chord of note names, played together. */
function chords(s: Song, section: string, layer: string, tag: string, list: string[][], beats = 4, gate = 0.96, hard = 0.3, start = 0): void {
  const spec: NoteSpec[] = [];
  list.forEach((chord, i) => chord.forEach((n) => spec.push([start + i * beats, beats * gate, n, hard])));
  notes(s, section, layer, tag, spec);
}

/**
 * A sixteenth-note line, bar by bar. Each bar is 16 space-separated tokens: a note name or "." for a rest.
 * A trailing "^" accents a note (a harder start).
 * `gate` is how much of its step a note sounds; `shift` moves every note by whole semitones.
 */
function line(s: Song, section: string, layer: string, tag: string, bars: string[], gate = 0.8, shift = 0, from = 0): void {
  let n = 0;
  bars.forEach((bar, b) => {
    const toks = bar.trim().split(/\s+/);
    if (toks.length !== 16) throw new RangeError(`bar ${b + 1} of "${tag}" has ${toks.length} steps, not 16`);
    toks.forEach((tok, i) => {
      const at = (from + b) * 16 + i;
      if (tok === '.') return;
      const accent = tok.endsWith('^');
      s.store.dispatch('addNote', { section, layer, note: {
        id: `${tag}${n++}`, t: at * STEP, dur: Math.max(1, Math.round(STEP * gate)),
        cents: pitch(accent ? tok.slice(0, -1) : tok) + shift * 100, hard: accent ? 0.85 : 0.45,
      } });
    });
  });
}

/** Drum patterns, one string of 16 steps per bar per kit slot: "x" a hit, "X" an accent, "o" a ghost note. */
function drums(s: Song, section: string, layer: string, tag: string, slot: number, bars: string[], strength: { x: number; X?: number; o?: number }): void {
  let n = 0;
  bars.forEach((bar, b) => {
    const cells = bar.replace(/\s+/g, '');
    if (cells.length !== 16) throw new RangeError(`drum bar ${b + 1} of "${tag}" has ${cells.length} steps, not 16`);
    [...cells].forEach((c, i) => {
      if (c === '.') return;
      const v = c === 'X' ? (strength.X ?? Math.min(1, strength.x + 0.15)) : c === 'o' ? (strength.o ?? strength.x * 0.5) : strength.x;
      s.store.dispatch('addHit', { section, layer, hit: { id: `${tag}${slot}_${n++}`, t: (b * 16 + i) * STEP, dur: 200, slot, strength: v, shape: SHAPE } });
    });
  });
}

function finish(s: Song, id: string, name: string, blurb: string, tags: string[], kitLayer: string): BuiltDemo {
  s.store.dispatch('setMetro', { on: false, voice: 'tick', layerId: kitLayer, bar: 4 });
  return { id, name, blurb, category: 'showcase', tags, doc: s.store.doc, blobs: {} };
}

/** Repeat a bar string `n` times. */
const rep = (bar: string, n: number): string[] => Array.from({ length: n }, () => bar);

// ---- 1. Midnight Choir: A minor, 92 bpm. A slow choir that opens up, a sub bass and a sparse kit. ----

export function midnightChoirDemo(): BuiltDemo {
  const s = songBase('Demo: Midnight Choir', 92, 16);
  const choir = addVoice(s, 'Ghost Choir', -4, -0.15);
  const bass = addVoice(s, 'Sub FM Bass', -11, 0);
  const kit = addVoice(s, 'Analog Electro Kit', -6, 0.1);
  const dark = layerOf(s, choir).states[0].id;
  s.store.dispatch('setState', { layer: choir, id: dark, name: 'Dark' });
  tweak(s, choir, dark, { 'filter1.cutoff': 0.5, 'partials1.tilt': 0.36, 'reverb1.mix': 0.5 });
  const bright = addMood(s, choir, 'bright', 'Bright', { 'filter1.cutoff': 0.92, 'partials1.tilt': 0.66, 'shaped_noise1.level': 0.34, 'reverb1.mix': 0.36 }, [0.8, 0.6, 0.5, 0.5, 0.6, 0.5, 0.7, 0.6]);

  // Section A: Am F C G, a bar of four beats each.
  chords(s, s.a, choir, 'c', [['A3', 'C4', 'E4'], ['A3', 'C4', 'F4'], ['G3', 'C4', 'E4'], ['G3', 'B3', 'D4']], 4, 0.95, 0.22);
  morph(s, s.a, choir, 0, dark, 0, 'step');
  morph(s, s.a, choir, 8, bright, 2600, 'ease');
  // Section B: Dm F Am E, with a ghost line on top, and back to dark for the turnaround.
  chords(s, s.b, choir, 'c', [['A3', 'D4', 'F4'], ['A3', 'C4', 'F4'], ['A3', 'C4', 'E4'], ['G#3', 'B3', 'E4']], 4, 0.95, 0.22);
  notes(s, s.b, choir, 'l', [[0, 3.9, 'D5', 0.2], [4, 3.9, 'C5', 0.2], [8, 3.9, 'E5', 0.2], [12, 3.9, 'B4', 0.2]]);
  morph(s, s.b, choir, 0, bright, 0, 'step');
  morph(s, s.b, choir, 12, dark, 2400, 'ease');
  lane(s, s.b, choir, 'filter1.cutoff', [[0, 0.9], [8, 1.0], [15, 0.55]]);

  const rootsA: [string, string][] = [['A1', 'A2'], ['F1', 'F2'], ['C2', 'C3'], ['G1', 'G2']];
  const rootsB: [string, string][] = [['D2', 'D3'], ['F1', 'F2'], ['A1', 'A2'], ['E2', 'E3']];
  const walk = (sec: string, roots: [string, string][], tag: string) => {
    const spec: NoteSpec[] = [];
    roots.forEach(([low, high], i) => { spec.push([i * 4, 2.6, low, 0.35], [i * 4 + 3, 0.8, high, 0.5]); });
    notes(s, sec, bass, tag, spec);
  };
  walk(s.a, rootsA, 'b');
  walk(s.b, rootsB, 'b');

  // Sparse kit: kick, a soft backbeat and off-beat hats; B opens the hats up.
  drums(s, s.a, kit, 'k', 0, ['x.....x...x.....', 'x.....x...x.....', 'x.....x...x.....', 'x.....x...x..x..'], { x: 0.85, X: 1 });
  drums(s, s.a, kit, 'k', 1, rep('....x.......x...', 4), { x: 0.62 });
  drums(s, s.a, kit, 'k', 2, rep('..x...x...x...x.', 4), { x: 0.34, o: 0.2 });
  drums(s, s.b, kit, 'k', 0, ['x.....x...x.....', 'x.....x...x.....', 'x.....x...x.x...', 'x.....x...x.....'], { x: 0.85, X: 1 });
  drums(s, s.b, kit, 'k', 1, rep('....x.......x...', 4), { x: 0.66 });
  drums(s, s.b, kit, 'k', 2, rep('x.o.x.o.x.o.x.o.', 4), { x: 0.36, o: 0.2 });
  drums(s, s.b, kit, 'k', 3, [...rep('................', 3), '..............x.'], { x: 0.4 });

  return finish(s, 'midnight-choir', 'Midnight Choir',
    'A slow A-minor choir that opens from dark to bright over a sub bass and a sparse kit.', ['ambient', 'choir', 'morph', 'downtempo'], kit);
}

// ---- 2. Acid Pulse: E minor, 124 bpm. A sixteenth-note acid line with a filter sweep over four on the floor. ----

export function acidPulseDemo(): BuiltDemo {
  const s = songBase('Demo: Acid Pulse', 124, 16);
  const lead = addVoice(s, 'Acid Vocal Lead', -13, 0.12);
  const bass = addVoice(s, 'Sub FM Bass', -10, 0);
  const kit = addVoice(s, 'Analog Electro Kit', -6, 0);

  line(s, s.a, lead, 'a', [
    'E3^ . E3 G3 . E3 B3 . E3^ . D4 . E3 G3 . A3',
    'E3^ . E3 G3 . E3 B3 . E3^ . D4 . B3 . G3 .',
    'C3^ . C3 E3 . C3 G3 . C3^ . B3 . C3 E3 . G3',
    'D3^ . D3 F#3 . D3 A3 . D3^ . C4 . A3 . F#3 .',
  ], 0.7);
  line(s, s.b, lead, 'b', [
    'E4^ . E4 G4 . E4 B4 . E4^ . D5 . B4 G4 . E4',
    'E4^ . G4 B4 . G4 D5 . B4^ . G4 . E4 . D4 .',
    'C4^ . E4 G4 . E4 C5 . G4^ . E4 . C4 . E4 G4',
    'D4^ . F#4 A4 . F#4 D5 . A4^ . F#4 . D4 . A3^ .',
  ], 0.7);
  lane(s, s.a, lead, 'filter1.cutoff', [[0, 0.3], [8, 0.9], [15.5, 0.45]]);
  lane(s, s.a, lead, 'macro1', [[0, 0.2, 'line'], [16 - 0.25, 0.9, 'line']]);
  lane(s, s.b, lead, 'filter1.cutoff', [[0, 0.5], [6, 1.0], [12, 0.35], [15.5, 0.95]]);
  lane(s, s.b, lead, 'macro1', [[0, 0.9, 'line'], [8, 0.3, 'line'], [16 - 0.25, 1.0, 'line']]);

  // Offbeat octave bass: root, then its octave, on every "and".
  const offbeat = (sec: string, roots: [string, string][], tag: string) => {
    const spec: NoteSpec[] = [];
    roots.forEach(([low, high], bar) => {
      for (let beat = 0; beat < 4; beat++) spec.push([bar * 4 + beat + 0.5, 0.42, beat % 2 ? high : low, 0.55]);
    });
    notes(s, sec, bass, tag, spec);
  };
  offbeat(s.a, [['E2', 'E3'], ['E2', 'E3'], ['C2', 'C3'], ['D2', 'D3']], 'o');
  offbeat(s.b, [['A1', 'A2'], ['C2', 'C3'], ['D2', 'D3'], ['E2', 'E3']], 'o');

  drums(s, s.a, kit, 'd', 0, rep('x...x...x...x...', 4), { x: 0.9, X: 1 });
  drums(s, s.a, kit, 'd', 1, rep('....x.......x...', 4), { x: 0.72 });
  drums(s, s.a, kit, 'd', 2, rep('..x...x...x...x.', 4), { x: 0.5 });
  drums(s, s.b, kit, 'd', 0, rep('x...x...x...x...', 4), { x: 0.9, X: 1 });
  drums(s, s.b, kit, 'd', 1, [...rep('....x.......x...', 3), '....x.......xxxx'], { x: 0.75, X: 0.95 });
  drums(s, s.b, kit, 'd', 2, rep('x.o.x.o.x.o.x.o.', 4), { x: 0.42, o: 0.24 });
  drums(s, s.b, kit, 'd', 3, rep('..x...x...x...x.', 4), { x: 0.5 });

  return finish(s, 'acid-pulse', 'Acid Pulse',
    'A 124 bpm acid line with a sweeping filter, offbeat octave bass and a four-on-the-floor kit.', ['acid', 'techno', 'automation', 'dance'], kit);
}

// ---- 3. Insect Machine: D phrygian, 112 bpm. A buzzing motif, a breathing pulse and a glitch kit. ----

export function insectMachineDemo(): BuiltDemo {
  const s = songBase('Demo: Insect Machine', 112, 16);
  const insect = addVoice(s, 'Insect Mouth', -1, -0.2);
  const breath = addVoice(s, 'Breathing Machine', -2, 0.2);
  const kit = addVoice(s, 'Vocal Glitch Kit', 0, 0);
  const calm = layerOf(s, breath).states[0].id;
  s.store.dispatch('setState', { layer: breath, id: calm, name: 'Calm' });
  tweak(s, breath, calm, { 'filter1.cutoff': 0.4, 'shaped_noise1.level': 0.3 });
  const hive = addMood(s, breath, 'hive', 'Hive', { 'filter1.cutoff': 0.88, 'shaped_noise1.level': 0.5, 'reverb1.mix': 0.22 }, [0.8, 0.9, 0.7, 0.6, 0.4, 0.6, 0.7, 0.4]);

  const motif = [
    'D4^ . D4 F4 . Eb4 D4 . . A3 . C4 D4 . . .',
    'D4^ . D4 F4 . G4 F4 . Eb4 . D4 . C4 . . .',
    'Bb3^ . Bb3 D4 . F4 Eb4 . D4 . C4 . Bb3 . . .',
    'A3^ . C4 Eb4 . D4 C4 . A3 . G3 . A3 . . .',
  ];
  line(s, s.a, insect, 'm', motif, 0.55);
  line(s, s.b, insect, 'm', motif, 0.55, 12);
  lane(s, s.a, insect, 'macro1', [[0, 0.2], [8, 0.8], [15.5, 0.3]]);
  lane(s, s.b, insect, 'filter1.cutoff', [[0, 0.5], [8, 1.0], [15.5, 0.6]]);

  // A breathing pulse of fifths on eighth notes; the harmony drifts D, Bb, A.
  const pulse = (sec: string, roots: [string, string][], gate: number, tag: string) => {
    const spec: NoteSpec[] = [];
    roots.forEach(([low, high], bar) => {
      for (let e = 0; e < 8; e++) spec.push([bar * 4 + e * 0.5, 0.5 * gate, e % 2 ? high : low, e % 4 === 0 ? 0.6 : 0.3]);
    });
    notes(s, sec, breath, tag, spec);
  };
  const harmony: [string, string][] = [['D3', 'A3'], ['D3', 'A3'], ['Bb2', 'F3'], ['A2', 'E3']];
  pulse(s.a, harmony, 0.7, 'p');
  pulse(s.b, harmony, 0.9, 'p');
  morph(s, s.a, breath, 0, calm, 0, 'step');
  morph(s, s.a, breath, 8, hive, 1800, 'ease');
  morph(s, s.b, breath, 0, hive, 0, 'step');
  morph(s, s.b, breath, 12, calm, 1600, 'ease');

  drums(s, s.a, kit, 'g', 0, rep('x.....x..x......', 4), { x: 0.85 });
  drums(s, s.a, kit, 'g', 1, rep('....x.......x..x', 4), { x: 0.6, X: 0.8 });
  drums(s, s.a, kit, 'g', 2, rep('..x...x.x.x...x.', 4), { x: 0.4 });
  drums(s, s.b, kit, 'g', 0, rep('x..x..x..x..x...', 4), { x: 0.85 });
  drums(s, s.b, kit, 'g', 1, rep('....x.......x..x', 4), { x: 0.65 });
  drums(s, s.b, kit, 'g', 2, rep('x.xox.xox.xox.xo', 4), { x: 0.42, o: 0.2 });
  drums(s, s.b, kit, 'g', 3, ['.....x..........', '..........x.....', '.....x..........', '..........x.x.x.'], { x: 0.55 });

  return finish(s, 'insect-machine', 'Insect Machine',
    'A buzzing insect motif over a breathing pulse and a syncopated glitch kit, with morphing states.', ['experimental', 'glitch', 'morph', 'modular'], kit);
}

// ---- 4. Liquid Horizon: D major, 84 bpm. A wide throat pad, bell arpeggios and a warm bass. ----

export function liquidHorizonDemo(): BuiltDemo {
  const s = songBase('Demo: Liquid Horizon', 84, 16);
  const pad = addVoice(s, 'Liquid Throat Pad', -6, -0.1);
  const bell = addVoice(s, 'Bell', 0, 0.25);
  const bass = addVoice(s, 'Sub FM Bass', -13, 0);
  const deep = layerOf(s, pad).states[0].id;
  s.store.dispatch('setState', { layer: pad, id: deep, name: 'Deep' });
  tweak(s, pad, deep, { 'filter1.cutoff': 0.46, 'partials1.tilt': 0.42 });
  const shimmer = addMood(s, pad, 'shimmer', 'Shimmer', { 'filter1.cutoff': 0.9, 'partials1.tilt': 0.7, 'reverb1.mix': 0.42 }, [0.8, 0.6, 0.7, 0.8, 0.6, 0.5, 0.7, 0.7]);
  const state0 = layerOf(s, bell).states[0].id;
  tweak(s, bell, state0, { 'reverb1.mix': 0.36, 'reverb1.size': 0.8, 'delay1.mix': 0.24, 'filter1.cutoff': 0.8 });

  const chordsA = [['A3', 'C#4', 'F#4'], ['A3', 'D4', 'F#4'], ['B3', 'D4', 'F#4'], ['A3', 'C#4', 'E4']];
  const chordsB = [['B3', 'D4', 'F#4'], ['A3', 'C#4', 'E4'], ['A3', 'D4', 'F#4'], ['C#4', 'E4', 'A4']];
  chords(s, s.a, pad, 'p', chordsA, 4, 0.97, 0.2);
  chords(s, s.b, pad, 'p', chordsB, 4, 0.97, 0.2);
  morph(s, s.a, pad, 0, deep, 0, 'step');
  morph(s, s.a, pad, 8, shimmer, 3200, 'ease');
  morph(s, s.b, pad, 0, shimmer, 0, 'step');
  morph(s, s.b, pad, 10, deep, 3600, 'ease');
  lane(s, s.a, pad, 'layer.pan', [[0, -0.3, 'ease'], [8, 0.3, 'ease'], [15.5, -0.3, 'ease']]);

  // Bell arpeggios, four chord tones up and down on eighth notes.
  const arps = (sec: string, tones: string[][], tag: string) => {
    const spec: NoteSpec[] = [];
    tones.forEach((t, bar) => {
      [0, 1, 2, 3, 2, 1, 2, 3].forEach((idx, e) => spec.push([bar * 4 + e * 0.5, 0.45, t[idx], e === 0 ? 0.55 : 0.35]));
    });
    notes(s, sec, bell, tag, spec);
  };
  arps(s.a, [['D5', 'F#5', 'A5', 'C#6'], ['D5', 'F#5', 'A5', 'B5'], ['D5', 'F#5', 'B5', 'D6'], ['C#5', 'E5', 'A5', 'C#6']], 'a');
  arps(s.b, [['D5', 'F#5', 'B5', 'D6'], ['C#5', 'E5', 'A5', 'C#6'], ['D5', 'F#5', 'A5', 'B5'], ['C#5', 'E5', 'A5', 'E6']], 'a');

  const warm = (sec: string, roots: string[], tag: string) => {
    const spec: NoteSpec[] = [];
    roots.forEach((r, i) => spec.push([i * 4, 2.2, r, 0.3], [i * 4 + 2.5, 1.2, r, 0.4]));
    notes(s, sec, bass, tag, spec);
  };
  warm(s.a, ['D2', 'B1', 'G1', 'A1'], 'w');
  warm(s.b, ['G1', 'A1', 'B1', 'F#1'], 'w');

  return finish(s, 'liquid-horizon', 'Liquid Horizon',
    'A slow D-major pad that swells and settles, with shimmering bells and a warm bass underneath.', ['ambient', 'pad', 'bells', 'morph'], bass);
}

// ---- 5. Electro Pocket: G dorian, 118 bpm. A tight electro pocket with a staccato reed hook. ----

export function electroPocketDemo(): BuiltDemo {
  const s = songBase('Demo: Electro Pocket', 118, 16);
  const hook = addVoice(s, 'Reed', 4, 0.18);
  const bass = addVoice(s, 'Sub FM Bass', -12, 0);
  const kit = addVoice(s, 'Analog Electro Kit', -6, 0);
  const tight = layerOf(s, hook).states[0].id;
  s.store.dispatch('setState', { layer: hook, id: tight, name: 'Tight' });
  tweak(s, hook, tight, { 'filter1.cutoff': 0.55, 'delay1.mix': 0.08 });
  const open = addMood(s, hook, 'open', 'Open', { 'filter1.cutoff': 1.0, 'delay1.mix': 0.22, 'reverb1.mix': 0.16 }, [0.7, 0.6, 0.6, 0.5, 0.6, 0.7, 0.6, 0.4]);

  line(s, s.a, hook, 'h', [
    'G4^ . . . Bb4 . . D5 . . C5 . . . . .',
    'G4^ . . . Bb4 . . D5 . . F5 . . D5 . .',
    'G4^ . . . C5 . . Eb5 . . D5 . . C5 . .',
    'Bb4^ . . . D5 . . F5 . . D5 . C5 . Bb4 .',
  ], 0.45);
  line(s, s.b, hook, 'h', [
    'G5^ . . . Bb4 . G4 . D5^ . . C5 . . Bb4 .',
    'G5^ . . . Bb4 . G4 . D5^ . . F5 . D5 . .',
    'C5^ . Eb5 . G5 . Eb5 . D5^ . C5 . Bb4 . G4 .',
    'Bb4^ . D5 . F5 . D5 . G5^ . . F5 . D5 Bb4 .',
  ], 0.45);
  morph(s, s.a, hook, 0, tight, 0, 'step');
  morph(s, s.b, hook, 0, tight, 0, 'step');
  morph(s, s.b, hook, 8, open, 900, 'ease');
  lane(s, s.b, hook, 'filter1.cutoff', [[0, 0.55, 'line'], [8, 0.65, 'ease'], [14, 1.0, 'ease'], [15.5, 0.55, 'ease']]);

  const funk = (sec: string, bars: string[], tag: string) => line(s, sec, bass, tag, bars, 0.7);
  funk(s.a, [
    'G2^ . . G2 . G3 . . G2 . Bb2 . C3 . D3 .',
    'G2^ . . G2 . G3 . . G2 . Bb2 . C3 . D3 .',
    'C2^ . . C2 . C3 . . C2 . Eb2 . F2 . G2 .',
    'D2^ . . D2 . D3 . . D2 . F2 . G2 . A2 .',
  ], 'f');
  funk(s.b, [
    'G2^ . . G2 . G3 . G2 . . Bb2 . C3 . D3 .',
    'C2^ . . C2 . C3 . C2 . . Eb2 . F2 . G2 .',
    'G2^ . . G2 . G3 . G2 . . Bb2 . C3 . D3 .',
    'D2^ . . D2 . D3 . . F2^ . . G2 . A2 . C3',
  ], 'f');

  drums(s, s.a, kit, 'e', 0, ['x.....x...x.x...', 'x.....x...x.....', 'x.....x...x.x...', 'x.....x...x..x..'], { x: 0.88, X: 1 });
  drums(s, s.a, kit, 'e', 1, ['....x..o....x...', '....x.......x..o', '....x..o....x...', '....x.......x..o'], { x: 0.78, o: 0.3 });
  drums(s, s.a, kit, 'e', 2, rep('x.o.x.o.x.o.x.o.', 4), { x: 0.5, o: 0.26 });
  drums(s, s.b, kit, 'e', 0, ['x.....x...x.x...', 'x.....x.x.x.....', 'x.....x...x.x...', 'x..x..x...x..x..'], { x: 0.88, X: 1 });
  drums(s, s.b, kit, 'e', 1, ['....x..o....x...', '....x.......x..o', '....x..o....x...', '....x..o....xxxx'], { x: 0.78, o: 0.3 });
  drums(s, s.b, kit, 'e', 2, rep('x.xox.xox.xox.xo', 4), { x: 0.5, o: 0.24 });
  drums(s, s.b, kit, 'e', 3, rep('......x.......x.', 4), { x: 0.55 });

  return finish(s, 'electro-pocket', 'Electro Pocket',
    'A tight G-dorian electro pocket: staccato reed hook, a groovy sub bass and syncopated kit accents.', ['funk', 'electro', 'groove', 'dance'], kit);
}

export const DEMOS: BuiltDemo[] = [
  midnightChoirDemo(), acidPulseDemo(), insectMachineDemo(), liquidHorizonDemo(), electroPocketDemo(),
  melodyDemo(), beatDemo(), statesDemo(),
];

export function demoById(id: string): BuiltDemo | undefined {
  return DEMOS.find((d) => d.id === id);
}
