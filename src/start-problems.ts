export interface StartProblem {
  reason: string;
  at: string;
}

const problems = new Map<string, StartProblem>();

export function noteStartProblem(ticket: string, reason: string): void {
  problems.set(ticket.toUpperCase(), { reason, at: new Date().toISOString() });
}

export function clearStartProblem(ticket: string): void {
  problems.delete(ticket.toUpperCase());
}

export function startProblem(ticket: string): StartProblem | null {
  return problems.get(ticket.toUpperCase()) ?? null;
}
