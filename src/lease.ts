import type { Context } from "./context.js";
import { endClaim, saveClaim } from "./claim-store.js";
import { errorMessage, log } from "./log.js";
import type { ClaimFields } from "./markers.js";

export class Lease {
  private timer: NodeJS.Timeout | undefined;
  private fields: ClaimFields;

  constructor(
    private readonly ctx: Context,
    private readonly commentId: string,
    fields: ClaimFields,
  ) {
    this.fields = fields;
  }

  start(): void {
    const everyMs = (this.ctx.rules.limits.leaseMinutes * 60_000) / 3;
    this.timer = setInterval(() => void this.beat(), everyMs);
    this.timer.unref();
  }

  async setBranch(branch: string): Promise<void> {
    this.fields = { ...this.fields, branch };
    await this.beat();
  }

  async beat(): Promise<void> {
    this.fields = { ...this.fields, heartbeat: new Date().toISOString() };
    try {
      saveClaim(this.commentId, this.ctx.runId, this.fields);
    } catch (err) {
      log("lease.error", { comment: this.commentId, error: errorMessage(err) });
    }
  }

  stop(): void {
    clearInterval(this.timer);
    try {
      endClaim({ id: this.commentId, body: "", createdAt: "" });
    } catch (err) {
      log("lease.error", { comment: this.commentId, error: errorMessage(err) });
    }
  }
}
