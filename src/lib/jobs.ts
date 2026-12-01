// Durable background-job runner for the admin dashboard.
//
// Every job gets a JobRun row in the database (status, timestamps, summary,
// safe error) and execution is gated by a small set of JobLock lease rows
// (one per slot), so the "max N concurrent jobs" rule survives container
// restarts and holds across multiple app replicas — unlike the previous
// process-local globalThis status.
//
// Cancellation is cooperative: cancelling sets cancelRequestedAt on the
// JobRun row and flips an in-process flag that job functions poll through
// their shouldStop checkpoints (per country / product / chunk loops). The
// job stops at the next checkpoint, the partial result is kept as the run
// detail and the status becomes "cancelled".
import { randomUUID } from "node:crypto";
import { prisma } from "./db";

export const JOB_STALE_MS = 6 * 3600 * 1000;
export const MAX_CONCURRENT_JOBS = Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS || 4));
const MAX_TEXT = 4000;

const g = globalThis as unknown as { __lidlrJobCancels?: Map<string, { cancelled: boolean }> };
const cancels: Map<string, { cancelled: boolean }> = (g.__lidlrJobCancels ??= new Map());

export type JobHandle = { cancelled: () => boolean };

export type JobStatus = {
  id: string;
  name: string;
  type: string;
  scope: string | null;
  requestedBy: string | null;
  status: "running" | "cancelling" | "succeeded" | "failed" | "cancelled";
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
// process — mark them failed so the locks can be taken again and the UI doesn't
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
  return cancels.size > 0;
}

// Tries to take one of the job-slot leases. Returns null when all slots are
// busy; otherwise the caller must run the job and finish with the returned
// release function.
async function acquireJobSlot(runId: string): Promise<(() => Promise<void>) | null> {
  for (let i = 0; i < MAX_CONCURRENT_JOBS; i++) {
    const key = `admin-${i}`;
    await prisma.jobLock.upsert({ where: { key }, create: { key }, update: {} }).catch(() => null);
    const taken = await prisma.jobLock.updateMany({
      where: { key, runId: null },
      data: { runId, takenAt: new Date() },
    });
    if (taken.count > 0) {
      return async () => {
        await prisma.jobLock.updateMany({ where: { key, runId }, data: { runId: null, takenAt: null } }).catch(() => null);
      };
    }
  }
  return null;
}

// Marks a running job for cooperative cancellation. Returns false when the
// run is not in a cancellable state.
export async function requestCancel(runId: string): Promise<boolean> {
  const run = await prisma.jobRun.findUnique({ where: { id: runId } }).catch(() => null);
  if (!run || run.status !== "running") return false;
  const entry = cancels.get(runId);
  if (entry) entry.cancelled = true;
  await prisma.jobRun.update({ where: { id: runId }, data: { cancelRequestedAt: new Date() } }).catch(() => null);
  return true;
}

// Starts a job durably: records it in the DB, runs it in the background and
// updates the row on completion. Returns false (without starting anything)
// when every job slot is busy.
export async function startAdminJob(opts: {
  name: string;
  type: string;
  scope?: string | null;
  requestedBy?: string | null;
  fn: (job: JobHandle) => Promise<string>;
}): Promise<boolean> {
  const runId = randomUUID();
  await recoverStaleRuns();
  const release = await acquireJobSlot(runId);
  if (!release) return false;
  const entry = { cancelled: false };
  cancels.set(runId, entry);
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
    cancels.delete(runId);
    throw new Error("Could not record the job run in the database");
  });
  void (async () => {
    try {
      const detail = clip(await opts.fn({ cancelled: () => entry.cancelled }));
      // a cross-replica cancel would not flip the process-local flag, so
      // re-read the row once at completion
      const row = await prisma.jobRun.findUnique({ where: { id: runId }, select: { cancelRequestedAt: true } }).catch(() => null);
      const wasCancelled = entry.cancelled || !!row?.cancelRequestedAt;
      await prisma.jobRun.update({
        where: { id: runId },
        data: {
          status: wasCancelled ? "cancelled" : "succeeded",
          finishedAt: new Date(),
          detail: wasCancelled && detail ? `${detail}\n(cancelled — partial result)` : detail,
        },
      }).catch(() => null);
    } catch (err) {
      const row = await prisma.jobRun.findUnique({ where: { id: runId }, select: { cancelRequestedAt: true } }).catch(() => null);
      const wasCancelled = entry.cancelled || !!row?.cancelRequestedAt;
      await prisma.jobRun.update({
        where: { id: runId },
        data: {
          status: wasCancelled ? "cancelled" : "failed",
          finishedAt: new Date(),
          error: wasCancelled
            ? "cancelled"
            : clip(err instanceof Error ? err.message : String(err), 1000),
        },
      }).catch(() => null);
    } finally {
      await release();
      cancels.delete(runId);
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
  cancelRequestedAt: Date | null;
  startedAt: Date;
  finishedAt: Date | null;
  detail: string | null;
  error: string | null;
}): JobStatus {
  const running = r.status === "running";
  return {
    ...r,
    status: r.status === "succeeded" ? "succeeded" : r.status === "failed" ? "failed" : r.status === "cancelled" ? "cancelled" : running && r.cancelRequestedAt ? "cancelling" : "running",
    stale: running && Date.now() - r.startedAt.getTime() > JOB_STALE_MS,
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
