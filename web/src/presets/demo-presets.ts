// Curated Demo Presets: 8 musical, vocal-driven modular presets (6 melody + 2 beat kits)
// grouped under the built-in "Demo" folder. Each builds a valid Patch using the standard
// structure and route helpers so every preset compiles with patchBlob and loads in klont.wasm.

import { classicPatch } from '../synth/classic';
import { isLayerSource, layoutOf, type Patch, type Route } from '../synth/patch';
import { amountKey, amountNorm, checkRoute, makeRoute, withRoute, type RouteFields, type Scope } from '../synth/routes';
import { addChannelFx, addMod, addModule, revalue, setInputs } from '../synth/structure';
import { toNorm } from '../synth/values';
import type { LayerKind } from '../project/types';
import type { PresetFile } from './presets';

export const DEMO_FOLDER_NAME = 'Demo';

interface DemoBuilder {
  patch: Patch;
  values: Record<string, number>;
  addVoiceModule(slot: number, type: Parameters<typeof addModule>[2]): string;
  addVoiceMod(slot: number, type: 'env' | 'lfo', trigger?: 'note' | 'onset'): string;
  addFx(type: Parameters<typeof addChannelFx>[1]): string;
  rewire(slot: number, id: string, port: 'in' | 'pm', from: string[]): void;
  route(scope: Scope, id: string, source: string, target: string, amount: number, fields?: RouteFields): void;
  real(key: string, value: number): void;
  norm(key: string, value: number): void;
  macros(names: string[], initial?: number[]): void;
  build(name: string, kind: LayerKind, kitCents?: number[] | null): PresetFile;
}

function createDemo(kind: LayerKind): DemoBuilder {
  let patch = classicPatch(kind);
  let values: Record<string, number> = revalue(patch, {});
  let macroValues = new Array<number>(8).fill(0.5);

  const syncLayout = () => {
    values = revalue(patch, values);
  };

  const b: DemoBuilder = {
    get patch() { return patch; },
    get values() { return values; },
    addVoiceModule(slot, type) {
      const res = addModule(patch, slot, type);
      patch = res.patch;
      syncLayout();
      return res.id;
    },
    addVoiceMod(slot, type, trigger) {
      const res = addMod(patch, slot, type);
      patch = res.patch;
      if (trigger) {
        patch = {
          ...patch,
          voices: patch.voices.map((v, k) => (k !== slot ? v : {
            ...v,
            mods: v.mods.map((m) => (m.id === res.id ? { ...m, trigger } : m)),
          })),
        };
      }
      syncLayout();
      return res.id;
    },
    addFx(type) {
      const res = addChannelFx(patch, type);
      patch = res.patch;
      syncLayout();
      return res.id;
    },
    rewire(slot, id, port, from) {
      patch = setInputs(patch, slot, id, port, from);
    },
    route(scope, id, source, target, amount, fields = {}) {
      const resolvedScope: Scope = isLayerSource(source) ? 'layer' : scope;
      const mods = resolvedScope === 'layer' ? [] : patch.voices[resolvedScope].mods;
      const rt: Route = makeRoute(id, source, target, fields, mods);
      const next = withRoute(patch, rt, resolvedScope);
      checkRoute(next, rt, resolvedScope);
      patch = next;
      syncLayout();
      const key = amountKey(patch, resolvedScope, id);
      values[key] = amountNorm(amount);
    },
    real(key, value) {
      const lay = layoutOf(patch);
      const idx = lay.index.get(key);
      if (idx === undefined) throw new RangeError(`demo preset: unknown key "${key}"`);
      values[key] = toNorm(lay.descs[idx], value);
    },
    norm(key, value) {
      const lay = layoutOf(patch);
      if (!lay.index.has(key)) throw new RangeError(`demo preset: unknown key "${key}"`);
      values[key] = Math.min(1, Math.max(0, value));
    },
    macros(names, initial) {
      patch = { ...patch, macroNames: names.slice(0, 8) };
      if (initial) macroValues = initial.slice(0, 8).map((v) => Math.min(1, Math.max(0, v)));
    },
    build(name, k, kitCents = null) {
      syncLayout();
      return {
        format: 'earworm-patch',
        v: 1,
        name,
        kind: k,
        folder: DEMO_FOLDER_NAME,
        patch,
        values: { ...values },
        macros: [...macroValues],
        kitCents: k === 'beat' ? [...(kitCents ?? [1400, 3600, 6800, 6400])] : null,
      };
    },
  };
  return b;
}

function ghostChoir(): PresetFile {
  const b = createDemo('melody');
  b.macros(['shimmer', 'warmth', 'drift', 'breath', 'space', 'attack', 'air', 'tail']);
  b.route(0, 'demo_vowel_harm', 'voice.vowel', 'bands:partials1.tone_bands', 0.9, { mode: 'pull', riseMs: 40, fallMs: 120 });
  b.route(0, 'demo_vowel_air', 'voice.vowel', 'bands:shaped_noise1.bands', 0.65, { mode: 'pull', riseMs: 40, fallMs: 120 });
  b.route(0, 'demo_breath_air', 'voice.breath', 'shaped_noise1.level', 0.5, { riseMs: 25, fallMs: 160 });
  b.route('layer', 'demo_drift_cut', 'layer.lfo1', 'filter1.cutoff', 0.08);
  b.route('layer', 'demo_soft_verb', 'layer.volume', 'reverb1.mix', -0.24, { riseMs: 80, fallMs: 400 });

  b.real('partials1.level', 0.92);
  b.real('partials1.tilt', -9);
  b.real('partials1.oddeven', 0.15);
  b.real('partials1.jitter', 18);
  b.real('partials1.f1_freq', 560);
  b.real('partials1.f1_gain', 8);
  b.real('partials1.f2_freq', 1650);
  b.real('partials1.f2_gain', 5);
  b.real('shaped_noise1.level', 0.24);
  b.real('filter1.cutoff', 3200);
  b.real('filter1.res', 0.18);
  b.real('filter1.track', 0.35);
  b.real('env1.attack', 0.16);
  b.real('env1.decay', 0.55);
  b.real('env1.sustain', 0.88);
  b.real('env1.release', 1.15);
  b.real('env2.decay', 0.75);
  b.real('env2.release', 1.0);
  b.real('delay1.time', 0.28);
  b.real('delay1.feedback', 0.42);
  b.real('delay1.shift', 12);
  b.real('delay1.mix', 0.2);
  b.real('reverb1.size', 0.88);
  b.real('reverb1.damp', 0.36);
  b.real('reverb1.mix', 0.48);
  b.real('width', 1.55);
  b.real('layer.lfo1.rate', 0.24);
  b.real('layer.lfo1.wave', 0.0);
  return b.build('Ghost Choir', 'melody');
}

function acidVocalLead(): PresetFile {
  const b = createDemo('melody');
  b.addVoiceModule(0, 'osc');
  const fenv = b.addVoiceMod(0, 'env');
  b.macros(['acid', 'growl', 'vibrato', 'fold', 'echo', 'bite', 'open', 'decay']);

  b.route(0, 'demo_acid_env', fenv, 'filter1.cutoff', 0.44);
  b.route(0, 'demo_open_acid', 'voice.openness', 'filter1.cutoff', 0.36, { riseMs: 12, fallMs: 55 });
  b.route(0, 'demo_int_fold', 'voice.intensity', 'fold1.amount', 0.42, { riseMs: 10, fallMs: 80 });
  b.route('layer', 'demo_bend_res', 'bend', 'filter1.res', 0.22);
  b.route('layer', 'demo_whl_vib', 'wheel', 'route.lfo1_pitch', 0.4);

  b.real('partials1.level', 0.35);
  b.real('partials1.oddeven', 0.65);
  b.real('partials1.tilt', -3);
  b.real('osc1.level', 0.85);
  b.real('osc1.wave', 0.68);
  b.real('osc1.pw', 0.38);
  b.real('shaped_noise1.level', 0.05);
  b.real('filter1.cutoff', 640);
  b.real('filter1.res', 0.72);
  b.real('filter1.track', 0.65);
  b.real('fold1.amount', 0.26);
  b.real('fold1.bias', 0.16);
  b.real('env1.attack', 0.008);
  b.real('env1.decay', 0.24);
  b.real('env1.sustain', 0.82);
  b.real('env1.release', 0.14);
  b.real(`${fenv}.attack`, 0.004);
  b.real(`${fenv}.decay`, 0.22);
  b.real(`${fenv}.sustain`, 0.12);
  b.real(`${fenv}.release`, 0.15);
  b.real('lfo1.rate', 5.6);
  b.real('route.lfo1_pitch', 14);
  b.real('tape1.amount', 0.24);
  b.real('delay1.time', 0.25);
  b.real('delay1.feedback', 0.34);
  b.real('delay1.mix', 0.18);
  b.real('reverb1.size', 0.45);
  b.real('reverb1.mix', 0.12);
  b.real('width', 1.15);
  return b.build('Acid Vocal Lead', 'melody');
}

function subFmBass(): PresetFile {
  const b = createDemo('melody');
  const carrier = b.addVoiceModule(0, 'osc');
  const mod = b.addVoiceModule(0, 'osc');
  b.rewire(0, 'amp1', 'in', ['partials1', carrier]);
  b.rewire(0, carrier, 'pm', [mod]);
  const penv = b.addVoiceMod(0, 'env');
  b.macros(['fm', 'sub', 'detune', 'drive', 'room', 'punch', 'grit', 'length']);

  b.route(0, 'demo_fm_env', penv, `${carrier}.pm`, 0.52);
  b.route(0, 'demo_filt_env', penv, 'filter1.cutoff', 0.42);
  b.route(0, 'demo_vel_fm', 'note.velocity', `${carrier}.pm`, 0.32);
  b.route(0, 'demo_hard_fold', 'voice.hardness', 'fold1.amount', 0.28, { riseMs: 5, fallMs: 65 });
  b.route('layer', 'demo_mod_drift', 'layer.lfo1', `${mod}.fine`, 0.06);

  b.real('partials1.level', 0.14);
  b.real('partials1.tilt', -16);
  b.real('shaped_noise1.level', 0.0);
  b.real(`${carrier}.level`, 0.96);
  b.real(`${carrier}.wave`, 0.08);
  b.real(`${carrier}.octave`, -1);
  b.real(`${carrier}.pm`, 0.9);
  b.real(`${mod}.level`, 0.85);
  b.real(`${mod}.wave`, 0.0);
  b.real(`${mod}.octave`, 0);
  b.real('filter1.cutoff', 310);
  b.real('filter1.res', 0.28);
  b.real('filter1.track', 0.45);
  b.real('fold1.amount', 0.14);
  b.real('env1.attack', 0.004);
  b.real('env1.decay', 0.36);
  b.real('env1.sustain', 0.68);
  b.real('env1.release', 0.12);
  b.real(`${penv}.attack`, 0.002);
  b.real(`${penv}.decay`, 0.15);
  b.real(`${penv}.sustain`, 0.04);
  b.real(`${penv}.release`, 0.08);
  b.real('tape1.amount', 0.3);
  b.real('delay1.mix', 0.0);
  b.real('reverb1.mix', 0.0);
  b.real('width', 0.55);
  b.real('layer.lfo1.rate', 0.35);
  return b.build('Sub FM Bass', 'melody');
}

function insectMouth(): PresetFile {
  const b = createDemo('melody');
  const onsetEnv = b.addVoiceMod(0, 'env', 'onset');
  b.macros(['chitin', 'buzz', 'flutter', 'clang', 'hive', 'snap', 'formant', 'ring']);

  b.route(0, 'demo_ins_vowel', 'voice.vowel', 'bands:partials1.tone_bands', 1.0, { mode: 'pull', riseMs: 5, fallMs: 12 });
  b.route(0, 'demo_ins_hard', 'voice.hardness', 'fold1.amount', 0.48);
  b.route(0, 'demo_ins_onset', 'voice.onset', 'comb1.amount', 0.52, { fallMs: 120 });
  b.route(0, 'demo_ins_clang', 'voice.voicing', 'clang1.amount', -0.38);
  b.route(0, 'demo_ins_comb', onsetEnv, 'comb1.tune', 0.22);
  b.route('layer', 'demo_ins_f1', 'layer.lfo1', 'partials1.f1_freq', 0.32);

  b.real('partials1.level', 0.85);
  b.real('partials1.tilt', -4);
  b.real('partials1.stretch', 0.004);
  b.real('partials1.modal', 0.55);
  b.real('partials1.f1_freq', 720);
  b.real('partials1.f1_gain', 9);
  b.real('partials1.f2_freq', 2300);
  b.real('partials1.f2_gain', 7);
  b.real('shaped_noise1.level', 0.16);
  b.real('comb1.amount', 0.46);
  b.real('comb1.tune', 2.4);
  b.real('comb1.decay', 0.18);
  b.real('clang1.amount', 0.32);
  b.real('clang1.ratio', 2.75);
  b.real('fold1.amount', 0.26);
  b.real('filter1.cutoff', 4800);
  b.real('filter1.res', 0.44);
  b.real('env1.attack', 0.006);
  b.real('env1.decay', 0.28);
  b.real('env1.sustain', 0.72);
  b.real('env1.release', 0.16);
  b.real(`${onsetEnv}.attack`, 0.002);
  b.real(`${onsetEnv}.decay`, 0.09);
  b.real(`${onsetEnv}.sustain`, 0.0);
  b.real('delay1.time', 0.14);
  b.real('delay1.feedback', 0.46);
  b.real('delay1.mix', 0.22);
  b.real('reverb1.size', 0.42);
  b.real('reverb1.mix', 0.14);
  b.real('width', 1.35);
  b.real('layer.lfo1.rate', 8.5);
  b.real('layer.lfo1.wave', 0.8);
  return b.build('Insect Mouth', 'melody');
}

function liquidThroatPad(): PresetFile {
  const b = createDemo('melody');
  b.addVoiceModule(0, 'osc');
  b.addFx('cfilter');
  b.macros(['glass', 'throat', 'swell', 'shimmer', 'cathedral', 'glide', 'air', 'bloom']);

  b.route(0, 'demo_liq_vowel', 'voice.vowel', 'bands:partials1.tone_bands', 0.95, { mode: 'pull', riseMs: 90, fallMs: 180 });
  b.route(0, 'demo_liq_open', 'voice.openness', 'filter1.cutoff', 0.35, { riseMs: 70, fallMs: 90 });
  b.route(0, 'demo_liq_pitch', 'voice.pitch', 'partials1.f1_freq', 0.25);
  b.route('layer', 'demo_liq_res', 'layer.lfo1', 'filter1.res', 0.14);
  b.route('layer', 'demo_liq_cf', 'layer.lfo2', 'cfilter1.cutoff', 0.16);

  b.real('partials1.level', 0.84);
  b.real('partials1.tilt', -7);
  b.real('partials1.modal', 0.32);
  b.real('partials1.jitter', 14);
  b.real('partials1.f1_freq', 480);
  b.real('partials1.f1_gain', 7);
  b.real('partials1.f2_freq', 1800);
  b.real('partials1.f2_gain', 6);
  b.real('osc1.level', 0.42);
  b.real('osc1.wave', 0.33);
  b.real('osc1.octave', -1);
  b.real('shaped_noise1.level', 0.14);
  b.real('filter1.cutoff', 1650);
  b.real('filter1.res', 0.5);
  b.real('filter1.morph', 0.18);
  b.real('filter1.track', 0.4);
  b.real('env1.attack', 0.42);
  b.real('env1.decay', 0.85);
  b.real('env1.sustain', 0.88);
  b.real('env1.release', 1.75);
  b.real('cfilter1.cutoff', 5200);
  b.real('cfilter1.res', 0.22);
  b.real('delay1.time', 0.42);
  b.real('delay1.feedback', 0.46);
  b.real('delay1.mix', 0.26);
  b.real('reverb1.size', 0.86);
  b.real('reverb1.damp', 0.32);
  b.real('reverb1.mix', 0.5);
  b.real('width', 1.75);
  b.real('layer.lfo1.rate', 0.22);
  b.real('layer.lfo2.rate', 0.11);
  return b.build('Liquid Throat Pad', 'melody');
}

function breathingMachine(): PresetFile {
  const b = createDemo('melody');
  b.addVoiceModule(0, 'noise');
  b.macros(['breath', 'pulse', 'gate', 'crush', 'chamber', 'click', 'air', 'release']);

  b.route(0, 'demo_bm_air', 'voice.breath', 'shaped_noise1.level', 0.6, { riseMs: 30, fallMs: 200 });
  b.route(0, 'demo_bm_cut', 'voice.breath', 'filter1.cutoff', 0.28);
  b.route(0, 'demo_bm_onset', 'voice.onset', 'click1.start', 0.45);
  b.route(0, 'demo_bm_vox', 'voice.voicing', 'partials1.level', -0.25);
  b.route('layer', 'demo_bm_gate', 'layer.lfo1', 'amp1.gain', 0.42, { mode: 'scale', polarity: 'down' });
  b.route('layer', 'demo_bm_swp', 'layer.lfo2', 'filter1.cutoff', 0.24);
  b.route('layer', 'demo_bm_bit', 'layer.hardness', 'crush1.bits', -0.3);

  b.real('partials1.level', 0.72);
  b.real('partials1.oddeven', 0.45);
  b.real('partials1.tilt', -5);
  b.real('noise1.level', 0.24);
  b.real('noise1.colour', 0.45);
  b.real('shaped_noise1.level', 0.36);
  b.real('filter1.cutoff', 1450);
  b.real('filter1.res', 0.46);
  b.real('filter1.morph', 0.22);
  b.real('env1.attack', 0.04);
  b.real('env1.decay', 0.45);
  b.real('env1.sustain', 0.9);
  b.real('env1.release', 0.4);
  b.real('crush1.bits', 10);
  b.real('crush1.rate', 14000);
  b.real('tape1.amount', 0.38);
  b.real('delay1.time', 0.1875);
  b.real('delay1.feedback', 0.4);
  b.real('delay1.mix', 0.24);
  b.real('reverb1.size', 0.62);
  b.real('reverb1.mix', 0.32);
  b.real('width', 1.3);
  b.real('layer.lfo1.rate', 3.2);
  b.real('layer.lfo1.wave', 0.6);
  b.real('layer.lfo2.rate', 0.4);
  b.real('layer.lfo2.wave', 0.2);
  return b.build('Breathing Machine', 'melody');
}

function analogElectroKit(): PresetFile {
  const b = createDemo('beat');
  b.addVoiceModule(0, 'osc');
  b.addVoiceModule(1, 'noise');
  b.addFx('cfilter');
  b.macros(['bright', 'punch', 'sweep', 'tape', 'room', 'snap', 'hat', 'decay']);

  // Slot 1: Subby 808-style Electro Kick
  b.real('k1.partials1.level', 0.35);
  b.real('k1.partials1.tilt', -20);
  b.real('k1.osc1.level', 0.95);
  b.real('k1.osc1.wave', 0.04);
  b.real('k1.shaped_noise1.level', 0.0);
  b.real('k1.click1.start', 0.38);
  b.real('k1.click1.colour', 1400);
  b.real('k1.filter1.cutoff', 620);
  b.real('k1.filter1.res', 0.22);
  b.real('k1.fold1.amount', 0.16);
  b.real('k1.env1.attack', 0.001);
  b.real('k1.env1.decay', 0.28);
  b.real('k1.env1.sustain', 0.0);
  b.real('k1.env1.release', 0.09);
  b.real('k1.route.env3_pitch', 30);
  b.real('k1.env3.decay', 0.048);

  // Slot 2: Snappy Electro Snare
  b.real('k2.partials1.level', 0.7);
  b.real('k2.partials1.modal', 0.8);
  b.real('k2.partials1.tilt', -6);
  b.real('k2.noise1.level', 0.65);
  b.real('k2.noise1.colour', 0.15);
  b.real('k2.shaped_noise1.level', 0.55);
  b.real('k2.click1.start', 0.45);
  b.real('k2.click1.colour', 3800);
  b.real('k2.fold1.amount', 0.18);
  b.real('k2.filter1.cutoff', 5400);
  b.real('k2.filter1.res', 0.25);
  b.real('k2.env1.attack', 0.001);
  b.real('k2.env1.decay', 0.16);
  b.real('k2.env1.sustain', 0.0);
  b.real('k2.env1.release', 0.06);
  b.real('k2.env2.decay', 0.19);
  b.real('k2.route.env3_pitch', 10);
  b.real('k2.env3.decay', 0.025);

  // Slot 3: Crisp Closed Hat
  b.real('k3.partials1.level', 0.28);
  b.real('k3.partials1.modal', 1.8);
  b.real('k3.shaped_noise1.level', 0.85);
  b.real('k3.clang1.amount', 0.55);
  b.real('k3.clang1.ratio', 3.4);
  b.real('k3.filter1.cutoff', 7600);
  b.real('k3.filter1.morph', 0.95);
  b.real('k3.filter1.res', 0.2);
  b.real('k3.env1.attack', 0.001);
  b.real('k3.env1.decay', 0.042);
  b.real('k3.env1.sustain', 0.0);
  b.real('k3.env1.release', 0.025);
  b.real('k3.env2.decay', 0.048);

  // Slot 4: Metallic Open Hat
  b.real('k4.partials1.level', 0.34);
  b.real('k4.partials1.modal', 1.9);
  b.real('k4.shaped_noise1.level', 0.88);
  b.real('k4.clang1.amount', 0.62);
  b.real('k4.clang1.ratio', 4.1);
  b.real('k4.filter1.cutoff', 6400);
  b.real('k4.filter1.morph', 0.9);
  b.real('k4.filter1.res', 0.28);
  b.real('k4.env1.attack', 0.002);
  b.real('k4.env1.decay', 0.36);
  b.real('k4.env1.sustain', 0.0);
  b.real('k4.env1.release', 0.14);
  b.real('k4.env2.decay', 0.42);

  // Channel
  b.real('tape1.amount', 0.28);
  b.real('cfilter1.cutoff', 14500);
  b.real('cfilter1.res', 0.12);
  b.real('reverb1.size', 0.34);
  b.real('reverb1.damp', 0.55);
  b.real('reverb1.mix', 0.1);
  b.real('width', 1.15);

  return b.build('Analog Electro Kit', 'beat', [1400, 3600, 6800, 6500]);
}

function vocalGlitchKit(): PresetFile {
  const b = createDemo('beat');
  b.macros(['glitch', 'comb', 'jitter', 'crush', 'echo', 'clang', 'vowel', 'ring']);

  b.route(0, 'demo_gk_v0', 'voice.vowel', 'bands:partials1.tone_bands', 0.85, { mode: 'pull', riseMs: 10, fallMs: 40 });
  b.route(1, 'demo_gk_v1', 'voice.vowel', 'bands:partials1.tone_bands', 0.9, { mode: 'pull', riseMs: 10, fallMs: 40 });
  b.route(1, 'demo_gk_comb', 'voice.hardness', 'comb1.amount', 0.48);
  b.route(2, 'demo_gk_clg2', 'voice.openness', 'clang1.amount', 0.45);
  b.route(3, 'demo_gk_clg3', 'voice.openness', 'clang1.amount', 0.45);
  b.route('layer', 'demo_gk_rate', 'layer.lfo1', 'crush1.rate', -0.22);
  b.route('layer', 'demo_gk_bits', 'layer.hardness', 'crush1.bits', -0.32);

  // Slot 1: Glitch Kick
  b.real('k1.partials1.level', 0.9);
  b.real('k1.partials1.tilt', -12);
  b.real('k1.fold1.amount', 0.36);
  b.real('k1.comb1.amount', 0.24);
  b.real('k1.comb1.tune', 1.25);
  b.real('k1.comb1.decay', 0.08);
  b.real('k1.click1.start', 0.55);
  b.real('k1.filter1.cutoff', 1200);
  b.real('k1.env1.attack', 0.001);
  b.real('k1.env1.decay', 0.22);
  b.real('k1.env1.sustain', 0.0);
  b.real('k1.route.env3_pitch', 34);
  b.real('k1.env3.decay', 0.036);

  // Slot 2: Comb Snare
  b.real('k2.partials1.level', 0.72);
  b.real('k2.partials1.modal', 1.2);
  b.real('k2.shaped_noise1.level', 0.65);
  b.real('k2.comb1.amount', 0.62);
  b.real('k2.comb1.tune', 2.2);
  b.real('k2.comb1.decay', 0.2);
  b.real('k2.fold1.amount', 0.32);
  b.real('k2.filter1.cutoff', 4200);
  b.real('k2.filter1.res', 0.38);
  b.real('k2.env1.attack', 0.001);
  b.real('k2.env1.decay', 0.17);
  b.real('k2.env1.sustain', 0.0);
  b.real('k2.env2.decay', 0.15);

  // Slot 3: Clang Zap
  b.real('k3.partials1.level', 0.68);
  b.real('k3.partials1.stretch', 0.006);
  b.real('k3.clang1.amount', 0.68);
  b.real('k3.clang1.ratio', 3.15);
  b.real('k3.shaped_noise1.level', 0.35);
  b.real('k3.filter1.cutoff', 3600);
  b.real('k3.filter1.morph', 0.5);
  b.real('k3.filter1.res', 0.55);
  b.real('k3.env1.attack', 0.001);
  b.real('k3.env1.decay', 0.075);
  b.real('k3.env1.sustain', 0.0);
  b.real('k3.env2.decay', 0.06);

  // Slot 4: Formant Shimmer Perc
  b.real('k4.partials1.level', 0.78);
  b.real('k4.partials1.modal', 1.6);
  b.real('k4.partials1.jitter', 24);
  b.real('k4.comb1.amount', 0.52);
  b.real('k4.comb1.tune', 3.1);
  b.real('k4.comb1.decay', 0.38);
  b.real('k4.shaped_noise1.level', 0.48);
  b.real('k4.filter1.cutoff', 5800);
  b.real('k4.filter1.res', 0.34);
  b.real('k4.env1.attack', 0.003);
  b.real('k4.env1.decay', 0.34);
  b.real('k4.env1.sustain', 0.0);
  b.real('k4.env2.decay', 0.32);

  // Channel
  b.real('crush1.bits', 11);
  b.real('crush1.rate', 22000);
  b.real('tape1.amount', 0.22);
  b.real('delay1.time', 0.125);
  b.real('delay1.feedback', 0.42);
  b.real('delay1.shift', 7);
  b.real('delay1.mix', 0.18);
  b.real('reverb1.size', 0.52);
  b.real('reverb1.mix', 0.16);
  b.real('width', 1.4);
  b.real('layer.lfo1.rate', 4.5);
  b.real('layer.lfo1.wave', 0.8);

  return b.build('Vocal Glitch Kit', 'beat', [1600, 4000, 6400, 5800]);
}

let cachedDemos: PresetFile[] | null = null;

/** The 8 curated Demo presets (6 melody/texture + 2 beat kits), grouped under the "Demo" folder. */
export function demoPresets(): PresetFile[] {
  if (!cachedDemos) {
    cachedDemos = [
      ghostChoir(),
      acidVocalLead(),
      subFmBass(),
      insectMouth(),
      liquidThroatPad(),
      breathingMachine(),
      analogElectroKit(),
      vocalGlitchKit(),
    ];
  }
  return cachedDemos.map((p) => structuredClone(p));
}
