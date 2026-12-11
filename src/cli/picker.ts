/**
 * Arrow-key multiple choice, with no dependencies. ↑/↓ moves, Enter picks, a choice's own letter picks it
 * at once. The terminal is put back as it was on every way out, Ctrl-C included.
 *
 * A chunk of input that is more than one keystroke is a paste and is thrown away: a pasted block of
 * commands must never answer a question.
 */

export interface PickerInput {
  isRaw?: boolean;
  setRawMode(raw: boolean): unknown;
  on(event: "data" | "end", fn: (chunk?: unknown) => void): unknown;
  off(event: "data" | "end", fn: (chunk?: unknown) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface PickerOutput {
  write(s: string): unknown;
}

export interface PickOption<T> {
  label: string;
  value: T;
  /** One letter that picks it at once. */
  key?: string;
}

export interface PickSpec<T> {
  /** The question, printed once above the choices. */
  intro?: string[];
  options: PickOption<T>[];
  /** Where the highlight starts. */
  initial?: number;
}

export type Picked<T> = { kind: "picked"; value: T } | { kind: "interrupt" } | { kind: "eof" };
export type PickedMany<T> = { kind: "picked"; value: T[] } | { kind: "interrupt" } | { kind: "eof" };

/** How long to let already-typed input arrive before throwing it away. */
export const DRAIN_MS = 60;

const UP = ["\x1b[A", "\x1bOA"];
const DOWN = ["\x1b[B", "\x1bOB"];
const ARROWS = /^(\x1b(\[|O)[AB])+$/;

/** The keystrokes in one chunk, or none when it is a paste. */
export function keysOf(chunk: string): string[] {
  if (ARROWS.test(chunk)) return chunk.match(/\x1b(\[|O)[AB]/g)!;
  if (chunk === "\r\n") return ["\r"];
  return chunk.length === 1 ? [chunk] : [];
}

const HIDE = "\x1b[?25l";
const SHOW = "\x1b[?25h";
const up = (n: number): string => (n > 0 ? `\x1b[${n}A\r\x1b[0J` : "");

interface Screen {
  lines(): string[];
  /** What stays on screen once answered. */
  after(): string[];
  /** Handle one key; true when answered. */
  key(k: string): boolean;
}

async function run(input: PickerInput, output: PickerOutput, intro: string[], screen: Screen, drainMs: number): Promise<"picked" | "interrupt" | "eof"> {
  const wasRaw = input.isRaw === true;
  const restore = (): void => {
    try {
      input.setRawMode(wasRaw);
    } catch {
      /* the terminal is gone */
    }
    output.write(SHOW);
  };
  process.once("exit", restore);
  try {
    input.setRawMode(true);
    // Whatever was typed before the question was shown is not an answer to it.
    const drain = (): void => {};
    input.on("data", drain);
    input.resume();
    await new Promise((res) => setTimeout(res, drainMs));
    input.off("data", drain);

    for (const l of intro) output.write(`${l}\n`);
    output.write(HIDE);
    let shown = 0;
    const draw = (lines: string[]): void => {
      output.write(up(shown) + lines.map((l) => `${l}\n`).join(""));
      shown = lines.length;
    };
    draw(screen.lines());

    return await new Promise((resolve) => {
      const done = (how: "picked" | "interrupt" | "eof"): void => {
        input.off("data", onData);
        input.off("end", onEnd);
        draw(how === "picked" ? screen.after() : screen.lines());
        resolve(how);
      };
      const onEnd = (): void => done("eof");
      const onData = (chunk?: unknown): void => {
        for (const k of keysOf(String(chunk))) {
          if (k === "\x03") return done("interrupt");
          if (k === "\x04") return done("eof");
          if (screen.key(k)) return done("picked");
          draw(screen.lines());
        }
      };
      input.on("data", onData);
      input.on("end", onEnd);
      input.resume();
    });
  } finally {
    process.off("exit", restore);
    restore();
    input.pause();
  }
}

const clamp = (i: number, n: number): number => Math.min(n - 1, Math.max(0, i));
const move = (at: number, k: string, n: number): number => (UP.includes(k) || k === "k" ? (at + n - 1) % n : DOWN.includes(k) || k === "j" ? (at + 1) % n : at);

export async function pick<T>(input: PickerInput, output: PickerOutput, spec: PickSpec<T>, drainMs = DRAIN_MS): Promise<Picked<T>> {
  const { options } = spec;
  let at = clamp(spec.initial ?? 0, options.length);
  const how = await run(
    input,
    output,
    spec.intro ?? [],
    {
      lines: () => options.map((o, i) => `${i === at ? "❯" : " "} ${o.label}`),
      after: () => [`❯ ${options[at]!.label}`],
      key(k) {
        if (k === "\r" || k === "\n") return true;
        const hot = options.findIndex((o) => o.key === k.toLowerCase());
        if (hot >= 0) {
          at = hot;
          return true;
        }
        at = move(at, k, options.length);
        return false;
      },
    },
    drainMs,
  );
  return how === "picked" ? { kind: "picked", value: options[at]!.value } : { kind: how };
}

/** Several at once: space ticks, `a` ticks all or none, Enter takes what is ticked. All start ticked. */
export async function pickMany<T>(input: PickerInput, output: PickerOutput, spec: PickSpec<T>, drainMs = DRAIN_MS): Promise<PickedMany<T>> {
  const { options } = spec;
  let at = clamp(spec.initial ?? 0, options.length);
  const on = options.map(() => true);
  const chosen = (): T[] => options.filter((_, i) => on[i]).map((o) => o.value);
  const how = await run(
    input,
    output,
    spec.intro ?? [],
    {
      lines: () => [...options.map((o, i) => `${i === at ? "❯" : " "} [${on[i] ? "x" : " "}] ${o.label}`), "  space ticks · a all/none · Enter done"],
      after: () => options.flatMap((o, i) => (on[i] ? [`  [x] ${o.label}`] : [])),
      key(k) {
        if (k === "\r" || k === "\n") return true;
        if (k === " ") on[at] = !on[at];
        else if (k === "a") {
          const all = on.every(Boolean);
          on.fill(!all);
        } else at = move(at, k, options.length);
        return false;
      },
    },
    drainMs,
  );
  return how === "picked" ? { kind: "picked", value: chosen() } : { kind: how };
}
