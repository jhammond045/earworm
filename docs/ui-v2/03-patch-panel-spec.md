# 03 — Patch Panel Specification (Pulsar-23 Inspired Modular Faceplate)

The **Patch** side (`Alt+2`) is Earworm's physical modular synth faceplate, directly inspired by the Soma Pulsar-23 interactive patch sheet (`https://p23.000fff.studio/`).

Crucially, **Patch is not a separate synth or fake visual skin**—every single knob, toggle, audio cable, and modulation cable on Patch reads and writes the exact same `Layer.patch`, `State.values`, `State.macros`, and `Layer` fields as **Main** and **Perform**, through `commands.ts`.

---

## 1. Visual Language (Silkscreen Modular Hardware)

Drawn directly from the Pulsar-23 reference aesthetic, adapted for **red-green colorblind clarity**:

| Element | Visual Specification |
| --- | --- |
| **Faceplate Surface** | Matte obsidian anodized aluminum (`#050608`), zero drop-shadows, ultra-sharp contrast. |
| **Module Compartments** | Crisp `1.5px` silkscreen white rounded rectangles (`border-radius: 12px`, `#dce3ec` stroke) packed tightly on a consistent `6px` gutter grid. |
| **Section Pill Labels** | Inverted high-contrast white pills (`background: #eef2f6; color: #050608; font: 700 9px "Fragment Mono"; letter-spacing: 0.08em`) centered on the bottom (or top) border of each compartment — e.g. `PARTIALS`, `FILTER`, `AMP`, `ENV 1`, `LFO 1`, `SUNG CV`, `DELAY`, `REVERB`. |
| **Rotary Knobs** | Vector SVG silkscreen knobs: scalloped/grooved outer ring (evoking Pulsar-23's knurled Bakelite caps), crisp white pointer needle, value sweep arc (`#eef2f6`), **modulation reach arc** (`#38d9ff` cyan), and **live moving dot** (`M_LIVE` at 60fps). |
| **Patch Jacks (Pins)** | `14px` silkscreen circles with directional triangles just like Pulsar-23: |
| • **Input Jack** | `▸ ○` (solid triangle pointing *into* the jack) |
| • **Output Jack** | `○ ▸` (solid triangle pointing *out of* the jack) |
| • **Audio-Rate PM Jack** | `▸ ⊚` (double-ringed jack on `osc` modules) |
| • **Mod CV Pin (per knob)** | Compact `▸ ○` pin tucked directly above/beside every modulatable knob with silkscreen pointer tick (`MOD ↳`), matching Pulsar-23's exact `MOD` pin grammar. |
| **Patch Cables (SVG Overlay)** | Smooth quadratic/cubic Bezier curves with subtle catenary gravity droop (`droop = min(70px, 18 + dist * 0.16)`), rendered in an interactive SVG layer spanning the entire faceplate: |
| • **Audio Cable** | **Amber-Orange** (`#ff9f1c`), `3px` solid stroke, glowing Amber jack ring (`●`), solid circular plug |
| • **Modulation / CV Cable** | **Electric Cyan** (`#38d9ff`), `2.2px` stroke with subtle dash/collar distinction, glowing Cyan ring (`◎`), diamond-collared plug |
| • **Phase Mod (`pm`) Cable** | **Electric Violet** (`#c77dff`), `2.5px` stroke, double-ringed plug (`⊚`) |
| • **Live Signal Glow** | Cable luminance & jack halo softly pulse with real-time `M_ROUTES` output while audio plays (respecting `prefers-reduced-motion`). |

---

## 2. Faceplate Topology (Flexible, Auto-Tiled, Zero Scrollbars)

Because Earworm patches are **flexible** (users can add/remove up to 16 voice modules, 4 envs, 4 lfos, 2 layer lfos, and 8 channel FX), the faceplate uses **four fixed hardware zones** that auto-pack their active modules cleanly inside the locked viewport:

```text
┌─────────────────────────────────────────────────────────────────────────────────────────────┐
│ PATCH UTILITY BEZEL (36px)                                                                  │
│ [Kit: 1·KICK 2·SNR 3·HAT 4·OPN] │ [+ VOICE ▾] [+ MOD ▾] [+ CH FX ▾] │ COST ▮▮▮▯ 93% · 8 VOX │
│ CABLES: [ALL] [ACTIVE] [AUDIO] [CV] [HIDE] │ [MACROS: OFF ○] │ [MATRIX]                     │
├──────────────────┬──────────────────────────────────────────────────────┬───────────────────┤
│ ZONE A: CV BAY   │ ZONE B: VOICE AUDIO GRAPH (Top ~58%)                 │ ZONE D: CHANNEL   │
│ (Left ~19%)      │                                                      │ FX & OUT (Right   │
│                  │  ┌───────────┐  ┌───────────┐  ┌───────────┐        │ ~23%)             │
│ ┌──────────────┐ │  │ PARTIALS1 │  │   OSC 1   │  │   CLICK1  │        │                   │
│ │   SUNG CV    │ │  │ ◐LVL ◐TLT │  │ ▸⊚PM ◐WAV │  │ ◐STR ◐END │        │ ┌───────────────┐ │
│ │ [LISTEN ●]   │ │  │ ◐O/E ◐DMP │  │ ◐PW  ◐OCT │  │ ◐COL  ○▸  │        │ │ CRUSH1  [BYP] │ │
│ │ PITCH   ○▸   │ │  │ ▁▃▆█▅▃▂  │  │ ◐SEM  ○▸  │  └───────────┘        │ │ ◐BITS ◐RATE   │ │
│ │ VOLUME  ○▸   │ │  │ [MORE] ○▸ │  └───────────┘                       │ ├───────────────┤ │
│ │ INTENS  ○▸   │ │  └───────────┘                                      │ │ TAPE1   [BYP] │ │
│ │ OPEN    ○▸   │ │  ┌───────────┐  ┌───────────┐  ┌───────────┐  ┌───┐ │ │ ◐AMT          │ │
│ │ BREATH  ○▸   │ │  │   AMP 1   │  │  CLANG1   │  │  FOLD 1   │  │OUT│ │ ├───────────────┤ │
│ │ HARD    ○▸   │ │  │ ▸○IN ◐GN  │  │ ▸○IN ◐AMT │  │ ▸○IN ◐AMT │  │▸○ │ │ │ INPUT [BLEND] │ │
│ │ ONSET   ○▸   │ │  │       ○▸  │  │ ◐RAT  ○▸  │  │ ◐BIA  ○▸  │  │   │ │ │ ◐MIX  ◐TRIM   │ │
│ │ VOICING ○▸   │ │  └───────────┘  └───────────┘  └───────────┘  │VOI│ │ ├───────────────┤ │
│ │ VOWEL   ○▸   │ │  ┌───────────┐  ┌───────────┐                 │◐  │ │ │ DELAY1  [BYP] │ │
│ └──────────────┘ │  │  COMB 1   │  │  FILTER1  │                 └───┘ │ │ ◐TIME ◐FB     │ │
│ ┌──────────────┐ │  │ ▸○IN ◐AMT │  │ ▸○IN ◐CUT │                       │ │ ◐SHFT ◐MIX    │ │
│ │ NOTE / PERF  │ │  │ ◐TUN ◐DEC │  │ ◐RES ◐MRP │                       │ ├───────────────┤ │
│ │ N.PT ○▸ VEL○▸│ │  │       ○▸  │  │ ◐TRK  ○▸  │                       │ │ REVERB1 [BYP] │ │
│ │ HARD ○▸ WHL○▸│ │  └───────────┘  └───────────┘                       │ │ ◐SIZE ◐DAMP   │ │
│ │ BEND ○▸ PRS○▸│ ├──────────────────────────────────────────────────────┤ │ ◐MIX  ◐FRZ    │ │
│ │ [HIT SHAPE ▸]│ │ ZONE C: MODULATORS & LAYER SOURCES (Bottom ~42%)     │ ├───────────────┤ │
│ └──────────────┘ │                                                      │ │ OUTPUT / MIX  │ │
│ ┌──────────────┐ │ ┌───────────┐ ┌───────────┐ ┌───────────┐           │ │ ◐LVL  ◐PAN    │ │
│ │  MACROS 1–8  │ │ │   ENV 1   │ │   ENV 2   │ │   ENV 3   │           │ │ ◐WIDTH [MUTE] │ │
│ │ ◐BRT○▸ ◐BDY○▸│ │ │ [ADSR] ╱╲ │ │ [DEC ] ╲_ │ │ [1SH ] ╲_ │           │ │ ▁▂▃▅▇ L/R     │ │
│ │ ◐WOB○▸ ◐GRT○▸│ │ │ ◐A◐H◐D◐S◐R│ │ │ ◐A◐D◐R  │ │ │ ◐D   ○▸ │           │ └───────────────┘ │
│ │ ◐SPC○▸ ◐PNC○▸│ │ │ [ONS] ○▸  │ │ │ [ONS] ○▸│ │ └───────────┘           │                   │
│ │ ◐AIR○▸ ◐LEN○▸│ │ └───────────┘ └───────────┘                         │                   │
│ └──────────────┘ │ ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐ │                   │
│                  │ │  LFO 1   │ │  LFO 2   │ │  LFO 3   │ │ NOISE/GRN│ │                   │
│                  │ │ ◐RT ◐WV  │ │ ◐RT ◐WV  │ │ ◐RT ◐WV  │ │ ◐LVL ▁▃▅ │ │                   │
│                  │ │ ◐LV  ○▸  │ │ ◐LV  ○▸  │ │ ◐LV  ○▸  │ │ ◐GRN ◐POS│ │                   │
│                  │ └──────────┘ └──────────┘ └──────────┘ └──────────┘ │                   │
└──────────────────┴──────────────────────────────────────────────────────┴───────────────────┘
```

### Signal Flow, Spatial Memory & Vocal Signature
- **Directional Flow**: Audio flows cleanly **left → right** across aligned jack rails; modulation flows predominantly **upward from below** and **rightward from the vocal CV bay** to minimize diagonal crossings.
- **Spatial Memory**: Modules keep stable physical coordinates (leaving vacant silkscreen sockets when removed) rather than repacking unpredictably, with an explicit **`TIDY`** arrange button in the bezel.
- **Vocal Wiring Grammar (`SUNG CV` Bay)**:
  - Explicit **`VOICE | LAYER`** scope toggle (or dual jack columns) so per-voice `voice.intensity` and layer-wide `layer.intensity` are never conflated.
  - **`LEARN` Range Calibration** button: sing soft → loud → release to auto-set `inLo..inHi` for vocal routes.
  - **Distinctive 16-Pin Multi-Contact `VOWEL` Bus Socket** (enforces `bands:*` + `pull` mode via the shared Routing Capability API) plus **`FREEZE A` / `FREEZE B`** spectral capture pads!
- **Output / Voice-Synth Blend & Oscilloscope**:
  - Oversized **`VOICE ◄─► SYNTH`** equal-power crossfader with visible pre-blend (`VOICE` vs `SYNTH`) FX path indicators.
  - Built-in **Live Mini-Oscilloscope** in the Output compartment showing real-time waveform folding/filtering.
  - Tactile **`TRIG`** and **`HOLD` (Drone)** pads at the bottom-right corner (Pulsar-23 touch-pad style) so you can hear and sculpt patches hands-free!
- **Bezel Power Tools**: **`MUTATE`** (controlled randomization with 1-click Undo), **`A/B`** compare, **`VOICE MODE` (`POLY | MONO | LEG`)**, and **Compact Bank Switcher (`VOICE+OUT | MODS | CV | FX`)** in Dual-Side mode so `VOICE OUT` and `PITCH` sockets are NEVER dropped!

### Handling Deep-Parameter Modules Without Scrollbars
Some Earworm modules have more parameters than fit comfortably on a single tiny card (specifically `partials` with 14 scalars + 16 tone bands, and `shaped_noise` with 16 noise bands):
- **Primary Knobs Always Visible**: `partials` displays its 6 hero knobs (`LVL`, `TILT`, `O/E`, `DAMP`, `OCT`, `FINE`) + a clickable miniature **16-Band Interactive Spectral Bar** right on the faceplate!
- **Pop-Over Sub-Panel (`[ MORE ]` / click Spectral Bar)**: Opens a crisp silkscreen popover anchored over the module exposing `STRETCH`, `JITTER`, `MODAL`, `F1 FREQ/GAIN`, `F2 FREQ/GAIN`, and a large drawable 16-band EQ graph (plus their CV-in jacks!). Zero layout shift, zero scrollbars.

---

## 3. Complete 1:1 Parity Between Main & Patch

Every action on **Patch** mutates the exact same document state as **Main**, and vice versa:

| Physical Action on PATCH | Exact Underlying Command / State | Immediate Reflection on MAIN / PERFORM |
| --- | --- | --- |
| Turn any module knob (e.g. `filter1.cutoff`) | `previewDoc` → `commands.setValues` | Updates live sound, Klont glyph, and Perform XY if mapped |
| Turn any Macro knob (`BRT`..`LEN`) | `previewDoc` → `commands.setState({ macros })` | Identical to turning Macro knobs on Main & Perform |
| Drag Audio Cable (`osc1 OUT` → `filter1 IN`) | `commands.setInputs` (auto-validates DAG, rejects cycles!) | Immediately audible (5 ms fade); reflected in voice cost meter |
| Drag Audio Cable to `VOICE OUT` | `commands.setOutputs` | Updates summed voice output |
| Drag PM Cable (`osc2 OUT` → `osc1 PM`) | `commands.setInputs(..., port: 'pm')` | Audio-rate FM/PM synthesis immediately active |
| Drag CV Cable (`SUNG INTENS ○▸` → `filter1.cutoff ▸○`) | `commands.addRoute` (auto-selects voice vs layer scope!) | Immediately active; shows live modulation arc on knob & route in Matrix |
| Drag CV Cable (`ENV 3 ○▸` → `PITCH ▸○` bus) | `commands.addRoute({ target: 'pitch' })` | Pitch envelope/LFO route active |
| Click any CV Cable | Opens **Shaper Pop-up Drawer** → `commands.setRoute` & `setValues(route.<id>)` | Edits range, bend/points, rise/fall, polarity, mode, latch, via, group, amount |
| Drag Cable Plug Off / Click `[ UNPLUG ]` | `commands.setInputs` / `commands.removeRoute` | Cleanly removes connection as one undo step |
| Click `[ + VOICE ]` / `[ + MOD ]` / `[ + CH FX ]` | `commands.addModule` / `addMod` / `addChannelFx` | Respects `CAPS`, updates Cost Meter & Voice Count (`1..8 VOX`) |
| Click FX `[ BYP ]` LED or `↑/↓` reorder | `commands.setBypass` / `commands.moveChannelFx` | Bypass preserves tails; reorder enforces mono-before-stereo rule |
| Toggle `SYNTH | RAW` on pre-`input` FX | `commands.setFxPath` | Routes effect exclusively onto synth or raw mic/take path |
| Toggle `[ LISTEN ]` on `SUNG CV` bay | `synth.toggleListen(layer.id)` (`MSG_LISTEN`) | Synced identically with Perform's Listen button |
| Turn `OUTPUT` `LVL`, `PAN`, `WIDTH`, `[MUTE]` | `commands.setLayer` / `commands.setValues({ width })` | Synced identically with Main Layer bay & Sound console |
| Switch Kit Slot (`1 KICK .. 4 OPEN`) | Updates Patch active voice slot (`0..3`) | Synced with Beat layer Kit tab on Main |

---

## 4. Cable Interaction & Clutter Management

A real modular patch can have 6+ audio cables and 30+ modulation routes (especially the classic patch, which carries 34 macro weight routes and 11 beat hit-shape routes). Here is how Patch stays **gorgeous and legible**, never an unreadable rat's nest:

1. **Smart Default Visibility (`SIGNAL` Mode)**:
   - **Default (`SIGNAL`)**: Shows **Audio & PM paths** + **CV cables connected to the currently selected/focused module**, while other modulated knobs display crisp numbered mod-count badges (`∿2`) and `M` macro ticks. This prevents visual clutter even on a 4-slot Beat Kit!
   - **Press-and-Hold Jack Peek**: Holding any jack temporarily illuminates every cable attached to it.
   - **Macro & Hit-Shape Cables**: Collapsed by default (`[ MACROS: OFF ○ ]`) and revealed instantly when toggled ON or when hovering any Macro jack.
2. **Cable Filter Bar in Bezel**:
   - `SIGNAL` *(default)* — Audio + PM + selected module's CV
   - `FOCUS` — Only hovered/selected module's cables
   - `ALL` — All audio + expressive CV cables
   - `AUDIO` — Audio & PM signal path only
   - `CV` — Modulation cables only
   - `HIDE` — Clean faceplate with glowing patched-jack rings only
3. **Forgiving, Bidirectional Patching Flow**:
   - **Drag or Tap in Either Direction** (`OUT → IN` or `IN → OUT`): Compatible sockets illuminate via the shared **Routing Capability API**; incompatible sockets show a crossed socket mark with a plain-language reason in the telemetry strip.
   - **Multi-Patch**: Hold a source jack and tap multiple destinations sequentially.
   - **Safe Drop**: Releasing a dragged cable on empty space snaps back safely (accidental drops never delete routes); unplug via explicit `[ UNPLUG ]` button or deliberate double-tap/disconnect gesture. Knobs and jacks always keep pointer priority over cables crossing in front of them.
4. **Full-Feature Contextual Shaper Panel**:
   - Clicking any **CV cable** (or double-clicking a knob's `∿` mod badge) opens a temporary Shaper Panel occupying the lower ~28–32% of Patch (never overlapping The Worm; both share a clean inspector budget):
     - Large interactive **Curve OLED** (with live input + output indicators; `M_ROUTES` shown accurately as shaped source output)
     - **Oversized Bipolar `AMOUNT` Hero Knob** (`-1.00..+1.00`, center detent)
     - `IN LO / HI` (+ **`LEARN`** from mic), `RISE / FALL ms`, `POLARITY (UP | DN | ±)`, `MODE (ADD | SCL | PUL)`, `LATCH`, **Route `BYPASS`**, **`COPY / PASTE`**, and Page 2 (`POINTS`, `GROUP`, `VIA`, `MOD-AMOUNT`).
     - Selected cable stays illuminated throughout!

---

## 5. Audio Graph Validation Feedback (Physical Feel)

When a user drags a cable onto an invalid jack (e.g., trying to create an audio cycle `filter1 → fold1 → filter1`, or routing `env1` into `lfo1.rate`, or routing a per-voice `env1` into a channel `reverb1.mix`), the target jack stays unlit during drag and displays a crisp 1-line hardware tooltip in the bottom telemetry strip explaining *why* in plain words (using the exact plain-language messages already written in `synth/patch.ts` and `synth/routes.ts`).
