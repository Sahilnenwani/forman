import { Writable } from "node:stream";
import { createInterface, type Interface } from "node:readline";

export interface Prompt {
  line(text: string): Promise<string>;
  secret(text: string): Promise<string>;
  say(text: string): void;
  close(): void;
}

type Input = NodeJS.ReadableStream & { isTTY?: boolean };
type Reader = Omit<Prompt, "say">;

const STOPPED = "Setup stopped before all answers were given";

function silent(): Writable {
  return new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
}

function nextLine(rl: Interface, show: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    rl.once("line", (line) => {
      resolve(line);
      rl.close();
    });
    rl.once("SIGINT", () => rl.close());
    rl.once("close", () => reject(new Error(STOPPED)));
    show();
  });
}

function terminalReader(input: Input, output: NodeJS.WritableStream): Reader {
  let open: Interface | null = null;
  const start = (target: NodeJS.WritableStream): Interface => {
    open = createInterface({ input, output: target, terminal: true, historySize: 0 });
    return open;
  };
  return {
    line(text) {
      const rl = start(output);
      rl.setPrompt(text);
      return nextLine(rl, () => rl.prompt());
    },
    async secret(text) {
      const rl = start(silent());
      try {
        return await nextLine(rl, () => output.write(text));
      } finally {
        output.write("\n");
      }
    },
    close() {
      open?.close();
    },
  };
}

function pipedReader(input: Input, output: NodeJS.WritableStream): Reader {
  let rl: Interface | null = null;
  let lines: AsyncIterator<string> | null = null;
  const read = async (text: string): Promise<string> => {
    output.write(text);
    if (!lines) {
      rl = createInterface({ input, terminal: false });
      lines = rl[Symbol.asyncIterator]();
    }
    const next = await lines.next();
    output.write("\n");
    if (next.done) throw new Error(STOPPED);
    return next.value;
  };
  return { line: read, secret: read, close: () => rl?.close() };
}

export function createPrompt(input: Input = process.stdin, output: NodeJS.WritableStream = process.stdout): Prompt {
  const reader = input.isTTY ? terminalReader(input, output) : pipedReader(input, output);
  return { ...reader, say: (text) => void output.write(`${text}\n`) };
}

export async function yesNo(prompt: Prompt, question: string, fallback: boolean): Promise<boolean> {
  const hint = fallback ? "[Y/n]" : "[y/N]";
  for (;;) {
    const raw = (await prompt.line(`${question} ${hint}: `)).trim().toLowerCase();
    if (raw === "") return fallback;
    if (raw === "y" || raw === "yes") return true;
    if (raw === "n" || raw === "no") return false;
    prompt.say("Type y or n.");
  }
}

export async function choose(prompt: Prompt, title: string, options: string[], defaultIndex: number): Promise<number> {
  prompt.say(title);
  options.forEach((option, i) => prompt.say(`  ${i + 1}. ${option}`));
  for (;;) {
    const raw = (await prompt.line(`Type a number [${defaultIndex + 1}]: `)).trim();
    if (raw === "") return defaultIndex;
    const picked = Number(raw);
    if (Number.isInteger(picked) && picked >= 1 && picked <= options.length) return picked - 1;
    prompt.say(`Type a number from 1 to ${options.length}.`);
  }
}
