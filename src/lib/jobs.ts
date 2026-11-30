// Durable background-job runner for the admin dashboard.
//
// Every job gets a JobRun row in the database (status, timestamps, summary,
// safe error) and execution is gated by a single-row JobLock lease, so the
// "one job at a time" rule survives container restarts and holds across
// multiple app replicas — unlike the previous process-local globalThis status.
import { randomUUID } from "node:crypto";
import { prisma } from "./db";

export const JOB_STALE_MS = 6 * 3600 * 1000;
const MAX_TEXT = 4000;

const g = globalThis as unknown as { __lidlrJobActive?: string | null };

export type JobStatus = {
  id: string;
  name: string;
  type: string;
  scope: string | null;
  requestedBy: string | null;
  status: "running" | "succeeded" | "failed";
  startedAt: Date;
  finishedAt: Date | null;
  detail: string | null;
  error: string | null;
  stale: boolean;
};

function clip(s: string | null | undefined, max = MAX_TEXT): string | null {
  const t = (s ?? "").trim();
  return t ? t.slice(0, max) : null;
}

// Runs older than JOB_STALE_MS with no completion are from a crashed/replaced
// process — mark them failed so the lock can be taken again and the UI doesn't
// show an eternal "running" job.
export async function recoverStaleRuns(): Promise<void> {
  await prisma.jobRun.updateMany({
    where: { status: "running", startedAt: { lt: new Date(Date.now() - JOB_STALE_MS) } },
    data: {
      status: "failed",
      finishedAt: new Date(),
      error: "stale run recovered — the process restarted or the job crashed before finishing",
    },
  }).catch(() => null);
}

export function jobRunningInProcess(): boolean {
  return !!g.__lidlrJobActive;
}

// Tries to take the admin job lease. Returns null when a job is already
// running (in this process or any other replica); otherwise the caller must
// run the job and finish with the returned release function.
async function acquireJobLock(runId: string): Promise<(() => Promise<void>) | null> {
  await prisma.jobLock.upsert({ where: { key: "admin" }, create: { key: "admin" }, update: {} }).catch(() => null);
  const taken = await prisma.jobLock.updateMany({
    where: { key: "admin", runId: null },
    data: { runId, takenAt: new Date() },
  });
  if (taken.count === 0) return null;
  return async () => {
    await prisma.jobLock.updateMany({ where: { key: "admin", runId }, data: { runId: null, takenAt: null } }).catch(() => null);
  };
}

// Starts a job durably: records it in the DB, runs it in the background and
// updates the row on completion. Returns false (without starting anything)
// when the lease is held by another run.
export async function startAdminJob(opts: {
  name: string;
  type: string;
  scope?: string | null;
  requestedBy?: string | null;
  fn: () => Promise<string>;
}): Promise<boolean> {
  const runId = randomUUID();
  if (g.__lidlrJobActive) return false;
  await recoverStaleRuns();
  const release = await acquireJobLock(runId);
  if (!release) return false;
  g.__lidlrJobActive = runId;
  await prisma.jobRun.create({
    data: {
      id: runId,
      type: opts.type,
      name: opts.name,
      scope: opts.scope ?? null,
      requestedBy: opts.requestedBy ?? null,
      status: "running",
    },
  }).catch(async () => {
    await release();
    g.__lidlrJobActive = null;
    throw new Error("Could not record the job run in the database");
  });
  void (async () => {
    try {
      const detail = clip(await opts.fn());
      await prisma.jobRun.update({
        where: { id: runId },
        data: { status: "succeeded", finishedAt: new Date(), detail },
      }).catch(() => null);
    } catch (err) {
      await prisma.jobRun.update({
        where: { id: runId },
        data: {
          status: "failed",
          finishedAt: new Date(),
          error: clip(err instanceof Error ? err.message : String(err), 1000),
        },
      }).catch(() => null);
    } finally {
      await release();
      g.__lidlrJobActive = null;
    }
  })();
  return true;
}

function toStatus(r: {
  id: string;
  type: string;
  name: string;
  scope: string | null;
  requestedBy: string | null;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  detail: string | null;
  error: string | null;
}): JobStatus {
  return {
    ...r,
    status: r.status === "succeeded" ? "succeeded" : r.status === "failed" ? "failed" : "running",
    stale: r.status === "running" && Date.now() - r.startedAt.getTime() > JOB_STALE_MS,
  };
}

export async function readJobStatus(): Promise<JobStatus | null> {
  const run = await prisma.jobRun.findFirst({ orderBy: { startedAt: "desc" } }).catch(() => null);
  return run ? toStatus(run) : null;
}

export async function recentJobRuns(limit = 10): Promise<JobStatus[]> {
  const rows = await prisma.jobRun.findMany({ orderBy: { startedAt: "desc" }, take: Math.min(limit, 50) }).catch(() => []);
  return rows.map(toStatus);
}
