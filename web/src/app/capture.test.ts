// The mic and Record, end to end, against the real engine (klont.wasm) and the real second pass
// (analysis.wasm): no browser and no mic, a simulated host in their place.
//
// 1. With the mic on and nothing recording, the armed layer sounds from the voice.
// 2. A Record pass (count-in, then the take) places the sung notes, also when it is stopped the way
//    Space and STOP stop it, with the layer armed before it started and still armed after.
// 3. A short staccato note with nothing played on the keys is kept (heardVoice's 500 ms is not
//    asked of it); with keys played, the 500 ms rule still guards the pass.
// 4. Message mode: the take's tail that is still on its way is waited for, and a take whose
//    transport never reported a position is placed from the newest clock reading.
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as pr from '../m1/protocol';
import { encodeMessage, instantiateEngine, readBufferTable, type EngineExports } from '../m1/protocol';
import { AnalysisCore } from '../m2/analysis';
import { heardVoice } from '../m2/take';
import { UiState, type App } from '../m3/app';
import { Sync } from '../m3/sync';
import { newProject } from '../project/commands';
import { Store } from '../project/store';
import type { MelodyClip, Project } from '../project/types';
import { AppCapture, hasMicActivity, judgeTake, liveArmTarget, MIN_VOICE_FRAMES } from './capture';

const SR = 48000;
const BLOCK = 128;
const STRIDE = 25;
const L = SR / 100;
const klont = readFileSync(new URL('../../public/wasm/klont.wasm', import.meta.url));
const core = AnalysisCore.fromBytes(readFileSync(new URL('../../public/wasm/analysis.wasm', import.meta.url)));

beforeAll(() => {
  // capture.ts schedules with window.setTimeout; the tests run in node.
  (globalThis as { window?: unknown }).window ??= globalThis;
});

// ---------------------------------------------------------------- signals

/** A sung vowel at `hz` for `sec`, with formants and short fades. */
function sung(hz: number, sec: number, amp = 0.25): Float32Array {
  const n = Math.round(sec * SR);
  const x = new Float32Array(n);
  for (let k = 1; k * hz < SR * 0.45; k++) {
    const f = k * hz;
    const bell = (fc: number, bw: number) => Math.exp(-((f - fc) ** 2) / (2 * bw * bw));
    const a = (amp / k) * (0.2 + bell(700, 150) + 0.6 * bell(1100, 200));
    const w = (2 * Math.PI * f) / SR;
    for (let i = 0; i < n; i++) x[i] += a * Math.min(1, i / (0.01 * SR), (n - i) / (0.02 * SR)) * Math.sin(w * i);
  }
  return x;
}
const silence = (sec: number) => new Float32Array(Math.round(sec * SR));
const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));

/** Frame records with `open` gate-open frames out of `n` (voicing slot 7: 2 is silent). */
function framesWithOpen(n: number, open: number): Float32Array {
  const f = new Float32Array(n * STRIDE);
  for (let i = 0; i < n; i++) f[i * STRIDE + 7] = i < open ? 0 : 2;
  return f;
}

// ---------------------------------------------------------------- a host on the real engine

/** KlontHost's surface that capture.ts and Sync use, on klont.wasm run block by block. */
class WasmHost {
  readonly ex: EngineExports;
  readonly e: number;
  readonly sampleRate = SR;
  readonly ctx = { resume: vi.fn(async () => {}), outputLatency: 0, baseLatency: 0 };
  private queue: number[][] = [];
  private mic: number[] = [];
  private frames: number[] = [];
  /** Message mode: what the page has received so far (the worklet ships every 100 ms). */
  private shipped = { frames: 0, samples: 0 };
  readonly out: number[] = [];
  readonly arms: [number, boolean][] = [];
  meter = new Float32Array(pr.METER_LEN);
  /** Message mode: meters stop arriving (the page keeps its last copy). */
  metersFrozen = false;

  constructor(readonly mode: 'shared' | 'message' = 'shared') {
    ({ ex: this.ex, e: this.e } = instantiateEngine(klont, SR, 4096));
  }
  private t() { return readBufferTable(this.ex.memory.buffer as ArrayBuffer, this.ex.ew_buffers(this.e)); }

  send(type: number, layer: number, index: number, param: number, value: number, time = 0): void {
    this.queue.push([type, layer, index, param, value, time]);
  }
  arm(layer: number, on: boolean): void { this.arms.push([layer, on]); this.send(pr.MSG_ARM, layer, 0, 0, on ? 1 : 0); }
  play(): void { this.send(pr.MSG_PLAY, 0, 0, 0, 0); }
  stop(): void { this.send(pr.MSG_STOP, 0, 0, 0, 0); }
  countIn(bpm: number): void { this.send(pr.MSG_COUNT_IN, 0, 0, 0, bpm); }
  selectLayer(i: number): void { this.send(pr.MSG_SELECT_LAYER, i, 0, 0, 0); }
  seek(section: number, ticks: number): void { this.ex.ew_seek(this.e, section, ticks); }
  connectMic(): { disconnect(): void } { return { disconnect() {} }; }
  async load(kind: number, slot: number, blob: ArrayBuffer): Promise<number> {
    const tb = this.t();
    new Uint8Array(this.ex.memory.buffer as ArrayBuffer, tb.staging, blob.byteLength).set(new Uint8Array(blob));
    return this.ex.ew_load(this.e, slot, kind, tb.staging, blob.byteLength);
  }

  /** Run the engine over `x` as the mic, calling `each` after every 10 ms (the page's frame loop). */
  feed(x: Float32Array, each?: () => void): Float32Array {
    const out = new Float32Array(x.length);
    let next = L;
    for (let pos = 0; pos < x.length; pos += BLOCK) {
      const n = Math.min(BLOCK, x.length - pos);
      const tb = this.t();
      const ctl = new DataView(this.ex.memory.buffer as ArrayBuffer, tb.control, pr.CONTROL_CAP * pr.MSG_BYTES);
      const msgs = this.queue.splice(0, pr.CONTROL_CAP);
      msgs.forEach((m, i) => encodeMessage(ctl, i * pr.MSG_BYTES, m[0], m[1], m[2], m[3], m[4], m[5]));
      new Uint32Array(this.ex.memory.buffer as ArrayBuffer, tb.controlCount, 1)[0] = msgs.length;
      new Float32Array(this.ex.memory.buffer as ArrayBuffer, tb.input, n).set(x.subarray(pos, pos + n));
      this.ex.ew_process(this.e, n);
      const t2 = this.t();
      const mem = this.ex.memory.buffer as ArrayBuffer;
      this.mic.push(...new Float32Array(mem, t2.input, n));
      out.set(new Float32Array(mem, t2.outputL, n), pos);
      const count = new Uint32Array(mem, t2.framesCount, 1)[0];
      this.frames.push(...new Float32Array(mem, t2.frames, count * STRIDE));
      if (!this.metersFrozen) this.meter = new Float32Array(mem, t2.meter, pr.METER_LEN).slice();
      if (this.mode === 'shared') this.ship();
      else if (this.mic.length - this.shipped.samples >= 0.1 * SR) this.ship();
      if (pos + n >= next) { next += L; each?.(); }
    }
    this.out.push(...out);
    return out;
  }
  /** Message mode: the worklet's next chunk arrives. */
  ship(): void { this.shipped = { frames: this.frames.length / STRIDE, samples: this.mic.length }; }

  framesTotal(): number { return this.shipped.frames; }
  readFrames(start: number, count: number): Float32Array {
    const out = new Float32Array(Math.max(0, count) * STRIDE);
    const end = Math.min(start + count, this.shipped.frames);
    for (let i = Math.max(0, start); i < end; i++) out.set(this.frames.slice(i * STRIDE, (i + 1) * STRIDE), (i - start) * STRIDE);
    return out;
  }
  readMic(start: number, count: number): Float32Array {
    const out = new Float32Array(Math.max(0, count));
    const end = Math.min(start + count, this.shipped.samples);
    for (let i = Math.max(0, start); i < end; i++) out[i - start] = this.mic[i];
    return out;
  }
  frameLen(): number { return L; }
  /** Frames the engine has made, shipped to the page or not. */
  produced(): number { return this.frames.length / STRIDE; }
  armed(): number { return Math.round(this.meter[pr.M_ARMED]); }
  playing(): boolean { return this.meter[pr.M_PLAYING] === 1; }
}

interface Rig {
  host: WasmHost;
  store: Store;
  capture: AppCapture;
  app: App;
  said: string[];
  failed: string[];
  placed: number;
}

/** The app around a WasmHost: the document loaded into the engine as the page's Sync loads it, the
 *  mic on, the melody layer selected. */
async function rig(opts: { mode?: 'shared' | 'message'; doc?: Project } = {}): Promise<Rig> {
  const host = new WasmHost(opts.mode);
  const store = new Store(opts.doc ?? newProject('capture'));
  const ui = new UiState();
  ui.layerId = store.doc.layers[0].id;
  ui.sectionId = store.doc.sections[0].id;
  const said: string[] = [], failed: string[] = [];
  const takes = new Map<string, unknown>();
  const app = {
    ui, host, analysis: { secondPass: async (...a: Parameters<AnalysisCore['secondPass']>) => core.secondPass(...a) },
    stream: null as unknown, get doc() { return store.doc; }, store,
    session: { putTake: async (id: string, data: unknown) => { takes.set(id, data); } },
    readMeters: () => host.meter, fail: (m: string) => { failed.push(m); }, clearError: () => {},
  } as unknown as App;
  const r: Rig = { host, store, capture: null!, app, said, failed, placed: 0 };
  r.capture = new AppCapture(app, (s) => said.push(s), () => { r.placed++; });
  const sync = new Sync();
  sync.host = host as never;
  const res = await sync.request(store.doc);
  expect(res.errors).toEqual([]);
  host.feed(silence(0.05));
  // The mic: getUserMedia answers with a stream whose track never ends here.
  (globalThis as { navigator?: unknown }).navigator ??= {};
  const nav = globalThis.navigator as { mediaDevices?: unknown };
  nav.mediaDevices = { getUserMedia: async () => ({ getAudioTracks: () => [{ addEventListener() {} }], getTracks: () => [] }) };
  await r.capture.enableMic();
  return r;
}

/** What main.ts's sendListen arms, for this rig, now. */
function sendArm(r: Rig, sent: { v: number }): void {
  const sel = r.store.doc.layers.findIndex((l) => l.id === r.app.ui.layerId);
  const want = liveArmTarget({
    mic: !!r.app.stream, holding: r.capture.holding, activeLayer: r.capture.activeLayerIndex,
    activeListening: r.capture.activeListening, activePoly: r.capture.activePoly,
    sel, selListening: false, selPoly: false, selTakePlaying: false,
  });
  if (want === sent.v) return;
  if (want >= 0) r.host.arm(want, true); else r.host.arm(sent.v, false);
  sent.v = want;
}

const melodyNotes = (r: Rig) => {
  const clip = r.store.doc.sections[0].clips[r.store.doc.layers[0].id] as MelodyClip | undefined;
  return clip?.notes ?? [];
};

/** Wait for an end() that awaits (message mode's flush, the second pass). */
const settle = async (c: AppCapture) => { for (let i = 0; i < 100 && c.placing; i++) await new Promise((res) => setTimeout(res, 20)); };

// ---------------------------------------------------------------- pure rules

describe('take rules', () => {
  it('hasMicActivity needs 80 ms of open gate; heardVoice keeps its 500 ms', () => {
    expect(hasMicActivity(framesWithOpen(30, MIN_VOICE_FRAMES - 1))).toBe(false);
    expect(hasMicActivity(framesWithOpen(30, MIN_VOICE_FRAMES))).toBe(true);
    expect(heardVoice(framesWithOpen(30, 30))).toBe(false);
  });

  it('keeps short voiced takes when nothing was played, and keeps the 500 ms rule when keys were', () => {
    const short = () => framesWithOpen(30, 12);
    expect(judgeTake(true, 30, short, false)).toEqual({ keep: true, quiet: false, minSec: 0.25 });
    expect(judgeTake(true, 30, short, true)).toEqual({ keep: false, quiet: false, minSec: 0.5 });
    expect(judgeTake(true, 20, short, false).keep).toBe(false); // under 0.25 s
    expect(judgeTake(true, 30, () => framesWithOpen(30, 3), false)).toEqual({ keep: false, quiet: true, minSec: 0.25 });
    expect(judgeTake(true, 100, () => framesWithOpen(100, 30), true)).toEqual({ keep: false, quiet: true, minSec: 0.5 });
    expect(judgeTake(true, 100, () => framesWithOpen(100, 60), true).keep).toBe(true);
    expect(judgeTake(false, 100, () => framesWithOpen(100, 100), false).keep).toBe(false);
  });

  it('arms the selected layer whenever the mic is on, and the take’s layer while one is held', () => {
    const base = { mic: true, holding: false, activeLayer: -1, activeListening: false, activePoly: false, sel: 1, selListening: false, selPoly: false, selTakePlaying: false };
    expect(liveArmTarget(base)).toBe(1);
    expect(liveArmTarget({ ...base, mic: false })).toBe(-1);
    expect(liveArmTarget({ ...base, selListening: true })).toBe(-1);
    expect(liveArmTarget({ ...base, selPoly: true })).toBe(-1);
    expect(liveArmTarget({ ...base, selTakePlaying: true })).toBe(-1);
    expect(liveArmTarget({ ...base, sel: -1 })).toBe(-1);
    expect(liveArmTarget({ ...base, holding: true, activeLayer: 0 })).toBe(0);
    expect(liveArmTarget({ ...base, holding: true, activeLayer: 0, activePoly: true })).toBe(-1);
    expect(liveArmTarget({ ...base, holding: true, activeLayer: 0, activeListening: true })).toBe(-1);
  });
});

// ---------------------------------------------------------------- on the real engine

describe('mic and Record on klont.wasm', () => {
  it('the armed layer sounds from the voice with the mic on and nothing recording', async () => {
    const r = await rig();
    expect(r.host.ctx.resume).toHaveBeenCalled(); // MIC wakes the AudioContext, before any Play
    expect(r.app.stream).not.toBeNull();
    // Before the fix nothing armed the layer until a take started: the voice made no sound.
    const quiet = r.host.feed(sung(220, 0.6));
    expect(r.host.armed()).toBe(-1);
    const sent = { v: -1 };
    sendArm(r, sent);
    r.host.feed(silence(0.1));
    expect(r.host.armed()).toBe(0);
    expect(r.host.playing()).toBe(false);
    const loud = r.host.feed(sung(220, 0.6));
    console.log(`synth out while singing: not armed ${rms(quiet).toFixed(4)}, armed ${rms(loud).toFixed(4)}`);
    expect(rms(quiet)).toBeLessThan(1e-4);
    expect(rms(loud)).toBeGreaterThan(1e-3);
    // MIC off: disarmed.
    r.capture.disableMic();
    sendArm(r, sent);
    r.host.feed(silence(0.05));
    expect(r.host.armed()).toBe(-1);
  });

  it('Record: lit through the count-in, places the sung notes when stopped like Space, stays armed', async () => {
    const r = await rig();
    const sent = { v: -1 };
    const loop = () => { r.capture.poll(); sendArm(r, sent); };
    loop();
    r.host.feed(silence(0.05), loop);
    expect(r.host.armed()).toBe(0);
    const armsBefore = r.host.arms.length;

    r.capture.toggleRecord();
    expect(r.capture.latched).toBe(true);
    expect(r.capture.counting).toBe(true); // the key shows COUNT… and is lit (main.ts tick)
    expect(r.capture.recording).toBe(false);
    // One bar at 100 bpm is 2.4 s; sing during it too (the armed layer plays it, nothing is kept).
    r.host.feed(sung(330, 0.4), loop);
    r.host.feed(silence(2.2), loop);
    expect(r.capture.counting).toBe(false);
    expect(r.capture.recording).toBe(true);
    expect(r.host.playing()).toBe(true);
    expect(r.host.armed()).toBe(0);

    const phrase = [sung(220, 0.45), silence(0.2), sung(262, 0.45), silence(0.2), sung(196, 0.45), silence(0.3)];
    for (const x of phrase) r.host.feed(x, loop);

    // Space / STOP: main.ts togglePlay → stopRecording: end() and stop the transport.
    void r.capture.end();
    r.host.stop();
    await settle(r.capture);
    r.host.feed(silence(0.05), loop);
    expect(r.failed).toEqual([]);
    expect(r.placed).toBe(1);
    const notes = melodyNotes(r);
    console.log(`Record pass: ${notes.length} notes; ${r.said.at(-1)}`);
    expect(notes.length).toBe(3);
    expect(r.host.playing()).toBe(false);
    // Arming was left to the page: the take kept the layer armed and never disarmed it with the mic on.
    expect(r.host.arms.slice(armsBefore).some(([, on]) => !on)).toBe(false);
    expect(r.host.armed()).toBe(0);
  });

  it('a hold of one short staccato note is kept and placed when no keys were played', async () => {
    const r = await rig();
    // Play first, so the hold starts on a running transport (no count-in).
    r.host.seek(0, 0);
    r.host.play();
    r.host.feed(silence(0.1), () => r.capture.poll());
    r.capture.start();
    expect(r.capture.holding).toBe(true);
    const x = [silence(0.05), sung(262, 0.3), silence(0.05)];
    for (const s of x) r.host.feed(s, () => r.capture.poll());
    const frames = r.host.readFrames(r.host.framesTotal() - 40, 40);
    expect(heardVoice(frames)).toBe(false); // the old rule dropped this take
    expect(hasMicActivity(frames)).toBe(true);
    await r.capture.end();
    expect(r.failed).toEqual([]);
    console.log(`short note: ${melodyNotes(r).length} notes; ${r.said.at(-1)}`);
    expect(melodyNotes(r).length).toBe(1);
  });

  it('message mode: waits for the tail, and places a take whose transport never reported a position', async () => {
    const doc = newProject('free');
    doc.sections[0] = { ...doc.sections[0], feel: 'free', seconds: 8 };
    const r = await rig({ mode: 'message', doc });
    r.host.metersFrozen = true; // meters stopped arriving before Play: a.mark is never taken
    r.capture.start();
    expect(r.capture.holding).toBe(true);
    const f0 = r.capture.originFrame()!;
    for (const s of [silence(0.1), sung(220, 0.6), silence(0.1), sung(294, 0.65)]) r.host.feed(s, () => r.capture.poll());
    // The last chunk (up to 100 ms) is still in the worklet when the key is let go; it lands later.
    const produced = r.host.produced();
    expect(r.host.framesTotal()).toBeLessThan(produced);
    setTimeout(() => r.host.ship(), 40);
    await r.capture.end();
    expect(r.failed).toEqual([]);
    expect(r.said.some((s) => s.includes('did not report'))).toBe(false);
    const notes = melodyNotes(r);
    console.log(`message mode: ${notes.length} notes; ${r.said.at(-1)}`);
    expect(notes.length).toBe(2);
    const clip = r.store.doc.sections[0].clips[r.store.doc.layers[0].id] as MelodyClip;
    const take = r.store.doc.takes[clip.take!];
    expect(take.frameCount).toBe(produced - f0);
  });

  it('Record with the mic off says so, and records keys only', async () => {
    const r = await rig();
    r.capture.disableMic();
    r.capture.toggleRecord();
    expect(r.capture.latched).toBe(true);
    expect(r.said.at(-1)).toMatch(/MIC is off/);
    r.capture.toggleRecord(); // stop during the count-in
    expect(r.capture.latched).toBe(false);
    expect(r.said.at(-1)).toMatch(/count-in/);
  });
});
