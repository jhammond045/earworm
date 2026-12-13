// Folder-grouped Preset Library backed by localStorage.
//
// Groups built-in Demo presets under "Demo", built-in Factory presets under "Factory",
// and user-saved / uploaded presets under "User" plus any custom user folders.
// Persists user folders, user presets, and folder expand/collapse state to localStorage.

import type { Layer, LayerKind, State } from '../project/types';
import { demoPresets } from './demo-presets';
import { cleanFolderName, factoryPresets, parsePreset, presetMatches, presetText, type PresetFile } from './presets';

export const STORAGE_PRESETS_KEY = 'earworm.presets.v1';
export const STORAGE_FOLDERS_KEY = 'earworm.presetFolders.v1';
export const STORAGE_MIGRATED_KEY = 'earworm.presetsMigrated.v1';

export const DEMO_FOLDER = 'Demo';
export const FACTORY_FOLDER = 'Factory';
export const DEFAULT_USER_FOLDER = 'User';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type PresetSource = 'demo' | 'factory' | 'user';

export interface PresetEntry {
  id: string;
  source: PresetSource;
  folder: string;
  preset: PresetFile;
}

export interface PresetFolderGroup {
  /** Stable identifier for this folder (its canonical name). */
  id: string;
  name: string;
  builtin: boolean;
  source: PresetSource;
  expanded: boolean;
  presets: PresetEntry[];
}

export interface PresetGroupFilter {
  /** Filter by exact LayerKind or 'compatible' with `layerKind`. */
  kind?: LayerKind | 'compatible';
  layerKind?: LayerKind;
  /** Case-insensitive search across preset name, folder, and kind. */
  query?: string;
  /** Keep folders with 0 matching presets even when a search query is active. */
  includeEmpty?: boolean;
}

export interface PresetPack {
  format: 'earworm-preset-pack';
  v: 1;
  folder?: string;
  presets: PresetFile[];
}

export interface ImportResult {
  imported: PresetEntry[];
  errors: string[];
}

interface StoredLibraryV1 {
  v: 1;
  folders: string[];
  presets: Array<{ id: string; folder: string; preset: PresetFile }>;
}

const RESERVED = new Set([DEMO_FOLDER.toLowerCase(), FACTORY_FOLDER.toLowerCase()]);

function folderKey(name: string): string {
  return name.trim().toLowerCase();
}

export function isReservedFolder(name: string): boolean {
  return RESERVED.has(folderKey(name));
}

function makeMemoryStorage(): StorageLike {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, v); },
    removeItem: (k) => { m.delete(k); },
  };
}

function defaultStorage(): StorageLike {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const probe = '__earworm_ls_probe__';
      window.localStorage.setItem(probe, '1');
      window.localStorage.removeItem(probe);
      return window.localStorage;
    }
  } catch {
    // Private mode or storage unavailable: fall back to memory storage.
  }
  return makeMemoryStorage();
}

let seq = 0;
function makeUserId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `usr_${crypto.randomUUID().slice(0, 12)}`;
    }
  } catch { /* fallback */ }
  return `usr_${Date.now().toString(36)}_${(++seq).toString(36)}`;
}

function fitsKind(presetKind: LayerKind, layerKind: LayerKind): boolean {
  return (presetKind === 'beat') === (layerKind === 'beat');
}

function sanitizePresetName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
  if (!cleaned) throw new RangeError('Preset name cannot be empty.');
  return cleaned;
}

export class PresetLibrary {
  private readonly storage: StorageLike;
  private readonly demoEntries: PresetEntry[];
  private readonly factoryEntries: PresetEntry[];
  private customFolders: string[] = [];
  private userEntries: PresetEntry[] = [];
  private expandedState: Record<string, boolean> = {};
  private readonly listeners = new Set<() => void>();

  constructor(storage?: StorageLike) {
    this.storage = storage ?? defaultStorage();
    this.demoEntries = demoPresets().map((preset, i) => ({
      id: `demo_${i}`,
      source: 'demo',
      folder: DEMO_FOLDER,
      preset: { ...preset, folder: DEMO_FOLDER },
    }));
    this.factoryEntries = factoryPresets().map((preset, i) => ({
      id: `fac_${i}`,
      source: 'factory',
      folder: FACTORY_FOLDER,
      preset,
    }));
    this.loadFromStorage();
  }

  // ---- subscriptions ----

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try { fn(); } catch { /* listener error should not break library */ }
    }
  }

  // ---- persistence ----

  private loadFromStorage(): void {
    this.customFolders = [];
    this.userEntries = [];
    this.expandedState = {
      [folderKey(DEMO_FOLDER)]: true,
      [folderKey(FACTORY_FOLDER)]: true,
      [folderKey(DEFAULT_USER_FOLDER)]: true,
    };

    try {
      const rawFolders = this.storage.getItem(STORAGE_FOLDERS_KEY);
      if (rawFolders) {
        const parsed = JSON.parse(rawFolders);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === 'boolean' && k.trim()) {
              this.expandedState[folderKey(k)] = v;
            }
          }
        }
      }
    } catch { /* ignore malformed folder state */ }

    try {
      const raw = this.storage.getItem(STORAGE_PRESETS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<StoredLibraryV1> | null;
      if (!parsed || typeof parsed !== 'object') return;
      if (Array.isArray(parsed.folders)) {
        for (const f of parsed.folders) {
          const clean = cleanFolderName(f);
          if (clean) this.ensureUserFolderInternal(clean);
        }
      }
      const seenIds = new Set<string>();
      if (Array.isArray(parsed.presets)) {
        for (const item of parsed.presets) {
          if (!item || typeof item !== 'object') continue;
          try {
            const p = parsePreset((item as { preset?: unknown }).preset);
            const rawFolder = cleanFolderName((item as { folder?: unknown }).folder) ?? p.folder;
            const folder = this.resolveUserFolder(rawFolder);
            this.ensureUserFolderInternal(folder);
            let id = typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id.trim()
              ? (item as { id: string }).id.trim()
              : makeUserId();
            if (seenIds.has(id)) id = makeUserId();
            seenIds.add(id);
            this.userEntries.push({
              id,
              source: 'user',
              folder,
              preset: { ...p, folder },
            });
          } catch {
            // Skip corrupted preset entries cleanly.
          }
        }
      }
    } catch { /* ignore corrupted storage */ }
  }

  private persistPresets(): void {
    const payload: StoredLibraryV1 = {
      v: 1,
      folders: [...this.customFolders],
      presets: this.userEntries.map((e) => ({ id: e.id, folder: e.folder, preset: e.preset })),
    };
    try {
      this.storage.setItem(STORAGE_PRESETS_KEY, JSON.stringify(payload));
    } catch { /* quota or storage disabled */ }
  }

  private persistExpanded(): void {
    try {
      this.storage.setItem(STORAGE_FOLDERS_KEY, JSON.stringify(this.expandedState));
    } catch { /* quota or storage disabled */ }
  }

  /** Resolve a target folder name for a user preset: reserved or empty names fall back to 'User'.
   *  Matches an existing user folder's casing when one already exists. */
  private resolveUserFolder(raw?: string): string {
    const clean = cleanFolderName(raw);
    if (!clean || isReservedFolder(clean)) return DEFAULT_USER_FOLDER;
    if (folderKey(clean) === folderKey(DEFAULT_USER_FOLDER)) return DEFAULT_USER_FOLDER;
    const existing = this.customFolders.find((f) => folderKey(f) === folderKey(clean));
    return existing ?? clean;
  }

  private ensureUserFolderInternal(name: string): string {
    const resolved = this.resolveUserFolder(name);
    if (resolved !== DEFAULT_USER_FOLDER && !this.customFolders.some((f) => folderKey(f) === folderKey(resolved))) {
      this.customFolders.push(resolved);
      if (!(folderKey(resolved) in this.expandedState)) {
        this.expandedState[folderKey(resolved)] = true;
      }
    }
    return resolved;
  }

  // ---- queries ----

  demoPresets(): PresetFile[] {
    return this.demoEntries.map((e) => e.preset);
  }

  factoryPresets(): PresetFile[] {
    return this.factoryEntries.map((e) => e.preset);
  }

  userPresets(): PresetFile[] {
    return this.userEntries.map((e) => e.preset);
  }

  /** Ordered list of user folder names, always starting with "User". */
  userFolders(): string[] {
    return [DEFAULT_USER_FOLDER, ...this.customFolders];
  }

  /** Ordered folder groups: Demo, Factory, User, then custom user folders. */
  groups(filter: PresetGroupFilter = {}): PresetFolderGroup[] {
    const query = (filter.query ?? '').trim().toLowerCase();
    const matchEntry = (entry: PresetEntry): boolean => {
      if (filter.kind === 'compatible') {
        if (filter.layerKind && !fitsKind(entry.preset.kind, filter.layerKind)) return false;
      } else if (filter.kind) {
        if (entry.preset.kind !== filter.kind) return false;
      }
      if (query) {
        const hay = `${entry.preset.name} ${entry.folder} ${entry.preset.kind}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    };

    const rawGroups: Array<{ name: string; builtin: boolean; source: PresetSource; entries: PresetEntry[] }> = [
      { name: DEMO_FOLDER, builtin: true, source: 'demo', entries: this.demoEntries },
      { name: FACTORY_FOLDER, builtin: true, source: 'factory', entries: this.factoryEntries },
      ...this.userFolders().map((folder) => ({
        name: folder,
        builtin: false,
        source: 'user' as const,
        entries: this.userEntries.filter((e) => folderKey(e.folder) === folderKey(folder)),
      })),
    ];

    const out: PresetFolderGroup[] = [];
    for (const g of rawGroups) {
      const presets = g.entries.filter(matchEntry);
      if (query && !filter.includeEmpty && presets.length === 0) continue;
      out.push({
        id: g.name,
        name: g.name,
        builtin: g.builtin,
        source: g.source,
        expanded: this.isExpanded(g.name),
        presets,
      });
    }
    return out;
  }

  /** Flat list of every preset in folder order (Demo → Factory → User → custom folders). */
  allPresets(): PresetEntry[] {
    return this.groups().flatMap((g) => g.presets);
  }

  /** Flat list of presets compatible with `layerKind`, in folder order. */
  compatiblePresets(layerKind: LayerKind): PresetEntry[] {
    return this.groups({ kind: 'compatible', layerKind }).flatMap((g) => g.presets);
  }

  findById(id: string): PresetEntry | undefined {
    return this.demoEntries.find((e) => e.id === id)
      ?? this.factoryEntries.find((e) => e.id === id)
      ?? this.userEntries.find((e) => e.id === id);
  }

  matchingPreset(l: Layer, st: State): PresetEntry | undefined {
    return this.compatiblePresets(l.kind).find((e) => presetMatches(l, st, e.preset));
  }

  // ---- expand / collapse state ----

  isExpanded(folderId: string): boolean {
    const k = folderKey(folderId);
    return this.expandedState[k] ?? true;
  }

  setExpanded(folderId: string, open: boolean): void {
    const k = folderKey(folderId);
    if (this.expandedState[k] === open) return;
    this.expandedState[k] = open;
    this.persistExpanded();
    this.emit();
  }

  toggleExpanded(folderId: string): boolean {
    const next = !this.isExpanded(folderId);
    this.setExpanded(folderId, next);
    return next;
  }

  expandAll(): void {
    const allNames = [DEMO_FOLDER, FACTORY_FOLDER, ...this.userFolders()];
    for (const name of allNames) this.expandedState[folderKey(name)] = true;
    this.persistExpanded();
    this.emit();
  }

  collapseAll(): void {
    const allNames = [DEMO_FOLDER, FACTORY_FOLDER, ...this.userFolders()];
    for (const name of allNames) this.expandedState[folderKey(name)] = false;
    this.persistExpanded();
    this.emit();
  }

  // ---- folder CRUD ----

  createFolder(name: string): string {
    const clean = cleanFolderName(name);
    if (!clean) throw new RangeError('Folder name cannot be empty.');
    if (isReservedFolder(clean)) throw new RangeError(`"${clean}" is reserved for built-in presets.`);
    if (folderKey(clean) === folderKey(DEFAULT_USER_FOLDER)) return DEFAULT_USER_FOLDER;
    const existing = this.customFolders.find((f) => folderKey(f) === folderKey(clean));
    if (existing) throw new RangeError(`Folder "${existing}" already exists.`);
    this.customFolders.push(clean);
    this.expandedState[folderKey(clean)] = true;
    this.persistPresets();
    this.persistExpanded();
    this.emit();
    return clean;
  }

  renameFolder(oldName: string, newName: string): string {
    const oldClean = cleanFolderName(oldName);
    if (!oldClean) throw new RangeError('Folder not found.');
    if (isReservedFolder(oldClean) || folderKey(oldClean) === folderKey(DEFAULT_USER_FOLDER)) {
      throw new RangeError(`"${oldClean}" cannot be renamed.`);
    }
    const idx = this.customFolders.findIndex((f) => folderKey(f) === folderKey(oldClean));
    if (idx < 0) throw new RangeError(`Folder "${oldClean}" does not exist.`);
    const target = cleanFolderName(newName);
    if (!target) throw new RangeError('Folder name cannot be empty.');
    if (isReservedFolder(target)) throw new RangeError(`"${target}" is reserved for built-in presets.`);
    if (folderKey(target) === folderKey(DEFAULT_USER_FOLDER)) throw new RangeError(`"${DEFAULT_USER_FOLDER}" already exists.`);
    const collision = this.customFolders.find((f, i) => i !== idx && folderKey(f) === folderKey(target));
    if (collision) throw new RangeError(`Folder "${collision}" already exists.`);

    const oldKey = folderKey(this.customFolders[idx]);
    const newKey = folderKey(target);
    this.customFolders[idx] = target;
    for (const entry of this.userEntries) {
      if (folderKey(entry.folder) === oldKey) {
        entry.folder = target;
        entry.preset = { ...entry.preset, folder: target };
      }
    }
    if (oldKey !== newKey) {
      const wasOpen = this.expandedState[oldKey] ?? true;
      delete this.expandedState[oldKey];
      this.expandedState[newKey] = wasOpen;
      this.persistExpanded();
    }
    this.persistPresets();
    this.emit();
    return target;
  }

  /** Delete a custom user folder. By default moves any presets inside it to "User"; pass
   *  `deletePresets = true` to remove them as well. */
  deleteFolder(name: string, deletePresets = false): { moved: number; deleted: number } {
    const clean = cleanFolderName(name);
    if (!clean) throw new RangeError('Folder not found.');
    if (isReservedFolder(clean) || folderKey(clean) === folderKey(DEFAULT_USER_FOLDER)) {
      throw new RangeError(`"${clean}" cannot be deleted.`);
    }
    const idx = this.customFolders.findIndex((f) => folderKey(f) === folderKey(clean));
    if (idx < 0) throw new RangeError(`Folder "${clean}" does not exist.`);

    const key = folderKey(this.customFolders[idx]);
    this.customFolders.splice(idx, 1);
    delete this.expandedState[key];

    let moved = 0;
    let deleted = 0;
    if (deletePresets) {
      const before = this.userEntries.length;
      this.userEntries = this.userEntries.filter((e) => folderKey(e.folder) !== key);
      deleted = before - this.userEntries.length;
    } else {
      for (const entry of this.userEntries) {
        if (folderKey(entry.folder) === key) {
          entry.folder = DEFAULT_USER_FOLDER;
          entry.preset = { ...entry.preset, folder: DEFAULT_USER_FOLDER };
          moved++;
        }
      }
    }
    this.persistPresets();
    this.persistExpanded();
    this.emit();
    return { moved, deleted };
  }

  // ---- preset CRUD ----

  /** Check whether a user preset with the same name, folder, and kind already exists. */
  findUserDuplicate(name: string, folder: string, kind: LayerKind): PresetEntry | undefined {
    const cleanName = name.trim().toLowerCase();
    const resolvedFolder = this.resolveUserFolder(folder);
    return this.userEntries.find(
      (e) => e.preset.kind === kind
        && folderKey(e.folder) === folderKey(resolvedFolder)
        && e.preset.name.trim().toLowerCase() === cleanName,
    );
  }

  savePreset(preset: PresetFile, folder?: string, overwriteId?: string): PresetEntry {
    const parsed = parsePreset(preset);
    const resolvedFolder = this.ensureUserFolderInternal(folder ?? parsed.folder ?? DEFAULT_USER_FOLDER);
    const storedPreset: PresetFile = { ...parsed, folder: resolvedFolder };

    let idx = overwriteId ? this.userEntries.findIndex((e) => e.id === overwriteId) : -1;
    if (idx < 0) {
      idx = this.userEntries.findIndex(
        (e) => e.preset.kind === storedPreset.kind
          && folderKey(e.folder) === folderKey(resolvedFolder)
          && e.preset.name.trim().toLowerCase() === storedPreset.name.trim().toLowerCase(),
      );
    }

    let entry: PresetEntry;
    if (idx >= 0) {
      entry = { id: this.userEntries[idx].id, source: 'user', folder: resolvedFolder, preset: storedPreset };
      this.userEntries[idx] = entry;
    } else {
      entry = { id: makeUserId(), source: 'user', folder: resolvedFolder, preset: storedPreset };
      this.userEntries.push(entry);
    }

    this.persistPresets();
    this.emit();
    return entry;
  }

  deletePreset(id: string): boolean {
    const idx = this.userEntries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    this.userEntries.splice(idx, 1);
    this.persistPresets();
    this.emit();
    return true;
  }

  movePreset(id: string, targetFolder: string): PresetEntry | null {
    const entry = this.userEntries.find((e) => e.id === id);
    if (!entry) return null;
    const clean = cleanFolderName(targetFolder);
    if (!clean) throw new RangeError('Target folder cannot be empty.');
    if (isReservedFolder(clean)) throw new RangeError(`"${clean}" is reserved for built-in presets.`);
    const resolved = this.ensureUserFolderInternal(clean);
    entry.folder = resolved;
    entry.preset = { ...entry.preset, folder: resolved };
    this.persistPresets();
    this.persistExpanded();
    this.emit();
    return entry;
  }

  renamePreset(id: string, newName: string): PresetEntry | null {
    const entry = this.userEntries.find((e) => e.id === id);
    if (!entry) return null;
    const clean = sanitizePresetName(newName);
    entry.preset = { ...entry.preset, name: clean };
    this.persistPresets();
    this.emit();
    return entry;
  }

  // ---- export / import ----

  exportPresetText(preset: PresetFile): string {
    return presetText(preset);
  }

  exportFolderText(folderName: string): string {
    const group = this.groups({ includeEmpty: true }).find((g) => folderKey(g.name) === folderKey(folderName));
    if (!group) throw new RangeError(`Folder "${folderName}" does not exist.`);
    const pack: PresetPack = {
      format: 'earworm-preset-pack',
      v: 1,
      folder: group.name,
      presets: group.presets.map((e) => e.preset),
    };
    return `${JSON.stringify(pack, null, 1)}\n`;
  }

  /** Import a single PresetFile JSON, an earworm-preset-pack JSON, or a JSON array of PresetFiles. */
  importFromText(text: string, targetFolder?: string): ImportResult {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { imported: [], errors: ['The file is not valid JSON.'] };
    }

    const items: Array<{ data: unknown; fallbackFolder?: string }> = [];
    if (Array.isArray(raw)) {
      if (raw.length === 0) return { imported: [], errors: ['The preset list is empty.'] };
      for (const x of raw) items.push({ data: x });
    } else if (raw && typeof raw === 'object' && (raw as Record<string, unknown>).format === 'earworm-preset-pack') {
      const pack = raw as Record<string, unknown>;
      if (pack.v !== 1 || !Array.isArray(pack.presets)) {
        return { imported: [], errors: ['Unsupported or invalid Earworm preset pack.'] };
      }
      if (pack.presets.length === 0) return { imported: [], errors: ['The preset pack contains no presets.'] };
      const packFolder = cleanFolderName(pack.folder);
      for (const x of pack.presets) items.push({ data: x, fallbackFolder: packFolder });
    } else {
      items.push({ data: raw });
    }

    const imported: PresetEntry[] = [];
    const errors: string[] = [];
    const explicitFolder = cleanFolderName(targetFolder);

    for (let i = 0; i < items.length; i++) {
      try {
        const parsed = parsePreset(items[i].data);
        const rawFolder = explicitFolder ?? parsed.folder ?? items[i].fallbackFolder ?? DEFAULT_USER_FOLDER;
        const entry = this.savePreset(parsed, rawFolder);
        imported.push(entry);
      } catch (e) {
        const prefix = items.length > 1 ? `Preset #${i + 1}: ` : '';
        errors.push(`${prefix}${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { imported, errors };
  }

  // ---- legacy IndexedDB migration ----

  /** Import legacy IndexedDB user presets once (idempotent via STORAGE_MIGRATED_KEY). */
  migrateLegacy(legacyPresets: unknown[]): number {
    try {
      if (this.storage.getItem(STORAGE_MIGRATED_KEY) === '1') return 0;
    } catch { /* proceed */ }

    let count = 0;
    if (Array.isArray(legacyPresets)) {
      for (const raw of legacyPresets) {
        try {
          const parsed = parsePreset(raw);
          const target = this.resolveUserFolder(parsed.folder);
          if (!this.findUserDuplicate(parsed.name, target, parsed.kind)) {
            this.savePreset(parsed, target);
            count++;
          }
        } catch {
          // Ignore invalid legacy entries.
        }
      }
    }

    try {
      this.storage.setItem(STORAGE_MIGRATED_KEY, '1');
    } catch { /* ignore */ }
    return count;
  }
}
