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
// a limit is one message an hour, not one a minute. A restart loses what was
// not taken yet, which only delays nothing: these are for noticing.

export type LimitTrip = "cpu" | "memory";

export type LimitTally = {
  site: string;
  cpu: number;
  memory: number;
  /** When the first of these was (ms), since the site was last handed over. */
  since: number;
};

/** How long after a site is handed over before it is again. */
export const LIMIT_TRIPS_EVERY_MS = 60 * 60 * 1000;
// Bounded, as breakers' and notifications' sets are: past this, a site not
// yet counted is not counted.
const MAX_SITES = 10_000;

type Entry = { cpu: number; memory: number; since: number; takenAt: number };
const tallies = new Map<string, Entry>();

/** The site's object stopped a call at `trip`. */
export function countLimitTrip(
  site: string,
  trip: LimitTrip,
  now = Date.now(),
) {
  let entry = tallies.get(site);
  if (!entry) {
    if (tallies.size >= MAX_SITES) return;
    entry = { cpu: 0, memory: 0, since: now, takenAt: -Infinity };
    tallies.set(site, entry);
  }
  if (!entry.cpu && !entry.memory) entry.since = now;
  entry[trip] += 1;
}

/**
 * The sites with trips counted that were not handed over in the last
 * LIMIT_TRIPS_EVERY_MS, and their counts, which start again from zero.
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
    if (!due) continue;
    taken.push({
      site,
      cpu: entry.cpu,
      memory: entry.memory,
      since: entry.since,
    });
    entry.cpu = entry.memory = 0;
    entry.takenAt = now;
  }
  return taken;
}

/** For tests: forgets every count. */
export function resetLimitTrips() {
  tallies.clear();
}
