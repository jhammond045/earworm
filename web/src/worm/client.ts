// The Worm's model client (docs/ui-v2/04-the-worm-agent.md §1.3, §4): a direct browser client for
// any OpenAI-compatible chat-completions endpoint (OpenAI itself, or a user-run local proxy that
// holds the key outside the browser), streaming over SSE, running the multi-round tool loop
// against a WormSession's stage, and finishing the turn by mode:
//   ask    -> nothing staged, nothing committed;
//   design -> a StagedPlan for ▶ HEAR / A/B / ✓ APPLY;
//   direct -> the plan committed as ONE undo step, with a revision-pinned ChangeReceipt.
//
// Key hygiene: the API key lives in memory by default; `persistKey` opts in to localStorage. A key
// is bound to the endpoint it was entered for: changing the base URL clears it unless a key is
// given in the same update, and a request never forwards a key to another endpoint. The key is
// never logged, never put in the model context, and never part of a project or preset, and it never
// goes over plain http:// to another machine (https://, or http:// to localhost only).

import type { Store } from '../project/store';
import type { PresetFile } from '../presets/presets';
import { buildSystemPrompt, serializeSynthContext } from './context';
import { WormConflictError, WormSession, summarizeOps, toolsForMode } from './tools';
import { DEFAULT_MAX_TOOL_ROUNDS, MAX_TOOL_ROUNDS_CAP, OPENAI_BASE_URL, defaultWormSettings } from './types';
import type { SessionHook, WormMessage, WormMode, WormSettings, WormStreamCallbacks, WormToolCall, WormTurnResult, WormUiState } from './types';

export const SETTINGS_KEY = 'earworm.worm.settings';

export type WormErrorKind = 'no_key' | 'key_endpoint' | 'auth' | 'rate_limit' | 'network' | 'http' | 'bad_response' | 'aborted';

export class WormError extends Error {
  constructor(readonly kind: WormErrorKind, message: string, readonly status?: number) {
    super(message);
    this.name = 'WormError';
  }
}

/** A base URL without trailing slashes, so equal endpoints compare equal. */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

const isDefaultEndpoint = (url: string) => normalizeBaseUrl(url) === OPENAI_BASE_URL;

/** May an API key travel to `url`? Over https:// anywhere, and over plain http:// only to this
 *  machine (localhost, 127.x.x.x, [::1]), where nothing on the network can read it. */
export function isKeySafeUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(normalizeBaseUrl(url));
  } catch {
    return false;
  }
  if (u.protocol === 'https:') return true;
  if (u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(host) || host === '[::1]';
}

/** Why a key will not be sent to `url` (plain http:// to another machine), or null when it may be. */
export function insecureKeyReason(url: string): string | null {
  if (isKeySafeUrl(url)) return null;
  return `The API key is not sent to ${normalizeBaseUrl(url)}: plain http:// to another machine would expose it on the network. Use https://, or a proxy on this machine (http://localhost), or clear the key to use the endpoint without one.`;
}

interface Stored extends Partial<WormSettings> { keyEndpoint?: string }

type KeyStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): KeyStore | null {
  try {
    const ls = (globalThis as { localStorage?: KeyStore }).localStorage;
    return ls ?? null;
  } catch {
    return null;
  }
}

export interface WormClientOptions {
  settings?: Partial<WormSettings>;
  /** Injected for tests or a proxy wrapper; default globalThis.fetch. */
  fetch?: typeof fetch;
  /** Where opted-in settings persist; default localStorage, null for none. */
  storage?: KeyStore | null;
}

export interface WormTurnOptions {
  store: Store;
  mode: WormMode;
  ui: WormUiState;
  prompt: string;
  /** Earlier messages of this conversation (no system message). */
  history?: WormMessage[];
  hook?: SessionHook;
  userPresets?: () => PresetFile[];
  callbacks?: WormStreamCallbacks;
  signal?: AbortSignal;
  /** Continue on an existing session (e.g. a DESIGN plan the user is refining). */
  session?: WormSession;
}

interface Reply { content: string; toolCalls: WormToolCall[]; finish: string | null }

export class WormClient {
  private s: WormSettings;
  /** The endpoint the current key was entered for. */
  private keyEndpoint: string | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly storage: KeyStore | null;
  private controller: AbortController | null = null;

  constructor(opts: WormClientOptions = {}) {
    this.storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this.fetchFn = opts.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
    this.s = defaultWormSettings();
    this.load();
    if (opts.settings) this.update(opts.settings);
  }

  /** A copy of the settings. The key is included: callers must never log or export it. */
  get settings(): WormSettings { return { ...this.s }; }
  get hasKey(): boolean { return this.s.apiKey !== ''; }
  /** Whether a turn can be sent: a key for OpenAI, or any non-default endpoint (a local proxy). */
  get ready(): boolean { return this.hasKey || !isDefaultEndpoint(this.s.baseUrl); }
  get busy(): boolean { return this.controller !== null; }

  /** Change settings. Changing the base URL clears the key unless a key comes in the same update:
   *  a key entered for one endpoint is never forwarded to another. */
  update(patch: Partial<WormSettings>): void {
    const next: WormSettings = { ...this.s, ...patch };
    next.baseUrl = normalizeBaseUrl(next.baseUrl || OPENAI_BASE_URL);
    next.model = (next.model || '').trim() || defaultWormSettings().model;
    const rounds = Number(next.maxToolRounds);
    next.maxToolRounds = Number.isFinite(rounds) ? Math.min(MAX_TOOL_ROUNDS_CAP, Math.max(1, Math.round(rounds))) : DEFAULT_MAX_TOOL_ROUNDS;
    next.persistKey = next.persistKey === true;
    next.autoAudition = next.autoAudition === true;
    next.apiKey = typeof next.apiKey === 'string' ? next.apiKey.trim() : '';
    const urlChanged = next.baseUrl !== this.s.baseUrl;
    if (patch.apiKey !== undefined) {
      this.keyEndpoint = next.apiKey ? next.baseUrl : null;
    } else if (urlChanged && next.apiKey) {
      next.apiKey = '';
      this.keyEndpoint = null;
    }
    this.s = next;
    this.save();
  }

  clearKey(): void {
    this.s = { ...this.s, apiKey: '' };
    this.keyEndpoint = null;
    this.save();
  }

  /** Stop the running turn. Nothing is committed. */
  abort(): void { this.controller?.abort(); }

  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(SETTINGS_KEY);
      if (!raw) return;
      const o = JSON.parse(raw) as Stored;
      const base = defaultWormSettings();
      this.s = {
        ...base,
        baseUrl: typeof o.baseUrl === 'string' && o.baseUrl ? normalizeBaseUrl(o.baseUrl) : base.baseUrl,
        model: typeof o.model === 'string' && o.model ? o.model : base.model,
        autoAudition: o.autoAudition === true,
        maxToolRounds: typeof o.maxToolRounds === 'number' ? Math.min(MAX_TOOL_ROUNDS_CAP, Math.max(1, Math.round(o.maxToolRounds))) : base.maxToolRounds,
        persistKey: o.persistKey === true,
        apiKey: '',
      };
      // A persisted key comes back only for the endpoint it was entered for.
      if (o.persistKey === true && typeof o.apiKey === 'string' && o.apiKey && o.keyEndpoint && normalizeBaseUrl(o.keyEndpoint) === this.s.baseUrl) {
        this.s.apiKey = o.apiKey;
        this.keyEndpoint = this.s.baseUrl;
      }
    } catch {
      // A broken entry is ignored; the defaults stand.
    }
  }

  private save(): void {
    if (!this.storage) return;
    try {
      const { apiKey, ...rest } = this.s;
      const stored: Stored = { ...rest };
      if (this.s.persistKey && apiKey && this.keyEndpoint) {
        stored.apiKey = apiKey;
        stored.keyEndpoint = this.keyEndpoint;
      }
      this.storage.setItem(SETTINGS_KEY, JSON.stringify(stored));
    } catch {
      // Storage may be full or blocked; settings stay in memory.
    }
  }

  /** The headers for a request, refusing to send a key to an endpoint it was not entered for. */
  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
    if (this.s.apiKey) {
      if (this.keyEndpoint !== this.s.baseUrl) throw new WormError('key_endpoint', `The saved API key was entered for another endpoint. Re-enter a key for ${this.s.baseUrl} (keys are never forwarded to a changed base URL).`);
      const insecure = insecureKeyReason(this.s.baseUrl);
      if (insecure) throw new WormError('key_endpoint', insecure);
      h.Authorization = `Bearer ${this.s.apiKey}`;
    } else if (isDefaultEndpoint(this.s.baseUrl)) {
      throw new WormError('no_key', 'Enter an OpenAI API key (KEY / PROXY) or point The Worm at a local proxy. Offline manual search works without one.');
    }
    return h;
  }

  /** One streamed chat-completions request. */
  private async request(messages: WormMessage[], tools: unknown[], signal: AbortSignal, cb: WormStreamCallbacks): Promise<Reply> {
    const url = `${this.s.baseUrl}/chat/completions`;
    const body = JSON.stringify({ model: this.s.model, messages, stream: true, ...(tools.length ? { tools, tool_choice: 'auto', parallel_tool_calls: true } : {}) });
    let res: Response;
    try {
      res = await this.fetchFn(url, { method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', headers: this.headers(), body, signal });
    } catch (e) {
      if (e instanceof WormError) throw e;
      if (isAbort(e, signal)) throw new WormError('aborted', 'Stopped.');
      throw new WormError('network', `Could not reach ${this.s.baseUrl}: the network is down, or the endpoint does not allow browser requests (CORS). A local proxy with CORS enabled works around it.`);
    }
    if (!res.ok) throw await httpError(res);
    if (!res.body) throw new WormError('bad_response', 'The endpoint sent no response body.');
    return readStream(res.body, signal, cb);
  }

  /** One user turn: the tool loop, then the mode's ending. */
  async runTurn(o: WormTurnOptions): Promise<WormTurnResult> {
    if (this.controller) throw new WormError('http', 'The Worm is already working on a request; stop it first.');
    const controller = new AbortController();
    this.controller = controller;
    const onOuterAbort = () => controller.abort();
    if (o.signal) {
      if (o.signal.aborted) controller.abort();
      else o.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const cb = o.callbacks ?? {};
    const session = o.session ?? new WormSession(o.store, { mode: o.mode, ui: o.ui, hook: o.hook, userPresets: o.userPresets });
    session.mode = o.mode;
    const convo: WormMessage[] = [...(o.history ?? []).filter((m) => m.role !== 'system'), { role: 'user', content: o.prompt }];
    const tools = toolsForMode(o.mode);
    const max = this.s.maxToolRounds;
    let rounds = 0;
    let text = '';
    let stopped: WormTurnResult['stopped'] = 'done';
    let error: string | undefined;
    try {
      for (;;) {
        rounds++;
        cb.onRound?.(rounds);
        // Fresh context each round: the model sees its own staged changes.
        const system: WormMessage = { role: 'system', content: buildSystemPrompt(o.mode, serializeSynthContext(session.doc, session.ui)) };
        const capped = rounds > max;
        const reply = await this.request([system, ...convo], capped ? [] : tools, controller.signal, cb);
        text = reply.content;
        if (!reply.toolCalls.length || capped) {
          convo.push({ role: 'assistant', content: reply.content });
          if (capped) stopped = 'max_rounds';
          break;
        }
        convo.push({ role: 'assistant', content: reply.content || null, tool_calls: reply.toolCalls });
        for (const call of reply.toolCalls) {
          if (controller.signal.aborted) throw new WormError('aborted', 'Stopped.');
          let args: unknown = call.function.arguments;
          try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* executeToolCall reports it */ }
          cb.onToolCall?.(call.function.name, args);
          const result = session.execute(call.function.name, args);
          cb.onToolResult?.(call.function.name, result);
          convo.push({ role: 'tool', tool_call_id: call.id, content: result.content });
        }
      }
    } catch (e) {
      if (e instanceof WormError && e.kind === 'aborted') stopped = 'aborted';
      else if (isAbort(e, controller.signal)) stopped = 'aborted';
      else {
        this.release(o.signal, onOuterAbort);
        throw e;
      }
    }
    this.release(o.signal, onOuterAbort);

    let plan: WormTurnResult['plan'] = null;
    let receipt: WormTurnResult['receipt'] = null;
    if (o.mode !== 'ask' && session.hasChanges) {
      plan = session.plan(firstLine(text) || summarizeOps(session.stage.ops));
      if (o.mode === 'design' && plan) cb.onPlan?.(plan);
      if (o.mode === 'direct' && stopped !== 'aborted') {
        try {
          receipt = session.commit(`The Worm: ${plan!.summary}`.slice(0, 120));
          cb.onReceipt?.(receipt);
        } catch (e) {
          error = e instanceof WormConflictError ? e.message : `Could not apply the plan: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
    }
    if (stopped === 'max_rounds' && !error) error = `Stopped after ${max} tool rounds.`;
    return { text, messages: convo, plan, receipt, rounds, stopped, ...(error ? { error } : {}) };
  }

  private release(outer: AbortSignal | undefined, fn: () => void): void {
    outer?.removeEventListener('abort', fn);
    this.controller = null;
  }
}

const firstLine = (s: string) => s.split('\n').map((x) => x.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean)?.slice(0, 90) ?? '';

function isAbort(e: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (typeof e === 'object' && e !== null && (e as { name?: string }).name === 'AbortError');
}

async function httpError(res: Response): Promise<WormError> {
  let detail = '';
  try {
    const j = (await res.json()) as { error?: { message?: string } | string };
    detail = typeof j.error === 'string' ? j.error : j.error?.message ?? '';
  } catch {
    // Not JSON.
  }
  detail = detail.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-…').slice(0, 300);
  if (res.status === 401 || res.status === 403) return new WormError('auth', `The endpoint rejected the API key (${res.status}). Check the key under KEY / PROXY.${detail ? ` ${detail}` : ''}`, res.status);
  if (res.status === 429) return new WormError('rate_limit', `Rate limit or quota reached (429). Wait a moment or check your plan.${detail ? ` ${detail}` : ''}`, res.status);
  if (res.status === 404) return new WormError('http', `Not found (404): check the base URL and the model name.${detail ? ` ${detail}` : ''}`, res.status);
  return new WormError('http', `The endpoint answered ${res.status}.${detail ? ` ${detail}` : ''}`, res.status);
}

interface Delta {
  content?: string | null;
  tool_calls?: { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }[];
}

/** Read an SSE chat-completions stream into one reply, streaming text to `onText`. */
export async function readStream(body: ReadableStream<Uint8Array>, signal: AbortSignal, cb: WormStreamCallbacks = {}): Promise<Reply> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let finish: string | null = null;
  const calls: { id: string; name: string; args: string }[] = [];
  const onLine = (line: string): boolean => {
    if (!line.startsWith('data:')) return false;
    const data = line.slice(5).trim();
    if (data === '[DONE]') return true;
    if (!data) return false;
    let j: { choices?: { delta?: Delta; finish_reason?: string | null }[]; error?: { message?: string } };
    try { j = JSON.parse(data); } catch { return false; }
    if (j.error) throw new WormError('bad_response', `The endpoint reported an error: ${j.error.message ?? 'unknown'}`);
    const ch = j.choices?.[0];
    if (!ch) return false;
    if (ch.finish_reason) finish = ch.finish_reason;
    const dl = ch.delta;
    if (dl?.content) {
      content += dl.content;
      cb.onText?.(dl.content);
    }
    for (const tc of dl?.tool_calls ?? []) {
      const i = tc.index ?? calls.length;
      const c = calls[i] ?? (calls[i] = { id: '', name: '', args: '' });
      if (tc.id) c.id = tc.id;
      if (tc.function?.name) c.name += tc.function.name;
      if (tc.function?.arguments) c.args += tc.function.arguments;
    }
    return false;
  };
  try {
    for (;;) {
      if (signal.aborted) throw new WormError('aborted', 'Stopped.');
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (isAbort(e, signal)) throw new WormError('aborted', 'Stopped.');
        throw new WormError('network', 'The connection dropped while the reply was streaming.');
      }
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      let nl: number;
      let done = false;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (onLine(line)) { done = true; break; }
      }
      if (done) break;
    }
    if (buf.trim()) onLine(buf.trim());
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const toolCalls: WormToolCall[] = calls.filter((c) => c && c.name).map((c, i) => ({
    id: c.id || `call_${i}`, type: 'function', function: { name: c.name, arguments: c.args || '{}' },
  }));
  return { content, toolCalls, finish };
}
