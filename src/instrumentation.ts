export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { assertAuthSecretConfigured } = await import("./lib/auth.ts");
    assertAuthSecretConfigured();
    const { startScheduler } = await import("./lib/scheduler.ts");
    startScheduler();
  }
}
