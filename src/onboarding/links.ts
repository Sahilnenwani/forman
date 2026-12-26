export const LINEAR_KEY_PAGE = "https://linear.app/settings/account/security";
export const CLASSIC_TOKEN_PAGE = "https://github.com/settings/tokens/new?description=Foreman&scopes=repo";
export const ANTHROPIC_KEY_PAGE = "https://platform.claude.com/settings/keys";

export function fineGrainedTokenPage(): string {
  const query = new URLSearchParams({
    name: "Foreman",
    description: "Lets Foreman open pull requests",
    expires_in: "90",
    contents: "write",
    pull_requests: "write",
    issues: "write",
    actions: "read",
    statuses: "read",
    metadata: "read",
  });
  return `https://github.com/settings/personal-access-tokens/new?${query.toString()}`;
}
