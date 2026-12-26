import { errorMessage, log } from "./log.js";
import type { ManualStart } from "./manual.js";
import { isTicketActive } from "./runs.js";
import { clearStartProblem, startProblem } from "./start-problems.js";

export type StartStage = "checking" | "moving" | "claiming";

export interface StartView {
  stage: StartStage;
  error: string | null;
}

export type StartWork = (stage: (next: StartStage) => void) => Promise<void>;

export interface TicketStarts {
  begin(ticket: string, work: StartWork): void;
  busy(ticket: string): boolean;
  view(ticket: string): StartView | null;
  forget(ticket: string): void;
}

export function createTicketStarts(manual: Pick<ManualStart, "isStarting">): TicketStarts {
  const local = new Map<string, StartView>();

  async function run(ticket: string, work: StartWork): Promise<void> {
    try {
      await work((stage) => local.set(ticket, { stage, error: null }));
      local.delete(ticket);
    } catch (err) {
      const stage = local.get(ticket)?.stage ?? "checking";
      local.set(ticket, { stage, error: errorMessage(err) });
      log("tickets.start_error", { ticket, stage, error: errorMessage(err) });
    }
  }

  function view(ticket: string): StartView | null {
    const mine = local.get(ticket);
    if (mine) return mine;
    if (isTicketActive(ticket)) return null;
    if (manual.isStarting?.(ticket)) return { stage: "claiming", error: null };
    const problem = startProblem(ticket);
    return problem ? { stage: "claiming", error: problem.reason } : null;
  }

  return {
    begin(ticket, work) {
      clearStartProblem(ticket);
      local.set(ticket, { stage: "checking", error: null });
      void run(ticket, work);
    },
    busy: (ticket) => {
      const now = view(ticket);
      return now !== null && now.error === null;
    },
    view,
    forget(ticket) {
      if (local.get(ticket)?.error) local.delete(ticket);
      clearStartProblem(ticket);
    },
  };
}
