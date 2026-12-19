import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import fs from "node:fs";

const query = vi.hoisted(() => ({
  values: vi.fn(),
  conflict: vi.fn(),
  insertDirect: vi.fn(),
  set: vi.fn(),
  where: vi.fn(),
}));
vi.mock("mysql2/promise", () => ({ default: { createPool: () => ({ query: vi.fn(), execute: vi.fn() }) } }));
vi.mock("drizzle-orm/mysql2", () => ({ drizzle: () => ({
  insert: () => ({
    values: (value: any) => {
      query.values(value);
      return {
        onDuplicateKeyUpdate: (arg: any) => query.conflict(arg),
        then: (resolve: any, reject: any) => Promise.resolve().then(() => query.insertDirect(value)).then(resolve, reject),
      };
    },
  }),
  update: () => ({ set: (value: any) => { query.set(value); return { where: query.where }; } }),
}) }));

let db: typeof import("./db");
beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks();
  // Mock driver never opens a socket; this is not a database migration test.
  vi.stubEnv("DATABASE_URL", "mysql://mock.invalid/isolated_unit_test");
  vi.stubEnv("OWNER_OPEN_ID", "site-owner");
  query.where.mockResolvedValue([{ affectedRows: 1 }, undefined]);
  db = await import("./db");
});
afterEach(() => vi.unstubAllEnvs());

describe("nullable team role persistence", () => {
  it.each([undefined, null, "member", "admin", "owner"])("upsert role %s obeys undefined-preserve/null-clear", async teamRole => {
    await db.upsertUser({ openId: "test-user", teamRole });
    const values = query.values.mock.calls[0][0];
    const update = query.conflict.mock.calls[0][0].set;
    if (teamRole === undefined) {
      expect(values).not.toHaveProperty("teamRole");
      expect(update).not.toHaveProperty("teamRole");
    } else {
      expect(values.teamRole).toBe(teamRole);
      expect(update.teamRole).toBe(teamRole);
    }
  });

  it("retains site-admin and lastSignedIn semantics independent of teamRole", async () => {
    const date = new Date("2026-01-01T00:00:00Z");
    await db.upsertUser({ openId: "site-owner", teamRole: "member", lastSignedIn: date });
    expect(query.conflict.mock.calls[0][0].set).toMatchObject({ role: "admin", teamRole: "member", lastSignedIn: date });
  });

  it("createUserIfAbsent inserts without onDuplicateKeyUpdate, handles ER_DUP_ENTRY cleanly, and rethrows other errors", async () => {
    const created = await db.createUserIfAbsent({ openId: "site-owner", teamRole: "owner", name: "Alice" });
    expect(created).toEqual({ inserted: true });
    expect(query.conflict).not.toHaveBeenCalled();
    expect(query.insertDirect).toHaveBeenCalledWith(expect.objectContaining({
      openId: "site-owner",
      role: "admin",
      teamRole: "owner",
    }));

    query.insertDirect.mockRejectedValueOnce({ code: "ER_DUP_ENTRY" });
    expect(await db.createUserIfAbsent({ openId: "site-owner", teamRole: "member" })).toEqual({ inserted: false });

    query.insertDirect.mockRejectedValueOnce({ message: "Failed query", cause: { errno: 1062 } });
    expect(await db.createUserIfAbsent({ openId: "site-owner", teamRole: "member" })).toEqual({ inserted: false });

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    query.insertDirect.mockRejectedValueOnce({ message: "Failed query", cause: { code: "ER_BAD_FIELD_ERROR", errno: 1054 } });
    await expect(db.createUserIfAbsent({ openId: "site-owner", teamRole: "member" })).rejects.toMatchObject({ cause: { errno: 1054 } });
    log.mockRestore();
  });

  it("write failure logs emit whitelisted driver codes without leaking SQL params or email", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const leakedEmail = "sensitive-user@example.test";

    query.conflict.mockRejectedValueOnce(Object.assign(
      new Error(`Failed query: insert into users (email) values (?)\nparams: ${leakedEmail}`),
      { params: [leakedEmail], cause: { code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205 } },
    ));
    await expect(db.upsertUser({ openId: "u1", teamRole: "admin", email: leakedEmail })).rejects.toThrow();

    query.insertDirect.mockRejectedValueOnce(Object.assign(
      new Error(`Failed query: insert into users (email) values (?)\nparams: ${leakedEmail}`),
      { params: [leakedEmail], cause: { code: "ER_BAD_FIELD_ERROR", errno: 1054 } },
    ));
    await expect(db.createUserIfAbsent({ openId: "u2", teamRole: "member", email: leakedEmail })).rejects.toThrow();

    const output = JSON.stringify(log.mock.calls);
    expect(output).toContain("ER_LOCK_WAIT_TIMEOUT");
    expect(output).toContain("ER_BAD_FIELD_ERROR");
    expect(output).not.toContain(leakedEmail);
    log.mockRestore();
  });

  it.each([null, "admin"])("conditions a refresh on openId and observed role %s and checks affectedRows", async previous => {
    const date = new Date("2026-01-01T00:00:00Z");
    expect(await db.updateUserTeamRole("test-user", previous, "member", date)).toEqual({ updated: true });
    expect(query.set).toHaveBeenCalledWith({ teamRole: "member", lastSignedIn: date });
    const sql = new MySqlDialect().sqlToQuery(query.where.mock.calls[0][0]);
    expect(sql.sql).toContain("`users`.`openId` = ?");
    expect(sql.params).toContain("test-user");
    expect(sql.sql).toContain(previous === null ? "`users`.`teamRole` is null" : "`users`.`teamRole` = ?");
    if (previous !== null) expect(sql.params).toContain(previous);

    query.where.mockResolvedValueOnce([{ affectedRows: 0 }, undefined]);
    expect(await db.updateUserTeamRole("test-user", previous, null, date)).toEqual({ updated: false });
  });

  it("keeps initial SQL, snapshot and ORM columns aligned with single nullable teamRole", async () => {
    const { users } = await import("../drizzle/schema");
    const snapshot = JSON.parse(fs.readFileSync(new URL("../drizzle/meta/0000_snapshot.json", import.meta.url), "utf8"));
    const sql = fs.readFileSync(new URL("../drizzle/0000_initial_users.sql", import.meta.url), "utf8");
    expect(users.teamRole.getSQLType()).toBe("varchar(64)");
    expect(users.teamRole.notNull).toBe(false);
    expect(users.teamRole.hasDefault).toBe(false);
    expect(snapshot.tables.users.columns.teamRole).toMatchObject({ type: "varchar(64)", notNull: false });
    expect(sql).toMatch(/`teamRole` varchar\(64\),/);
    expect("teamRoleRevision" in users).toBe(false);
    expect(snapshot.tables.users.columns).not.toHaveProperty("teamRoleRevision");
    expect(sql).not.toContain("teamRoleRevision");
  });
});
