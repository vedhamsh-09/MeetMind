import { COOKIE_NAME } from "@shared/const";
import { z } from "zod";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { protectedProcedure, publicProcedure, router } from "./_core/trpc";

const INTERNAL_API = "http://127.0.0.1:8011/internal";
const meetingInput = z.object({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(160),
  date: z.string().max(60).default(""),
  participants: z.array(z.string().max(100)).max(30).default([]),
  transcript: z.string().min(30, "Add at least 30 characters of meeting notes or transcript.").max(20000),
});
const questionInput = z.object({ question: z.string().trim().min(3).max(2000) });
const workspaceInput = z.object({
  meetings: z.array(z.record(z.string(), z.unknown())).max(300),
  tasks: z.array(z.record(z.string(), z.unknown())).max(1000),
});
const mediaCreateInput = z.object({ meeting_id: z.string().min(1).max(80), title: z.string().min(1).max(160), filename: z.string().min(1).max(255), size: z.number().int().positive().max(1024 ** 3), content_type: z.string().max(100).default("application/octet-stream"), model: z.enum(["whisper-large-v3-turbo", "whisper-large-v3"]).default("whisper-large-v3-turbo"), language: z.string().max(12).nullable().default(null) });
const mediaPartInput = z.object({ job_id: z.string().uuid(), part_number: z.number().int().min(1).max(110) });
const mediaCompleteInput = z.object({ job_id: z.string().uuid(), parts: z.array(z.object({ part_number: z.number().int().min(1).max(110), etag: z.string().min(1).max(256) })).min(1).max(110) });

async function fastApi<T>(path: string, method: "GET" | "POST" | "PUT", userId?: number, body?: unknown): Promise<T> {
  let response: Response;
  const timeoutMs = path === "/analyze" || path === "/ask" ? 65000
    : path === "/media/create" || path === "/media/complete" ? 90000
    : path === "/workspace" || path === "/media/status" || path === "/media/cancel" ? 45000
    : 20000;
  try {
    response = await fetch(`${INTERNAL_API}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(userId ? { "x-meetmind-user": String(userId) } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : "UnknownError";
    console.error(`[FastAPI] ${method} request failed (${errorName}).`);
    if (errorName === "TimeoutError" || errorName === "AbortError") {
      throw new Error("The FastAPI request timed out. The service may be busy; please retry.");
    }
    throw new Error("The FastAPI service could not be reached. Please refresh and try again.");
  }
  const payload = await response.json().catch(() => ({})) as { detail?: string };
  if (!response.ok) throw new Error(payload.detail || `The FastAPI service returned ${response.status}.`);
  return payload as T;
}

export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
  }),
  meetmind: router({
    status: publicProcedure.query(() => fastApi<{
      llmConfigured: boolean; hindsightConfigured: boolean; hindsightBaseUrl: string | null;
      databaseConfigured: boolean; databaseSecretPresent: boolean; databaseError: string | null;
      databaseProvider: string | null; storageConfigured: boolean; model: string | null;
    }>("/status", "GET")),
    analyze: protectedProcedure.input(meetingInput).mutation(({ input, ctx }) =>
      fastApi<{ analysis: string; memory: { retained: boolean; message: string }; model: string }>("/analyze", "POST", ctx.user.id, input)
    ),
    ask: protectedProcedure.input(questionInput).mutation(({ input, ctx }) =>
      fastApi<{ answer: string; sources: Array<{ id: string; text: string; type: string; context: string }> }>("/ask", "POST", ctx.user.id, input)
    ),
    recall: protectedProcedure.input(questionInput).mutation(({ input, ctx }) =>
      fastApi<Array<{ id: string; text: string; type: string; context: string }>>("/recall", "POST", ctx.user.id, input)
    ),
    workspace: protectedProcedure.query(({ ctx }) =>
      fastApi<{ meetings: unknown[]; tasks: unknown[] }>("/workspace", "GET", ctx.user.id)
    ),
    saveWorkspace: protectedProcedure.input(workspaceInput).mutation(({ input, ctx }) =>
      fastApi<{ saved: boolean }>("/workspace", "PUT", ctx.user.id, input)
    ),
    mediaStatus: protectedProcedure.query(({ ctx }) => fastApi<{ databaseConfigured: boolean; databaseError: string | null; storageConfigured: boolean; ffmpegConfigured: boolean; jobs: unknown[] }>("/media/status", "GET", ctx.user.id)),
    mediaCreate: protectedProcedure.input(mediaCreateInput).mutation(({ input, ctx }) => fastApi<{ job_id: string; upload_id: string; part_size: number; parts: number }>("/media/create", "POST", ctx.user.id, input)),
    mediaSignPart: protectedProcedure.input(mediaPartInput).mutation(({ input, ctx }) => fastApi<{ url: string }>("/media/sign-part", "POST", ctx.user.id, input)),
    mediaCancel: protectedProcedure.input(mediaPartInput).mutation(({ input, ctx }) => fastApi<{ cancelled: boolean }>("/media/cancel", "POST", ctx.user.id, input)),
    mediaComplete: protectedProcedure.input(mediaCompleteInput).mutation(({ input, ctx }) => fastApi<{ job_id: string; status: string }>("/media/complete", "POST", ctx.user.id, input)),
    mediaJob: protectedProcedure.input(z.object({ job_id: z.string().uuid() })).query(({ input, ctx }) => fastApi<Record<string, unknown>>(`/media/${input.job_id}`, "GET", ctx.user.id)),
    mediaRetry: protectedProcedure.input(z.object({ job_id: z.string().uuid() })).mutation(({ input, ctx }) => fastApi<{ job_id: string; status: string }>(`/media/${input.job_id}/retry`, "POST", ctx.user.id)),
  }),
});

export type AppRouter = typeof appRouter;
