/**
 * Minimal prompt layer. Plain readline (no Ink) so every screen is testable with a scripted
 * answer list. Any prompt at end-of-input resolves to the default, which for every y/N
 * question in this CLI is "no": a closed stdin can never grant consent.
 */
import { createInterface, type Interface } from "node:readline";

export interface Prompter {
  print(line?: string): void;
  ask(question: string): Promise<string>;
  /** True once input has ended: stop re-asking. */
  eof(): boolean;
  /** y/N (default no) unless `defaultYes`. */
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  close(): void;
}

/** How long to let already-typed input arrive before throwing it away. */
export const FLUSH_MS = 60;

export function readlinePrompter(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Prompter {
  const rl: Interface = createInterface({ input, output, terminal: false });
  const lines: string[] = [];
  const waiters: Array<(l: string | null) => void> = [];
  let ended = false;
  rl.on("line", (l) => {
    const w = waiters.shift();
    if (w) w(l);
    else lines.push(l);
  });
  rl.on("close", () => {
    ended = true;
    for (const w of waiters.splice(0)) w(null);
  });
  const next = (): Promise<string | null> =>
    lines.length > 0
      ? Promise.resolve(lines.shift()!)
      : ended
        ? Promise.resolve(null)
        : new Promise((res) => waiters.push(res));
  // At a terminal, whatever arrived before the question was shown is not an answer to it: a pasted
  // block of commands must not walk through the questions. Piped input is a script, so it is kept.
  const tty = (input as { isTTY?: boolean }).isTTY === true;
  return makePrompter((s) => output.write(s + "\n"), async (q) => {
    if (tty) {
      await new Promise((res) => setTimeout(res, FLUSH_MS));
      lines.length = 0;
    }
    output.write(q);
    return next();
  }, () => rl.close());
}

/** Scripted prompter for tests: answers are consumed in order; exhausted → end-of-input. */
export function scriptedPrompter(answers: string[]): Prompter & { out: string[] } {
  const queue = [...answers];
  const out: string[] = [];
  const p = makePrompter(
    (s) => void out.push(s),
    async (q) => {
      out.push(q);
      return queue.length > 0 ? queue.shift()! : null;
    },
    () => {},
  );
  return Object.assign(p, { out });
}

function makePrompter(
  print: (s: string) => void,
  read: (q: string) => Promise<string | null>,
  close: () => void,
): Prompter {
  let ended = false;
  return {
    print: (l = "") => print(l),
    async ask(q) {
      const a = await read(q + " ");
      if (a === null) ended = true;
      return (a ?? "").trim();
    },
    eof: () => ended,
    async confirm(q, defaultYes = false) {
      const a = (await read(`${q} ${defaultYes ? "[Y/n]" : "[y/N]"} `))?.trim().toLowerCase(); // undefined = input ended
      if (a === undefined) ended = true;
      if (!a) return defaultYes && a !== undefined;
      return a === "y" || a === "yes";
    },
    close,
  };
}
