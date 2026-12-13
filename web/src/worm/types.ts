// The Worm (docs/ui-v2/04-the-worm-agent.md): shared types for the agent's staged transactions,
// settings, chat messages and the session hooks the UI provides. No DOM and no network in here.

import type { CommandName } from '../project/commands';
import type { Project } from '../project/types';

/** ASK reads and explains; DESIGN stages edits for HEAR / A/B / APPLY; DIRECT commits them at once. */
export type WormMode = 'ask' | 'design' | 'direct';
export const WORM_MODES: readonly WormMode[] = ['ask', 'design', 'direct'];

export interface WormSettings {
  /** Kept in memory only unless `persistKey` is on. Never put in project files, presets or logs. */
  apiKey: string;
  /** Opt-in: keep the key in localStorage across reloads. */
  persistKey: boolean;
  /** OpenAI-compatible endpoint root, e.g. https://api.openai.com/v1 or a local proxy. */
  baseUrl: string;
  model: string;
  /** Play a short preview through the session hook after a staged sound change. */
  autoAudition: boolean;
  /** Most model requests that may call tools in one user turn. */
  maxToolRounds: number;
}

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_MODEL = 'gpt-4.1';
export const DEFAULT_MAX_TOOL_ROUNDS = 8;
export const MAX_TOOL_ROUNDS_CAP = 24;

export const defaultWormSettings = (): WormSettings => ({
  apiKey: '', persistKey: false, baseUrl: OPENAI_BASE_URL, model: DEFAULT_MODEL, autoAudition: false, maxToolRounds: DEFAULT_MAX_TOOL_ROUNDS,
});

/** One command the Worm staged: replayed in order by commitStage inside one store.batch. */
export interface StagedOp {
  cmd: CommandName;
  args: unknown;
  /** One plain line for the change receipt. */
  summary: string;
  /** Ids the command made while staging (newId), handed back in the same order when it is replayed
   *  so later staged ops that name them still find them. */
  ids?: string[];
}

/** A staged transaction ready for HEAR / A/B / APPLY. `workingDoc` is what the project becomes. */
export interface StagedPlan {
  baseDoc: Project;
  workingDoc: Project;
  /** Undo depth of the store when the stage began. */
  baseHistoryLen: number;
  ops: StagedOp[];
  summary: string;
  /** Voices the selected layer may sound at once, before and after the plan. */
  voiceDelta: { before: number; after: number };
}

/** What a committed plan did, pinned to the undo group it made. */
export interface ChangeReceipt {
  id: string;
  summary: string;
  lines: string[];
  /** Undo depth right after the commit: the receipt's group is on top while it still equals this. */
  historyIndex: number;
  undone: boolean;
  timestamp: number;
}

/** A note to preview through the live host: cents above C0, times in ms from now. */
export interface AuditionNote { cents: number; startMs: number; durMs: number; vel: number }

export interface AuditionRequest {
  layerId: string;
  notes: AuditionNote[];
  /** True when the Worm has staged, uncommitted changes: the UI may preview `plan.workingDoc`. */
  staged: boolean;
}

/** A control the Worm points at for teaching (`⌖ SHOW ME`). */
export interface HighlightTarget {
  layerId?: string;
  /** A value key (`filter1.cutoff`), a macro (`macro2`), a module id (`osc1`), or a route (`route.r3`). */
  key?: string;
  /** A named UI control (`play`, `capture`, `listen`, `worm`, ...). */
  control?: string;
}

export type WormSide = 'main' | 'patch' | 'perform' | 'main+patch' | 'main+perform' | 'patch+perform';
export const WORM_SIDES: readonly WormSide[] = ['main', 'patch', 'perform', 'main+patch', 'main+perform', 'patch+perform'];

/** Real-time session actions that are not document edits: they never enter the undo stack. Every
 *  callback is optional; a tool whose hook is missing tells the model so. */
export interface SessionHook {
  auditionNotes?(req: AuditionRequest): void;
  playTransport?(sectionId?: string): void;
  stopTransport?(): void;
  toggleListen?(layerId: string, on?: boolean): void;
  highlightControl?(target: HighlightTarget, label?: string): void;
  switchSide?(side: WormSide): void;
  selectLayer?(layerId: string): void;
  selectSection?(sectionId: string): void;
  selectState?(layerId: string, stateId: string): void;
}

/** What the UI is showing: the Worm's default targets and part of its live context. */
export interface WormUiState {
  sectionId: string;
  layerId: string;
  editStateId: string;
  activeSides: string[];
  listening: boolean;
  armed: boolean;
}

// ---- OpenAI chat-completions messages

export interface WormToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }

export type WormMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: WormToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/** One tool's outcome. `content` is what the model reads. */
export interface ToolResult {
  ok: boolean;
  content: string;
  /** Receipt lines for write tools that staged something. */
  lines?: string[];
  /** The tool was a write tool (whether or not it was allowed). */
  write?: boolean;
}

export interface WormStreamCallbacks {
  /** Each streamed piece of the assistant's reply. */
  onText?(delta: string): void;
  /** A model request starts (1-based). */
  onRound?(round: number): void;
  onToolCall?(name: string, args: unknown): void;
  onToolResult?(name: string, result: ToolResult): void;
  /** DESIGN: the staged plan is ready. */
  onPlan?(plan: StagedPlan): void;
  /** DIRECT: the plan was committed. */
  onReceipt?(receipt: ChangeReceipt): void;
}

export type WormStop = 'done' | 'max_rounds' | 'aborted' | 'error';

export interface WormTurnResult {
  /** The assistant's final reply text. */
  text: string;
  /** The conversation to send next time (no system message). */
  messages: WormMessage[];
  plan: StagedPlan | null;
  receipt: ChangeReceipt | null;
  rounds: number;
  stopped: WormStop;
  /** Why the turn could not finish or commit (a conflict, an error from the endpoint). */
  error?: string;
}
