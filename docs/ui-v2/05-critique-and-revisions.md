# 05 — Pre-Build Critique, Revisions & Priority Roadmap

This document synthesizes two independent pre-build design reviews—our own architectural review and a cross-model review by **GPT-6.3-Astra**—into concrete revisions folded into `docs/ui-v2/` before implementation begins.

---

## 1. System & Synth Additions: Flexibility, Modularity, Ease of Use & Weirdness

### P0 — Architectural Prerequisites (Fold In Before Wiring the UI & The Worm)

1. **Close TypeScript ↔ Rust Routing Validation Gaps**
   - In [`crates/klont/src/patch.rs`](../../crates/klont/src/patch.rs), Rust enforces two rules that [`web/src/synth/routes.ts`](../../web/src/synth/routes.ts) currently misses:
     - `voice.vowel` / `layer.vowel` sources MUST target `bands:*` in `pull` mode.
     - A route modulating another route's amount (`route.<id>`) MUST appear earlier in evaluation order than the route it modulates.
   - **Fix**: Introduce a single shared **Routing Capability API** (`canConnect`, `validModes`, `routeScope`, `costDelta`) + stable topological ordering of mod-on-mod routes (rejecting true cycles), consumed identically by Patch jack highlighting, Main's Synth editor, keyboard patching, and The Worm.
2. **True 100% Main ↔ Patch Parity**
   - Add a structured **`SYNTH`** bank to Main's Sound Console (Modules, Audio Wiring, Mod Matrix, Layer Sources, Channel FX + Raw Input path) so *every* operation possible physically on Patch is also possible structurally on Main via identical commands and shared selection.
3. **Staged Async Transaction Engine for The Worm**
   - `Store.batch()` is synchronous and cannot wrap multi-round streamed LLM tool calls.
   - **Fix**: Stage all Worm tool edits onto a cloned working `Project` document, compile/validate with `patchBlob`, optionally audition/compare (`A/B`), check document revision conflicts, and commit in one synchronous `store.batch(...)` with revision-pinned `UNDO THIS`. Keep real-time session actions (`noteOn`, `play`, `listen`) separate from document undo.
4. **Stable DOM & Multi-Touch Live Play Guarantee**
   - Never rebuild panel DOM during active knob drags, XY movements, or held notes; use independent pointer capture per touch/finger and expose a persistent **`! PANIC`** button on the top chassis rail.

### P1 — High-Leverage Synth, Modular & Weirdness Upgrades (Fold Into Architecture Now)

| Upgrade | Category | Why It Matters |
| --- | --- | --- |
| **Make the Human Voice the Physical Signature** | Weirdness / Identity | Promote `input` blend into an oversized **`VOICE ◄─► SYNTH`** equal-power crossfader in Output/Mix; add **`LEARN RANGE`** on sung CV (sing soft→loud to auto-calibrate `inLo..inHi`); add **Vowel Freeze (`A` / `B` + morph)**; expose derived vocal signals (`STRIKE`, `HISS`, `HUM`, `AIR`, `MOUTH`, `EFFORT`) and 6 expressive vocal patch recipes (*Ghost Choir*, *Broken Radio*, *Insect Mouth*, *Liquid Throat*, *Breathing Machine*, *Possession*). |
| **Compact Modular Utility Trio + SHAOS** | Modularity / Weirdness | Add **Sample & Hold** (triggered by onset/clock/note), **Comparator / Gate** (vocal threshold → trigger with hysteresis), **Clock Divider** (transport or onset → rhythmic pulses), **Tempo-Synced LFOs & Delay**, **Pitch Quantizer** on CV→`pitch` routes, and a Pulsar-23-inspired **SHAOS** clocked shift-register chaos source (`LOCK` / `MUTATE`). |
| **First-Class Modulation Workflow** | Ease of Use | Route **Mute / Solo / Bypass**, **Copy/Paste Shaper**, quick **`VIA`** wiring, **Macro Rename & Custom Wiring** directly from Macro CV jacks, and **Add/Remove/Drive-Select** for `shaped_noise` and `grains`. |
| **Voice Audition (`TRIG` / `HOLD` Drone) + Mono/Legato Glide + `MUTATE` / `A/B`** | Ease of Use / Weirdness | Tactile `TRIG` & `HOLD` (Drone) pads right on the Patch faceplate so you can patch hands-free; `POLY / MONO / LEGATO + GLIDE ms`; hardware **`MUTATE`** controlled patch randomizer (`5%–100%`) + **`A/B COMPARE`**. |
| **Modular Audio Mixing & Independent Samples** | Flexibility | Per-cable gain/mute or compact Mixer/CV Crossfader & 2-input Ring Mod; decouple `sampler` and `grains` from `Influence` so any recorded take syllable or imported clip can be scrubbed live with your voice. |
| **Parameter Locks + Explicit Value-Ownership Symbols** | Sequencing / Clarity | Elektron-style **Hold Step Key + Turn Knob** parameter locks (compiled into step-shaped automation lanes with auto-restore); Quantized Scene Launch (beat/bar/section); explicit parameter ownership glyphs (`◆` Stored, `↔` Morph, `≋` Auto, `✋` Override, `◉` Rec, `∿` Mod). |

### P2 — Deferred (Architecture Extension Points Reserved)
- Arbitrary cross-layer audio/CV sidechain buses (`BUS A–D`), dedicated bounded-delay feedback modules, vocal gesture loop memory, full MPE, spectral resynthesis, continuous live AI improvisation.

---

## 2. Hardware UI & Wireframe Revisions Applied

Every structural issue uncovered in the first wireframe review is resolved in the updated specs and [`wireframes.html`](wireframes.html):

1. **Physical Hierarchy (3 Knob Sizes, Less Box Clutter)**:
   - Establish **Hero Knobs** (`48–56px`: Filter Cutoff, Voice↔Synth Blend, Shaper Amount), **Standard Encoders** (`34–40px`: Macros, Res, Env/LFO, FX), and **Trim Pots** (`24–28px`: Fine/Pan/Gestures).
   - Reserve crisp white silkscreen outlines for real hardware modules; use quieter etched separators, recessed OLED glass wells, physical LED meters, and engraved corner brackets for selection.
2. **Main Becomes a Real Hardware Workstation**:
   - **8 permanent recessed Layer slots** (active layers + blank hardware sockets).
   - Dedicated horizontal **`A–H` Section bank** directly above the Timeline OLED.
   - **16 physical Sequence Step Keys** underneath the display, changing function across `PATTERN | METER | MORPH | P-LOCK | TAKES`.
   - Oversized **`VOICE ◄─► SYNTH`** blend + **`SYNTH`** structured parity tab in Right Sound Console.
3. **Patch Becomes Truly Pulsar-23-Grade & Uncluttered**:
   - **Left-to-right audio flow & bottom-to-top modulation flow** with aligned jack rails.
   - **Spatial Memory** (stable module positions + vacant sockets + `TIDY` action).
   - **Dedicated `VOICE | LAYER` toggle** on `SUNG CV`, **`LEARN`** calibration button, distinctive **16-pin `VOWEL` bus socket**, and **`FREEZE A / B`** pads.
   - **Built-in `TRIG` & `HOLD` (Drone) touch pads**, **Live Oscilloscope**, **`MUTATE`**, **`A/B`**, and oversized **`VOICE ◄─► SYNTH`** crossfader in the Output bay.
   - **Default Cable Mode = `SIGNAL`** (Audio + PM + selected-module CV only, plus `FOCUS | ALL | AUDIO | CV | HIDE` + press-and-hold jack peek).
   - **Full-featured Shaper Panel** (lower ~30% temporary panel with large live curve OLED, oversized bipolar Amount knob, Bypass, Unplug).
4. **Perform Becomes Genuinely Playable**:
   - **Authentic overlapping piano keyboard** (`KEYS | ISO PADS` switch; 4 huge MPC pads for Beat layers).
   - Playable **Spring-Return Pitch Ribbon**, **Mod Strip**, **`HOLD` Sustain**, and **`VOWEL FREEZE`** pad beside compact vocal meters.
   - **4×2 Large Backlit Scene Pads** with quantized launch indicator + XY Pad with `FREE | SPRING | LATCH` modes.
5. **Dual-Side Split Compact Bugs Fixed**:
   - Compact Patch uses an intentional **Active Bank Switcher (`VOICE+OUT | MODS | CV | FX`)** with persistent signal strip and edge sockets—NEVER drops `VOICE OUT` or `PITCH`!
   - Compact Perform preserves Vocal/Expression strip, XY, Scenes, and wide playable keys with zero header overflow (fixing `MIDI LEARN`/`MAP` clipping).
   - Production target: true container-aware layout at `>= 1280×720` (no CSS transform scaling hack in production!).
6. **The Worm Upgraded to a Hardware Co-Processor Terminal**:
   - Physical **`ASK | DESIGN | DIRECT`** operating mode switch.
   - Staged **Change Receipt** with dedicated hardware keys: **`▶ HEAR`**, **`A/B`**, **`✓ APPLY`**, **`↶ UNDO`**, **`⌖ SHOW ME`**, **`■ STOP`**.
   - Coordinates cleanly with Patch's Shaper panel (never obscures Output FX or Shaper controls).
   - Session-memory API key default with explicit persistence opt-in & local-proxy support.
