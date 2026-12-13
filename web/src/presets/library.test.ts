import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOAD_OK, LOAD_PATCH, instantiateEngine } from '../m1/protocol';
import { Core } from '../m1/render-core';
import { newProject } from '../project/commands';
import { Store } from '../project/store';
import { patchBlob, type Patch } from '../synth/patch';
import { WormSession } from '../worm/tools';
import { demoPresets } from './demo-presets';
import {
  DEFAULT_USER_FOLDER,
  DEMO_FOLDER,
  FACTORY_FOLDER,
  PresetLibrary,
  STORAGE_FOLDERS_KEY,
  STORAGE_MIGRATED_KEY,
  STORAGE_PRESETS_KEY,
  type StorageLike,
} from './library';
import { factoryPresets, parsePreset, presetFromLayer, presetMatches, presetText } from './presets';

const wasm = readFileSync(resolve(import.meta.dirname, '../../public/wasm/klont.wasm'));

function loadsInEngine(patch: Patch): number {
  const { ex } = instantiateEngine(wasm, 48000, 128);
  return new Core(ex, 48000, 128).load(LOAD_PATCH, 0, patchBlob(patch, 0));
}

function makeStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
  };
}

describe('demo presets', () => {
  const demos = demoPresets();

  it('provides 8 distinctive musical demo presets (6 melody + 2 beat kits) in the Demo folder', () => {
    expect(demos).toHaveLength(8);
    expect(demos.filter((p) => p.kind === 'melody')).toHaveLength(6);
    expect(demos.filter((p) => p.kind === 'beat')).toHaveLength(2);
    expect(new Set(demos.map((p) => p.name)).size).toBe(8);
    for (const p of demos) {
      expect(p.folder).toBe(DEMO_FOLDER);
      expect(p.patch.macroNames).toHaveLength(8);
    }
  });

  for (const preset of demos) {
    it(`${preset.name}: parses, compiles with patchBlob, loads in klont.wasm, and loads onto a layer`, () => {
      const parsed = parsePreset(JSON.parse(presetText(preset)));
      expect(parsed.name).toBe(preset.name);
      expect(parsed.folder).toBe(DEMO_FOLDER);
      expect(parsed.kind).toBe(preset.kind);

      const blob = patchBlob(parsed.patch, 0);
      expect(blob.byteLength).toBeGreaterThan(0);
      expect(loadsInEngine(parsed.patch)).toBe(LOAD_OK);

      const store = new Store(newProject('demo-test'));
      const targetLayer = store.doc.layers.find((l) => (l.kind === 'beat') === (parsed.kind === 'beat'))!;
      expect(store.dispatch('loadPreset', { layer: targetLayer.id, state: targetLayer.states[0].id, preset: parsed })).toBe(true);
      const updated = store.doc.layers.find((l) => l.id === targetLayer.id)!;
      expect(presetMatches(updated, updated.states[0], parsed)).toBe(true);
    });
  }
});

describe('PresetLibrary', () => {
  it('groups Demo presets in Demo, Factory presets in Factory, and user presets in their folders', () => {
    const storage = makeStorage();
    const lib = new PresetLibrary(storage);

    const groups = lib.groups();
    expect(groups.map((g) => g.name)).toEqual([DEMO_FOLDER, FACTORY_FOLDER, DEFAULT_USER_FOLDER]);
    expect(groups[0].builtin).toBe(true);
    expect(groups[0].presets).toHaveLength(8);
    expect(groups[1].builtin).toBe(true);
    expect(groups[1].presets).toHaveLength(10);
    expect(groups[2].builtin).toBe(false);
    expect(groups[2].presets).toHaveLength(0);

    // Compatibility filter separates melody/texture vs beat kits
    const melGroups = lib.groups({ kind: 'compatible', layerKind: 'melody' });
    expect(melGroups[0].presets).toHaveLength(6);
    expect(melGroups[1].presets).toHaveLength(8);
    const beatGroups = lib.groups({ kind: 'compatible', layerKind: 'beat' });
    expect(beatGroups[0].presets).toHaveLength(2);
    expect(beatGroups[1].presets).toHaveLength(2);

    // Search filters across preset names & folders
    const hits = lib.groups({ query: 'ghost' });
    expect(hits).toHaveLength(1);
    expect(hits[0].name).toBe(DEMO_FOLDER);
    expect(hits[0].presets.map((e) => e.preset.name)).toEqual(['Ghost Choir']);
  });

  it('persists saved, renamed, moved, and deleted user presets in localStorage', () => {
    const storage = makeStorage();
    const lib = new PresetLibrary(storage);
    const store = new Store(newProject('save-test'));
    const lay = store.doc.layers[0];
    const p1 = presetFromLayer(lay, lay.states[0], 'Warm Hum', 'Leads');

    const saved = lib.savePreset(p1, 'Leads');
    expect(saved.folder).toBe('Leads');
    expect(saved.preset.folder).toBe('Leads');
    expect(storage.data.has(STORAGE_PRESETS_KEY)).toBe(true);

    // Reload from same storage
    const lib2 = new PresetLibrary(storage);
    expect(lib2.userFolders()).toEqual([DEFAULT_USER_FOLDER, 'Leads']);
    expect(lib2.userPresets().map((p) => p.name)).toEqual(['Warm Hum']);
    expect(lib2.userPresets()[0].folder).toBe('Leads');

    // Overwrite duplicate (case-insensitive name + folder + kind)
    const p1b = presetFromLayer(lay, lay.states[0], 'warm hum', 'leads');
    const replaced = lib2.savePreset(p1b, 'leads');
    expect(replaced.id).toBe(saved.id);
    expect(lib2.userPresets()).toHaveLength(1);

    // Rename preset
    const renamed = lib2.renamePreset(saved.id, 'Velvet Hum');
    expect(renamed?.preset.name).toBe('Velvet Hum');

    // Move preset to another folder
    lib2.createFolder('Pads');
    const moved = lib2.movePreset(saved.id, 'Pads');
    expect(moved?.folder).toBe('Pads');
    expect(moved?.preset.folder).toBe('Pads');

    const lib3 = new PresetLibrary(storage);
    const padGroup = lib3.groups().find((g) => g.name === 'Pads')!;
    expect(padGroup.presets.map((e) => e.preset.name)).toEqual(['Velvet Hum']);

    // Delete preset
    expect(lib3.deletePreset(saved.id)).toBe(true);
    expect(lib3.deletePreset(saved.id)).toBe(false);
    expect(new PresetLibrary(storage).userPresets()).toHaveLength(0);
  });

  it('handles folder creation, renaming, deletion, and reserved folder names', () => {
    const storage = makeStorage();
    const lib = new PresetLibrary(storage);
    const sample = factoryPresets()[0];

    expect(() => lib.createFolder('Demo')).toThrow(/reserved/i);
    expect(() => lib.createFolder('factory')).toThrow(/reserved/i);
    expect(() => lib.renameFolder('Demo', 'Other')).toThrow(/cannot be renamed/i);
    expect(() => lib.renameFolder('User', 'Mine')).toThrow(/cannot be renamed/i);
    expect(() => lib.deleteFolder('Factory')).toThrow(/cannot be deleted/i);
    expect(() => lib.deleteFolder('User')).toThrow(/cannot be deleted/i);

    // Saving with reserved folder falls back to User
    const reservedSave = lib.savePreset({ ...sample, name: 'My Demo Copy', folder: 'Demo' });
    expect(reservedSave.folder).toBe(DEFAULT_USER_FOLDER);

    // Create, populate, rename folder
    expect(lib.createFolder('Basslines')).toBe('Basslines');
    expect(() => lib.createFolder('basslines')).toThrow(/already exists/i);
    lib.setExpanded('Basslines', false);
    const b1 = lib.savePreset({ ...sample, name: 'Deep Sub' }, 'Basslines');
    expect(b1.folder).toBe('Basslines');

    expect(lib.renameFolder('Basslines', 'Low End')).toBe('Low End');
    expect(lib.userFolders()).toEqual([DEFAULT_USER_FOLDER, 'Low End']);
    expect(lib.isExpanded('Low End')).toBe(false);
    expect(lib.findById(b1.id)?.folder).toBe('Low End');

    // Deleting a non-empty folder moves its presets to User by default
    const res = lib.deleteFolder('Low End');
    expect(res).toEqual({ moved: 1, deleted: 0 });
    expect(lib.userFolders()).toEqual([DEFAULT_USER_FOLDER]);
    expect(lib.findById(b1.id)?.folder).toBe(DEFAULT_USER_FOLDER);

    // Deleting with deletePresets = true removes presets inside
    lib.createFolder('Temp');
    const t1 = lib.savePreset({ ...sample, name: 'Throwaway' }, 'Temp');
    const delRes = lib.deleteFolder('Temp', true);
    expect(delRes).toEqual({ moved: 0, deleted: 1 });
    expect(lib.findById(t1.id)).toBeUndefined();
  });

  it('persists folder expand/collapse state in localStorage', () => {
    const storage = makeStorage();
    const lib = new PresetLibrary(storage);
    lib.createFolder('Synths');

    expect(lib.isExpanded(DEMO_FOLDER)).toBe(true);
    expect(lib.isExpanded(FACTORY_FOLDER)).toBe(true);
    expect(lib.isExpanded(DEFAULT_USER_FOLDER)).toBe(true);
    expect(lib.isExpanded('Synths')).toBe(true);

    expect(lib.toggleExpanded(DEMO_FOLDER)).toBe(false);
    lib.setExpanded('Synths', false);
    expect(storage.data.has(STORAGE_FOLDERS_KEY)).toBe(true);

    // Fresh instance restores collapsed state
    const lib2 = new PresetLibrary(storage);
    expect(lib2.isExpanded(DEMO_FOLDER)).toBe(false);
    expect(lib2.isExpanded(FACTORY_FOLDER)).toBe(true);
    expect(lib2.isExpanded('Synths')).toBe(false);

    lib2.collapseAll();
    expect(lib2.groups().every((g) => !g.expanded)).toBe(true);

    lib2.expandAll();
    expect(lib2.groups().every((g) => g.expanded)).toBe(true);
  });

  it('exports and imports single presets, preset packs, arrays, and rejects invalid files', () => {
    const storage = makeStorage();
    const lib = new PresetLibrary(storage);
    const [p1, p2] = demoPresets();

    // Single preset round-trip (Demo folder in uploaded file is routed into User)
    const singleText = lib.exportPresetText(p1);
    const singleRes = lib.importFromText(singleText);
    expect(singleRes.errors).toEqual([]);
    expect(singleRes.imported).toHaveLength(1);
    expect(singleRes.imported[0].folder).toBe(DEFAULT_USER_FOLDER);
    expect(singleRes.imported[0].preset.name).toBe(p1.name);

    // Export a custom folder as a preset pack and import into a new library
    lib.savePreset({ ...p1, name: 'Lead A' }, 'Live Set');
    lib.savePreset({ ...p2, name: 'Lead B' }, 'Live Set');
    const packText = lib.exportFolderText('Live Set');

    const lib2 = new PresetLibrary(makeStorage());
    const packRes = lib2.importFromText(packText);
    expect(packRes.errors).toEqual([]);
    expect(packRes.imported).toHaveLength(2);
    expect(packRes.imported.every((e) => e.folder === 'Live Set')).toBe(true);

    // Plain JSON array import with explicit target folder
    const arrRes = lib2.importFromText(JSON.stringify([p1, p2]), 'Uploaded');
    expect(arrRes.errors).toEqual([]);
    expect(arrRes.imported).toHaveLength(2);
    expect(arrRes.imported.every((e) => e.folder === 'Uploaded')).toBe(true);

    // Invalid files rejected cleanly
    expect(lib2.importFromText('not json').errors[0]).toMatch(/valid JSON/i);
    expect(lib2.importFromText('{}').errors[0]).toMatch(/not an Earworm preset/i);
    expect(lib2.importFromText('[]').errors[0]).toMatch(/empty/i);
  });

  it('migrates legacy IndexedDB presets once (idempotent)', () => {
    const storage = makeStorage();
    const lib = new PresetLibrary(storage);
    const [f0, f1] = factoryPresets();
    const legacy = [
      { ...f0, name: 'Legacy Pad' },
      { bad: true },
      { ...f1, name: 'Legacy Reed' },
    ];

    expect(lib.migrateLegacy(legacy)).toBe(2);
    expect(storage.data.get(STORAGE_MIGRATED_KEY)).toBe('1');
    expect(lib.userPresets().map((p) => p.name)).toEqual(['Legacy Pad', 'Legacy Reed']);

    // Second migration is a no-op even on a new instance
    const lib2 = new PresetLibrary(storage);
    expect(lib2.migrateLegacy([{ ...f0, name: 'Should Not Import' }])).toBe(0);
    expect(lib2.userPresets().map((p) => p.name)).toEqual(['Legacy Pad', 'Legacy Reed']);
  });

  it('exposes Demo, Factory, and User presets with folders to The Worm', () => {
    const store = new Store(newProject('worm-presets'));
    const lib = new PresetLibrary(makeStorage());
    lib.savePreset({ ...factoryPresets()[0], name: 'My Custom Pad' }, 'Custom');

    const session = new WormSession(store, {
      mode: 'direct',
      ui: {
        sectionId: store.doc.sections[0].id,
        layerId: store.doc.layers[0].id,
        editStateId: store.doc.layers[0].states[0].id,
        activeSides: ['main'],
        listening: false,
        armed: false,
      },
      userPresets: () => lib.userPresets(),
    });

    const listRes = session.execute('list_presets', {});
    expect(listRes.ok).toBe(true);
    expect(listRes.content).toContain('Ghost Choir');
    expect(listRes.content).toContain('Demo');
    expect(listRes.content).toContain('Factory');
    expect(listRes.content).toContain('My Custom Pad');
    expect(listRes.content).toContain('Custom');

    const loadRes = session.execute('load_preset', { presetName: 'Sub FM Bass' });
    expect(loadRes.ok, loadRes.content).toBe(true);
    expect(session.doc.layers[0].patch.voices[0].modules.some((m) => m.type === 'osc')).toBe(true);
  });
});
