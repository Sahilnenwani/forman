const COMPOUND_TAGS = [
  "ticket_comments",
  "user_instructions",
  "human_answers",
  "previous_history",
  "available_repos",
  "architect_plan",
  "failed-check",
  "merge-conflict",
  "original_ticket",
  "prior_rounds",
  "repo_context",
  "tdd_red_evidence",
  "checked_out_repos",
  "run_journal",
  "model_history",
  "recent_chat",
  "user_question",
  "user_rework_request",
  "engineer-answers",
];

const WORD_TAGS = ["ticket", "answer", "finding", "comment", "comments", "check", "diff", "people"];
const SUPERVISOR_TAGS = ["task", "rules", "steps", "events", "journal", "known_lessons"];

function opener(tags: string[], flags: string): RegExp {
  return new RegExp(`<(?=\\s*/?\\s*(?:${tags.join("|")})(?![\\w-]))`, flags);
}

const COMPOUND = opener(COMPOUND_TAGS, "gi");
const WORD = opener(WORD_TAGS.flatMap((tag) => [tag, tag.toUpperCase()]), "g");
const SUPERVISOR = opener(SUPERVISOR_TAGS, "g");

export function fence(text: string): string {
  return text.replace(COMPOUND, "&lt;").replace(WORD, "&lt;");
}

export function fenceForSupervisor(text: string): string {
  return text.replace(SUPERVISOR, "&lt;");
}
