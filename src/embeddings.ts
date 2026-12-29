export interface CloudflareCredential {
  accountId: string;
  apiToken: string;
}

export const DEFAULT_CLOUDFLARE_EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';
export const CLOUDFLARE_EMBEDDING_DIMENSION = 768;

export function loadCloudflareCredentials(env: Record<string, string | undefined> = process.env): CloudflareCredential[] {
  const credentials: CloudflareCredential[] = [];
  const primaryAccount = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const primaryToken = env.CLOUDFLARE_API_TOKEN?.trim();
  if (primaryAccount && primaryToken) {
    credentials.push({ accountId: primaryAccount, apiToken: primaryToken });
  }
  for (let i = 1; i <= 10; i++) {
    const accountId = env[`CLOUDFLARE_ACCOUNT_ID_${i}`]?.trim() || primaryAccount;
    const apiToken = env[`CLOUDFLARE_API_TOKEN_${i}`]?.trim();
    if (accountId && apiToken && !credentials.some(c => c.accountId === accountId && c.apiToken === apiToken)) {
      credentials.push({ accountId, apiToken });
    }
  }
  return credentials;
}

/**
 * Generates embeddings via Cloudflare Workers AI (default: @cf/baai/bge-base-en-v1.5, 768 dims)
 * with round-robin account rotation across configured Cloudflare credentials.
 */
export class CloudflareEmbeddings {
  private readonly credentials: CloudflareCredential[];
  public readonly model: string;
  private readonly request: typeof fetch;
  private readonly timeoutMs: number;
  private nextIndex = 0;

  constructor(options: {
    credentials?: CloudflareCredential[];
    model?: string;
    request?: typeof fetch;
    timeoutMs?: number;
  } = {}) {
    this.credentials = options.credentials ?? loadCloudflareCredentials();
    this.model = options.model ?? (process.env.CLOUDFLARE_EMBEDDING_MODEL?.trim() || DEFAULT_CLOUDFLARE_EMBEDDING_MODEL);
    this.request = options.request ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async embedQuery(text: string): Promise<number[]> {
    if (!this.credentials.length) {
      throw new Error('Cloudflare embedding credentials missing: set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN');
    }
    const input = text.trim();
    if (!input) throw new Error('Cannot embed empty text');

    const start = this.nextIndex % this.credentials.length;
    this.nextIndex = (start + 1) % this.credentials.length;
    let lastError: unknown;

    for (let attempt = 0; attempt < this.credentials.length; attempt++) {
      const cred = this.credentials[(start + attempt) % this.credentials.length]!;
      const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cred.accountId)}/ai/run/${this.model}`;
      try {
        const response = await this.request(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cred.apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text: [input] }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!response.ok) {
          const body = await response.text().catch(() => '');
          lastError = new Error(`Cloudflare embedding HTTP ${response.status}: ${body.slice(0, 240)}`);
          continue;
        }
        const json = await response.json() as {
          success?: boolean;
          result?: { data?: number[][] | number[] };
          errors?: unknown[];
        };
        const raw = json.result?.data;
        const vector: number[] | null = Array.isArray(raw?.[0])
          ? raw[0]
          : (Array.isArray(raw) && raw.every((v): v is number => typeof v === 'number') ? raw : null);
        if (!vector || !vector.length || vector.some(v => typeof v !== 'number' || !Number.isFinite(v))) {
          lastError = new Error(`Cloudflare embedding returned invalid vector (${this.model})`);
          continue;
        }
        return vector;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`Cloudflare embedding failed: ${String(lastError)}`);
  }
}
