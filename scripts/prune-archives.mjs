// Prune redundant page-archive snapshots to reclaim disk space.
//
// For every URL, keeps the oldest snapshot and then only those at least
// --days apart (default: ARCHIVE_MIN_INTERVAL_DAYS or 15). Everything in
// between is deleted (database row + stored files under DATA_DIR/archives).
//
//   npm run prune-archives              dry run — preview what would be deleted
//   npm run prune-archives -- --apply   delete for real
//   npm run prune-archives -- --apply --days=30   use a 30-day interval
import { PrismaClient } from "@prisma/client";
import { pruneRedundantArchives } from "../src/lib/archives.ts";

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");
const daysArg = process.argv.find((a) => a.startsWith("--days="));
const days = daysArg ? Number(daysArg.split("=")[1]) : undefined;

// Dry run: replicate the grouping logic without deleting anything.
if (!APPLY) {
  const all = await prisma.pageArchive.findMany({
    where: { status: "success", storedPath: { not: null } },
    select: { id: true, urlId: true, url: true, capturedAt: true, bytes: true },
    orderBy: [{ urlId: "asc" }, { capturedAt: "asc" }],
  });
  const minDays = days ?? Number(process.env.ARCHIVE_MIN_INTERVAL_DAYS || 15);
  const minMs = Math.max(1, minDays) * 86_400_000;
  const groups = new Map();
  for (const row of all) {
    const key = row.urlId ?? row.url;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  let kept = 0;
  let redundant = 0;
  let freedBytes = 0;
  for (const rows of groups.values()) {
    if (rows.length <= 1) { kept += rows.length; continue; }
    let lastKept = rows[0].capturedAt.getTime();
    kept++;
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].capturedAt.getTime() - lastKept >= minMs) {
        lastKept = rows[i].capturedAt.getTime();
        kept++;
      } else {
        redundant++;
        freedBytes += rows[i].bytes ?? 0;
      }
    }
  }
  console.log(`URLs: ${groups.size}  snapshots: ${all.length}  keep: ${kept}  redundant: ${redundant}`);
  console.log(`Would free: ${(freedBytes / 1024 / 1024 / 1024).toFixed(2)} GB (interval: ${minDays}d)`);
  console.log("dry run — re-run with --apply to delete.");
} else {
  const r = await pruneRedundantArchives({ minIntervalDays: days });
  console.log(`Pruned ${r.deleted} snapshot(s) across ${r.urls} URLs — ${r.kept} kept, ${(r.freedBytes / 1024 / 1024 / 1024).toFixed(2)} GB freed`);
}

await prisma.$disconnect();
process.exit(0);
