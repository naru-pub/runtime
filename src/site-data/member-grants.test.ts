import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { MEMBER_GRANT_MS, MemberGrants, tokenDigest } from "./member-grants";

const origin = "https://alice.example";
const grant = (extra = {}) => ({
  token: "t1",
  member: "m1",
  origin,
  until: 10_000_000,
  checked: 1000,
  ...extra,
});

describe("members' grants", () => {
  test("a token's digest is the control plane's", async () => {
    const token = `m.${"a".repeat(43)}`;
    expect(await tokenDigest(token)).toBe(
      createHash("sha256").update(token).digest("base64url"),
    );
  });

  test("answer for their member from their origin, for a minute from the check at most", () => {
    const grants = new MemberGrants();
    grants.put(grant(), 1500);
    expect(grants.member("t1", origin, 2000)).toBe("m1");
    expect(grants.member("t1", "https://evil.example", 2000)).toBeNull();
    expect(grants.member("t1", null, 2000)).toBeNull();
    expect(grants.member("t2", origin, 2000)).toBeNull();
    expect(grants.member("t1", origin, 1000 + MEMBER_GRANT_MS)).toBeNull();
    expect(grants.size).toBe(0);
  });

  test("end with the token, or the Naru session, when that comes first", () => {
    const grants = new MemberGrants();
    grants.put(grant({ until: 5000 }), 1500);
    expect(grants.member("t1", origin, 4999)).toBe("m1");
    expect(grants.member("t1", origin, 5000)).toBeNull();
    // Already over when it arrives.
    grants.put(grant({ until: 1400 }), 1500);
    expect(grants.size).toBe(0);
  });

  test("end at once for a token, a member, or all, also for one checked before but arriving after", () => {
    const grants = new MemberGrants();
    grants.put(grant(), 1500);
    grants.put(grant({ token: "t2" }), 1500);
    grants.put(grant({ token: "t3", member: "m2" }), 1500);
    grants.forget({ token: "t1" }, 2000);
    expect(grants.member("t1", origin, 2001)).toBeNull();
    expect(grants.member("t2", origin, 2001)).toBe("m1");
    // A call the control plane checked before the sign-out lands after it.
    grants.put(grant({ checked: 1999 }), 2001);
    expect(grants.member("t1", origin, 2002)).toBeNull();
    // A new check after it is taken.
    grants.put(grant({ checked: 2001 }), 2002);
    expect(grants.member("t1", origin, 2003)).toBe("m1");

    grants.forget({ member: "m1" }, 3000);
    expect(grants.member("t1", origin, 3001)).toBeNull();
    expect(grants.member("t2", origin, 3001)).toBeNull();
    expect(grants.member("t3", origin, 3001)).toBe("m2");
    grants.put(grant({ token: "t2", checked: 2500 }), 3001);
    expect(grants.member("t2", origin, 3002)).toBeNull();

    grants.forget({}, 4000);
    expect(grants.member("t3", origin, 4001)).toBeNull();
    grants.put(grant({ token: "t3", member: "m2", checked: 3999 }), 4001);
    expect(grants.size).toBe(0);
    grants.put(grant({ token: "t3", member: "m2", checked: 4001 }), 4002);
    expect(grants.member("t3", origin, 4003)).toBe("m2");
  });

  test("a check from the future counts as now", () => {
    const grants = new MemberGrants();
    grants.put(grant({ checked: 1_000_000 }), 1000);
    expect(grants.member("t1", origin, 1000 + MEMBER_GRANT_MS)).toBeNull();
  });

  test("hold a bounded number, dropping the expired and then the oldest", () => {
    const grants = new MemberGrants();
    for (let i = 0; i < 5000; i++)
      grants.put(grant({ token: `t${i}`, checked: i < 10 ? 0 : 1000 }), 1000);
    expect(grants.size).toBe(5000);
    // Ten of them expired by then; dropped first.
    grants.put(grant({ token: "new", checked: 40_000 }), MEMBER_GRANT_MS + 1);
    expect(grants.size).toBe(4991);
    for (let i = 0; i < 9; i++)
      grants.put(
        grant({ token: `more${i}`, checked: 40_000 }),
        MEMBER_GRANT_MS + 1,
      );
    expect(grants.size).toBe(5000);
    grants.put(grant({ token: "last", checked: 40_000 }), MEMBER_GRANT_MS + 1);
    expect(grants.size).toBe(5000);
    expect(grants.member("t10", origin, MEMBER_GRANT_MS + 2)).toBeNull();
    expect(grants.member("last", origin, MEMBER_GRANT_MS + 2)).toBe("m1");
  });
});
