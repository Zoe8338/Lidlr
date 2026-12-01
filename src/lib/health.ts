// System health checks for the admin Overview: database, storage, the
// translation sidecar, email delivery config and background-job state.
// Every check reports one of four states — "unknown" is deliberately
// distinguishable from "ok" (unknown is not healthy).
import fs from "node:fs";
import path from "node:path";
import { prisma } from "./db";
import { emailConfigured } from "./mail";
import { translationEnabled } from "./translate";
import { readJobStatus, JOB_STALE_MS } from "./jobs";

export type HealthState = "ok" | "warn" | "fail" | "unknown";
export type HealthCheck = { key: string; label: string; state: HealthState; detail: string };

const DATA_DIR = () => path.resolve(process.env.DATA_DIR || "data");

// Bounded walk: gives up after MAX_FILES entries so a huge data dir can never
// block a page render.
const MAX_FILES = 20000;

function dirStats(dir: string): { files: number; bytes: number; truncated: boolean } {
  let files = 0;
  let bytes = 0;
  let truncated = false;
  const walk = (d: string) => {
    if (truncated || files >= MAX_FILES) {
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files >= MAX_FILES) {
        truncated = true;
        return;
      }
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          files++;
          bytes += fs.statSync(p).size;
        } catch {
          // vanished mid-walk — ignore
        }
      }
    }
  };
  walk(dir);
  return { files, bytes, truncated };
}

function fmtGB(bytes: number): string {
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// Node's fetch reports every connection-level failure as the generic
// "fetch failed"; the actual reason (DNS, refused, timeout) sits in
// error.cause. Surface it so the admin sees what to fix.
function fetchErrText(e: unknown): string {
  const parts: string[] = [];
  if (e instanceof Error) {
    parts.push(e.message);
    const cause = (e as Error & { cause?: unknown }).cause;
    if (cause instanceof Error) {
      parts.push(cause.message);
      const code = (cause as NodeJS.ErrnoException).code;
      if (code) parts.push(code);
    } else if (cause) {
      parts.push(String(cause));
    }
  }
  return (parts.filter(Boolean).join(" — ") || "unreachable").slice(0, 160);
}

async function dbCheck(): Promise<HealthCheck> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    let size = "";
    const raw = process.env.DATABASE_URL || "";
    const file = raw.startsWith("file:") ? path.resolve(raw.slice(5)) : "";
    try {
      if (file && fs.existsSync(file)) size = ` · ${fmtGB(fs.statSync(file).size)}`;
    } catch {
      // size is informational only
    }
    return { key: "db", label: "Database", state: "ok", detail: `reachable${size}` };
  } catch (e) {
    return { key: "db", label: "Database", state: "fail", detail: e instanceof Error ? e.message : "unreachable" };
  }
}

async function storageCheck(): Promise<HealthCheck> {
  try {
    const parts = [
      ["images", "images"],
      ["leaflets", "leaflets"],
      ["manuals", "manuals"],
    ].map(([label, sub]) => {
      const s = dirStats(path.join(DATA_DIR(), sub));
      return `${s.files} ${label} files · ${fmtGB(s.bytes)}${s.truncated ? "+" : ""}`;
    });
    return { key: "storage", label: "Storage", state: "ok", detail: parts.join(" · ") };
  } catch {
    return { key: "storage", label: "Storage", state: "unknown", detail: "data directory could not be read" };
  }
}

async function translateCheck(): Promise<HealthCheck> {
  if (!translationEnabled()) {
    return { key: "translate", label: "Translation sidecar", state: "unknown", detail: "not configured (set AUTO_TRANSLATE=1 and ARGOS_URL)" };
  }
  const base = (process.env.ARGOS_URL || "").trim().replace(/\/$/, "");
  let lastErr: unknown = null;
  // Docker's embedded DNS answers EAI_AGAIN for a few seconds after a
  // compose up — retry so a container that is merely still settling doesn't
  // render as a hard failure.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`${base}/translate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ q: "test", source: "auto", target: process.env.TRANSLATE_TARGET || "en", format: "text" }),
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) return { key: "translate", label: "Translation sidecar", state: "ok", detail: `answered a test request (${base})` };
      if (r.status === 503) return { key: "translate", label: "Translation sidecar", state: "warn", detail: `reachable but still loading models (HTTP 503) — retry in a few minutes` };
      return { key: "translate", label: "Translation sidecar", state: "fail", detail: `HTTP ${r.status} from ${base}` };
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await new Promise((res) => setTimeout(res, 2000));
    }
  }
  return { key: "translate", label: "Translation sidecar", state: "fail", detail: `${fetchErrText(lastErr)} — ${base} unreachable after retries; is the lidlr-translate container up?` };
}

async function mailCheck(): Promise<HealthCheck> {
  if (!emailConfigured()) {
    return { key: "mail", label: "Email delivery", state: "unknown", detail: "no provider configured (set SMTP_HOST or RESEND_API_KEY)" };
  }
  return { key: "mail", label: "Email delivery", state: "ok", detail: "provider configured (not test-sent)" };
}

async function jobsCheck(): Promise<HealthCheck> {
  const job = await readJobStatus();
  if (!job) return { key: "jobs", label: "Background jobs", state: "unknown", detail: "no job has run yet" };
  if (job.status === "running") {
    if (job.stale) {
      return { key: "jobs", label: "Background jobs", state: "fail", detail: `“${job.name}” appears stuck (running for over ${Math.round(JOB_STALE_MS / 3600000)} h)` };
    }
    return { key: "jobs", label: "Background jobs", state: "ok", detail: `running: ${job.name}` };
  }
  if (job.status === "failed") {
    return { key: "jobs", label: "Background jobs", state: "warn", detail: `last job “${job.name}” failed` };
  }
  if (job.status === "cancelled") {
    return { key: "jobs", label: "Background jobs", state: "warn", detail: `last job “${job.name}” was cancelled` };
  }
  return { key: "jobs", label: "Background jobs", state: "ok", detail: `last job “${job.name}” succeeded` };
}

export async function systemHealth(): Promise<HealthCheck[]> {
  return Promise.all([dbCheck(), storageCheck(), translateCheck(), mailCheck(), jobsCheck()]);
}
