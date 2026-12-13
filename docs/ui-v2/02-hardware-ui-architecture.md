# 02 — Hardware UI Architecture (Chassis, Three Sides & Dual-Side Split)

This document defines the physical hardware layout, viewport-locked zero-scrollbar architecture, **Three Sides** (`MAIN`, `PATCH`, `PERFORM`), **Dual-Side Split Mode**, custom tactile control library, and colorblind-safe visual language.

---

## 1. Design Philosophy: "A Physical Instrument, Not a Web Page"

1. **Zero Scrollbars, Fixed Chassis (`100dvw × 100dvh`, `overflow: hidden`)**
   - Every pixel on screen is intentionally assigned to a fixed rack bay or flexible grid track, like a hardware synthesizer's anodized aluminum faceplate (inspired by Soma Pulsar-23, Elektron Digitone/Syntakt, Teenage Engineering OP-XY).
   - Where a bay holds more sub-functions than fit in one face (e.g., Sound's `Macros / Tune / Influence / Kit` or Track's `Feel / Meter / Morph / Auto`), **hardware page buttons** switch banks cleanly in place—never vertical scrolling or stacked `<details>` accordions.
   - Exception: The Pattern Tracker table and Timeline zoomable viewport pan/step internally using crisp hardware steppers/scrubbers (with hidden native scrollbars and explicit bar/beat navigation) rather than OS scrollbars.
2. **Tactile Hardware Controls & 3-Tier Physical Hierarchy**
   - **Three intentional knob sizes** (so hands know immediately where to go):
     - **Hero Performance Knobs (`50–60px`)**: Filter Cutoff, `VOICE ◄─► SYNTH` Blend, Shaper Amount.
     - **Standard Encoders (`36–44px`)**: Macros, Resonance, Envelope/LFO stages, FX params.
     - **Secondary Trim Pots (`26–32px`)**: Fine tuning, Pan, Key Track, Gesture trims.
   - **Rotary Encoders (SVG/Canvas custom knobs)** replace generic `<input type="range">` sliders: vertical drag to turn, `Shift+drag` for 10× fine precision, `Double-click` resets to neutral/default, arrow keys & scroll wheel supported, live OLED readout on hover/drag, and live **modulation arc + real-time moving dot** (`M_LIVE`, noting it reflects the loudest sounding voice).
   - **Explicit Value-Ownership Glyphs**: Every parameter subtly signals what currently drives it: `◆` Stored state, `↔` Morphing, `≋` Automation lane, `✋` Manual override, `◉` Recording, `∿` Modulated.
   - **Restrained Outlines**: Reserve crisp white silkscreen frames for physically meaningful modules; use quieter etched dividers, recessed OLED glass wells, physical LED segment meters, and engraved corner brackets for selection.
   - **Production Layout Rule**: Never use CSS `transform: scale()` to shrink a fixed pixel chassis in production. Use real container-aware layouts (`>= 1280×720` primary split target, `>= 1024px` compact paged split, `< 1024px` single-side paged deck) preserving minimum 24px (44px touch) hit targets and legible `>= 11px` labels everywhere.
   - **Stable DOM & Multi-Touch**: Never rebuild DOM nodes during active gestures or held notes; use independent pointer capture per finger and keep a persistent **`! PANIC`** button on the top chassis rail.
3. **Red-Green Colorblind Safety (Mandatory)**
   - Inherited from [`docs/ui.md`](../ui.md): **Zero red-vs-green distinctions anywhere.**
   - All color accents use maximum blue-yellow & luminance contrast, ALWAYS paired with shape, icon, hatch pattern, or label:
     - **Primary Active / Audio / Selection**: Luminous **Amber-Gold** (`#ffb703` / `#ff9f1c`)
     - **Modulation / CV / Signal / Links**: Electric **Cyan** (`#38d9ff`)
     - **Audio-Rate PM / Special / Worm Agent**: Electric **Violet** (`#c77dff`)
     - **Warning / Record / Over-budget**: High-luminance **Coral-White** (`#ff7a59`) ALWAYS paired with `!` / `● REC` / diagonal hatch pattern
     - **Silkscreen Ink**: Crisp **Pure/Chalk White** (`#eef2f6`) on **Matte Jet Black** (`#07090c`) and **Anodized Charcoal** (`#0f1319`) bays.
     - *(Optional Daylight / High-Contrast Paper Faceplate theme preserved via Setup: `#f3efe6` matte cream aluminum with `#12151a` black silkscreen, `#9e5b00` amber, `#006899` cyan, `#6d28d9` violet.)*

---

## 2. Master Chassis Frame (Always On Screen)

```text
┌─────────────────────────────────────────────────────────────────────────────────────────┐
│ TOP CHASSIS RAIL (44px fixed)                                                           │
│ [EARWORM] [FILE: Demo ▾]  ┃  [ MAIN ] [ PATCH ] [ PERFORM ] [◫ SPLIT]  ┃  ‹ A · 8 BT › │
│ [BPM 96] [POS 1.1] [▶ PLAY] [◉ CAP] [● REC] [↻ LOOP] [◷ CLK]  ┃  [↶][↷] [MIC●] [✦ WORM] [⚙][?] │
├─────────────────────────────────────────────────────────────────────────────────────────┤
│                                                                                         │
│                          DECK AREA (1fr, overflow: hidden)                              │
│                                                                                         │
│     • Single Side Mode: 100% width = MAIN  or  PATCH  or  PERFORM                       │
│     • Dual Side Mode:   Two sides side-by-side with draggable split handle              │
│                         (MAIN | PATCH), (MAIN | PERFORM), or (PATCH | PERFORM)          │
│     • Optional Overlay/Docked Right Bay: THE WORM Terminal (340px, slides cleanly)      │
│                                                                                         │
├─────────────────────────────────────────────────────────────────────────────────────────┤
│ TELEMETRY STRIP (28px fixed)                                                            │
│ [KLONT●] [LAYER 1: Melody · Base] │ Status ticker + Quick Next Action │ [CPU 18% · 8 VOX] [SYNC●] │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

### Side Switcher & Dual-Side Split Controls
Three physical backlit mode keys sit prominently in the top rail:
- **`[ MAIN ]`** (`Alt+1`)
- **`[ PATCH ]`** (`Alt+2`)
- **`[ PERFORM ]`** (`Alt+3`)
- **`[ ◫ ]` Split Toggle** (or **`Shift+Click`** any second side key, or `Alt+Shift+1/2/3`):
  - Clicking a side key normally selects it as the active single side.
  - Clicking **`[ ◫ ]`** (or `Shift+Click` a second side) opens **Dual-Side Mode**, displaying two sides simultaneously side-by-side separated by a crisp 4px anodized chassis seam (draggable between 35% and 65% width).
  - Active pair indicator lights both buttons with `L` / `R` micro-badges (`[L MAIN] [R PATCH]`), and clicking the active side's `×` or clicking `[ ◫ ]` again returns to single-side focus.

### Dual-Side Container-Query Compaction Rules (Zero Scrollbars Guaranteed)
Each side declares `container-type: inline-size` so it adapts intentionally to **Full Width** vs **Half Width (Dual Mode)**:

| Active Combination | Left Pane Adaptation | Right Pane Adaptation | Why It Works |
| --- | --- | --- | --- |
| **`MAIN` alone** | Full 3-bay Main: Layers/Sect (196px) + Track OLED (`1fr`) + Sound Console (320px) | — | Complete songwriting workstation |
| **`PATCH` alone** | Full 4-zone Pulsar-23 faceplate: CV/Macros + Voice Audio + Mods/Sources + Channel FX | — | Maximum patchbay clarity & room |
| **`PERFORM` alone** | Full 3-column upper deck (Sung/Expr + XY Pad + Macros/Scenes) + full-width Keys/Pads | — | Concert-ready performance surface |
| **`MAIN + PATCH`** | Main **hides its Right Sound Console** automatically (giving Layers + Track 100% of left pane!) | Patch renders in **Compact 2-Zone Modular Layout** (Voice/FX + toggleable CV/Mod bay or tight auto-tile) | Zero redundancy: Patch *is* the live Sound panel right beside the Track! |
| **`MAIN + PERFORM`** | Main hides Right Sound Console; Layers + Track OLED fill left pane | Perform renders **Stacked Deck** (Compact Macros/Scenes/XY top, Keys/Pads bottom) | Watch timeline/pattern/clips while playing & recording passes live |
| **`PATCH + PERFORM`** | Patch renders Compact Modular Faceplate | Perform renders **Stacked Deck** (XY/Macros/Scenes + Keys/Pads) | Pure hardware synth nirvana: patch cables live while playing keys! |

---

## 3. Side 1: MAIN (Optimized Track & Sound Console)

MAIN preserves 100% of Earworm's DAW/songwriting power in a zero-scroll 3-bay hardware faceplate:

```text
┌───────────────────┬───────────────────────────────────────────────┬──────────────────────┐
│ LEFT BAY (196px)  │ CENTER DECK (1fr)                             │ RIGHT BAY (320px)    │
│                   │                                               │ (hidden in Dual mode)│
│ [ LAYERS  1..8 ]  │ Bezel: [TIMELINE|PATTERN|SPLIT] Zoom Snap     │                      │
│ ┌───────────────┐ │        [QUANTIZE] [TAKE ▾] [IMP]  [RIBBON═══] │ [ PRESET: Choir ▾ ]  │
│ │● 1 Melody  M  │ │ ┌───────────────────────────────────────────┐ │ [SAVE] [IMP] [EXP]   │
│ │■ 2 Beat   M1  │ │ │                                           │ │                      │
│ │+ MEL +BT +TX  │ │ │        WEBGL TIMELINE / PATTERN           │ │ [ STATES  1..8 ]     │
│ └───────────────┘ │ │        (Zero OS scrollbars; crisp         │ │ [1 Base][2 Wild][+]  │
│                   │ │         zoom/pan + bar steppers)          │ │                      │
│ [ LAYER | SECT ]  │ │                                           │ │ [MACROS|TUNE|INF|KIT]│
│ ┌───────────────┐ │ └───────────────────────────────────────────┘ │ ┌──────────────────┐ │
│ │ Name: Melody  │ │                                               │ │ 4×2 Rotary Knobs │ │
│ │ Takes: Mono ▾ │ │ Sub-Strip: [ FEEL | METER | MORPH | AUTO ]    │ │ BRIGHT  BODY     │ │
│ │ Lv ◐  Pan ◐  │ │ ┌───────────────────────────────────────────┐ │ │ WOBBLE  GRIT     │ │
│ │ [Remove]      │ │ │ Single-row hardware encoder & chip bay    │ │ │ SPACE   PUNCH    │ │
│ └───────────────┘ │ └───────────────────────────────────────────┘ │ │ AIR     LENGTH   │ │
│                   │                                               │ ├──────────────────┤ │
│                   │                                               │ │ GESTURES (5×◐)   │ │
│                   │                                               │ │ LOUD OPEN HARD   │ │
│                   │                                               │ │ BREATH MOUTH     │ │
│                   │                                               │ └──────────────────┘ │
│                   │                                               │ [ ⎋ OPEN PATCHbay ]  │
└───────────────────┴───────────────────────────────────────────────┴──────────────────────┘
```

### Detailed Mapping of Every Existing Main Feature
1. **Left Bay — 8 Permanent Recessed Layer Slots + Layer Mix Bottom**:
   - **8-Slot Layer Strip**: All 8 hardware slots are always visible (active layers + recessed blank sockets with `+` to add Melody/Beat/Texture). Each active slot shows slot number, kind symbol (`●` melody, `■` beat, `◆` texture), name, live LED meter, direct inline **`M`** mute toggle (hatched when muted), and Meter Lock badge (`M1`).
   - **Bottom Layer Micro-Bay**: Selected layer Name, `Takes` (`Mono` / `Poly` + instrument + voices), rotary `LEVEL` and `PAN` encoders, `Remove`.
2. **Center Deck — Horizontal Section Bank + Main OLED + 16 Physical Sequence Keys**:
   - **Section Strip (`A–H` + `+`)**: Dedicated horizontal hardware buttons directly above the timeline (`Grid/Free`, `Beats/Sec`, `Repeats`, `Ramp` popover on section double-click/gear).
   - **Top Bezel**: View selector `[ TIMELINE | PATTERN | SPLIT ]`, `Zoom`, `Snap`, `[ QUANTIZE ]`, `Take` stack picker, `[ + AUDIO ]` (Import take), and an aligned **Live Pitch Ribbon + Klont Scope** overlay.
   - **Main Screen**: WebGL2 Timeline with crisp beat/bar ruler, aligned vocal pitch trace, named kit-slot rows, subordinate morph & automation strips until focused.
   - **16 Physical Sequence Step Keys + Paged Sub-Strip (`[ PATTERN | FEEL | METER | MORPH | P-LOCK | AUTO ]`)**:
     - Sixteen tactile step buttons below the OLED switch role cleanly by page: entering steps (`PATTERN`), reordering/repeating beat chips (`METER`), placing state morphs (`MORPH`), **holding a step + turning any knob to write Elektron-style Parameter Locks** (`P-LOCK`), or scrubbing takes.
3. **Right Bay — Sound Console (Paged, Zero Scrollbars, Full Main↔Patch Parity)**:
   - Always-visible header: **Preset OLED Selector** (`‹ Choir Pad ›`, `Save`, `Imp`, `Exp`), **`A/B`** compare, **`MUTATE`**, and **8 State Pads** (`1..8`, `+`, `Copy`, `Del`).
   - **5 Paged Hardware Tabs**:
     - **`MACROS`** (default): Larger 4×2 silkscreen rotary encoders (`BRIGHT`..`LENGTH`) + 5 **Vocal Gesture** trims (`LOUD`, `OPEN`, `HARD`, `BREATH`, `MOUTH`) + oversized **`VOICE ◄─► SYNTH`** blend knob + compact live spectral display.
     - **`SYNTH`** *(Parity Guarantee)*: Structured paged editor for Modules, Parameters, Audio Wiring, Modulation Matrix & Shapers, Layer Sources, and Channel FX order/raw-path—sharing the exact same Routing Capability API and `commands.ts` as Patch!
     - **`TUNE`**: 4 rotary encoders (`SNAP`, `SPEED`, `VIBRATO`, `LEVEL`), 3-way hardware toggle (`GLIDE | GLISS | JUMP`), `OCTAVE`, `ROOT`, `SCALE`, `[ FILL FROM TAKE ]`.
     - **`INFL`** (Influence): `[ LISTEN (HOLD) ]`, `[ FILE ]`, `SAVED ▾`, 5 backlit aspect LED chips with deviation bars, large `AMOUNT` encoder, `USE SOUND`, `[ COMMIT ]`, `[ CLEAR ]`, `[ PLAY SRC ]`, `[ HOLD NOTE ]`.
     - **`KIT`** (Beat layers): 4 drum-slot hardware pads (`1 KICK .. 4 OPEN`), pitch encoder, `[ REC HIT ]`, `[ FILE ]`, `[ HEAR ]`, `[ TEACH (HOLD) ]`.
   - Footer bar: **`[ ⎋ PATCH VIEW ]`** and **`[ ◫ SPLIT PATCH ]`**.

---

## 4. Side 3: PERFORM (Dedicated Live Instrument Surface)

PERFORM transforms `web/src/app/perform.ts` into a zero-scroll tactile hardware stage console:

```text
┌─────────────────────────────────────────────────────────────────────────────────────────┐
│ PERFORM BEZEL (36px)                                                                    │
│ Layers: [●1 Melody] [■2 Beat] ... │ [LISTEN ○] [ARM ○] │ MIDI: Keystation ● [LEARN ○] [MAP] │
├─────────────────────┬───────────────────────────────────┬───────────────────────────────┤
│ SUNG & EXPR (24%)   │ X / Y PERFORMANCE PAD (40%)       │ MACROS & SCENES (36%)         │
│ ┌─────────────────┐ │ X: [Filter Cutoff ▾] Y: [Res ▾]   │ ┌───────────────────────────┐ │
│ │ VOL  INT HRD PIT│ │ ┌───────────────────────────────┐ │ │ ◐ BRT ◐ BDY ◐ WOB ◐ GRT  │ │
│ │ ▐██  ▐█  ▐   C4 │ │ │        +                      │ │ │ ◐ SPC ◐ PNC ◐ AIR ◐ LEN  │ │
│ │ ▐██  ▐█  ▐  +4¢ │ │ │       (●)                     │ │ └───────────────────────────┘ │
│ └─────────────────┘ │ │                               │ │ ┌───────────────────────────┐ │
│ ┌─────────────────┐ │ └───────────────────────────────┘ │ │ SCENES        MORPH 400ms │ │
│ │ MOD  BEND  PRES │ │                                   │ │ [1 Base] [2 Bright]       │ │
│ │  ┃    ┃     ┃   │ │                                   │ │ [3 Wild] [4 Drop]         │ │
│ │  ●    ●     ●   │ │                                   │ └───────────────────────────┘ │
│ └─────────────────┘ │                                   │                               │
├─────────────────────┴───────────────────────────────────┴───────────────────────────────┤
│ PERFORMANCE KEYBOARD / DRUM PADS (fixed ~36% height, full width)                        │
│ [OCT −] C4–C5 [OCT +]   ┌───┬─┬───┬─┬───┬───┬─┬───┬─┬───┬─┬───┬───┐                    │
│ (or 4 huge MPC Kit Pads │C4 │#│D4 │#│E4 │F4 │#│G4 │#│A4 │#│B4 │C5 │                    │
│  for Beat layers)       │ A │W│ S │E│ D │ F │T│ G │Y│ H │U│ J │ K │                    │
│                         └───┴─┴───┴─┴───┴───┴─┴───┴─┴───┴─┴───┴───┘                    │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Authentic Playable Keyboard & Isomorphic Pads**: Overlapping piano key geometry (proper staggered black keys, velocity by Y position) with a **`KEYS | ISO PADS`** switch (scale-locked grid), plus 4 oversized velocity-sensitive MPC pads for Beat layers.
- **Playable Expression Bay**: Compact vocal LED meters above a tactile **Spring-Return Pitch Ribbon**, **Vertical Mod Strip**, **Pressure Strip**, **`HOLD` Sustain**, and **`VOWEL FREEZE`** pad.
- **4×2 Backlit Scene Pads**: Large dedicated pads showing current, queued (quantized launch on beat/bar/section), and morphing progress beside a prominent **Morph Time** encoder.
- **XY Pad Modes**: `FREE | SPRING | LATCH` modes, multi-destination axes, optional 4-corner state morphing, and gesture trail (respecting `prefers-reduced-motion`).
- **Dual-Side Compact Perform**: Dedicated compact arrangement preserving Keys, XY, Scenes, and vocal status while paging secondary MIDI/Macro banks—zero clipping or overflow.
- **MIDI Map Drawer & Pickup**: Clicking `[ MAP ]` opens a crisp overlay listing learned CC mappings, per-channel routing (Ch 1–16), MIDI pickup mode, and p95 latency readout.

---

## 5. Modals & Out-of-the-Way Overlays

All low-frequency management dialogs stay clean hardware-styled overlays (zero clutter on the main faceplates):
- **File Modal** (`[ FILE ]`): Project name, **Export WAV Mix**, Export/Import ZIP, Saved browser songs, New/Save/Save As, Clean Up, Delete.
- **Setup Modal** (`[ ⚙ ]`): Mic Round-Trip Align + Measure, Metronome Click settings, Theme (`Dark Hardware` / `Light Panel` / `System`), Vowel bands / Test pages, and **The Worm API Key & Model settings** (also reachable directly inside The Worm drawer).
- **Manual / Learn Modal** (`[ ? ]`): Interactive Tutorials, Demo Songs, Keyboard Shortcuts reference.

---

## 6. Responsive Floor (Phones & Portrait Tablets)

- **Desktop & Tablet Landscape (`>= 1024px`)**: Full locked zero-scroll hardware chassis, single or dual-side split mode, full Pulsar-23 Patch faceplate.
- **Compact / Mobile (`< 1024px`)**: Single-side locked deck (no dual split), simplified bottom transport thumb rail, Patch uses a paged bay switcher (`[ CV | VOICE | MODS | FX ]`) with interactive jack-to-jack tap patching so even small screens stay free of awkward 2D scrolling.
