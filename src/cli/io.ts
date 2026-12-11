/**
 * Minimal prompt layer. Plain readline (no Ink) so every screen is testable with a scripted
 * answer list. Any prompt at end-of-input resolves to the default, which for every y/N
 * question in this CLI is "no": a closed stdin can never grant consent.
 */
import { createInterface, type Interface } from "node:readline";
import { pick, pickMany, type PickerInput, type PickSpec } from "./picker.js";

export interface Prompter {
  print(line?: string): void;
  ask(question: string): Promise<string>;
  /** True once input has ended: stop re-asking. */
  eof(): boolean;
  /** y/N (default no) unless `defaultYes`. */
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  close(): void;
  /** A person is at a terminal and can be asked. */
  interactive?: boolean;
  /**
   * Arrow-key choice. Only present where the terminal can do it; without it, callers use their typed
   * question. undefined = input ended, which is never consent.
   */
  select?<T>(spec: PickSpec<T>): Promise<T | undefined>;
  selectMany?<T>(spec: PickSpec<T>): Promise<T[] | undefined>;
}

/** How long to let already-typed input arrive before throwing it away. */
export const FLUSH_MS = 60;

export function readlinePrompter(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  /** Ctrl-C while a choice is on screen (raw mode sends no signal of its own). */
  interrupt: () => void = () => void process.kill(process.pid, "SIGINT"),
): Prompter {
  const lines: string[] = [];
  const waiters: Array<(l: string | null) => void> = [];
  let ended = false;
  let rl: Interface;
  const attach = (): void => {
    const it = createInterface({ input, output, terminal: false });
    rl = it;
    it.on("line", (l) => {
      const w = waiters.shift();
      if (w) w(l);
      else lines.push(l);
    });
    it.on("close", () => {
      if (rl !== it) return; // set aside for a choice, not the end of input
      ended = true;
      for (const w of waiters.splice(0)) w(null);
    });
  };
  attach();
  const next = (): Promise<string | null> =>
    lines.length > 0
      ? Promise.resolve(lines.shift()!)
      : ended
        ? Promise.resolve(null)
        : new Promise((res) => waiters.push(res));
  // At a terminal, whatever arrived before the question was shown is not an answer to it: a pasted
  // block of commands must not walk through the questions. Piped input is a script, so it is kept.
  const tty = (input as { isTTY?: boolean }).isTTY === true;
  const prompter = makePrompter((s) => output.write(s + "\n"), async (q) => {
    if (tty) {
      await new Promise((res) => setTimeout(res, FLUSH_MS));
      lines.length = 0;
    }
    output.write(q);
    return next();
  }, () => rl.close());
  prompter.interactive = tty;

  const raw = input as unknown as PickerInput;
  if (!tty || typeof raw.setRawMode !== "function" || (output as { isTTY?: boolean }).isTTY !== true || process.env.TERM === "dumb") return prompter;

  /** The line reader is set aside so keystrokes don't become lines. */
  async function choosing<R extends { kind: "picked" | "interrupt" | "eof"; value?: unknown }>(go: () => Promise<R>): Promise<R> {
    if (ended) return { kind: "eof" } as R;
    const old = rl;
    rl = undefined as unknown as Interface;
    old.close();
    let r: R;
    try {
      r = await go();
    } finally {
      attach();
      lines.length = 0;
    }
    if (r.kind === "eof") ended = true;
    if (r.kind === "interrupt") {
      // Whoever handles Ctrl-C ends the process; nothing after the question may run.
      const hold = setTimeout(() => {}, 30_000);
      interrupt();
      await new Promise(() => {});
      clearTimeout(hold);
    }
    return r;
  }
  prompter.select = async <T>(spec: PickSpec<T>): Promise<T | undefined> => {
    const r = await choosing(() => pick(raw, output, spec));
    return r.kind === "picked" ? r.value : undefined;
  };
  prompter.selectMany = async <T>(spec: PickSpec<T>): Promise<T[] | undefined> => {
    const r = await choosing(() => pickMany(raw, output, spec));
    return r.kind === "picked" ? r.value : undefined;
  };
  return prompter;
}

/** Scripted prompter for tests: answers are consumed in order; exhausted → end-of-input. */
export function scriptedPrompter(answers: string[], opts: { tty?: boolean } = {}): Prompter & { out: string[] } {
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
  p.interactive = opts.tty === true;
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
