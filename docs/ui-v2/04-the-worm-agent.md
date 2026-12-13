# 04 — The Worm (OpenAI LLM Synth Agent Specification)

**The Worm** is an embedded AI sound designer, modular patch engineer, arranger, and interactive tutor built directly into Earworm. Powered by the user's own **OpenAI API key**, it has full read/write control over the entire synthesizer and project document—while respecting Earworm's local-first privacy, strict command validation, and atomic undo guarantees.

---

## 1. Core Principles & Architecture

1. **Staged Async Transactions & Full Control, Zero Corruption**
   - `Store.batch()` is synchronous and cannot stay open across streamed network tool rounds.
   - Instead, The Worm executes a **staged transaction pipeline**:
     1. Snapshot current `Project` revision & selection into a cloned working document.
     2. Run all LLM tool calls through pure [`commands.ts`](../../web/src/project/commands.ts) + the shared **Routing Capability API** against the working document, validating with `patchBlob`.
     3. Allow the LLM (and user in `DESIGN` mode) to inspect & audition the staged patch before committing.
     4. Verify no conflicting user edits occurred during the turn, then commit all accepted ops in **one synchronous `app.store.batch('The Worm: <summary>', ...)`**.
   - **Separate Session vs Document Actions**: Live audition notes, transport play/stop, mic/listen toggles, and UI highlights execute outside the undo stack so Undo only reverts document state.
2. **Three Physical Operating Modes (`ASK | DESIGN | DIRECT`)**
   - **`ASK`**: Read-only explanation, signal-flow diagnosis ("why is my patch silent?", "why only 4 voices?"), and `⌖ SHOW ME` control highlighting.
   - **`DESIGN`**: Stages proposed edits (or 3 sound variations!), lets you **`▶ HEAR`** and **`A/B COMPARE`** before clicking **`✓ APPLY`**.
   - **`DIRECT`**: Executes validated edits immediately into one atomic undo batch with a revision-pinned **`↶ UNDO`** receipt (never blindly undoing a newer manual edit!).
3. **Local-First BYOK & Proxy Security**
   - **Preferred**: Optional user-run local proxy/companion holding the API key outside the browser.
   - **Browser-Only BYOK**: Key stays in **session memory by default** (cleared on tab close) with an explicit opt-in checkbox to persist locally, clear disclosure, and zero auto-forwarding if the user changes Base URL.
   - **Privacy & Prompt-Injection Hygiene**: Never included in project ZIPs, presets, logs, or model context; imported project/preset names are tagged as untrusted data; direct CORS compatibility verified per endpoint; offline manual search works with no key.

---

## 2. UI Integration: The Worm Hardware Co-Processor Terminal

Instead of a web chat popup, The Worm is styled as an **embedded OLED engineering rack module** that docks cleanly beside the deck (never overlapping or obscuring Patch's Output FX or Shaper controls, and never unexpectedly switching sides or stealing live focus):

- **Summon / Dismiss**: Dedicated backlit **`[ ✦ WORM ]`** button in the top chassis rail (`Alt+W` / `Ctrl+K`; shortcuts disabled while typing inside the terminal).
- **Terminal Anatomy (Fixed Flex Column, Zero Outer Scroll)**:
  1. **Header & Mode Switch**: Unique Worm glyph + physical **`ASK | DESIGN | DIRECT`** selector + Model pill (`gpt-4.1 ▾`) + `[ KEY / PROXY ]` settings popover + `[ × ]`.
  2. **Engine-Aware Diagnostics Strip**: Live status showing active layer, audible signal path health (`OUT ✓`), voice budget (`8 VOX`), active overrides (`≋ Auto`), and vocal source (`MIC` vs `TAKE`).
  3. **Paged Engineering Readout & Staged Diff**: Crisp monospace response + structured Change Receipt showing exact commands & voice-budget delta.
  4. **Physical Action Keys**: **`[ ▶ HEAR ]`** (audition note/chord/clip with auto-timeout & volume), **`[ A/B ]`** (hold/toggle before-vs-after compare), **`[ ✓ APPLY ]`** (in `DESIGN` mode), **`[ ↶ UNDO ]`** (revision-pinned), **`[ ⌖ SHOW ME ]`** (illuminates referenced physical controls), **`[ ■ STOP ]`**.
  5. **Command Line Input**: Terminal prompt (`Describe a sound, route, or ask how a module works…`) + `[ RUN ]`.

*Complete Tool Coverage*: In addition to Groups A–D below, the tool registry is generated from the command/parameter catalog and includes explicit coverage for **Influence matching** (`setInfluence`, `commitInfluence`), **Take management** (`selectTake`, `forgetTakes`), **Kit-slot editing** (`setKitSlot`), **MIDI mapping** (`learnMidi`, `forgetMidi`, `setPerform`), and **Project metadata** (`renameProject`, `setLoop`, `setMetro`).

---

## 3. Live Context Injection (What The Worm Sees Automatically)

Before every LLM turn, a lightweight serializer (`web/src/worm/context.ts`) builds a compact (~600–1,200 token) snapshot of the active synth state so The Worm never hallucinates IDs or values:

- **Project Overview**: Project name, `loop`, `metro`, list of sections (`id`, `name`, `feel`, `beats`/`seconds`, `bpm`, `repeats`), active `sectionId`, list of all layers (`id`, `name`, `kind`, `mute`, `level`, `pan`, state count, voice count, CPU cost %).
- **Selected Layer Full State**:
  - Active `stateId` & list of all states (`id`, `name`).
  - Current 8 macro names & values (`0..1`).
  - Gesture depths (`loud`, `open`, `hard`, `breath`, `mouth`, `follow`), `tune` settings, `capture` mode.
  - Active **Patch Structure**: voice modules (id, type), audio cables (`from → to:port`), `out[]`, voice `mods` (envs/lfos), `layerSources`, `channel` FX chain (with `bypass` and `path`), layer `lfos`.
  - **Non-default Parameter Values** (both normalized `0..1` AND human real units like `filter1.cutoff = 0.62 (1840 Hz)` so the LLM thinks musically in Hz/ms/semitones while writing exact keys!).
  - Active **Modulation Routes** (voice & layer, summarizing macro routes compactly while listing expressive routes in full).
  - Current section's Clip summary (note/hit count, morph markers, automation lanes, flex quantize, meter lock).
  - Active UI side (`main` / `patch` / `perform` / dual pair) so The Worm knows what the user is looking at!

---

## 4. Complete Tool Schema (Full Synth Control)

The Worm runs an agentic tool-calling loop (up to e.g. 8 tool rounds per user prompt, with abort button). All write tools accept **friendly real-unit values OR normalized `0..1` values** (automatically converted via `synth/values.ts` `toNorm()`!) so the model can say `{ "filter1.cutoff": { "real": 1200 } }` or `{ "filter1.cutoff": 0.59 }`.

### Group A — Read & Inspection Tools
| Tool | Purpose |
| --- | --- |
| `inspect_layer(layerId?, slot?)` | Returns full patch graph, all current values (real + normalized), routes, states, and clip summary for any layer (including non-selected layers or specific beat kit slots 0–3). |
| `get_module_catalog(type?)` | Returns exact parameter names, descriptors, min/max/units, neutral values, CPU costs, and engine caps from `modules.toml`. |
| `list_presets()` | Lists all factory and user presets (`name`, `kind`). |
| `inspect_clip(sectionId?, layerId?)` | Reads full notes/hits, morph markers, automation lanes, flex, and meter lock for a clip. |
| `search_manual(query)` | Searches embedded Earworm guide / parameter dictionary snippets for accurate help answers. |

### Group B — Sound & Parameter Design Tools
| Tool | Purpose | Backing Command |
| --- | --- | --- |
| `set_params(layerId?, stateId?, values)` | Set any number of patch parameter keys (supports normalized `0..1` or `{ real: number }` in Hz/ms/dB/st). | `commands.setValues` |
| `set_macros(layerId?, stateId?, macros)` | Set one or more of the 8 macros by name (`bright`, `grit`, ...) or index (`0..7`). | `commands.setState` |
| `set_layer_settings(layerId?, ...)` | Update `name`, `level`, `pan`, `mute`, `depth` (gestures), `follow`, `tune`, `sceneMs`, `capture` (mono/poly). | `commands.setLayer` |
| `load_preset(layerId?, presetName)` | Load any factory or user preset onto the layer. | `commands.loadPreset` |
| `manage_states(action, ...)` | `add`, `rename`, `remove`, or `select` a sound state (up to 8). | `commands.addState` / `setState` / `removeState` |

### Group C — Modular Patching & Routing Tools
| Tool | Purpose | Backing Command |
| --- | --- | --- |
| `edit_voice_modules(action, ...)` | `add` (`osc`, `noise`, `sampler`, `filter`, `amp`, `fold`, `clang`, `comb`, `partials`, `click`), `remove`, `move` in voice slot. | `commands.addModule` / `removeModule` / `moveModule` |
| `wire_audio(layerId?, slot?, inputs?, outputs?)` | Connect/disconnect audio & `pm` cables (`setInputs`) and voice summing outputs (`setOutputs`). | `commands.setInputs` / `setOutputs` |
| `edit_mod_sources(action, ...)` | `add` / `remove` voice `env` or `lfo`, or set `env` `trigger` (`note` \| `onset`). | `commands.addMod` / `removeMod` / `setEnvTrigger` |
| `edit_channel_fx(action, ...)` | `add`, `remove`, `move`, `setBypass`, `setPath` (`synth` \| `raw`) for `crush`, `tape`, `cfilter`, `input`, `delay`, `reverb`. | `commands.addChannelFx` / etc. |
| `add_mod_route(layerId?, slot?, source, target, amount?, shaper?)` | Patch any CV source (`env*`, `lfo*`, `voice.*`, `layer.*`, `macro*`, `wheel`, `bend`, `pressure`, `note.*`) to any parameter/`pitch`/`bands:*`/`oct:*` with full shaper settings. | `commands.addRoute` |
| `edit_mod_route(layerId?, scope, id, fields?, amount?)` | Modify shaper fields (`inLo`, `inHi`, `bend`, `points`, `riseMs`, `fallMs`, `polarity`, `mode`, `latch`, `via`, `group`) and/or amount. | `commands.setRoute` + `setValues` |
| `remove_mod_route(layerId?, scope, id)` | Unplug a modulation route. | `commands.removeRoute` |

### Group D — Song, Sequencer, Groove & Perform Tools
| Tool | Purpose | Backing Command |
| --- | --- | --- |
| `manage_layers(action, ...)` | `add` (`melody`/`beat`/`texture`), `remove`, or `select` a layer. | `commands.addLayer` / `removeLayer` |
| `manage_sections(action, ...)` | `add`, `duplicate`, `remove`, `move`, `set` (`bpm`, `beats`, `seconds`, `feel`, `repeats`, `rampMs`), or `select`. | `commands.addSection` / `setSection` / etc. |
| `edit_notes(layerId?, sectionId?, add?, move?, resize?, delete?)` | Compose or modify melody/texture notes (accepts musical note names like `"C4"`, `"Eb3"`, beats like `1.5`, or raw ticks/cents!). | `commands.addNote` / `moveNotes` / `resizeNote` / `deleteNotes` |
| `edit_hits(layerId?, sectionId?, add?, move?, setSlot?, delete?)` | Program or modify beat patterns across slots `0..3` (kick/snare/hat/open). | `commands.addHit` / `moveHits` / `setHitSlot` / `deleteHits` |
| `set_morph_and_automation(...)` | Add/remove morph markers or write automation lane points. | `commands.addMorphMarker` / `setLane` |
| `set_groove_and_meter(...)` | Configure Flex quantize (`grid`, `swing`, `strength`, `audio`) and Meter remap patterns (e.g. `[1, 2, 3]` or `[1, 3, 4, 2]`). | `commands.setFlex` / `setMeter` / `setMeterPlay` / `lockClips` |
| `set_perform_and_ui(...)` | Assign XY pad targets, toggle `listen`, switch visible UI side (`main` / `patch` / `perform` / dual split), or highlight a control for teaching! | `commands.setPerform` + UI hooks |
| `audition(action, notes?, bpm?)` | Play/stop transport or play a quick non-destructive preview note/chord/phrase through `host.noteOn/noteOff` so the user hears the new sound immediately! | `app.host` live API |

---

## 5. Architecture & Module Layout (When Implementing)

```text
web/src/worm/
├── types.ts        # Chat messages, tool definitions, settings, ChangeReceipt types
├── client.ts       # Direct browser OpenAI API streaming client (Responses / Chat Completions)
├── context.ts      # Compact live Project + Patch + Real-Units serializer
├── tools.ts        # Full Tool Registry, real-unit converters, atomic store.batch executor
├── manual.ts       # Indexed Earworm guide & params-dictionary snippets for Help Q&A
└── ui.ts           # Hardware Worm Terminal drawer component (settings, streaming chat, undo receipts)
```

### Security & Safety Guardrails
- **API Key Hygiene**: Stored exclusively in user's browser storage; never logged to console; never included in project ZIP exports or shared preset JSONs!
- **Destructive Action Confirmation**: Removing a layer or clearing an entire clip asks for confirmation (or is always 1-click Undoable via the Change Receipt).
- **Rate / Loop Cap**: Hard cap of 8 sequential tool-calling steps per user prompt + immediate `[ STOP ]` abort button (`AbortController`) to prevent runaway API spend.
- **Offline Graceful Degradation**: Without an API key configured, The Worm terminal still opens cleanly and shows a 1-field setup card (`Enter OpenAI API Key`) plus offline quick-search of Earworm's built-in docs & tutorials!
