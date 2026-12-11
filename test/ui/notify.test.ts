import { setAutoOn } from "../../src/v3/autonomy.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Notifier } from "../../src/daemon/escalate.js";
import { announceKinds, dailyDigest, digestText } from "../../src/ui/notify.js";
import { markPaused } from "../../src/ui/paused.js";
import { tempHome } from "../cli/helpers.js";
import { calls, setUp } from "./seed.js";
import { day, NOW } from "./seedDay.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

function recorder(): { notes: string[]; notifier: Notifier } {
  const notes: string[] = [];
  const ok = async () => ({ ok: true }) as Awaited<ReturnType<Notifier["desktop"]>>;
  return { notes, notifier: { desktop: (title, message) => (notes.push(`${title}: ${message}`), ok()), slack: ok } };
}
const evening = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate(), 18, 30);

describe("daily digest", () => {
  it("goes once, with the first session end from 6pm on", () => {
    t = tempHome();
    const store = setUp(t.env);
    day(store);
    const { notes, notifier } = recorder();
    dailyDigest(store, notifier, NOW); // 3pm
    expect(notes).toEqual([]);
    dailyDigest(store, notifier, evening);
    dailyDigest(store, notifier, evening);
    expect(notes).toEqual(["Personify: Today: 5 calls. It agreed with you 1 time. 3 to check: personify review."]);
    store.close();
  });

  it("says nothing on a quiet day, or with desktop notifications off", () => {
    t = tempHome();
    const store = setUp(t.env);
    expect(digestText(store, evening)).toBeUndefined();
    day(store);
    store.saveSettings({ ...store.getSettings("local")!, escalation: { desktop: false } });
    const { notes, notifier } = recorder();
    dailyDigest(store, notifier, evening);
    expect(notes).toEqual([]);
    store.close();
  });
});

describe("ready and paused", () => {
  it("with auto-on off: says a kind is ready once, with the command", () => {
    t = tempHome();
    const store = setUp(t.env);
    setAutoOn(store, false);
    const { notes, notifier } = recorder();
    announceKinds(store, t.env.personifyDir, notifier);
    expect(notes).toEqual([]);
    calls(store, "naming", 33, 31);
    announceKinds(store, t.env.personifyDir, notifier);
    announceKinds(store, t.env.personifyDir, notifier);
    expect(notes).toEqual(["Personify: Naming is ready: right 31 of 33. Turn on: personify on naming"]);
    store.close();
  });

  it("says a pause once, and again only for a new one", () => {
    t = tempHome();
    const store = setUp(t.env);
    const { notes, notifier } = recorder();
    markPaused(store, "done", "you undid a change it sent back", new Date(1000));
    announceKinds(store, t.env.personifyDir, notifier);
    announceKinds(store, t.env.personifyDir, notifier);
    markPaused(store, "done", "you undid a change it sent back", new Date(2000));
    announceKinds(store, t.env.personifyDir, notifier);
    expect(notes).toEqual(Array(2).fill("Personify: Done check paused: you undid a change it sent back. It's back to asking you."));
    store.close();
  });
});
