import { beforeEach, describe, expect, test } from "vitest";
import {
  LIMIT_TRIPS_EVERY_MS,
  MAX_CALLS_PER_TRIP,
  MIN_LIMIT_TRIPS,
  MIN_OVERLOAD,
  countLimitCall,
  countLimitTrip,
  resetLimitTrips,
  takeLimitTrips,
} from "./limit-trips";

const HOUR = LIMIT_TRIPS_EVERY_MS;
beforeEach(() => resetLimitTrips());

/** Enough trips of `trip` at `at` for `site` to be handed over. */
const trips = (site: string, trip: "cpu" | "memory", at: number) => {
  for (let i = 0; i < MIN_LIMIT_TRIPS; i++)
    countLimitTrip(site, trip, undefined, at);
};

describe("calls stopped for CPU or memory", () => {
  test("are handed over per site, with when they began, and start again", () => {
    countLimitTrip("alice", "cpu", undefined, 1000);
    countLimitTrip("alice", "cpu", undefined, 2000);
    countLimitTrip("alice", "memory", undefined, 3000);
    trips("bob", "memory", 4000);
    expect(takeLimitTrips(5000)).toEqual([
      {
        site: "alice",
        cpu: 2,
        memory: 1,
        overload: 0,
        calls: 0,
        since: 1000,
        functions: {},
      },
      {
        site: "bob",
        cpu: 0,
        memory: 3,
        overload: 0,
        calls: 0,
        since: 4000,
        functions: {},
      },
    ]);
    expect(takeLimitTrips(6000)).toEqual([]);
  });

  test("a site is handed over at most once an hour, with what it tripped meanwhile", () => {
    trips("alice", "cpu", 0);
    expect(takeLimitTrips(1000)).toHaveLength(1);
    for (let i = 0; i < 50; i++)
      countLimitTrip("alice", "cpu", undefined, 2000 + i);
    expect(takeLimitTrips(HOUR / 2)).toEqual([]);
    expect(takeLimitTrips(1000 + HOUR)).toEqual([
      {
        site: "alice",
        cpu: 50,
        memory: 0,
        overload: 0,
        calls: 0,
        since: 2000,
        functions: {},
      },
    ]);
  });

  test("a site quiet past the hour is forgotten, and counted afresh", () => {
    trips("alice", "memory", 0);
    takeLimitTrips(0);
    expect(takeLimitTrips(HOUR)).toEqual([]);
    trips("alice", "cpu", 2 * HOUR);
    expect(takeLimitTrips(2 * HOUR + 1)).toEqual([
      {
        site: "alice",
        cpu: 3,
        memory: 0,
        overload: 0,
        calls: 0,
        since: 2 * HOUR,
        functions: {},
      },
    ]);
  });

  test("fewer than MIN_LIMIT_TRIPS within an hour of the first are dropped", () => {
    countLimitTrip("alice", "cpu", undefined, 0);
    countLimitTrip("alice", "memory", undefined, 1000);
    expect(takeLimitTrips(2000)).toEqual([]);
    expect(takeLimitTrips(HOUR)).toEqual([]);
    // The two are gone: a third trip later starts a fresh count.
    countLimitTrip("alice", "cpu", undefined, HOUR + 1);
    expect(takeLimitTrips(HOUR + 2)).toEqual([]);
    countLimitTrip("alice", "cpu", undefined, HOUR + 3);
    countLimitTrip("alice", "cpu", undefined, HOUR + 4);
    expect(takeLimitTrips(HOUR + 5)).toEqual([
      {
        site: "alice",
        cpu: 3,
        memory: 0,
        overload: 0,
        calls: 0,
        since: HOUR + 1,
        functions: {},
      },
    ]);
  });

  test("name the functions stopped, the owner's apart, at most ten", () => {
    const qa = { fn: "mutations/qa:run", owner: true };
    countLimitTrip("alice", "cpu", qa, 0);
    countLimitTrip("alice", "cpu", qa, 1);
    countLimitTrip(
      "alice",
      "memory",
      { fn: "queries/posts:list", owner: false },
      2,
    );
    for (let i = 0; i < 20; i++)
      countLimitTrip(
        "alice",
        "cpu",
        { fn: `queries/f${i}:x`, owner: false },
        3,
      );
    const [taken] = takeLimitTrips(4);
    expect(taken.cpu).toBe(22);
    expect(Object.keys(taken.functions)).toHaveLength(10);
    expect(taken.functions["mutations/qa:run (owner)"]).toBe(2);
    expect(taken.functions["queries/posts:list"]).toBe(1);
  });

  test("a busy site's few trips are pauses, and dropped", () => {
    // Calls before the first trip are not counted.
    for (let i = 0; i < 100_000; i++) countLimitCall("alice");
    countLimitTrip("alice", "cpu", undefined, 0);
    for (let i = 0; i < 3 * MAX_CALLS_PER_TRIP; i++) countLimitCall("alice");
    countLimitTrip("alice", "cpu", undefined, 1000);
    countLimitTrip("alice", "cpu", undefined, 2000);
    // Three trips in 6,000 calls: one in 2,000, still enough.
    expect(takeLimitTrips(3000)).toHaveLength(1);

    countLimitTrip("bob", "cpu", undefined, 0);
    for (let i = 0; i < 4 * MAX_CALLS_PER_TRIP; i++) countLimitCall("bob");
    countLimitTrip("bob", "cpu", undefined, 1000);
    countLimitTrip("bob", "cpu", undefined, 2000);
    // Three in 8,000: kept, then dropped an hour after the first.
    expect(takeLimitTrips(3000)).toEqual([]);
    expect(takeLimitTrips(HOUR)).toEqual([]);
    // The next trip counts its calls afresh.
    countLimitCall("bob");
    trips("bob", "cpu", HOUR + 1);
    countLimitCall("bob");
    expect(takeLimitTrips(HOUR + 2)).toEqual([
      {
        site: "bob",
        cpu: 3,
        memory: 0,
        overload: 0,
        calls: 1,
        since: HOUR + 1,
        functions: {},
      },
    ]);
  });

  test("a function that trips on most of its calls is handed over", () => {
    for (let i = 0; i < MIN_LIMIT_TRIPS; i++) {
      countLimitTrip("alice", "memory", undefined, i);
      countLimitCall("alice");
      countLimitCall("alice");
    }
    expect(takeLimitTrips(10)).toMatchObject([
      { site: "alice", memory: 3, calls: 6 },
    ]);
  });

  test("overload is handed over from MIN_OVERLOAD shed, apart from trips", () => {
    for (let i = 0; i < MIN_OVERLOAD - 1; i++)
      countLimitTrip("alice", "overload", undefined, i);
    // Two trips and nineteen shed: neither is enough on its own.
    countLimitTrip("alice", "cpu", undefined, 100);
    countLimitTrip("alice", "cpu", undefined, 101);
    expect(takeLimitTrips(200)).toEqual([]);
    countLimitTrip("alice", "overload", undefined, 300);
    expect(takeLimitTrips(400)).toEqual([
      {
        site: "alice",
        cpu: 2,
        memory: 0,
        overload: MIN_OVERLOAD,
        calls: 0,
        since: 0,
        functions: {},
      },
    ]);
  });
});
