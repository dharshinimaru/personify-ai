/**
 * Their own words, made safe to send. This runs on their machine before anything is queued: code, paths,
 * URLs, addresses, handles, secrets, long numbers and names come out. If too much had to come out, the
 * text isn't sent at all.
 *
 * What it can't see: a name written in lower case that isn't one of the `names` passed in.
 */
import { redactText } from "../ingest/privacy/redact.js";

export const MAX_TEXT = 200;
/** More than this share removed and the whole text is dropped. */
export const MAX_REMOVED = 0.3;
export const NAME = "<name>";

/** Words that may start with a capital without being anyone's name. */
const COMMON = new Set(
  `a about above actually add added adding after again against all almost alone already also although always am an and
  another any anyone anything are around as ask asked asking at avoid away back bad be because been before being below
  best better between big bigger both branch break breaking breaks but by call can cannot cant careful change changed
  changes changing check checked checking checks clean clear code come commit commits committing config could couldnt
  current dangerous data day deadline delete deleted deleting demo deploy deploying dependencies dependency deps did
  didnt diff diffs different do docs does doesnt doing done dont down draft each early easier easy either else enough
  error errors even ever every everyone everything except existing experiment extra fail fails fast faster feature few
  file files final fine first fix fixed fixes fixing for force from full general get gets getting git give go goes
  going good got had has hasnt have havent having here high history hold how however if ignore in instead into is isnt
  it its itself just keep keeping keeps kept kind know known large last later lead least leave leaving less let lets
  library like likely lines little local long look looks lot low main make makes making many matter may maybe me mean
  means merge might migration migrations mine more most mostly move much must my myself name names naming need needed
  needs never new next nice no nobody none normally not note nothing now of off often ok okay old on once one only open
  or other others otherwise our out over overwrite own package packages part past pattern people plan please point
  prefer problem prod production project prototype pull push pushed pushing put quick quickly rather read readme
  reading real really reason rebase refactor release remove removed removing rename repo rest result review reviewed
  reviewing rewrite right risk risky rule rules run running safe safer same save say says scope script second see
  seems separate server set setup ship shipped shipping short should shouldnt show simple simpler simply since single
  small smaller so some someone something sometimes soon sorry spike start started still stop such sure take takes task
  team tell test tested testing tests than thanks that thats the their them then there theres these they thing things
  think this those though through throwaway time to today together tomorrow too tool tools touch touched trust try
  trying type types under understand undo unless until up us use used useful uses using usually version very wait want
  wanted wants was wasnt way we well were what whatever when whenever where whether which while who whole why wide
  will with within without wont work worked working works worse worth would wouldnt write writing written wrong yes yet
  you your yours yourself
  i im id ive ill hes shes youre youd youll youve were weve wed theyre theyve theyll theres heres whats
  ai api ci cd cli css csv db dev html http https id ide io json js mvp pr prs qa sdk sql ssh tdd todo ts ui url ux yaml
  readme env eng prod stg qa wip asap eod fyi imo tbh etc eg ie vs
  english monday tuesday wednesday thursday friday saturday sunday`.split(/\s+/),
);

const ALLOWED_DOTTED = /^(e\.g|i\.e|etc|vs)\.?$/i;
const bare = (t: string): string => t.toLowerCase().replace(/[’']/g, "");
const nonSpace = (s: string): number => s.replace(/\s+/g, "").length;

/** Does this word look like code, a path, an address, a secret or a long number? */
function unsafe(core: string): boolean {
  if (ALLOWED_DOTTED.test(core)) return false;
  return (
    /[\\/(){}[\]<>=;|&$#*^_`~@%+]/.test(core) ||
    core.includes("::") ||
    /^-{1,2}\p{L}/u.test(core) || // a command flag
    /[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(core) || // file.ext, host.name, a version, an IP
    /^\.\p{L}/u.test(core) || // .env
    /[0-9a-f]*:[0-9a-f]*:/i.test(core) ||
    core.replace(/\D/g, "").length > 4 ||
    (core.length >= 8 && /\d/.test(core) && /\p{L}/u.test(core)) ||
    /\p{Ll}\p{Lu}/u.test(core) || // camelCase
    core.length > 24 ||
    /[^\p{Script=Latin}\p{N}\p{P}\p{S}]/u.test(core) // a script with no capitals to spot names by
  );
}

/**
 * The text as it may be sent, or undefined when it must not be. `names` are words of theirs to take out
 * whatever their case: repo names, their user name.
 */
export function scrub(input: string, opts: { names?: string[] } = {}): string | undefined {
  const original = input.replace(/\s+/g, " ").trim();
  if (!original) return undefined;
  const names = new Set((opts.names ?? []).flatMap((n) => [n, ...n.split(/[-_.\s]+/)]).map(bare).filter((n) => n.length >= 3 && !COMMON.has(n)));

  const stripped = redactText(
    original
      .replace(/```[\s\S]*?(```|$)/g, " ")
      .replace(/`[^`]*(`|$)/g, " ")
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ")
      .replace(/\bwww\.\S+/gi, " ")
      .replace(/\S*@\S+/g, " "),
  ).replace(/\[REDACTED:\w+\]/g, " ");

  const out: string[] = [];
  for (const token of stripped.split(/\s+/)) {
    if (!token) continue;
    const [, lead = "", core = "", tail = ""] = /^(["'“‘(]*)(.*?)([)"'”’.,!?;:…]*)$/s.exec(token) ?? [];
    if (!core) {
      out.push(token.replace(/[^.,!?:\-–—]/g, ""));
      continue;
    }
    if (unsafe(core)) continue;
    // "Priya's" and "Acme-style" are looked at a part at a time.
    const parts = core.replace(/[’']s$/i, "").split("-");
    const named = parts.some((p) => names.has(bare(p)) || (/^\p{Lu}/u.test(p) && !COMMON.has(bare(p))));
    const word = named ? NAME : core;
    if (named && out.at(-1)?.replace(/[^<>a-z]/g, "") === NAME) continue;
    out.push(`${lead.replace(/\(/g, "")}${word}${tail.replace(/[);]/g, "")}`);
  }
  const text = out.filter(Boolean).join(" ").trim();
  const kept = nonSpace(text.split(NAME).join(""));
  if (!/\p{L}/u.test(text.split(NAME).join("")) || 1 - kept / nonSpace(original) > MAX_REMOVED) return undefined;
  if (text.length <= MAX_TEXT) return text;
  const cut = text.slice(0, MAX_TEXT + 1);
  return cut.slice(0, cut.lastIndexOf(" ") > 0 ? cut.lastIndexOf(" ") : MAX_TEXT).trim();
}
