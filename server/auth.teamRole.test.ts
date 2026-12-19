import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import { decodeJwt } from "jose";

const mocks = vi.hoisted(() => ({
  records: new Map<string, any>(),
  post: vi.fn(),
  upsert: vi.fn(),
  roleUpdate: vi.fn(),
  get: vi.fn(),
}));
vi.mock("axios", () => ({ default: { create: () => ({ post: mocks.post }) } }));
vi.mock("./db", () => ({
  getUserByOpenId: async (id: string) => {
    await mocks.get(id);
    const user = mocks.records.get(id);
    return user && { ...user };
  },
  upsertUser: async (input: any) => {
    await mocks.upsert(input);
    const previous = mocks.records.get(input.openId) ?? { id: 1, role: "user", teamRole: null };
    mocks.records.set(input.openId, { ...previous, ...input });
  },
  createUserIfAbsent: async (input: any) => {
    await mocks.upsert(input);
    if (mocks.records.has(input.openId)) return { inserted: false };
    mocks.records.set(input.openId, {
      id: 1, role: "user", createdAt: new Date(), updatedAt: new Date(),
      ...input,
    });
    return { inserted: true };
  },
  updateUserTeamRole: async (id: string, expectedRole: string | null, teamRole: string | null, lastSignedIn: Date) => {
    await mocks.roleUpdate({ openId: id, expectedRole, teamRole, lastSignedIn });
    await mocks.upsert({ openId: id, expectedRole, teamRole, lastSignedIn });
    const current = mocks.records.get(id);
    if (!current || (current.teamRole ?? null) !== expectedRole) return { updated: false };
    mocks.records.set(id, { ...current, teamRole, lastSignedIn });
    return { updated: true };
  },
}));

let sdk: typeof import("./_core/sdk").sdk;
let SDKServer: typeof import("./_core/sdk").SDKServer;
const TTL = 5 * 60_000;
const MAX_STALE = 30 * 60_000;
const user = (id = "team-user", role: string | null = "admin") => ({
  id: 1, openId: id, name: "User", email: null, loginMethod: null,
  role: "user", teamRole: role, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date(),
});
const info = (role: string | null = "member", id = "team-user") => ({ openId: id, name: "User", projectId: "project-test", teamRole: role });
const request = async (id = "team-user", bearer = false): Promise<Request> => {
  const token = await sdk.createSessionToken(id);
  return { path: "/api/private", headers: bearer ? { authorization: `Bearer ${token}` } : { cookie: `webdev_app_session=${token}` } } as Request;
};

beforeEach(async () => {
  vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubEnv("MANUS_PROJECT_ID", "project-test");
  vi.stubEnv("MANUS_JWT_SECRET", "test-only-signing-key");
  vi.stubEnv("MANUS_OAUTH_API_URL", "https://identity.example");
  mocks.records.clear(); mocks.post.mockReset(); mocks.upsert.mockReset(); mocks.roleUpdate.mockReset(); mocks.get.mockReset();
  mocks.records.set("team-user", user());
  const mod = await import("./_core/sdk");
  sdk = mod.sdk;
  SDKServer = mod.SDKServer;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("server-owned team role", () => {
  it("refreshes a cold existing team user immediately, then only at 5m", async () => {
    mocks.post.mockResolvedValue({ data: info() });
    const req = await request();
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("member");
    vi.advanceTimersByTime(TTL - 1);
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("member");
    expect(mocks.post).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    mocks.post.mockResolvedValue({ data: info("admin") });
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("admin");
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("skips DB role writes when upstream confirms the canonical role is unchanged", async () => {
    mocks.post.mockResolvedValue({ data: info("admin") });
    const req = await request();
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("admin");
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.roleUpdate).not.toHaveBeenCalled();
  });

  it("multi-instance: alternating requests preserve per-instance 5m TTL without DB write ping-pong", async () => {
    const instanceA = new SDKServer();
    const instanceB = new SDKServer();
    mocks.post.mockResolvedValue({ data: info("admin") });
    const req = await request();

    // 10 alternating requests across A and B within one TTL window:
    // each instance verifies once on cold start (2 total Biz calls) and performs 0 role writes.
    for (let i = 0; i < 5; i++) {
      expect((await instanceA.authenticateRequest(req)).teamRole).toBe("admin");
      expect((await instanceB.authenticateRequest(req)).teamRole).toBe("admin");
      vi.advanceTimersByTime(30_000);
    }
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(mocks.roleUpdate).not.toHaveBeenCalled();
  });

  it("multi-instance: concurrent refreshes for unchanged or same changed role both return the verified role", async () => {
    const instanceA = new SDKServer();
    const instanceB = new SDKServer();
    let finishA!: (value: any) => void;
    let finishB!: (value: any) => void;
    mocks.post
      .mockImplementationOnce(() => new Promise(resolve => { finishA = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishB = resolve; }));
    const req = await request();
    const pendingA = instanceA.authenticateRequest(req);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    const pendingB = instanceB.authenticateRequest(req);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));

    // Both observe downgrade admin -> member: A writes, B sees DB already holds verified member.
    finishA({ data: info("member") });
    expect((await pendingA).teamRole).toBe("member");
    finishB({ data: info("member") });
    expect((await pendingB).teamRole).toBe("member");
    expect(mocks.records.get("team-user").teamRole).toBe("member");
    expect(mocks.post).toHaveBeenCalledTimes(2);

    // Within TTL, neither instance re-queries Biz.
    expect((await instanceA.authenticateRequest(req)).teamRole).toBe("member");
    expect((await instanceB.authenticateRequest(req)).teamRole).toBe("member");
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("adds zero extra DB reads on ordinary null-role requests and warm team-role TTL hits", async () => {
    mocks.records.set("public-user", user("public-user", null));
    const publicReq = await request("public-user");
    mocks.get.mockClear();
    mocks.upsert.mockClear();
    expect((await sdk.authenticateRequest(publicReq)).teamRole).toBeNull();
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);

    // Warm team member within 5m TTL also uses exactly 1 DB read + 1 lastSignedIn write.
    await sdk.syncOAuthUser(info("admin"));
    const teamReq = await request();
    mocks.get.mockClear();
    mocks.upsert.mockClear();
    expect((await sdk.authenticateRequest(teamReq)).teamRole).toBe("admin");
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.post).not.toHaveBeenCalled();

    // During 30s transient backoff, also uses exactly 1 DB read + 1 lastSignedIn write.
    vi.advanceTimersByTime(TTL);
    mocks.post.mockRejectedValueOnce({ response: { status: 503 } });
    expect((await sdk.authenticateRequest(teamReq)).teamRole).toBe("admin");
    mocks.get.mockClear();
    mocks.upsert.mockClear();
    expect((await sdk.authenticateRequest(teamReq)).teamRole).toBe("admin");
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
  });

  it("never periodically refreshes null roles, including after 24h", async () => {
    mocks.records.set("team-user", user("team-user", null));
    const req = await request();
    await sdk.authenticateRequest(req); vi.advanceTimersByTime(25 * 60 * 60_000);
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("merges same-user concurrency and returns the new role to every waiter", async () => {
    let finish!: (value: any) => void;
    mocks.post.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const req = await request();
    const pending = Array.from({ length: 20 }, () => sdk.authenticateRequest(req));
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    finish({ data: info("owner") });
    expect((await Promise.all(pending)).map(value => value.teamRole)).toEqual(Array(20).fill("owner"));
  });

  it("401 clears only teamRole and continues ordinary login", async () => {
    mocks.post.mockRejectedValue({ response: { status: 401 }, config: { data: "secret-token" } });
    const result = await sdk.authenticateRequest(await request());
    expect(result).toMatchObject({ openId: "team-user", role: "user", teamRole: null });
    expect(mocks.records.get("team-user").teamRole).toBeNull();
    await sdk.authenticateRequest(await request());
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  it.each([503, "timeout"])("cold failure %s grants no role and does not persist null", async failure => {
    mocks.post.mockRejectedValue(failure === "timeout" ? { code: "ECONNABORTED" } : { response: { status: failure } });
    const req = await request();
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect(mocks.records.get("team-user").teamRole).toBe("admin");
    vi.advanceTimersByTime(29_999); await sdk.authenticateRequest(req);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1); await sdk.authenticateRequest(req);
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("5xx preserves only recently verified roles, never renews the 30m evidence", async () => {
    mocks.post.mockResolvedValueOnce({ data: info("admin") });
    const req = await request(); await sdk.authenticateRequest(req);
    mocks.post.mockRejectedValue({ response: { status: 503 } });
    vi.advanceTimersByTime(TTL);
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("admin");
    vi.advanceTimersByTime(MAX_STALE - TTL + 1);
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect(mocks.records.get("team-user").teamRole).toBe("admin");
  });

  it("first JWT sync persists the server role for Preview bearer login", async () => {
    mocks.records.clear(); mocks.post.mockResolvedValue({ data: info("owner") });
    expect((await sdk.authenticateRequest(await request("team-user", true))).teamRole).toBe("owner");
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({ teamRole: "owner" }));
  });

  it("first JWT sync failure and invalid local sessions reject with safe diagnostic codes and no token leaks", async () => {
    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnLog = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.records.clear();
    mocks.post.mockRejectedValue({ response: { status: 503 }, message: "secret-token", config: { data: "secret-token" } });
    await expect(sdk.authenticateRequest(await request())).rejects.toThrow();
    expect(JSON.stringify(errLog.mock.calls)).toContain("HTTP_503");
    expect(JSON.stringify(errLog.mock.calls)).not.toContain("secret-token");

    mocks.post.mockClear();
    const expiredToken = await sdk.createSessionToken("team-user", { expiresInMs: -1000 });
    await expect(sdk.authenticateRequest({ path: "/api", headers: { authorization: `Bearer ${expiredToken}` } } as Request)).rejects.toThrow();
    await expect(sdk.authenticateRequest({ path: "/api", headers: { authorization: "Bearer invalid-token" } } as Request)).rejects.toThrow();
    expect(JSON.stringify(warnLog.mock.calls)).toContain("ERR_JWT_EXPIRED");
    expect(JSON.stringify(warnLog.mock.calls)).toContain("ERR_JWS_INVALID");
    expect(JSON.stringify(warnLog.mock.calls)).not.toContain(expiredToken);
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("cron has no team role even if upstream supplies one and never upserts a user", async () => {
    mocks.post.mockResolvedValue({ data: { ...info("owner", "cron_test"), taskUid: "task-test" } });
    expect(await sdk.authenticateRequest(await request("cron_test"))).toMatchObject({ teamRole: null, isCron: true, taskUid: "task-test" });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("never puts teamRole into long-lived JWTs", async () => {
    expect(decodeJwt(await sdk.createSessionToken("team-user"))).not.toHaveProperty("teamRole");
  });

  it.each([undefined, "", null, "future-super-admin"])("normalizes upstream role %s safely", async role => {
    mocks.post.mockResolvedValue({ data: { ...info(), teamRole: role } });
    const expected = role ? "member" : null;
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe(expected);
    expect(mocks.records.get("team-user").teamRole).toBe(expected);
  });

  it("merges first-time Preview sync and backs off every failed waiter", async () => {
    mocks.records.clear();
    let fail!: (error: any) => void;
    mocks.post.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    const req = await request();
    const pending = Array.from({ length: 20 }, () => sdk.authenticateRequest(req));
    const settled = Promise.allSettled(pending);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    fail({ code: "ECONNABORTED" });
    expect((await settled).every(result => result.status === "rejected")).toBe(true);
    await expect(sdk.authenticateRequest(req)).rejects.toThrow();
    expect(mocks.post).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    mocks.post.mockResolvedValue({ data: info("owner") });
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("owner");
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("does not establish success evidence when role-change persistence fails", async () => {
    mocks.post.mockResolvedValue({ data: info("member") });
    mocks.upsert.mockRejectedValueOnce(new Error("isolated write failure"));
    const req = await request();
    await expect(sdk.authenticateRequest(req)).rejects.toThrow("isolated write failure");
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect(mocks.post).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    mocks.post.mockRejectedValue({ response: { status: 503 } });
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
  });

  it.each([null, "member", 401])("discards warm evidence before persisting definitive refresh %s", async outcome => {
    mocks.records.set("team-user", { ...user(), role: "admin" });
    await sdk.syncOAuthUser(info("admin"));
    const req = await request();
    vi.advanceTimersByTime(TTL);
    if (outcome === 401) mocks.post.mockRejectedValue({ response: { status: 401 } });
    else mocks.post.mockResolvedValue({ data: info(outcome as string | null) });
    mocks.upsert.mockRejectedValueOnce(new Error("isolated role write failure"));
    await expect(sdk.authenticateRequest(req)).rejects.toThrow("isolated role write failure");
    expect(mocks.records.get("team-user")).toMatchObject({ role: "admin", teamRole: "admin" });

    // Ordinary login and the independent site role survive the role-only retry window.
    const { createContext } = await import("./_core/context");
    vi.advanceTimersByTime(29_999);
    expect((await createContext({ req, res: {} } as never)).user).toMatchObject({ role: "admin", teamRole: null });
    expect(mocks.post).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    mocks.post.mockRejectedValue({ response: { status: 503 } });
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect(mocks.post).toHaveBeenCalledTimes(2);

    // A new successful lookup and write, not merely elapsed backoff, restores evidence.
    vi.advanceTimersByTime(30_000);
    mocks.post.mockResolvedValue({ data: info("member") });
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("member");
    expect(mocks.records.get("team-user").teamRole).toBe("member");
    expect(mocks.post).toHaveBeenCalledTimes(3);
  });

  it.each([null, 401])("all concurrent refresh waiters discard warm evidence after failed write %s", async outcome => {
    await sdk.syncOAuthUser(info("admin"));
    vi.advanceTimersByTime(TTL);
    let finish!: () => void;
    mocks.post.mockImplementation(() => new Promise((resolve, reject) => {
      finish = () => outcome === 401 ? reject({ response: { status: 401 } }) : resolve({ data: info(null) });
    }));
    mocks.upsert.mockRejectedValueOnce(new Error("isolated role write failure"));
    const req = await request();
    const settled = Promise.allSettled(Array.from({ length: 20 }, () => sdk.authenticateRequest(req)));
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    finish();
    expect((await settled).every(result => result.status === "rejected")).toBe(true);
    expect((await Promise.all(Array.from({ length: 20 }, () => sdk.authenticateRequest(req)))).every(result => result.teamRole === null)).toBe(true);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.records.get("team-user").teamRole).toBe("admin");
  });

  it("does not recover warm evidence after a role-change write succeeds but readback fails", async () => {
    await sdk.syncOAuthUser(info("admin"));
    vi.advanceTimersByTime(TTL);
    mocks.post.mockResolvedValue({ data: info("member") });
    mocks.upsert.mockImplementationOnce(() => {
      mocks.get.mockRejectedValueOnce(new Error("isolated readback failure"));
    });
    const req = await request();
    await expect(sdk.authenticateRequest(req)).rejects.toThrow("isolated readback failure");
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  it("discards prior evidence when first-sync persistence fails after a record disappears", async () => {
    await sdk.syncOAuthUser(info("admin"));
    mocks.records.clear();
    mocks.post.mockResolvedValue({ data: info(null) });
    mocks.upsert.mockRejectedValueOnce(new Error("isolated first-sync write failure"));
    const req = await request();
    await expect(sdk.authenticateRequest(req)).rejects.toThrow("Failed to sync user info");
    mocks.records.set("team-user", user());
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  it.each([401, 503, "identity-mismatch"])("requires fresh evidence for a recreated user after first-sync %s", async outcome => {
    const req = await request();
    await sdk.syncOAuthUser(info("admin"));
    mocks.records.clear();
    if (typeof outcome === "number") mocks.post.mockRejectedValueOnce({ response: { status: outcome } });
    else mocks.post.mockResolvedValueOnce({ data: info("member", "other-user") });
    await expect(sdk.authenticateRequest(req)).rejects.toThrow("Failed to sync user info");
    mocks.records.set("team-user", user("team-user", "admin"));
    expect(await sdk.authenticateRequest(req)).toMatchObject({ role: "user", teamRole: null });
    expect(mocks.post).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    mocks.post.mockResolvedValueOnce({ data: info("member") });
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("member");
  });

  it("invalidates prior evidence if a warm user row disappears during transient backoff", async () => {
    const req = await request();
    await sdk.syncOAuthUser(info("admin"));
    vi.advanceTimersByTime(TTL);
    mocks.post.mockRejectedValueOnce({ response: { status: 503 } });
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("admin");
    mocks.records.clear();
    await expect(sdk.authenticateRequest(req)).rejects.toThrow("Failed to sync user info");
    mocks.records.set("team-user", user("team-user", "admin"));
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  it.each([null, "member", "admin"])("OAuth persistence failure for %s invalidates warm evidence without changing other identities", async role => {
    await sdk.syncOAuthUser(info("admin"));
    await sdk.syncOAuthUser(info("owner", "other-user"));
    const req = await request();
    mocks.upsert.mockRejectedValueOnce(new Error("isolated OAuth write failure"));
    await expect(sdk.syncOAuthUser(info(role))).rejects.toThrow("isolated OAuth write failure");
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect((await sdk.authenticateRequest(await request("other-user"))).teamRole).toBe("owner");
    expect(mocks.post).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    mocks.post.mockRejectedValue({ code: "ECONNABORTED" });
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    await sdk.syncOAuthUser(info("member"));
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("member");
    expect(mocks.records.get("team-user").teamRole).toBe("member");
  });

  it("a queued failed OAuth write invalidates the preceding refresh's success in the same lane", async () => {
    await sdk.syncOAuthUser(info("admin"));
    vi.advanceTimersByTime(TTL);
    let finish!: (value: any) => void;
    mocks.post.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const req = await request();
    const waiting = Promise.allSettled(Array.from({ length: 5 }, () => sdk.authenticateRequest(req)));
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    mocks.upsert.mockImplementation(input => {
      if (input.teamRole === null) throw new Error("isolated queued OAuth write failure");
    });
    const login = Promise.allSettled([sdk.syncOAuthUser(info(null))]);
    finish({ data: info("owner") });
    expect((await login)[0].status).toBe("rejected");
    expect((await waiting).every(result => result.status === "rejected" || result.value.teamRole === null)).toBe(true);
    expect(mocks.records.get("team-user").teamRole).toBe("owner");
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
    expect(mocks.post).toHaveBeenCalledTimes(1);
    mocks.upsert.mockReset();
    await sdk.syncOAuthUser(info("member"));
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("member");
  });

  it("rejects a first-sync response for a different identity without inserting it", async () => {
    mocks.records.clear(); mocks.post.mockResolvedValue({ data: info("owner", "other-user") });
    await expect(sdk.authenticateRequest(await request())).rejects.toThrow();
    expect(mocks.records.size).toBe(0);
  });

  it("OAuth login persists its role and seeds freshness only after success", async () => {
    const { registerOAuthRoutes } = await import("./_core/oauth");
    let callback!: (req: any, res: any) => Promise<void>;
    registerOAuthRoutes({ get: (_: string, handler: typeof callback) => { callback = handler; } } as never);
    const state = Buffer.from(JSON.stringify({ redirectUri: "https://site.example/api/oauth/callback", nonce: "nonce-test" })).toString("base64");
    const req = { query: { code: "code-test", state }, headers: { cookie: "" } };
    const res: any = { clearCookie: vi.fn(), cookie: vi.fn(), redirect: vi.fn(), status: vi.fn(() => res), json: vi.fn() };
    const { OAUTH_STATE_COOKIE } = await import("../shared/const");
    req.headers.cookie = `${OAUTH_STATE_COOKIE}=nonce-test`;
    mocks.post.mockResolvedValueOnce({ data: { accessToken: "access-token-test" } }).mockResolvedValueOnce({ data: info("owner") });
    await callback(req, res);
    expect(res.redirect).toHaveBeenCalledWith(302, "/");
    expect(res.cookie).toHaveBeenCalledWith("webdev_app_session", expect.any(String), expect.objectContaining({ httpOnly: true }));
    expect(mocks.records.get("team-user").teamRole).toBe("owner");
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("owner");
    expect(mocks.post).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(TTL);
    mocks.post.mockResolvedValue({ data: info("member") });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("member");
    expect(mocks.post).toHaveBeenCalledTimes(3);
  });

  it("OAuth failure logs a whitelisted diagnostic code without issuing a session or leaking Axios tokens", async () => {
    const { registerOAuthRoutes } = await import("./_core/oauth");
    const { OAUTH_STATE_COOKIE } = await import("../shared/const");
    let callback!: (req: any, res: any) => Promise<void>;
    registerOAuthRoutes({ get: (_: string, handler: typeof callback) => { callback = handler; } } as never);
    const state = Buffer.from(JSON.stringify({ redirectUri: "https://site.example/api/oauth/callback", nonce: "nonce-test" })).toString("base64");
    const res: any = { clearCookie: vi.fn(), cookie: vi.fn(), redirect: vi.fn(), status: vi.fn(() => res), json: vi.fn() };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.post.mockRejectedValueOnce({ response: { status: 400 }, message: "secret-token", config: { data: "secret-token" } });
    await callback({ query: { code: "code-test", state }, headers: { cookie: `${OAUTH_STATE_COOKIE}=nonce-test` } }, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.cookie).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).toContain("HTTP_400");
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret-token");
  });

  it("a later OAuth login cannot be overwritten by an older refresh", async () => {
    await sdk.syncOAuthUser(info("admin"));
    vi.advanceTimersByTime(TTL);
    let finish!: (value: any) => void;
    mocks.post.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = sdk.authenticateRequest(await request());
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    const login = sdk.syncOAuthUser(info("owner"));
    finish({ data: info("member") });
    await login;
    expect((await pending).teamRole).toBe("owner");
    expect(mocks.records.get("team-user").teamRole).toBe("owner");
  });

  it("atomic refresh does not overwrite another instance's different-role login", async () => {
    mocks.post.mockImplementation(async () => {
      mocks.records.set("team-user", user("team-user", "owner"));
      return { data: info("member") };
    });
    // No local success evidence exists for the foreign writer's owner role.
    expect((await sdk.authenticateRequest(await request())).teamRole).toBeNull();
    expect(mocks.records.get("team-user").teamRole).toBe("owner");
  });

  it("cross-instance: first Preview sync never overwrites a concurrent OAuth creation", async () => {
    mocks.records.clear();
    const instanceA = new SDKServer();
    const instanceB = new SDKServer();
    let finishA!: (value: any) => void;
    mocks.post.mockImplementationOnce(() => new Promise(resolve => { finishA = resolve; }));
    const req = await request("team-user", true);
    const pendingA = instanceA.authenticateRequest(req);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));

    await instanceB.syncOAuthUser({ ...info("member"), name: "Fresh OAuth Name" });

    finishA({ data: { ...info("owner"), name: "Stale Preview Name" } });
    const resultA = await pendingA;
    // Duplicate never seeds freshness; ordinary login continues without a second call.
    expect(resultA).toMatchObject({ openId: "team-user", name: "Fresh OAuth Name", teamRole: null });
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.records.get("team-user")).toMatchObject({
      name: "Fresh OAuth Name",
      teamRole: "member",
    });

    mocks.post.mockResolvedValueOnce({ data: info("member") });
    expect((await instanceA.authenticateRequest(req)).teamRole).toBe("member");
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("cross-instance: two concurrent first Preview syncs let only one insert and seed freshness", async () => {
    mocks.records.clear();
    const instanceA = new SDKServer();
    const instanceB = new SDKServer();
    let finishA!: (value: any) => void;
    let finishB!: (value: any) => void;
    mocks.post
      .mockImplementationOnce(() => new Promise(resolve => { finishA = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishB = resolve; }));
    const req = await request("team-user", true);
    const pendingA = instanceA.authenticateRequest(req);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    const pendingB = instanceB.authenticateRequest(req);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));

    finishA({ data: info("member") });
    expect((await pendingA).teamRole).toBe("member");
    finishB({ data: info("member") });
    expect((await pendingB).teamRole).toBeNull();
  });

  it("exposes teamRole cleanly on auth.me without internal columns", async () => {
    await sdk.syncOAuthUser(info("owner"));
    const req = await request();
    const { createContext } = await import("./_core/context");
    const { appRouter } = await import("./routers");
    const ctx = await createContext({ req, res: {} } as never);
    const me = await appRouter.createCaller(ctx).auth.me();
    expect(me).toMatchObject({ openId: "team-user", teamRole: "owner", role: "user" });
    expect(me && "teamRoleRevision" in me).toBe(false);
  });

  it("keeps personal and team account evidence isolated", async () => {
    await sdk.syncOAuthUser(info("admin"));
    await sdk.syncOAuthUser(info(null, "personal-user"));
    expect((await sdk.authenticateRequest(await request("personal-user"))).teamRole).toBeNull();
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("admin");
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("does not confuse a successful fake-clock timestamp of zero with cold start", async () => {
    vi.setSystemTime(0);
    await sdk.syncOAuthUser(info("admin"));
    const req = await request();
    vi.advanceTimersByTime(TTL);
    mocks.post.mockRejectedValue({ response: { status: 503 } });
    expect((await sdk.authenticateRequest(req)).teamRole).toBe("admin");
    vi.advanceTimersByTime(MAX_STALE - TTL + 1);
    expect((await sdk.authenticateRequest(req)).teamRole).toBeNull();
  });

  it.each([403, "identity-mismatch"])("does not grant stale privilege for non-transient failure %s", async failure => {
    await sdk.syncOAuthUser(info("admin"));
    vi.advanceTimersByTime(TTL);
    if (failure === "identity-mismatch") mocks.post.mockResolvedValue({ data: info("owner", "other-user") });
    else mocks.post.mockRejectedValue({ response: { status: failure } });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBeNull();
    expect(mocks.records.get("team-user").teamRole).toBe("admin");
  });

  it("coalesces a downgrade at TTL and retains independent site-admin access", async () => {
    mocks.records.set("team-user", { ...user(), role: "admin" });
    await sdk.syncOAuthUser(info("admin"));
    vi.advanceTimersByTime(TTL);
    let finish!: (value: any) => void;
    mocks.post.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const req = await request();
    const pending = Array.from({ length: 20 }, () => sdk.authenticateRequest(req));
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    finish({ data: info(null) });
    expect((await Promise.all(pending)).every(result => result.teamRole === null && result.role === "admin")).toBe(true);
    await sdk.authenticateRequest(req);
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  it("normal and transient-failure authentication logs emit safe codes and never serialize Axios tokens", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")].map(spy => spy.mockImplementation(() => {}));
    await sdk.syncOAuthUser(info("admin"));
    vi.advanceTimersByTime(TTL);
    mocks.post.mockRejectedValue({ response: { status: 503 }, config: { data: "secret-token", headers: { Authorization: "secret-token" } }, message: "secret-token" });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("admin");
    const serialized = JSON.stringify(logs.flatMap(spy => spy.mock.calls));
    expect(serialized).toContain("HTTP_503");
    expect(serialized).not.toContain("secret-token");
  });

  it("eviction discards successful evidence instead of extending stale privilege", async () => {
    await sdk.syncOAuthUser(info("admin"));
    for (let i = 0; i < 10_000; i++) await sdk.syncOAuthUser(info("member", `cache-user-${i}`));
    mocks.post.mockRejectedValue({ response: { status: 503 } });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBeNull();
    expect(mocks.records.get("team-user").teamRole).toBe("admin");
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  it("bounds all busy flights, fails overflow closed and keeps existing flights single", async () => {
    vi.spyOn(sdk, "verifySession").mockImplementation(async token => ({ openId: token!, appId: "project-test", name: "User" }));
    const req = (id: string) => ({ path: "/api", headers: { cookie: `webdev_app_session=${id}` } } as Request);
    let finish!: (value: any) => void;
    const response = new Promise(resolve => { finish = resolve; });
    mocks.post.mockImplementation(async (_: string, payload: { jwtToken: string }) => {
      await response;
      return { data: info("member", payload.jwtToken) };
    });
    const pending: Promise<any>[] = [];
    for (let i = 0; i < 10_000; i++) {
      const id = `busy-${i}`; mocks.records.set(id, user(id));
      pending.push(sdk.authenticateRequest(req(id)));
    }
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(10_000));
    mocks.records.set("overflow", user("overflow"));
    expect((await sdk.authenticateRequest(req("overflow"))).teamRole).toBeNull();
    const joined = sdk.authenticateRequest(req("busy-0"));
    expect(mocks.post).toHaveBeenCalledTimes(10_000);
    await expect(sdk.authenticateRequest(req("new-overflow"))).rejects.toThrow("capacity");
    finish({});
    expect((await joined).teamRole).toBe("member");
    expect((await Promise.all(pending)).every(result => result.teamRole === "member")).toBe(true);
    expect(mocks.post).toHaveBeenCalledTimes(10_000);
  }, 15_000);

  it("adopts server-supplied teamRoleTtlSeconds from GetUserInfoWithJwt and clamps out-of-range values", async () => {
    await sdk.syncOAuthUser(info("admin"));
    vi.advanceTimersByTime(TTL);
    mocks.post.mockResolvedValueOnce({ data: { ...info("admin"), teamRoleTtlSeconds: 900 } });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("admin");
    expect(mocks.post).toHaveBeenCalledTimes(1);

    // 14m59s later: still within 15m server TTL, no upstream refresh.
    vi.advanceTimersByTime(14 * 60_000 + 59_000);
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("admin");
    expect(mocks.post).toHaveBeenCalledTimes(1);

    // At 15m: refreshes and clamps 10s up to minimum 60s.
    vi.advanceTimersByTime(1_000);
    mocks.post.mockResolvedValueOnce({ data: { ...info("admin"), teamRoleTtlSeconds: 10 } });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("admin");
    expect(mocks.post).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(59_000);
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("admin");
    expect(mocks.post).toHaveBeenCalledTimes(2);

    // At 60s: refreshes; invalid 0 resets back to default 5m.
    vi.advanceTimersByTime(1_000);
    mocks.post.mockResolvedValueOnce({ data: { ...info("admin"), teamRoleTtlSeconds: 0 } });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("admin");
    expect(mocks.post).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(4 * 60_000 + 59_000);
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("admin");
    expect(mocks.post).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(1_000);
    mocks.post.mockResolvedValueOnce({ data: info("member") });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("member");
    expect(mocks.post).toHaveBeenCalledTimes(4);
  });

  it("scales outage grace window with server TTL so long TTL never downgrades healthy sessions", async () => {
    // Preview first sync immediately adopts server TTL clamped to max 3600s (60m); maxStale becomes 120m.
    mocks.records.delete("team-user");
    mocks.post.mockResolvedValueOnce({ data: { ...info("owner"), teamRoleTtlSeconds: 86_400 } });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("owner");
    expect(mocks.post).toHaveBeenCalledTimes(1);

    // Cron requests omit teamRoleTtlSeconds and must not clobber instance TTL.
    mocks.post.mockResolvedValueOnce({ data: { openId: "cron_job", projectId: "project-test", name: "Cron", taskUid: "task-1" } });
    const cronReq = { path: "/api/scheduled/tick", headers: { cookie: `webdev_app_session=${await sdk.createSessionToken("cron_job")}` } } as Request;
    expect((await sdk.authenticateRequest(cronReq)).isCron).toBe(true);
    expect(mocks.post).toHaveBeenCalledTimes(2);

    // 45m (> 30m legacy maxStale, < 60m active TTL): still fresh and verified without upstream call.
    vi.advanceTimersByTime(45 * 60_000);
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("owner");
    expect(mocks.post).toHaveBeenCalledTimes(2);

    // 60m: refresh fails with 503; grace holds up to 120m.
    vi.advanceTimersByTime(15 * 60_000);
    mocks.post.mockRejectedValue({ response: { status: 503 } });
    expect((await sdk.authenticateRequest(await request())).teamRole).toBe("owner");
    expect(mocks.post).toHaveBeenCalledTimes(3);

    // 120m + 1ms: grace expires, returns null without overwriting DB.
    vi.advanceTimersByTime(60 * 60_000 + 1);
    expect((await sdk.authenticateRequest(await request())).teamRole).toBeNull();
    expect(mocks.records.get("team-user").teamRole).toBe("owner");
  });
});
