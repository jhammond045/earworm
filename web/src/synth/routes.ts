// Routes in the document (docs/synth.md "Modulation"): where a new route goes, the range and amount
// it starts with, and the rules the engine also checks (so an edit is refused with a plain message
// before the engine refuses the patch).
//
// A route whose source is one per layer (macros, wheel, bend, pressure, layer LFOs, the layer's
// sung features) is a layer route (patch.routes) and may target any value of the layer, written as
// its full key (`k2.filter1.cutoff` on a beat layer). Any other route belongs to one voice patch and
// targets that patch's values by their local key (`filter1.cutoff`).

import { ALL_DESCS, DESC_ID, SCALABLE } from '../gen/modules';
import { isBipolarSource, isLayerSource, layoutOf, moduleKeys, type Layout, type Patch, type Route } from './patch';
import { toNorm } from './values';

export type RouteFields = Partial<Omit<Route, 'id'>>;

/** Where a route lives: a voice patch index, or 'layer'. */
export type Scope = number | 'layer';

/** Fields a route may change without a structure change in the engine (its shaper). */
export const SHAPER_FIELDS = ['inLo', 'inHi', 'bend', 'points', 'riseMs', 'fallMs', 'latch', 'polarity', 'mode', 'group', 'via', 'unit'] as const;

const C3 = 3600;
const C5 = 6000;

/** The part of a source's range a new route uses: notes C3 to C5 for pitch, the hit fields in their
 *  own units, 0..1 for the rest. */
export function defaultRange(source: string): [number, number] {
  if (/(^|\.)pitch$/.test(source)) return [C3, C5];
  if (/\.voicing$/.test(source)) return [0, 2];
  if (source === 'note.attack') return [0.001, 0.2];
  if (source === 'note.bend') return [-12, 12];
  if (source === 'note.hold') return [Math.fround(Math.log2(0.05)), Math.fround(Math.log2(0.8))];
  return [0, 1];
}

/** Starting amount (real units, -1..1) of a new route into `target`. */
export function defaultAmount(target: string): number {
  return target === 'pitch' ? 2 / 48 : 0.5;
}

/** A new route with the usual shaper: a straight line over the source's range, no smoothing. A
 *  bipolar source (an LFO, the bend) moves both ways. */
export function makeRoute(id: string, source: string, target: string, more: RouteFields = {}, mods: Patch['voices'][number]['mods'] = []): Route {
  const [inLo, inHi] = defaultRange(source);
  return {
    id, source, target, mode: 'add', polarity: isBipolarSource(source, mods) ? 'both' : 'up',
    inLo, inHi, bend: 0, points: null, riseMs: 0, fallMs: 0, latch: false, via: null, group: null, ...more,
  };
}

/** Kit prefix of a voice patch's keys (beat layers). */
export const kitPrefix = (patch: Patch, vp: number): string => (patch.voices.length > 1 ? `k${vp + 1}.` : '');

/** The scope a source's route lives in. A per-voice source needs the voice patch it reads. */
export function scopeOf(source: string, vp: number): Scope {
  return isLayerSource(source) ? 'layer' : vp;
}

/** Every route of a patch with its scope. */
export function allRoutes(patch: Patch): { route: Route; scope: Scope }[] {
  return [
    ...patch.voices.flatMap((v, k) => v.routes.map((route) => ({ route, scope: k as Scope }))),
    ...patch.routes.map((route) => ({ route, scope: 'layer' as Scope })),
  ];
}

/** Route `id` of `scope`. Ids are unique within a scope (each kit slot's voice patch has its own). */
export function findRoute(patch: Patch, scope: Scope, id: string): Route | null {
  const list = scope === 'layer' ? patch.routes : patch.voices[scope]?.routes ?? [];
  return list.find((x) => x.id === id) ?? null;
}

/** The full key of a route's target value (null for pitch), and its value key when it is a band shape or octave move. */
export function targetKey(patch: Patch, r: Route, scope: Scope): string | null {
  if (r.target === 'pitch') return null;
  const t = r.target.replace(/^(bands|oct):/, '');
  const local = r.target.startsWith('bands:') ? `${t}.0` : t;
  return scope === 'layer' ? local : kitPrefix(patch, scope) + local;
}

/** Routes whose target is the value `key` (a full key), for the knob badges and rings. */
export function routesInto(patch: Patch, key: string): { route: Route; scope: Scope }[] {
  return allRoutes(patch).filter(({ route, scope }) => {
    if (route.target.startsWith('k*.')) return patch.voices.some((_, k) => kitPrefix(patch, k) + route.target.slice(3) === key);
    if (route.target.startsWith('bands:')) {
      const base = (scope === 'layer' ? '' : kitPrefix(patch, scope)) + route.target.slice(6);
      return key.startsWith(`${base}.`);
    }
    return targetKey(patch, route, scope) === key;
  });
}

/** A route id no scope of the patch uses. */
export function nextRouteId(patch: Patch): string {
  const used = new Set(allRoutes(patch).map((x) => x.route.id));
  for (let i = 1; ; i++) if (!used.has(`r${i}`)) return `r${i}`;
}

const fail = (msg: string): never => { throw new RangeError(msg); };

/** Keys of envelope and LFO values (voice mods and layer LFOs), full keys. */
function modKeys(patch: Patch): Set<string> {
  const out = new Set<string>();
  patch.voices.forEach((v, k) => v.mods.forEach((m) => moduleKeys(m.id, m.type).forEach((x) => out.add(kitPrefix(patch, k) + x.local))));
  patch.lfos.forEach((m) => moduleKeys(m.id, m.type).forEach((x) => out.add(x.local)));
  return out;
}

const isModSource = (patch: Patch, s: string, scope: Scope): boolean =>
  /^layer\.lfo[12]$/.test(s) || (scope !== 'layer' && patch.voices[scope].mods.some((m) => m.id === s));

/** Optional reusable lookup cache for repeated `checkRoute` calls on the same Patch. */
export interface RouteCheckContext {
  lay?: Layout;
  modKeys?: Set<string>;
}

/** The engine's rules for a route, as plain messages: the source fits the scope, the target exists,
 *  and no envelope or LFO moves an envelope or LFO value (so no source can modulate itself). */
export function checkRoute(patch: Patch, r: Route, scope: Scope, ctx?: RouteCheckContext): void {
  if (scope === 'layer' && !isLayerSource(r.source)) fail(`${r.source} is per voice, so it cannot drive a layer route`);
  if (scope !== 'layer' && isLayerSource(r.source)) fail(`${r.source} is one per layer, so its route is a layer route`);
  if (r.target === 'pitch' && scope === 'layer') fail('pitch is per voice: route it from a voice source');
  if (!(r.inLo === r.inLo && r.inHi === r.inHi && Number.isFinite(r.inLo) && Number.isFinite(r.inHi))) fail('the shaper range must be numbers');
  if (!(r.bend >= -1 && r.bend <= 1)) fail('bend must be from -1 to 1');
  if (!(r.riseMs >= 0 && r.fallMs >= 0)) fail('rise and fall must be 0 ms or more');
  if (r.points) {
    if (r.points.length > 8) fail('a shaper has at most 8 points');
    r.points.forEach(([x, y], i) => {
      if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) fail('shaper points must lie in 0..1');
      if (i > 0 && x < r.points![i - 1][0]) fail('shaper points must run left to right');
    });
  }
  if (r.latch && scope === 'layer') fail('a layer route has no note to latch to');
  const lay = ctx?.lay ?? layoutOf(patch);
  if (ctx && !ctx.lay) ctx.lay = lay;
  const key = targetKey(patch, r, scope);
  const star = r.target.replace(/^(bands|oct):/, '').startsWith('k*.');
  if (star && scope !== 'layer') fail('k*. reaches every kit slot: only a layer source (a macro, the wheel, a layer LFO, a layer feature) can drive it');
  // Every value the route moves (full keys): `k*.` names the value in each kit slot, and the
  // engine checks each one (crates/klont/src/patch.rs).
  const keys = key === null ? [] : star ? patch.voices.map((_, k) => kitPrefix(patch, k) + key.slice(3)) : [key];
  for (const k of keys) if (!lay.index.has(k)) fail(`there is no value ${k}`);
  if (scope !== 'layer') {
    // A per-voice source reaches only its own voice patch's values; the channel is one per layer.
    const [lo, hi] = lay.ranges[scope];
    for (const k of keys) {
      const i = lay.index.get(k)!;
      if (i < lo || i >= hi) fail(`${k} is not in this voice patch: only a layer source (a macro, the wheel, a layer LFO, a layer feature) can reach it`);
    }
  }
  const descOf = (k: string): number => lay.descs[lay.index.get(k)!];
  if (r.mode === 'scale' && r.target !== 'pitch') {
    // The engine multiplies only gains, levels and mixes.
    if (keys.some((k) => !SCALABLE_DESCS.has(descOf(k)))) fail('scale only multiplies a gain, a level or a mix');
  }
  if (r.target === 'pitch' && r.mode !== 'add') fail('a pitch route adds');
  if (isVowelSource(r.source) && !(r.target.startsWith('bands:') && r.mode === 'pull')) {
    // The vowel is a 16-band shape: the engine only lets it pull a band shape toward itself.
    fail(`${r.source} is a 16-band vowel shape: it can only pull a band shape (a bands: target in pull mode)`);
  }
  if (r.target.startsWith('oct:') && scope === 'layer') fail('an octave move happens inside a voice: route it from a voice source, or target the value itself');
  if (r.target.startsWith('oct:') && r.mode !== 'add') fail('an octave move adds');
  if (r.target.startsWith('oct:') && keys.some((k) => ALL_DESCS[descOf(k)]?.scale !== 'log')) {
    fail('an octave move needs a value on a log scale (a frequency or a time): target the value itself');
  }
  if (r.via && isVowelSource(r.via)) fail(`${r.via} is a 16-band vowel shape, not a number: it cannot be a via`);
  if (r.target.startsWith('bands:') && r.target.slice(6).startsWith('k*.')) fail('a band shape route reaches one kit slot: name it (k1. to k4.)');
  if (r.target.startsWith('bands:') && r.mode === 'scale') fail('scale only multiplies a gain, a level or a mix, not a band shape');
  if (isModSource(patch, r.source, scope) && keys.length > 0) {
    const mk = ctx?.modKeys ?? modKeys(patch);
    if (ctx && !ctx.modKeys) ctx.modKeys = mk;
    if (keys.some((k) => mk.has(k))) {
      fail('an envelope or LFO cannot move an envelope or LFO setting (no source may modulate itself)');
    }
  }
  // A route that moves another route's amount must run before it; a loop of them is refused.
  const list = scope === 'layer' ? patch.routes : patch.voices[scope].routes;
  const at = list.findIndex((x) => x.id === r.id);
  sortRoutesByDependency(at < 0 ? [...list, r] : list.map((x, i) => (i === at ? r : x)));
}

/** The vowel sources: a 16-band shape, not a single number. */
export const isVowelSource = (s: string): boolean => s === 'voice.vowel' || s === 'layer.vowel';

/** The id of the route (of the same list) whose amount `r` moves, or null. `scopePrefix` is the
 *  prefix the list's amount keys carry in its targets: '' for a voice patch's routes (local keys)
 *  and for layer routes (layer amounts have no kit prefix). Band shapes, octave moves, pitch and
 *  `k*.` targets never move one route of the list (the engine checks only plain value targets). */
export function modulatedRouteId(r: Route, scopePrefix = ''): string | null {
  if (r.target === 'pitch' || /^(bands|oct):/.test(r.target) || r.target.startsWith('k*.')) return null;
  const t = scopePrefix && r.target.startsWith(scopePrefix) ? r.target.slice(scopePrefix.length) : r.target;
  return t.startsWith('route.') ? t.slice(6) : null;
}

/** `routes` in an order the engine accepts (crates/klont/src/patch.rs `order_ok`): every route that
 *  moves another route's amount comes strictly before that route. Routes already in a good order
 *  keep it; otherwise each modulator moves to just before the first route it moves, and every other
 *  route keeps its relative order. A route that moves its own amount, or routes that move each
 *  other's amounts in a loop, are refused with a RangeError. */
export function sortRoutesByDependency(routes: Route[], scopePrefix = ''): Route[] {
  const ids = new Map(routes.map((r, i) => [r.id, i]));
  // before[j]: the routes that move route j's amount, in list order.
  const before: number[][] = routes.map(() => []);
  routes.forEach((r, i) => {
    const t = modulatedRouteId(r, scopePrefix);
    const j = t === null ? undefined : ids.get(t);
    if (j === undefined) return;
    if (j === i) fail(`route ${r.id} cannot move its own amount`);
    before[j].push(i);
  });
  if (before.every((b, j) => b.every((i) => i < j))) return routes;
  const out: Route[] = [];
  const state = new Uint8Array(routes.length); // 0 new, 1 on the path, 2 placed
  const path: number[] = [];
  const place = (j: number): void => {
    if (state[j] === 2) return;
    if (state[j] === 1) {
      // The path runs against the modulation (each route is moved by the next); say it the other way.
      const loop = path.slice(path.indexOf(j)).map((k) => routes[k].id).reverse();
      fail(`routes ${[...loop, loop[0]].join(' → ')} move each other's amounts in a loop; one of them has to go`);
    }
    state[j] = 1;
    path.push(j);
    for (const i of before[j]) place(i);
    path.pop();
    state[j] = 2;
    out.push(routes[j]);
  };
  routes.forEach((_, j) => place(j));
  return out;
}

const SCALABLE_DESCS = new Set(SCALABLE.flatMap((s, i) => (s ? [i] : [])));

/** `patch` with `r` added to `scope`. A route from or via a layer LFO the patch lacks adds that LFO. */
export function withRoute(patch: Patch, r: Route, scope: Scope): Patch {
  const lfos = patch.lfos.slice();
  for (const s of [r.source, r.via]) if (s && /^layer\.lfo[12]$/.test(s) && !lfos.some((m) => m.id === s)) lfos.push({ id: s, type: 'lfo' });
  lfos.sort((a, b) => a.id.localeCompare(b.id));
  const next: Patch = { ...patch, lfos };
  // Appended, then moved before any route whose amount it moves (and its own modulators before it).
  if (scope === 'layer') next.routes = sortRoutesByDependency([...patch.routes, r]);
  else next.voices = patch.voices.map((v, k) => (k === scope ? { ...v, routes: sortRoutesByDependency([...v.routes, r]) } : v));
  return next;
}

/** `patch` with route `id` of `scope` changed by `fields`, kept in its place unless a route that
 *  moves another route's amount has to move before it (order matters to the engine). */
export function withRouteFields(patch: Patch, scope: Scope, id: string, fields: RouteFields): Patch {
  const old = findRoute(patch, scope, id) ?? fail(`no route ${id}`);
  const r: Route = { ...old, ...fields, id };
  const lfos = withRoute(withoutRoute(patch, scope, id), r, scope).lfos;
  const put = (list: Route[]) => sortRoutesByDependency(list.map((x) => (x.id === id ? r : x)));
  return scope === 'layer'
    ? { ...patch, lfos, routes: put(patch.routes) }
    : { ...patch, lfos, voices: patch.voices.map((v, k) => (k === scope ? { ...v, routes: put(v.routes) } : v)) };
}

/** `patch` without route `id` of `scope`. */
export function withoutRoute(patch: Patch, scope: Scope, id: string): Patch {
  return scope === 'layer'
    ? { ...patch, routes: patch.routes.filter((x) => x.id !== id) }
    : { ...patch, voices: patch.voices.map((v, k) => (k === scope ? { ...v, routes: v.routes.filter((x) => x.id !== id) } : v)) };
}

/** The value key of a route's amount. */
export function amountKey(patch: Patch, scope: Scope, id: string): string {
  return (scope === 'layer' ? '' : kitPrefix(patch, scope)) + `route.${id}`;
}

/** A normalized amount from a real one (-1..1). */
export const amountNorm = (real: number): number => toNorm(DESC_ID['route.amount'], real);
