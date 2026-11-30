"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { guardAdmin } from "@/lib/admin";
import { recordAudit } from "@/lib/audit";
import { sendMail } from "@/lib/mail";
import { setFlash } from "./flash";

// ---- System diagnostics (operations) -----------------------------------------

// Safe diagnostic check: SQLite integrity verification. No arbitrary SQL —
// this is a fixed, read-only pragma.
export async function adminCheckDb(formData: FormData) {
  const admin = await guardAdmin("system");
  try {
    const rows = (await prisma.$queryRawUnsafe("PRAGMA integrity_check")) as Array<{ integrity_check?: string }>;
    const result = rows[0]?.integrity_check ?? "unknown";
    await recordAudit({ actor: admin.email, action: "system.db.check", target: "database", detail: `integrity_check: ${result}` });
    setFlash(result === "ok" ? "Database integrity check passed (ok)." : `Database integrity check returned: ${result}`, result === "ok");
  } catch (err) {
    setFlash(`Integrity check failed: ${err instanceof Error ? err.message : String(err)}`, false);
  }
  revalidatePath("/admin");
}

// Sends a test email to the signed-in admin using the configured provider.
export async function adminSendTestEmail(formData: FormData) {
  const admin = await guardAdmin("notifications");
  try {
    const ok = await sendMail(admin.email, "Lidlr · test email", "This is a test notification from your Lidlr admin dashboard. If you can read this, email delivery works.");
    setFlash(ok ? `Test email sent to ${admin.email} — check the inbox (and spam folder).` : "Email send failed — check the provider configuration (SMTP_HOST/RESEND_API_KEY) in the server logs.", ok);
  } catch (err) {
    setFlash(`Test email failed: ${err instanceof Error ? err.message : String(err)}`, false);
  }
  revalidatePath("/admin");
}
