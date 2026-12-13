import { afterAll, describe, expect, it } from 'vitest';
import { newProject } from '../project/commands';
import type { ChangeReceipt, StagedPlan, WormMessage } from './types';
import type { Layer, MelodyClip, Project } from '../project/types';
import { searchManual } from './manual';
import {
  auditionPhrase, formatDiagnostics, formatOfflineHelp, formatReceiptLines, formatVoiceDelta, highlightTargetOf, keyStateOf,
  nextAbPreviewDoc, outHealthOf, phraseLengthMs, receiptStatus, redactKeys, shortName, snippetOf, startersFor, toolBadgeLabel,
  trimHistory, voicesOfLayer,
} from './ui';

const OPENAI = 'https://api.openai.com/v1';

describe('keyStateOf', () => {
  it('names the four access states', () => {
    expect(keyStateOf({ apiKey: '', persistKey: false, baseUrl: OPENAI })).toBe('offline');
    expect(keyStateOf({ apiKey: 'sk-abc123456', persistKey: false, baseUrl: OPENAI })).toBe('session');
    expect(keyStateOf({ apiKey: 'sk-abc123456', persistKey: true, baseUrl: OPENAI })).toBe('saved');
    expect(keyStateOf({ apiKey: '', persistKey: false, baseUrl: 'http://localhost:11434/v1' })).toBe('proxy');
  });
  it('treats a trailing slash on the default endpoint as the default', () => {
    expect(keyStateOf({ apiKey: '', persistKey: false, baseUrl: `${OPENAI}/` })).toBe('offline');
  });
  it('is a proxy whenever the endpoint is not OpenAI, key or not', () => {
    expect(keyStateOf({ apiKey: 'k', persistKey: true, baseUrl: 'http://localhost:1234/v1' })).toBe('proxy');
  });
});

describe('formatDiagnostics', () => {
  it('reads like the wireframe strip', () => {
    const d = formatDiagnostics({ layerIndex: 0, layerName: 'Melody', out: 'ok', voices: 8, keyState: 'session' });
    expect(d.text).toBe('L1 Melody · OUT ✓ · 8 VOX · KEY: SESSION ●');
    expect(d.outOk).toBe(true);
    expect(d.keyTone).toBe('cyan');
  });
  it('flags a silent layer with "!" and a text reason, never colour alone', () => {
    const none = formatDiagnostics({ layerIndex: 1, layerName: 'Beat', out: 'none', voices: 4, keyState: 'saved' });
    expect(none.out).toBe('! NO OUT');
    expect(none.outOk).toBe(false);
    expect(none.key).toBe('KEY: SAVED ●');
    expect(formatDiagnostics({ layerIndex: 1, layerName: 'Beat', out: 'muted', voices: 4, keyState: 'saved' }).out).toBe('! MUTED');
  });
  it('shows the staged voice budget as before → after', () => {
    const d = formatDiagnostics({ layerIndex: 0, layerName: 'Melody', out: 'ok', voices: 8, voicesAfter: 7, keyState: 'proxy' });
    expect(d.vox).toBe('8 → 7 VOX');
    expect(d.key).toBe('PROXY ●');
    expect(formatDiagnostics({ layerIndex: 0, layerName: 'M', out: 'ok', voices: 8, voicesAfter: 8, keyState: 'proxy' }).vox).toBe('8 VOX');
  });
  it('shows the offline manual state with a hollow dot', () => {
    const d = formatDiagnostics({ layerIndex: 2, layerName: '', out: 'ok', voices: 8, keyState: 'offline' });
    expect(d.key).toBe('OFFLINE MANUAL ○');
    expect(d.keyTone).toBe('dim');
    expect(d.layer).toBe('L3');
  });
  it('shortens and cleans user-authored layer names', () => {
    expect(shortName('A very long layer name indeed', 14)).toBe('A very long l…');
    expect(shortName('Bad\nname\u0007 here')).toBe('Bad name here');
    expect(formatDiagnostics({ layerIndex: 0, layerName: 'x\ny', out: 'ok', voices: 1, keyState: 'offline' }).layer).toBe('L1 x y');
  });
});

describe('outHealthOf / voicesOfLayer', () => {
  const doc = newProject('ui test');
  const melody = doc.layers[0];
  const beat = doc.layers[1];

  it('a classic layer is audible', () => {
    expect(outHealthOf(melody)).toBe('ok');
    expect(outHealthOf(beat)).toBe('ok');
  });
  it('a muted layer reads MUTED', () => {
    expect(outHealthOf({ ...melody, mute: true })).toBe('muted');
  });
  it('a layer whose voice output is empty reads none', () => {
    const silent: Layer = {
      ...melody,
      patch: { ...melody.patch, layerSources: [], voices: melody.patch.voices.map((v) => ({ ...v, out: [] })) },
    };
    expect(outHealthOf(silent)).toBe('none');
  });
  it('no layer at all is none', () => {
    expect(outHealthOf(undefined)).toBe('none');
    expect(voicesOfLayer(undefined)).toBe(0);
  });
  it('counts voices and caches per patch', () => {
    const v = voicesOfLayer(melody);
    expect(v).toBeGreaterThan(0);
    expect(voicesOfLayer(melody)).toBe(v);
  });
});

describe('receipts', () => {
  const ops = ['Set filter1.cutoff to 480 Hz', 'Add route voice.hum → filter1.cutoff'];

  it('STAGED shows the status, the voice budget delta and every op line', () => {
    const r = formatReceiptLines({ status: 'staged', summary: 'Patch intensity', ops, voice: { before: 8, after: 7 } });
    expect(r.badge).toBe('◐ STAGED');
    expect(r.voice).toBe('8 → 7 VOX ▼');
    expect(r.ops).toEqual(['+ Set filter1.cutoff to 480 Hz', '+ Add route voice.hum → filter1.cutoff']);
    expect(r.lines).toEqual(['◐ STAGED · Patch intensity', 'VOX 8 → 7 VOX ▼', ...r.ops]);
  });
  it('COMMITTED and UNDONE read differently without colour', () => {
    expect(formatReceiptLines({ status: 'committed', summary: 's', ops }).badge).toBe('● COMMITTED');
    expect(formatReceiptLines({ status: 'undone', summary: 's', ops }).badge).toBe('↶ UNDONE');
    expect(formatReceiptLines({ status: 'stale', summary: 's', ops }).badge).toBe('! STALE');
    expect(formatReceiptLines({ status: 'discarded', summary: 's', ops }).badge).toBe('! DISCARDED');
  });
  it('voice deltas: down, up, unchanged', () => {
    expect(formatVoiceDelta({ before: 8, after: 7 })).toBe('8 → 7 VOX ▼');
    expect(formatVoiceDelta({ before: 6, after: 8 })).toBe('6 → 8 VOX ▲');
    expect(formatVoiceDelta({ before: 8, after: 8 })).toBe('8 VOX · unchanged');
  });
  it('omits the voice line when unknown and names an empty summary', () => {
    const r = formatReceiptLines({ status: 'committed', summary: '  ', ops: [] });
    expect(r.voice).toBeNull();
    expect(r.title).toBe('no changes');
    expect(r.lines).toEqual(['● COMMITTED · no changes']);
  });
  it('caps long op lists with a "+ N more" line', () => {
    const many = Array.from({ length: 35 }, (_, i) => `op ${i}`);
    const r = formatReceiptLines({ status: 'staged', summary: 'big', ops: many }, 30);
    expect(r.ops).toHaveLength(31);
    expect(r.ops[30]).toBe('+ 5 more');
  });

  const plan = {} as StagedPlan;
  const receipt = (undone: boolean) => ({ undone }) as ChangeReceipt;
  it('derives the revision status', () => {
    expect(receiptStatus({ plan, receipt: null, active: true, stale: false })).toBe('staged');
    expect(receiptStatus({ plan, receipt: null, active: true, stale: true })).toBe('stale');
    expect(receiptStatus({ plan, receipt: null, active: false, stale: false })).toBe('discarded');
    expect(receiptStatus({ plan: null, receipt: null, active: false, stale: false })).toBe('discarded');
    expect(receiptStatus({ plan, receipt: receipt(false), active: false, stale: false })).toBe('committed');
    expect(receiptStatus({ plan, receipt: receipt(true), active: false, stale: false })).toBe('undone');
    // A receipt wins over a stale flag: it is already in the project.
    expect(receiptStatus({ plan, receipt: receipt(false), active: true, stale: true })).toBe('committed');
  });
});

describe('formatOfflineHelp', () => {
  it('turns real manual hits into a short readout', () => {
    const hits = searchManual('filter cutoff', 5);
    expect(hits.length).toBeGreaterThan(0);
    const help = formatOfflineHelp('filter cutoff', hits);
    expect(help.items.length).toBeGreaterThan(0);
    expect(help.items.length).toBeLessThanOrEqual(3);
    expect(help.heading).toMatch(/^OFFLINE MANUAL · \d MATCH(ES)? FOR "filter cutoff"$/);
    for (const it of help.items) {
      expect(it.title).not.toBe('');
      expect(it.snippet.length).toBeLessThanOrEqual(201);
      expect(it.snippet).not.toMatch(/\n/);
    }
    expect(help.footer).toContain('OpenAI key');
  });
  it('says so when nothing matches, and when the query is empty', () => {
    const none = formatOfflineHelp('zzqxv', []);
    expect(none.items).toEqual([]);
    expect(none.heading).toBe('OFFLINE MANUAL · NO MATCH FOR "zzqxv"');
    expect(none.footer).toContain('Try');
    expect(formatOfflineHelp('', []).heading).toBe('OFFLINE MANUAL · TYPE A QUESTION');
  });
  it('respects the item limit and singular wording', () => {
    const hit = (n: number) => ({ id: `h${n}`, title: `T${n}`, text: `Text ${n}.` });
    expect(formatOfflineHelp('q', [hit(1), hit(2), hit(3), hit(4)], 2).items).toHaveLength(2);
    expect(formatOfflineHelp('q', [hit(1)]).heading).toBe('OFFLINE MANUAL · 1 MATCH FOR "q"');
  });
  it('cuts a long passage at a sentence or word boundary', () => {
    const long = `${'Sentence one is here. '.repeat(3)}${'word '.repeat(80)}`;
    const s = snippetOf(long, 100);
    expect(s.length).toBeLessThanOrEqual(101);
    expect(s.endsWith('.') || s.endsWith('…')).toBe(true);
    expect(snippetOf('short text', 100)).toBe('short text');
  });
});

describe('nextAbPreviewDoc', () => {
  const base = newProject('base');
  const work = newProject('work');
  const plan = { baseDoc: base, workingDoc: work };

  it('needs a plan', () => {
    expect(nextAbPreviewDoc(null, null)).toBeNull();
  });
  it('goes to B first, then toggles A/B/A', () => {
    const first = nextAbPreviewDoc(plan, null)!;
    expect(first.side).toBe('B');
    expect(first.doc).toBe(work);
    const second = nextAbPreviewDoc(plan, first.side)!;
    expect(second.side).toBe('A');
    expect(second.doc).toBe(base);
    expect(nextAbPreviewDoc(plan, second.side)!.side).toBe('B');
  });
  it('labels each side in words', () => {
    expect(nextAbPreviewDoc(plan, null)!.label).toBe('B · STAGED PLAN');
    expect(nextAbPreviewDoc(plan, 'B')!.label).toBe('A · CURRENT PROJECT');
  });
});

describe('trimHistory', () => {
  const turn = (i: number): WormMessage[] => [
    { role: 'user', content: `q${i}` },
    { role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'inspect_layer', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: `c${i}`, content: 'ok' },
    { role: 'assistant', content: `a${i}` },
  ];
  it('leaves a short history alone', () => {
    const m = [...turn(1), ...turn(2)];
    expect(trimHistory(m, 60)).toEqual(m);
  });
  it('drops whole turns from the front and never starts mid-turn', () => {
    const m = [...turn(1), ...turn(2), ...turn(3)];
    const t = trimHistory(m, 9);
    expect(t).toEqual([...turn(2), ...turn(3)]);
    expect(t[0].role).toBe('user');
  });
  it('keeps one oversized turn rather than orphaning its tool messages', () => {
    const t = trimHistory(turn(1), 2);
    expect(t).toHaveLength(4);
  });
});

describe('redactKeys', () => {
  it('hides anything shaped like an OpenAI key', () => {
    expect(redactKeys('bad key sk-proj_ABCdef123456 rejected')).toBe('bad key sk-… rejected');
    expect(redactKeys('no secrets here')).toBe('no secrets here');
  });
});

describe('highlight targets and tool badges', () => {
  it('reads the control a tool call pointed at', () => {
    expect(highlightTargetOf('set_params', { values: { 'filter1.cutoff': { real: 1200 }, 'env1.attack': 0.1 } })).toBe('filter1.cutoff');
    expect(highlightTargetOf('ui_control', { action: 'highlight', target: { key: 'macro2' } })).toBe('macro2');
    expect(highlightTargetOf('ui_control', { action: 'highlight', target: { control: 'listen' } })).toBe('listen');
    expect(highlightTargetOf('set_macros', { macros: { 0: 0.5 } })).toBe('macro1');
    expect(highlightTargetOf('set_macros', { macros: { bright: 0.5 } })).toBe('bright');
    expect(highlightTargetOf('edit_voice_modules', { action: 'add', id: 'osc2' })).toBe('osc2');
  });
  it('ignores read tools, junk and unusable values', () => {
    expect(highlightTargetOf('search_manual', { query: 'filter' })).toBeNull();
    expect(highlightTargetOf('list_presets', {})).toBeNull();
    expect(highlightTargetOf('set_params', 'not json')).toBeNull();
    expect(highlightTargetOf('set_params', { values: { 'bad key with spaces': 1 } })).toBeNull();
    expect(highlightTargetOf('ui_control', { action: 'side', side: 'patch' })).toBeNull();
    expect(highlightTargetOf('inspect_layer', [])).toBeNull();
  });
  it('labels a trace badge compactly', () => {
    expect(toolBadgeLabel('set_params', { values: { 'filter1.cutoff': 0.5 } })).toBe('set_params filter1.cutoff');
    expect(toolBadgeLabel('inspect_layer', {})).toBe('inspect_layer');
    expect(toolBadgeLabel('edit_voice_modules', { id: 'a_really_really_long_module_identifier' }).length).toBeLessThanOrEqual(30);
  });
});

describe('auditionPhrase', () => {
  const base = newProject('phrase');
  const melody = base.layers[0];
  const beat = base.layers[1];
  const withClip = (clip: MelodyClip, feel: 'grid' | 'free' = 'grid'): Project => ({
    ...base,
    sections: base.sections.map((s, i) => (i === 0 ? { ...s, feel, bpm: 120, clips: { ...s.clips, [melody.id]: clip } } : s)),
  });

  it('plays a small arpeggio on an empty melody layer', () => {
    const p = auditionPhrase(base, base.sections[0].id, melody);
    expect(p.map((n) => n.cents)).toEqual([4800, 5200, 5500, 6000]);
    expect(phraseLengthMs(p)).toBe(3 * 300 + 280);
  });
  it('plays four hits on a beat layer', () => {
    const p = auditionPhrase(base, base.sections[0].id, beat);
    expect(p).toHaveLength(4);
    expect(p.every((n) => n.cents === 4800)).toBe(true);
  });
  it('uses the layer\'s own first notes, in ms from the first note', () => {
    const clip = {
      kind: 'melody', warp: [],
      notes: [
        { id: 'b', t: 1920, dur: 480, cents: 5200, hard: 0, vel: 0.5 },
        { id: 'a', t: 960, dur: 480, cents: 4800, hard: 0 },
      ],
    } as unknown as MelodyClip;
    const p = auditionPhrase(withClip(clip), base.sections[0].id, melody);
    expect(p).toHaveLength(2);
    expect(p[0]).toMatchObject({ cents: 4800, startMs: 0, durMs: 250 });
    expect(p[1]).toMatchObject({ cents: 5200, startMs: 500, durMs: 250, vel: 0.5 });
  });
  it('reads free sections in seconds and keeps durations sane', () => {
    const clip = {
      kind: 'melody', warp: [],
      notes: [{ id: 'a', t: 1, dur: 30, cents: 4800, hard: 0, vel: 1 }, { id: 'b', t: 3, dur: 0.001, cents: 5000, hard: 0, vel: 1 }],
    } as unknown as MelodyClip;
    const p = auditionPhrase(withClip(clip, 'free'), base.sections[0].id, melody);
    expect(p[0]).toMatchObject({ startMs: 0, durMs: 1500 });
    expect(p[1]).toMatchObject({ startMs: 2000, durMs: 80 });
  });
  it('stops at notes more than four seconds into the phrase', () => {
    const clip = {
      kind: 'melody', warp: [],
      notes: [{ id: 'a', t: 0, dur: 480, cents: 4800, hard: 0, vel: 1 }, { id: 'b', t: 9600, dur: 480, cents: 5000, hard: 0, vel: 1 }],
    } as unknown as MelodyClip;
    expect(auditionPhrase(withClip(clip), base.sections[0].id, melody)).toHaveLength(1);
  });
});

describe('startersFor', () => {
  it('offers the three design / explain commands when a key or proxy is set', () => {
    for (const ks of ['session', 'saved', 'proxy'] as const) {
      const s = startersFor(ks);
      expect(s.map((x) => x.label)).toEqual([
        'Patch vocal intensity → filter cutoff', 'Build a 2-osc FM bass', 'Explain current patch',
      ]);
      expect(s.map((x) => x.mode)).toEqual(['design', 'design', 'ask']);
    }
  });
  it('offers manual questions offline, each of which finds an answer', () => {
    const s = startersFor('offline');
    expect(s.length).toBeGreaterThan(0);
    for (const x of s) {
      expect(x.mode).toBe('ask');
      expect(searchManual(x.prompt, 3).length).toBeGreaterThan(0);
    }
  });
});

// ---- the panel itself, on a tiny stand-in DOM (Fix Batch A: cold-engine HEAR and A/B, ending the
// preview from outside, project swaps, and UNDO after Redo)

class FakeText {
  parent: FakeEl | null = null;
  constructor(public data: string) {}
  get textContent(): string { return this.data; }
  set textContent(v: string) { this.data = v; }
  remove(): void { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
}
class FakeEl {
  parent: FakeEl | null = null;
  children: (FakeEl | FakeText)[] = [];
  className = ''; id = ''; type = ''; value = ''; title = ''; hidden = false; checked = false; disabled = false;
  scrollTop = 0; scrollHeight = 0;
  private attrs = new Map<string, string>();
  private listeners = new Map<string, ((e: unknown) => void)[]>();
  readonly classList = {
    toggle: (c: string, on?: boolean) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      const want = on ?? !set.has(c);
      if (want) set.add(c); else set.delete(c);
      this.className = [...set].join(' ');
      return want;
    },
    add: (c: string) => { this.classList.toggle(c, true); },
    remove: (c: string) => { this.classList.toggle(c, false); },
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  };
  constructor(readonly tagName: string) {}
  get textContent(): string { return this.children.map((c) => c.textContent).join(''); }
  set textContent(v: string) { this.replaceChildren(); if (v) this.append(v); }
  setAttribute(k: string, v: string): void { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); if (k === 'type') this.type = String(v); }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string): void { this.attrs.delete(k); }
  private adopt(n: FakeEl | FakeText | string): FakeEl | FakeText {
    const x = typeof n === 'string' ? new FakeText(n) : n;
    x.remove();
    x.parent = this;
    return x;
  }
  append(...ns: (FakeEl | FakeText | string)[]): void { for (const n of ns) this.children.push(this.adopt(n)); }
  replaceChildren(...ns: (FakeEl | FakeText | string)[]): void { for (const c of this.children) c.parent = null; this.children = []; this.append(...ns); }
  private insert(offset: number, ns: (FakeEl | FakeText | string)[]): void {
    const p = this.parent;
    if (!p) return;
    const xs = ns.map((n) => p.adopt(n));
    p.children.splice(p.children.indexOf(this) + offset, 0, ...xs);
  }
  before(...ns: (FakeEl | FakeText | string)[]): void { this.insert(0, ns); }
  after(...ns: (FakeEl | FakeText | string)[]): void { this.insert(1, ns); }
  remove(): void { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  addEventListener(t: string, f: (e: unknown) => void): void { this.listeners.set(t, [...(this.listeners.get(t) ?? []), f]); }
  removeEventListener(t: string, f: (e: unknown) => void): void { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((g) => g !== f)); }
  focus(): void { fakeDoc.activeElement = this; }
  blur(): void { if (fakeDoc.activeElement === this) fakeDoc.activeElement = null; }
  querySelector(): null { return null; }
  click(): void { if (!this.disabled) for (const f of this.listeners.get('click') ?? []) f({ type: 'click', preventDefault() {}, stopPropagation() {} }); }
  /** Every element below, depth first. */
  all(): FakeEl[] { return this.children.flatMap((c) => (c instanceof FakeEl ? [c, ...c.all()] : [])); }
}
const fakeDoc = {
  activeElement: null as FakeEl | null,
  head: new FakeEl('head'),
  createElement: (t: string) => new FakeEl(t),
  createTextNode: (t: string) => new FakeText(t),
};

describe('WormPanel (stand-in DOM)', () => {
  const hadDocument = 'document' in globalThis;
  afterAll(() => { if (!hadDocument) delete (globalThis as { document?: unknown }).document; });
  type Deferred = { promise: Promise<void>; resolve: () => void };
  const deferred = (): Deferred => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  async function rig(mode: 'design' | 'direct' = 'design') {
    (globalThis as { document?: unknown }).document = fakeDoc;
    const { Store } = await import('../project/store');
    const { WormClient } = await import('./client');
    const { WormPanel } = await import('./ui');
    const store = new Store(newProject('Panel'));
    const app = { store, get doc() { return store.doc; }, refreshAll() {} };
    const sse = (events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200 });
    const args = JSON.stringify({ values: { 'filter1.res': 0.8 } });
    const fetchMock = async (_u: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { messages: { role: string }[] };
      return body.messages.at(-1)?.role === 'tool'
        ? sse([{ choices: [{ delta: { content: 'Brighter.' }, finish_reason: 'stop' }] }])
        : sse([{ choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'set_params', arguments: args } }] }, finish_reason: 'tool_calls' }] }]);
    };
    const client = new WormClient({ fetch: fetchMock as unknown as typeof fetch, storage: null, settings: { apiKey: 'sk-test-123456', autoAudition: false } });
    const previews: (Project | null)[] = [];
    let gate: Deferred | null = null;
    const auditions: { layerId: string; notes: unknown[]; staged: boolean; doc?: Project }[] = [];
    const container = new FakeEl('div');
    const panel = new WormPanel(container as unknown as HTMLElement, {
      app: app as never,
      getUiState: () => ({ sectionId: store.doc.sections[0].id, layerId: store.doc.layers[0].id, editStateId: store.doc.layers[0].states[0].id, activeSides: ['main'], listening: false, armed: false }),
      sessionHook: { auditionNotes: (req) => { auditions.push(req); } },
      onStatus: () => {},
      onClose: () => {},
      onPreviewStaged: (doc) => { previews.push(doc); return doc && gate ? gate.promise : undefined; },
      client,
    });
    const p = panel as unknown as { mode: string; plan: StagedPlan | null; previewing: boolean; receipt: ChangeReceipt | null; submit(t: string): Promise<void>; hear(): Promise<void>; toggleAb(): Promise<void>; undoBtn: FakeEl };
    p.mode = mode;
    await p.submit('brighter');
    return { store, panel, p, previews, auditions, setGate: (d: Deferred | null) => { gate = d; } };
  }

  it('HEAR waits for the engine to hold the staged plan, then plays that document', async () => {
    const { p, previews, auditions, setGate } = await rig();
    expect(p.plan).not.toBeNull();
    const d = deferred();
    setGate(d);
    const heard = p.hear();
    await flush();
    // The engine is still waking: the staged doc is on its way, and nothing has played yet.
    expect(previews).toEqual([p.plan!.workingDoc]);
    expect(auditions).toHaveLength(0);
    d.resolve();
    await heard;
    expect(auditions).toHaveLength(1);
    expect(auditions[0]).toMatchObject({ staged: true });
    expect(auditions[0].doc).toBe(p.plan!.workingDoc);
  });

  it('A/B waits too, and a preview ended while waiting never plays', async () => {
    const { panel, p, previews, auditions, setGate } = await rig();
    const d = deferred();
    setGate(d);
    const ab = p.toggleAb();
    await flush();
    expect(auditions).toHaveLength(0);
    panel.endPreview();
    expect(previews.at(-1)).toBeNull();
    expect(p.previewing).toBe(false);
    d.resolve();
    await ab;
    expect(auditions).toHaveLength(0);
  });

  it('endPreview puts the project back at once (the Worm closing, PANIC)', async () => {
    const { panel, p, previews } = await rig();
    await p.hear();
    expect(p.previewing).toBe(true);
    panel.endPreview();
    expect(p.previewing).toBe(false);
    expect(previews.at(-1)).toBeNull();
    // Nothing to end: no extra engine sync.
    const n = previews.length;
    panel.endPreview();
    expect(previews).toHaveLength(n);
  });

  it('resetForProjectSwap drops the staged plan, the preview and the receipt', async () => {
    const { panel, p, previews } = await rig();
    await p.hear();
    panel.resetForProjectSwap();
    expect(p.plan).toBeNull();
    expect(p.previewing).toBe(false);
    expect(p.receipt).toBeNull();
    expect(previews.at(-1)).toBeNull();
    expect(panel.isBusy()).toBe(false);
  });

  it('UNDO comes back after Ctrl+Z then Redo (the receipt is read from the history)', async () => {
    const { store, panel, p } = await rig('direct');
    expect(p.receipt).not.toBeNull();
    expect(p.undoBtn.disabled).toBe(false);
    store.undo();
    panel.render();
    expect(p.undoBtn.disabled).toBe(true);
    store.redo();
    panel.render();
    expect(p.undoBtn.disabled).toBe(false);
    p.undoBtn.click();
    expect(store.history.canUndo).toBe(false);
    expect(p.receipt!.undone).toBe(true);
    store.redo();
    panel.render();
    expect(p.undoBtn.disabled).toBe(false);
    expect(p.receipt!.undone).toBe(false);
  });
});
