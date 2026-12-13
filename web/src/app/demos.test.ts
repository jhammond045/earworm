import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOAD_OK, LOAD_NAMES, instantiateEngine } from '../m1/protocol';
import { Core, renderSong } from '../m1/render-core';
import { Compiler } from '../project/compile';
import { migrate } from '../project/migrate';
import { PPQ, type Clip, type Project } from '../project/types';
import { LESSONS } from './tutorials';
import { DEMOS, demoById } from './demos';
import { uploadsToSong } from './mix';

const wasm = readFileSync(resolve(import.meta.dirname, '../../public/wasm/klont.wasm'));

const SHOWCASE = ['midnight-choir', 'acid-pulse', 'insect-machine', 'liquid-horizon', 'electro-pocket'];
const STARTERS = ['melody', 'beat', 'states'];
const BPM: Record<string, number> = { 'midnight-choir': 92, 'acid-pulse': 124, 'insect-machine': 112, 'liquid-horizon': 84, 'electro-pocket': 118 };

const clipsOf = (doc: Project): Clip[] => doc.sections.flatMap((s) => Object.values(s.clips));
const eventsIn = (c: Clip) => (c.kind === 'beat' ? c.hits.length : c.notes.length);

describe('demo catalog', () => {
  it('has the 5 showcase songs first, then the 3 starters, with unique ids', () => {
    expect(DEMOS.map((d) => d.id)).toEqual([...SHOWCASE, ...STARTERS]);
    expect(new Set(DEMOS.map((d) => d.id)).size).toBe(8);
    expect(DEMOS.filter((d) => d.category === 'showcase').map((d) => d.id)).toEqual(SHOWCASE);
    expect(DEMOS.filter((d) => d.category === 'starter').map((d) => d.id)).toEqual(STARTERS);
    for (const d of DEMOS) {
      expect(d.name.length, d.id).toBeGreaterThan(0);
      expect(d.blurb.length, d.id).toBeGreaterThan(10);
      expect(d.doc.name, d.id).toMatch(/^Demo: /);
    }
  });

  it('demoById finds every demo and nothing else', () => {
    for (const d of DEMOS) expect(demoById(d.id)).toBe(d);
    expect(demoById('nope')).toBeUndefined();
    expect(demoById('')).toBeUndefined();
  });

  it('keeps the starters the tutorials open', () => {
    const wanted = new Set(LESSONS.map((l) => l.demo).filter((x): x is string => !!x));
    expect(wanted.size).toBeGreaterThan(0);
    for (const id of wanted) expect(demoById(id), `lesson demo "${id}"`).toBeDefined();
    const melody = demoById('melody')!;
    expect(melody.doc.sections[0].clips[melody.doc.layers[0].id]).toMatchObject({ kind: 'melody' });
    const beat = demoById('beat')!;
    expect(beat.doc.metro?.voice).toBe('kit');
    const states = demoById('states')!;
    const pad = states.doc.layers.find((l) => l.kind === 'texture')!;
    expect(pad.states).toHaveLength(2);
    expect(pad.influence?.source).toBe('grain-demo-glass');
    expect(states.doc.sections[0].clips[pad.id].morph).toHaveLength(2);
    expect(states.blobs['grain-demo-glass']?.length).toBe(4800);
  });
});

describe('starter demos', () => {
  it('builds a melody, a beat and a states project', () => {
    const melody = demoById('melody')!;
    const notes = Object.values(melody.doc.sections[0].clips).flatMap((c) => (c.kind === 'beat' ? [] : c.notes));
    expect(notes.length).toBe(8);
    expect(melody.doc.metro?.on).toBe(true);
    const beat = demoById('beat')!;
    const hits = Object.values(beat.doc.sections[0].clips).flatMap((c) => (c.kind === 'beat' ? c.hits : []));
    expect(hits.length).toBeGreaterThan(8);
  });
});

describe('showcase songs', () => {
  for (const id of SHOWCASE) {
    const demo = demoById(id)!;
    describe(demo.name, () => {
      it('has two sections, three layers and notes or hits in every layer of every section', () => {
        const doc = demo.doc;
        expect(doc.sections.map((s) => s.name)).toEqual(['A', 'B']);
        expect(doc.sections.every((s) => s.feel === 'grid' && s.bpm === BPM[id] && s.beats === 16)).toBe(true);
        expect(doc.layers).toHaveLength(3);
        expect(new Set(doc.layers.map((l) => l.id)).size).toBe(3);
        expect(demo.tags?.length).toBeGreaterThan(0);
        expect(doc.layers.filter((l) => l.kind === 'beat')).toHaveLength(id === 'liquid-horizon' ? 0 : 1);
        for (const sec of doc.sections) {
          expect(Object.keys(sec.clips).sort()).toEqual(doc.layers.map((l) => l.id).sort());
          for (const l of doc.layers) {
            const c = sec.clips[l.id];
            expect(eventsIn(c), `${l.name} in ${sec.name}`).toBeGreaterThan(0);
            expect(c.loopLen).toBe(sec.beats * PPQ);
            expect(c.kind === 'beat').toBe(l.kind === 'beat');
          }
        }
      });

      it('keeps every note musical and inside the clip, every hit on a kit slot', () => {
        for (const sec of demo.doc.sections) {
          for (const [lid, c] of Object.entries(sec.clips)) {
            if (c.kind === 'beat') {
              for (const h of c.hits) {
                expect(Number.isInteger(h.slot) && h.slot >= 0 && h.slot < 4, `${lid} slot`).toBe(true);
                expect(h.strength).toBeGreaterThan(0);
                expect(h.strength).toBeLessThanOrEqual(1);
                expect(h.t).toBeGreaterThanOrEqual(0);
                expect(h.t).toBeLessThan(c.loopLen);
              }
              continue;
            }
            for (const n of c.notes) {
              expect(n.cents, 'above C1 and below C7').toBeGreaterThanOrEqual(1200);
              expect(n.cents).toBeLessThanOrEqual(8400);
              expect(n.cents % 100).toBe(0);
              expect(n.dur).toBeGreaterThan(0);
              expect(n.t).toBeGreaterThanOrEqual(0);
              expect(n.t).toBeLessThan(c.loopLen);
              expect(n.hard).toBeGreaterThanOrEqual(0);
              expect(n.hard).toBeLessThanOrEqual(1);
            }
            // Note ids are unique within a clip.
            expect(new Set(c.notes.map((n) => n.id)).size).toBe(c.notes.length);
          }
        }
      });

      it('has balanced levels, a morph or a lane somewhere, and the click on a layer that exists', () => {
        const doc = demo.doc;
        for (const l of doc.layers) {
          expect(l.level, l.name).toBeGreaterThanOrEqual(-16);
          expect(l.level, l.name).toBeLessThanOrEqual(6);
          expect(l.mute).toBe(false);
          expect(Math.abs(l.pan)).toBeLessThanOrEqual(0.5);
          for (const sec of doc.sections) for (const m of sec.clips[l.id].morph) expect(l.states.some((st) => st.id === m.state)).toBe(true);
        }
        const clips = clipsOf(doc);
        expect(clips.some((c) => c.morph.length > 0) || clips.some((c) => (c.auto?.length ?? 0) > 0)).toBe(true);
        expect(doc.layers.some((l) => l.id === doc.metro?.layerId)).toBe(true);
        expect(doc.metro?.on).toBe(false);
        // A loop back to the first section keeps playing.
        expect(doc.loop).toBe(true);
      });

      it('compiles with the Compiler and every upload loads into klont.wasm', () => {
        const uploads = new Compiler().compile(migrate(structuredClone(demo.doc)), () => null);
        expect(uploads.length).toBeGreaterThan(3);
        const { ex } = instantiateEngine(wasm, 48000, 128);
        const core = new Core(ex, 48000, 128);
        for (const u of uploads) expect(core.load(u.kind, u.slot, u.blob), `${u.what}: ${LOAD_NAMES[LOAD_OK] ?? 'ok'} expected`).toBe(LOAD_OK);
        core.free();
      });

      it('renders audible sound that does not clip when all layers play together', async () => {
        const uploads = new Compiler().compile(migrate(structuredClone(demo.doc)), () => null);
        const { ex } = instantiateEngine(wasm, 48000, 128);
        const res = await renderSong(ex, uploadsToSong(uploads), { once: true, maxSeconds: 10 });
        let rms = 0;
        for (let i = 0; i < res.frames; i++) rms += res.left[i] * res.left[i] + res.right[i] * res.right[i];
        rms = Math.sqrt(rms / (2 * res.frames));
        expect(Number.isFinite(res.peak)).toBe(true);
        expect(res.peak, 'peak').toBeGreaterThan(0.05);
        expect(res.peak, 'peak').toBeLessThan(0.97);
        expect(rms, 'rms').toBeGreaterThan(0.01);
      }, 120_000);
    });
  }
});

describe('every demo', () => {
  for (const d of DEMOS) {
    it(`${d.id}: has valid layers and content, and loads in klont.wasm`, () => {
      expect(d.doc.layers.length).toBeGreaterThan(0);
      expect(d.doc.layers.length).toBeLessThanOrEqual(8);
      expect(d.doc.sections.length).toBeGreaterThan(0);
      expect(clipsOf(d.doc).some((c) => eventsIn(c) > 0), 'some note or hit').toBe(true);
      const uploads = new Compiler().compile(migrate(structuredClone(d.doc)), () => null, {
        grainFor: (l) => {
          const g = l.influence?.grain;
          const src = l.influence ? d.blobs[l.influence.source] : undefined;
          return g && src ? { data: src.subarray(g.start, g.end), rate: l.influence!.sourceRate, refCents: g.refCents } : null;
        },
      });
      const { ex } = instantiateEngine(wasm, 48000, 128);
      const core = new Core(ex, 48000, 128);
      for (const u of uploads) expect(core.load(u.kind, u.slot, u.blob), u.what).toBe(LOAD_OK);
      core.free();
    });
  }
});
