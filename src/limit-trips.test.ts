import { beforeEach, describe, expect, test } from "vitest";
import {
  LIMIT_TRIPS_EVERY_MS,
  countLimitTrip,
  resetLimitTrips,
  takeLimitTrips,
} from "./limit-trips";

const HOUR = LIMIT_TRIPS_EVERY_MS;
beforeEach(() => resetLimitTrips());

describe("calls stopped for CPU or memory", () => {
  test("are handed over per site, with when they began, and start again", () => {
    countLimitTrip("alice", "cpu", undefined, 1000);
    countLimitTrip("alice", "cpu", undefined, 2000);
    countLimitTrip("alice", "memory", undefined, 3000);
    countLimitTrip("bob", "memory", undefined, 4000);
    expect(takeLimitTrips(5000)).toEqual([
      { site: "alice", cpu: 2, memory: 1, since: 1000, functions: {} },
      { site: "bob", cpu: 0, memory: 1, since: 4000, functions: {} },
    ]);
    expect(takeLimitTrips(6000)).toEqual([]);
  });

  test("a site is handed over at most once an hour, with what it tripped meanwhile", () => {
    countLimitTrip("alice", "cpu", undefined, 0);
    expect(takeLimitTrips(1000)).toHaveLength(1);
    for (let i = 0; i < 50; i++)
      countLimitTrip("alice", "cpu", undefined, 2000 + i);
    expect(takeLimitTrips(HOUR / 2)).toEqual([]);
    expect(takeLimitTrips(1000 + HOUR)).toEqual([
      { site: "alice", cpu: 50, memory: 0, since: 2000, functions: {} },
    ]);
  });

  test("a site quiet past the hour is forgotten, and counted afresh", () => {
    countLimitTrip("alice", "memory", undefined, 0);
    takeLimitTrips(0);
    expect(takeLimitTrips(HOUR)).toEqual([]);
    countLimitTrip("alice", "cpu", undefined, 2 * HOUR);
    expect(takeLimitTrips(2 * HOUR + 1)).toEqual([
      { site: "alice", cpu: 1, memory: 0, since: 2 * HOUR, functions: {} },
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
});
