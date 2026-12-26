const SHELL_RUNNER = /(?:\b(?:ba|z|da|k)?sh\s+(?:-\w+\s+)*-\w*c|\beval|\bsource|(?:^|\s)\.)\s*$/;
const SHELL_HEREDOC = /(?:^|[\s;&|(])(?:ba|z|da|k)?sh(?:\s+-\w+)*\s*<</;

function runsAsShell(before: string): boolean {
  return SHELL_RUNNER.test(before);
}

const HEREDOC_START = /<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([A-Za-z_][A-Za-z0-9_]*))/g;

interface Heredoc {
  delimiter: string;
  indented: boolean;
}

function heredocsOn(line: string): Heredoc[] {
  const found: Heredoc[] = [];
  for (const match of line.matchAll(HEREDOC_START)) {
    if (line[match.index - 1] === "<") continue;
    const delimiter = match[2] ?? match[3] ?? match[4] ?? "";
    if (delimiter !== "") found.push({ delimiter, indented: match[1] === "-" });
  }
  return found;
}

function closes(line: string, heredoc: Heredoc): boolean {
  const text = line.replace(/\r$/, "");
  return (heredoc.indented ? text.replace(/^\t+/, "") : text) === heredoc.delimiter;
}

function closingLine(lines: string[], from: number, heredoc: Heredoc): number {
  for (let i = from; i < lines.length; i++) if (closes(lines[i]!, heredoc)) return i;
  return -1;
}

export function withoutHeredocBodies(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  let i = 0;
  while (i < lines.length) {
    kept.push(lines[i]!);
    let next = i + 1;
    if (SHELL_HEREDOC.test(lines[i]!)) {
      i = next;
      continue;
    }
    for (const heredoc of heredocsOn(lines[i]!)) {
      const end = closingLine(lines, next, heredoc);
      if (end >= 0) next = end + 1;
    }
    i = next;
  }
  return kept.join("\n");
}

function quoteEnd(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (quote === '"' && text[i] === "\\") i += 2;
    else if (text[i] === quote) return i;
    else i++;
  }
  return -1;
}

function startsComment(text: string, at: number): boolean {
  return at === 0 || /[\s;&|(]/.test(text[at - 1]!);
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end < 0 ? text.length : end;
}

function quotedChunk(text: string, start: number): { out: string; next: number } {
  const end = quoteEnd(text, start);
  if (end < 0) return { out: text[start]!, next: start + 1 };
  const quoted = text.slice(start, end + 1);
  const quote = text[start]!;
  const keep = !quoted.includes("\n") || runsAsShell(text.slice(0, start));
  return { out: keep ? quoted : `${quote}${quote}`, next: end + 1 };
}

function chunkAt(text: string, i: number): { out: string; next: number } {
  const ch = text[i]!;
  if (ch === "\\") return { out: text.slice(i, i + 2), next: i + 2 };
  if (ch === "#" && startsComment(text, i)) {
    const end = lineEnd(text, i);
    return { out: text.slice(i, end), next: end };
  }
  if (ch === "'" || ch === '"') return quotedChunk(text, i);
  return { out: ch, next: i + 1 };
}

export function withoutMultilineQuotes(command: string): string {
  let out = "";
  let i = 0;
  while (i < command.length) {
    const chunk = chunkAt(command, i);
    out += chunk.out;
    i = chunk.next;
  }
  return out;
}

export function executableText(command: string): string {
  return withoutMultilineQuotes(withoutHeredocBodies(command));
}
