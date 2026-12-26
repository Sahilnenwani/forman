import { randomBytes, timingSafeEqual } from "node:crypto";

const VALID_MS = 10 * 60_000;

export class OpenCode {
  private code: Buffer | null = null;
  private expires = 0;

  create(now = Date.now()): string {
    const text = randomBytes(24).toString("base64url");
    this.code = Buffer.from(text);
    this.expires = now + VALID_MS;
    return text;
  }

  claim(given: string, now = Date.now()): boolean {
    const wanted = this.code;
    if (!wanted || now > this.expires) return false;
    const bytes = Buffer.from(given);
    if (bytes.length !== wanted.length || !timingSafeEqual(bytes, wanted)) return false;
    this.code = null;
    return true;
  }
}
