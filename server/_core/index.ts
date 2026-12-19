import "dotenv/config";
import { spawn } from "node:child_process";
import express from "express";
import { createServer } from "http";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "./oauth";
import { publicPlatformScript } from "./publicConfig";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";

async function startServer() {
  const pythonExecutable = process.env.PYTHON_BIN || "python3";
  const fastApi = spawn(pythonExecutable, ["-m", "uvicorn", "backend.main:app", "--host", "127.0.0.1", "--port", "8011", "--log-level", "warning"], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
  });
  let shuttingDown = false;
  fastApi.on("error", error => {
    console.error("FastAPI process failed to start:", error.message);
    if (!shuttingDown) process.exit(1);
  });
  fastApi.once("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(`[FastAPI] child exited unexpectedly (code=${code ?? "unknown"}, signal=${signal ?? "none"}).`);
    process.exit(1);
  });
  process.once("exit", () => { shuttingDown = true; fastApi.kill(); });
  let apiReady = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (fastApi.exitCode !== null) throw new Error("FastAPI exited before becoming ready. Install backend/requirements.txt.");
    try {
      const response = await fetch("http://127.0.0.1:8011/internal/health", { signal: AbortSignal.timeout(500) });
      if (response.ok) { apiReady = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (!apiReady) {
    fastApi.kill();
    throw new Error("FastAPI did not become ready on its private internal port.");
  }
  const app = express();
  const server = createServer(app);
  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
  app.get("/api/platform/config.js", (_req, res) => {
    res.set("Cache-Control", "no-store").type("application/javascript").send(publicPlatformScript());
  });
  registerOAuthRoutes(app);
  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const port = Number(process.env.PORT || "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
  server.on("error", error => { console.error("Server failed:", error.message); process.exit(1); });
  server.listen(port, "0.0.0.0", () => console.log(`Server listening on port ${port}`));
}

startServer().catch(error => { console.error(error); process.exit(1); });
