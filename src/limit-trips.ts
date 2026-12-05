// What the operators are told of a site's object, from this Worker's memory:
//
// - calls Naru's workerd stopped inside a site's isolate, for CPU or memory
//   (functions.ts `runtimeFailure`): a site that meets those limits again
//   and again is either broken or probing the sandbox. Each is also counted
//   in the site's hours as `tripped:cpu` / `tripped:memory` (site.ts), which
//   is what the limits are judged by;
// - overload: calls whose turn came after their caller stopped waiting, and
//   live queries refused because too many were waiting to run (site.ts
//   `callerGone`, `liveLane`). The object sheds that work by itself; this
//   says a site is getting more than it can answer, whatever its code does,
//   before its visitors have to say so.
//
// The site's object counts them here, and the control plane's
// edge-breaker-alerts pass takes them (/v1/limits/tripped), from every shard
// through the router. A site is handed over at most once an hour: what it
// counts meanwhile adds to its next count, so a site hammering a limit is one
// message an hour, not one a minute. And only once it has tripped
// MIN_LIMIT_TRIPS times, or shed MIN_OVERLOAD, within an hour of the first: a
// lone trip of a cheap call is a pause in a busy isolate (the budget is wall
// time while the isolate is locked), and a few late calls a blip, so fewer
// are forgotten. Pauses come with traffic, so trips count only while they are
// at least one in MAX_CALLS_PER_TRIP of the site's calls since the first
// (countLimitCall): a busy site's few pauses are not a broken function, which
// trips on most of its calls. A restart loses what was not taken yet, which
// only delays nothing: these are for noticing.

import type { TrippedCall } from "./functions";

export type LimitTrip = "cpu" | "memory" | "overload";

export type LimitTally = {
  site: string;
  cpu: number;
  memory: number;
  /** Calls and live queries shed for overload. */
  overload: number;
  /** The site's calls since the first trip, live re-runs included. */
  calls: number;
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
/**
 * Calls a site may make for each trip, CPU and memory together, before its
 * trips are handed over: fewer trips than that are pauses (a site making
 * 40,000 calls an hour had four).
 */
export const MAX_CALLS_PER_TRIP = 2000;
/** Calls and live queries shed a site has before it is handed over. */
export const MIN_OVERLOAD = 20;
// Bounded, as breakers' and notifications' sets are: past this, a site not
// yet counted is not counted.
const MAX_SITES = 10_000;
const MAX_FUNCTIONS = 10;

type Entry = {
  cpu: number;
  memory: number;
  overload: number;
  calls: number;
  since: number;
  takenAt: number;
  functions: Map<string, number>;
};
const tallies = new Map<string, Entry>();

const counted = (entry: Entry) => entry.cpu + entry.memory + entry.overload;
const tripped = (entry: Entry) => entry.cpu + entry.memory;
const enough = (entry: Entry) =>
  (tripped(entry) >= MIN_LIMIT_TRIPS &&
    tripped(entry) * MAX_CALLS_PER_TRIP >= entry.calls) ||
  entry.overload >= MIN_OVERLOAD;
const clear = (entry: Entry) => {
  entry.cpu = entry.memory = entry.overload = entry.calls = 0;
  entry.functions.clear();
};

/** The site's object stopped (or shed) a call, of `call` when known. */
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
      overload: 0,
      calls: 0,
      since: now,
      takenAt: -Infinity,
      functions: new Map(),
    };
    tallies.set(site, entry);
  }
  if (!counted(entry)) entry.since = now;
  if (!tripped(entry)) entry.calls = 0;
  entry[trip] += 1;
  if (!call) return;
  const fn = call.owner ? `${call.fn} (owner)` : call.fn;
  const seen = entry.functions.get(fn);
  if (seen !== undefined) entry.functions.set(fn, seen + 1);
  else if (entry.functions.size < MAX_FUNCTIONS) entry.functions.set(fn, 1);
}

/**
 * The site's object ran a call of its code (or a live query again): counted
 * only once the site has tripped, for how many of its calls did.
 */
export function countLimitCall(site: string) {
  const entry = tallies.get(site);
  if (entry && tripped(entry)) entry.calls += 1;
}

/**
 * The sites with enough counted (MIN_LIMIT_TRIPS, or MIN_OVERLOAD) that
 * were not handed over in the last LIMIT_TRIPS_EVERY_MS, and their counts,
 * which start again from zero. Fewer, an hour after the first of them, are
 * dropped.
 */
export function takeLimitTrips(now = Date.now()): LimitTally[] {
  const taken: LimitTally[] = [];
  for (const [site, entry] of tallies) {
    const due = now - entry.takenAt >= LIMIT_TRIPS_EVERY_MS;
    if (!counted(entry)) {
      // Nothing since it was last handed over: forgotten once it could be again.
      if (due) tallies.delete(site);
      continue;
    }
    if (!enough(entry)) {
      if (now - entry.since >= LIMIT_TRIPS_EVERY_MS) clear(entry);
      continue;
    }
    if (!due) continue;
    taken.push({
      site,
      cpu: entry.cpu,
      memory: entry.memory,
      overload: entry.overload,
      calls: entry.calls,
      since: entry.since,
      functions: Object.fromEntries(entry.functions),
    });
    clear(entry);
    entry.takenAt = now;
  }
  return taken;
}

/** For tests: forgets every count. */
export function resetLimitTrips() {
  tallies.clear();
}
