import { HTTP_RETRIES, HTTP_TIMEOUT_MS } from "./config.js";

export class HttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryAfterMs: number | null;

  constructor(status: number, body: string, retryAfterMs: number | null) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 30_000);
  }
  const when = Date.parse(header);
  if (Number.isFinite(when)) {
    return Math.max(0, Math.min(when - Date.now(), 30_000));
  }
  return null;
}

export async function fetchJson<T>(
  url: string,
  init: RequestInit = {},
  retries = HTTP_RETRIES,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        ...init,
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      if (response.ok) {
        if (text.trim() === "") {
          return {} as T;
        }
        return JSON.parse(text) as T;
      }
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      const retryable =
        response.status === 429 ||
        response.status === 503 ||
        response.status === 502 ||
        response.status === 504;
      if (retryable && attempt < retries) {
        const backoff = retryAfterMs ?? Math.min(1000 * 2 ** attempt, 8000);
        await sleep(backoff);
        continue;
      }
      throw new HttpError(response.status, text, retryAfterMs);
    } catch (error) {
      lastError = error;
      const aborted =
        error instanceof Error &&
        (error.name === "AbortError" || error.message.includes("aborted"));
      const network = error instanceof TypeError;
      if ((aborted || network) && attempt < retries) {
        await sleep(Math.min(500 * 2 ** attempt, 4000));
        continue;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
