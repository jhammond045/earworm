// The Worm's offline manual (docs/ui-v2/04-the-worm-agent.md "Offline Graceful Degradation"): a
// small searchable knowledge base built from the parameter dictionary (ALL_DESCS), the module table
// (MODULE_TYPES), the macro names and curated reference entries. No network, no API key.

import { ALL_DESCS, COST, MODULE_TYPES } from '../gen/modules';
import { MACRO_NAMES } from '../gen/params';
import { CAPS, FEATURES } from '../synth/patch';

export interface ManualEntry {
  id: string;
  title: string;
  tags: string[];
  text: string;
}

export interface ManualHit extends ManualEntry { score: number }

const MODULE_BLURB: Record<string, string> = {
  partials: 'Additive partial bank: the classic Earworm voice source. Tilt, odd/even, stretch, jitter, modal ratios, damping, two formants and 16 tone bands shape the spectrum.',
  osc: 'Oscillator with a wave morph (sine → triangle → saw → square), pulse width, octave/semi/fine and a pm (phase modulation) input for audio-rate FM from another module.',
  noise: 'Noise source with a colour morph (white → pink → brown).',
  sampler: 'Plays the layer\'s sample (its Influence source) pitched by the voice, with start, loop and follow.',
  click: 'A short transient click (start, end, colour) for attacks.',
  filter: 'State-variable filter: cutoff, resonance, morph (low-pass → band-pass → high-pass) and key tracking.',
  amp: 'Gain stage (0..2). Use it to mix or to receive scale-mode modulation.',
  fold: 'Wavefolder: amount and bias add rich harmonics. Costly on CPU.',
  clang: 'Ring/clangorous modulation: amount and ratio for metallic tones.',
  comb: 'Comb filter/resonator: amount, tune and decay. Feedback lives inside it, so it is the place for resonant loops.',
  env: 'Envelope: mode (ADSR, decay, one-shot), attack, hold, decay, sustain, release. env1 ends the voice. Trigger "onset" also restarts it at every sung onset.',
  lfo: 'LFO: rate, wave (sine, triangle, saw, square, random steps, drift) and level. Up to 4 per voice; 2 per layer (layer.lfo1, layer.lfo2).',
  shaped_noise: 'Layer source: 16-band shaped noise driven by a voice envelope.',
  grains: 'Layer source: granular cloud of the layer\'s sample (size, density, position, spray, scatter), driven by a voice envelope. The costliest module.',
  crush: 'Channel bit/rate crusher (mono, before level and pan).',
  tape: 'Channel tape saturation (mono, before level and pan).',
  cfilter: 'Channel filter (cutoff, resonance, morph), mono or stereo by position.',
  input: 'The point where the raw input (the live mic, or the take on playback) joins the synth: mix is an equal-power VOICE ◄─► SYNTH crossfade, trim sets its gain. Effects before it can run on the synth or the raw input alone (path).',
  delay: 'Stereo delay: time, feedback, pitch shift and mix. Up to 2 per channel.',
  reverb: 'Stereo reverb: size, damping, mix and freeze. 1 per channel.',
};

const FEATURE_TEXT: Record<string, string> = {
  pitch: 'Sung pitch in cents above C0 (default range C3..C5). Route voice.pitch or layer.pitch to sweep anything with your melody.',
  volume: 'Sung loudness 0..1. The classic patch uses it for amp level (gesture depth "loud").',
  intensity: 'Sung effort: loudness and brightness together, 0..1.',
  openness: 'How open the mouth/vowel is, 0..1 (gesture "open"); great on filter cutoff.',
  breath: 'Breathiness/noisiness of the voice, 0..1 (gesture "breath"); great on noise level.',
  hardness: 'Consonant hardness/attack sharpness, 0..1 (gesture "hard").',
  onset: 'A pulse at each sung onset (syllable start). Envelopes with trigger "onset" restart on it.',
  voicing: 'Voiced vs unvoiced frames, 0..2. voicing.depth swaps pitched sources for noise on unvoiced frames.',
  vowel: 'A 16-band vowel spectrum (formant shape). voice.vowel/layer.vowel must target a band shape (bands:<key>) in pull mode.',
};

const CURATED: ManualEntry[] = [
  {
    id: 'shaper', title: 'Universal shaper (every modulation route)', tags: ['route', 'modulation', 'shaper', 'curve', 'range', 'polarity', 'amount', 'mod', 'matrix', 'smoothing', 'latch', 'via', 'group'],
    text: 'Every route runs: source → range [inLo..inHi] → curve (bend -1..1 or up to 8 points) → smoothing (riseMs/fallMs) or latch (voice routes only) → polarity (up | down | both) → × amount (-1..1, × unit × gesture group depth × via) → target in mode add | scale (gains, levels, mixes only) | pull | oct (log values moved in octaves). Targets: a value key, pitch (voice sources, add mode, 1.0 = 48 semitones), bands:<key> (a 16-band shape), oct:<key>. The amount is stored per state (route.<id>), so morphing states morphs modulation depth. Envelopes and LFOs cannot modulate envelope or LFO settings.',
  },
  {
    id: 'sources', title: 'Modulation sources', tags: ['source', 'env', 'lfo', 'macro', 'wheel', 'bend', 'pressure', 'note', 'velocity', 'voice', 'layer'],
    text: 'Per voice: env1..env4, lfo1..lfo4, note.pitch, note.velocity, note.hardness, beat hit shapes note.attack/burst/bend/hold/vowel/tone/endClick, and sung features voice.pitch/volume/openness/breath/hardness/onset/voicing/vowel/intensity. Per layer: macro1..macro8, wheel, bend, pressure, layer.lfo1, layer.lfo2 and layer.<feature>. A per-layer source makes a layer route that may reach any value of the layer (k*.key reaches every kit slot); a per-voice source makes a route inside one voice patch.',
  },
  {
    id: 'raw-input', title: 'Raw input blend (VOICE ◄─► SYNTH)', tags: ['input', 'raw', 'mic', 'blend', 'voice', 'synth', 'mix', 'trim', 'path', 'crossfader'],
    text: 'Add the "input" channel element to hear your raw voice (live mic while listening, or the take on playback) beside the synth. input.mix is an equal-power crossfade (0 synth only, 1 raw only); input.trim is -24..+12 dB. Effects before the input run on the synth by default or on the raw input alone (setFxPath raw); effects after it run on the blend. The input cannot be bypassed and there is at most one.',
  },
  {
    id: 'flex', title: 'Flex quantize (groove without rewriting notes)', tags: ['flex', 'quantize', 'swing', 'groove', 'grid', 'triplets', 'strength', 'catch', 'timing'],
    text: 'Flex bends a clip\'s timing when it plays and exports, never rewriting notes. Settings: on, grid (slot size; 0.25 beat = 16ths), triplets, feel straight or swing (amount 0.5..0.75 of each pair, unit), strength 0..1 (a lane on flex.strength overrides it), slotStrength per kit slot for beats, catch (anchors further away ride along), audio hits (slices, beats) or smooth (phase vocoder, melody). The destructive alternative is quantize, which writes the note times for good.',
  },
  {
    id: 'meter', title: 'Meter remap (play beats in a new order)', tags: ['meter', 'remap', 'pattern', 'bar', 'beats', 'lock', 'odd', 'time', 'signature'],
    text: 'Meters lay bars over each grid section\'s beats. Meter 1 sets the bars and the click\'s bar length. A section can give a meter a pattern: the 1-based source beats each bar plays, e.g. [1,2,3] turns 4/4 into 3/4, [1,3,4,2] reorders beats. Clips locked to a meter play its pattern after Feel; free clips play as written. Commands: setMeter (add/rename/beats/remove), setMeterPlay (pattern, or all sections), lockClips.',
  },
  {
    id: 'poly', title: 'Poly capture (chords from guitar or piano)', tags: ['poly', 'capture', 'chord', 'guitar', 'piano', 'channels', 'mono', 'instrument'],
    text: 'A melody or texture layer captures mono (one sung line) or poly (several notes at once, each with its own curve). Poly picks an instrument: guitar (E2..E6, 6 channels), piano (A0..C8, 8), other (A1..C7, 8); channels 1..8 and never more than the patch\'s voices. Beat layers keep hits and cannot be poly.',
  },
  {
    id: 'shortcuts', title: 'Keyboard shortcuts', tags: ['keyboard', 'shortcut', 'keys', 'space', 'undo', 'redo', 'capture', 'record', 'hotkey'],
    text: 'Space plays/stops. Hold C to capture while singing; R records a latched pass. Ctrl/Cmd+Z undo, Ctrl/Cmd+Y (or Shift+Z) redo. Alt+1 / Alt+2 / Alt+3 jump to Pattern / Sound / Perform. ? opens the keys dialog; Esc closes dialogs. Alt+W or Ctrl+K summons The Worm (shortcuts are off while typing in the terminal). In the pattern grid: arrows move the cursor, Enter adds, Delete removes, Shift+↑/↓ moves a note a semitone or a hit to another slot.',
  },
  {
    id: 'sides', title: 'Hardware sides (Main, Patch, Perform)', tags: ['side', 'main', 'patch', 'perform', 'dual', 'split', 'ui', 'view', 'panel'],
    text: 'Earworm\'s hardware UI has three sides: MAIN (layer slots, A–H section bank, timeline, step keys, Sound Console with the SYNTH parity bank), PATCH (the modular panel: modules, jacks and cables, mod matrix, shaper panel, output FX and the VOICE ◄─► SYNTH fader) and PERFORM (keyboard or pads, pitch ribbon, mod strip, XY pad, scene pads, vocal meters). Two sides can be shown side by side (dual split).',
  },
  {
    id: 'states-morph', title: 'Sound states, scenes and morph markers', tags: ['state', 'scene', 'morph', 'marker', 'snapshot'],
    text: 'A layer has up to 8 sound states sharing one patch structure; each holds its own values, 8 macros and influence amount. Morph markers in a clip move the layer to a state over lenMs with a shape (line, ease, late, step, wobble). Scene pads morph live over the layer\'s sceneMs (default 400 ms).',
  },
  {
    id: 'automation', title: 'Automation lanes', tags: ['automation', 'lane', 'points', 'envelope', 'draw'],
    text: 'A clip may hold one lane per target: a value key (0..1), macro1..macro8 (0..1), layer.level (dB -60..12), layer.pan (-1..1), wheel, bend (-1..1), pressure or flex.strength. Points (t, v, shape line|ease|step) are sorted by time inside the loop.',
  },
  {
    id: 'voice-budget', title: 'Voice budget and CPU', tags: ['voice', 'voices', 'polyphony', 'budget', 'cpu', 'cost', 'why', 'only'],
    text: `A layer may spend what the classic patch spends with ${COST.voices} voices. Heavier patches step polyphony down (1..8): each module and route costs ns per sample (route ${COST.route}, partial-bank rebuild ${COST.rebuild}); grains (45) and fold (17) are the heaviest. Remove unused modules or routes to win voices back. Caps: ${CAPS.modules} voice modules, ${CAPS.cables} cables, ${CAPS.routes} voice routes, ${CAPS.layerRoutes} layer routes, ${CAPS.channel} channel effects.`,
  },
  {
    id: 'silent', title: 'Why is my patch silent?', tags: ['silent', 'no', 'sound', 'debug', 'output', 'muted', 'diagnose'],
    text: 'Check in order: the layer is not muted and its level is above -60 dB; the voice output (out) lists at least one module and the sources reach it through cables; amp gains and source levels are above 0; env1 has a sustain or the notes are long enough; the filter cutoff is not closed with modulation pulling it down; input.mix is not at 1 with nothing on the raw input; a channel effect like reverb with mix 1 and freeze is not swallowing the signal; the clip has notes or hits in this section.',
  },
  {
    id: 'influence', title: 'Sound Influence', tags: ['influence', 'match', 'blend', 'aspect', 'tone', 'commit'],
    text: 'Influence matches a captured sound and blends the layer\'s classic parameters toward it per aspect group (tone 1, shape 2, motion 4, grit 8, space 16 — mask 31 is all). The amount is per state. Commit writes the blend into the state and clears the Influence.',
  },
  {
    id: 'kit', title: 'Beat layers and kit slots', tags: ['beat', 'kit', 'slot', 'drum', 'kick', 'snare', 'hat', 'hits'],
    text: 'A beat layer has four kit slots (0 kick, 1 snare, 2 hat, 3 open/perc by default), each a full voice patch with keys prefixed k1.. k4. and its own default pitch. Hits carry slot, strength and a hit shape (attack, burst, bend, hold, vowel, tone, end click) read by note.* sources. "Use my sound for a kit slot" copies a sound into one slot.',
  },
];

function moduleEntries(): ManualEntry[] {
  const capOf = (t: string): string => {
    const v = (CAPS.voice as Record<string, number>)[t];
    if (v !== undefined) return `${v} per voice`;
    if (t === 'env' || t === 'lfo') return `${CAPS.envs} per voice${t === 'lfo' ? ', 2 per layer' : ''}`;
    if (t === 'delay') return `${CAPS.delay} per channel`;
    if (t === 'reverb') return `${CAPS.reverb} per channel`;
    if (t === 'input') return '1 per channel';
    if (t === 'grains') return '1 per layer';
    return `within ${CAPS.channel} channel effects`;
  };
  return Object.values(MODULE_TYPES).map((m) => ({
    id: `module:${m.type}`,
    title: `Module ${m.type} (${m.kind})`,
    tags: ['module', m.type, m.kind, ...m.params.map((p) => p.name)],
    text: `${MODULE_BLURB[m.type] ?? ''} Parameters: ${m.params.map((p) => {
      const d = ALL_DESCS[p.desc];
      return `${p.name}${p.count > 1 ? `.0..${p.count - 1}` : ''} (${d.min}..${d.max}${d.unit ? ` ${d.unit}` : ''})`;
    }).join(', ')}. Cost ${m.cost} ns/sample. Cap: ${capOf(m.type)}.`,
  }));
}

function paramEntries(): ManualEntry[] {
  const uses = new Map<number, string[]>();
  for (const m of Object.values(MODULE_TYPES)) for (const p of m.params) {
    const list = uses.get(p.desc) ?? [];
    list.push(`${m.type}.${p.name}`);
    uses.set(p.desc, list);
  }
  return ALL_DESCS.flatMap((d, i) => {
    if (/\.\d+$/.test(d.id) && !d.id.endsWith('.0')) return [];
    const u = uses.get(i) ?? [];
    return [{
      id: `param:${d.id}`,
      title: `Parameter ${d.id}${u.length ? ` (${u.join(', ')})` : ''}`,
      tags: ['parameter', d.group, ...d.id.split(/[._]/), ...u.flatMap((x) => x.split(/[._]/))],
      text: `${d.doc} Range ${d.min}..${d.max}${d.unit ? ` ${d.unit}` : ''}, ${d.scale} scale, neutral ${d.neutral}.`,
    }];
  });
}

function macroEntries(): ManualEntry[] {
  return MACRO_NAMES.map((n, k) => ({
    id: `macro:${n}`,
    title: `Macro ${k + 1}: ${n}`,
    tags: ['macro', n, `macro${k + 1}`],
    text: `macro${k + 1} ("${n}") is one of the 8 performance macros (0..1, 0.5 neutral). In the classic patch it is wired by layer routes to several values at once; set it with set_macros, route it anywhere with add_mod_route (source macro${k + 1}), or rename it per patch.`,
  }));
}

function featureEntries(): ManualEntry[] {
  return FEATURES.map((f) => ({
    id: `feature:${f}`,
    title: `Vocal feature ${f}`,
    tags: ['vocal', 'feature', 'sung', 'voice', f, `voice.${f}`, `layer.${f}`],
    text: `${FEATURE_TEXT[f] ?? ''} Available per voice as voice.${f} and per layer as layer.${f} (live mic while listening, or the take on playback).`,
  }));
}

let index: ManualEntry[] | null = null;

/** Every entry of the manual. */
export function manualEntries(): ManualEntry[] {
  return index ??= [...CURATED, ...featureEntries(), ...moduleEntries(), ...macroEntries(), ...paramEntries()];
}

const STOP = new Set(['a', 'an', 'the', 'is', 'it', 'my', 'how', 'do', 'i', 'to', 'of', 'and', 'or', 'what', 'does', 'in', 'on', 'for', 'with', 'can', 'me', 'this', 'that', 'be']);

const stem = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

function terms(q: string): string[] {
  const raw = q.toLowerCase().match(/[a-z0-9_.#+-]+/g) ?? [];
  const out = new Set<string>();
  for (const r of raw) {
    if (STOP.has(r)) continue;
    out.add(stem(r));
    for (const part of r.split(/[._]/)) if (part && part !== r && !STOP.has(part)) out.add(stem(part));
  }
  return [...out];
}

/** The best entries for a free-text query, best first. Works with no network and no key. */
export function searchManual(query: string, limit = 5): ManualHit[] {
  const ts = terms(query);
  if (!ts.length) return [];
  const q = query.toLowerCase().trim();
  const hits: ManualHit[] = [];
  for (const e of manualEntries()) {
    const title = e.title.toLowerCase();
    const text = e.text.toLowerCase();
    const tags = e.tags.map((t) => stem(t.toLowerCase()));
    let score = 0;
    let matched = 0;
    for (const t of ts) {
      let s = 0;
      if (e.id.toLowerCase().endsWith(`:${t}`) || e.id === t) s += 10;
      if (tags.includes(t)) s += 4;
      if (title.includes(t)) s += 5;
      if (text.includes(t)) s += 1 + Math.min(2, text.split(t).length - 2);
      if (s) matched++;
      score += s;
    }
    if (!score) continue;
    if (title.includes(q)) score += 6;
    score *= matched / ts.length;
    // Curated entries answer questions; parameter entries are reference.
    if (!e.id.includes(':')) score *= 1.2;
    hits.push({ ...e, score: Math.round(score * 100) / 100 });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(20, limit)));
}
