import { setTimeout as sleep } from "node:timers/promises";
import { log } from "./log.js";

const ATTEMPTS = 4;
const BODY_ATTEMPTS = 3;

export class HttpStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

async function attempt(url: string, init: RequestInit): Promise<Response | Error> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

export async function fetchWithRetry(url: string, init: RequestInit, label: string): Promise<Response> {
  for (let i = 1; ; i++) {
    const res = await attempt(url, init);
    const failed = res instanceof Error || retryable(res.status);
    if (!failed || i === ATTEMPTS) {
      if (res instanceof Error) throw res;
      return res;
    }
    const reason = res instanceof Error ? res.message : `HTTP ${res.status}`;
    log("http.retry", { label, attempt: i, reason });
    await sleep(1000 * 2 ** i);
  }
}

export async function fetchText(url: string, init: RequestInit, label: string, bodyAttempts = BODY_ATTEMPTS): Promise<{ res: Response; text: string }> {
  for (let i = 1; ; i++) {
    const res = await fetchWithRetry(url, init, label);
    try {
      return { res, text: await res.text() };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (i >= bodyAttempts) throw new Error(`${label}: the connection dropped while reading the answer (${reason})`);
      log("http.retry", { label, attempt: i, reason: `body: ${reason}` });
      await sleep(1000 * i);
    }
  }
}

function isRead(init: RequestInit): boolean {
  return (init.method ?? "GET").toUpperCase() === "GET";
}

export async function requestJson<T>(url: string, init: RequestInit, label: string): Promise<T> {
  const { res, text } = await fetchText(url, init, label, isRead(init) ? BODY_ATTEMPTS : 1);
  if (!res.ok) throw new HttpStatusError(`${label} HTTP ${res.status}: ${text.slice(0, 500)}`, res.status);
  if (text.length === 0) return undefined as T;
  return JSON.parse(text) as T;
}
