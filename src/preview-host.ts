export interface PreviewHost {
  name: string;
  bot: string;
  domain: string;
}

export interface PreviewSettings {
  previewCheckName?: string;
  previewBot?: string;
  previewDomain?: string;
}

const KNOWN_HOSTS: PreviewHost[] = [
  { name: "Cloudflare Pages", bot: "cloudflare-workers-and-pages[bot]", domain: "pages.dev" },
  { name: "Vercel", bot: "vercel[bot]", domain: "vercel.app" },
  { name: "Netlify", bot: "netlify[bot]", domain: "netlify.app" },
];

function isNamedIn(host: PreviewHost, settings: PreviewSettings): boolean {
  const check = settings.previewCheckName?.toLowerCase() ?? "";
  return check.includes(host.name.toLowerCase()) || settings.previewBot === host.bot || settings.previewDomain === host.domain;
}

export function previewHostsFor(settings: PreviewSettings = {}): PreviewHost[] {
  const named = KNOWN_HOSTS.filter((host) => isNamedIn(host, settings));
  const base = named.length > 0 ? named : KNOWN_HOSTS;
  return base.map((host) => ({
    name: settings.previewCheckName || host.name,
    bot: settings.previewBot || host.bot,
    domain: settings.previewDomain || host.domain,
  }));
}

export function previewUrlIn(texts: string[], domain: string): string | null {
  const escaped = domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`https://[a-z0-9.-]+\\.${escaped}(?![a-z0-9-]|\\.[a-z0-9])(?:/[^\\s)"']*)?`, "i");
  for (const text of texts) {
    const found = pattern.exec(text)?.[0];
    if (found) return found.replace(/\/+$/, "");
  }
  return null;
}
