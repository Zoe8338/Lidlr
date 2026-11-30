// One-shot display store for freshly created API keys: the raw secret is
// shown on the next render of the API tab, then discarded — it can never be
// retrieved again (only the SHA-256 hash is stored in the database).
export type ApiKeyOnce = { id: number; raw: string; name: string } | null;

const g = globalThis as unknown as { __lidlrApiKeyOnce?: ApiKeyOnce };

export function setKeyOnce(v: NonNullable<ApiKeyOnce>): void {
  g.__lidlrApiKeyOnce = v;
}

export function readKeyOnce(): ApiKeyOnce {
  const v = g.__lidlrApiKeyOnce ?? null;
  g.__lidlrApiKeyOnce = null;
  return v;
}
