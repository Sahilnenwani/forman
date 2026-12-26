import type { Context } from "./context.js";
import { firstTime } from "./db.js";
import { botLogin, type Review } from "./github/client.js";
import { addJournal } from "./journal.js";
import { errorMessage, log } from "./log.js";
import type { LabelAdded, Ticket } from "./types.js";

const REVIEW_WORDS: Record<string, string> = {
  APPROVED: "approved the pull request",
  CHANGES_REQUESTED: "requested changes on the pull request",
};

function latestAdds(added: LabelAdded[], wanted: string[]): LabelAdded[] {
  const names = new Set(wanted.map((l) => l.toLowerCase()));
  const latest = new Map<string, LabelAdded>();
  for (const a of [...added].sort((x, y) => x.at.localeCompare(y.at))) {
    if (names.has(a.label.toLowerCase())) latest.set(a.label.toLowerCase(), a);
  }
  return [...latest.values()];
}

export async function recordOptIn(ctx: Context, ticket: Ticket): Promise<void> {
  const wanted = ctx.rules.pick.requiredLabels;
  try {
    const facts = await ctx.tracker.optIn(ticket.id);
    for (const a of latestAdds(facts.labelsAdded, wanted)) {
      addJournal({ ticket: ticket.identifier, kind: "approval", text: `${a.by ?? "someone"} opted this ticket in by adding the ${a.label} label`, at: a.at, by: a.by ?? "", source: "linear" });
    }
    if (facts.assignee) addJournal({ ticket: ticket.identifier, kind: "note", text: `The ticket is assigned to ${facts.assignee}`, source: "linear" });
  } catch (err) {
    log("approvals.opt_in_error", { ticket: ticket.identifier, error: errorMessage(err) });
    addJournal({ ticket: ticket.identifier, kind: "note", text: `Could not read who opted this ticket in: ${errorMessage(err)}`, source: "foreman" });
  }
}

export function recordReviews(ticket: string, pr: string, reviews: Review[], bots: Set<string>): void {
  for (const r of reviews) {
    const words = REVIEW_WORDS[r.state];
    if (!words || bots.has(botLogin(r.login)) || r.id === null) continue;
    if (!firstTime(`review:${pr}:${r.id}`)) continue;
    addJournal({ ticket, run: null, kind: "approval", text: `${r.login} ${words}`, why: pr, by: r.login, source: "github" });
  }
}
