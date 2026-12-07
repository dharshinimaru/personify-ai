/**
 * Shared by the three installers: what counts as a personify hook, and how to report the ones
 * that aren't the exact command we write (hand-edited, absolute path, extra flags, env prefix).
 */

export const HOOK_MARKER = "personify-hook";

/** `personify-hook` as a whole word: at the start, or after whitespace, `;`, `&`, `|` or `/`; then whitespace or the end. */
const MARKER_RE = /(^|[\s;&|/])personify-hook(\s|$)/;

/** Any hook command that runs `personify-hook`, however it was edited. Tools like `my-personify-hook` don't match. */
export const hasMarker = (command: unknown): command is string => typeof command === "string" && MARKER_RE.test(command);

export interface HookFinding {
  /** The event key the entry was found under. */
  event: string;
  /** The command, with `NAME=value` prefixes masked and long text cut, safe to print. */
  command: string;
}

/** Mask the value of leading `NAME=value` env assignments (they may hold keys) and cap the length. */
export function describeCommand(command: string): string {
  const masked = command.replace(/(^|\s)([A-Za-z_][A-Za-z0-9_]*)=(\S+)/g, "$1$2=***");
  return masked.length > 120 ? `${masked.slice(0, 117)}...` : masked;
}

export const finding = (event: string, command: string): HookFinding => ({ event, command: describeCommand(command) });
