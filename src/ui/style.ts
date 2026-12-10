/** Colour only on a terminal, and never with NO_COLOR set. */
export interface Style {
  bold(s: string): string;
  dim(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
}

const wrap = (on: boolean, code: number, end: number) => (s: string): string => (on ? `\u001b[${code}m${s}\u001b[${end}m` : s);

export function styleFor(stream: { isTTY?: boolean } = process.stdout, env: NodeJS.ProcessEnv = process.env): Style {
  const on = stream.isTTY === true && !env.NO_COLOR;
  return { bold: wrap(on, 1, 22), dim: wrap(on, 2, 22), green: wrap(on, 32, 39), yellow: wrap(on, 33, 39) };
}

export const PLAIN: Style = styleFor({ isTTY: false }, {});

export const WIDTH = 80;

/** One line of at most `n` characters. */
export const clip = (s: string, n: number): string => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= n ? one : `${one.slice(0, Math.max(0, n - 1)).trimEnd()}…`;
};

/** Word wrap; every line starts with `indent`. */
export function wrapText(s: string, indent = "", width = WIDTH): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of s.split(/\s+/).filter(Boolean)) {
    if (line && indent.length + line.length + 1 + word.length > width) {
      out.push(indent + line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(indent + line);
  return out;
}
