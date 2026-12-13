// Hardware-styled, folder-grouped Preset Library browser modal.
// Uses hardware.css tokens (--hw-*), stays viewport-locked with an internal scrollable
// folder tree (zero outer page scrollbars), and avoids window.prompt/confirm entirely.

import type { Layer, State } from '../project/types';
import {
  DEFAULT_USER_FOLDER,
  type PresetEntry,
  type PresetFolderGroup,
  type PresetLibrary,
} from '../presets/library';
import { presetFromLayer, presetMatches, type PresetFile } from '../presets/presets';

export interface PresetBrowserDeps {
  library: PresetLibrary;
  layer: () => Layer | undefined;
  editState: (l: Layer) => State;
  onLoadPreset: (entry: PresetEntry) => boolean;
  onDownloadPreset: (preset: PresetFile) => void;
  onDownloadFolder?: (folderName: string, text: string) => void;
  onStatus?: (msg: string) => void;
}

const STYLE_ID = 'preset-browser-style';
const CSS = `
dialog.pb-dialog{
  padding:0;
  margin:auto;
  width:min(640px,94dvw);
  max-width:94dvw;
  height:min(82dvh,700px);
  max-height:88dvh;
  border:1.5px solid var(--hw-line-3);
  border-radius:8px;
  background:var(--hw-metal);
  color:var(--hw-ink);
  font:400 var(--hw-fs,11px)/1.3 var(--hw-mono,monospace);
  box-shadow:0 18px 48px rgba(0,0,0,.72);
  overflow:hidden;
}
dialog.pb-dialog[open]{display:flex;flex-direction:column}
dialog.pb-dialog::backdrop{background:rgba(4,6,10,.72);backdrop-filter:blur(2px)}
dialog.pb-dialog *{box-sizing:border-box}
dialog.pb-dialog [hidden]{display:none!important}
.pb-head{
  flex:none;
  display:flex;
  align-items:center;
  gap:8px;
  padding:8px 10px;
  background:linear-gradient(180deg,var(--hw-rail-top),var(--hw-rail-bot));
  border-bottom:1px solid var(--hw-line);
}
.pb-title{
  font:800 12px/1 var(--hw-mono,monospace);
  letter-spacing:.12em;
  color:var(--hw-amber);
  white-space:nowrap;
}
.pb-layer-badge{
  padding:2px 6px;
  border:1px solid var(--hw-line-2);
  border-radius:3px;
  background:var(--hw-well);
  color:var(--hw-cyan-hi);
  font:700 var(--hw-fs,11px)/1.2 var(--hw-mono,monospace);
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
  max-width:240px;
}
.pb-head-grow{margin-left:auto;display:flex;align-items:center;gap:4px}
.pb-toolbar{
  flex:none;
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:6px;
  padding:7px 10px;
  background:var(--hw-panel);
  border-bottom:1px solid var(--hw-etch);
}
.pb-search-wrap{
  position:relative;
  flex:1 1 180px;
  display:flex;
  align-items:center;
  min-width:0;
}
.pb-search-wrap .hw-input{width:100%;padding-right:26px;font-size:var(--hw-fs,11px)}
.pb-search-clr{
  position:absolute;
  right:3px;
  min-width:20px;
  min-height:20px;
  padding:0;
  border:0;
  background:transparent;
  color:var(--hw-dim);
  font:700 12px/1 var(--hw-mono,monospace);
  cursor:pointer;
}
.pb-search-clr:hover{color:var(--hw-ink)}
.pb-actions{
  flex:none;
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:5px;
  padding:6px 10px;
  background:var(--hw-panel-2);
  border-bottom:1px solid var(--hw-line);
}
.pb-inline{
  flex:none;
  display:flex;
  flex-direction:column;
  gap:6px;
  padding:8px 10px;
  background:var(--hw-well);
  border-bottom:1px solid var(--hw-amber);
}
.pb-inline-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
.pb-inline-lbl{color:var(--hw-amber-hi);font-weight:700;letter-spacing:.06em;white-space:nowrap}
.pb-inline .hw-input{min-width:120px;font-size:var(--hw-fs,11px)}
.pb-inline select.hw-input{flex:0 1 160px;min-width:110px}
.pb-inline-note{color:var(--hw-amber-hi);font-size:10.5px}
.pb-status{
  flex:none;
  padding:5px 10px;
  background:var(--hw-panel);
  border-bottom:1px solid var(--hw-etch);
  color:var(--hw-cyan-hi);
  font-size:var(--hw-fs,11px);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.pb-status.is-err{
  background:var(--hw-coral-dim);
  color:var(--hw-coral-hi);
  border-bottom-color:var(--hw-coral);
}
.pb-tree{
  flex:1 1 0;
  min-height:0;
  overflow-y:auto;
  overflow-x:hidden;
  padding:8px 10px 10px;
  display:flex;
  flex-direction:column;
  gap:7px;
  background:var(--hw-face);
  scrollbar-width:thin;
}
.pb-folder{
  border:1px solid var(--hw-line);
  border-radius:5px;
  background:var(--hw-panel);
  overflow:hidden;
}
.pb-folder-head{
  display:flex;
  align-items:center;
  gap:4px;
  min-height:30px;
  padding:2px 6px 2px 4px;
  background:linear-gradient(180deg,var(--hw-panel-2),var(--hw-panel));
  border-bottom:1px solid transparent;
}
.pb-folder.is-open>.pb-folder-head{border-bottom-color:var(--hw-etch)}
.pb-folder-toggle{
  flex:1 1 0;
  min-width:0;
  min-height:26px;
  display:flex;
  align-items:center;
  gap:6px;
  padding:2px 4px;
  border:0;
  border-radius:3px;
  background:transparent;
  color:var(--hw-ink);
  font:700 var(--hw-fs,11px)/1.2 var(--hw-mono,monospace);
  text-align:left;
  cursor:pointer;
}
.pb-folder-toggle:hover{background:var(--hw-sheen)}
.pb-folder-toggle:focus-visible,.pb-dialog button:focus-visible,.pb-dialog input:focus-visible,.pb-dialog select:focus-visible{
  outline:2px solid var(--hw-focus);
  outline-offset:1px;
}
.pb-chev{flex:none;width:12px;text-align:center;color:var(--hw-dim)}
.pb-badge{
  flex:none;
  padding:1px 5px;
  border:1px solid var(--hw-line-2);
  border-radius:2px;
  font:800 9.5px/1.2 var(--hw-mono,monospace);
  letter-spacing:.06em;
}
.pb-badge.demo{border-color:var(--hw-amber);background:var(--hw-amber-dim);color:var(--hw-amber-hi)}
.pb-badge.factory{border-color:var(--hw-line-2);background:var(--hw-well);color:var(--hw-dim)}
.pb-badge.user{border-color:var(--hw-cyan);background:var(--hw-cyan-dim);color:var(--hw-cyan-hi)}
.pb-folder-name{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-count{flex:none;color:var(--hw-dim);font-weight:400}
.pb-folder-acts{flex:none;display:inline-flex;align-items:center;gap:3px}
.pb-mini{
  min-width:24px;
  min-height:24px;
  padding:0 5px;
  border:1px solid var(--hw-line-2);
  border-radius:3px;
  background:var(--hw-well);
  color:var(--hw-silk);
  font:700 10.5px/1 var(--hw-mono,monospace);
  cursor:pointer;
}
.pb-mini:hover:not(:disabled){border-color:var(--hw-amber);color:var(--hw-ink)}
.pb-mini:disabled{opacity:.35;cursor:not-allowed;border-style:dashed}
.pb-mini.danger:hover:not(:disabled),.pb-mini.confirm{
  border-color:var(--hw-coral);
  background:var(--hw-coral-dim);
  color:var(--hw-coral-hi);
}
.pb-folder-confirm{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:6px;
  padding:6px 8px;
  background:var(--hw-coral-dim);
  border-bottom:1px solid var(--hw-coral);
  color:var(--hw-coral-hi);
  font-size:10.5px;
}
.pb-folder-confirm-msg{flex:1 1 180px}
.pb-list{display:flex;flex-direction:column;padding:3px}
.pb-empty{padding:7px 10px;color:var(--hw-dim);font-style:italic}
.pb-item{
  display:flex;
  align-items:center;
  gap:4px;
  min-height:28px;
  padding:2px 4px;
  border:1px solid transparent;
  border-radius:4px;
}
.pb-item:hover{background:var(--hw-well);border-color:var(--hw-line)}
.pb-item.is-active{
  background:var(--hw-amber-dim);
  border-color:var(--hw-amber);
}
.pb-item.is-incompat{opacity:.55}
.pb-load{
  flex:1 1 0;
  min-width:0;
  min-height:24px;
  display:flex;
  align-items:center;
  gap:7px;
  padding:2px 4px;
  border:0;
  background:transparent;
  color:var(--hw-ink);
  font:400 var(--hw-fs,11px)/1.25 var(--hw-mono,monospace);
  text-align:left;
  cursor:pointer;
}
.pb-item.is-active .pb-load{color:var(--hw-amber-hi);font-weight:700}
.pb-item.is-incompat .pb-load{cursor:not-allowed}
.pb-dot{flex:none;width:12px;text-align:center;color:var(--hw-dim)}
.pb-item.is-active .pb-dot{color:var(--hw-amber-hi)}
.pb-pname{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-kind{
  flex:none;
  padding:1px 4px;
  border:1px solid var(--hw-line);
  border-radius:2px;
  color:var(--hw-dim);
  font:700 9.5px/1.1 var(--hw-mono,monospace);
}
.pb-kind.kit{border-color:var(--hw-violet);color:var(--hw-violet-hi)}
.pb-item-acts{flex:none;display:inline-flex;align-items:center;gap:3px}
.pb-inline-edit{
  flex:1 1 0;
  display:flex;
  align-items:center;
  gap:4px;
  min-width:0;
}
.pb-inline-edit .hw-input{min-height:22px;padding:2px 6px;font-size:var(--hw-fs,11px)}
.pb-move-sel{
  min-height:24px;
  max-width:130px;
  padding:1px 4px;
  border:1px solid var(--hw-cyan);
  border-radius:3px;
  background:var(--hw-glass);
  color:var(--hw-glass-ink);
  font:700 10.5px/1 var(--hw-mono,monospace);
}
.pb-foot{
  flex:none;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  padding:6px 10px;
  background:var(--hw-panel);
  border-top:1px solid var(--hw-line);
  color:var(--hw-dim);
  font-size:10.5px;
}
`;

function ensureStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  document.head.append(s);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = '',
  text?: string,
  attrs: Record<string, string> = {},
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k]);
  return e;
}

const KIND_TAG: Record<string, string> = { melody: 'MEL', beat: 'KIT', texture: 'TEX' };
const KIND_GLYPH: Record<string, string> = { melody: '●', beat: '■', texture: '◆' };

export class PresetBrowser {
  private readonly deps: PresetBrowserDeps;
  private readonly dlg: HTMLDialogElement;
  private readonly layerBadge: HTMLElement;
  private readonly searchInput: HTMLInputElement;
  private readonly searchClear: HTMLButtonElement;
  private readonly filterCompatBtn: HTMLButtonElement;
  private readonly filterAllBtn: HTMLButtonElement;
  private readonly savePanel: HTMLElement;
  private readonly saveNameInput: HTMLInputElement;
  private readonly saveFolderSel: HTMLSelectElement;
  private readonly saveNewFolderInput: HTMLInputElement;
  private readonly saveSubmitBtn: HTMLButtonElement;
  private readonly saveDupNote: HTMLElement;
  private readonly folderPanel: HTMLElement;
  private readonly folderNameInput: HTMLInputElement;
  private readonly uploadInput: HTMLInputElement;
  private readonly statusBar: HTMLElement;
  private readonly treeEl: HTMLElement;
  private readonly footSummary: HTMLElement;

  private filterMode: 'compatible' | 'all' = 'compatible';
  private query = '';
  private saveOpen = false;
  private folderOpen = false;
  private renamingFolder: string | null = null;
  private deletingFolder: string | null = null;
  private renamingPresetId: string | null = null;
  private movingPresetId: string | null = null;
  private confirmDeletePresetId: string | null = null;
  private lastFocus: HTMLElement | null = null;
  private unsubscribe: () => void;

  constructor(deps: PresetBrowserDeps, host: HTMLElement = document.body) {
    ensureStyle();
    this.deps = deps;

    this.dlg = el('dialog', 'pb-dialog', undefined, { 'aria-label': 'Preset Library' });

    // Header
    const head = el('div', 'pb-head');
    this.layerBadge = el('span', 'pb-layer-badge', '—');
    const closeBtn = el('button', 'hw-btn sm', '×', { type: 'button', 'aria-label': 'Close Preset Library', title: 'Close (Esc)' });
    closeBtn.addEventListener('click', () => this.close());
    const headGrow = el('div', 'pb-head-grow');
    headGrow.append(closeBtn);
    head.append(el('span', 'pb-title', 'PRESET LIBRARY'), this.layerBadge, headGrow);

    // Search + filter + expand/collapse toolbar
    const toolbar = el('div', 'pb-toolbar');
    const searchWrap = el('div', 'pb-search-wrap');
    this.searchInput = el('input', 'hw-input', undefined, {
      type: 'text',
      placeholder: 'SEARCH PRESETS OR FOLDERS…',
      'aria-label': 'Search presets or folders',
    });
    this.searchClear = el('button', 'pb-search-clr', '×', { type: 'button', 'aria-label': 'Clear search', title: 'Clear search' });
    this.searchClear.hidden = true;
    this.searchInput.addEventListener('input', () => {
      this.query = this.searchInput.value;
      this.searchClear.hidden = !this.query;
      this.renderTree();
    });
    this.searchClear.addEventListener('click', () => {
      this.query = '';
      this.searchInput.value = '';
      this.searchClear.hidden = true;
      this.renderTree();
      this.searchInput.focus();
    });
    searchWrap.append(this.searchInput, this.searchClear);

    const filterSeg = el('div', 'seg-mini', undefined, { role: 'group', 'aria-label': 'Preset compatibility filter' });
    this.filterCompatBtn = el('button', '', 'COMPAT', { type: 'button', 'aria-pressed': 'true', title: 'Show presets compatible with the selected layer' });
    this.filterAllBtn = el('button', '', 'ALL', { type: 'button', 'aria-pressed': 'false', title: 'Show every melody, texture and beat preset' });
    this.filterCompatBtn.addEventListener('click', () => this.setFilter('compatible'));
    this.filterAllBtn.addEventListener('click', () => this.setFilter('all'));
    filterSeg.append(this.filterCompatBtn, this.filterAllBtn);

    const expandAllBtn = el('button', 'hw-btn sm', '▾ ALL', { type: 'button', title: 'Expand all folders' });
    expandAllBtn.addEventListener('click', () => this.deps.library.expandAll());
    const collapseAllBtn = el('button', 'hw-btn sm', '▸ ALL', { type: 'button', title: 'Collapse all folders' });
    collapseAllBtn.addEventListener('click', () => this.deps.library.collapseAll());
    toolbar.append(searchWrap, filterSeg, expandAllBtn, collapseAllBtn);

    // Action bar
    const actions = el('div', 'pb-actions');
    const saveToggleBtn = el('button', 'hw-btn sm on', '+ SAVE', { type: 'button', title: 'Save current layer sound to your library' });
    saveToggleBtn.addEventListener('click', () => this.toggleSavePanel(!this.saveOpen));
    this.uploadInput = el('input', '', undefined, {
      type: 'file',
      accept: '.json,application/json',
      multiple: '',
      hidden: '',
      'aria-label': 'Upload preset files',
    });
    this.uploadInput.addEventListener('change', () => {
      const files = this.uploadInput.files ? Array.from(this.uploadInput.files) : [];
      this.uploadInput.value = '';
      if (files.length) void this.handleUpload(files);
    });
    const uploadBtn = el('button', 'hw-btn sm', '↑ UPLOAD', { type: 'button', title: 'Upload one or more .json preset files or preset packs' });
    uploadBtn.addEventListener('click', () => this.uploadInput.click());
    const downloadBtn = el('button', 'hw-btn sm', '↓ DOWNLOAD', { type: 'button', title: 'Download the selected layer sound as a preset file' });
    downloadBtn.addEventListener('click', () => this.downloadCurrentLayer());
    const folderToggleBtn = el('button', 'hw-btn sm cyan-on', '+ FOLDER', { type: 'button', title: 'Create a new user preset folder' });
    folderToggleBtn.addEventListener('click', () => this.toggleFolderPanel(!this.folderOpen));
    actions.append(saveToggleBtn, uploadBtn, this.uploadInput, downloadBtn, folderToggleBtn);

    // Inline Save panel
    this.savePanel = el('form', 'pb-inline');
    this.savePanel.hidden = true;
    const saveRow = el('div', 'pb-inline-row');
    this.saveNameInput = el('input', 'hw-input', undefined, {
      type: 'text',
      maxlength: '80',
      placeholder: 'Preset name…',
      'aria-label': 'Preset name',
    });
    this.saveFolderSel = el('select', 'hw-input', undefined, { 'aria-label': 'Destination folder' });
    this.saveNewFolderInput = el('input', 'hw-input', undefined, {
      type: 'text',
      maxlength: '48',
      placeholder: 'New folder name…',
      'aria-label': 'New folder name',
    });
    this.saveNewFolderInput.hidden = true;
    this.saveSubmitBtn = el('button', 'hw-btn sm on', 'SAVE', { type: 'submit' });
    const saveCancelBtn = el('button', 'hw-btn sm', 'CANCEL', { type: 'button' });
    saveCancelBtn.addEventListener('click', () => this.toggleSavePanel(false));
    this.saveDupNote = el('div', 'pb-inline-note');
    this.saveDupNote.hidden = true;
    this.saveNameInput.addEventListener('input', () => this.refreshSaveDuplicateHint());
    this.saveFolderSel.addEventListener('change', () => {
      this.saveNewFolderInput.hidden = this.saveFolderSel.value !== '__new__';
      if (!this.saveNewFolderInput.hidden) this.saveNewFolderInput.focus();
      this.refreshSaveDuplicateHint();
    });
    this.saveNewFolderInput.addEventListener('input', () => this.refreshSaveDuplicateHint());
    this.savePanel.addEventListener('submit', (e) => {
      e.preventDefault();
      this.commitSave();
    });
    saveRow.append(
      el('span', 'pb-inline-lbl', 'SAVE AS'),
      this.saveNameInput,
      this.saveFolderSel,
      this.saveNewFolderInput,
      this.saveSubmitBtn,
      saveCancelBtn,
    );
    this.savePanel.append(saveRow, this.saveDupNote);

    // Inline New Folder panel
    this.folderPanel = el('form', 'pb-inline');
    this.folderPanel.hidden = true;
    const folderRow = el('div', 'pb-inline-row');
    this.folderNameInput = el('input', 'hw-input', undefined, {
      type: 'text',
      maxlength: '48',
      placeholder: 'Folder name (e.g. Vocal Leads, Basses)…',
      'aria-label': 'New folder name',
    });
    const folderCreateBtn = el('button', 'hw-btn sm cyan-on', 'CREATE', { type: 'submit' });
    const folderCancelBtn = el('button', 'hw-btn sm', 'CANCEL', { type: 'button' });
    folderCancelBtn.addEventListener('click', () => this.toggleFolderPanel(false));
    this.folderPanel.addEventListener('submit', (e) => {
      e.preventDefault();
      this.commitNewFolder();
    });
    folderRow.append(el('span', 'pb-inline-lbl', 'NEW FOLDER'), this.folderNameInput, folderCreateBtn, folderCancelBtn);
    this.folderPanel.append(folderRow);

    // Status bar
    this.statusBar = el('div', 'pb-status', '', { role: 'status', 'aria-live': 'polite' });
    this.statusBar.hidden = true;

    // Folder tree
    this.treeEl = el('div', 'pb-tree', undefined, { role: 'region', 'aria-label': 'Preset folders' });

    // Footer
    const foot = el('div', 'pb-foot');
    this.footSummary = el('span', '', '');
    foot.append(this.footSummary, el('span', '', 'SAVED IN LOCALSTORAGE · ESC CLOSES'));

    this.dlg.append(head, toolbar, actions, this.savePanel, this.folderPanel, this.statusBar, this.treeEl, foot);
    host.append(this.dlg);

    // Backdrop click closes dialog
    this.dlg.addEventListener('click', (e) => {
      if (e.target !== this.dlg) return;
      const r = this.dlg.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
        this.close();
      }
    });

    // Escape closes inline editors first, otherwise closes dialog cleanly
    this.dlg.addEventListener('cancel', (e) => {
      if (this.dismissInline()) {
        e.preventDefault();
        return;
      }
      this.restoreFocusAfterClose();
    });
    this.dlg.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.dismissInline()) {
        e.preventDefault();
        e.stopPropagation();
      }
    });

    this.unsubscribe = this.deps.library.subscribe(() => {
      if (this.isOpen) this.render();
    });
  }

  get isOpen(): boolean {
    return this.dlg.open || this.dlg.hasAttribute('open');
  }

  open(mode: 'browse' | 'save' = 'browse'): void {
    this.lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.clearInlineEdits();
    this.setNote('');
    if (!this.isOpen) {
      if (typeof this.dlg.showModal === 'function') this.dlg.showModal();
      else this.dlg.setAttribute('open', '');
    }
    this.render();
    if (mode === 'save') {
      this.toggleSavePanel(true);
    } else {
      this.toggleSavePanel(false);
      this.toggleFolderPanel(false);
      this.searchInput.focus();
    }
  }

  close(): void {
    this.clearInlineEdits();
    if (typeof this.dlg.close === 'function' && this.dlg.open) this.dlg.close();
    else this.dlg.removeAttribute('open');
    this.restoreFocusAfterClose();
  }

  destroy(): void {
    this.unsubscribe();
    this.close();
    this.dlg.remove();
  }

  render(): void {
    const l = this.deps.layer();
    if (l) {
      this.layerBadge.textContent = `${KIND_GLYPH[l.kind] ?? '●'} ${l.kind.toUpperCase()} · ${l.name}`;
    } else {
      this.layerBadge.textContent = 'NO LAYER';
    }
    this.filterCompatBtn.setAttribute('aria-pressed', String(this.filterMode === 'compatible'));
    this.filterCompatBtn.classList.toggle('on', this.filterMode === 'compatible');
    this.filterAllBtn.setAttribute('aria-pressed', String(this.filterMode === 'all'));
    this.filterAllBtn.classList.toggle('on', this.filterMode === 'all');
    this.populateSaveFolders();
    this.renderTree();
  }

  // ---- internal helpers ----

  private restoreFocusAfterClose(): void {
    const target = this.lastFocus;
    this.lastFocus = null;
    if (target && target.isConnected) {
      requestAnimationFrame(() => target.focus());
    }
  }

  private clearInlineEdits(): void {
    this.saveOpen = false;
    this.folderOpen = false;
    this.savePanel.hidden = true;
    this.folderPanel.hidden = true;
    this.renamingFolder = null;
    this.deletingFolder = null;
    this.renamingPresetId = null;
    this.movingPresetId = null;
    this.confirmDeletePresetId = null;
  }

  private dismissInline(): boolean {
    if (this.saveOpen) { this.toggleSavePanel(false); return true; }
    if (this.folderOpen) { this.toggleFolderPanel(false); return true; }
    if (this.renamingFolder || this.deletingFolder || this.renamingPresetId || this.movingPresetId || this.confirmDeletePresetId) {
      this.renamingFolder = null;
      this.deletingFolder = null;
      this.renamingPresetId = null;
      this.movingPresetId = null;
      this.confirmDeletePresetId = null;
      this.renderTree();
      return true;
    }
    return false;
  }

  private setFilter(mode: 'compatible' | 'all'): void {
    this.filterMode = mode;
    this.render();
  }

  private setNote(msg: string, isErr = false): void {
    this.statusBar.hidden = !msg;
    this.statusBar.textContent = isErr && msg && !msg.startsWith('!') ? `! ${msg}` : msg;
    this.statusBar.classList.toggle('is-err', isErr);
    if (msg) this.deps.onStatus?.(this.statusBar.textContent);
  }

  private toggleSavePanel(open: boolean): void {
    this.saveOpen = open;
    if (open) {
      this.folderOpen = false;
      this.folderPanel.hidden = true;
      const l = this.deps.layer();
      if (!l) {
        this.saveOpen = false;
        this.savePanel.hidden = true;
        this.setNote('Select a layer before saving a preset.', true);
        return;
      }
      const st = this.deps.editState(l);
      const match = this.deps.library.matchingPreset(l, st);
      this.populateSaveFolders(match?.source === 'user' ? match.folder : undefined);
      this.saveNameInput.value = match?.preset.name ?? l.name;
      this.saveNewFolderInput.value = '';
      this.saveNewFolderInput.hidden = this.saveFolderSel.value !== '__new__';
      this.savePanel.hidden = false;
      this.refreshSaveDuplicateHint();
      this.saveNameInput.focus();
      this.saveNameInput.select();
    } else {
      this.savePanel.hidden = true;
    }
  }

  private toggleFolderPanel(open: boolean): void {
    this.folderOpen = open;
    if (open) {
      this.saveOpen = false;
      this.savePanel.hidden = true;
      this.folderNameInput.value = '';
      this.folderPanel.hidden = false;
      this.folderNameInput.focus();
    } else {
      this.folderPanel.hidden = true;
    }
  }

  private populateSaveFolders(selected?: string): void {
    const prev = selected ?? this.saveFolderSel.value;
    const folders = this.deps.library.userFolders();
    this.saveFolderSel.replaceChildren(
      ...folders.map((f) => new Option(f, f)),
      new Option('+ New folder…', '__new__'),
    );
    if (prev && (prev === '__new__' || folders.includes(prev))) {
      this.saveFolderSel.value = prev;
    } else {
      this.saveFolderSel.value = DEFAULT_USER_FOLDER;
    }
  }

  private refreshSaveDuplicateHint(): void {
    const l = this.deps.layer();
    if (!l) return;
    const name = this.saveNameInput.value.trim();
    const folder = this.saveFolderSel.value === '__new__' ? this.saveNewFolderInput.value.trim() : this.saveFolderSel.value;
    const dup = name && folder ? this.deps.library.findUserDuplicate(name, folder, l.kind) : undefined;
    this.saveSubmitBtn.textContent = dup ? 'REPLACE' : 'SAVE';
    this.saveDupNote.hidden = !dup;
    if (dup) this.saveDupNote.textContent = `Replaces existing "${dup.preset.name}" in ${dup.folder}.`;
  }

  private commitSave(): void {
    const l = this.deps.layer();
    if (!l) { this.setNote('No layer selected.', true); return; }
    const name = this.saveNameInput.value.trim();
    if (!name) { this.setNote('Enter a preset name.', true); this.saveNameInput.focus(); return; }
    let folder = this.saveFolderSel.value;
    if (folder === '__new__') {
      const custom = this.saveNewFolderInput.value.trim();
      if (!custom) { this.setNote('Enter a name for the new folder.', true); this.saveNewFolderInput.focus(); return; }
      try {
        folder = this.deps.library.createFolder(custom);
      } catch (e) {
        this.setNote(e instanceof Error ? e.message : String(e), true);
        return;
      }
    }
    try {
      const st = this.deps.editState(l);
      const preset = presetFromLayer(l, st, name, folder);
      const saved = this.deps.library.savePreset(preset, folder);
      this.deps.library.setExpanded(saved.folder, true);
      this.toggleSavePanel(false);
      this.setNote(`Saved "${saved.preset.name}" in ${saved.folder}.`);
      this.render();
    } catch (e) {
      this.setNote(e instanceof Error ? e.message : String(e), true);
    }
  }

  private commitNewFolder(): void {
    const name = this.folderNameInput.value.trim();
    if (!name) { this.setNote('Enter a folder name.', true); this.folderNameInput.focus(); return; }
    try {
      const created = this.deps.library.createFolder(name);
      this.toggleFolderPanel(false);
      this.setNote(`Created folder "${created}".`);
      this.render();
    } catch (e) {
      this.setNote(e instanceof Error ? e.message : String(e), true);
    }
  }

  private downloadCurrentLayer(): void {
    const l = this.deps.layer();
    if (!l) { this.setNote('Select a layer first.', true); return; }
    const st = this.deps.editState(l);
    const match = this.deps.library.matchingPreset(l, st);
    const preset = presetFromLayer(
      l,
      st,
      match?.preset.name ?? l.name,
      match?.source === 'user' ? match.folder : undefined,
    );
    this.deps.onDownloadPreset(preset);
    this.setNote(`Downloaded "${preset.name}".`);
  }

  private async handleUpload(files: File[]): Promise<void> {
    const l = this.deps.layer();
    const allImported: PresetEntry[] = [];
    const allErrors: string[] = [];

    for (const file of files) {
      try {
        const text = await file.text();
        const res = this.deps.library.importFromText(text);
        allImported.push(...res.imported);
        for (const err of res.errors) allErrors.push(`${file.name}: ${err}`);
      } catch (e) {
        allErrors.push(`${file.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    if (allImported.length) {
      for (const entry of allImported) this.deps.library.setExpanded(entry.folder, true);
      const compat = l ? allImported.find((e) => (e.preset.kind === 'beat') === (l.kind === 'beat')) : undefined;
      if (compat) {
        this.deps.onLoadPreset(compat);
      }
      const folders = [...new Set(allImported.map((e) => e.folder))].join(', ');
      const loadedNote = compat ? ` Loaded "${compat.preset.name}".` : '';
      const errNote = allErrors.length ? ` (${allErrors.length} error${allErrors.length === 1 ? '' : 's'})` : '';
      this.setNote(
        `Uploaded ${allImported.length} preset${allImported.length === 1 ? '' : 's'} into ${folders}.${loadedNote}${errNote}`,
        allErrors.length > 0 && allImported.length === 0,
      );
    } else if (allErrors.length) {
      this.setNote(allErrors[0], true);
    }
    this.render();
  }

  private renderTree(): void {
    const l = this.deps.layer();
    const st = l ? this.deps.editState(l) : undefined;
    const searching = this.query.trim().length > 0;
    const groups = this.deps.library.groups({
      kind: this.filterMode === 'compatible' && l ? 'compatible' : undefined,
      layerKind: l?.kind,
      query: this.query,
    });

    const totalVisible = groups.reduce((acc, g) => acc + g.presets.length, 0);
    const totalAll = this.deps.library.allPresets().length;
    this.footSummary.textContent = `${totalVisible} SHOWN · ${totalAll} TOTAL · ${groups.length} FOLDER${groups.length === 1 ? '' : 'S'}`;

    if (!groups.length) {
      this.treeEl.replaceChildren(el('div', 'pb-empty', `No presets match "${this.query.trim()}".`));
      return;
    }

    const nodes = groups.map((g) => this.renderFolder(g, l, st, searching));
    this.treeEl.replaceChildren(...nodes);
  }

  private renderFolder(
    group: PresetFolderGroup,
    l: Layer | undefined,
    st: State | undefined,
    searching: boolean,
  ): HTMLElement {
    const open = searching || group.expanded;
    const box = el('section', `pb-folder${open ? ' is-open' : ''}`, undefined, { 'data-folder': group.name });

    const head = el('div', 'pb-folder-head');

    if (this.renamingFolder === group.name) {
      const form = el('form', 'pb-inline-edit');
      const input = el('input', 'hw-input', undefined, {
        type: 'text',
        maxlength: '48',
        value: group.name,
        'aria-label': `Rename folder ${group.name}`,
      });
      const ok = el('button', 'pb-mini', '✓', { type: 'submit', title: 'Save folder name' });
      const cancel = el('button', 'pb-mini', '×', { type: 'button', title: 'Cancel rename' });
      cancel.addEventListener('click', () => { this.renamingFolder = null; this.renderTree(); });
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        try {
          const next = this.deps.library.renameFolder(group.name, input.value);
          this.renamingFolder = null;
          this.setNote(`Renamed folder to "${next}".`);
        } catch (err) {
          this.setNote(err instanceof Error ? err.message : String(err), true);
        }
      });
      form.append(input, ok, cancel);
      head.append(form);
      queueMicrotask(() => { input.focus(); input.select(); });
    } else {
      const toggle = el('button', 'pb-folder-toggle', undefined, {
        type: 'button',
        'aria-expanded': String(open),
      });
      const badgeCls = group.source === 'demo' ? 'demo' : group.source === 'factory' ? 'factory' : 'user';
      const badgeTxt = group.source === 'demo' ? 'DEMO' : group.source === 'factory' ? 'FAC' : 'USR';
      toggle.append(
        el('span', 'pb-chev', open ? '▾' : '▸', { 'aria-hidden': 'true' }),
        el('span', `pb-badge ${badgeCls}`, badgeTxt),
        el('span', 'pb-folder-name', group.name),
        el('span', 'pb-count', `(${group.presets.length})`),
      );
      toggle.addEventListener('click', () => {
        this.deps.library.toggleExpanded(group.name);
      });

      const acts = el('div', 'pb-folder-acts');
      if (!group.builtin) {
        const dl = el('button', 'pb-mini', '↓', {
          type: 'button',
          title: `Download "${group.name}" folder as a preset pack`,
          'aria-label': `Download folder ${group.name}`,
        });
        dl.disabled = group.presets.length === 0 || !this.deps.onDownloadFolder;
        dl.addEventListener('click', () => {
          try {
            const text = this.deps.library.exportFolderText(group.name);
            this.deps.onDownloadFolder?.(group.name, text);
            this.setNote(`Downloaded folder "${group.name}".`);
          } catch (err) {
            this.setNote(err instanceof Error ? err.message : String(err), true);
          }
        });
        acts.append(dl);

        if (group.name !== DEFAULT_USER_FOLDER) {
          const ren = el('button', 'pb-mini', '✎', {
            type: 'button',
            title: `Rename folder "${group.name}"`,
            'aria-label': `Rename folder ${group.name}`,
          });
          ren.addEventListener('click', () => {
            this.deletingFolder = null;
            this.renamingFolder = group.name;
            this.renderTree();
          });
          const del = el('button', 'pb-mini danger', '×', {
            type: 'button',
            title: `Delete folder "${group.name}"`,
            'aria-label': `Delete folder ${group.name}`,
          });
          del.addEventListener('click', () => {
            if (group.presets.length === 0) {
              try {
                this.deps.library.deleteFolder(group.name);
                this.setNote(`Deleted empty folder "${group.name}".`);
              } catch (err) {
                this.setNote(err instanceof Error ? err.message : String(err), true);
              }
            } else {
              this.renamingFolder = null;
              this.deletingFolder = this.deletingFolder === group.name ? null : group.name;
              this.renderTree();
            }
          });
          acts.append(ren, del);
        }
      }
      head.append(toggle, acts);
    }

    box.append(head);

    // Inline delete folder confirmation bar
    if (this.deletingFolder === group.name) {
      const bar = el('div', 'pb-folder-confirm');
      const count = group.presets.length;
      bar.append(
        el('span', 'pb-folder-confirm-msg', `Delete "${group.name}"? Its ${count} preset${count === 1 ? '' : 's'} will move to ${DEFAULT_USER_FOLDER}.`),
      );
      const go = el('button', 'pb-mini confirm', 'DELETE FOLDER', { type: 'button' });
      go.addEventListener('click', () => {
        try {
          const res = this.deps.library.deleteFolder(group.name, false);
          this.deletingFolder = null;
          this.setNote(`Deleted "${group.name}" (${res.moved} moved to ${DEFAULT_USER_FOLDER}).`);
        } catch (err) {
          this.setNote(err instanceof Error ? err.message : String(err), true);
        }
      });
      const cancel = el('button', 'pb-mini', 'CANCEL', { type: 'button' });
      cancel.addEventListener('click', () => { this.deletingFolder = null; this.renderTree(); });
      bar.append(go, cancel);
      box.append(bar);
    }

    if (open) {
      const list = el('div', 'pb-list', undefined, { role: 'list', 'aria-label': `${group.name} presets` });
      if (!group.presets.length) {
        const msg = this.filterMode === 'compatible' && l
          ? `No ${l.kind === 'beat' ? 'beat kit' : 'melody/texture'} presets in ${group.name}.`
          : `No presets in ${group.name} yet.`;
        list.append(el('div', 'pb-empty', msg));
      } else {
        for (const entry of group.presets) {
          list.append(this.renderPresetRow(entry, l, st));
        }
      }
      box.append(list);
    }

    return box;
  }

  private renderPresetRow(entry: PresetEntry, l: Layer | undefined, st: State | undefined): HTMLElement {
    const compat = !l || (entry.preset.kind === 'beat') === (l.kind === 'beat');
    const active = !!l && !!st && compat && presetMatches(l, st, entry.preset);

    const row = el('div', `pb-item${active ? ' is-active' : ''}${compat ? '' : ' is-incompat'}`, undefined, {
      role: 'listitem',
      'data-preset-id': entry.id,
    });

    if (this.renamingPresetId === entry.id) {
      const form = el('form', 'pb-inline-edit');
      const input = el('input', 'hw-input', undefined, {
        type: 'text',
        maxlength: '80',
        value: entry.preset.name,
        'aria-label': `Rename preset ${entry.preset.name}`,
      });
      const ok = el('button', 'pb-mini', '✓', { type: 'submit', title: 'Save preset name' });
      const cancel = el('button', 'pb-mini', '×', { type: 'button', title: 'Cancel rename' });
      cancel.addEventListener('click', () => { this.renamingPresetId = null; this.renderTree(); });
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        try {
          const updated = this.deps.library.renamePreset(entry.id, input.value);
          this.renamingPresetId = null;
          if (updated) this.setNote(`Renamed preset to "${updated.preset.name}".`);
        } catch (err) {
          this.setNote(err instanceof Error ? err.message : String(err), true);
        }
      });
      form.append(input, ok, cancel);
      row.append(form);
      queueMicrotask(() => { input.focus(); input.select(); });
      return row;
    }

    const loadBtn = el('button', 'pb-load', undefined, {
      type: 'button',
      title: compat
        ? `Load "${entry.preset.name}" onto ${l?.name ?? 'layer'}`
        : `${entry.preset.kind === 'beat' ? 'Beat kit' : 'Melody/texture preset'} — select a ${entry.preset.kind === 'beat' ? 'beat' : 'melody or texture'} layer to load`,
    });
    if (!compat) loadBtn.setAttribute('aria-disabled', 'true');
    loadBtn.append(
      el('span', 'pb-dot', active ? '◆' : compat ? '◇' : '⊘', { 'aria-hidden': 'true' }),
      el('span', 'pb-pname', entry.preset.name),
      el('span', `pb-kind${entry.preset.kind === 'beat' ? ' kit' : ''}`, KIND_TAG[entry.preset.kind] ?? entry.preset.kind.toUpperCase()),
    );
    loadBtn.addEventListener('click', () => {
      if (!compat) {
        this.setNote(
          `"${entry.preset.name}" is ${entry.preset.kind === 'beat' ? 'a beat kit — pick a beat layer first.' : 'for a melody or texture layer.'}`,
          true,
        );
        return;
      }
      if (this.deps.onLoadPreset(entry)) {
        this.setNote(`Loaded "${entry.preset.name}" (${entry.folder}).`);
        this.renderTree();
      }
    });

    const acts = el('div', 'pb-item-acts');
    const dl = el('button', 'pb-mini', '↓', {
      type: 'button',
      title: `Download "${entry.preset.name}"`,
      'aria-label': `Download ${entry.preset.name}`,
    });
    dl.addEventListener('click', () => {
      this.deps.onDownloadPreset(entry.preset);
      this.setNote(`Downloaded "${entry.preset.name}".`);
    });
    acts.append(dl);

    if (entry.source === 'user') {
      const ren = el('button', 'pb-mini', '✎', {
        type: 'button',
        title: `Rename "${entry.preset.name}"`,
        'aria-label': `Rename ${entry.preset.name}`,
      });
      ren.addEventListener('click', () => {
        this.movingPresetId = null;
        this.confirmDeletePresetId = null;
        this.renamingPresetId = entry.id;
        this.renderTree();
      });
      acts.append(ren);

      if (this.movingPresetId === entry.id) {
        const sel = el('select', 'pb-move-sel', undefined, { 'aria-label': `Move ${entry.preset.name} to folder` });
        for (const f of this.deps.library.userFolders()) {
          const opt = new Option(f, f);
          if (f === entry.folder) opt.selected = true;
          sel.append(opt);
        }
        sel.addEventListener('change', () => {
          const target = sel.value;
          this.movingPresetId = null;
          if (target !== entry.folder) {
            try {
              this.deps.library.movePreset(entry.id, target);
              this.deps.library.setExpanded(target, true);
              this.setNote(`Moved "${entry.preset.name}" to ${target}.`);
            } catch (err) {
              this.setNote(err instanceof Error ? err.message : String(err), true);
            }
          } else {
            this.renderTree();
          }
        });
        sel.addEventListener('blur', () => {
          if (this.movingPresetId === entry.id) {
            this.movingPresetId = null;
            this.renderTree();
          }
        });
        acts.append(sel);
        queueMicrotask(() => sel.focus());
      } else {
        const move = el('button', 'pb-mini', '↪', {
          type: 'button',
          title: `Move "${entry.preset.name}" to another folder`,
          'aria-label': `Move ${entry.preset.name}`,
        });
        move.disabled = this.deps.library.userFolders().length < 2;
        move.addEventListener('click', () => {
          this.renamingPresetId = null;
          this.confirmDeletePresetId = null;
          this.movingPresetId = entry.id;
          this.renderTree();
        });
        acts.append(move);
      }

      const confirming = this.confirmDeletePresetId === entry.id;
      const del = el('button', `pb-mini danger${confirming ? ' confirm' : ''}`, confirming ? 'DEL?' : '×', {
        type: 'button',
        title: confirming ? `Click again to delete "${entry.preset.name}"` : `Delete "${entry.preset.name}"`,
        'aria-label': confirming ? `Confirm delete ${entry.preset.name}` : `Delete ${entry.preset.name}`,
      });
      del.addEventListener('click', () => {
        if (!confirming) {
          this.confirmDeletePresetId = entry.id;
          this.renderTree();
          return;
        }
        this.confirmDeletePresetId = null;
        if (this.deps.library.deletePreset(entry.id)) {
          this.setNote(`Deleted "${entry.preset.name}".`);
        }
      });
      acts.append(del);
    }

    row.append(loadBtn, acts);
    return row;
  }
}
