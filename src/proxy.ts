export interface WebshareProxy {
  id?: string;
  username: string;
  password: string;
  proxy_address: string;
  port: number;
  valid: boolean;
  country_code?: string;
  city_name?: string;
}

export interface ProxyFetchOptions {
  apiKey?: string;
  maxProxyAttempts?: number;
  listTimeoutMs?: number;
  requestTimeoutMs?: number;
  forceProxy?: boolean;
  listProxies?: () => Promise<WebshareProxy[]>;
  createDispatcher?: (proxyUrl: string) => { close?: () => Promise<unknown> };
  directFetch?: typeof fetch;
  proxyFetch?: typeof fetch;
}

const WEBSHARE_LIST_URL = 'https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=1&page_size=25';
const PROXY_CACHE_TTL_MS = 10 * 60 * 1000;

const ROTATING_USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
];

function isRetryableStatus(status: number): boolean {
  return status === 403 || status === 429 || status >= 500;
}

function buildProxyUrl(p: WebshareProxy): string {
  return `http://${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@${p.proxy_address}:${p.port}`;
}

function shuffle<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  return arr;
}

function mergeHeaders(initHeaders: HeadersInit | undefined, ua: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (initHeaders) {
    new Headers(initHeaders).forEach((value, key) => {
      headers[key] = value;
    });
  }
  headers['user-agent'] = ua;
  if (!headers['accept-language']) headers['accept-language'] = 'en-US,en;q=0.9';
  if (!headers['referer']) headers['referer'] = 'https://www.nseindia.com/';
  return headers;
}

async function materializeResponse(res: Response): Promise<Response> {
  const body = await res.arrayBuffer();
  const headers = new Headers();
  const contentType = res.headers.get('content-type');
  if (contentType) headers.set('content-type', contentType);
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export async function listWebshareProxies(
  apiKey = process.env.WEBSHARE_API_KEY || process.env.WEBSHARE_TOKEN || '',
  request: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<WebshareProxy[]> {
  if (!apiKey.trim()) return [];
  try {
    const res = await request(WEBSHARE_LIST_URL, {
      method: 'GET',
      headers: { Authorization: `Token ${apiKey.trim()}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      console.warn(JSON.stringify({ event: 'webshare_proxy_list_failed', status: res.status }));
      return [];
    }
    const json = await res.json() as { results?: WebshareProxy[] };
    return (json?.results ?? []).filter(p => Boolean(p && p.valid && p.proxy_address && p.port && p.username && p.password));
  } catch (err) {
    console.warn(JSON.stringify({
      event: 'webshare_proxy_list_error',
      error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
    }));
    return [];
  }
}

export function createRotatingProxyFetch(options: ProxyFetchOptions = {}): typeof fetch {
  let cachedProxies: WebshareProxy[] = [];
  let cacheLoadedAt = 0;
  let preferredProxyKey: string | null = null;
  let directBlocked = false;

  const proxyKey = (p: WebshareProxy) => `${p.id ?? ''}:${p.proxy_address}:${p.port}`;

  const getProxies = async (): Promise<WebshareProxy[]> => {
    const now = Date.now();
    if (cachedProxies.length && now - cacheLoadedAt < PROXY_CACHE_TTL_MS) {
      return cachedProxies;
    }
    const apiKey = options.apiKey ?? (process.env.WEBSHARE_API_KEY || process.env.WEBSHARE_TOKEN || '');
    const list = options.listProxies
      ? await options.listProxies()
      : await listWebshareProxies(apiKey, options.directFetch ?? fetch, options.listTimeoutMs ?? 15_000);
    cachedProxies = list.filter(p => Boolean(p && p.valid));
    cacheLoadedAt = now;
    return cachedProxies;
  };

  const makeDispatcher = async (proxyUrl: string) => {
    if (options.createDispatcher) return options.createDispatcher(proxyUrl);
    const { ProxyAgent } = await import('undici');
    return new ProxyAgent(proxyUrl);
  };

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const directFn = options.directFetch ?? fetch;
    const proxyFn = options.proxyFetch ?? fetch;
    const apiKey = options.apiKey ?? (process.env.WEBSHARE_API_KEY || process.env.WEBSHARE_TOKEN || '');
    const hasProxySource = Boolean(options.listProxies || apiKey.trim());
    const maxAttempts = options.maxProxyAttempts ?? 5;
    const timeoutMs = options.requestTimeoutMs ?? 30_000;
    const skipDirect = Boolean(options.forceProxy || (directBlocked && hasProxySource));

    let lastResponse: Response | null = null;
    let lastError: unknown;

    if (!skipDirect) {
      try {
        const res = await directFn(input, init);
        if (!isRetryableStatus(res.status) || !hasProxySource) {
          return res;
        }
        lastResponse = res;
        if (res.status === 403) directBlocked = true;
        console.warn(JSON.stringify({
          event: 'nse_direct_retryable_status',
          status: res.status,
          switchingToProxy: true,
        }));
      } catch (err) {
        lastError = err;
        if (!hasProxySource) throw err;
        console.warn(JSON.stringify({
          event: 'nse_direct_error',
          error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
          switchingToProxy: true,
        }));
      }
    }

    const proxies = await getProxies();
    if (!proxies.length) {
      if (lastResponse) return lastResponse;
      if (lastError) throw lastError;
      throw new Error('No valid Webshare proxies available');
    }

    const preferred = preferredProxyKey ? proxies.find(p => proxyKey(p) === preferredProxyKey) : undefined;
    const rest = shuffle(proxies.filter(p => !preferred || proxyKey(p) !== proxyKey(preferred)));
    const picks = (preferred ? [preferred, ...rest] : rest).slice(0, Math.min(maxAttempts, proxies.length));

    for (let i = 0; i < picks.length; i++) {
      const p = picks[i]!;
      const dispatcher = await makeDispatcher(buildProxyUrl(p));
      const ua = ROTATING_USER_AGENTS[i % ROTATING_USER_AGENTS.length]!;
      try {
        const res = await proxyFn(input, {
          ...init,
          method: init?.method ?? 'GET',
          headers: mergeHeaders(init?.headers, ua),
          // Give every proxy attempt its own fresh timeout so an earlier timeout never aborts subsequent retries.
          signal: AbortSignal.timeout(timeoutMs),
          dispatcher,
        } as RequestInit);

        // Return 2xx or 404 (real missing file/holiday) immediately after buffering so agent closes cleanly
        if (res.ok || res.status === 404) {
          preferredProxyKey = proxyKey(p);
          const materialized = await materializeResponse(res);
          console.info(JSON.stringify({
            event: 'nse_proxy_ok',
            proxyId: p.id ?? null,
            country: p.country_code ?? null,
            status: materialized.status,
            attempt: i + 1,
          }));
          return materialized;
        }

        lastResponse = await materializeResponse(res);
        if (preferredProxyKey === proxyKey(p)) preferredProxyKey = null;
        console.warn(JSON.stringify({
          event: 'nse_proxy_status_failed',
          proxyId: p.id ?? null,
          country: p.country_code ?? null,
          status: lastResponse.status,
          attempt: i + 1,
        }));
        if (!isRetryableStatus(lastResponse.status)) {
          return lastResponse;
        }
      } catch (err) {
        lastError = err;
        if (preferredProxyKey === proxyKey(p)) preferredProxyKey = null;
        console.warn(JSON.stringify({
          event: 'nse_proxy_error',
          proxyId: p.id ?? null,
          country: p.country_code ?? null,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
          attempt: i + 1,
        }));
      } finally {
        await dispatcher.close?.().catch(() => {});
      }
    }

    if (lastResponse) return lastResponse;
    throw lastError instanceof Error ? lastError : new Error(`All proxy attempts failed: ${String(lastError)}`);
  }) as typeof fetch;
}

export const defaultNseFetch: typeof fetch = createRotatingProxyFetch();
