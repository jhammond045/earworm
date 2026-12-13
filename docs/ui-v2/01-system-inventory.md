# 01 — Earworm Full System Inventory

This document captures the complete architecture of Earworm as built today (through milestones M0–M5, modular synth stages S1–S5, poly capture P3, flex quantize Q1–Q2, meter remap R1, and UI pass UI1). It serves as the ground truth so the hardware UI rebuild and **The Worm** preserve 100% of Earworm's capabilities.

---

## 1. High-Level System Architecture

Earworm is a local-first, cross-origin isolated web application (`COOP: same-origin`, `COEP: require-corp`, with `coi-serviceworker.js` for GitHub Pages) pairing a deterministic Rust/WASM audio engine with a vanilla TypeScript + WebGL2 frontend.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Main Thread (TypeScript + WebGL2)                                       │
│  • Immutable Project Document (Schema 7) + Pure Commands (commands.ts)  │
│  • Store + Undo/Redo Journal + IndexedDB + Blob Store (persist.ts)      │
│  • Patch Validator & Binary Compiler (synth/patch.ts, project/compile)  │
│  • Web MIDI Input & Learn Mapping (perform/midi.ts)                     │
│  • UI Views (app/*.ts)  [+ future: Hardware UI & The Worm Agent]        │
└───────────┬─────────────────────────────┬───────────────────────────────┘
            │ SharedArrayBuffer Rings     │ Workers
            │ (MessagePort fallback)      │  • Second-pass analysis (pYIN,
            ▼                             │    onset/hit-shape, Basic Pitch)
┌───────────────────────────────────────┐ │  • Influence Matcher (m4)
│ AudioWorklet (crates/klont → WASM)    │ │  • Offline WAV Renderer (m1)
│  • Zero-alloc real-time DSP           │ │  • Storage / Blob Worker
│  • Live Vocal Feature Front-End (10ms)│ └───────────────────────────────┘
│  • 8 Layers × up to 8 Voices          │
│  • Modular Voice Graph + Mod Matrix   │
│  • Channel FX Chain + Raw Input Blend │
│  • Sequencer, Flex Warp, Meter Remap  │
│  • Meter Block → Main Thread (60fps)  │
└───────────────────────────────────────┘
```

### Non-Negotiable Engine Invariants
- **Single source of truth**: Every document mutation goes through `web/src/project/commands.ts` via `app.store.dispatch(...)` or `app.store.batch(...)`. Commands are pure, validate all bounds/caps/cycles, and emit JSON-patch `Op[]` for undo/redo.
- **Live preview without polluting undo**: Dragging a knob or shaper uses `app.previewDoc(...)` to push changes to the engine immediately, then commits once on release via `app.runRestoring(...)`.
- **Deterministic audio**: Live playback and offline WAV export run the identical WASM engine (`klont.wasm`) and null within `-90 dB`.
- **No audio-thread allocations**: All patches respect hard engine caps; structure edits crossfade layer output over 5 ms cleanly.

---

## 2. Project Document Model (Schema 7)

Defined in [`web/src/project/types.ts`](../../web/src/project/types.ts):

- **`Project`**: `id`, `name`, `sections[]`, `layers[]` (max 8), `takes: Record<id, Take>`, `loop: boolean`, `metro: Metro`, `perform: Perform`, `meters: Meter[]`.
- **`Section`**: `id`, `name`, `feel: 'grid' | 'free'`, `beats` (grid), `seconds` (free), `bpm` (20–400), `repeats`, `rampMs`, `clips: Record<layerId, Clip>`, `play?: Record<meterId, number[]>` (meter beat remap pattern).
- **`Layer`** (max 8; kinds: `'melody' | 'beat' | 'texture'`):
  - Mix: `level` (-60..12 dB), `pan` (-1..1), `mute`, `color`
  - Sound: `patch: Patch` (structure shared by all states), `states: State[]` (up to 8; each holds `values: Record<string, number>` in `0..1`, `macros: number[8]`, `influenceAmount`)
  - Vocal & Capture: `tune: Tune` (`snap`, `speedMs`, `slides`, `vibrato`, `levelOut`, `root`, `scale`, `refCents`, `octave`), `depth: GestureDepth` (`loud`, `open`, `hard`, `breath`, `mouth`), `follow` (beat hit-shape follow), `kit: KitSlot[4]` (default cents per slot), `capture?: CaptureMode` (`mono` or `poly` with `guitar`/`piano`/`other` and 1–8 channels), `influence?: Influence`, `sceneMs` (default 400 ms).
- **`Clip`** (`MelodyClip` or `BeatClip`):
  - `take`, `takes[]` (take stack), `loopLen`, `timeSnap`
  - `notes[]` (`t`, `dur`, `cents`, `hard`, `vel`, optional `curve` for poly) or `hits[]` (`t`, `dur`, `slot` 0..3, `strength`, `shape` with 9 hit-shape fields)
  - `warp[]` (take-seconds to clip-time anchors)
  - `morph[]` (`MorphMarker`: `t`, `state`, `lenMs`, `shape`: `line|ease|late|step|wobble`)
  - `auto[]` (`AutoLane`: `target`, `points[]` with `t`, `v`, `shape`: `line|ease|step`)
  - `flex?: Flex` (`on`, `grid`, `triplets`, `feel` straight/swing, `strength`, `slotStrength[4]`, `catch`, `audio`: `hits|smooth`)
  - `meter?: string` (locked meter id, or undefined = free)
- **`Perform`**:
  - `map: MidiMapping[]` (`device`, `channel`, `cc`, `target: { layer, key }`)
  - `channels: string[16]` (MIDI ch → layer id, or `''` for selected layer)
  - `xy: [PerfTarget | null, PerfTarget | null]`

---

## 3. Modular Synth Architecture & Catalog

Defined in [`crates/params/modules.toml`](../../crates/params/modules.toml), [`crates/params/params.toml`](../../crates/params/params.toml), and [`web/src/synth/patch.ts`](../../web/src/synth/patch.ts).

### Two Audio Scopes
```text
PER VOICE (1..8 voices, mono, DAG — no audio cycles)
  [Sources: partials, osc, noise, sampler, click]
        ──(audio cables, + osc.pm audio-rate FM)──▶
  [Processors: amp, filter, fold, clang, comb]
        ──▶ voice.out[] sum ──▶ choke gain ─┐
                                            ▼
PER LAYER (stereo)                      LAYER SUM ──▶ [Mono FX: crush, tape, cfilter]
  [Layer Sources: shaped_noise, grains] ────┘            │ (optional `input` blend point:
  (gated by chosen voice envelope)                       │  pre-input FX can run on synth or raw)
                                                         ▼
                                                [Level, Pan] ──▶ [Stereo FX: delay, reverb, cfilter]
                                                                       ──▶ [Width] ──▶ Master
```

### Complete Module Catalog & Engine Caps

| Type | Scope | Inputs | Key Parameters | Cost (ns/smp) | Max Cap |
| --- | --- | --- | --- | --- | --- |
| `partials` | Voice Source | — | `level`, `tilt`, `oddeven`, `stretch`, `jitter`, `modal`, `damp`, `f1_freq/gain`, `f2_freq/gain`, `tone_bands.0..15`, `octave`, `fine` | 18.5 (+11 rebuild) | 1 / voice |
| `osc` | Voice Source | `pm` (audio-rate) | `level`, `wave` (sine→tri→saw→sq), `pw`, `octave`, `semi`, `fine`, `pm` | 2.5 | 4 / voice |
| `noise` | Voice Source | — | `level`, `colour` (white→pink→brown) | 2.0 | 2 / voice |
| `sampler` | Voice Source | — | `level`, `start`, `loop`, `loop_start`, `loop_len`, `follow`, `octave`, `fine` | 3.5 | 1 / voice |
| `click` | Voice Source | — | `start`, `end`, `colour` | 0.5 | 1 / voice |
| `amp` | Voice Proc | `in` | `gain` (0..2, scalable) | 2.0 | 4 / voice |
| `filter` | Voice Proc | `in` | `cutoff`, `res`, `morph` (LP→BP→HP), `track` | 5.0 | 2 / voice |
| `fold` | Voice Proc | `in` | `amount`, `bias` | 17.0 | 1 / voice |
| `clang` | Voice Proc | `in` | `amount`, `ratio` | 7.0 | 1 / voice |
| `comb` | Voice Proc | `in` | `amount`, `tune`, `decay` | 3.5 | 1 / voice |
| `env` | Voice Mod | — | `mode` (ADSR/decay/one-shot), `attack`, `hold`, `decay`, `sustain`, `release`, `trigger` (note/onset) | 0.1 | 4 / voice (`env1` required) |
| `lfo` | Voice / Layer Mod | — | `rate`, `wave` (sine/tri/saw/sq/rnd/drift), `level` | 0.1 | 4 / voice, 2 / layer |
| `shaped_noise` | Layer Source | driven by `env` | `level`, `bands.0..15` | 18.5 | 1 / voice slot |
| `grains` | Layer Source | driven by `env` | `level`, `size`, `density`, `pos`, `spray`, `scatter` | 45.0 | 1 / layer |
| `crush` | Channel (mono) | serial | `bits`, `rate` | 0.5 | within 8 ch FX |
| `tape` | Channel (mono) | serial | `amount` | 10.5 | within 8 ch FX |
| `cfilter` | Channel (m/s) | serial | `cutoff`, `res`, `morph` | 5.5 | within 8 ch FX |
| `input` | Channel Blend | raw mic/take | `mix` (equal-power), `trim` (-24..+12 dB) | 1.5 | 1 / channel |
| `delay` | Channel (stereo) | serial | `time`, `feedback`, `shift`, `mix` | 10.0 | 2 / channel |
| `reverb` | Channel (stereo) | serial | `size`, `damp`, `mix`, `freeze` | 29.5 | 1 / channel |

- **Additional Caps**: 16 voice modules max, 32 audio cables max, 48 voice routes max, 64 layer routes max, 8 channel FX max, 1,024 total values max.
- **Fixed Voice Value**: `voicing.depth` (unvoiced sung frame pitch→noise swap).
- **Fixed Channel Value**: `width` (0..2 stereo width).
- **Voice Budget**: Layer budget equals classic patch × 8 voices. Heavier patches dynamically step down available polyphony (1..8 voices), computed identically in TS (`voiceCount`) and Rust.
- **Classic Patch**: `partials1 → amp1 ─┐` + `click1 ─┴→ clang1 → fold1 → comb1 → filter1 → out`, with `env1..3`, `lfo1..3`, `shaped_noise1`, `grains1`, `crush1 → tape1 → delay1 → reverb1`, 34 voice routes (gestures, hit shapes, envelopes, LFOs), and 34 macro layer routes (`macro1..8`: `bright`, `body`, `wobble`, `grit`, `space`, `punch`, `air`, `length`).

---

## 4. Modulation System ("Universal Shaper")

Every modulation route (`Route`) shares one uniform pipeline evaluated every 32 samples (0.67 ms):

```text
source ──▶ range [inLo..inHi] ──▶ curve (bend or ≤8 pts) ──▶ smooth (rise/fall ms) / latch
       ──▶ polarity (up | down | both) ──▶ × (amount × unit × groupDepth × via) ──▶ target (add | scale | pull | oct)
```

### Modulation Sources
- **Per-Voice Sources** (target voice patch values + `pitch` + `bands:*` + `oct:*`):
  - `env1`..`env4`, `lfo1`..`lfo4`
  - `note.pitch`, `note.velocity`, `note.hardness`
  - Beat hit shapes: `note.attack`, `note.burst`, `note.bend`, `note.hold`, `note.vowel`, `note.tone`, `note.endClick`
  - Sung features (per voice): `voice.pitch`, `voice.volume`, `voice.openness`, `voice.breath`, `voice.hardness`, `voice.onset`, `voice.voicing`, `voice.vowel`, `voice.intensity`
- **Per-Layer Sources** (target any value in the layer, including channel FX, `width`, or `k*.*` across all 4 kit slots):
  - `macro1`..`macro8`
  - Expression: `wheel`, `bend`, `pressure`
  - `layer.lfo1`, `layer.lfo2`
  - Sung features (layer-wide, from mic when **Listening** or take on playback): `layer.pitch`, `layer.volume`, `layer.openness`, `layer.breath`, `layer.hardness`, `layer.onset`, `layer.voicing`, `layer.vowel`, `layer.intensity`

### Rules Enforced by Engine & Compiler
- No envelope or LFO may modulate any envelope or LFO parameter (prevents modulation cycles).
- `scale` mode only targets `scalable` parameters (gains, levels, mixes).
- `pitch` target only accepts per-voice sources in `add` mode.
- `latch` is valid only on per-voice routes.
- Route amount is stored as a state value (`route.<id>`), so morphing states smoothly morphs modulation depth.

---

## 5. Complete Command Surface (`commands.ts`)

Every user action—and every tool call from **The Worm**—maps onto these pure, undoable commands:

| Category | Commands |
| --- | --- |
| **Project & Transport** | `renameProject`, `setLoop`, `setMetro` |
| **Meters** | `setMeter`, `setMeterPlay`, `lockClips` |
| **Sections** | `addSection`, `removeSection`, `moveSection`, `setSection`, `duplicateSection` |
| **Layers** | `addLayer`, `removeLayer`, `setLayer` (name, level, pan, mute, color, follow, depth, tune, sceneMs, capture), `setLayerSound`, `setKitSlot` |
| **States & Values** | `addState`, `setState`, `removeState`, `setValues`, `loadPreset` |
| **Patch Structure** | `addModule`, `removeModule`, `setInputs`, `setOutputs`, `moveModule`, `addMod`, `removeMod`, `setEnvTrigger`, `addChannelFx`, `removeChannelFx`, `moveChannelFx`, `setFxPath`, `setBypass` |
| **Modulation Routes** | `addRoute`, `setRoute`, `removeRoute` |
| **Clips, Notes & Hits** | `setClip`, `setClipFields`, `addTake`, `selectTake`, `forgetTakes`, `addNote`, `moveNotes`, `resizeNote`, `deleteNotes`, `addHit`, `moveHits`, `setHitSlot`, `deleteHits`, `setFlex`, `quantize` |
| **Morph & Automation** | `addMorphMarker`, `moveMorphMarker`, `removeMorphMarker`, `setLane` |
| **Influence** | `setInfluence`, `setInfluenceAmount`, `setInfluenceMask`, `commitInfluence` |
| **Perform & MIDI** | `learnMidi`, `forgetMidi`, `setPerform` (MIDI channel→layer, XY pad targets) |

### Session / Real-Time Engine Controls (Outside Document Undo)
- Transport: `host.play()`, `host.stop()`, `host.jump(section)`, `host.panic()`
- Live Audio & Mic: `app.wake()`, `app.micOn()`, `host.arm(layerIdx, on)`, `MSG_LISTEN` (per-layer listen toggle), `measureRoundTrip()`
- Live Notes & Expression: `host.noteOn/noteOff`, `MSG_SET_PERF` (wheel/bend/pressure), `MSG_MORPH_TO` (scene trigger)
- Capture & Record: Hold Capture (`AppCapture.start(false)`), Latched Record (`toggleRecord`), Import audio take
- File I/O: IndexedDB open/save/saveAs/new/delete/cleanUp, Project ZIP export/import, Offline Stereo WAV mix export, Preset save/export/import.

---

## 6. Real-Time Telemetry Available from Engine (`app.meters`)

The WASM engine writes a lock-free `Float32Array` meter block every render quantum:
- Transport & Load: `M_PLAYING`, `M_SECTION`, `M_SECTION_POS`, `M_REPEAT`, `M_BPM`, `M_LOAD`, `M_BUDGET`, `M_ACTIVE_VOICES`, `M_MAX_VOICES`, `M_PEAK_L/R`, `M_METRO_BEAT`, `M_COUNTIN`
- Per-Layer: `M_LAYER_PEAK[0..7]`, `M_LAYER_VOICES[0..7]`, `M_LISTEN` bitmask, `M_ARMED`
- Selected Layer Live Values: `M_STORED[0..1023]`, `M_LIVE[0..1023]` (drives live modulation arcs/dots on every hardware knob!)
- Live Route Outputs: `M_ROUTES` (drives cable glow intensity & live bar on shaper curve!)
- Live Vocal Features: `M_LAYER_SRC` (8 macros, wheel/bend/pressure, 2 layer LFOs, 8 sung features) + `M_VOWEL` (16 vowel bands) + `M_MACRO_LIVE` (drives the Klont glyph).

---

## 7. Current UI Pain Points (Why We Are Rebuilding)

1. **Web-form aesthetic instead of an instrument**: Native `<fieldset>`, `<select>`, `<input type="range">` stacked in long scrolling columns make Earworm feel like a database admin panel rather than a tactile synth.
2. **Scrollbars everywhere**: The Sound column scrolls through 7 tall fieldsets; Patch/Mod scroll endlessly through cards and tables; Track collapses or scrolls awkwardly when Feel/Meter open.
3. **Patch & Mod trapped in a 340px sidebar**: Editing a modular synth graph with checkboxes in a narrow vertical column obscures the actual signal flow and makes creative patching tedious.
4. **No side-by-side workflow**: You cannot patch a synth while playing Perform, or tweak modular cables while watching the Track timeline.
5. **No conversational / intelligent assistant**: Earworm's 96+ parameters, 18 module types, and universal shaper are extraordinarily powerful—having **The Worm** directly wired into `commands.ts` unlocks instant sound design, patching, and contextual guidance.
