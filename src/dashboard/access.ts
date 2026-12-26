import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

const COOKIE = "foreman_read";
const READ_SECONDS = 12 * 60 * 60;
const WRONG_WINDOW_MS = 60_000;
const MAX_WRONG = 30;

export const MIN_TOKEN_LENGTH = 16;

function sameText(given: string, wanted: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(wanted);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function tokenMatches(given: string | string[] | undefined, token: string): boolean {
  return typeof given === "string" && sameText(given, token);
}

function signature(token: string, expires: number): string {
  return createHmac("sha256", token).update(`${COOKIE}:${expires}`).digest("base64url");
}

export function readCookie(token: string, now = Date.now()): string {
  const expires = Math.floor(now / 1000) + READ_SECONDS;
  return `${COOKIE}=${expires}.${signature(token, expires)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${READ_SECONDS}`;
}

function cookieValue(header: string | undefined): string {
  const pair = (header ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`));
  return pair ? pair.slice(COOKIE.length + 1) : "";
}

function cookieAllows(header: string | undefined, token: string, now: number): boolean {
  const match = /^(\d{1,12})\.([A-Za-z0-9_-]+)$/.exec(cookieValue(header));
  if (!match) return false;
  const expires = Number(match[1]);
  return expires * 1000 > now && sameText(match[2] ?? "", signature(token, expires));
}

export function mayRead(req: IncomingMessage, token: string, now = Date.now()): boolean {
  return cookieAllows(req.headers.cookie, token, now) || tokenMatches(req.headers["x-dashboard-token"], token);
}

export class WrongTokenLimit {
  private readonly wrong = new Map<string, { count: number; since: number }>();

  blocked(address: string, now = Date.now()): boolean {
    const seen = this.wrong.get(address);
    if (!seen) return false;
    if (now - seen.since > WRONG_WINDOW_MS) {
      this.wrong.delete(address);
      return false;
    }
    return seen.count >= MAX_WRONG;
  }

  note(address: string, now = Date.now()): void {
    const seen = this.wrong.get(address);
    if (seen && now - seen.since <= WRONG_WINDOW_MS) seen.count += 1;
    else this.wrong.set(address, { count: 1, since: now });
  }
}
