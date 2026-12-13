// The Earworm app: one transport, one undo history, and one hardware chassis from capture to the morph lane.
// The chassis (../ui/layout.ts) holds the rail, the three sides (Main, Patch, Perform), the Worm rack and
// the telemetry strip. This file is the shell: it builds the rail and the strip, mounts the sides and the
// Worm, and keeps the audio-engine glue (capture, Influence, kit teaching, the GL timeline, the pitch
// ribbon, File, Setup, Learn). The document still changes only through commands.
// Milestone and gate pages stay linked from Setup › Tests.

import { decodeBytes, decodeFile, loadSources, MAX_SOURCE_S, trimAndCap, type SavedSource } from '../influence/audio';
import { stateVocab, vocabIndices } from '../synth/classic';
import { download, encodeWav } from '../common/wav';
import { KlontHost, wantsFallback } from '../m1/klont-host';
import { OfflineRenderer } from '../m1/offline';
import {
  LAYER_INFLUENCE_AMOUNT, LAYER_INFLUENCE_MASK, LIVE_KIT_BRIGHT, LIVE_KIT_LOW, LIVE_KIT_NOISE, LIVE_KIT_TAUGHT,
  M_ACTIVE_VOICES, M_ARMED, M_LOAD, M_MACRO_LIVE, M_METRO_BEAT, M_PLAYING, M_SECTION, M_SECTION_POS, MSG_LISTEN, SET_INFLUENCE,
} from '../m1/protocol';
import { playedBar, sectionLabel, writtenAt } from '../project/meter';
import { Analysis, teach, type Hit as AnalysisHit } from '../m2/analysis';
import { SLOT_NAMES } from '../m2/sounds';
import { meanLive } from '../m2/take';
import { $, App } from '../m3/app';
import { MicClip, holdButton, typingIn } from '../m3/hold';
import { grainFor as grainRegion, layerUsesStates } from '../m3/influence';
import { measureRoundTrip } from '../m3/roundtrip';
import { Session } from '../m3/session';
import { liveMatch, type LiveMatch, type Match } from '../m4/match';
import { commands, newId } from '../project/commands';
import { Compiler } from '../project/compile';
import { quantizeFlex } from '../project/flex';
import { cleanupPlan, unusedRefs } from '../project/cleanup';
import { exportProject, importProject } from '../project/archive';
import { historyResets } from '../project/migrate';
import { applyOps } from '../project/patch';
import { ProjectDb, flushOnHide, idbKv, memoryKv, storageEstimate, type Kv } from '../project/persist';
import { P } from '../gen/params';
import { PPQ, defaultMetro, type HitShape, type Influence, type Layer, type Metro, type Project } from '../project/types';
import { GlTimeline } from './gl-timeline';
import { startLogo } from './logo';
import { AppCapture, liveArmTarget } from './capture';
import { DEMOS, demoById } from './demos';
import { DemosDialog } from './demos-dialog';
import { cellView, playRow, positionLabel, rowCount, rowStart, STEPS_PER_BEAT } from './pattern';
import { TutorialRunner } from './tutorial';
import { LESSONS, type Advance, type Lesson } from './tutorials';
import { KlontGlyph } from './klont-glyph';
import { recordFromFrame } from './live-ribbon';
import { songIsEmpty, songSeconds, uploadsToSong } from './mix';
import { PresetLibrary } from '../presets/library';
import { presetFileName, presetFromLayer, presetText, type PresetFile } from '../presets/presets';
import { PresetBrowser } from './preset-browser';
import { Ribbon } from '../live/ribbon';
import { isPoly } from '../record/poly';
import { inputAt } from '../synth/patch';
import { placeBubbles } from './help';
import { isTypingTarget, mountChassis, type ChassisState, type Side } from '../ui/layout';
import { MainSide, sectionLetter } from './main-side';
import { PatchSide } from './patch-side';
import { PerformSide } from './perform-side';
import { WormPanel } from '../worm/ui';
import type { WormAuditionRequest } from '../worm/tools';
import type { AuditionRequest, HighlightTarget, SessionHook, WormSide, WormUiState } from '../worm/types';

/** Said once when a project opens upgraded past a schema whose undo steps could not come along. */
const UPGRADED = 'This project was saved by an earlier version and has been upgraded. Its undo history starts fresh.';
const SHAPE: HitShape = { attack: 0.004, burst: 0.4, cents: null, bend: 0, hold: 0.05, vowel: 0.4, tone: 0.6, endStop: 0, endClick: 0 };

const btn = (id: string) => $<HTMLButtonElement>(id);
const num = (id: string) => $<HTMLInputElement>(id);

/** A small element builder for the rail and the telemetry strip. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k]);
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A backlit rail key: an optional LED, a glyph that stays at every width, and a label that drops
 *  out on a narrow chassis (style.css `.rail .rl`). */
function railKey(id: string, glyph: string, label: string, title: string, cls = 'hw-btn', led = false): HTMLButtonElement {
  const b = el('button', cls, { type: 'button', id, title });
  if (led) b.append(el('span', 'led', { 'aria-hidden': 'true' }));
  if (glyph) b.append(el('span', 'g', { 'aria-hidden': 'true' }, glyph));
  if (label) b.append(el('span', 'rl', { 'aria-hidden': 'true' }, label));
  // One steady name: the label hides on a narrow chassis, and a pressed key says so with aria-pressed.
  b.setAttribute('aria-label', label ? `${label.charAt(0)}${label.slice(1).toLowerCase()}` : title);
  return b;
}

/** Change a rail key's glyph and label without touching its LED. */
function setKey(b: HTMLButtonElement, glyph: string | null, label: string | null): void {
  const g = b.querySelector<HTMLElement>('.g');
  const l = b.querySelector<HTMLElement>('.rl');
  if (g && glyph !== null && g.textContent !== glyph) g.textContent = glyph;
  if (l && label !== null && l.textContent !== label) l.textContent = label;
}

function setOn(b: HTMLElement, on: boolean, cls = 'on'): void {
  if (b.classList.contains(cls) !== on) b.classList.toggle(cls, on);
  const v = String(on);
  if (b.hasAttribute('aria-pressed') && b.getAttribute('aria-pressed') !== v) b.setAttribute('aria-pressed', v);
}

async function main(): Promise<void> {
  let kv: Kv;
  let storageNote = '';
  try { kv = await idbKv(); } catch { kv = memoryKv(); storageNote = 'This browser will not keep the project after the tab closes.'; }
  const db = new ProjectDb(kv);
  const session = new Session(kv, db);
  const app = new App(session);
  // Presets: folder-grouped Preset Library backed by localStorage (Demo, Factory, User + custom folders).
  // One-time migration pulls in any legacy presets stored in IndexedDB.
  const presetLibrary = new PresetLibrary();
  try {
    const saved = (await kv.get('settings', 'presets')) as unknown[] | undefined;
    if (Array.isArray(saved) && saved.length) presetLibrary.migrateLegacy(saved);
  } catch { /* ignore legacy storage read error */ }
  app.stopFlushOnHide = flushOnHide(db);
  if (storageNote) app.fail(storageNote);
  const tutorial = new TutorialRunner();
  // The sides read the document and subscribe to its store as they are built: open the project first.
  // (Its first swap goes unheard by session.onChange below; the start sequence paints it instead.)
  await session.init();

  const section = () => app.doc.sections.find((s) => s.id === app.ui.sectionId) ?? app.doc.sections[0];
  const layer = () => app.doc.layers.find((l) => l.id === app.ui.layerId) ?? app.doc.layers[0];
  /** The status ticker in the telemetry strip. */
  const say = (msg: string) => { $('capStatus').textContent = msg; };

  const downloadPresetFile = (p: PresetFile): void => {
    download(new Blob([presetText(p)], { type: 'application/json' }), presetFileName(p.name).replace(/\.json$/, '.earworm-patch.json'));
  };
  const presetBrowser = new PresetBrowser({
    library: presetLibrary,
    layer,
    editState: (l) => app.ui.editState(l),
    onLoadPreset: (entry) => {
      const l = layer();
      if (!l || (entry.preset.kind === 'beat') !== (l.kind === 'beat')) return false;
      const ok = app.run(() => app.store.dispatch('loadPreset', { layer: l.id, state: app.ui.editState(l).id, preset: entry.preset }));
      if (ok) {
        say(`Loaded preset "${entry.preset.name}" (${entry.folder}). Undo puts the previous sound back.`);
        app.refreshAll();
      }
      return ok;
    },
    onDownloadPreset: downloadPresetFile,
    onDownloadFolder: (folderName, text) => {
      const slug = presetFileName(folderName).replace(/\.json$/, '') || 'presets';
      download(new Blob([text], { type: 'application/json' }), `${slug}.earworm-presets.json`);
    },
    onStatus: say,
  });
  const openPresetBrowser = (mode: 'browse' | 'save' = 'browse'): void => presetBrowser.open(mode);
  presetLibrary.subscribe(() => { if (ready) app.refreshAll(); });

  // ============================================================================================
  // The chassis: rail, deck with three persistent panes, the Worm rack and the telemetry strip.
  // ============================================================================================

  /** False until every side exists: mountChassis reports its first state before they do. */
  let ready = false;
  const chassis = mountChassis({
    root: $('appRoot'),
    persistKey: 'earworm.chassis',
    onChange: (s) => onLayout(s),
    onWormFocus: () => requestAnimationFrame(() => worm.focusInput()),
  });
  const { layout, shell } = chassis;
  shell.deck.id = 'deck';
  shell.deck.tabIndex = -1;

  // ---- top rail, left: brand, File, the song's name, the side bank
  const brand = el('span', 'brand', { 'aria-label': 'Earworm' });
  brand.append(el('span', 'logo', { id: 'logo', 'aria-hidden': 'true' }, 'EARWORM'));
  const fileBtn = railKey('fileBtn', '', 'FILE', 'Open, save, export');
  fileBtn.dataset.tour = 'file';
  fileBtn.setAttribute('aria-haspopup', 'dialog');
  const demosBtn = railKey('demosBtn', '♫', 'DEMOS', 'Demo songs and demo presets', 'hw-btn cyan-on');
  demosBtn.setAttribute('aria-haspopup', 'dialog');
  const projectBtn = el('button', 'oled rail-proj hw-opt-banked', { type: 'button', id: 'projectName', title: 'Rename this song' }, '—');
  const sideBank = shell.railCenter.querySelector<HTMLElement>('.side-bank');
  const splitKey = shell.railCenter.querySelector<HTMLElement>('.side-split');
  shell.railLeft.append(el('span', 'screw rail-xl', { 'aria-hidden': 'true' }), brand, fileBtn, demosBtn, projectBtn);
  if (sideBank) shell.railLeft.append(el('span', 'rail-sep hw-opt-paged', { 'aria-hidden': 'true' }), sideBank);
  if (splitKey) shell.railLeft.append(splitKey);

  // ---- top rail, centre: section stepper, tempo, position, transport
  shell.railCenter.dataset.tour = 'transport';
  shell.railCenter.setAttribute('role', 'toolbar');
  shell.railCenter.setAttribute('aria-label', 'Transport');
  const stepper = el('span', 'rail-stepper', { role: 'group', 'aria-label': 'Section', 'data-tour': 'section' });
  const secPrev = railKey('secPrev', '‹', '', 'Previous section', 'hw-btn sm rail-xl');
  const secPick = el('select', 'oled rail-sec hw-opt-phone', { id: 'secPick', 'aria-label': 'Section', title: 'Go to a section, or add one' });
  const secNext = railKey('secNext', '›', '', 'Next section', 'hw-btn sm rail-xl');
  stepper.append(secPrev, secPick, secNext);
  const bpmBox = el('label', 'oled rail-bpm hw-opt-paged', { title: 'Tempo of this section, in beats per minute' });
  const bpmInput = el('input', '', { id: 'bpm', type: 'number', min: '20', max: '400', step: '1', value: '100', 'aria-label': 'Tempo in beats per minute' });
  bpmBox.append(el('span', '', {}, 'BPM'), bpmInput);
  const posRead = el('span', 'oled cyan rail-pos rail-xl', { id: 'posRead', 'aria-live': 'off', 'aria-label': 'Position, beat and step', title: 'Where the song is: beat, then step, like the rows of the pattern' }, '1.1');
  const playBtn = railKey('play', '▶', 'PLAY', 'Play from the start of the section; press again to stop (Space)', 'hw-btn', true);
  playBtn.setAttribute('aria-pressed', 'false');
  playBtn.setAttribute('aria-keyshortcuts', 'Space');
  const captureBtn = railKey('capture', '◉', 'CAP', 'Hold (or hold C) and sing; let go to keep it on the selected layer. A stopped song gets a one-bar count-in. The first press turns the mic on.');
  captureBtn.dataset.tour = 'capture';
  captureBtn.setAttribute('aria-label', 'Capture (hold)');
  captureBtn.setAttribute('aria-pressed', 'false');
  captureBtn.setAttribute('aria-keyshortcuts', 'C');
  const recordBtn = railKey('record', '●', 'REC', 'Press (or R) to record a pass, again to stop: the mic into the selected layer, and the notes, knob moves and scene taps you play, as one undo step.');
  recordBtn.setAttribute('aria-pressed', 'false');
  recordBtn.setAttribute('aria-label', 'Record');
  recordBtn.setAttribute('aria-keyshortcuts', 'R');
  const loopBtn = railKey('loop', '↻', 'LOOP', 'After the last section, start again at the first.', 'hw-btn hw-opt-phone', true);
  loopBtn.dataset.tour = 'loop';
  loopBtn.setAttribute('aria-pressed', 'true');
  const metroBtn = railKey('metro', '◷', 'CLK', 'A click on every beat. Heard live only, never in a take or an export. Its level, bar and sound are in Setup.', 'hw-btn hw-opt-banked', true);
  metroBtn.dataset.tour = 'metro';
  metroBtn.setAttribute('aria-label', 'Click');
  metroBtn.setAttribute('aria-pressed', 'false');
  shell.railCenter.append(stepper, bpmBox, posRead, playBtn, captureBtn, recordBtn, loopBtn, metroBtn);

  // ---- top rail, right: undo, PANIC, the mic, the Worm, Setup, Learn
  const undoBtn = railKey('undo', '↶', '', 'Undo (Ctrl or ⌘ Z)', 'hw-btn sm');
  undoBtn.dataset.tour = 'undo';
  undoBtn.setAttribute('aria-keyshortcuts', 'Control+Z Meta+Z');
  const redoBtn = railKey('redo', '↷', '', 'Redo (Shift Ctrl or ⌘ Z)', 'hw-btn sm hw-opt-banked');
  redoBtn.setAttribute('aria-keyshortcuts', 'Control+Shift+Z Meta+Shift+Z');
  const panicBtn = railKey('panicBtn', '!', 'PANIC', 'Panic: silence every note, held key, drone and audition at once', 'hw-btn panic');
  panicBtn.setAttribute('aria-label', 'Panic: silence everything');
  const micBtn = el('button', 'hw-btn', { type: 'button', id: 'micBtn', 'aria-pressed': 'false', title: 'Turn the microphone on or off. Use headphones. Nothing listens until you turn it on.', 'data-tour': 'mic' });
  micBtn.append(el('span', 'led', { 'aria-hidden': 'true' }), el('span', 'mic-l', {}, 'MIC'));
  const audioChip = el('span', 'tel-chip hw-opt-banked', { id: 'audioState', role: 'status' });
  audioChip.hidden = true;
  const wormKey = el('button', 'hw-btn', { type: 'button', 'data-chassis-action': 'worm', 'aria-pressed': 'false', title: 'The Worm: ask, design and direct the sound (Alt+W, Ctrl+K to type)', 'aria-label': 'The Worm' });
  wormKey.append(el('span', 'led', { 'aria-hidden': 'true' }), el('span', 'g', { 'aria-hidden': 'true' }, '✦'), el('span', 'rl', { 'aria-hidden': 'true' }, 'WORM'));
  const setupBtn = railKey('setupBtn', '⚙', '', 'Setup: mic timing, the click, the theme', 'hw-btn sm');
  const helpBtn = railKey('helpBtn', '?', '', 'Learn: lessons, demos and the keyboard shortcuts (?)', 'hw-btn sm');
  helpBtn.dataset.tour = 'help';
  shell.railRight.append(undoBtn, redoBtn, panicBtn, micBtn, audioChip, wormKey, setupBtn, helpBtn, el('span', 'screw rail-xl', { 'aria-hidden': 'true' }));

  // ---- telemetry strip: the Klont and the layer, the status ticker and next step, cost and storage
  const klontCanvas = el('canvas', 'tel-klont', { id: 'klontMini', width: '44', height: '44', role: 'img', 'data-tour': 'klont', 'aria-label': 'Klont. Spikes follow bright and grit, wobble follows motion, the halo follows space.' });
  const layerBadge = el('span', 'tel-layer', { id: 'telLayer', title: 'The selected layer and the state being edited' }, '—');
  shell.telemetryLeft.append(klontCanvas, layerBadge);
  shell.telemetryStatus.append(el('span', 'tel-msg', { id: 'capStatus' }));
  const nextSteps = el('span', 'tel-next', { id: 'nextSteps', role: 'group', 'aria-label': 'Next steps' });
  shell.telemetry.insertBefore(nextSteps, shell.telemetryRight);
  const costChip = el('span', 'tel-chip tel-cost', { id: 'costChip', title: 'Engine load and the voices sounding now' }, 'COST — · 0 VOX');
  shell.telemetryRight.append(costChip, el('span', '', { id: 'engineStatus' }), el('span', '', { id: 'storageStatus' }));

  // ============================================================================================
  // Capture and the one shared Listen state
  // ============================================================================================

  const capture = new AppCapture(app, (s) => { say(s); offerNext(s); }, () => tutorial.event('capture') && paintTour());
  app.rec = capture;

  /** Listen is a session setting, like Arm: not saved with the project. Patch, Perform, capture and
   *  the Worm all read and flip this one map; sendListen tells the engine. */
  const listen = new Map<string, boolean>();
  const sentListen = new Map<number, boolean>();
  let listenHost: KlontHost | null = null;
  let selectedSent = -1;
  /** The layer sendListen last armed for Live follow (-1: none). */
  let armedSent = -1;
  const listeningTo = (id: string): boolean => listen.get(id) ?? false;
  function setListen(id: string, on?: boolean): void {
    const next = on ?? !listeningTo(id);
    if (listeningTo(id) === next) return;
    listen.set(id, next);
    sendListen(app.readMeters());
    if (layout.sides.includes('patch')) patchSide.render();
    if (layout.sides.includes('perform')) performSide.render();
    if (layout.wormOpen) worm.render();
  }
  /** Tell the engine which layer is selected (its meters) and which layers listen. While the
   *  transport plays a take on a layer and no pass records, that layer reads the take instead
   *  (playback plays what was recorded, docs/S5.md), and listens again when it stops. */
  function sendListen(m: Float32Array | null): void {
    const host = app.host;
    if (!host) return;
    if (host !== listenHost) {
      listenHost = host;
      sentListen.clear();
      selectedSent = -1;
      armedSent = -1;
    }
    const sel = app.doc.layers.findIndex((x) => x.id === layer()?.id);
    if (sel !== selectedSent && sel >= 0) {
      host.selectLayer(sel);
      selectedSent = sel;
    }
    const playing = !!m && m[M_PLAYING] === 1;
    const sec = playing ? app.doc.sections[Math.round(m![M_SECTION])] : undefined;
    app.doc.layers.forEach((x, k) => {
      const takeNow = !!sec?.clips[x.id]?.take && !app.rec.recording;
      const on = listeningTo(x.id) && !takeNow;
      if (sentListen.get(k) !== on) {
        host.send(MSG_LISTEN, k, 0, 0, on ? 1 : 0);
        sentListen.set(k, on);
      }
    });
    // Live follow: while the mic is on, the engine plays one layer from the voice, not only while a
    // take records. A take in progress keeps its own layer; otherwise the selected layer, unless it
    // listens (the mic is its raw input already), is Poly (no live poly sound yet), or the transport
    // is playing its take's audio back through its input element (playback plays what was recorded,
    // as for Listen above; arming would put the mic in its place).
    const selLayer = sel >= 0 ? app.doc.layers[sel] : undefined;
    const wantArmed = liveArmTarget({
      mic: !!app.stream, holding: capture.holding, activeLayer: capture.activeLayerIndex,
      activeListening: capture.activeListening, activePoly: capture.activePoly,
      sel, selListening: !!selLayer && listeningTo(selLayer.id), selPoly: !!selLayer && isPoly(selLayer),
      selTakePlaying: !!selLayer && !!sec?.clips[selLayer.id]?.take && inputAt(selLayer.patch) >= 0,
    });
    if (wantArmed !== armedSent) {
      if (wantArmed >= 0) host.arm(wantArmed, true);
      else host.arm(armedSent, false);
      armedSent = wantArmed;
    }
  }

  // ============================================================================================
  // The three sides and the Worm
  // ============================================================================================

  let timeline!: GlTimeline;
  let ribbon: Ribbon | null = null;
  let ribbonCanvas: HTMLCanvasElement | null = null;
  let ribbonHost: HTMLElement | null = null;
  const ribbonFrames: Float32Array[] = [];

  const mainSide = new MainSide(shell.panes.main, {
    app, section, layer,
    presets: () => ({
      demo: presetLibrary.demoPresets(),
      factory: presetLibrary.factoryPresets(),
      user: presetLibrary.userPresets(),
      groups: presetLibrary.groups(),
    }),
    onOpenPresets: openPresetBrowser,
    onSavePreset: () => openPresetBrowser('save'),
    onExportPreset: () => exportPreset(),
    onImportPreset: (file) => { void importPreset(file); },
    onImportAudio: (file) => { void importAudio(file); },
    onOpenPatch: (split) => { layout.setSides(split ? ['main', 'patch'] : ['patch']); },
    onStatus: say,
    onMountTimeline: (host) => {
      // gl-timeline.ts finds its canvas, lane names, scroller and note by id: build exactly those here.
      const body = el('div', 'tl-body', { id: 'tlBody' });
      const names = el('div', 'tl-names', { id: 'tlNames' });
      const scroll = el('div', 'tl-scroll', { id: 'tlScroll' });
      scroll.append(el('canvas', '', { id: 'timeline', tabindex: '0', 'aria-label': 'Section timeline. Left and right pick a note or hit, up and down pick a lane, Shift with an arrow moves it, Delete removes.' }));
      body.append(names, scroll);
      host.append(body, el('p', 'status', { id: 'tlNote' }));
      timeline = new GlTimeline(app, () => acted('timeline'));
    },
    onMountRibbon: (host) => {
      ribbonHost = host;
      host.dataset.tour = 'ribbon';
      ribbonCanvas = el('canvas', 'ribbon-live', { id: 'ribbon', 'aria-label': 'Live pitch ribbon. It shows your voice while the mic is on.' });
      host.append(ribbonCanvas, el('span', 'ms-ribbon-empty', { 'aria-hidden': 'true' }, 'Your voice draws here while the MIC is on'));
      ribbon = new Ribbon(ribbonCanvas, 8, 36);
    },
    onInfluenceAction: (action, payload) => influenceAction(action, payload),
    onKitAction: (action, slot, file) => kitAction(action, slot, file),
    onLaneTarget: (target) => {
      const l = layer();
      if (!l) return;
      timeline.laneShown.set(l.id, target);
      timeline.invalidate();
    },
  });
  const patternTable = mainSide.slots.patternTable;
  patternTable.id = 'pattern';
  patternTable.classList.add('pattern');
  patternTable.setAttribute('role', 'grid');
  patternTable.setAttribute('aria-label', 'Pattern. Arrows move, Enter adds, Delete removes.');

  const patchSide = new PatchSide(shell.panes.patch, {
    app, layer, listening: listeningTo, toggleListen: (id) => setListen(id), onStatus: say,
    onOpenPresets: () => openPresetBrowser('browse'),
  });
  const performSide = new PerformSide(app, shell.panes.perform, {
    layer, listening: listeningTo, toggleListen: (id) => setListen(id), kv,
    toggleRecord: () => toggleRecord(), recording: () => capture.recording, onStatus: say,
  });
  capture.listeningTo = listeningTo;
  capture.sceneOf = (id) => performSide.sceneOf(id);

  // ---- the Worm's real-time hooks (never undo steps)
  const auditionTimers = new Set<number>();
  let auditionVoices: { i: number; cents: number }[] = [];
  let auditionGen = 0;
  /** The document a Worm HEAR / A/B preview put in the engine (null: the project). */
  let wormPreviewDoc: Project | null = null;
  let wormPreviewSeq = 0;
  /** True while an audition-tool phrase has a staged document in the engine that no preview owns:
   *  the end of the phrase (or a stop) puts back what the engine should hold. */
  let auditionDocLoaded = false;
  /** What the engine should hold when no audition borrows it: the Worm's preview, else the project. */
  const engineDoc = (): Project => wormPreviewDoc ?? app.doc;
  function restoreAuditionDoc(): void {
    if (!auditionDocLoaded) return;
    auditionDocLoaded = false;
    void app.sync.request(engineDoc());
  }
  /** HEAR and A/B: put `doc` in the engine (null puts the project back). Settles once the engine
   *  holds it; a cold engine wakes first (it opens on the project), then takes the staged doc. */
  async function previewStaged(doc: Project | null): Promise<void> {
    const seq = ++wormPreviewSeq;
    wormPreviewDoc = doc;
    if (doc && !(await app.wake())) return;
    // A later preview (or its end) replaced this one while the engine woke.
    if (seq !== wormPreviewSeq) return;
    auditionDocLoaded = false;
    await app.sync.request(doc ?? app.doc);
  }
  function stopAudition(): void {
    auditionGen++;
    for (const t of auditionTimers) window.clearTimeout(t);
    auditionTimers.clear();
    const host = app.host;
    for (const v of auditionVoices) host?.noteOff(v.i, v.cents);
    auditionVoices = [];
    restoreAuditionDoc();
  }
  /** The Worm's audition: play `req.notes` on the layer as the request's document has it (the staged
   *  plan, when there is one). False when the layer is in neither that document nor the project. */
  function auditionNotes(req: AuditionRequest): boolean {
    stopAudition();
    if (!req.notes.length) return true;
    const asked = (req as WormAuditionRequest).doc ?? (req.staged && wormPreviewDoc ? wormPreviewDoc : app.doc);
    const find = (d: Project) => d.layers.findIndex((l) => l.id === req.layerId);
    let doc = asked;
    let i = find(doc);
    // Not in the staged document: the project's own layer, as it is, if it has one.
    if (i < 0 && doc !== app.doc) { doc = app.doc; i = find(doc); }
    if (i < 0) return false;
    const borrow = doc !== engineDoc();
    const gen = auditionGen;
    void app.wake().then(async (host) => {
      if (!host || gen !== auditionGen) return;
      void host.ctx.resume();
      if (borrow) {
        auditionDocLoaded = true;
        await app.sync.request(doc);
        if (gen !== auditionGen) return;
      }
      let last = 0;
      for (const n of req.notes) {
        const start = Math.max(0, n.startMs);
        const on = window.setTimeout(() => {
          auditionTimers.delete(on);
          host.noteOn(i, n.cents, 0, n.vel);
          auditionVoices.push({ i, cents: n.cents });
        }, start);
        const end = start + Math.max(10, n.durMs);
        last = Math.max(last, end);
        const off = window.setTimeout(() => {
          auditionTimers.delete(off);
          host.noteOff(i, n.cents);
          const k = auditionVoices.findIndex((v) => v.i === i && v.cents === n.cents);
          if (k >= 0) auditionVoices.splice(k, 1);
        }, end);
        auditionTimers.add(on);
        auditionTimers.add(off);
      }
      if (borrow) {
        // Let the release ring, then hand the engine back.
        const back = window.setTimeout(() => { auditionTimers.delete(back); if (gen === auditionGen) restoreAuditionDoc(); }, last + 1500);
        auditionTimers.add(back);
      }
    });
    return true;
  }
  function selectLayer(id: string): void {
    const i = app.doc.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    cursor.col = i;
    app.ui.layerId = id;
    app.ui.changed();
  }
  /** Light a control on every side on screen: Main and Patch flash their knob, Perform its stage. */
  function highlightEverywhere(id: string): void {
    const vis = layout.sides;
    if (vis.includes('main')) mainSide.highlightControl(id);
    if (vis.includes('patch')) patchSide.highlightControl(id);
    if (vis.includes('perform')) performSide.highlightControl(id);
  }
  const RAIL_CONTROLS: Readonly<Record<string, string>> = {
    play: '#play', stop: '#play', transport: '#play', capture: '#capture', cap: '#capture', record: '#record', rec: '#record',
    loop: '#loop', click: '#metro', metro: '#metro', clk: '#metro', mic: '#micBtn', undo: '#undo', redo: '#redo', panic: '#panicBtn',
    file: '#fileBtn', demos: '#demosBtn', demo: '#demosBtn', setup: '#setupBtn', help: '#helpBtn', learn: '#helpBtn', bpm: '#bpm', tempo: '#bpm', section: '#secPick',
    worm: '[data-chassis-action="worm"]', split: '[data-chassis-action="split"]',
    main: '[data-chassis-side="main"]', patch: '[data-chassis-side="patch"]', perform: '[data-chassis-side="perform"]',
  };
  let flashTimer = 0;
  function flashControl(name: string): boolean {
    const sel = RAIL_CONTROLS[name.trim().toLowerCase()];
    const target = sel ? shell.root.querySelector<HTMLElement>(sel) : null;
    if (!target) return false;
    shell.root.querySelectorAll('.hw-flash').forEach((e) => e.classList.remove('hw-flash'));
    target.classList.add('hw-flash');
    window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => target.classList.remove('hw-flash'), 2500);
    return true;
  }
  function highlightTarget(t: HighlightTarget, label?: string): void {
    if (t.layerId && t.layerId !== app.ui.layerId) selectLayer(t.layerId);
    if (t.control && !flashControl(t.control)) highlightEverywhere(t.control);
    if (t.key) highlightEverywhere(t.key);
    if (label) say(`⌖ ${label}`);
  }
  const sessionHook: SessionHook = {
    auditionNotes,
    playTransport: (sectionId) => {
      if (sectionId) goSection(app.doc.sections.find((s) => s.id === sectionId));
      void playFromTop();
    },
    stopTransport: () => { if (capture.latched) stopRecording(); else app.host?.stop(); },
    toggleListen: (layerId, on) => setListen(layerId, on),
    highlightControl: highlightTarget,
    switchSide: (side: WormSide) => { layout.setSides(side.split('+') as Side[]); },
    selectLayer,
    selectSection: (sectionId) => goSection(app.doc.sections.find((s) => s.id === sectionId)),
    selectState: (layerId, stateId) => {
      const l = app.doc.layers.find((x) => x.id === layerId);
      if (l && l.states.some((s) => s.id === stateId)) app.ui.setEditState(l, stateId);
    },
  };
  const getUiState = (): WormUiState => {
    const l = layer();
    const m = app.readMeters();
    const i = l ? app.doc.layers.indexOf(l) : -1;
    return {
      sectionId: section()?.id ?? '',
      layerId: l?.id ?? '',
      editStateId: l ? app.ui.editState(l).id : '',
      activeSides: layout.sides,
      listening: l ? listeningTo(l.id) : false,
      armed: !!m && i >= 0 && Math.round(m[M_ARMED]) === i,
    };
  };
  const worm = new WormPanel(shell.worm, {
    app, getUiState, sessionHook, onStatus: say,
    onClose: () => { layout.toggleWorm(false); },
    // HEAR and A/B play the staged document through the engine; null puts the project back. They
    // wait for this before playing, so a cold engine wakes and loads the staged doc first.
    onPreviewStaged: (doc) => previewStaged(doc),
    onHighlight: (id) => highlightEverywhere(id),
    userPresets: () => presetLibrary.userPresets(),
  });

  // ---- the Klont, now a 22 px glyph in the telemetry strip
  const glyph = new KlontGlyph(klontCanvas);
  /** The ribbon's colors, read from the chassis tokens (hardware.css), the app's as a fallback. */
  const themeColors = () => {
    const css = getComputedStyle(document.documentElement);
    const v = (k: string, k2: string, d: string) => css.getPropertyValue(k).trim() || css.getPropertyValue(k2).trim() || d;
    return { fg: v('--hw-ink', '--text', '#e7eef6'), muted: v('--hw-dim', '--dim', '#b4c4d4'), line: v('--hw-line-2', '--line', '#3d5166'), accent: v('--hw-amber', '--accent', '#f0b429') };
  };
  let ribbonColors = themeColors();
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let bands: 16 | 24 = 16;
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
  const announce = (msg: string) => {
    const live = $('tlLive');
    live.textContent = '';
    requestAnimationFrame(() => { live.textContent = msg; });
  };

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

  // ============================================================================================
  // Layout: what each side does when it comes on screen, goes compact or leaves
  // ============================================================================================

  let shownSides = new Set<Side>();
  let wormWasOpen = layout.wormOpen;
  function renderSide(side: Side): void {
    if (side === 'main') mainSide.render();
    else if (side === 'patch') patchSide.render();
    else performSide.render();
  }
  function onLayout(s: ChassisState): void {
    if (!ready) return;
    mainSide.setCompact(layout.isCompact('main'));
    patchSide.setCompact(layout.isCompact('patch'));
    performSide.setCompact(layout.isCompact('perform'));
    const now = new Set<Side>(s.sides);
    performSide.setActive(now.has('perform'));
    for (const side of now) {
      if (shownSides.has(side)) continue;
      renderSide(side);
      // Coming into Perform: how to play, and that Record is what keeps it.
      if (side === 'perform' && !capture.recording && !capture.holding) {
        const l = layer();
        say(l?.kind === 'beat'
          ? `Play ${l.name} from the pads, or the keys A S D F. Press ● REC (R) to keep what you play.`
          : `Play ${l?.name ?? 'the layer'} from the keys, or A W S E D F on the keyboard. Press ● REC (R) to keep what you play.`);
      }
    }
    shownSides = now;
    // The GL timeline and the ribbon size themselves from their boxes: a side switch, a split or a
    // seam drag changes those boxes.
    timeline.invalidate();
    if (s.wormOpen) worm.render();
    else if (wormWasOpen) {
      // Closed (Alt+W, the rail key, ×): no staged preview stays in the engine.
      if (worm.isBusy()) worm.abort();
      worm.endPreview();
    }
    wormWasOpen = s.wormOpen;
  }

  // ============================================================================================
  // Tutorials: the tour box, and the controls a step points at on the chassis
  // ============================================================================================

  /** A dialog the tour opened to show a step's control, closed when the tour moves on. */
  let tourDialog: HTMLDialogElement | null = null;
  /** The lesson the tour box is showing, so its end can be told from a tour that never ran. */
  let tourLesson: Lesson | null = null;
  /** Where a lesson step's control lives now: the side to bring up, the part of it to outline, and a
   *  knob for Main's Sound Console to light. Steps whose control is on the rail or in a dialog carry
   *  a data-tour attribute and need none of this. */
  const TOUR_PLACES: Readonly<Record<string, { side: Side; sel?: string; hl?: string; full?: boolean }>> = {
    layers: { side: 'main', sel: '.ms-left' }, 'layer-edit': { side: 'main', sel: '.ms-left' },
    'section-edit': { side: 'main', sel: '.sec-bank' }, feel: { side: 'main', sel: '.step-console' }, morph: { side: 'main', sel: '.step-console' },
    pattern: { side: 'main', sel: '.track-oled' }, timeline: { side: 'main', sel: '.track-oled' }, lane: { side: 'main', sel: '.step-console' },
    quantize: { side: 'main', sel: '.ms-bezel' }, takes: { side: 'main', sel: '.ms-bezel' }, ribbon: { side: 'main', sel: '.ms-bezel' },
    tune: { side: 'main', sel: '.ms-right', hl: 'tune.snap', full: true }, macros: { side: 'main', sel: '.ms-right', hl: 'macro1', full: true },
    gestures: { side: 'main', sel: '.ms-right', hl: 'gest.loud', full: true }, pan: { side: 'main', sel: '.ms-left', hl: 'layer.pan' },
    influence: { side: 'main', sel: '.ms-right', hl: 'influence.amount', full: true }, source: { side: 'main', sel: '.ms-right', hl: 'influence.amount', full: true },
    'hold-note': { side: 'main', sel: '.ms-right', hl: 'influence.amount', full: true },
    kit: { side: 'main', sel: '.ms-right', hl: 'kit.pitch', full: true }, teach: { side: 'main', sel: '.ms-right', hl: 'kit.pitch', full: true },
    states: { side: 'main', sel: '.ms-states', full: true }, 'state-name': { side: 'main', sel: '.ms-states', full: true },
    'sound-views': { side: 'patch' }, 'patch-view': { side: 'patch' }, 'mod-view': { side: 'patch' }, 'mod-pick': { side: 'patch' },
    env1: { side: 'patch' }, 'route-amount': { side: 'patch' }, matrix: { side: 'patch' }, shaper: { side: 'patch' }, features: { side: 'patch' },
    'perform-view': { side: 'perform' },
  };

  function paintTour(): void {
    document.querySelectorAll('.tour-on').forEach((e) => e.classList.remove('tour-on'));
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
        say('Lesson done.');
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
    let target: Element | null = document.querySelector(`[data-tour="${step.target}"]`);
    const place = TOUR_PLACES[step.target];
    if (place && !target?.closest('dialog')) {
      // Bring the side up (whole, when the control is in Main's Sound Console) and point into it.
      if (!layout.sides.includes(place.side)) layout.selectSide(place.side);
      else if (place.full && layout.isCompact(place.side) && layout.tier !== 'paged') layout.setSides([place.side]);
      if (place.hl) mainSide.highlightControl(place.hl);
      const pane = shell.panes[place.side];
      const shown = target && target instanceof HTMLElement && target.offsetParent !== null;
      if (!shown) target = (place.sel ? pane.querySelector(place.sel) : null) ?? pane;
    }
    target?.classList.add('tour-on');
    const dlg = target?.closest('dialog') ?? null;
    if (tourDialog && tourDialog !== dlg) { tourDialog.close(); tourDialog = null; }
    if (dlg instanceof HTMLDialogElement && !dlg.open) { dlg.show(); tourDialog = dlg; }
    const fold = target?.closest('details');
    if (fold) fold.open = true;
  }

  /** The rail's mic key, and the chip naming suspended audio or connected MIDI inputs. */
  function paintAudioChip(): void {
    const midi = performSide.midiNames();
    const suspended = !!app.ctx && app.ctx.state === 'suspended';
    const parts: string[] = [];
    if (suspended) parts.push('AUDIO PAUSED');
    if (midi.length) parts.push(`MIDI ${midi.join(', ')}`);
    const text = parts.join(' · ');
    if (audioChip.textContent !== text) audioChip.textContent = text;
    if (audioChip.hidden !== !text) audioChip.hidden = !text;
    if (audioChip.classList.contains('warn') !== suspended) audioChip.classList.toggle('warn', suspended);
    if (micBtn.getAttribute('aria-busy') !== 'true') {
      const on = !!app.stream;
      setOn(micBtn, on, 'cyan-on');
      const want = on ? 'MIC ON' : 'MIC';
      const l = micBtn.querySelector('.mic-l');
      if (l && l.textContent !== want) l.textContent = want;
    }
  }

  // ============================================================================================
  // Next steps (docs/ui.md "How one feature leads to the next"), in the telemetry strip
  // ============================================================================================

  type Next = [label: string, act: () => void];
  /** Put the next steps beside the status ticker as keys; with none, clear them. A press clears them too. */
  function setNext(...steps: Next[]): void {
    nextSteps.replaceChildren(...steps.map(([label, act]) => {
      const b = el('button', 'hw-btn sm next', { type: 'button' }, label);
      b.addEventListener('click', () => { setNext(); act(); });
      return b;
    }));
  }
  /** The way in, while the song is empty: hum, hear a demo, or take the tour. */
  function offerStart(): void {
    if (!songIsEmpty(app.doc) || tutorial.lesson) return;
    say(app.stream
      ? 'This song is empty. Hold ◉ CAP (or C), hum a few notes after the count-in, and let go.'
      : 'This song is empty. Hold ◉ CAP (or C) and hum a line, or hear a demo first. Use headphones.');
    setNext(['Browse demo songs', () => {
      demosDialog.open();
    }], ['Take the tour', () => { void startLesson(LESSONS[0]); }]);
  }
  /** Main, whole: the Sound Console is hidden while Main shares the deck. */
  function showMainWhole(): void {
    if (!layout.sides.includes('main') || (layout.isCompact('main') && layout.tier !== 'paged')) layout.setSides(['main']);
  }
  const NEXT_SOUND: Next = ['Pick its sound', () => {
    showMainWhole();
    mainSide.highlightControl('macro1');
    shell.panes.main.querySelector<HTMLSelectElement>('select[aria-label="Preset"]')?.focus();
    say('Pick a preset: the layer plays in the new sound at once.');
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
        ...(app.doc.name && app.doc.name !== 'Untitled' ? [] : [['Name the song', () => projectBtn.click()] as Next]),
        ['Export the mix', () => fileBtn.click()],
      ];
    }
    const beat = other.kind === 'beat';
    return [[beat ? 'Add a beat under it' : `Add a line on ${other.name}`, () => {
      selectLayer(other.id);
      if (!layout.sides.includes('main')) layout.selectSide('main');
      say(`${other.name} is selected. Hold ◉ CAP and ${beat ? 'beatbox a bar: boom, tss, ka, tss' : 'sing its line'}.`);
    }]];
  }
  function offerNext(s: string): void {
    if (/^(Placed|Imported)/.test(s)) {
      const sec = section();
      const l = layer();
      const clip = sec && l ? sec.clips[l.id] : undefined;
      const steps: Next[] = [];
      if (app.readMeters()?.[M_PLAYING] !== 1) steps.push(['Hear it', () => { void playFromTop(); }]);
      if (sec?.feel === 'grid' && clip && !clip.flex?.on) steps.push(['Quantize it', () => quantizeSelected()]);
      steps.push(NEXT_SOUND);
      setNext(...steps);
      return;
    }
    if (/^Recorded/.test(s)) {
      setNext(['See it on the track', () => { if (!layout.sides.includes('main')) layout.selectSide('main'); timeline.invalidate(); }]);
      return;
    }
    setNext();
  }
  /** Quantize turns Feel on at full strength with the Snap value as the grid (docs/quant.md): the
   *  notes keep their played timing and the clip plays them on the grid. */
  function quantizeSelected(): void {
    const sec = section();
    const l = layer();
    if (!sec || !l) return;
    const clip = sec.clips[l.id];
    if (!clip) { app.fail(`${l.name} has nothing to quantize in this section yet.`); return; }
    if (sec.feel !== 'grid') { app.fail('Quantize needs a grid section; free sections have no grid.'); return; }
    const grid = clip.timeSnap > 0 ? clip.timeSnap : PPQ / 4;
    if (app.run(() => app.store.dispatch('setFlex', { section: sec.id, layer: l.id, flex: quantizeFlex(clip.flex, grid) }))) {
      say('Quantized: it now plays on the grid. FEEL on Main’s step console lets some of your own timing back in.');
      setNext(NEXT_SOUND);
      acted('quantize');
    }
  }

  // ============================================================================================
  // Rail and telemetry painting
  // ============================================================================================

  function historyLabel(name: string | null): string {
    if (!name) return '';
    return name.includes(' ') ? name : name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  }
  function doUndo(): void {
    const name = historyLabel(app.store.history.undoName);
    if (!name) return;
    if (app.run(() => app.store.undo())) say(`Undid: ${name}.`);
  }
  function doRedo(): void {
    const name = historyLabel(app.store.history.redoName);
    if (!name) return;
    if (app.run(() => app.store.redo())) say(`Redid: ${name}.`);
  }

  function renderChrome(): void {
    const doc = app.doc;
    const sec = section();
    const name = doc.name || 'Untitled';
    if (projectBtn.textContent !== name) projectBtn.textContent = name;
    projectBtn.title = `Rename “${name}”`;
    {
      // Every section by letter and length, and a way to add one, so the stepper is also a list.
      const labels = doc.sections.map((s, i) => `${sectionLetter(i)} · ${s.feel === 'grid' ? `${s.beats} BT` : `${s.seconds} S`}`);
      const sig = doc.sections.map((s, i) => `${s.id}:${labels[i]}:${s.name}`).join('|');
      if (secPick.dataset.sig !== sig) {
        secPick.dataset.sig = sig;
        secPick.replaceChildren(...doc.sections.map((s, i) => {
          const o = new Option(labels[i], s.id);
          o.title = sectionLabel(doc, s);
          return o;
        }), new Option('+ ADD', '+'));
      }
      if (sec && document.activeElement !== secPick) secPick.value = sec.id;
      secPick.title = sec ? `Section ${sectionLabel(doc, sec)}. Pick another, or add one.` : 'Go to a section, or add one';
      secPrev.disabled = secNext.disabled = doc.sections.length < 2;
    }
    if (document.activeElement !== bpmInput && sec?.feel === 'grid') bpmInput.value = String(sec.bpm);
    bpmInput.disabled = !sec || sec.feel !== 'grid';
    setOn(loopBtn, doc.loop);
    loopBtn.title = doc.loop ? 'Loop on: after the last section, the song starts again at the first.' : 'Loop off: the song stops after the last section.';
    const m = doc.metro ?? defaultMetro();
    setOn(metroBtn, m.on);
    if (document.activeElement !== num('metroLevel')) {
      const lv = Math.round(m.level * 100);
      num('metroLevel').value = String(lv);
      num('metroLevel').setAttribute('aria-valuetext', `${lv}%`);
      $('metroLevelOut').textContent = `${lv}%`;
    }
    if (document.activeElement !== num('metroBar')) num('metroBar').value = String(m.bar);
    btn('metroVoice').textContent = m.voice === 'kit' ? 'Kit' : 'Tick';
    undoBtn.disabled = !app.store.history.canUndo;
    redoBtn.disabled = !app.store.history.canRedo;
    const uName = historyLabel(app.store.history.undoName);
    const rName = historyLabel(app.store.history.redoName);
    undoBtn.title = uName ? `Undo: ${uName} (Ctrl or ⌘ Z)` : 'Nothing to undo (Ctrl or ⌘ Z)';
    undoBtn.setAttribute('aria-label', uName ? `Undo ${uName}` : 'Undo');
    redoBtn.title = rName ? `Redo: ${rName} (Shift Ctrl or ⌘ Z)` : 'Nothing to redo (Shift Ctrl or ⌘ Z)';
    redoBtn.setAttribute('aria-label', rName ? `Redo ${rName}` : 'Redo');
    paintAudioChip();
    const l = layer();
    const li = l ? doc.layers.indexOf(l) : -1;
    const badge = l ? `L${li + 1}: ${l.name} · ${app.ui.editState(l).name}` : '—';
    if (layerBadge.textContent !== badge) layerBadge.textContent = badge;
    num('projNameInput').value = doc.name;
  }

  // ============================================================================================
  // The pattern grid, inside Main's OLED
  // ============================================================================================

  let patternSec: ReturnType<typeof section> | null = null;
  let patternLayers: Project['layers'] | null = null;
  let cursorCell: HTMLButtonElement | null = null;
  let lastPlayRow = -1;
  let playRowEl: HTMLElement | null = null;

  function renderPattern(): void {
    const sec = section();
    const table = patternTable;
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
      return;
    }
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
      const numCell = document.createElement('td');
      numCell.className = 'num';
      numCell.textContent = sec.feel === 'grid' ? `${Math.floor(r / STEPS_PER_BEAT) + 1}.${(r % STEPS_PER_BEAT) + 1}` : (r / STEPS_PER_BEAT).toFixed(2);
      tr.append(numCell);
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
            say(`Double-click, or press Enter, to write a ${l.kind === 'beat' ? 'hit' : 'note'} here. Delete removes one.`);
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
        if (!app.host) say('Hit added. Press ▶ PLAY, or Space, to hear it.');
        announce(`Added kick on ${l.name}, row ${cursor.row + 1}`);
        acted('hit');
      }
    } else {
      const id = newId('n');
      if (app.run(() => app.store.dispatch('addNote', { section: sec.id, layer: l.id, note: { id, t, dur: step, cents: 4800, hard: 0.35 } }))) {
        app.ui.select(l.id, [id]);
        if (!app.host) say('Note added. Press ▶ PLAY, or Space, to hear it.');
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

  patternTable.addEventListener('keydown', (e) => {
    if (typingIn(e.target) && e.target !== patternTable) return;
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

  // ============================================================================================
  // Every render, and the engine sync
  // ============================================================================================

  app.refreshAll = () => {
    app.ui.fit(app.doc);
    renderPattern();
    renderChrome();
    mainSide.render();
    const vis = layout.sides;
    if (vis.includes('patch')) patchSide.render();
    if (vis.includes('perform')) performSide.render();
    if (layout.wormOpen) worm.render();
    timeline.invalidate();
  };
  app.ui.subscribe(() => app.refreshAll());

  session.onChange((doc, kind) => {
    if (kind === 'swap') {
      // Nothing on screen belongs to the project that was open: its message and its last capture
      // go. (The page's first project opened before this listener, so it keeps the opening message.)
      // A take in progress belongs to the old project: drop it before anything else goes.
      if (capture.holding) capture.cancel();
      say('');
      setNext();
      if (ribbonCanvas) {
        ribbonCanvas.getContext('2d')?.clearRect(0, 0, ribbonCanvas.width, ribbonCanvas.height);
        ribbonHost?.classList.remove('drawn');
      }
      stopAudition();
      // Nothing of the old project keeps running: a Worm turn must not commit to its store, a
      // staged plan or preview must not outlive it, and no held note or HOLD drone survives.
      if (worm.isBusy()) worm.abort();
      worm.resetForProjectSwap();
      wormPreviewDoc = null;
      auditionDocLoaded = false;
      patchSide.panic();
      performSide.panic();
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
    if (kind === 'swap') offerStart();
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

  // ============================================================================================
  // Transport
  // ============================================================================================

  /** Play from the start of the selected section. The first press opens the audio. */
  async function playFromTop(): Promise<void> {
    const host = await wake();
    if (!host) return;
    await host.ctx.resume();
    const i = Math.max(0, app.doc.sections.findIndex((s) => s.id === app.ui.sectionId));
    host.seek(i, 0);
    host.play();
    if (songIsEmpty(app.doc)) {
      say(app.doc.metro?.on
        ? 'The song is empty, so only the click plays. Hum a line or open a demo to hear more.'
        : 'Nothing to hear yet: the song is empty. Hum a line or open a demo.');
    }
    acted('play');
  }
  /** One key and one keyboard key: play from the top of the section, or stop. */
  function togglePlay(): void {
    // A Record pass that is counting in or recording ends here too, and keeps what it recorded:
    // Space and ■ STOP are where hands go to stop, so they must not strand the take.
    if (capture.latched) { stopRecording(); return; }
    if (app.host && app.readMeters()?.[M_PLAYING] === 1) app.host.stop();
    else void playFromTop();
  }
  /** Finish the Record pass in progress (or drop its count-in) and stop the transport. */
  function stopRecording(): void {
    const counting = capture.counting;
    void capture.end();
    if (!counting) app.host?.stop();
  }
  playBtn.addEventListener('click', togglePlay);
  secPrev.addEventListener('click', () => stepSection(-1));
  secNext.addEventListener('click', () => stepSection(1));
  function stepSection(d: number): void {
    const n = app.doc.sections.length;
    const i = app.doc.sections.findIndex((s) => s.id === app.ui.sectionId);
    goSection(app.doc.sections[(i + d + n) % n]);
  }
  function addSection(): void {
    const sec = section();
    if (app.run(() => app.store.dispatch('addSection', { after: sec?.id, feel: 'grid', beats: sec?.beats ?? 8, bpm: sec?.bpm ?? 100 }))) {
      const i = sec ? app.doc.sections.findIndex((s) => s.id === sec.id) + 1 : app.doc.sections.length - 1;
      const next = app.doc.sections[i];
      if (next) { app.ui.sectionId = next.id; app.ui.changed(); }
    }
  }
  secPick.addEventListener('change', () => {
    const v = secPick.value;
    if (v === '+') { addSection(); renderChrome(); }
    else goSection(app.doc.sections.find((s) => s.id === v));
  });
  function goSection(next: Project['sections'][number] | undefined): void {
    if (!next) return;
    app.ui.sectionId = next.id;
    cursor.row = 0;
    app.ui.changed();
    if (app.host) app.host.seek(app.doc.sections.findIndex((s) => s.id === next.id), 0);
  }
  bpmInput.addEventListener('change', () => {
    const sec = section();
    if (!sec) return;
    const bpm = Number(bpmInput.value);
    if (!(bpm >= 20 && bpm <= 400)) { bpmInput.value = String(sec.bpm); return; }
    app.run(() => app.store.dispatch('setSection', { id: sec.id, bpm }));
  });
  bpmInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') bpmInput.blur(); });
  loopBtn.addEventListener('click', () => {
    app.run(() => app.store.dispatch('setLoop', { loop: !app.doc.loop }));
    acted('loop');
  });
  metroBtn.addEventListener('click', () => {
    const on = !(app.doc.metro?.on);
    app.run(() => app.store.dispatch('setMetro', { on }));
    acted('metro');
  });
  undoBtn.addEventListener('click', doUndo);
  redoBtn.addEventListener('click', doRedo);

  /** `! PANIC`: let go of every note from every source, now. Nothing in the document changes. */
  function panic(): void {
    performSide.panic();
    patchSide.panic();
    stopAudition();
    stopSource();
    if (noteHeld) { app.host?.noteOff(noteHeld.i, noteHeld.cents); noteHeld = null; }
    if (worm.isBusy()) worm.abort();
    // A HEAR / A/B preview ends too: the engine goes back to the project.
    worm.endPreview();
    app.host?.panic();
    say('! PANIC: every note, held key, drone and audition is silent.');
  }
  panicBtn.addEventListener('click', panic);

  // ---- Setup dialog: the click, mic timing, bands, theme

  num('roundTrip').addEventListener('change', () => {
    const v = Number(num('roundTrip').value);
    capture.roundTripMs = Number.isFinite(v) ? Math.max(0, Math.min(400, v)) : 30;
    num('roundTrip').value = String(capture.roundTripMs);
  });
  num('metroBar').addEventListener('change', () => {
    const bar = Number(num('metroBar').value);
    if (!Number.isInteger(bar) || bar < 1 || bar > 32) {
      num('metroBar').value = String(app.doc.metro?.bar ?? 4);
      return;
    }
    app.run(() => app.store.dispatch('setMetro', { bar }));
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

  function dialogNote(id: 'fileStatus' | 'setupStatus', msg: string, isErr = false): void {
    const note = $(id);
    note.setAttribute('role', isErr ? 'alert' : 'status');
    note.textContent = msg;
    note.classList.toggle('is-err', isErr && msg !== '');
  }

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
    say('Measuring the mic timing: five chirps…');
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
      say(okMsg);
      shell.telemetryStatus.classList.remove('is-warn');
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
    say(msg);
    acted('bands');
  });
  navigator.mediaDevices?.addEventListener('devicechange', () => {
    if (capture.holding) capture.cancel();
    say('! The audio device changed. Capture is paused. Open Setup (⚙) and press Measure again before the next take.');
    shell.telemetryStatus.classList.add('is-warn');
  });

  // ============================================================================================
  // Presets and imported audio (Main's Sound Console and bezel)
  // ============================================================================================

  function exportPreset(): void {
    const l = layer();
    if (!l) return;
    const st = app.ui.editState(l);
    const match = presetLibrary.matchingPreset(l, st);
    const p = presetFromLayer(l, st, match?.preset.name ?? l.name, match?.source === 'user' ? match.folder : undefined);
    downloadPresetFile(p);
    say(`Downloaded preset "${p.name}".`);
  }
  async function importPreset(file: File): Promise<void> {
    const l = layer();
    if (!l) return;
    let res: ReturnType<PresetLibrary['importFromText']>;
    try {
      res = presetLibrary.importFromText(await file.text());
    } catch (e) {
      app.fail(e instanceof Error ? e.message : String(e));
      return;
    }
    if (!res.imported.length) {
      app.fail(res.errors[0] ?? `${file.name} is not a preset file.`);
      return;
    }
    const compat = res.imported.find((e) => (e.preset.kind === 'beat') === (l.kind === 'beat'));
    if (compat) {
      app.run(() => app.store.dispatch('loadPreset', { layer: l.id, state: app.ui.editState(l).id, preset: compat.preset }));
      say(res.imported.length === 1
        ? `Uploaded and loaded "${compat.preset.name}" in ${compat.folder}.`
        : `Uploaded ${res.imported.length} presets; loaded "${compat.preset.name}".`);
    } else {
      const first = res.imported[0];
      app.fail(`"${first.preset.name}" is saved in ${first.folder}; it is ${first.preset.kind === 'beat' ? 'a kit, for a beat layer' : 'for a melody or texture layer'}.`);
    }
    app.refreshAll();
  }
  /** An audio file as a take on the selected layer, from the start of the section. */
  async function importAudio(file: File): Promise<void> {
    const sec = section();
    const l = layer();
    if (!sec || !l) return;
    say(`Reading ${file.name}…`);
    try {
      if (!(await wake())) return;
      await capture.importFile(file, l.id, sec.id);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      // The browser's own words for a file it cannot decode say nothing about which file or what to try.
      say('');
      app.fail(/decod/i.test(why) ? `${file.name} could not be read as audio. Try a WAV, MP3, M4A or OGG file.` : why);
    }
  }

  // ============================================================================================
  // Influence: the matcher, the mic, saved sources, the source and a held note
  // ============================================================================================

  let listeningMatch: { layerId: string; clip: MicClip; live: LiveMatch } | null = null;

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
    say(`Influence: ${l.name} now moves toward ${name}. AMOUNT sets how far; COMMIT writes it into the state.`);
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

  async function influenceFromFile(file: File): Promise<void> {
    const l = layer();
    if (!l) return;
    try {
      say(`Decoding ${file.name}…`);
      const ctx = app.ctx ?? new AudioContext();
      const signal = await decodeFile(ctx, file);
      const rate = ctx.sampleRate;
      if (!app.ctx) void ctx.close();
      say(`Matching ${file.name}…`);
      const m = await (await app.matcher()).match(signal, rate);
      await commitMatch(l.id, signal, rate, file.name, m);
    } catch (e) {
      say(`Could not match ${file.name}.`);
      app.fail(e instanceof Error ? e.message : String(e));
    }
  }

  function listenStart(): void {
    const l = layer();
    const host = needMic('Hold LISTEN and make the sound.');
    if (!host || !l) return;
    const clip = new MicClip(host, host.sampleRate, MAX_SOURCE_S);
    const amount = app.ui.editState(l).influenceAmount || 1;
    const live = liveMatch(() => clip.read(), { match: (sig, rate, opts) => app.matcher().then((mm) => mm.match(sig, rate, opts)) }, (m) => {
      const cur = app.doc.layers.find((x) => x.id === l.id);
      if (cur) previewTarget(cur, m.target, amount, cur.influence?.mask ?? 0x1f);
      say(m.provisional ? 'Listening… motion is provisional; a longer sound settles it.' : 'Listening…');
    }, { sampleRate: host.sampleRate, onError: (e) => app.fail(e.message) });
    listeningMatch = { layerId: l.id, clip, live };
    say('Listening… make the sound you want this layer to move toward.');
  }
  function listenStop(): void {
    const cur = listeningMatch;
    listeningMatch = null;
    if (!cur) return;
    void cur.live.finish().then((m) => commitMatch(cur.layerId, cur.clip.read(), cur.clip.rate, 'Listening', m)).catch((e) => app.fail(e instanceof Error ? e.message : String(e)));
  }

  async function useSaved(): Promise<void> {
    const l = layer();
    if (!l) return;
    try { savedList = await loadSources(); } catch { savedList = []; }
    if (!savedList.length) { app.fail('No saved source. The Influence page (Setup › Tests) keeps them.'); return; }
    let pick = 0;
    if (savedList.length > 1) {
      const list = savedList.map((s, i) => `${i + 1}. ${s.name} (${(s.signal.length / s.sampleRate).toFixed(1)} s)`).join('\n');
      const got = prompt(`Which saved source?\n${list}`, '1');
      if (got === null) return;
      pick = Math.round(Number(got)) - 1;
      if (!(pick >= 0 && pick < savedList.length)) { app.fail(`Pick a number from 1 to ${savedList.length}.`); return; }
    }
    const s = savedList[pick];
    try {
      say(`Matching ${s.name}…`);
      const signal = trimAndCap(s.signal, s.sampleRate);
      const m = await (await app.matcher()).match(signal, s.sampleRate);
      await commitMatch(l.id, signal, s.sampleRate, s.name, m);
      acted('source');
    } catch (e) {
      app.fail(e instanceof Error ? e.message : String(e));
    }
  }

  function stopSource(): void {
    const n = sourceNode;
    sourceNode = null;
    if (n) { n.onended = null; try { n.stop(); } catch { /* already stopped */ } n.disconnect(); }
  }
  async function playSource(): Promise<void> {
    if (sourceNode) { stopSource(); say('Source stopped.'); return; }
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
    say(`Playing the source, ${infl.sourceName}. PLAY SRC again stops it.`);
    acted('source');
  }

  let noteHeld: { i: number; cents: number } | null = null;
  function holdStart(): void {
    const l = layer();
    if (!l) return;
    const i = app.doc.layers.findIndex((x) => x.id === l.id);
    const cents = l.influence?.grain?.refCents ?? 4800;
    noteHeld = { i, cents };
    soundHeld(() => noteHeld?.i === i && noteHeld.cents === cents, i, cents, 0);
    acted('source');
  }
  function holdStop(): void {
    if (noteHeld) app.host?.noteOff(noteHeld.i, noteHeld.cents);
    noteHeld = null;
  }

  function influenceAction(action: 'file' | 'listenStart' | 'listenStop' | 'useSaved' | 'commit' | 'clear' | 'playSource' | 'holdStart' | 'holdStop', payload?: unknown): void {
    switch (action) {
      case 'file': if (payload instanceof File) void influenceFromFile(payload); break;
      case 'listenStart': listenStart(); break;
      case 'listenStop': listenStop(); break;
      case 'useSaved': void useSaved(); break;
      case 'commit': say('Committed: the blend is written into this state.'); acted('influence'); break;
      case 'clear': stopSource(); say('Influence cleared from this layer.'); break;
      case 'playSource': void playSource(); break;
      case 'holdStart': holdStart(); break;
      case 'holdStop': holdStop(); break;
    }
  }

  // ============================================================================================
  // Kit slots: a hit from a file or the mic, hear a slot, teach a slot
  // ============================================================================================

  async function useKitHit(signal: Float32Array, rate: number, name: string, slot: number): Promise<void> {
    const l = layer();
    if (!l || l.kind !== 'beat') { app.fail('Pick a beat layer first.'); return; }
    say(`Matching ${name}…`);
    const m = await (await app.matcher()).match(signal, rate, { decaying: true });
    const cents = m.pitched ? Math.max(0, Math.min(12000, Math.round(m.pitchCents))) : l.kit[slot]?.cents ?? 4800;
    if (app.run(() => app.store.dispatch('setKitSlot', { layer: l.id, slot, params: Array.from(m.target), cents }))) {
      say(`Slot ${slot + 1} (${SLOT_NAMES[slot]}) set from ${name}.`);
      acted('kit');
    }
  }
  async function kitFromFile(file: File, slot: number): Promise<void> {
    say(`Reading ${file.name}…`);
    try {
      const ctx = app.ctx ?? new AudioContext();
      const signal = await decodeBytes(ctx, await file.arrayBuffer());
      const rate = ctx.sampleRate;
      if (!app.ctx) void ctx.close();
      await useKitHit(signal, rate, file.name, slot);
    } catch (e) {
      say(`Could not use ${file.name}.`);
      app.fail(e instanceof Error ? e.message : String(e));
    }
  }
  /** REC HIT: the first press records, a second press (or 1.5 s) ends it and matches the hit. */
  let kitClip: { clip: MicClip; slot: number; timer: number } | null = null;
  function finishKitRecord(): void {
    const k = kitClip;
    kitClip = null;
    if (!k) return;
    window.clearTimeout(k.timer);
    const c = k.clip;
    const sig = trimAndCap(c.read(), c.rate);
    if (sig.length < 0.05 * c.rate) { say('Too short. Press REC HIT and make the hit right away.'); return; }
    void useKitHit(sig, c.rate, 'a hit', k.slot).catch((e) => app.fail(e instanceof Error ? e.message : String(e)));
  }
  function kitRecord(slot: number): void {
    if (kitClip) { finishKitRecord(); return; }
    const l = layer();
    if (!l || l.kind !== 'beat') { app.fail('Pick a beat layer first.'); return; }
    const host = needMic('Press REC HIT again and make the hit.');
    if (!host) return;
    kitClip = { clip: new MicClip(host, host.sampleRate, MAX_SOURCE_S), slot, timer: window.setTimeout(finishKitRecord, 1500) };
    say('Recording one hit… make it now (it stops by itself).');
  }
  function kitHear(slot: number): void {
    const l = layer();
    if (!l || l.kind !== 'beat') { app.fail('Pick a beat layer first.'); return; }
    const i = app.doc.layers.findIndex((x) => x.id === l.id);
    soundHeld(() => false, i, l.kit[slot]?.cents ?? 4800, slot);
  }
  let teachClip: { clip: MicClip; f0: number; slot: number } | null = null;
  function teachStart(slot: number): void {
    const l = layer();
    if (!l || l.kind !== 'beat') { app.fail('Pick a beat layer first.'); return; }
    const host = needMic('Hold TEACH and repeat one sound.');
    if (!host) return;
    teachClip = { clip: new MicClip(host, host.sampleRate, MAX_SOURCE_S), f0: host.framesTotal(), slot };
    say('Teaching… repeat one sound.');
  }
  function teachStop(): void {
    const held = teachClip;
    teachClip = null;
    const host = app.host;
    const l = layer();
    if (!held || !host || !l || !app.analysis) return;
    const c = held.clip;
    const signal = c.read();
    if (signal.length < 0.3 * c.rate) { say('Too short to teach. Hold a little longer.'); return; }
    const slot = held.slot;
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
      say(`Slot ${slot + 1} taught from ${sp.hits.length} hits. The next beat take uses it.`);
      acted('teach');
    }).catch((e) => app.fail(e instanceof Error ? e.message : String(e)));
  }
  function kitAction(action: 'file' | 'record' | 'hear' | 'teachStart' | 'teachStop', slot: number, file?: File): void {
    switch (action) {
      case 'file': if (file) void kitFromFile(file, slot); break;
      case 'record': kitRecord(slot); break;
      case 'hear': kitHear(slot); break;
      case 'teachStart': teachStart(slot); break;
      case 'teachStop': teachStop(); break;
    }
  }

  // ============================================================================================
  // Capture and the keyboard
  // ============================================================================================

  const CAPTURE_HINT = 'Hold ◉ CAP (or hold C) and sing.';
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
  holdButton(captureBtn, captureDown, () => { void capture.end(); });
  recordBtn.addEventListener('click', toggleRecord);

  /** Typing in a box, a select, anything editable or anywhere in the Worm rack never plays,
   *  captures, records or stops anything. */
  const typingAt = (t: EventTarget | null): boolean => typingIn(t) || (t instanceof Element && isTypingTarget(t));
  window.addEventListener('keydown', (e) => {
    const typing = typingAt(e.target);
    if (e.key === 'Escape') {
      // Let native Esc close an open dialog or help popover without stopping playback, and let the
      // Worm (and any box) have Esc for itself.
      if (document.querySelector('dialog[open]') || document.querySelector(':popover-open')) return;
      if (typing || e.defaultPrevented) return;
      if (performSide.cancelLearn()) return;
      const playing = app.readMeters()?.[M_PLAYING] === 1;
      // A recorded pass keeps what it has; a held capture's count-in is dropped, a held take is kept.
      if (capture.holding) stopRecording();
      else if (playing) app.host?.stop();
      else if (!$('error').hidden) app.clearError();
      return;
    }
    if (e.key === '?' && !typing && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      $<HTMLDialogElement>('keysDialog').showModal();
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && e.key.toLowerCase() === 'z') {
      if (typing) return; // the box's own undo
      e.preventDefault();
      if (e.shiftKey) doRedo();
      else doUndo();
      return;
    }
    if (mod && !e.altKey && e.key.toLowerCase() === 'y') { if (typing) return; e.preventDefault(); doRedo(); return; }
    if (mod || e.altKey || typing || document.querySelector('dialog:modal')) return;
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
    const onControl = e.target instanceof Element && !!e.target.closest('button:not(.cell), summary, a, input[type="checkbox"], input[type="radio"], [role="slider"], [role="button"], [role="tab"]');
    if (e.key !== ' ' || e.repeat || onControl) return;
    e.preventDefault();
    togglePlay();
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'KeyC' && capture.holding) void capture.end();
  });

  // ============================================================================================
  // File
  // ============================================================================================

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
  fileBtn.addEventListener('click', () => { void openFile(); });
  // The song's name on the rail opens the same dialog with the name ready to type over.
  projectBtn.addEventListener('click', () => { void openFile().then(() => num('projNameInput').select()); });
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
      say('This song is new and empty already.');
      return;
    }
    const b = btn('newBtn');
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    try {
      await session.create('Untitled');
      closeFile();
      say('Created a new song.');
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
      say('Saved.');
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
      say(msg);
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
      say(msg);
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
      say(`Deleted “${oldName}”.`);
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
        say(session.historyReset ? UPGRADED
          : `Opened ${app.doc.name || 'Untitled'}.${songIsEmpty(app.doc) ? '' : ' Press ▶ PLAY, or Space, to hear it.'}`);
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
      say(msg);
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
      say('Rendering the mix…');
      // At the rate the takes were captured at, as live playback runs: a take stretches only at
      // its own rate (docs/Q2.md), and the export then matches what is heard.
      const sampleRate = app.host?.sampleRate;
      const job = renderer.render(song, { once: true, settle: true, maxSeconds: Math.min(180, Math.max(2, seconds + 12)), ...(sampleRate ? { sampleRate } : {}) }, (p) => {
        const msg = `Rendering the mix: ${p.seconds.toFixed(1)} s…`;
        dialogNote('fileStatus', msg);
        say(msg);
      });
      const res = await job.promise;
      const wavName = `${(app.doc.name || 'earworm').replace(/[^\w.-]+/g, '_')}.wav`;
      download(encodeWav([res.left, res.right], res.sampleRate), wavName);
      const doneMsg = `Mix saved to your downloads as ${wavName}.`;
      dialogNote('fileStatus', doneMsg);
      say(doneMsg);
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
      say(historyResets(got.savedSchema)
        ? `Imported ${got.doc.name}. It was saved by an earlier version, so its undo history starts fresh.`
        : `Imported ${got.doc.name}.`);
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
      say(msg);
    } finally {
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  });

  // ============================================================================================
  // Learn and demos
  // ============================================================================================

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
        else if (!to.empty) say(`Back in ${to.name || 'Untitled'}.`);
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
    say(away && !away.empty
      ? `This is the ${demo.name} demo. Your song “${away.name || 'Untitled'}” is saved and waiting.`
      : `This is the ${demo.name} demo: ${demo.blurb.charAt(0).toLowerCase()}${demo.blurb.slice(1)} Press ▶ PLAY to hear it.`);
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
  const demosDialog = new DemosDialog({
    demos: DEMOS,
    demoPresets: () => presetLibrary.demoPresets(),
    layer,
    onOpenDemo: async (id, autoPlay) => {
      await openDemo(id);
      if (autoPlay) await playFromTop();
    },
    onLoadDemoPreset: (preset) => {
      const l = layer();
      if (!l || (preset.kind === 'beat') !== (l.kind === 'beat')) return false;
      const ok = app.run(() => app.store.dispatch('loadPreset', { layer: l.id, state: app.ui.editState(l).id, preset }));
      if (ok) {
        say(`Loaded demo preset "${preset.name}". Undo puts the previous sound back.`);
        app.refreshAll();
      }
      return ok;
    },
    onOpenPresetLibrary: () => openPresetBrowser('browse'),
    onStartTour: () => { void startLesson(LESSONS[0]); },
  });
  demosBtn.addEventListener('click', () => demosDialog.open());
  helpBtn.addEventListener('click', () => $<HTMLDialogElement>('helpDialog').showModal());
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
    say('Lesson closed. Learn (?) has the rest.');
    setNext(...backStep());
  });
  // The skip link lands on the deck.
  document.querySelectorAll<HTMLAnchorElement>('a.skip').forEach((link) => {
    link.addEventListener('click', (e) => {
      const target = document.getElementById(link.getAttribute('href')?.slice(1) ?? '');
      if (target) { e.preventDefault(); target.focus(); }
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
  setupBtn.addEventListener('click', () => {
    dialogNote('setupStatus', '');
    $<HTMLDialogElement>('setupDialog').showModal();
  });
  btn('learnKeys').addEventListener('click', () => { $<HTMLDialogElement>('helpDialog').close(); $<HTMLDialogElement>('keysDialog').showModal(); });

  // ---- theme: System follows prefers-color-scheme; Light and Dark are kept in this browser.
  const THEME_KEY = 'earworm.theme';
  const retheme = () => {
    ribbonColors = themeColors();
    glyph.retheme();
    timeline.retheme();
    for (const side of layout.sides) renderSide(side);
  };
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

  // ============================================================================================
  // Audio and the mic, opened by the first press that needs them
  // ============================================================================================

  btn('errorDismiss').addEventListener('click', () => app.clearError());

  function micErrorMessage(e: unknown): string {
    const err = e as DOMException | Error | null;
    const name = err?.name ?? '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'No microphone: permission was denied. Allow the mic in your browser’s address bar, then press MIC again. Everything but singing still works.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'No microphone was found. Connect a microphone, then press MIC again. Everything but singing still works.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'The microphone is in use by another app or unavailable. Close the other app, then press MIC again.';
    }
    if (name === 'SecurityError' || !navigator.mediaDevices?.getUserMedia) {
      return 'Microphone access is unavailable in this browser or context (requires HTTPS or localhost). Playback still works.';
    }
    const msg = err && 'message' in err && err.message ? err.message : String(e);
    return `No microphone: ${msg}. Press MIC to try again.`;
  }

  const onMicEnded = () => {
    sendListen(app.readMeters());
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
        if (ctx?.state === 'suspended') say('Audio paused by the browser. Press ▶ PLAY to resume.');
      });
      const iso = typeof crossOriginIsolated === 'boolean' && crossOriginIsolated ? '' : ' This page is not cross-origin isolated.';
      $('engineStatus').textContent = host.mode === 'shared' ? 'SOUND ON' : 'SOUND ON (COMPAT)';
      $('engineStatus').title = `${host.mode === 'shared' ? 'Shared' : 'Fallback'} audio, ${ctx.sampleRate} Hz.${iso}`;
      app.refreshAll();
      return host;
    } catch (e) {
      app.fail(e instanceof Error ? e.message : String(e));
      if (!app.host) { void ctx?.close(); app.ctx = null; app.stream?.getTracks().forEach((t) => t.stop()); app.stream = null; }
      $('engineStatus').textContent = '! SOUND DID NOT START';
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
    micBtn.disabled = true;
    micBtn.setAttribute('aria-busy', 'true');
    const label = micBtn.querySelector('.mic-l');
    if (label) label.textContent = 'MIC…';
    say('Requesting microphone…');
    try {
      if (!(await wake())) return false;
      if (app.stream) return true;
      await capture.enableMic(onMicEnded);
      sendListen(app.readMeters());
      say(`Mic on: ${layer()?.name ?? 'the selected layer'} plays from your voice. ${then}`);
      app.clearError();
      return true;
    } catch (e) {
      say('Mic stayed off. Playback still works.');
      app.fail(micErrorMessage(e));
      return false;
    } finally {
      micBtn.disabled = false;
      micBtn.removeAttribute('aria-busy');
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
  micBtn.addEventListener('click', () => {
    if (app.stream) { capture.disableMic(); sendListen(app.readMeters()); app.refreshAll(); }
    else void micOn(CAPTURE_HINT);
  });

  // ============================================================================================
  // The frame loop: meters read once, then every side, the Klont, the ribbon, the timeline and the
  // rail's readouts
  // ============================================================================================

  let lastMeters = 0;
  let lastCapturing = false;
  let lastHolding: boolean | null = null;
  let lastPlaying: boolean | null = null;
  let lastRecState = '';
  let lastPosText = '';
  let lastPosTitle = '';
  let lastCost = '';
  let lastCostHot = false;
  const tick = () => {
    requestAnimationFrame(tick);
    capture.poll();
    const m = app.readMeters();
    sendListen(m);
    timeline.frame();
    const capturing = capture.holding || capture.recording;
    if (capturing !== lastCapturing) {
      lastCapturing = capturing;
      document.body.classList.toggle('capturing', capturing);
    }
    if (capture.holding !== lastHolding) {
      lastHolding = capture.holding;
      setOn(captureBtn, capture.holding, 'rec-on');
    }
    // The Record key lights the moment it is pressed, through the count-in, so a second press is
    // read as "stop", never as "it did not take".
    const recState = capture.latched ? (capture.counting ? 'COUNT…' : 'STOP REC') : 'REC';
    if (recState !== lastRecState) {
      lastRecState = recState;
      setOn(recordBtn, capture.latched, 'rec-on');
      setKey(recordBtn, null, recState);
    }
    const singing = layer();
    const stateNow = singing ? app.ui.editState(singing) : null;
    const macroNow = (i: number) => m ? m[M_MACRO_LIVE + i] : (stateNow?.macros[i] ?? 0.5);
    glyph.draw({
      bright: macroNow(0), grit: macroNow(3), motion: macroNow(2), space: macroNow(4),
      noise: stateNow && singing ? stateVocab(singing, stateNow)[P['src.noise_mix']] : 0.1,
    }, reduceMotion);
    // The ribbon draws the voice whenever the mic is on: the take from its first frame while one
    // records, else the last 3 s, so the mic's pitch shows before anything is recorded.
    const origin = capture.originFrame();
    if (ribbon && app.stream && app.host && layout.sides.includes('main')) {
      const total = app.host.framesTotal();
      const n = origin != null ? Math.min(800, Math.max(0, total - origin)) : Math.min(300, total);
      const raw = app.host.readFrames(total - n, n);
      ribbonFrames.length = 0;
      for (let i = 0; i < n; i++) ribbonFrames.push(recordFromFrame(raw.subarray(i * 25, i * 25 + 25)));
      ribbon.draw({ count: ribbonFrames.length, get: (back) => ribbonFrames[ribbonFrames.length - 1 - back] ?? null },
        singing?.tune.scale ?? 0, singing?.tune.root ?? 0, ribbonColors, true);
      if (ribbonHost && !ribbonHost.classList.contains('drawn')) ribbonHost.classList.add('drawn');
    }
    const vis = layout.sides;
    if (vis.includes('main')) mainSide.frame(m);
    if (vis.includes('patch')) patchSide.frame(m);
    if (vis.includes('perform')) performSide.frame(m);
    const secNow = section();
    if (m && secNow) {
      const playing = m[M_PLAYING] === 1;
      if (playing !== lastPlaying) {
        lastPlaying = playing;
        setOn(playBtn, playing);
        setKey(playBtn, playing ? '■' : '▶', playing ? 'STOP' : 'PLAY');
      }
      const pos = m[M_SECTION_POS];
      const secPlaying = app.doc.sections[Math.round(m[M_SECTION])] ?? secNow;
      const posText = playing ? positionLabel(secPlaying, pos) : positionLabel(secNow, 0);
      if (posText !== lastPosText) {
        lastPosText = posText;
        posRead.textContent = posText;
      }
      // The pattern grid is written time: under Meter 1's pattern the playing row skips dropped
      // beats and goes back for repeated ones.
      const row = playing && secPlaying.id === secNow.id ? playRow(secPlaying, writtenAt(app.doc, secPlaying, pos)) : -1;
      if (playing && playedBar(app.doc, secPlaying) !== metroBar) pushMetro(app.doc, secPlaying);
      const beat = m[M_METRO_BEAT];
      const posTitle = beat >= 0 ? `Beat ${Math.round(beat) + 1} of the bar` : 'Where the song is: beat, then step, like the rows of the pattern';
      if (posTitle !== lastPosTitle) {
        lastPosTitle = posTitle;
        posRead.title = posTitle;
      }
      if (row !== lastPlayRow) {
        lastPlayRow = row;
        playRowEl?.classList.remove('play');
        playRowEl = row >= 0 ? patternTable.querySelector<HTMLElement>(`tbody tr[data-row="${row}"]`) : null;
        playRowEl?.classList.add('play');
      }
    }
    if (performance.now() - lastMeters > 200) {
      lastMeters = performance.now();
      paintAudioChip();
      const load = m ? m[M_LOAD] : NaN;
      const vox = m ? Math.round(m[M_ACTIVE_VOICES] ?? 0) : 0;
      const text = `COST ${Number.isFinite(load) ? `${Math.round(load * 100)}%` : '—'} · ${vox} VOX`;
      if (text !== lastCost) { lastCost = text; costChip.textContent = text; }
      const hot = Number.isFinite(load) && load >= 0.85;
      if (hot !== lastCostHot) {
        lastCostHot = hot;
        costChip.classList.toggle('hot', hot);
        costChip.title = hot ? 'The engine is near its budget: voices may be stolen. Fewer voices or a lighter patch helps.' : 'Engine load and the voices sounding now';
      }
    }
  };

  // ============================================================================================
  // Start
  // ============================================================================================

  ready = true;
  placeBubbles();
  if (session.historyReset) say(UPGRADED);
  else if (!songIsEmpty(app.doc)) say('Press ▶ PLAY, or Space, to hear the song.');
  app.refreshAll();
  onLayout(layout.snapshot());
  if (!session.historyReset) offerStart();
  requestAnimationFrame(tick);
  let storageSnap = { usage: 0, quota: 0 };
  let lastStorageText = '';
  let lastStorageTitle = '';
  let lastStorageFull = false;
  const paintStorage = () => {
    const out = $('storageStatus');
    const n = db.pending;
    const save = n === 0 ? 'SAVED' : `SAVING ${n}`;
    const s = storageSnap;
    const full = s.quota > 0 && s.usage / s.quota >= 0.8;
    const use = s.quota > 0 ? `${(s.usage / 1e6).toFixed(1)} of ${(s.quota / 1e6).toFixed(0)} MB used` : '';
    // The numbers only matter when the browser's space is running out; until then they are a tooltip.
    const text = [save, full ? `${use}, nearly full` : ''].filter(Boolean).join(' · ');
    const title = use ? `Saved in this browser. ${use}.` : 'Saved in this browser.';
    if (text !== lastStorageText) { lastStorageText = text; out.textContent = text; }
    if (title !== lastStorageTitle) { lastStorageTitle = title; out.title = title; }
    if (full !== lastStorageFull) { lastStorageFull = full; out.classList.toggle('warn', full); }
  };
  const readStorage = () => storageEstimate().then((s) => { storageSnap = s; paintStorage(); }).catch(() => paintStorage());
  void readStorage();
  window.setInterval(() => { paintStorage(); }, 400);
  window.setInterval(() => { void readStorage(); }, 10000);
}

main().catch((e) => {
  const box = document.getElementById('error');
  const text = document.getElementById('errorText');
  if (box) { box.hidden = false; (text ?? box).textContent = `The page could not start: ${e instanceof Error ? e.message : String(e)}`; }
});
