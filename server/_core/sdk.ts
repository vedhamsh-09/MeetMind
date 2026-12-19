import { AXIOS_TIMEOUT_MS, COOKIE_NAME, ONE_YEAR_MS, decodeOAuthState } from "@shared/const";
import { ForbiddenError } from "@shared/_core/errors";
import axios, { type AxiosInstance } from "axios";
import { parse as parseCookieHeader } from "cookie";
import type { Request } from "express";
import { SignJWT, jwtVerify } from "jose";
import type { User } from "../../drizzle/schema";
import * as db from "../db";
import { ENV } from "./env";
import type {
  ExchangeTokenRequest,
  ExchangeTokenResponse,
  GetUserInfoResponse,
  GetUserInfoWithJwtRequest,
  GetUserInfoWithJwtResponse,
} from "./types/manusTypes";
// Utility function
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

export type SessionPayload = {
  openId: string;
  appId: string;
  name: string;
};

const EXCHANGE_TOKEN_PATH = `/webdev.v1.WebDevAuthPublicService/ExchangeToken`;
const GET_USER_INFO_PATH = `/webdev.v1.WebDevAuthPublicService/GetUserInfo`;
const GET_USER_INFO_WITH_JWT_PATH = `/webdev.v1.WebDevAuthPublicService/GetUserInfoWithJwt`;

const TEAM_ROLE_DEFAULT_TTL_MS = 5 * 60_000;
const TEAM_ROLE_MIN_TTL_MS = 60_000;
const TEAM_ROLE_MAX_TTL_MS = 60 * 60_000;
const TEAM_ROLE_MIN_MAX_STALE_MS = 30 * 60_000;
const TEAM_ROLE_RETRY_MS = 30_000;
const TEAM_ROLE_CACHE_LIMIT = 10_000;
const resolveTeamRoleTtlMs = (rawSeconds: unknown): number => {
  if (typeof rawSeconds !== "number" || !Number.isFinite(rawSeconds) || rawSeconds <= 0) {
    return TEAM_ROLE_DEFAULT_TTL_MS;
  }
  return Math.min(
    TEAM_ROLE_MAX_TTL_MS,
    Math.max(TEAM_ROLE_MIN_TTL_MS, Math.round(rawSeconds * 1000)),
  );
};
type TeamRoleState = {
  role: string | null;
  lastSuccess?: number;
  retryAt: number;
  inFlight?: Promise<void>;
  pendingLogins?: number;
};
const normalizeTeamRole = (role: unknown): string | null => {
  if (!isNonEmptyString(role)) return null;
  return role === "owner" || role === "admin" ? role : "member";
};
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,40}$/;

function getHttpStatus(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

/** Extract a whitelisted diagnostic code without logging message, config, tokens, or SQL params. */
export function classifyAuthError(error: unknown): string {
  const httpStatus = getHttpStatus(error);
  if (httpStatus !== undefined) return `HTTP_${httpStatus}`;
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const candidate = current as { code?: unknown; errno?: unknown; statusCode?: unknown; cause?: unknown };
    if (typeof candidate.code === "string" && SAFE_ERROR_CODE_RE.test(candidate.code)) {
      return candidate.code;
    }
    if (typeof candidate.errno === "number" && Number.isInteger(candidate.errno)) {
      return `ERRNO_${candidate.errno}`;
    }
    if (
      typeof candidate.statusCode === "number" &&
      Number.isInteger(candidate.statusCode) &&
      candidate.statusCode >= 400 &&
      candidate.statusCode <= 599
    ) {
      return `APP_${candidate.statusCode}`;
    }
    current = candidate.cause;
  }
  return "UNKNOWN";
}

class OAuthService {
  constructor(private client: ReturnType<typeof axios.create>) {
    console.log("[OAuth] Initialized with baseURL:", ENV.oAuthServerUrl);
    if (!ENV.oAuthServerUrl) {
      console.error(
        "[OAuth] ERROR: MANUS_OAUTH_API_URL is not configured! Set MANUS_OAUTH_API_URL environment variable."
      );
    }
  }

  private decodeState(state: string): string {
    return decodeOAuthState(state).redirectUri;
  }

  async getTokenByCode(
    code: string,
    state: string
  ): Promise<ExchangeTokenResponse> {
    const payload: ExchangeTokenRequest = {
      clientId: ENV.appId,
      grantType: "authorization_code",
      code,
      redirectUri: this.decodeState(state),
    };

    const { data } = await this.client.post<ExchangeTokenResponse>(
      EXCHANGE_TOKEN_PATH,
      payload
    );

    return data;
  }

  async getUserInfoByToken(
    token: ExchangeTokenResponse
  ): Promise<GetUserInfoResponse> {
    const { data } = await this.client.post<GetUserInfoResponse>(
      GET_USER_INFO_PATH,
      {
        accessToken: token.accessToken,
      }
    );

    return data;
  }
}

const createOAuthHttpClient = (): AxiosInstance =>
  axios.create({
    baseURL: ENV.oAuthServerUrl,
    timeout: AXIOS_TIMEOUT_MS,
  });

export class SDKServer {
  private readonly client: AxiosInstance;
  private readonly oauthService: OAuthService;
  // Per-process freshness evidence, not a source of cross-instance identity.
  // Busy entries are pinned: eviction must not permit duplicate upstream calls.
  private readonly teamRoles = new Map<string, TeamRoleState>();
  private teamRoleTtlMs = TEAM_ROLE_DEFAULT_TTL_MS;

  constructor(client: AxiosInstance = createOAuthHttpClient()) {
    this.client = client;
    this.oauthService = new OAuthService(this.client);
  }

  private applyServerTeamRoleTtl(rawSeconds: unknown) {
    this.teamRoleTtlMs = resolveTeamRoleTtlMs(rawSeconds);
  }

  private getTeamRoleMaxStaleMs(): number {
    return Math.max(TEAM_ROLE_MIN_MAX_STALE_MS, this.teamRoleTtlMs * 2);
  }

  private roleState(openId: string): TeamRoleState | undefined {
    let state = this.teamRoles.get(openId);
    if (state) {
      this.teamRoles.delete(openId);
      this.teamRoles.set(openId, state);
      return state;
    }
    if (this.teamRoles.size >= TEAM_ROLE_CACHE_LIMIT) {
      for (const [id, entry] of this.teamRoles) {
        if (!entry.inFlight && !entry.pendingLogins) { this.teamRoles.delete(id); break; }
      }
      if (this.teamRoles.size >= TEAM_ROLE_CACHE_LIMIT) return undefined;
    }
    state = { role: null, retryAt: 0 };
    this.teamRoles.set(openId, state);
    return state;
  }

  private async runRoleSync(state: TeamRoleState, work: () => Promise<void>) {
    // Install the flight before work runs, including synchronous mock clients.
    const flight = Promise.resolve().then(work);
    state.inFlight = flight;
    try { await flight; } catch (error) {
      state.retryAt = Date.now() + TEAM_ROLE_RETRY_MS;
      throw error;
    } finally {
      if (state.inFlight === flight) state.inFlight = undefined;
    }
  }

  async syncOAuthUser(userInfo: GetUserInfoResponse): Promise<void> {
    if (!isNonEmptyString(userInfo.openId)) throw ForbiddenError("User identity missing");
    const state = this.roleState(userInfo.openId);
    if (!state) throw ForbiddenError("User sync capacity exceeded");
    // A login supersedes an old refresh, but must wait until that writer settles.
    state.pendingLogins = (state.pendingLogins ?? 0) + 1;
    try {
      while (state.inFlight) await state.inFlight.catch(() => {});
      await this.runRoleSync(state, async () => {
        const teamRole = normalizeTeamRole(userInfo.teamRole);
        // Accept in this lane, before writing: a failed login must not revive old evidence.
        state.lastSuccess = undefined;
        await db.upsertUser({
          openId: userInfo.openId,
          name: userInfo.name || null,
          email: userInfo.email ?? null,
          loginMethod: userInfo.loginMethod ?? userInfo.platform ?? null,
          teamRole,
          lastSignedIn: new Date(),
        });
        state.role = teamRole;
        state.lastSuccess = Date.now();
        state.retryAt = 0;
      });
    } finally { state.pendingLogins--; }
  }

  private async refreshTeamRole(openId: string, jwtToken: string, state: TeamRoleState) {
    if (state.inFlight) return state.inFlight;
    if (Date.now() < state.retryAt) return;
    await this.runRoleSync(state, async () => {
      // Re-read after joining the lane; never refresh from a stale request snapshot.
      const current = await db.getUserByOpenId(openId);
      if (!current) return;
      const currentRole = normalizeTeamRole(current.teamRole);
      if (!currentRole) {
        state.lastSuccess = undefined;
        state.role = null;
        return;
      }
      if (state.role !== currentRole) {
        state.lastSuccess = undefined;
        state.role = currentRole;
      }
      if (state.lastSuccess !== undefined && Date.now() - state.lastSuccess < this.teamRoleTtlMs) return;
      let teamRole: string | null;
      let success = false;
      try {
        const info = await this.getUserInfoWithJwt(jwtToken);
        if (info.openId !== openId) {
          state.lastSuccess = undefined;
          state.retryAt = Date.now() + TEAM_ROLE_RETRY_MS;
          console.warn("[Auth] Team role identity mismatch");
          return;
        }
        this.applyServerTeamRoleTtl(info.teamRoleTtlSeconds);
        teamRole = normalizeTeamRole(info.teamRole);
        success = true;
      } catch (error) {
        const status = getHttpStatus(error);
        if (status === 401) {
          teamRole = null;
        } else {
          if (status !== undefined && status < 500) {
            state.lastSuccess = undefined;
          }
          state.retryAt = Date.now() + TEAM_ROLE_RETRY_MS;
          console.warn(`[Auth] Team role verification unavailable (${classifyAuthError(error)})`);
          return;
        }
      }
      // Unchanged canonical role: skip DB write so other instances retain their TTL.
      if (success && teamRole === currentRole && current.teamRole === teamRole) {
        state.role = currentRole;
        state.lastSuccess = Date.now();
        state.retryAt = 0;
        return;
      }
      // A definitive role change or 401 supersedes old evidence before persisting:
      // pure upstream transient failures return above and retain their bounded grace.
      state.lastSuccess = undefined;
      await db.updateUserTeamRole(
        openId,
        current.teamRole ?? null,
        teamRole,
        new Date(),
      );
      const updated = await db.getUserByOpenId(openId);
      const committedRole = normalizeTeamRole(updated?.teamRole);
      state.role = committedRole;
      // Establish freshness only when persisted role matches this verified result.
      state.lastSuccess = success && committedRole === teamRole ? Date.now() : undefined;
      state.retryAt = 0;
    });
  }

  private deriveLoginMethod(
    platforms: unknown,
    fallback: string | null | undefined
  ): string | null {
    if (fallback && fallback.length > 0) return fallback;
    if (!Array.isArray(platforms) || platforms.length === 0) return null;
    const set = new Set<string>(
      platforms.filter((p): p is string => typeof p === "string")
    );
    if (set.has("REGISTERED_PLATFORM_EMAIL")) return "email";
    if (set.has("REGISTERED_PLATFORM_GOOGLE")) return "google";
    if (set.has("REGISTERED_PLATFORM_APPLE")) return "apple";
    if (
      set.has("REGISTERED_PLATFORM_MICROSOFT") ||
      set.has("REGISTERED_PLATFORM_AZURE")
    )
      return "microsoft";
    if (set.has("REGISTERED_PLATFORM_GITHUB")) return "github";
    const first = Array.from(set)[0];
    return first ? first.toLowerCase() : null;
  }

  /**
   * Exchange OAuth authorization code for access token
   * @example
   * const tokenResponse = await sdk.exchangeCodeForToken(code, state);
   */
  async exchangeCodeForToken(
    code: string,
    state: string
  ): Promise<ExchangeTokenResponse> {
    return this.oauthService.getTokenByCode(code, state);
  }

  /**
   * Get user information using access token
   * @example
   * const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);
   */
  async getUserInfo(accessToken: string): Promise<GetUserInfoResponse> {
    const data = await this.oauthService.getUserInfoByToken({
      accessToken,
    } as ExchangeTokenResponse);
    const loginMethod = this.deriveLoginMethod(
      (data as any)?.platforms,
      (data as any)?.platform ?? data.platform ?? null
    );
    return {
      ...(data as any),
      platform: loginMethod,
      loginMethod,
    } as GetUserInfoResponse;
  }

  private parseCookies(cookieHeader: string | undefined) {
    if (!cookieHeader) {
      return new Map<string, string>();
    }

    const parsed = parseCookieHeader(cookieHeader);
    return new Map(Object.entries(parsed));
  }

  private getSessionSecret() {
    const secret = ENV.cookieSecret;
    if (!secret) throw new Error("MANUS_JWT_SECRET is unavailable");
    return new TextEncoder().encode(secret);
  }

  /**
   * Create a session token for a Manus user openId
   * @example
   * const sessionToken = await sdk.createSessionToken(userInfo.openId);
   */
  async createSessionToken(
    openId: string,
    options: { expiresInMs?: number; name?: string } = {}
  ): Promise<string> {
    return this.signSession(
      {
        openId,
        appId: ENV.appId,
        name: options.name || "",
      },
      options
    );
  }

  async signSession(
    payload: SessionPayload,
    options: { expiresInMs?: number } = {}
  ): Promise<string> {
    const issuedAt = Date.now();
    const expiresInMs = options.expiresInMs ?? ONE_YEAR_MS;
    const expirationSeconds = Math.floor((issuedAt + expiresInMs) / 1000);
    const secretKey = this.getSessionSecret();

    return new SignJWT({
      openId: payload.openId,
      appId: payload.appId,
      name: payload.name,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt(Math.floor(issuedAt / 1000))
      .setExpirationTime(expirationSeconds)
      .sign(secretKey);
  }

  async verifySession(
    cookieValue: string | undefined | null
  ): Promise<{ openId: string; appId: string; name: string } | null> {
    if (!cookieValue) {
      console.warn("[Auth] Missing session cookie");
      return null;
    }

    try {
      const secretKey = this.getSessionSecret();
      const { payload } = await jwtVerify(cookieValue, secretKey, {
        algorithms: ["HS256"],
      });
      const { openId, appId, name } = payload as Record<string, unknown>;

      if (
        !isNonEmptyString(openId) ||
        (!isNonEmptyString(appId) || appId !== ENV.appId) ||
        typeof name !== "string"
      ) {
        console.warn("[Auth] Session payload missing required fields");
        return null;
      }

      return {
        openId,
        appId,
        name,
      };
    } catch (error) {
      console.warn(`[Auth] Session verification failed (${classifyAuthError(error)})`);
      return null;
    }
  }

  async getUserInfoWithJwt(
    jwtToken: string
  ): Promise<GetUserInfoWithJwtResponse> {
    const payload: GetUserInfoWithJwtRequest = {
      jwtToken,
      projectId: ENV.appId,
    };

    const { data } = await this.client.post<GetUserInfoWithJwtResponse>(
      GET_USER_INFO_WITH_JWT_PATH,
      payload
    );

    const loginMethod = this.deriveLoginMethod(
      (data as any)?.platforms,
      (data as any)?.platform ?? data.platform ?? null
    );
    return {
      ...(data as any),
      platform: loginMethod,
      loginMethod,
    } as GetUserInfoWithJwtResponse;
  }

  async authenticateRequest(req: Request): Promise<AuthenticatedUser> {
    // 1. Prefer the session cookie (regular OAuth login).
    const cookies = this.parseCookies(req.headers.cookie);
    let sessionToken = cookies.get(COOKIE_NAME);
    if (!sessionToken && req.path.startsWith("/api/scheduled/")) {
      const ticket = cookies.get("app_session_id");
      const identity = await this.verifySession(ticket);
      if (identity?.openId.startsWith(CRON_OPEN_ID_PREFIX)) sessionToken = ticket;
    }

    // 2. Fallback to the Authorization header (Preview auto-login via
    //    sessionStorage), used when the browser blocks iframe cookies such as
    //    Safari ITP, private browsing, or iOS/Android WebView.
    if (!sessionToken) {
      const authHeader = req.headers.authorization;
      if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
        sessionToken = authHeader.slice(7);
      }
    }

    const session = await this.verifySession(sessionToken);

    if (!session) {
      throw ForbiddenError("Invalid session cookie");
    }

    if (session.openId.startsWith(CRON_OPEN_ID_PREFIX)) {
      const userInfo = await this.getUserInfoWithJwt(sessionToken ?? "");
      const taskUid = userInfo.taskUid ?? null;
      if (!taskUid) {
        throw ForbiddenError("Cron session missing task_uid");
      }
      return buildCronUser(userInfo);
    }

    const sessionUserId = session.openId;
    const signedInAt = new Date();
    let user = await db.getUserByOpenId(sessionUserId);
    let didFirstSync = false;
    let needsReread = false;

    // If user not in DB, sync from OAuth server automatically
    if (!user) {
      const state = this.roleState(sessionUserId);
      if (!state) throw ForbiddenError("User sync capacity exceeded");
      try {
        if (state.inFlight) {
          await state.inFlight;
        } else if (Date.now() < state.retryAt) {
          if (!(await db.getUserByOpenId(sessionUserId))) {
            state.lastSuccess = undefined;
            throw ForbiddenError("User sync temporarily unavailable");
          }
        } else {
          await this.runRoleSync(state, async () => {
            if (await db.getUserByOpenId(sessionUserId)) return;
            // Confirmed absent in the serialized lane: discard prior evidence before lookup.
            state.lastSuccess = undefined;
            didFirstSync = true;
            const userInfo = await this.getUserInfoWithJwt(sessionToken ?? "");
            if (userInfo.openId !== sessionUserId) throw ForbiddenError("User identity mismatch");
            this.applyServerTeamRoleTtl(userInfo.teamRoleTtlSeconds);
            const teamRole = normalizeTeamRole(userInfo.teamRole);
            const { inserted } = await db.createUserIfAbsent({
              openId: sessionUserId,
              name: userInfo.name || null,
              email: userInfo.email ?? null,
              loginMethod: userInfo.loginMethod ?? userInfo.platform ?? null,
              teamRole,
              lastSignedIn: signedInAt,
            });
            if (inserted) {
              state.role = teamRole;
              state.lastSuccess = Date.now();
            } else {
              const winner = await db.getUserByOpenId(sessionUserId);
              state.role = normalizeTeamRole(winner?.teamRole);
              state.lastSuccess = undefined;
            }
            state.retryAt = 0;
          });
        }
        user = await db.getUserByOpenId(sessionUserId);
      } catch (error) {
        console.error(`[Auth] Failed to sync user from OAuth (${classifyAuthError(error)})`);
        throw ForbiddenError("Failed to sync user info");
      }
    }

    if (!user) {
      throw ForbiddenError("User not found");
    }

    let state = this.teamRoles.get(sessionUserId);
    if (state?.inFlight) {
      needsReread = true;
      await state.inFlight;
    }
    const initialRole = normalizeTeamRole(user.teamRole);
    if (!didFirstSync && initialRole) {
      const isFreshSnapshot =
        state?.lastSuccess !== undefined &&
        state.role === initialRole &&
        user.teamRole === initialRole &&
        Date.now() - state.lastSuccess < this.teamRoleTtlMs;
      if (!isFreshSnapshot) {
        state = this.roleState(sessionUserId);
        if (state && (state.inFlight || Date.now() >= state.retryAt)) {
          needsReread = true;
          await this.refreshTeamRole(sessionUserId, sessionToken ?? "", state);
        }
      }
    }

    await db.upsertUser({
      openId: user.openId,
      lastSignedIn: signedInAt,
    });

    // Re-read only when this request awaited a flight or ran a refresh.
    state = this.teamRoles.get(sessionUserId);
    while (state?.inFlight) {
      needsReread = true;
      await state.inFlight;
      state = this.teamRoles.get(sessionUserId);
    }
    if (needsReread) {
      user = await db.getUserByOpenId(sessionUserId);
      if (!user) throw ForbiddenError("User not found");
    }
    const role = normalizeTeamRole(user.teamRole);
    state = this.teamRoles.get(sessionUserId);
    const verified =
      state?.lastSuccess !== undefined &&
      state.role === role &&
      Date.now() - state.lastSuccess <= this.getTeamRoleMaxStaleMs();
    return { ...user, teamRole: role && verified ? role : null };
  }
}

const CRON_OPEN_ID_PREFIX = "cron_";

/** Result of `sdk.authenticateRequest`. Cron callbacks set `isCron=true` and `taskUid`; see `the Webdev skill references/scheduled-work.md`. */
export type AuthenticatedUser = User & {
  taskUid?: string;
  isCron?: boolean;
};

function buildCronUser(
  userInfo: GetUserInfoWithJwtResponse
): AuthenticatedUser {
  const now = new Date();
  return {
    id: -1,
    openId: userInfo.openId,
    name: userInfo.name || "Manus Scheduled Task",
    email: null,
    loginMethod: null,
    teamRole: null,
    role: "user",
    createdAt: now,
    updatedAt: now,
    lastSignedIn: now,
    taskUid: userInfo.taskUid ?? undefined,
    isCron: true,
  };
}

export const sdk = new SDKServer();
