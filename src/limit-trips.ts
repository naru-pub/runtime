// Calls Naru's workerd stopped inside a site's isolate, for CPU or memory
// (functions.ts `runtimeFailure`), told to the operators: a site that meets
// those limits again and again is either broken or probing the sandbox.
// Each is also counted in the
// site's hours as `tripped:cpu` / `tripped:memory` (site.ts), which is what
// the limits are judged by; this is only for telling someone.
//
// The site's object counts them here, in this Worker's memory, and the
// control plane's edge-breaker-alerts pass takes them (/v1/limits/tripped),
// from every shard through the router. A site is handed over at most once an
// hour: what it trips meanwhile adds to its next count, so a site hammering
// a limit is one message an hour, not one a minute. And only once it has
// tripped MIN_LIMIT_TRIPS times within an hour of the first: a lone trip of
// a cheap call is a pause in a busy isolate (the budget is wall time while
// the isolate is locked), not broken code, and fewer are forgotten. A restart loses what was
// not taken yet, which only delays nothing: these are for noticing.

import type { TrippedCall } from "./functions";

export type LimitTrip = "cpu" | "memory";

export type LimitTally = {
  site: string;
  cpu: number;
  memory: number;
  /** When the first of these was (ms), since the site was last handed over. */
  since: number;
  /**
   * Which functions were stopped, and how often, as `queries/shop:list`, with
   * ` (owner)` when the site's owner called it; at most MAX_FUNCTIONS.
   */
  functions: Record<string, number>;
};

/** How long after a site is handed over before it is again. */
export const LIMIT_TRIPS_EVERY_MS = 60 * 60 * 1000;
/** Trips, CPU and memory together, a site has before it is handed over. */
export const MIN_LIMIT_TRIPS = 3;
// Bounded, as breakers' and notifications' sets are: past this, a site not
// yet counted is not counted.
const MAX_SITES = 10_000;
const MAX_FUNCTIONS = 10;

type Entry = {
  cpu: number;
  memory: number;
  since: number;
  takenAt: number;
  functions: Map<string, number>;
};
const tallies = new Map<string, Entry>();

/** The site's object stopped a call (of `call`, when known) at `trip`. */
export function countLimitTrip(
  site: string,
  trip: LimitTrip,
  call?: TrippedCall,
  now = Date.now(),
) {
  let entry = tallies.get(site);
  if (!entry) {
    if (tallies.size >= MAX_SITES) return;
    entry = {
      cpu: 0,
      memory: 0,
      since: now,
      takenAt: -Infinity,
      functions: new Map(),
    };
    tallies.set(site, entry);
  }
  if (!entry.cpu && !entry.memory) entry.since = now;
  entry[trip] += 1;
  if (!call) return;
  const fn = call.owner ? `${call.fn} (owner)` : call.fn;
  const counted = entry.functions.get(fn);
  if (counted !== undefined) entry.functions.set(fn, counted + 1);
  else if (entry.functions.size < MAX_FUNCTIONS) entry.functions.set(fn, 1);
}

/**
 * The sites with MIN_LIMIT_TRIPS counted that were not handed over in the
 * last LIMIT_TRIPS_EVERY_MS, and their counts, which start again from zero.
 * Fewer, an hour after the first of them, are dropped.
 */
export function takeLimitTrips(now = Date.now()): LimitTally[] {
  const taken: LimitTally[] = [];
  for (const [site, entry] of tallies) {
    const due = now - entry.takenAt >= LIMIT_TRIPS_EVERY_MS;
    if (!entry.cpu && !entry.memory) {
      // Nothing since it was last handed over: forgotten once it could be again.
      if (due) tallies.delete(site);
      continue;
    }
    if (entry.cpu + entry.memory < MIN_LIMIT_TRIPS) {
      if (now - entry.since >= LIMIT_TRIPS_EVERY_MS) {
        entry.cpu = entry.memory = 0;
        entry.functions.clear();
      }
      continue;
    }
    if (!due) continue;
    taken.push({
      site,
      cpu: entry.cpu,
      memory: entry.memory,
      since: entry.since,
      functions: Object.fromEntries(entry.functions),
    });
    entry.cpu = entry.memory = 0;
    entry.functions.clear();
    entry.takenAt = now;
  }
  return taken;
}

/** For tests: forgets every count. */
export function resetLimitTrips() {
  tallies.clear();
}
