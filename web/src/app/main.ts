// The Earworm app: one transport, one undo history, and one page from capture to the morph lane.
// Milestone and gate pages stay linked from Tests. This file is the shell; the document still changes only through commands.

import { decodeBytes, decodeFile, loadSources, MAX_SOURCE_S, trimAndCap, type SavedSource } from '../influence/audio';
import { stateVocab, vocabIndices } from '../synth/classic';
import { inputAt, layoutOf } from '../synth/patch';
import { download, encodeWav } from '../common/wav';
import { KlontHost, wantsFallback } from '../m1/klont-host';
import { OfflineRenderer } from '../m1/offline';
import {
  LAYER_DEPTH_BREATH, LAYER_DEPTH_HARD, LAYER_DEPTH_LOUD, LAYER_DEPTH_MOUTH, LAYER_DEPTH_OPEN, LAYER_FOLLOW,
  LAYER_INFLUENCE_AMOUNT, LAYER_INFLUENCE_MASK, LAYER_LEVEL, LAYER_PAN, LIVE_KIT_BRIGHT, LIVE_KIT_LOW, LIVE_KIT_NOISE, LIVE_KIT_TAUGHT,
  M_LAYER_VOICES, M_MACRO_LIVE, M_METRO_BEAT, M_PLAYING, M_SECTION, M_SECTION_POS, SET_INFLUENCE,
  TUNE_OCTAVE, TUNE_REF_CENTS, TUNE_ROOT, TUNE_SCALE, TUNE_SLIDES, TUNE_SNAP, TUNE_SPEED, TUNE_VIBRATO,
} from '../m1/protocol';
import { SCALES } from '../host/protocol';
import { snapChoices, stateColor } from '../m3/geometry';
import { metersOf, playedBar, sectionLabel, writtenAt } from '../project/meter';
import { lockTag, MeterRow } from './meter-ui';
import { Analysis, teach, type Hit as AnalysisHit } from '../m2/analysis';
import { SLOT_NAMES } from '../m2/sounds';
import { meanLive } from '../m2/take';
import { $, App } from '../m3/app';
import { holdButton, MicClip, typingIn } from '../m3/hold';
import { grainFor as grainRegion, layerUsesStates } from '../m3/influence';
import { readoutOf } from '../m3/readout';
import { measureRoundTrip } from '../m3/roundtrip';
import { Session } from '../m3/session';
import { liveMatch, type LiveMatch, type Match } from '../m4/match';
import { commands, newId } from '../project/commands';
import { Compiler, sectionUnitsPerSec } from '../project/compile';
import { ANCHOR_HARD, ANCHOR_LEN, flexAudio, quantizeFlex } from '../project/flex';
import { cleanupPlan, unusedRefs } from '../project/cleanup';
import { exportProject, importProject } from '../project/archive';
import { historyResets } from '../project/migrate';

/** Said once when a project opens upgraded past a schema whose undo steps could not come along. */
const UPGRADED = 'This project was saved by an earlier version and has been upgraded. Its undo history starts fresh.';
import { applyOps } from '../project/patch';
import { ProjectDb, flushOnHide, idbKv, memoryKv, storageEstimate, type Kv } from '../project/persist';
import { MACRO_NAMES, N_MACROS, P } from '../gen/params';
import { MAX_STATES, PPQ, defaultMetro, type GestureDepth, type HitShape, type Influence, type Layer, type Metro, type MorphShape, type Project, type Tune as TuneFields, type Clip, type Flex } from '../project/types';
import { GlTimeline } from './gl-timeline';
import { startLogo } from './logo';
import { AppCapture } from './capture';
import { DEMOS, demoById } from './demos';
import { cellView, playRow, positionLabel, rowCount, rowStart, STEPS_PER_BEAT } from './pattern';
import { TutorialRunner } from './tutorial';
import { LESSONS, type Advance, type Lesson } from './tutorials';
import { KlontGlyph } from './klont-glyph';
import { recordFromFrame } from './live-ribbon';
import { songIsEmpty, songSeconds, uploadsToSong } from './mix';
import { tuneFromTake } from './tune';
import { factoryPresets, parsePreset, presetFileName, presetFromLayer, presetMatches, presetText, type PresetFile } from '../presets/presets';
import { Ribbon } from '../live/ribbon';
import { keyLabel, SynthPanel } from './synth-ui';
import { PerformPanel } from './perform';
import { placeBubbles } from './help';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SHAPE: HitShape = { attack: 0.004, burst: 0.4, cents: null, bend: 0, hold: 0.05, vowel: 0.4, tone: 0.6, endStop: 0, endClick: 0 };
const ASPECTS: { label: string; bit: number }[] = [
  { label: 'Tone', bit: 1 }, { label: 'Shape', bit: 2 }, { label: 'Motion', bit: 4 }, { label: 'Grit', bit: 8 }, { label: 'Space', bit: 16 },
];

const btn = (id: string) => $<HTMLButtonElement>(id);
const num = (id: string) => $<HTMLInputElement>(id);

/** Pan as a letter plus a number, so the slider is not the only cue. */
function panLabel(pan: number): string {
  if (Math.abs(pan) < 0.05) return 'C';
  return pan < 0 ? `L ${Math.round(-pan * 100)}` : `R ${Math.round(pan * 100)}`;
}

async function main(): Promise<void> {
  let kv: Kv;
  let storageNote = '';
  try { kv = await idbKv(); } catch { kv = memoryKv(); storageNote = 'This browser will not keep the project after the tab closes.'; }
  const db = new ProjectDb(kv);
  const session = new Session(kv, db);
  const app = new App(session);
  // Presets (stage S3): the factory ones, then the user's own from the settings store.
  const factory = factoryPresets();
  let userPresets: PresetFile[] = [];
  try {
    const saved = (await kv.get('settings', 'presets')) as unknown[] | undefined;
    userPresets = (saved ?? []).flatMap((x) => { try { return [parsePreset(x)]; } catch { return []; } });
  } catch { userPresets = []; }
  const keepPresets = async () => {
    try { await kv.put('settings', 'presets', userPresets); } catch (e) { app.fail(`The preset could not be saved: ${e instanceof Error ? e.message : String(e)}`); }
  };
  app.stopFlushOnHide = flushOnHide(db);
  if (storageNote) app.fail(storageNote);
  const tutorial = new TutorialRunner();
  const capture = new AppCapture(app, (s) => { $('capStatus').textContent = s; offerNext(s); paintStart(); }, () => tutorial.event('capture') && paintTour());
  const timeline = new GlTimeline(app, () => acted('timeline'));
  const glyphCanvas = document.getElementById('klont');
  const ribbonCanvas = document.getElementById('ribbon');
  const glyph = glyphCanvas instanceof HTMLCanvasElement ? new KlontGlyph(glyphCanvas) : null;
  const ribbon = ribbonCanvas instanceof HTMLCanvasElement ? new Ribbon(ribbonCanvas, 8, 36) : null;
  const ribbonFrames: Float32Array[] = [];
  /** The ribbon's colors, read from the theme's tokens (style.css). */
  const themeColors = () => {
    const css = getComputedStyle(document.documentElement);
    const v = (k: string, d: string) => css.getPropertyValue(k).trim() || d;
    return { fg: v('--text', '#e7eef6'), muted: v('--dim', '#b4c4d4'), line: v('--line', '#3d5166'), accent: v('--accent', '#f0b429') };
  };
  let ribbonColors = themeColors();
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let bands: 16 | 24 = 16;
  let liveTarget: ArrayLike<number> | null = null;
  let liveProvisional = false;
  let savedList: SavedSource[] = [];
  let sourceNode: AudioBufferSourceNode | null = null;
  const taughtHits: AnalysisHit[][] = [[], [], [], []];
  startLogo($('logo'), () => capture.holding);
  let cursor = { row: 0, col: 0 };
  const HINTS_KEY = 'earworm.hints';
  function loadHints(): Set<string> {
    try {
      const raw = localStorage.getItem(HINTS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return new Set(parsed.filter((x): x is string => typeof x === 'string'));
      }
    } catch { /* storage off */ }
    return new Set();
  }
  const seenHints = loadHints();
  function markHintSeen(name: string): void {
    if (seenHints.has(name)) return;
    seenHints.add(name);
    try { localStorage.setItem(HINTS_KEY, JSON.stringify([...seenHints])); } catch { /* storage off */ }
  }
  let gridHinted = seenHints.has('grid');
  let listening: { layerId: string; clip: MicClip; live: LiveMatch } | null = null;

  /** Slider readouts: each paints its slider's value beside it, on input and after every render. */
  const readouts: (() => void)[] = [];
  function readout(input: HTMLInputElement, fmt: (v: number) => string, out: HTMLOutputElement = document.createElement('output')): HTMLOutputElement {
    const paint = () => {
      const text = fmt(Number(input.value));
      out.textContent = text;
      input.setAttribute('aria-valuetext', text);
    };
    input.addEventListener('input', paint);
    readouts.push(paint);
    paint();
    return out;
  }
  const pct = (v: number) => `${Math.round(v)}%`;
  const announce = (msg: string) => {
    const live = $('tlLive');
    live.textContent = '';
    requestAnimationFrame(() => { live.textContent = msg; });
  };

  const section = () => app.doc.sections.find((s) => s.id === app.ui.sectionId) ?? app.doc.sections[0];
  const layer = () => app.doc.layers.find((l) => l.id === app.ui.layerId) ?? app.doc.layers[0];

  /** The section the transport is in while playing, else the selected one. */
  function playingSection(doc: Project) {
    const m = app.readMeters();
    return (m && m[M_PLAYING] === 1 ? doc.sections[Math.round(m[M_SECTION])] : undefined) ?? section();
  }
  /** The bar the click last heard: Meter 1's bar as the playing section plays it. */
  let metroBar = -1;
  /** The click: its settings, and the bar it accents as Meter 1 plays `sec` (docs/meter.md
   *  "The click"). The engine counts bars from each section's start; a pattern that changes the
   *  bar's length is sent when its section starts playing. */
  function pushMetro(doc: Project, sec = playingSection(doc)): void {
    const host = app.host;
    if (!host) return;
    const m = doc.metro ?? defaultMetro(doc.layers.find((l) => l.kind === 'beat')?.id ?? '');
    const i = Math.max(0, doc.layers.findIndex((l) => l.id === m.layerId));
    metroBar = playedBar(doc, sec);
    host.setMetro(m.on, m.level, m.voice, i, m.slot, metroBar);
  }

  function acted(kind: Advance): void {
    if (tutorial.event(kind)) paintTour();
  }
  const synth = new SynthPanel(app, () => layer(), (k) => acted(k), {
    patch: $('soundPatch'), mod: $('soundMod'), pick: $<HTMLSelectElement>('modPick'), pickBox: $('modPickBox'),
    views: [...document.querySelectorAll<HTMLButtonElement>('[data-view]')], simple: $('soundSimple'),
  });
  const perform = new PerformPanel(app, $('soundPerform'), {
    layer: () => layer(), listening: (id) => synth.listening(id), toggleListen: (id) => synth.toggleListen(id), kv,
    toggleRecord: () => capture.toggleRecord(), recording: () => capture.recording,
  });
  synth.perform = perform;
  app.rec = capture;
  capture.listeningTo = (id) => synth.listening(id);
  capture.sceneOf = (id) => perform.sceneOf(id);

  /** The way in stays up until the song has something in it; a lesson brings its own steps. */
  function paintStart(): void {
    $('startCard').hidden = !songIsEmpty(app.doc) || !!tutorial.lesson;
    const sing = btn('startSing');
    sing.textContent = capture.holding ? '◉ Listening…' : app.stream ? '◉ Hold here and hum' : '◉ Hum or sing a line';
    sing.classList.toggle('down', capture.holding);
    sing.setAttribute('aria-pressed', String(capture.holding));
    $('startLead').textContent = capture.holding ? 'Listening. Let go when you are done.' : app.stream
      ? 'The mic is on. Hold the button, hum a few notes after the count-in, and let go.'
      : 'Hum a line and Earworm turns it into notes, or listen to a finished one first.';
  }

  function paintTour(): void {
    paintStart();
    document.querySelectorAll('[data-tour].tour-on').forEach((e) => e.classList.remove('tour-on'));
    const step = tutorial.step;
    const box = $('tour');
    if (!step) {
      box.hidden = true;
      tourDialog?.close();
      tourDialog = null;
      // A lesson that ran to its end leads to the next one, and back to the song it took the place of.
      const done = tourLesson;
      tourLesson = null;
      if (done) {
        const next = LESSONS[LESSONS.indexOf(done) + 1];
        $('capStatus').textContent = 'Lesson done.';
        setNext(...(next ? [[`Next: ${next.title}`, () => { void startLesson(next); }] as Next] : []), ...backStep());
      }
      return;
    }
    tourLesson = tutorial.lesson;
    box.hidden = false;
    const steps = tutorial.lesson?.steps.length ?? 0;
    $('tourTitle').textContent = `${tutorial.index + 1} of ${steps} · ${step.title}`;
    $('tourBody').textContent = step.body;
    btn('tourNext').textContent = step.advance === 'next' ? step.action : 'Skip';
    const target = document.querySelector(`[data-tour="${step.target}"]`);
    target?.classList.add('tour-on');
    const dlg = target?.closest('dialog') ?? null;
    if (tourDialog && tourDialog !== dlg) { tourDialog.close(); tourDialog = null; }
    if (dlg instanceof HTMLDialogElement && !dlg.open) { dlg.show(); tourDialog = dlg; }
    const fold = target?.closest('details');
    if (fold) fold.open = true;
    const soundish = step.target === 'influence' || step.target === 'states' || step.target === 'state-name' || step.target === 'macros' || step.target === 'gestures' || step.target === 'kit' || step.target === 'teach' || step.target === 'pan' || step.target === 'tune' || step.target === 'source' || step.target === 'hold-note'
      || ['sound-views', 'patch-view', 'mod-view', 'mod-pick', 'env1', 'route-amount', 'matrix', 'shaper', 'features'].includes(step.target);
    if (['env1', 'route-amount', 'matrix', 'shaper', 'features'].includes(step.target)) {
      const want = step.target === 'env1' ? 'patch' : 'mod';
      if (synth.view !== want) synth.setView(want);
    }
    const panel = step.target === 'layers' || step.target === 'section-edit' || step.target === 'feel' || step.target === 'layer-edit' ? 'layers' : soundish ? 'sound' : step.target === 'pattern' || step.target === 'morph' || step.target === 'timeline' || step.target === 'quantize' || step.target === 'takes' ? 'pattern' : '';
    if (panel && window.matchMedia('(max-width: 959px)').matches) showPanel(panel);
  }

  /** The transport's mic toggle, and the chip naming suspended audio or connected MIDI inputs. */
  function paintAudioChip(): void {
    const chip = $('audioState');
    const midi = perform.midiNames();
    const suspended = !!app.ctx && app.ctx.state === 'suspended';
    const parts: string[] = [];
    if (suspended) parts.push('Audio paused');
    if (midi.length) parts.push(`MIDI ${midi.join(', ')}`);
    const text = parts.join(' · ');
    if (chip.textContent !== text) chip.textContent = text;
    if (chip.hidden !== !text) chip.hidden = !text;
    if (chip.classList.contains('warn') !== suspended) chip.classList.toggle('warn', suspended);
    const mic = btn('micBtn');
    if (mic.getAttribute('aria-busy') !== 'true') {
      const on = !!app.stream;
      const want = on ? 'Mic on' : 'Mic';
      if (mic.getAttribute('aria-pressed') !== String(on)) mic.setAttribute('aria-pressed', String(on));
      if (mic.textContent !== want) mic.textContent = want;
    }
  }

  /** A dialog the tour opened to show a step's control, closed when the tour moves on. */
  let tourDialog: HTMLDialogElement | null = null;
  /** The lesson the tour box is showing, so its end can be told from a tour that never ran. */
  let tourLesson: Lesson | null = null;

  // ---- places (docs/ui.md "Three places, one transport"). Narrow screens show one panel at a
  // time; from 960 px Track shows the layers, the track and the sound together, and Perform
  // shows the layers and the play surface.
  const PLACES = ['layers', 'pattern', 'sound', 'perform'] as const;
  const wideScreen = window.matchMedia('(min-width: 960px)');
  function showPanel(name: string): void {
    const place = wideScreen.matches && name !== 'perform' ? 'pattern' : name;
    // Coming into Perform: how to play, and that Record is what keeps it.
    if (place === 'perform' && document.body.dataset.place !== 'perform' && !capture.recording && !capture.holding) {
      const l = layer();
      $('capStatus').textContent = l?.kind === 'beat'
        ? `Play ${l.name} from the pads, or the keys A S D F. Press Record (R) to keep what you play.`
        : `Play ${l?.name ?? 'the layer'} from the keys here, or A W S E D F on the keyboard. Press Record (R) to keep what you play.`;
    }
    document.body.dataset.place = place;
    for (const id of PLACES) {
      const tab = $(`tab-${id}`);
      const on = id === place;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
    }
    // On wide screens the Layers and Sound tabs are hidden; label those landmarks directly instead of pointing aria-labelledby at hidden tabs.
    const setPanelLabel = (panelId: string, tabId: string, label: string) => {
      const p = $(panelId);
      if (wideScreen.matches) {
        p.removeAttribute('aria-labelledby');
        p.setAttribute('aria-label', label);
      } else {
        p.removeAttribute('aria-label');
        p.setAttribute('aria-labelledby', tabId);
      }
    };
    setPanelLabel('panel-layers', 'tab-layers', 'Layers');
    setPanelLabel('panel-sound', 'tab-sound', 'Sound');
    synth.performShown = place === 'perform';
    perform.setActive(place === 'perform');
    if (place === 'perform') perform.render();
    timeline.invalidate();
  }
  wideScreen.addEventListener('change', () => showPanel(document.body.dataset.place ?? 'pattern'));

  /** The next step after a take or a pass, offered in the status line (docs/ui.md "How one feature leads to the next"). */
  type Next = [label: string, act: () => void];
  /** Put the next steps in the status line as buttons; with none, clear them. A press clears them too. */
  function setNext(...steps: Next[]): void {
    const buttons = () => steps.map(([label, act]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'next';
      b.textContent = label;
      b.addEventListener('click', () => { setNext(); act(); });
      return b;
    });
    // Twice: in the status line, where a phone's thumb is, and on a wide screen at the top of
    // the track, where the start card was (the stylesheet shows one of the two).
    $('nextSteps').replaceChildren(...buttons());
    $('nextCardSteps').replaceChildren(...buttons());
    $('nextCard').hidden = steps.length === 0;
    $('nextMsg').textContent = $('capStatus').textContent;
  }
  btn('nextClose').addEventListener('click', () => setNext());
  new MutationObserver(() => { $('nextMsg').textContent = $('capStatus').textContent; }).observe($('capStatus'), { childList: true, characterData: true, subtree: true });
  const NEXT_SOUND: Next = ['Pick its sound', () => {
    showPanel('sound');
    synth.setView('simple');
    $('preset').focus();
    $('capStatus').textContent = 'Pick a Preset: the layer plays in the new sound at once.';
    setNext(...nextLayer());
  }];
  /** After one layer has a line: the first layer with nothing in this section, offered as the next take;
   *  with none left, File, where Export mix is. */
  function nextLayer(): Next[] {
    const sec = section();
    const other = app.doc.layers.find((l) => {
      const c = sec?.clips[l.id];
      return l.id !== app.ui.layerId && (!c || (!c.take && (c.kind === 'beat' ? c.hits.length === 0 : c.notes.length === 0)));
    });
    // Every layer has a line: the step after that is keeping it.
    if (!other) {
      return [
        ...(app.doc.name && app.doc.name !== 'Untitled' ? [] : [['Name the song', () => btn('projectName').click()] as Next]),
        ['Export the mix', () => btn('fileBtn').click()],
      ];
    }
    const beat = other.kind === 'beat';
    return [[beat ? 'Add a beat under it' : `Add a line on ${other.name}`, () => {
      cursor.col = app.doc.layers.indexOf(other);
      app.ui.layerId = other.id;
      app.ui.changed();
      showPanel('pattern');
      $('capStatus').textContent = `${other.name} is selected. Hold Capture and ${beat ? 'beatbox a bar: boom, tss, ka, tss' : 'sing its line'}.`;
    }]];
  }
  function offerNext(s: string): void {
    if (/^(Placed|Imported)/.test(s)) {
      const sec = section();
      const l = layer();
      const clip = sec && l ? sec.clips[l.id] : undefined;
      const steps: Next[] = [];
      if (app.readMeters()?.[M_PLAYING] !== 1) steps.push(['Hear it', () => { void playFromTop(); }]);
      if (sec?.feel === 'grid' && clip && !clip.flex?.on) steps.push(['Quantize it', () => { showPanel('pattern'); btn('quantize').click(); }]);
      steps.push(NEXT_SOUND);
      setNext(...steps);
      return;
    }
    if (/^Recorded/.test(s)) {
      setNext(['See it on the track', () => { showPanel('pattern'); $('timeline').scrollIntoView({ block: 'nearest' }); }]);
      return;
    }
    setNext();
  }

  // ---- panels

  function renderLayers(): void {
    const list = $('layerList');
    const keepFocus = document.activeElement instanceof HTMLElement && list.contains(document.activeElement);
    list.replaceChildren();
    let selectedEl: HTMLButtonElement | null = null;
    app.doc.layers.forEach((l, i) => {
      const isSelected = l.id === app.ui.layerId;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'layer' + (isSelected ? ' on' : '');
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', String(isSelected));
      b.tabIndex = isSelected ? 0 : -1;
      b.dataset.layerIdx = String(i);
      if (isSelected) selectedEl = b;
      const sw = document.createElement('span');
      sw.className = 'sw';
      sw.dataset.kind = l.kind;
      sw.style.background = '#' + l.color.toString(16).padStart(6, '0');
      sw.title = l.kind;
      const num = document.createElement('span');
      num.textContent = String(i + 1);
      num.className = 'mono num';
      const name = document.createElement('span');
      name.textContent = l.name;
      b.append(sw, num, name);
      if (l.mute) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = 'mute';
        b.append(tag);
      }
      const lock = lockTag(app.doc, l.id);
      if (lock) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = lock;
        tag.title = lock === 'M mixed' ? 'Its clips lock to different meters' : `Locked to Meter ${lock.slice(1)}`;
        b.append(tag);
      }
      b.addEventListener('click', () => {
        cursor.col = i;
        app.ui.layerId = l.id;
        app.ui.changed();
      });
      list.append(b);
    });
    if (keepFocus && selectedEl) (selectedEl as HTMLButtonElement).focus();
  }
  $('layerList').addEventListener('keydown', (e) => {
    const n = app.doc.layers.length;
    if (!n) return;
    const cur = Math.max(0, app.doc.layers.findIndex((l) => l.id === app.ui.layerId));
    let next = -1;
    if (e.key === 'ArrowDown') next = (cur + 1) % n;
    else if (e.key === 'ArrowUp') next = (cur + n - 1) % n;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    if (next < 0) return;
    e.preventDefault();
    cursor.col = next;
    app.ui.layerId = app.doc.layers[next].id;
    app.ui.changed();
  });

  let patternSec: ReturnType<typeof section> | null = null;
  let patternLayers: Project['layers'] | null = null;
  let cursorCell: HTMLButtonElement | null = null;
  let lastPlayRow = -1;
  let playRowEl: HTMLElement | null = null;

  function renderPattern(): void {
    const sec = section();
    const table = $<HTMLTableElement>('pattern');
    const keepFocus = document.activeElement instanceof HTMLElement && table.contains(document.activeElement);
    if (!sec) {
      table.replaceChildren();
      patternSec = null;
      patternLayers = null;
      cursorCell = null;
      lastPlayRow = -1;
      playRowEl = null;
      return;
    }
    const rows = rowCount(sec);
    if (cursor.row >= rows) cursor.row = rows - 1;
    if (cursor.col >= app.doc.layers.length) cursor.col = Math.max(0, app.doc.layers.length - 1);
    const sameGrid = sec === patternSec && app.doc.layers === patternLayers && table.tBodies.length > 0;
    if (sameGrid) {
      const nextCell = table.querySelector<HTMLButtonElement>(`tr[data-row="${cursor.row}"] td:nth-child(${cursor.col + 2}) button`);
      if (nextCell && nextCell !== cursorCell) {
        if (cursorCell) { cursorCell.classList.remove('cursor'); cursorCell.tabIndex = -1; }
        nextCell.classList.add('cursor');
        nextCell.tabIndex = 0;
        cursorCell = nextCell;
      }
      if (keepFocus && cursorCell && document.activeElement !== cursorCell) cursorCell.focus();
    } else {
      patternSec = sec;
      patternLayers = app.doc.layers;
      cursorCell = null;
      lastPlayRow = -1;
      playRowEl = null;
      const thead = document.createElement('thead');
      const hr = document.createElement('tr');
      const corner = document.createElement('th');
      corner.textContent = sec.feel === 'grid' ? 'Beat' : 'Sec';
      hr.append(corner);
      for (const l of app.doc.layers) {
        const th = document.createElement('th');
        th.textContent = l.name;
        th.scope = 'col';
        hr.append(th);
      }
      thead.append(hr);
      const tb = document.createElement('tbody');
      for (let r = 0; r < rows; r++) {
        const tr = document.createElement('tr');
        tr.dataset.row = String(r);
        if (sec.feel === 'grid' && r % STEPS_PER_BEAT === 0) tr.classList.add('beat');
        const num = document.createElement('td');
        num.className = 'num';
        num.textContent = sec.feel === 'grid' ? `${Math.floor(r / STEPS_PER_BEAT) + 1}.${(r % STEPS_PER_BEAT) + 1}` : (r / STEPS_PER_BEAT).toFixed(2);
        tr.append(num);
        app.doc.layers.forEach((l, c) => {
          const td = document.createElement('td');
          const view = cellView(sec, l, r);
          const cell = document.createElement('button');
          cell.type = 'button';
          const isCur = cursor.row === r && cursor.col === c;
          cell.className = 'cell' + (view.eventId ? ' has' : '') + (isCur ? ' cursor' : '');
          cell.textContent = view.label;
          cell.title = view.title;
          cell.setAttribute('role', 'gridcell');
          cell.setAttribute('aria-label', `${l.name}, row ${r + 1}, ${view.label}`);
          cell.tabIndex = isCur ? 0 : -1;
          if (isCur) cursorCell = cell;
          cell.addEventListener('click', () => {
            cursor = { row: r, col: c };
            app.ui.layerId = l.id;
            // Said once: a single press only moves the cursor, which reads as nothing happening.
            if (!view.eventId && !gridHinted) {
              gridHinted = true;
              markHintSeen('grid');
              $('capStatus').textContent = `Double-click, or press Enter, to write a ${l.kind === 'beat' ? 'hit' : 'note'} here. Delete removes one.`;
            }
            if (view.eventId) app.ui.select(l.id, [view.eventId]);
            else app.ui.changed();
          });
          cell.addEventListener('dblclick', () => { cursor = { row: r, col: c }; addAtCursor(); });
          td.append(cell);
          tr.append(td);
        });
        tb.append(tr);
      }
      table.replaceChildren(thead, tb);
      table.tabIndex = -1;
      if (keepFocus && cursorCell) (cursorCell as HTMLButtonElement).focus();
    }
    const morph = sec.clips[app.ui.layerId]?.morph ?? [];
    const box = $('morphList');
    box.replaceChildren();
    morph.forEach((m, i) => {
      const k = Math.max(0, layer()?.states.findIndex((s) => s.id === m.state) ?? 0);
      const name = layer()?.states.find((s) => s.id === m.state)?.name ?? m.state;
      const b = document.createElement('button');
      b.type = 'button';
      // The timeline marks a marker's state with notches as well as its color (docs/ui.md).
      const notch = document.createElement('span');
      notch.className = 'notch';
      notch.style.color = stateColor(k);
      notch.textContent = '▮'.repeat(k + 1);
      notch.setAttribute('aria-hidden', 'true');
      b.append(notch, `${positionLabel(sec, m.t)} ${name} ×`);
      b.title = 'Remove this marker';
      b.setAttribute('aria-label', `Remove the marker at ${positionLabel(sec, m.t)}, to ${name}`);
      b.addEventListener('click', () => app.run(() => app.store.dispatch('removeMorphMarker', { section: sec.id, layer: app.ui.layerId, index: i })));
      box.append(b);
    });
    renderLanePick(sec);
  }

  /** What the automation strip under the selected layer shows: the clip's lanes first, then the
   *  macros, level, pan, wheel, bend and pressure, then every value of the layer's patch. */
  function renderLanePick(sec: NonNullable<ReturnType<typeof section>>): void {
    const l = layer();
    const sel = $<HTMLSelectElement>('laneTarget');
    if (!l) return;
    const clip = sec.clips[l.id];
    const have = (clip?.auto ?? []).map((a) => a.target);
    const fixed = ['macro1', 'macro2', 'macro3', 'macro4', 'macro5', 'macro6', 'macro7', 'macro8', 'layer.level', 'layer.pan', 'wheel', 'bend', 'pressure'];
    const keys = layoutOf(l.patch).keys;
    const sig = [l.id, have.join(','), keys.length].join('|');
    const cur = timeline.laneTarget(l, clip);
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.replaceChildren(new Option('(nothing)', ''));
      const name = (k: string) => { const m = /^macro([1-8])$/.exec(k); return m ? `macro ${MACRO_NAMES[Number(m[1]) - 1]}` : k === 'layer.level' ? 'level' : k === 'layer.pan' ? 'pan' : keyLabel(k); };
      const group = (label: string, list: string[]) => {
        if (!list.length) return;
        const g = document.createElement('optgroup');
        g.label = label;
        for (const k of list) g.append(new Option(name(k), k));
        sel.append(g);
      };
      group('Lanes in this clip', have);
      group('Layer', fixed.filter((k) => !have.includes(k)));
      group('Values', keys.filter((k) => !have.includes(k)));
    }
    sel.value = cur;
    $<HTMLButtonElement>('laneClear').disabled = !have.includes(cur);
  }

  function renderSound(): void {
    const l = layer();
    const preset = $<HTMLSelectElement>('preset');
    const state = $<HTMLSelectElement>('state');
    if (!l) return;
    $('soundLayer').textContent = l.name;
    perform.renderCaptureMode($('captureMode'), l);
    {
      // Factory presets, then the user's, for this kind of layer; "Custom" when the sound matches none.
      const fits = (p: PresetFile) => (p.kind === 'beat') === (l.kind === 'beat');
      const st = app.ui.editState(l);
      const groups: [string, string, PresetFile[]][] = [['Factory', 'f', factory], ['Yours', 'u', userPresets]];
      let current = '';
      for (const [, tag, list] of groups) list.forEach((p, i) => { if (!current && fits(p) && presetMatches(l, st, p)) current = `${tag}${i}`; });
      const sig = `${l.kind}|${userPresets.map((p) => p.name).join('/')}`;
      if (preset.dataset.sig !== sig) {
        preset.dataset.sig = sig;
        const custom = document.createElement('option');
        custom.value = '';
        custom.textContent = 'Custom';
        preset.replaceChildren(custom, ...groups.filter(([, , list]) => list.some(fits)).map(([name, tag, list]) => {
          const g = document.createElement('optgroup');
          g.label = name;
          list.forEach((p, i) => {
            if (!fits(p)) return;
            const o = document.createElement('option');
            o.value = `${tag}${i}`;
            o.textContent = p.name;
            g.append(o);
          });
          return g;
        }));
      }
      if (document.activeElement !== preset) preset.value = current;
    }
    if (state.options.length !== l.states.length || [...state.options].some((o, i) => o.value !== l.states[i].id)) {
      const cur = app.ui.editState(l).id;
      state.replaceChildren();
      for (const s of l.states) {
        const o = document.createElement('option');
        o.value = s.id;
        o.textContent = s.name;
        state.append(o);
      }
      state.value = cur;
    }
    num('level').value = String(l.level);
    if (document.activeElement !== num('pan')) {
      num('pan').value = String(Math.round(l.pan * 100));
      const pTxt = panLabel(l.pan);
      $('panRead').textContent = pTxt;
      num('pan').setAttribute('aria-valuetext', pTxt === 'C' ? 'Center' : pTxt);
    }
    btn('mute').setAttribute('aria-pressed', String(l.mute));
    btn('mute').classList.toggle('down', l.mute);
    btn('mute').textContent = l.mute ? 'Muted' : 'Mute';
    const statesFull = l.states.length >= MAX_STATES;
    btn('addState').disabled = statesFull;
    btn('copyState').disabled = statesFull;
    btn('removeState').disabled = l.states.length < 2;
    const st = app.ui.editState(l);
    if (document.activeElement !== num('amount')) num('amount').value = String(Math.round(st.influenceAmount * 100));
    const infl = l.influence;
    $('infStatus').textContent = infl
      ? `${infl.sourceName}. ${Math.round(st.influenceAmount * 100)}% toward it.`
      : 'No Influence yet.';
    for (const a of ASPECTS) {
      const box = document.getElementById(`aspect-${a.bit}`) as HTMLInputElement | null;
      if (box) box.checked = !infl || (infl.mask & a.bit) !== 0;
    }
    num('useSound').checked = !!infl?.useSound;
    num('useSound').disabled = !infl;
    btn('commit').disabled = !infl;
    btn('commit').title = infl ? 'Write the current Influence blend into this state' : 'Match a sound from a file, Saved, or Listen first';
    btn('clearInf').disabled = !infl;
    btn('clearInf').title = infl ? 'Remove the Influence match from this layer' : 'No Influence match to clear';
    btn('playSource').disabled = !infl && !sourceNode;
    btn('playSource').title = infl || sourceNode ? 'Play or stop the matched source audio' : 'Match a sound first to hear the source';
    const sec = section();
    const takeId = sec ? sec.clips[l.id]?.take : undefined;
    const hasTake = !!(takeId && app.doc.takes[takeId]);
    btn('fillTune').disabled = !hasTake;
    btn('fillTune').title = hasTake ? "Set root, scale and the reference from this layer's take" : 'Capture or import a take on this layer first';
    $('kitBox').hidden = l.kind !== 'beat';
    $('tuneBox').hidden = l.kind === 'beat';
    if (document.activeElement !== num('layerName')) num('layerName').value = l.name;
    btn('removeLayer').disabled = app.doc.layers.length < 2;
    const tune = l.tune;
    const tuneSnap = document.getElementById('tuneSnap');
    const tuneSpeed = document.getElementById('tuneSpeed');
    const tuneVibrato = document.getElementById('tuneVibrato');
    const tuneLevel = document.getElementById('tuneLevel');
    if (tuneSnap instanceof HTMLInputElement && document.activeElement !== tuneSnap) tuneSnap.value = String(Math.round(tune.snap * 100));
    if (tuneSpeed instanceof HTMLInputElement && document.activeElement !== tuneSpeed) tuneSpeed.value = String(Math.round(tune.speedMs));
    if (tuneVibrato instanceof HTMLInputElement && document.activeElement !== tuneVibrato) tuneVibrato.value = String(Math.round(tune.vibrato * 100));
    if (tuneLevel instanceof HTMLInputElement && document.activeElement !== tuneLevel) tuneLevel.value = String(Math.round(tune.levelOut * 100));
    const slides = $<HTMLSelectElement>('tuneSlides');
    const root = $<HTMLSelectElement>('tuneRoot');
    const scale = $<HTMLSelectElement>('tuneScale');
    if (document.activeElement !== slides) slides.value = String(tune.slides);
    if (document.activeElement !== root) root.value = String(tune.root);
    if (document.activeElement !== scale) scale.value = String(Math.min(scale.options.length - 1, tune.scale));
    if (document.activeElement !== num('tuneOctave')) num('tuneOctave').value = String(tune.octave);
    if (document.activeElement !== num('stateName')) num('stateName').value = st.name;
    paintMeters(liveTarget ?? infl?.target ?? null, stateVocab(l, st), liveTarget ? liveProvisional : false);
    fillTakes();
    for (let k = 0; k < N_MACROS; k++) {
      const el = document.getElementById(`macro-${k}`);
      if (el instanceof HTMLInputElement && document.activeElement !== el) el.value = String(Math.round((st.macros[k] ?? 0.5) * 100));
    }
    const depths: (keyof GestureDepth)[] = ['loud', 'open', 'hard', 'breath', 'mouth'];
    for (const key of depths) {
      const el = document.getElementById(`gesture-${key}`);
      if (el instanceof HTMLInputElement && document.activeElement !== el) el.value = String(Math.round(l.depth[key] * 100));
    }
    const follow = document.getElementById('gesture-follow');
    if (follow instanceof HTMLInputElement) {
      follow.parentElement!.hidden = l.kind !== 'beat';
      if (document.activeElement !== follow) follow.value = String(Math.round(l.follow * 100));
    }
    for (const paint of readouts) paint();
    synth.render();
  }

  function dialogNote(id: 'fileStatus' | 'setupStatus', msg: string, isErr = false): void {
    const el = $(id);
    el.setAttribute('role', isErr ? 'alert' : 'status');
    el.textContent = msg;
    el.classList.toggle('is-err', isErr && msg !== '');
  }

  function historyLabel(name: string | null): string {
    if (!name) return '';
    return name.includes(' ') ? name : name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  }

  function doUndo(): void {
    const name = historyLabel(app.store.history.undoName);
    if (!name) return;
    if (app.run(() => app.store.undo())) $('capStatus').textContent = `Undid: ${name}.`;
  }

  function doRedo(): void {
    const name = historyLabel(app.store.history.redoName);
    if (!name) return;
    if (app.run(() => app.store.redo())) $('capStatus').textContent = `Redid: ${name}.`;
  }

  function renderChrome(): void {
    const doc = app.doc;
    const sec = section();
    $('projectName').textContent = doc.name || 'Untitled';
    {
      // Every section by name, and a way to add one, so the stepper is also a list.
      const pick = $<HTMLSelectElement>('secPick');
      const labels = doc.sections.map((s) => sectionLabel(doc, s));
      const sig = doc.sections.map((s, i) => `${s.id}:${labels[i]}`).join('|');
      if (pick.dataset.sig !== sig) {
        pick.dataset.sig = sig;
        pick.replaceChildren(...doc.sections.map((s, i) => new Option(labels[i], s.id)), new Option('+ Add a section', '+'));
      }
      if (sec) pick.value = sec.id;
      btn('secPrev').disabled = btn('secNext').disabled = doc.sections.length < 2;
    }
    if (document.activeElement !== num('bpm') && sec?.feel === 'grid') num('bpm').value = String(sec.bpm);
    num('bpm').disabled = !sec || sec.feel !== 'grid';
    if (sec && document.activeElement !== num('secRename')) num('secRename').value = sec.name;
    const beatsLabel = $('beatsLabel');
    const secondsLabel = $('secondsLabel');
    beatsLabel.hidden = !sec || sec.feel !== 'grid';
    secondsLabel.hidden = !sec || sec.feel !== 'free';
    if (sec && document.activeElement !== num('beats')) num('beats').value = String(sec.beats);
    if (sec && document.activeElement !== num('seconds')) num('seconds').value = String(sec.seconds);
    if (sec && document.activeElement !== num('repeats')) num('repeats').value = String(sec.repeats);
    const feel = $<HTMLSelectElement>('feel');
    if (sec && document.activeElement !== feel) feel.value = sec.feel;
    if (sec && document.activeElement !== num('ramp')) num('ramp').value = String(sec.rampMs);
    const si = sec ? doc.sections.findIndex((s) => s.id === sec.id) : -1;
    btn('secEarlier').disabled = si <= 0;
    btn('secLater').disabled = si < 0 || si >= doc.sections.length - 1;
    btn('removeSection').disabled = doc.sections.length < 2;
    btn('loop').setAttribute('aria-pressed', String(doc.loop));
    btn('loop').classList.toggle('down', doc.loop);
    btn('loop').textContent = doc.loop ? 'Loop on' : 'Loop';
    const zoom = $<HTMLSelectElement>('zoom');
    if (document.activeElement !== zoom) zoom.value = String(app.ui.zoom);
    fillSnap();
    fillFlex();
    meterRow.render();
    const m = doc.metro ?? defaultMetro();
    btn('metro').setAttribute('aria-pressed', String(m.on));
    btn('metro').classList.toggle('down', m.on);
    btn('metro').textContent = m.on ? 'Click on' : 'Click';
    if (document.activeElement !== num('metroLevel')) {
      const lv = Math.round(m.level * 100);
      num('metroLevel').value = String(lv);
      num('metroLevel').setAttribute('aria-valuetext', `${lv}%`);
      $('metroLevelOut').textContent = `${lv}%`;
    }
    if (document.activeElement !== num('metroBar')) num('metroBar').value = String(m.bar);
    btn('metroVoice').textContent = m.voice === 'kit' ? 'Kit' : 'Tick';
    btn('undo').disabled = !app.store.history.canUndo;
    btn('redo').disabled = !app.store.history.canRedo;
    const uName = historyLabel(app.store.history.undoName);
    const rName = historyLabel(app.store.history.redoName);
    btn('undo').title = uName ? `Undo: ${uName} (Ctrl or ⌘ Z)` : 'Nothing to undo (Ctrl or ⌘ Z)';
    btn('undo').setAttribute('aria-label', uName ? `Undo ${uName}` : 'Undo');
    btn('redo').title = rName ? `Redo: ${rName} (Shift Ctrl or ⌘ Z)` : 'Nothing to redo (Shift Ctrl or ⌘ Z)';
    btn('redo').setAttribute('aria-label', rName ? `Redo ${rName}` : 'Redo');
    paintAudioChip();
    $('intoLayer').textContent = layer()?.name ?? '—';
    // A phone has no room for "Into layer": its Layers and Sound tabs name the selected layer instead.
    $('tabLayer').textContent = layer()?.name ?? '';
    $('tabSound').textContent = layer()?.name ?? '';
    paintStart();
    num('projNameInput').value = doc.name;
  }

  function renderScopes(): void {
    const box = $('scopes');
    if (box.childElementCount === app.doc.layers.length) {
      [...box.children].forEach((el, i) => {
        const name = el.querySelector('.name');
        if (name) name.textContent = app.doc.layers[i].name;
      });
      return;
    }
    box.replaceChildren();
    for (const l of app.doc.layers) {
      const d = document.createElement('div');
      d.className = 'scope';
      d.title = 'Voices sounding on this layer';
      d.setAttribute('role', 'meter');
      d.setAttribute('aria-label', `${l.name} voices sounding`);
      d.setAttribute('aria-valuemin', '0');
      d.setAttribute('aria-valuemax', '8');
      d.setAttribute('aria-valuenow', '0');
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = l.name;
      const voices = document.createElement('span');
      voices.className = 'voices';
      voices.textContent = '0';
      const bar = document.createElement('div');
      bar.className = 'bar';
      const span = document.createElement('span');
      bar.append(span);
      d.append(name, voices, bar);
      box.append(d);
    }
  }

  function paintMeters(target: ArrayLike<number> | null, base: ArrayLike<number>, provisional: boolean): void {
    const box = $('infMeters');
    const note = $('provisional');
    if (!target) { box.replaceChildren(); note.hidden = true; return; }
    const view = readoutOf(target, base);
    note.hidden = !provisional;
    if (box.childElementCount !== view.groups.length) {
      box.replaceChildren();
      for (const g of view.groups) {
        const row = document.createElement('div');
        row.className = 'meter';
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = g.label;
        const track = document.createElement('span');
        track.className = 'track';
        const fill = document.createElement('span');
        fill.className = 'fill';
        track.append(fill);
        const numEl = document.createElement('span');
        numEl.className = 'num';
        row.append(name, track, numEl);
        box.append(row);
      }
    }
    view.groups.forEach((g, i) => {
      const row = box.children[i];
      const fill = row.querySelector('.fill');
      const numEl = row.querySelector('.num');
      if (numEl) numEl.textContent = `${g.delta >= 0 ? '+' : ''}${g.delta.toFixed(2)}`;
      if (fill instanceof HTMLElement) {
        const w = Math.min(50, Math.abs(g.delta) * 50);
        fill.style.width = `${w}%`;
        fill.style.left = g.delta >= 0 ? '50%' : `${50 - w}%`;
      }
    });
  }

  function fillTakes(): void {
    const sec = section();
    const l = layer();
    const clip = sec && l ? sec.clips[l.id] : undefined;
    const sel = $<HTMLSelectElement>('takeStack');
    const takes = clip?.takes ?? [];
    const sig = takes.join(',');
    if (sel.dataset.takes !== sig) {
      sel.dataset.takes = sig;
      sel.replaceChildren(...(takes.length
        ? takes.map((id, i) => new Option(`${i + 1}`, id))
        : [new Option('None', '')]));
    }
    sel.disabled = takes.length === 0;
    if (clip?.take && [...sel.options].some((o) => o.value === clip.take) && document.activeElement !== sel) sel.value = clip.take;
  }

  function fillSnap(): void {
    const sec = section();
    const sel = $<HTMLSelectElement>('snap');
    const bar = metersOf(app.doc)[0].bars.beats;
    const choices = snapChoices(sec?.feel ?? 'grid', bar);
    const clip = sec?.clips[layer()?.id ?? ''];
    const cur = clip ? clip.timeSnap : Number(sel.value || 0);
    if (sel.dataset.feel !== `${sec?.feel ?? 'grid'}:${bar}`) {
      sel.dataset.feel = `${sec?.feel ?? 'grid'}:${bar}`;
      sel.replaceChildren(...choices.map((c) => new Option(c.label, String(c.value))));
    }
    const match = choices.find((c) => c.value === cur) ?? choices.find((c) => c.value === 0) ?? choices[0];
    if (document.activeElement !== sel && match) sel.value = String(match.value);
  }

  /** Feel grids: a beat down to an eighth of a beat (quarter notes to 32nds in 4/4). */
  const FLEX_GRIDS = [{ label: 'Beat', value: PPQ }, { label: '1/2 beat', value: PPQ / 2 }, { label: '1/4 beat', value: PPQ / 4 }, { label: '1/8 beat', value: PPQ / 8 }];

  /** The Feel row (docs/quant.md "Interface sketch"): the selected layer's clip in this section. */
  function fillFlex(): void {
    const sec = section();
    const l = layer();
    const clip = sec && l ? sec.clips[l.id] : undefined;
    const f = clip?.flex;
    const grid = sec?.feel === 'grid';
    const ups = sec ? sectionUnitsPerSec(sec) : 1;
    const on = num('flexOn');
    on.disabled = !clip || !grid;
    if (document.activeElement !== on) on.checked = !!f?.on;
    const sel = $<HTMLSelectElement>('flexGrid');
    const value = f?.grid ?? PPQ / 4;
    const choices = FLEX_GRIDS.some((c) => c.value === value) ? FLEX_GRIDS : [...FLEX_GRIDS, { label: `${+(value / PPQ).toFixed(3)} beat`, value }];
    const sig = choices.map((c) => c.value).join(',');
    if (sel.dataset.choices !== sig) {
      sel.dataset.choices = sig;
      sel.replaceChildren(...choices.map((c) => new Option(c.label, String(c.value))));
    }
    if (document.activeElement !== sel) sel.value = String(value);
    const editing = !!f && grid;
    for (const id of ['flexGrid', 'flexTriplets', 'flexFeel', 'flexSwing', 'flexStrength', 'flexCatch', 'flexAudio']) num(id).disabled = !editing;
    const audio = $<HTMLSelectElement>('flexAudio');
    if (document.activeElement !== audio) audio.value = f && l ? flexAudio(f, l.kind) : l?.kind === 'beat' ? 'hits' : 'smooth';
    if (document.activeElement !== num('flexTriplets')) num('flexTriplets').checked = !!f?.triplets;
    const feel = $<HTMLSelectElement>('flexFeel');
    if (document.activeElement !== feel) feel.value = f?.feel.kind ?? 'straight';
    $('flexSwingWrap').hidden = f?.feel.kind !== 'swing';
    if (document.activeElement !== num('flexSwing')) num('flexSwing').value = String(Math.round((f?.feel.kind === 'swing' ? f.feel.amount : 0.58) * 100));
    const strength = Math.round((f?.strength ?? 1) * 100);
    if (document.activeElement !== num('flexStrength')) num('flexStrength').value = String(strength);
    $('flexStrengthOut').textContent = `${strength}%`;
    num('flexStrength').setAttribute('aria-valuetext', `${strength}%`);
    if (document.activeElement !== num('flexCatch')) num('flexCatch').value = String(Math.round(((f?.catch ?? value / 2) / ups) * 1000));
    const kit = $('flexKit');
    kit.hidden = l?.kind !== 'beat';
    kit.querySelectorAll('input').forEach((el, k) => {
      el.disabled = !editing;
      if (document.activeElement !== el) el.value = String(Math.round((f?.slotStrength?.[k] ?? 1) * 100));
    });
    $('flexNote').textContent = clip ? flexNote(clip, l!, grid) : '';
    const gridName = choices.find((c) => c.value === value)?.label ?? '';
    $('flexSummary').textContent = !clip ? 'nothing on this layer in this section yet'
      : !grid ? 'a free section has no grid'
      : f?.on ? `on · ${gridName}${f.triplets ? ' triplets' : ''} · ${strength}%${f.feel.kind === 'swing' ? ` · swing ${Math.round(f.feel.amount * 100)}%` : ''} · ${audio.value === 'hits' ? 'hits' : 'smooth'}`
      : 'off: plays with the timing you performed';
  }

  /** What the Feel row says about the clip: what its anchors are, and what Q1 cannot move yet. */
  function flexNote(clip: Clip, l: Layer, grid: boolean): string {
    if (!grid) return 'Free sections have no grid to quantize to.';
    const take = clip.take ? app.doc.takes[clip.take] : undefined;
    const stored = take ? session.anchorsFor(take) : null;
    const placed = clip.kind === 'beat' ? !!clip.warp?.length : clip.warp.length > 0;
    let what: string;
    if (stored && placed) {
      const n = stored.length / ANCHOR_LEN;
      let soft = 0;
      for (let i = 2; i < stored.length; i += ANCHOR_LEN) if ((stored[i] & ANCHOR_HARD) === 0) soft++;
      what = `Anchors: ${n} from the take${soft ? ` (${soft} soft)` : ''}.`;
    } else {
      what = `Anchors: the ${clip.kind === 'beat' ? 'hit' : 'note'} starts.`;
    }
    const raw = inputAt(l.patch) >= 0 && clip.take
      ? placed ? ' The raw input is stretched with the anchors.' : ' The raw input plays at the timing it was performed: the take has no placement to stretch it by.'
      : '';
    return clip.flex?.on ? `${what}${raw}` : 'Off: this layer plays with the timing you performed. Quantize, or On, puts it on the grid.';
  }

  /** Change the selected clip's Feel. */
  function setFlex(change: (f: Flex) => Flex): void {
    const sec = section();
    const l = layer();
    const clip = sec && l ? sec.clips[l.id] : undefined;
    if (!sec || !l || !clip) return;
    const grid = clip.timeSnap > 0 ? clip.timeSnap : PPQ / 4;
    const f = change(clip.flex ?? { ...quantizeFlex(undefined, grid), on: false });
    if (app.run(() => app.store.dispatch('setFlex', { section: sec.id, layer: l.id, flex: f }))) acted('quantize');
  }

  num('flexOn').addEventListener('change', () => setFlex((f) => ({ ...f, on: num('flexOn').checked })));
  $<HTMLSelectElement>('flexGrid').addEventListener('change', () => {
    const g = Number($<HTMLSelectElement>('flexGrid').value);
    setFlex((f) => ({ ...f, grid: g, catch: f.catch === f.grid / 2 ? g / 2 : f.catch, feel: f.feel.kind === 'swing' ? { ...f.feel, unit: g } : f.feel }));
  });
  num('flexTriplets').addEventListener('change', () => setFlex((f) => ({ ...f, triplets: num('flexTriplets').checked })));
  $<HTMLSelectElement>('flexAudio').addEventListener('change', () => setFlex((f) => ({ ...f, audio: $<HTMLSelectElement>('flexAudio').value === 'hits' ? 'hits' : 'smooth' })));
  $<HTMLSelectElement>('flexFeel').addEventListener('change', () => {
    const swing = $<HTMLSelectElement>('flexFeel').value === 'swing';
    setFlex((f) => ({ ...f, feel: swing ? { kind: 'swing', amount: Number(num('flexSwing').value) / 100 || 0.58, unit: f.grid } : { kind: 'straight' } }));
  });
  num('flexSwing').addEventListener('change', () => {
    const amount = Math.min(0.75, Math.max(0.5, Number(num('flexSwing').value) / 100 || 0.5));
    setFlex((f) => (f.feel.kind === 'swing' ? { ...f, feel: { ...f.feel, amount } } : f));
  });
  num('flexStrength').addEventListener('input', () => {
    const t = `${num('flexStrength').value}%`;
    $('flexStrengthOut').textContent = t;
    num('flexStrength').setAttribute('aria-valuetext', t);
  });
  num('flexStrength').addEventListener('change', () => setFlex((f) => ({ ...f, strength: Number(num('flexStrength').value) / 100 })));
  num('flexCatch').addEventListener('change', () => {
    const sec = section();
    const ms = Math.max(0, Number(num('flexCatch').value) || 0);
    if (sec) setFlex((f) => ({ ...f, catch: (ms / 1000) * sectionUnitsPerSec(sec) }));
  });
  $('flexKit').querySelectorAll('input').forEach((el, k) => el.addEventListener('change', () => {
    const v = Math.min(1, Math.max(0, Number(el.value) / 100 || 0));
    setFlex((f) => {
      const s = [...(f.slotStrength ?? [1, 1, 1, 1])];
      s[k] = v;
      return { ...f, slotStrength: s };
    });
  }));

  const meterRow = new MeterRow(app, () => section(), () => layer(), () => {});

  function pushTune(l: Layer, patch: Partial<TuneFields>): void {
    const host = app.host;
    const i = app.doc.layers.findIndex((x) => x.id === l.id);
    if (!host || i < 0) return;
    const t = { ...l.tune, ...patch };
    host.setTune(i, TUNE_SNAP, t.snap);
    host.setTune(i, TUNE_SPEED, t.speedMs);
    host.setTune(i, TUNE_SLIDES, t.slides);
    host.setTune(i, TUNE_VIBRATO, t.vibrato);
    host.setTune(i, TUNE_ROOT, t.root);
    host.setTune(i, TUNE_SCALE, t.scale);
    host.setTune(i, TUNE_REF_CENTS, t.refCents);
    host.setTune(i, TUNE_OCTAVE, t.octave);
  }

  app.refreshAll = () => {
    app.ui.fit(app.doc);
    renderLayers();
    renderPattern();
    renderSound();
    renderChrome();
    renderScopes();
    timeline.invalidate();
  };
  app.ui.subscribe(() => app.refreshAll());

  let opened = false;
  session.onChange((doc, kind) => {
    if (kind === 'swap') {
      // Nothing on screen belongs to the project that was open: its message and its last capture
      // go. The first project of the page keeps the page's opening message.
      if (opened) { $('capStatus').textContent = ''; setNext(); }
      opened = true;
      if (ribbonCanvas instanceof HTMLCanvasElement) {
        ribbonCanvas.getContext('2d')?.clearRect(0, 0, ribbonCanvas.width, ribbonCanvas.height);
        ribbonCanvas.parentElement!.classList.remove('drawn');
      }
      app.ui.selection = { layerId: '', ids: [] };
      app.ui.marker = null;
      app.ui.sectionId = '';
      app.ui.layerId = '';
      cursor = { row: 0, col: 0 };
      if (app.host) {
        app.host.stop();
        void app.sync.request(doc).then(() => { pushMetro(doc); app.host?.seek(0, 0); });
      }
    } else {
      app.lastRequest = app.sync.request(app.rec.overlay(doc));
      pushMetro(doc);
    }
    app.refreshAll();
  });
  app.sync.framesFor = (take) => session.framesFor(take);
  app.sync.grainFor = (l) => session.grainFor(l);
  app.sync.audioFor = (t) => session.audioFor(t);
  app.sync.anchorsFor = (t) => session.anchorsFor(t);
  app.sync.noteCurvesFor = (t) => session.noteCurvesFor(t);
  app.sync.onPass = (r) => {
    if (r.errors.length) app.fail(`Engine: ${r.errors.join('; ')}`);
    timeline.invalidate();
  };

  // ---- pattern editing

  function addAtCursor(): void {
    const sec = section();
    const l = app.doc.layers[cursor.col];
    if (!sec || !l) return;
    app.ui.layerId = l.id;
    const view = cellView(sec, l, cursor.row);
    if (view.eventId) { app.ui.select(l.id, [view.eventId]); return; }
    const t = rowStart(sec, cursor.row);
    const step = sec.feel === 'grid' ? PPQ / STEPS_PER_BEAT : 0.25;
    if (l.kind === 'beat') {
      const id = newId('h');
      if (app.run(() => app.store.dispatch('addHit', { section: sec.id, layer: l.id, hit: { id, t, dur: 200, slot: 0, strength: 0.8, shape: SHAPE } }))) {
        app.ui.select(l.id, [id]);
        if (!app.host) $('capStatus').textContent = 'Hit added. Press Play, or Space, to hear it.';
        announce(`Added kick on ${l.name}, row ${cursor.row + 1}`);
        acted('hit');
      }
    } else {
      const id = newId('n');
      if (app.run(() => app.store.dispatch('addNote', { section: sec.id, layer: l.id, note: { id, t, dur: step, cents: 4800, hard: 0.35 } }))) {
        app.ui.select(l.id, [id]);
        if (!app.host) $('capStatus').textContent = 'Note added. Press Play, or Space, to hear it.';
        announce(`Added C4 on ${l.name}, row ${cursor.row + 1}`);
        acted('note');
      }
    }
  }

  function deleteAtCursor(): void {
    const sec = section();
    const l = app.doc.layers[cursor.col];
    if (!sec || !l) return;
    const ids = app.ui.selection.layerId === l.id && app.ui.selection.ids.length ? app.ui.selection.ids : [];
    const view = cellView(sec, l, cursor.row);
    const use = ids.length ? ids : view.eventId ? [view.eventId] : [];
    if (!use.length) return;
    if (l.kind === 'beat') {
      if (app.run(() => app.store.dispatch('deleteHits', { section: sec.id, layer: l.id, ids: use }))) {
        announce(`Removed ${use.length === 1 ? 'hit' : `${use.length} hits`} from ${l.name}`);
      }
    } else if (app.run(() => app.store.dispatch('deleteNotes', { section: sec.id, layer: l.id, ids: use }))) {
      announce(`Removed ${use.length === 1 ? 'note' : `${use.length} notes`} from ${l.name}`);
    }
  }

  $('pattern').addEventListener('keydown', (e) => {
    if (typingIn(e.target) && e.target !== $('pattern')) return;
    const rows = rowCount(section() ?? app.doc.sections[0]);
    const cols = app.doc.layers.length;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const sec = section();
        const l = app.doc.layers[cursor.col];
        const cellId = sec && l ? cellView(sec, l, cursor.row).eventId : null;
        const selIds = app.ui.selection.layerId === l?.id && app.ui.selection.ids.length ? app.ui.selection.ids : cellId ? [cellId] : [];
        if (sec && l && selIds.length) {
          e.preventDefault();
          if (l.kind === 'beat') {
            const clip = sec.clips[l.id];
            const hit = clip?.kind === 'beat' ? clip.hits.find((h) => h.id === selIds[0]) : undefined;
            if (hit) {
              const slot = Math.max(0, Math.min(3, hit.slot + (e.key === 'ArrowUp' ? -1 : 1)));
              if (app.run(() => app.store.dispatch('setHitSlot', { section: sec.id, layer: l.id, ids: selIds, slot }))) {
                announce(`Set hit to ${['kick', 'snare', 'hat', 'open'][slot] ?? `slot ${slot + 1}`}`);
              }
            }
          } else if (app.run(() => app.store.dispatch('moveNotes', { section: sec.id, layer: l.id, ids: selIds, dt: 0, dcents: e.key === 'ArrowUp' ? 100 : -100 }))) {
            const nowSec = section();
            const nowL = app.doc.layers[cursor.col];
            const label = nowSec && nowL ? cellView(nowSec, nowL, cursor.row).label : '';
            announce(label ? `Moved note to ${label}` : `Moved note ${e.key === 'ArrowUp' ? 'up' : 'down'} a semitone`);
          }
        }
        return;
      }
      e.preventDefault();
      if (e.key === 'ArrowUp') cursor.row = (cursor.row + rows - 1) % rows;
      if (e.key === 'ArrowDown') cursor.row = (cursor.row + 1) % rows;
      if (e.key === 'ArrowLeft') cursor.col = (cursor.col + cols - 1) % cols;
      if (e.key === 'ArrowRight') cursor.col = (cursor.col + 1) % cols;
      app.ui.layerId = app.doc.layers[cursor.col]?.id ?? app.ui.layerId;
      app.ui.changed();
      return;
    }
    if (e.key === 'Enter') { e.preventDefault(); addAtCursor(); }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteAtCursor(); }
    if (e.key >= '1' && e.key <= '4') {
      const sec = section();
      const l = app.doc.layers[cursor.col];
      const cellId = sec && l ? cellView(sec, l, cursor.row).eventId : null;
      const ids = app.ui.selection.layerId === l?.id && app.ui.selection.ids.length ? app.ui.selection.ids : cellId ? [cellId] : [];
      if (sec && l?.kind === 'beat' && ids.length) {
        const slot = Number(e.key) - 1;
        if (app.run(() => app.store.dispatch('setHitSlot', { section: sec.id, layer: l.id, ids, slot }))) {
          announce(`Set hit to ${['kick', 'snare', 'hat', 'open'][slot] ?? `slot ${slot + 1}`}`);
        }
      }
    }
  });

  // ---- transport and metronome

  /** Play from the start of the selected section. The first press opens the audio. */
  async function playFromTop(): Promise<void> {
    const host = await wake();
    if (!host) return;
    await host.ctx.resume();
    const i = Math.max(0, app.doc.sections.findIndex((s) => s.id === app.ui.sectionId));
    host.seek(i, 0);
    host.play();
    if (songIsEmpty(app.doc)) {
      $('capStatus').textContent = app.doc.metro?.on
        ? 'The song is empty, so only the click plays. Hum a line or open a demo to hear more.'
        : 'Nothing to hear yet: the song is empty. Hum a line or open a demo.';
    }
    acted('play');
  }
  /** One button and one key: play from the top of the section, or stop. */
  function togglePlay(): void {
    if (app.host && app.readMeters()?.[M_PLAYING] === 1) app.host.stop();
    else void playFromTop();
  }
  btn('play').addEventListener('click', togglePlay);
  btn('secPrev').addEventListener('click', () => stepSection(-1));
  btn('secNext').addEventListener('click', () => stepSection(1));
  function stepSection(d: number): void {
    const n = app.doc.sections.length;
    const i = app.doc.sections.findIndex((s) => s.id === app.ui.sectionId);
    goSection(app.doc.sections[(i + d + n) % n]);
  }
  $<HTMLSelectElement>('secPick').addEventListener('change', () => {
    const v = $<HTMLSelectElement>('secPick').value;
    if (v === '+') btn('addSection').click();
    else goSection(app.doc.sections.find((s) => s.id === v));
  });
  function goSection(next: Project['sections'][number] | undefined): void {
    if (!next) return;
    app.ui.sectionId = next.id;
    cursor.row = 0;
    app.ui.changed();
    if (app.host) app.host.seek(app.doc.sections.findIndex((s) => s.id === next.id), 0);
  }
  num('bpm').addEventListener('change', () => {
    const sec = section();
    if (!sec) return;
    const bpm = Number(num('bpm').value);
    app.run(() => app.store.dispatch('setSection', { id: sec.id, bpm }));
  });
  num('secRename').addEventListener('change', () => {
    const sec = section();
    const name = num('secRename').value.trim();
    if (!sec || !name) { if (sec) num('secRename').value = sec.name; return; }
    app.run(() => app.store.dispatch('setSection', { id: sec.id, name }));
  });
  num('beats').addEventListener('change', () => {
    const sec = section();
    const beats = Number(num('beats').value);
    if (!sec || !(beats > 0)) return;
    app.run(() => app.store.dispatch('setSection', { id: sec.id, beats }));
  });
  num('seconds').addEventListener('change', () => {
    const sec = section();
    const seconds = Number(num('seconds').value);
    if (!sec || !(seconds > 0)) return;
    app.run(() => app.store.dispatch('setSection', { id: sec.id, seconds }));
  });
  num('repeats').addEventListener('change', () => {
    const sec = section();
    const repeats = Number(num('repeats').value);
    if (!sec || !Number.isInteger(repeats) || repeats < 1) { if (sec) num('repeats').value = String(sec.repeats); return; }
    app.run(() => app.store.dispatch('setSection', { id: sec.id, repeats }));
  });
  $<HTMLSelectElement>('feel').addEventListener('change', () => {
    const sec = section();
    const feel = $<HTMLSelectElement>('feel').value;
    if (!sec || (feel !== 'grid' && feel !== 'free')) return;
    app.run(() => app.store.dispatch('setSection', { id: sec.id, feel }));
    acted('feel');
  });
  num('ramp').addEventListener('change', () => {
    const sec = section();
    const rampMs = Number(num('ramp').value);
    if (!sec || !(rampMs >= 0)) { if (sec) num('ramp').value = String(sec.rampMs); return; }
    app.run(() => app.store.dispatch('setSection', { id: sec.id, rampMs }));
  });
  btn('secEarlier').addEventListener('click', () => {
    const sec = section();
    const i = app.doc.sections.findIndex((s) => s.id === sec?.id);
    if (sec && i > 0) app.run(() => app.store.dispatch('moveSection', { id: sec.id, to: i - 1 }));
  });
  btn('secLater').addEventListener('click', () => {
    const sec = section();
    const i = app.doc.sections.findIndex((s) => s.id === sec?.id);
    if (sec && i >= 0 && i < app.doc.sections.length - 1) app.run(() => app.store.dispatch('moveSection', { id: sec.id, to: i + 1 }));
  });
  btn('loop').addEventListener('click', () => {
    app.run(() => app.store.dispatch('setLoop', { loop: !app.doc.loop }));
    acted('loop');
  });
  num('metroBar').addEventListener('change', () => {
    const bar = Number(num('metroBar').value);
    if (!Number.isInteger(bar) || bar < 1 || bar > 32) {
      num('metroBar').value = String(app.doc.metro?.bar ?? 4);
      return;
    }
    app.run(() => app.store.dispatch('setMetro', { bar }));
  });
  num('layerName').addEventListener('change', () => {
    const l = layer();
    const name = num('layerName').value.trim();
    if (!l || !name) { if (l) num('layerName').value = l.name; return; }
    if (app.run(() => app.store.dispatch('setLayer', { id: l.id, name }))) acted('layer');
  });
  btn('removeLayer').addEventListener('click', () => {
    const l = layer();
    if (!l || app.doc.layers.length < 2) return;
    if (app.run(() => app.store.dispatch('removeLayer', { id: l.id }))) $('capStatus').textContent = `Removed the layer ${l.name}. Undo brings it back.`;
  });
  $<HTMLSelectElement>('zoom').addEventListener('change', () => {
    const z = Number($<HTMLSelectElement>('zoom').value);
    app.ui.zoom = Number.isFinite(z) && z > 0 ? z : 1;
    timeline.invalidate();
    acted('quantize');
  });
  $<HTMLSelectElement>('snap').addEventListener('change', () => {
    const sec = section();
    const l = layer();
    if (!sec || !l) return;
    const timeSnap = Number($<HTMLSelectElement>('snap').value);
    if (!sec.clips[l.id]) return;
    app.run(() => app.store.dispatch('setClipFields', { section: sec.id, layer: l.id, timeSnap }));
  });
  btn('quantize').addEventListener('click', () => {
    const sec = section();
    const l = layer();
    if (!sec || !l) return;
    const clip = sec.clips[l.id];
    if (!clip) { app.fail(`${l.name} has nothing to quantize in this section yet.`); return; }
    if (sec.feel !== 'grid') { app.fail('Quantize needs a grid section; free sections have no grid.'); return; }
    // Quantize turns Feel on at full strength with the Snap value as the grid (docs/quant.md): the
    // notes keep their played timing and the clip plays them on the grid.
    const grid = clip.timeSnap > 0 ? clip.timeSnap : PPQ / 4;
    if (app.run(() => app.store.dispatch('setFlex', { section: sec.id, layer: l.id, flex: quantizeFlex(clip.flex, grid) }))) {
      $<HTMLDetailsElement>('flexBox').open = true;
      $('capStatus').textContent = 'Quantized: it now plays on the grid. Strength, under Feel, lets some of your own timing back in.';
      setNext(NEXT_SOUND);
      acted('quantize');
    }
  });
  btn('dupSection').addEventListener('click', () => {
    const sec = section();
    if (!sec) return;
    const i = app.doc.sections.findIndex((s) => s.id === sec.id);
    if (app.run(() => app.store.dispatch('duplicateSection', { id: sec.id }))) {
      const copy = app.doc.sections[i + 1];
      if (copy) { app.ui.sectionId = copy.id; app.ui.changed(); }
    }
  });
  btn('removeSection').addEventListener('click', () => {
    const sec = section();
    if (!sec || app.doc.sections.length < 2) return;
    const i = app.doc.sections.findIndex((s) => s.id === sec.id);
    if (!app.run(() => app.store.dispatch('removeSection', { id: sec.id }))) return;
    $('capStatus').textContent = `Removed section ${sec.name}. Undo brings it back.`;
    const next = app.doc.sections[Math.min(i, app.doc.sections.length - 1)];
    if (next) { app.ui.sectionId = next.id; app.ui.changed(); }
  });
  num('roundTrip').addEventListener('change', () => {
    const v = Number(num('roundTrip').value);
    capture.roundTripMs = Number.isFinite(v) ? Math.max(0, Math.min(400, v)) : 30;
    num('roundTrip').value = String(capture.roundTripMs);
  });
  btn('metro').addEventListener('click', () => {
    const on = !(app.doc.metro?.on);
    app.run(() => app.store.dispatch('setMetro', { on }));
    acted('metro');
  });
  num('metroLevel').addEventListener('input', () => {
    const m = app.doc.metro ?? defaultMetro();
    const lv = Number(num('metroLevel').value);
    num('metroLevel').setAttribute('aria-valuetext', `${lv}%`);
    $('metroLevelOut').textContent = `${lv}%`;
    const level = lv / 100;
    const i = Math.max(0, app.doc.layers.findIndex((l) => l.id === m.layerId));
    app.host?.setMetro(m.on, level, m.voice, i, m.slot, playedBar(app.doc, playingSection(app.doc)));
  });
  num('metroLevel').addEventListener('change', () => {
    app.run(() => app.store.dispatch('setMetro', { level: Number(num('metroLevel').value) / 100 }));
  });
  btn('metroVoice').addEventListener('click', () => {
    const m: Metro = app.doc.metro ?? defaultMetro();
    const voice = m.voice === 'tick' ? 'kit' : 'tick';
    const beat = app.doc.layers.find((l) => l.kind === 'beat' && l.id === app.ui.layerId) ?? app.doc.layers.find((l) => l.kind === 'beat');
    app.run(() => app.store.dispatch('setMetro', { voice, layerId: beat?.id ?? m.layerId, slot: m.slot }));
  });
  btn('undo').addEventListener('click', doUndo);
  btn('redo').addEventListener('click', doRedo);

  const addLayer = (kind: 'melody' | 'beat' | 'texture') => {
    const at = app.doc.layers.length;
    if (!app.run(() => app.store.dispatch('addLayer', { kind }))) return;
    const added = app.doc.layers[at];
    if (!added) return;
    app.ui.layerId = added.id;
    cursor.col = at;
    app.ui.changed();
  };
  btn('addMelody').addEventListener('click', () => addLayer('melody'));
  btn('addBeat').addEventListener('click', () => addLayer('beat'));
  btn('addTexture').addEventListener('click', () => addLayer('texture'));
  btn('addSection').addEventListener('click', () => {
    const sec = section();
    if (app.run(() => app.store.dispatch('addSection', { after: sec?.id, feel: 'grid', beats: sec?.beats ?? 8, bpm: sec?.bpm ?? 100 }))) {
      const i = sec ? app.doc.sections.findIndex((s) => s.id === sec.id) + 1 : app.doc.sections.length - 1;
      const next = app.doc.sections[i];
      if (next) { app.ui.sectionId = next.id; app.ui.changed(); }
    }
  });

  // ---- sound, states, influence, morph

  const tuneRoot = $<HTMLSelectElement>('tuneRoot');
  const tuneScale = $<HTMLSelectElement>('tuneScale');
  NOTE_NAMES.forEach((n, i) => tuneRoot.append(new Option(n, String(i))));
  SCALES.forEach((n, i) => tuneScale.append(new Option(n, String(i))));
  const tuneRanges: { id: string; label: string; key: keyof TuneFields; min: number; max: number; scale: number }[] = [
    { id: 'tuneSnap', label: 'Pitch snap', key: 'snap', min: 0, max: 100, scale: 100 },
    { id: 'tuneSpeed', label: 'Speed', key: 'speedMs', min: 0, max: 250, scale: 1 },
    { id: 'tuneVibrato', label: 'Vibrato', key: 'vibrato', min: 0, max: 200, scale: 100 },
    { id: 'tuneLevel', label: 'Level', key: 'levelOut', min: 0, max: 100, scale: 100 },
  ];
  for (const spec of tuneRanges) {
    const label = document.createElement('label');
    const title = document.createElement('span');
    title.textContent = spec.label;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.id = spec.id;
    input.setAttribute('aria-label', `${spec.label} of the recorded pitch`);
    const commit = (live: boolean) => {
      const l = layer();
      if (!l) return;
      const value = Number(input.value) / spec.scale;
      const tune = { [spec.key]: value } as Partial<TuneFields>;
      pushTune(l, tune);
      if (!live && app.run(() => app.store.dispatch('setLayer', { id: l.id, tune }))) acted('tune');
    };
    input.addEventListener('input', () => commit(true));
    input.addEventListener('change', () => commit(false));
    label.append(title, input, readout(input, spec.key === 'speedMs' ? (v) => `${v} ms` : pct));
    $('tuneRanges').append(label);
  }
  function commitTune(tune: Partial<TuneFields>): void {
    const l = layer();
    if (!l) return;
    pushTune(l, tune);
    if (app.run(() => app.store.dispatch('setLayer', { id: l.id, tune }))) acted('tune');
  }
  $<HTMLSelectElement>('tuneSlides').addEventListener('change', () => {
    const v = Number($<HTMLSelectElement>('tuneSlides').value);
    if (v === 0 || v === 1 || v === 2) commitTune({ slides: v });
  });
  tuneRoot.addEventListener('change', () => commitTune({ root: Number(tuneRoot.value) }));
  tuneScale.addEventListener('change', () => commitTune({ scale: Number(tuneScale.value) }));
  num('tuneOctave').addEventListener('change', () => {
    const octave = Number(num('tuneOctave').value);
    if (!Number.isInteger(octave) || octave < -4 || octave > 4) {
      const l = layer();
      if (l) num('tuneOctave').value = String(l.tune.octave);
      return;
    }
    commitTune({ octave });
  });
  btn('fillTune').addEventListener('click', () => {
    const l = layer();
    const sec = section();
    const id = sec && l ? sec.clips[l.id]?.take : '';
    const take = id ? app.doc.takes[id] : undefined;
    if (!l || !take) { app.fail('This layer has no take to fill Tune from.'); return; }
    commitTune(tuneFromTake(take));
  });

  $<HTMLSelectElement>('preset').addEventListener('change', () => {
    const l = layer();
    const v = $<HTMLSelectElement>('preset').value;
    if (!l || !v) return;
    const p = (v[0] === 'f' ? factory : userPresets)[Number(v.slice(1))];
    if (p) app.run(() => app.store.dispatch('loadPreset', { layer: l.id, state: app.ui.editState(l).id, preset: p }));
  });
  btn('savePreset').addEventListener('click', () => {
    const l = layer();
    if (!l) return;
    const name = prompt('Name of the preset', l.name)?.trim();
    if (!name) return;
    const p = presetFromLayer(l, app.ui.editState(l), name);
    const same = userPresets.findIndex((x) => x.name === name && x.kind === p.kind);
    if (same >= 0 && !confirm(`Replace your preset "${name}"?`)) return;
    if (same >= 0) userPresets[same] = p;
    else userPresets.push(p);
    void keepPresets().then(() => app.refreshAll());
  });
  btn('exportPreset').addEventListener('click', () => {
    const l = layer();
    if (!l) return;
    const v = $<HTMLSelectElement>('preset').value;
    const named = v ? (v[0] === 'f' ? factory : userPresets)[Number(v.slice(1))]?.name : undefined;
    const p = presetFromLayer(l, app.ui.editState(l), named ?? l.name);
    download(new Blob([presetText(p)], { type: 'application/json' }), presetFileName(p.name).replace(/\.json$/, '.earworm-patch.json'));
  });
  $<HTMLInputElement>('importPreset').addEventListener('change', async () => {
    const input = $<HTMLInputElement>('importPreset');
    const file = input.files?.[0];
    input.value = '';
    const l = layer();
    if (!file || !l) return;
    let p: PresetFile;
    try {
      p = parsePreset(JSON.parse(await file.text()));
    } catch (e) {
      app.fail(e instanceof SyntaxError ? `${file.name} is not a preset file.` : e instanceof Error ? e.message : String(e));
      return;
    }
    userPresets = [...userPresets.filter((x) => !(x.name === p.name && x.kind === p.kind)), p];
    await keepPresets();
    if ((p.kind === 'beat') === (l.kind === 'beat')) app.run(() => app.store.dispatch('loadPreset', { layer: l.id, state: app.ui.editState(l).id, preset: p }));
    else app.fail(`"${p.name}" is saved under Yours; it is ${p.kind === 'beat' ? 'a kit, for a beat layer' : 'for a melody or texture layer'}.`);
    app.refreshAll();
  });
  num('level').addEventListener('input', () => {
    const l = layer();
    const i = app.doc.layers.findIndex((x) => x.id === l?.id);
    if (i >= 0) app.host?.setLayer(i, LAYER_LEVEL, Number(num('level').value));
    if (l) app.rec.move(l.id, 'layer.level', Number(num('level').value));
  });
  num('level').addEventListener('change', () => {
    const l = layer();
    if (l && !app.rec.recording) app.run(() => app.store.dispatch('setLayer', { id: l.id, level: Number(num('level').value) }));
  });
  num('pan').addEventListener('input', () => {
    const l = layer();
    const pan = Number(num('pan').value) / 100;
    const pTxt = panLabel(pan);
    $('panRead').textContent = pTxt;
    num('pan').setAttribute('aria-valuetext', pTxt === 'C' ? 'Center' : pTxt);
    const i = app.doc.layers.findIndex((x) => x.id === l?.id);
    if (i >= 0) app.host?.setLayer(i, LAYER_PAN, pan);
    if (l) app.rec.move(l.id, 'layer.pan', pan);
  });
  num('pan').addEventListener('change', () => {
    const l = layer();
    if (l && !app.rec.recording) app.run(() => app.store.dispatch('setLayer', { id: l.id, pan: Number(num('pan').value) / 100 }));
  });
  btn('mute').addEventListener('click', () => {
    const l = layer();
    if (l) app.run(() => app.store.dispatch('setLayer', { id: l.id, mute: !l.mute }));
  });

  function macroValues(l: Layer, k: number, v: number): number[] {
    const out = app.ui.editState(l).macros.slice();
    while (out.length < N_MACROS) out.push(0.5);
    out[k] = v;
    return out;
  }
  const macroBox = $('macros');
  MACRO_NAMES.forEach((name, k) => {
    const label = document.createElement('label');
    const title = document.createElement('span');
    title.textContent = name;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = '0';
    input.max = '100';
    input.step = '1';
    input.id = `macro-${k}`;
    input.setAttribute('aria-label', `${name} macro`);
    input.addEventListener('input', () => {
      const l = layer();
      if (!l) return;
      const macros = macroValues(l, k, Number(input.value) / 100);
      app.rec.move(l.id, `macro${k + 1}`, Number(input.value) / 100);
      app.previewDoc((d) => applyOps(d, commands.setState(d, { layer: l.id, id: app.ui.editState(l).id, macros })).doc);
    });
    input.addEventListener('change', () => {
      const l = layer();
      // While a pass records, where the hand leaves it is committed with the pass.
      if (!l || app.rec.recording) return;
      const macros = macroValues(l, k, Number(input.value) / 100);
      if (app.run(() => app.store.dispatch('setState', { layer: l.id, id: app.ui.editState(l).id, macros }))) acted('macro');
    });
    label.append(title, input, readout(input, (v) => String(v)));
    macroBox.append(label);
  });

  const gestureBox = $('gestures');
  const gestures: { key: keyof GestureDepth; label: string; field: number }[] = [
    { key: 'loud', label: 'Loud', field: LAYER_DEPTH_LOUD },
    { key: 'open', label: 'Open', field: LAYER_DEPTH_OPEN },
    { key: 'hard', label: 'Hard', field: LAYER_DEPTH_HARD },
    { key: 'breath', label: 'Breath', field: LAYER_DEPTH_BREATH },
    { key: 'mouth', label: 'Mouth', field: LAYER_DEPTH_MOUTH },
  ];
  for (const g of gestures) {
    const label = document.createElement('label');
    const title = document.createElement('span');
    title.textContent = g.label;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = '0';
    input.max = '100';
    input.step = '1';
    input.id = `gesture-${g.key}`;
    input.setAttribute('aria-label', `${g.label} gesture depth`);
    input.addEventListener('input', () => {
      const l = layer();
      const i = app.doc.layers.findIndex((x) => x.id === l?.id);
      if (i >= 0) app.host?.setLayer(i, g.field, Number(input.value) / 100);
    });
    input.addEventListener('change', () => {
      const l = layer();
      if (!l) return;
      if (app.run(() => app.store.dispatch('setLayer', { id: l.id, depth: { [g.key]: Number(input.value) / 100 } }))) acted('gesture');
    });
    label.append(title, input, readout(input, pct));
    gestureBox.append(label);
  }
  {
    const label = document.createElement('label');
    const title = document.createElement('span');
    title.textContent = 'Follow';
    const input = document.createElement('input');
    input.type = 'range';
    input.min = '0';
    input.max = '100';
    input.step = '1';
    input.id = 'gesture-follow';
    input.setAttribute('aria-label', 'How far a hit follows the sung shape');
    input.addEventListener('input', () => {
      const l = layer();
      const i = app.doc.layers.findIndex((x) => x.id === l?.id);
      if (i >= 0) app.host?.setLayer(i, LAYER_FOLLOW, Number(input.value) / 100);
    });
    input.addEventListener('change', () => {
      const l = layer();
      if (l && app.run(() => app.store.dispatch('setLayer', { id: l.id, follow: Number(input.value) / 100 }))) acted('gesture');
    });
    label.append(title, input, readout(input, pct));
    gestureBox.append(label);
  }

  const kitSlot = $<HTMLSelectElement>('kitSlot');
  SLOT_NAMES.forEach((name, i) => kitSlot.append(new Option(`${i + 1} ${name}`, String(i))));
  async function useKitHit(signal: Float32Array, rate: number, name: string): Promise<void> {
    const l = layer();
    if (!l || l.kind !== 'beat') { app.fail('Pick a beat layer first.'); return; }
    const slot = Number(kitSlot.value);
    $('kitStatus').textContent = `Matching ${name}…`;
    const m = await (await app.matcher()).match(signal, rate, { decaying: true });
    const cents = m.pitched ? Math.max(0, Math.min(12000, Math.round(m.pitchCents))) : l.kit[slot]?.cents ?? 4800;
    if (app.run(() => app.store.dispatch('setKitSlot', { layer: l.id, slot, params: Array.from(m.target), cents }))) {
      $('kitStatus').textContent = `Slot ${slot + 1} (${SLOT_NAMES[slot]}) set from ${name}.`;
      acted('kit');
    }
  }
  $<HTMLInputElement>('kitFile').addEventListener('change', async () => {
    const input = $<HTMLInputElement>('kitFile');
    const file = input.files?.[0];
    if (!file) return;
    const wrap = input.closest('.file-button');
    input.disabled = true;
    wrap?.setAttribute('aria-busy', 'true');
    $('kitStatus').textContent = `Reading ${file.name}…`;
    try {
      const ctx = app.ctx ?? new AudioContext();
      const signal = await decodeBytes(ctx, await file.arrayBuffer());
      const rate = ctx.sampleRate;
      if (!app.ctx) void ctx.close();
      await useKitHit(signal, rate, file.name);
    } catch (e) {
      $('kitStatus').textContent = `Could not use ${file.name}.`;
      app.fail(e instanceof Error ? e.message : String(e));
    } finally {
      input.value = '';
      input.disabled = false;
      wrap?.removeAttribute('aria-busy');
    }
  });
  let kitClip: MicClip | null = null;
  holdButton(btn('kitRecord'), () => {
    const host = needMic('Hold Record one hit and make the sound.');
    if (!host) return;
    kitClip = new MicClip(host, host.sampleRate, MAX_SOURCE_S);
    $('kitStatus').textContent = 'Recording one hit…';
  }, () => {
    const c = kitClip;
    kitClip = null;
    if (!c) return;
    const sig = trimAndCap(c.read(), c.rate);
    if (sig.length < 0.05 * c.rate) { $('kitStatus').textContent = 'Too short. Hold while you make the hit.'; return; }
    void useKitHit(sig, c.rate, 'a hit').catch((e) => app.fail(e instanceof Error ? e.message : String(e)));
  });
  let kitHeld: { i: number; cents: number } | null = null;
  holdButton(btn('kitHear'), () => {
    const l = layer();
    if (!l || l.kind !== 'beat') { app.fail('Pick a beat layer first.'); return; }
    const i = app.doc.layers.findIndex((x) => x.id === l.id);
    const slot = Number(kitSlot.value);
    const cents = l.kit[slot]?.cents ?? 4800;
    kitHeld = { i, cents };
    soundHeld(() => kitHeld?.i === i && kitHeld.cents === cents, i, cents, slot);
  }, () => {
    if (kitHeld) app.host?.noteOff(kitHeld.i, kitHeld.cents);
    kitHeld = null;
  });
  $<HTMLSelectElement>('state').addEventListener('change', () => {
    const l = layer();
    if (l) app.ui.setEditState(l, $<HTMLSelectElement>('state').value);
  });
  num('stateName').addEventListener('change', () => {
    const l = layer();
    const name = num('stateName').value.trim();
    if (!l) return;
    const id = app.ui.editState(l).id;
    if (!name) { num('stateName').value = app.ui.editState(l).name; return; }
    if (app.run(() => app.store.dispatch('setState', { layer: l.id, id, name }))) acted('source');
  });
  btn('addState').addEventListener('click', () => {
    const l = layer();
    if (!l) return;
    if (app.run(() => app.store.dispatch('addState', { layer: l.id }))) {
      const added = app.doc.layers.find((x) => x.id === l.id)?.states.at(-1);
      if (added) app.ui.setEditState(l, added.id);
      acted('state');
    }
  });
  btn('copyState').addEventListener('click', () => {
    const l = layer();
    if (!l) return;
    const from = app.ui.editState(l).id;
    if (app.run(() => app.store.dispatch('addState', { layer: l.id, from }))) {
      const added = app.doc.layers.find((x) => x.id === l.id)?.states.at(-1);
      if (added) app.ui.setEditState(l, added.id);
      acted('state');
    }
  });
  btn('removeState').addEventListener('click', () => {
    const l = layer();
    if (!l || l.states.length < 2) return;
    const id = app.ui.editState(l).id;
    app.run(() => app.store.dispatch('removeState', { layer: l.id, id }));
  });
  btn('addMarker').addEventListener('click', () => {
    const sec = section();
    const l = layer();
    if (!sec || !l) return;
    const shape = $<HTMLSelectElement>('morphShape').value as MorphShape;
    const lenMs = Number(num('morphLen').value);
    const t = rowStart(sec, cursor.row);
    if (app.run(() => app.store.dispatch('addMorphMarker', { section: sec.id, layer: l.id, marker: { t, state: app.ui.editState(l).id, lenMs, shape } }))) acted('marker');
  });

  const aspectBox = $('aspects');
  for (const a of ASPECTS) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = `aspect-${a.bit}`;
    input.checked = true;
    input.addEventListener('change', () => {
      const l = layer();
      if (!l?.influence) return;
      let mask = 0;
      for (const x of ASPECTS) if ((document.getElementById(`aspect-${x.bit}`) as HTMLInputElement).checked) mask |= x.bit;
      app.run(() => app.store.dispatch('setInfluenceMask', { layer: l.id, mask }));
    });
    label.append(input, document.createTextNode(a.label));
    aspectBox.append(label);
  }
  readout(num('level'), (v) => `${v > 0 ? '+' : ''}${v} dB`, $<HTMLOutputElement>('levelRead'));
  readout(num('amount'), pct, $<HTMLOutputElement>('amountRead'));
  num('amount').addEventListener('input', () => {
    const l = layer();
    const i = app.doc.layers.findIndex((x) => x.id === l?.id);
    if (i >= 0) app.host?.setLayer(i, LAYER_INFLUENCE_AMOUNT, Number(num('amount').value) / 100);
  });
  num('amount').addEventListener('change', () => {
    const l = layer();
    if (!l) return;
    app.run(() => app.store.dispatch('setInfluenceAmount', { layer: l.id, state: app.ui.editState(l).id, amount: Number(num('amount').value) / 100 }));
  });
  btn('commit').addEventListener('click', () => {
    const l = layer();
    if (l?.influence) app.run(() => app.store.dispatch('commitInfluence', { layer: l.id, state: app.ui.editState(l).id }));
  });
  btn('clearInf').addEventListener('click', () => {
    const l = layer();
    if (l) app.run(() => app.store.dispatch('setInfluence', { layer: l.id, influence: null }));
  });

  async function commitMatch(layerId: string, signal: Float32Array, rate: number, name: string, m: Match): Promise<void> {
    const ref = `grain-${newId('s').slice(2)}`;
    try { await session.putGrain(ref, signal); } catch (e) { app.fail(e instanceof Error ? e.message : String(e)); }
    const l = app.doc.layers.find((x) => x.id === layerId);
    if (!l) return;
    const st = app.ui.editState(l);
    const influence: Influence = {
      target: Array.from(m.target), mask: 0x1f, source: ref, sourceName: name, sourceRate: rate,
      grain: grainRegion(m, signal.length), useSound: m.useSound,
    };
    app.runRestoring(() => app.store.batch('Set Influence', (run) => {
      run('setInfluence', { layer: layerId, influence });
      if (st.influenceAmount === 0) run('setInfluenceAmount', { layer: layerId, state: st.id, amount: 1 });
    }));
    acted('influence');
  }

  function previewTarget(l: Layer, target: ArrayLike<number>, amount: number, mask: number): void {
    const host = app.host;
    const i = app.doc.layers.findIndex((x) => x.id === l.id);
    if (!host || i < 0) return;
    vocabIndices(l.kind, l.patch).forEach((ix, k) => { for (const v of ix) host.setParam(i, v, target[k], SET_INFLUENCE); });
    host.setLayer(i, LAYER_INFLUENCE_AMOUNT, amount);
    host.setLayer(i, LAYER_INFLUENCE_MASK, mask);
    if (layerUsesStates(app.doc, l)) {
      app.previewDoc((d) => {
        const infl: Influence = { target: Array.from(target), mask, source: 'grain-live', sourceName: 'Listening', sourceRate: host.sampleRate, grain: null, useSound: false };
        const step = applyOps(d, commands.setInfluence(d, { layer: l.id, influence: infl }));
        return applyOps(step.doc, commands.setInfluenceAmount(step.doc, { layer: l.id, state: app.ui.editState(l).id, amount })).doc;
      });
    }
  }

  $<HTMLInputElement>('infFile').addEventListener('change', async () => {
    const input = $<HTMLInputElement>('infFile');
    const file = input.files?.[0];
    const l = layer();
    if (!file || !l) return;
    const wrap = input.closest('.file-button');
    input.disabled = true;
    wrap?.setAttribute('aria-busy', 'true');
    try {
      $('infStatus').textContent = `Decoding ${file.name}…`;
      const ctx = app.ctx ?? new AudioContext();
      const signal = await decodeFile(ctx, file);
      const rate = ctx.sampleRate;
      if (!app.ctx) void ctx.close();
      $('infStatus').textContent = 'Matching…';
      const m = await (await app.matcher()).match(signal, rate);
      await commitMatch(l.id, signal, rate, file.name, m);
    } catch (e) {
      $('infStatus').textContent = `Could not match ${file.name}.`;
      app.fail(e instanceof Error ? e.message : String(e));
    } finally {
      input.value = '';
      input.disabled = false;
      wrap?.removeAttribute('aria-busy');
    }
  });

  holdButton(btn('listen'), () => {
    const l = layer();
    const host = needMic('Hold Listen and make the sound.');
    if (!host || !l) return;
    const clip = new MicClip(host, host.sampleRate, MAX_SOURCE_S);
    const amount = app.ui.editState(l).influenceAmount || 1;
    const live = liveMatch(() => clip.read(), { match: (sig, rate, opts) => app.matcher().then((mm) => mm.match(sig, rate, opts)) }, (m) => {
      const cur = app.doc.layers.find((x) => x.id === l.id);
      liveTarget = m.target;
      liveProvisional = m.provisional;
      if (cur) {
        previewTarget(cur, m.target, amount, cur.influence?.mask ?? 0x1f);
        paintMeters(m.target, stateVocab(cur, app.ui.editState(cur)), m.provisional);
      }
      $('infStatus').textContent = m.provisional ? 'Listening… motion is provisional.' : 'Listening…';
    }, { sampleRate: host.sampleRate, onError: (e) => app.fail(e.message) });
    listening = { layerId: l.id, clip, live };
  }, () => {
    const cur = listening;
    listening = null;
    liveTarget = null;
    if (!cur) return;
    void cur.live.finish().then((m) => commitMatch(cur.layerId, cur.clip.read(), cur.clip.rate, 'Listening', m)).catch((e) => app.fail(e instanceof Error ? e.message : String(e)));
  });

  num('useSound').addEventListener('change', async () => {
    const l = layer();
    const infl = l?.influence;
    if (!l || !infl) return;
    const data = session.grains.get(infl.source);
    if (!data) { app.fail('The source audio is not loaded yet.'); return; }
    try {
      const want = num('useSound').checked;
      const m = await (await app.matcher()).match(data, infl.sourceRate, { useSound: want });
      const next: Influence = { ...infl, target: Array.from(m.target), useSound: want, grain: want ? grainRegion(m, data.length) : infl.grain };
      app.run(() => app.store.dispatch('setInfluence', { layer: l.id, influence: next }));
    } catch (e) {
      app.fail(e instanceof Error ? e.message : String(e));
    }
  });

  async function fillSaved(): Promise<void> {
    try { savedList = await loadSources(); } catch { savedList = []; }
    const sel = $<HTMLSelectElement>('savedSource');
    sel.replaceChildren(...(savedList.length
      ? savedList.map((s, i) => new Option(`${s.name} (${(s.signal.length / s.sampleRate).toFixed(1)} s)`, String(i)))
      : [new Option('None saved', '')]));
    btn('useSaved').disabled = savedList.length === 0;
  }
  $<HTMLSelectElement>('savedSource').addEventListener('focus', () => { void fillSaved(); });
  btn('useSaved').addEventListener('click', async () => {
    const s = savedList[Number($<HTMLSelectElement>('savedSource').value)];
    const l = layer();
    if (!s || !l) { app.fail('No saved source. The Influence page keeps them.'); return; }
    try {
      $('infStatus').textContent = 'Matching…';
      const signal = trimAndCap(s.signal, s.sampleRate);
      const m = await (await app.matcher()).match(signal, s.sampleRate);
      await commitMatch(l.id, signal, s.sampleRate, s.name, m);
      acted('source');
    } catch (e) {
      app.fail(e instanceof Error ? e.message : String(e));
    }
  });
  void fillSaved();

  function stopSource(): void {
    const n = sourceNode;
    sourceNode = null;
    if (n) { n.onended = null; try { n.stop(); } catch { /* already stopped */ } n.disconnect(); }
    btn('playSource').textContent = 'Play source';
  }
  btn('playSource').addEventListener('click', async () => {
    if (sourceNode) { stopSource(); return; }
    const l = layer();
    const infl = l?.influence;
    if (!infl) { app.fail('This layer has no source.'); return; }
    await wake();
    const ctx = app.ctx;
    if (!ctx) return;
    await session.loadGrain(infl.source);
    const data = session.grains.get(infl.source);
    if (!data) { app.fail('The source audio is not loaded yet.'); return; }
    await ctx.resume();
    const buf = ctx.createBuffer(1, data.length, infl.sourceRate);
    buf.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.connect(ctx.destination);
    node.onended = () => { if (sourceNode === node) stopSource(); };
    node.start();
    sourceNode = node;
    btn('playSource').textContent = 'Stop source';
    acted('source');
  });
  let noteHeld: { i: number; cents: number } | null = null;
  holdButton(btn('holdNote'), () => {
    const l = layer();
    if (!l) return;
    const i = app.doc.layers.findIndex((x) => x.id === l.id);
    const cents = l.influence?.grain?.refCents ?? 4800;
    noteHeld = { i, cents };
    soundHeld(() => noteHeld?.i === i && noteHeld.cents === cents, i, cents, l.kind === 'beat' ? Number($<HTMLSelectElement>('kitSlot').value) : 0);
    acted('source');
  }, () => {
    if (noteHeld) app.host?.noteOff(noteHeld.i, noteHeld.cents);
    noteHeld = null;
  });

  $<HTMLSelectElement>('takeStack').addEventListener('change', () => {
    const sec = section();
    const l = layer();
    const take = $<HTMLSelectElement>('takeStack').value;
    if (!sec || !l || !take) return;
    if (app.run(() => app.store.dispatch('selectTake', { section: sec.id, layer: l.id, take }))) acted('take');
  });

  let teachClip: { clip: MicClip; f0: number } | null = null;
  holdButton(btn('teachSlot'), () => {
    const l = layer();
    if (!l || l.kind !== 'beat') { app.fail('Pick a beat layer first.'); return; }
    const host = needMic('Hold Teach and repeat one sound.');
    if (!host) return;
    teachClip = { clip: new MicClip(host, host.sampleRate, MAX_SOURCE_S), f0: host.framesTotal() };
    $('kitStatus').textContent = 'Teaching… repeat one sound.';
  }, () => {
    const held = teachClip;
    teachClip = null;
    const host = app.host;
    const l = layer();
    if (!held || !host || !l || !app.analysis) return;
    const c = held.clip;
    const signal = c.read();
    if (signal.length < 0.3 * c.rate) { $('kitStatus').textContent = 'Too short to teach. Hold a little longer.'; return; }
    const slot = Number($<HTMLSelectElement>('kitSlot').value);
    const nFrames = Math.max(1, Math.round(c.seconds * 100));
    const frames = host.readFrames(held.f0, nFrames);
    void app.analysis.secondPass(signal.slice(), c.rate, frames, { kind: 'beat' }).then((sp) => {
      taughtHits[slot] = sp.hits.map((h) => ({ ...h, slot }));
      const taught = teach(taughtHits);
      capture.taught = taught;
      const i = app.doc.layers.findIndex((x) => x.id === l.id);
      const m = meanLive(taughtHits[slot]);
      host.setLiveKit(i, slot, LIVE_KIT_TAUGHT, m && taught[slot] ? 1 : 0);
      if (m) {
        host.setLiveKit(i, slot, LIVE_KIT_BRIGHT, m[0]);
        host.setLiveKit(i, slot, LIVE_KIT_LOW, m[1]);
        host.setLiveKit(i, slot, LIVE_KIT_NOISE, m[2]);
      }
      $('kitStatus').textContent = `Slot ${slot + 1} taught from ${sp.hits.length} hits. The next beat take uses it.`;
      acted('teach');
    }).catch((e) => app.fail(e instanceof Error ? e.message : String(e)));
  });

  btn('measure').addEventListener('click', async () => {
    const button = btn('measure');
    if (!app.host || !app.stream) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      dialogNote('setupStatus', 'Turning the mic on…');
      const ok = await micOn('Press Measure again. Use headphones.');
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (ok) dialogNote('setupStatus', 'Mic is on. Put headphones near the mic and press Measure again.');
      else dialogNote('setupStatus', $('errorText').textContent || 'The microphone is not available. Allow it in your browser, then try again.', true);
      return;
    }
    const host = app.host;
    button.disabled = true;
    button.textContent = 'Measuring…';
    button.setAttribute('aria-busy', 'true');
    dialogNote('setupStatus', 'Playing five chirps… keep headphones near the mic.');
    $('capStatus').textContent = 'Measuring the mic timing: five chirps…';
    try {
      const r = await measureRoundTrip(host.ctx, app.stream);
      if (r.medianMs == null) {
        const msg = r.error ?? 'No chirp came back. Hold headphones closer to the mic and try again.';
        dialogNote('setupStatus', msg, true);
        return;
      }
      const ms = Math.max(0, Math.min(400, Math.round(r.medianMs)));
      capture.roundTripMs = ms;
      num('roundTrip').value = String(ms);
      const okMsg = `Mic timing set to ${ms} ms, from ${r.found} chirps. Takes now land on the beat.`;
      dialogNote('setupStatus', okMsg);
      $('capStatus').textContent = okMsg;
      $('deviceNote').hidden = true;
      acted('measure');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      dialogNote('setupStatus', msg, true);
    } finally {
      button.textContent = 'Measure';
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  });
  $<HTMLSelectElement>('bands').addEventListener('change', () => {
    const n = Number($<HTMLSelectElement>('bands').value);
    bands = n === 24 ? 24 : 16;
    const msg = bands === 16
      ? '16 bands. That is the song engine’s vowel bank.'
      : 'The song engine’s vowel bank is 16 bands. 24 is the Live page’s front end; takes here stay 16 so the frame stays one width.';
    dialogNote('setupStatus', msg);
    $('capStatus').textContent = msg;
    acted('bands');
  });
  navigator.mediaDevices?.addEventListener('devicechange', () => {
    if (capture.holding) capture.cancel();
    const note = $('deviceNote');
    note.hidden = false;
    note.textContent = 'The audio device changed. Capture is paused. Open Setup and press Measure again before the next take.';
  });

  // ---- capture and keys

  const CAPTURE_HINT = 'Hold Capture (or hold C) and sing.';
  /** Hold to capture. With the mic off, the press turns it on and the next hold records. */
  function captureDown(): void {
    if (!needMic(CAPTURE_HINT)) return;
    capture.start();
    acted('capture');
  }
  /** Start a recorded pass, or end the one that runs. The first press opens the audio. */
  function toggleRecord(): void {
    void wake().then((host) => {
      if (!host) return;
      capture.toggleRecord();
      acted('capture');
    });
  }
  holdButton(btn('capture'), captureDown, () => { void capture.end(); });
  // The start card's first button is the same hold: one press for the mic, then hold and hum.
  holdButton(btn('startSing'), captureDown, () => { void capture.end(); });
  btn('startDemo').addEventListener('click', async () => {
    await openDemo('melody');
    await playFromTop();
    $('capStatus').textContent = 'This is the Melody demo. Space stops and starts it. Try another Preset while it plays.';
  });
  btn('startLesson').addEventListener('click', () => { void startLesson(LESSONS[0]); });
  btn('record').addEventListener('click', toggleRecord);
  num('importTake').addEventListener('change', async () => {
    const input = num('importTake');
    const file = input.files?.[0];
    input.value = '';
    const sec = section();
    const l = layer();
    if (!file || !sec || !l) return;
    const wrap = input.closest('.file-button');
    input.disabled = true;
    wrap?.setAttribute('aria-busy', 'true');
    try {
      if (!(await wake())) return;
      await capture.importFile(file, l.id, sec.id);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      // The browser's own words for a file it cannot decode say nothing about which file or what to try.
      $('capStatus').textContent = '';
      app.fail(/decod/i.test(why) ? `${file.name} could not be read as audio. Try a WAV, MP3, M4A or OGG file.` : why);
    } finally {
      input.disabled = false;
      wrap?.removeAttribute('aria-busy');
    }
  });
  $<HTMLSelectElement>('laneTarget').addEventListener('change', () => {
    const l = layer();
    if (!l) return;
    timeline.laneShown.set(l.id, $<HTMLSelectElement>('laneTarget').value);
    timeline.invalidate();
    app.refreshAll();
  });
  btn('laneClear').addEventListener('click', () => {
    const l = layer();
    const sec = section();
    if (!l || !sec) return;
    const target = timeline.laneTarget(l, sec.clips[l.id]);
    if (target) app.run(() => app.store.dispatch('setLane', { section: sec.id, layer: l.id, target, points: null }));
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // Let native Esc close an open dialog or help popover without stopping playback.
      if (document.querySelector('dialog[open]') || document.querySelector(':popover-open')) return;
      if (perform.cancelLearn()) return;
      const playing = app.readMeters()?.[M_PLAYING] === 1;
      if (playing || capture.holding) app.host?.stop();
      else if (!$('error').hidden) app.clearError();
      return;
    }
    if (e.altKey && !e.metaKey && !e.ctrlKey && ['Digit1', 'Digit2', 'Digit3'].includes(e.code)) {
      e.preventDefault();
      const place = e.code === 'Digit1' ? 'pattern' : e.code === 'Digit2' ? 'sound' : 'perform';
      showPanel(place);
      $(`panel-${place}`).focus();
      return;
    }
    if (e.key === '?' && !typingIn(e.target) && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      $<HTMLDialogElement>('keysDialog').showModal();
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) doRedo();
      else doUndo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); doRedo(); return; }
    if (mod || e.altKey || typingIn(e.target) || document.querySelector('dialog:modal')) return;
    // One meaning per key (docs/UI1.md, question 1): Space plays and stops, hold C captures, R records a pass.
    if (e.code === 'KeyC') {
      e.preventDefault();
      if (e.repeat || capture.holding) return;
      captureDown();
      return;
    }
    if (e.code === 'KeyR') {
      e.preventDefault();
      if (!e.repeat) toggleRecord();
      return;
    }
    // On a button, a box or a tab, Space keeps its own meaning (press it); the pattern's cells are the exception.
    const onControl = e.target instanceof Element && !!e.target.closest('button:not(.cell), summary, a, input[type="checkbox"], input[type="radio"]');
    if (e.key !== ' ' || e.repeat || onControl) return;
    e.preventDefault();
    togglePlay();
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'KeyC' && capture.holding) void capture.end();
  });

  // ---- file

  async function copyBlobs(): Promise<Map<string, Float32Array>> {
    const out = new Map<string, Float32Array>();
    for (const ref of await session.blobs.list()) {
      const d = await session.blobs.get(ref);
      if (d) out.set(ref, d.slice());
    }
    return out;
  }
  async function writeBlobs(blobs: Map<string, Float32Array>, doc: Project): Promise<void> {
    for (const [ref, data] of blobs) {
      if (ref.startsWith('grain-')) await session.putGrain(ref, data);
      else await session.blobs.put(ref, data);
    }
    await Promise.all(Object.keys(doc.takes).map((id) => session.loadTake(id)));
    await app.sync.request(app.doc);
  }
  async function refreshOpenList(): Promise<void> {
    const sel = $<HTMLSelectElement>('openList');
    const rows = await db.list();
    sel.replaceChildren();
    for (const r of rows) {
      const o = document.createElement('option');
      o.value = r.id;
      // The time it was last changed tells two songs of one name apart.
      const when = new Date(r.updated).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      o.textContent = `${r.name || 'Untitled'} · ${r.id === app.doc.id ? 'open now' : when}`;
      if (r.id === app.doc.id) o.selected = true;
      sel.append(o);
    }
  }

  /** Open File, saying first where the song is kept. */
  async function openFile(): Promise<void> {
    dialogNote('fileStatus', '');
    await refreshOpenList();
    $('fileSaved').textContent = storageNote || (db.pending ? 'Saving the song in this browser…' : 'The song is saved in this browser as you work. Nothing is uploaded.');
    $<HTMLDialogElement>('fileDialog').showModal();
  }
  btn('fileBtn').addEventListener('click', () => { void openFile(); });
  // The song's name in the transport opens the same dialog with the name ready to type over.
  btn('projectName').addEventListener('click', () => { void openFile().then(() => num('projNameInput').select()); });
  num('projNameInput').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const name = num('projNameInput').value.trim();
    if (!name) { dialogNote('fileStatus', 'Enter a song name first.', true); return; }
    btn('renameBtn').click();
    closeFile();
  });
  const closeFile = () => $<HTMLDialogElement>('fileDialog').close();
  btn('newBtn').addEventListener('click', async () => {
    // A second empty Untitled would only be one more thing to tell apart in the Open list.
    if (songIsEmpty(app.doc) && !app.store.history.canUndo) {
      closeFile();
      app.clearError();
      $('capStatus').textContent = 'This song is new and empty already.';
      return;
    }
    const b = btn('newBtn');
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    try {
      await session.create('Untitled');
      closeFile();
      $('capStatus').textContent = 'Created a new song.';
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      dialogNote('fileStatus', msg, true);
      app.fail(msg);
    } finally {
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  });
  btn('saveBtn').addEventListener('click', async () => {
    const b = btn('saveBtn');
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    try {
      await db.flush();
      dialogNote('fileStatus', 'Saved.');
      $('capStatus').textContent = 'Saved.';
      acted('save');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      dialogNote('fileStatus', msg, true);
      app.fail(msg);
    } finally {
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  });
  btn('saveAsBtn').addEventListener('click', async () => {
    const b = btn('saveAsBtn');
    b.disabled = true;
    b.textContent = 'Saving…';
    b.setAttribute('aria-busy', 'true');
    try {
      const name = num('projNameInput').value.trim() || `${app.doc.name} copy`;
      const blobs = await copyBlobs();
      const copy = structuredClone(app.doc);
      copy.id = newId('proj');
      copy.name = name;
      await session.adopt(copy);
      await writeBlobs(blobs, copy);
      await refreshOpenList();
      const msg = `Saved as ${name}.`;
      dialogNote('fileStatus', msg);
      $('capStatus').textContent = msg;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      dialogNote('fileStatus', msg, true);
      app.fail(msg);
    } finally {
      b.textContent = 'Save as';
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  });
  btn('renameBtn').addEventListener('click', () => {
    const name = num('projNameInput').value.trim();
    if (!name) { dialogNote('fileStatus', 'Enter a song name first.', true); return; }
    if (app.run(() => app.store.dispatch('renameProject', { name }))) {
      void db.flush().then(refreshOpenList);
      const msg = `Renamed to ${name}.`;
      dialogNote('fileStatus', msg);
      $('capStatus').textContent = msg;
    }
  });
  btn('deleteBtn').addEventListener('click', async () => {
    const id = app.doc.id;
    const oldName = app.doc.name || 'Untitled';
    if (!confirm(`Delete “${oldName}”? This removes it from this browser.`)) return;
    const b = btn('deleteBtn');
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    try {
      await session.remove(id);
      await session.init();
      closeFile();
      $('capStatus').textContent = `Deleted “${oldName}”.`;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      dialogNote('fileStatus', msg, true);
      app.fail(msg);
    } finally {
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  });
  btn('openBtn').addEventListener('click', async () => {
    const id = $<HTMLSelectElement>('openList').value;
    if (!id) return;
    const b = btn('openBtn');
    b.disabled = true;
    b.textContent = 'Opening…';
    b.setAttribute('aria-busy', 'true');
    try {
      if (await session.open(id)) {
        closeFile();
        $('capStatus').textContent = session.historyReset ? UPGRADED
          : `Opened ${app.doc.name || 'Untitled'}.${songIsEmpty(app.doc) ? '' : ' Press Play, or Space, to hear it.'}`;
      } else {
        dialogNote('fileStatus', 'That song could not be opened.', true);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      dialogNote('fileStatus', msg, true);
      app.fail(msg);
    } finally {
      b.textContent = 'Open';
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  });
  btn('exportBtn').addEventListener('click', async () => {
    const b = btn('exportBtn');
    b.disabled = true;
    b.textContent = 'Exporting…';
    b.setAttribute('aria-busy', 'true');
    dialogNote('fileStatus', 'Packing project zip…');
    try {
      const { bytes, missing } = await exportProject(app.doc, (ref) => session.blobs.get(ref));
      if (missing.length) app.fail(`Exported without ${missing.length} missing file${missing.length === 1 ? '' : 's'}.`);
      const copy = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copy).set(bytes);
      const blob = new Blob([copy]);
      const filename = `${(app.doc.name || 'earworm').replace(/[^\w.-]+/g, '_')}.zip`;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      a.click();
      URL.revokeObjectURL(a.href);
      const msg = missing.length
        ? `Exported ${filename} (${missing.length} missing file${missing.length === 1 ? '' : 's'}).`
        : `Exported ${filename}.`;
      dialogNote('fileStatus', msg, missing.length > 0);
      $('capStatus').textContent = msg;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      dialogNote('fileStatus', msg, true);
      app.fail(msg);
    } finally {
      b.textContent = 'Export zip';
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  });
  btn('exportWav').addEventListener('click', async () => {
    const button = btn('exportWav');
    button.disabled = true;
    button.textContent = 'Rendering…';
    button.setAttribute('aria-busy', 'true');
    const renderer = new OfflineRenderer();
    try {
      const compiler = new Compiler();
      const uploads = compiler.compile(app.doc, (take, lay) => app.sync.cachedCurve(take, lay) ?? session.framesFor(take), {
        grainFor: (lay) => session.grainFor(lay),
        audioFor: (t) => session.audioFor(t),
        anchorsFor: (t) => session.anchorsFor(t),
        noteCurvesFor: (t) => session.noteCurvesFor(t),
      });
      const song = uploadsToSong(uploads);
      const seconds = songSeconds(app.doc);
      dialogNote('fileStatus', 'Rendering the mix…');
      $('capStatus').textContent = 'Rendering the mix…';
      // At the rate the takes were captured at, as live playback runs: a take stretches only at
      // its own rate (docs/Q2.md), and the export then matches what is heard.
      const sampleRate = app.host?.sampleRate;
      const job = renderer.render(song, { once: true, settle: true, maxSeconds: Math.min(180, Math.max(2, seconds + 12)), ...(sampleRate ? { sampleRate } : {}) }, (p) => {
        const msg = `Rendering the mix: ${p.seconds.toFixed(1)} s…`;
        dialogNote('fileStatus', msg);
        $('capStatus').textContent = msg;
      });
      const res = await job.promise;
      const wavName = `${(app.doc.name || 'earworm').replace(/[^\w.-]+/g, '_')}.wav`;
      download(encodeWav([res.left, res.right], res.sampleRate), wavName);
      const doneMsg = `Mix saved to your downloads as ${wavName}.`;
      dialogNote('fileStatus', doneMsg);
      $('capStatus').textContent = doneMsg;
      acted('wav');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      dialogNote('fileStatus', msg, true);
      app.fail(msg);
    } finally {
      renderer.terminate();
      button.textContent = 'Export mix (WAV)';
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  });
  $<HTMLInputElement>('importFile').addEventListener('change', async () => {
    const input = $<HTMLInputElement>('importFile');
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const wrap = input.closest('.file-button');
    input.disabled = true;
    wrap?.setAttribute('aria-busy', 'true');
    dialogNote('fileStatus', `Importing ${file.name}…`);
    try {
      const got = await importProject(new Uint8Array(await file.arrayBuffer()));
      got.doc.id = newId('proj');
      if (!got.doc.name) got.doc.name = file.name.replace(/\.zip$/i, '');
      await session.adopt(got.doc);
      await writeBlobs(got.blobs, got.doc);
      closeFile();
      $('capStatus').textContent = historyResets(got.savedSchema)
        ? `Imported ${got.doc.name}. It was saved by an earlier version, so its undo history starts fresh.`
        : `Imported ${got.doc.name}.`;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      dialogNote('fileStatus', msg, true);
      app.fail(msg);
    } finally {
      input.disabled = false;
      wrap?.removeAttribute('aria-busy');
    }
  });
  btn('cleanBtn').addEventListener('click', async () => {
    const b = btn('cleanBtn');
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    try {
      const plan = cleanupPlan(app.doc, app.store.history.toJSON());
      const drop = unusedRefs(await session.blobs.list(), plan);
      for (const ref of drop) await session.blobs.del(ref);
      if (plan.takeIds.length) app.run(() => app.store.dispatch('forgetTakes', { ids: plan.takeIds }));
      const msg = drop.length || plan.takeIds.length
        ? `Removed ${plan.takeIds.length} unused take${plan.takeIds.length === 1 ? '' : 's'} and ${drop.length} file${drop.length === 1 ? '' : 's'}. Undo can restore a take’s place in the song, not audio that was deleted.`
        : 'Nothing unused. Takes still named by Undo stay.';
      dialogNote('fileStatus', msg);
      $('capStatus').textContent = msg;
    } finally {
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  });

  // ---- learn and demos

  /** The person's own song, while a demo or a lesson's demo has taken its place on screen. */
  let away: { id: string; name: string; empty: boolean } | null = null;
  const demoIds = new Set<string>();
  /** The way back from a demo: to the song that was open, or to a fresh start if that song was empty. */
  function backStep(): Next[] {
    const to = away;
    if (!to || to.id === app.doc.id) return [];
    return [[to.empty ? 'Start your own song' : `Back to ${to.name || 'Untitled'}`, () => {
      app.host?.stop();
      void session.open(to.id).then((ok) => {
        if (!ok) app.fail('That song is no longer in this browser.');
        else if (!to.empty) $('capStatus').textContent = `Back in ${to.name || 'Untitled'}.`;
      });
    }]];
  }
  async function openDemo(id: string): Promise<void> {
    const demo = demoById(id);
    if (!demo) return;
    if (!demoIds.has(app.doc.id)) away = { id: app.doc.id, name: app.doc.name, empty: songIsEmpty(app.doc) };
    const doc = structuredClone(demo.doc);
    doc.id = newId('proj');
    demoIds.add(doc.id);
    await session.adopt(doc);
    const blobs = new Map<string, Float32Array>();
    for (const [ref, data] of Object.entries(demo.blobs)) blobs.set(ref, data.slice());
    await writeBlobs(blobs, doc);
    app.ui.sectionId = doc.sections[0]?.id ?? '';
    app.ui.layerId = doc.layers[0]?.id ?? '';
    app.ui.changed();
    $('capStatus').textContent = away && !away.empty
      ? `This is the ${demo.name} demo. Your song “${away.name || 'Untitled'}” is saved and waiting.`
      : `This is the ${demo.name} demo: ${demo.blurb.charAt(0).toLowerCase()}${demo.blurb.slice(1)} Press Play to hear it.`;
    setNext(...backStep());
  }

  async function startLesson(lesson: Lesson): Promise<void> {
    if (lesson.demo) await openDemo(lesson.demo);
    tutorial.start(lesson);
    paintTour();
  }
  /** What a lesson or a demo holds, shown under its name instead of in a tooltip. */
  const blurbOf = (text: string) => {
    const s = document.createElement('span');
    s.className = 'blurb';
    s.textContent = text;
    return s;
  };
  const lessonList = $('lessonList');
  for (const lesson of LESSONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.append(`${LESSONS.indexOf(lesson) + 1}. ${lesson.title}`, blurbOf(lesson.blurb));
    b.addEventListener('click', () => {
      $<HTMLDialogElement>('helpDialog').close();
      void startLesson(lesson);
    });
    lessonList.append(b);
  }
  const demoList = $('demoList');
  for (const demo of DEMOS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.append(demo.name, blurbOf(demo.blurb));
    b.addEventListener('click', () => { $<HTMLDialogElement>('helpDialog').close(); void openDemo(demo.id); });
    demoList.append(b);
  }
  btn('helpBtn').addEventListener('click', () => $<HTMLDialogElement>('helpDialog').showModal());
  btn('testsBtn').addEventListener('click', () => $<HTMLDialogElement>('testsDialog').showModal());
  btn('tourNext').addEventListener('click', () => {
    if (!tutorial.step) return;
    if (tutorial.step.advance === 'next') tutorial.event('next');
    else { tutorial.index += 1; if (tutorial.lesson && tutorial.index >= tutorial.lesson.steps.length) tutorial.stop(); }
    paintTour();
  });
  btn('tourClose').addEventListener('click', () => {
    tutorial.stop();
    tourLesson = null;
    paintTour();
    $('capStatus').textContent = 'Lesson closed. Learn has the rest.';
    setNext(...backStep());
  });
  for (const id of PLACES) {
    btn(`tab-${id}`).addEventListener('click', () => showPanel(id));
  }
  document.querySelector('.places')?.addEventListener('keydown', (e) => {
    const ke = e as KeyboardEvent;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ke.key)) return;
    const tabs = PLACES.map((id) => btn(`tab-${id}`)).filter((b) => getComputedStyle(b).display !== 'none');
    const cur = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (cur < 0 || tabs.length < 2) return;
    ke.preventDefault();
    const next = ke.key === 'Home' ? 0 : ke.key === 'End' ? tabs.length - 1
      : (cur + (ke.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
    const id = tabs[next].id.replace('tab-', '');
    showPanel(id);
    tabs[next].focus();
  });
  // Skip links on narrow screens must activate the target panel before focusing it.
  document.querySelectorAll<HTMLAnchorElement>('a.skip').forEach((link) => {
    link.addEventListener('click', (e) => {
      const targetId = link.getAttribute('href')?.slice(1);
      if (!targetId) return;
      if (targetId === 'panel-sound') showPanel('sound');
      else if (targetId === 'panel-pattern') showPanel('pattern');
      const target = document.getElementById(targetId);
      if (target) { e.preventDefault(); target.focus(); target.scrollIntoView({ block: 'nearest' }); }
    });
  });
  // Clicking outside a modal dialog (on its backdrop) closes it cleanly.
  document.querySelectorAll<HTMLDialogElement>('dialog').forEach((dlg) => {
    dlg.addEventListener('click', (e) => {
      if (e.target !== dlg || !dlg.matches(':modal')) return;
      const r = dlg.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dlg.close();
    });
  });
  btn('setupBtn').addEventListener('click', () => {
    dialogNote('setupStatus', '');
    $<HTMLDialogElement>('setupDialog').showModal();
  });
  btn('keysBtn').addEventListener('click', () => $<HTMLDialogElement>('keysDialog').showModal());
  btn('learnKeys').addEventListener('click', () => { $<HTMLDialogElement>('helpDialog').close(); $<HTMLDialogElement>('keysDialog').showModal(); });

  // ---- theme: System follows prefers-color-scheme; Light and Dark are kept in this browser.
  const THEME_KEY = 'earworm.theme';
  const retheme = () => { ribbonColors = themeColors(); glyph?.retheme(); timeline.retheme(); synth.render(); };
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="theme"]')) {
    radio.checked = radio.value === (document.documentElement.dataset.theme ?? 'system');
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      const t = radio.value;
      if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
      else delete document.documentElement.dataset.theme;
      try { if (t === 'light' || t === 'dark') localStorage.setItem(THEME_KEY, t); else localStorage.removeItem(THEME_KEY); } catch { /* storage off: the choice lasts this visit */ }
      retheme();
    });
  }
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', retheme);

  // ---- audio and the mic, opened by the first press that needs them

  btn('errorDismiss').addEventListener('click', () => app.clearError());

  function micErrorMessage(e: unknown): string {
    const err = e as DOMException | Error | null;
    const name = err?.name ?? '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'No microphone: permission was denied. Allow the mic in your browser’s address bar, then press Mic again. Everything but singing still works.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'No microphone was found. Connect a microphone, then press Mic again. Everything but singing still works.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'The microphone is in use by another app or unavailable. Close the other app, then press Mic again.';
    }
    if (name === 'SecurityError' || !navigator.mediaDevices?.getUserMedia) {
      return 'Microphone access is unavailable in this browser or context (requires HTTPS or localhost). Playback still works.';
    }
    const msg = err && 'message' in err && err.message ? err.message : String(e);
    return `No microphone: ${msg}. Press Mic to try again.`;
  }

  const onMicEnded = () => {
    paintAudioChip();
    app.refreshAll();
  };

  /** Open the audio engine. Null when it could not start; the reason is on the error line. */
  async function openAudio(): Promise<KlontHost | null> {
    let ctx: AudioContext | null = null;
    try {
      if (typeof AudioContext === 'undefined') {
        throw new Error('This browser does not support Web Audio (AudioContext).');
      }
      ctx = new AudioContext({ latencyHint: 'interactive' });
      app.ctx = ctx;
      $('engineStatus').textContent = 'Loading the sound…';
      const host = await KlontHost.create(ctx, { input: true, forceFallback: wantsFallback() });
      app.analysis = await Analysis.create();
      host.setBudget(0);
      app.host = host;
      app.sync.host = host;
      app.sync.analysis = app.analysis;
      app.sync.reset();
      await app.sync.request(app.doc);
      pushMetro(app.doc);
      ctx.addEventListener('statechange', () => {
        paintAudioChip();
        if (ctx?.state === 'suspended') {
          $('capStatus').textContent = 'Audio paused by the browser. Press Play to resume.';
        }
      });
      const iso = typeof crossOriginIsolated === 'boolean' && crossOriginIsolated ? '' : ' This page is not cross-origin isolated.';
      $('engineStatus').textContent = host.mode === 'shared' ? 'Sound on' : 'Sound on (compatibility mode)';
      $('engineStatus').title = `${host.mode === 'shared' ? 'Shared' : 'Fallback'} audio, ${ctx.sampleRate} Hz.${iso}`;
      app.refreshAll();
      return host;
    } catch (e) {
      app.fail(e instanceof Error ? e.message : String(e));
      if (!app.host) { void ctx?.close(); app.ctx = null; app.stream?.getTracks().forEach((t) => t.stop()); app.stream = null; }
      $('engineStatus').textContent = 'The sound did not start.';
      return null;
    }
  }
  let waking: Promise<KlontHost | null> | null = null;
  /** The audio engine, opened on the first call. Call it from a press, so the browser lets it sound. */
  function wake(): Promise<KlontHost | null> {
    if (app.host) return Promise.resolve(app.host);
    waking ??= openAudio().finally(() => { waking = null; });
    return waking;
  }
  let enablingMic = false;
  /** Turn the mic on (the browser asks the first time). `then` says what to do with it. */
  async function micOn(then: string): Promise<boolean> {
    if (app.host && app.stream) return true;
    if (enablingMic) return false;
    enablingMic = true;
    const b = btn('micBtn');
    b.disabled = true;
    b.textContent = 'Mic…';
    b.setAttribute('aria-busy', 'true');
    $('capStatus').textContent = 'Requesting microphone…';
    try {
      if (!(await wake())) return false;
      if (app.stream) return true;
      await capture.enableMic(onMicEnded);
      $('capStatus').textContent = `Mic on. ${then}`;
      app.clearError();
      return true;
    } catch (e) {
      $('capStatus').textContent = 'Mic stayed off. Playback still works.';
      app.fail(micErrorMessage(e));
      return false;
    } finally {
      b.disabled = false;
      b.removeAttribute('aria-busy');
      enablingMic = false;
      paintAudioChip();
      app.refreshAll();
    }
  }
  /** Sound a held note, opening the audio first if this is the press that needs it. A press let
   *  go before the audio was open still sounds, briefly, so the first press is never silent. */
  function soundHeld(stillHeld: () => boolean, i: number, cents: number, slot: number): void {
    void wake().then((host) => {
      if (!host) return;
      void host.ctx.resume();
      host.noteOn(i, cents, slot);
      if (!stillHeld()) window.setTimeout(() => host.noteOff(i, cents), 250);
    });
  }
  /** The engine if the mic is on. If not, this press turns it on and the next one acts. */
  function needMic(then: string): KlontHost | null {
    if (app.host && app.stream) return app.host;
    void micOn(then);
    return null;
  }
  app.wake = wake;
  app.micOn = () => micOn(CAPTURE_HINT);
  btn('micBtn').addEventListener('click', () => {
    if (app.stream) { capture.disableMic(); app.refreshAll(); }
    else void micOn(CAPTURE_HINT);
  });

  let lastMeters = 0;
  let lastCapturing = false;
  let lastHolding = false;
  let lastPlaying: boolean | null = null;
  let lastRecording: boolean | null = null;
  let lastPosText = '';
  let lastPosTitle = '';
  const tick = () => {
    requestAnimationFrame(tick);
    capture.poll();
    timeline.frame();
    const capturing = capture.holding || capture.recording;
    if (capturing !== lastCapturing) {
      lastCapturing = capturing;
      document.body.classList.toggle('capturing', capturing);
    }
    if (capture.holding !== lastHolding) {
      lastHolding = capture.holding;
      btn('capture').classList.toggle('down', capture.holding);
      btn('capture').setAttribute('aria-pressed', String(capture.holding));
      paintStart();
    }
    if (capture.recording !== lastRecording) {
      lastRecording = capture.recording;
      const recBtn = btn('record');
      recBtn.textContent = capture.recording ? '● Recording' : '● Record';
      recBtn.setAttribute('aria-pressed', String(capture.recording));
    }
    const singing = layer();
    const stateNow = singing ? app.ui.editState(singing) : null;
    const metersNow = app.readMeters();
    const macroNow = (i: number) => metersNow ? metersNow[M_MACRO_LIVE + i] : (stateNow?.macros[i] ?? 0.5);
    glyph?.draw({
      bright: macroNow(0), grit: macroNow(3), motion: macroNow(2), space: macroNow(4),
      noise: stateNow && singing ? stateVocab(singing, stateNow)[P['src.noise_mix']] : 0.1,
    }, reduceMotion);
    const origin = capture.originFrame();
    if (ribbon && origin != null && app.host) {
      const total = app.host.framesTotal();
      const n = Math.min(800, Math.max(0, total - origin));
      const raw = app.host.readFrames(total - n, n);
      ribbonFrames.length = 0;
      for (let i = 0; i < n; i++) ribbonFrames.push(recordFromFrame(raw.subarray(i * 25, i * 25 + 25)));
      ribbon.draw({ count: ribbonFrames.length, get: (back) => ribbonFrames[ribbonFrames.length - 1 - back] ?? null },
        singing?.tune.scale ?? 0, singing?.tune.root ?? 0, ribbonColors, true);
      if (!ribbonCanvas!.parentElement!.classList.contains('drawn')) {
        ribbonCanvas!.parentElement!.classList.add('drawn');
      }
    }
    const m = app.readMeters();
    synth.frame(m);
    const secNow = section();
    if (m && secNow) {
      const playing = m[M_PLAYING] === 1;
      if (playing !== lastPlaying) {
        lastPlaying = playing;
        const playBtn = btn('play');
        playBtn.setAttribute('aria-pressed', String(playing));
        playBtn.textContent = playing ? '■ Stop' : '▶ Play';
      }
      const pos = m[M_SECTION_POS];
      const secPlaying = app.doc.sections[Math.round(m[M_SECTION])] ?? secNow;
      const posText = playing ? positionLabel(secPlaying, pos) : positionLabel(secNow, 0);
      if (posText !== lastPosText) {
        lastPosText = posText;
        $('posRead').textContent = posText;
      }
      // The pattern grid is written time: under Meter 1's pattern the playing row skips dropped
      // beats and goes back for repeated ones.
      const row = playing ? playRow(secPlaying, writtenAt(app.doc, secPlaying, pos)) : -1;
      if (playing && playedBar(app.doc, secPlaying) !== metroBar) pushMetro(app.doc, secPlaying);
      const beat = m[M_METRO_BEAT];
      const posTitle = beat >= 0 ? `Beat ${Math.round(beat) + 1} of the bar` : 'Where the song is: beat, then step, like the rows of the pattern';
      if (posTitle !== lastPosTitle) {
        lastPosTitle = posTitle;
        $('posRead').title = posTitle;
      }
      if (row !== lastPlayRow) {
        lastPlayRow = row;
        playRowEl?.classList.remove('play');
        playRowEl = row >= 0 ? document.querySelector<HTMLElement>(`#pattern tbody tr[data-row="${row}"]`) : null;
        playRowEl?.classList.add('play');
      }
      if (performance.now() - lastMeters > 200) {
        lastMeters = performance.now();
        paintAudioChip();
        document.querySelectorAll<HTMLElement>('#scopes .scope').forEach((el, i) => {
          const voices = Math.round(m[M_LAYER_VOICES + i] ?? 0);
          const vStr = String(voices);
          if (el.dataset.v === vStr) return;
          el.dataset.v = vStr;
          const bar = el.querySelector('.bar > span');
          if (bar instanceof HTMLElement) bar.style.width = `${Math.min(100, voices * 25)}%`;
          const n = el.querySelector('.voices');
          if (n) n.textContent = vStr;
          el.setAttribute('aria-valuenow', vStr);
        });
      }
    }
  };

  placeBubbles();
  await session.init();
  if (session.historyReset) $('capStatus').textContent = UPGRADED;
  else if (!songIsEmpty(app.doc)) $('capStatus').textContent = 'Press Play, or Space, to hear the song.';
  app.refreshAll();
  showPanel('pattern');
  requestAnimationFrame(tick);
  let storageSnap = { usage: 0, quota: 0 };
  let lastStorageText = '';
  let lastStorageTitle = '';
  let lastStorageFull = false;
  const paintStorage = () => {
    const el = $('storageStatus');
    const n = db.pending;
    const save = n === 0 ? 'Saved' : `Saving ${n}`;
    const s = storageSnap;
    const full = s.quota > 0 && s.usage / s.quota >= 0.8;
    const use = s.quota > 0 ? `${(s.usage / 1e6).toFixed(1)} of ${(s.quota / 1e6).toFixed(0)} MB used` : '';
    // The numbers only matter when the browser's space is running out; until then they are a tooltip.
    const text = [save, full ? `${use}, nearly full` : ''].filter(Boolean).join(' · ');
    const title = use ? `Saved in this browser. ${use}.` : 'Saved in this browser.';
    if (text !== lastStorageText) { lastStorageText = text; el.textContent = text; }
    if (title !== lastStorageTitle) { lastStorageTitle = title; el.title = title; }
    if (full !== lastStorageFull) { lastStorageFull = full; el.classList.toggle('warn', full); }
  };
  const readStorage = () => storageEstimate().then((s) => { storageSnap = s; paintStorage(); }).catch(() => paintStorage());
  void readStorage();
  window.setInterval(() => { paintStorage(); }, 400);
  window.setInterval(() => { void readStorage(); }, 10000);
}

main().catch((e) => {
  const el = document.getElementById('error');
  const text = document.getElementById('errorText');
  if (el) { el.hidden = false; (text ?? el).textContent = `The page could not start: ${e instanceof Error ? e.message : String(e)}`; }
});
