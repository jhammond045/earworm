# Earworm Hardware UI Rebuild & The Worm — Blueprint

**Status:** Discovery & Wireframe Phase (Pre-implementation review)  
**Scope:** Complete physical-hardware UI rebuild (zero scrollbars, three switchable/combinable sides: **Main**, **Patch**, **Perform**) + **The Worm** (OpenAI-powered full-control synth agent).

---

## Core Goals

1. **Physical Hardware Interface, Zero Scrollbars**
   - Lock the workspace to the viewport (`100dvw × 100dvh`, `overflow: hidden`) like a dedicated desktop hardware synthesizer / workstation.
   - Replace web-flowed `<fieldset>` forms, stacked `<details>` accordions, and generic range sliders with intentional hardware bays, tactile rotary encoders, backlit LED switches, OLED readouts, and paged sub-strips.
2. **Three Distinct Sides — Single or Dual View**
   - **MAIN** — Optimized songwriting/production console: Layer/Section bank, Timeline & Pattern OLED display, paged Clip strips (`Feel`, `Meter`, `Morph`, `Auto`), and paged Sound console (`Macros`, `Tune`, `Influence`, `Kit`).
   - **PATCH** — Flexible modular synth faceplate inspired by the Soma Pulsar-23 (`p23.000fff.studio`): stark black anodized chassis, crisp white silkscreen compartments, rotary knobs with live modulation rings, directional patch jacks, draped cables, and an on-demand Shaper inspector. Everything on Patch reflects and edits the exact same state as Main.
   - **PERFORM** — Dedicated live-play instrument surface: full-width velocity-sensitive keys or drum pads, large XY pad, 8 macro encoders, mod/bend/pressure expression, 8 scene trigger pads, live sung-feature meters, and MIDI learn/routing.
   - **Single or Dual Side Display**: Any single side can fill the deck, **or any two sides can appear simultaneously** (`MAIN + PATCH`, `MAIN + PERFORM`, `PATCH + PERFORM`), with container-aware compact layouts that keep zero scrollbars even in split mode.
3. **The Worm (LLM Synth Agent)**
   - Bring-your-own OpenAI API key (stored locally, direct browser requests, streaming responses).
   - Full programmatic read/write control over the entire synth—patches, audio cables, modulation routes, shapers, presets, states, macros, notes, beats, meters, flex quantize, and transport—routed cleanly through Earworm's validated `commands.ts` layer with **atomic single-step Undo** and interactive help/explanation.
4. **Preserve Every Earworm Superpower & Accessibility Guarantee**
   - **Red-green colorblind safe** (non-negotiable owner requirement from [`docs/ui.md`](../ui.md)): zero red-vs-green distinctions; high-contrast Amber / Cyan / Violet / White signaling always paired with shapes, icons, patterns, or labels.
   - Zero regressions to the Rust/WASM engine, deterministic playback/export, live follow latency, or keyboard navigation.

---

## Document Index

| Document | Purpose |
| --- | --- |
| [01-system-inventory.md](01-system-inventory.md) | Full audit & technical map of Earworm's current engine, Schema 7 document, module catalog, modulation system, 40+ commands, and UI surface. |
| [02-hardware-ui-architecture.md](02-hardware-ui-architecture.md) | Viewport-locked hardware chassis, Three Sides & Dual-Side split architecture, Main & Perform layouts, hardware control primitives, colorblind-safe tokens, and responsive strategy. |
| [03-patch-panel-spec.md](03-patch-panel-spec.md) | Deep design for the Pulsar-23-inspired modular Patch faceplate: visual silkscreen grammar, jack/cable system, auto-tiled bays, 1:1 Main parity, cable filtering, and Shaper inspector. |
| [04-the-worm-agent.md](04-the-worm-agent.md) | Architecture for The Worm: staged async transactions, `ASK / DESIGN / DIRECT` modes, BYOK/proxy security, live synth context, full tool schema, and hardware terminal UX. |
| [05-critique-and-revisions.md](05-critique-and-revisions.md) | Synthesis of pre-build critiques (Gemini + GPT-6.3-Astra), P0/P1/P2 system additions, and concrete hardware UI upgrades. |
| [wireframes.html](wireframes.html) | Interactive v2 hardware wireframe prototype showcasing unified synth feel, Main (16 step keys + Synth parity tab), Patch (Pulsar-23 flow + Oscilloscope + Drone/Trig + Vowel Freeze), Perform (overlapping keys + pitch ribbon + 4×2 scenes), Dual-Side Split, and The Worm co-processor terminal. |

---

## Key Discussion Questions (for Review After Wireframes)

1. **Dual-Side Split Behavior:** When `MAIN + PATCH` are shown together, Main automatically drops its right-hand Sound inspector (since Patch *is* the sound inspector) so Track + Patch both get generous horizontal space. Does that match how you envision working?
2. **Patch Cable Visuals & Colorblind Palette:** Pulsar-23 uses green glowing pins + orange cables. For red-green safety, the wireframe uses **Amber-Orange** (audio cables, solid), **Electric Cyan** (CV/mod cables, ringed), and **Electric Violet** (audio-rate PM cables, double-ringed), plus a cable filter (`ALL | ACTIVE | AUDIO | CV | HIDE`) and default-collapsed macro cables. How does this palette feel?
3. **Classic Patch Density on Patch Faceplate:** A classic patch has 7 voice modules, 3 envs, 3 lfos, 2 layer sources, 4 channel FX, and 34 macro routes + ~30 voice routes. Our spec defaults to hiding the 34 background macro cables (showing a `[M]` indicator on knobs) unless `MACROS` cables are toggled on, while showing active audio + expressive CV cables cleanly. Does that strike the right balance between faithful physical representation and visual clarity?
4. **The Worm Hosting & Model Defaults:** Direct browser `fetch()` to `https://api.openai.com/v1/responses` (or `/chat/completions`) with optional custom Base URL (for local models or proxies). Should The Worm also be able to trigger short audition riffs/notes automatically when designing a sound?
5. **Viewport Floor:** Is this hardware desktop/tablet-landscape-first (e.g. `>= 1024px` locked zero-scroll chassis, with a simplified paged single-side deck on narrow tablets/phones)?
