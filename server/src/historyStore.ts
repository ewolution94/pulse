import fs from "node:fs";
import { HISTORY_FILE, RETENTION_DAYS } from "./config.js";
import type { DayAggregate, RecentCheck, ServiceHistory } from "./types.js";

type HistoryMap = Record<string, ServiceHistory>;

const RECENT_LIMIT = 200;

/** Read once, then kept here: every round adds to it and writes the file once. */
let history: HistoryMap | null = null;

/**
 * Ninety days can't be measured again, so a file that is there but can't be read is never
 * written over: it's set aside, and what follows starts a new one beside it.
 */
function readAll(): HistoryMap {
  let raw: string;
  try {
    raw = fs.readFileSync(HISTORY_FILE, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err; // there, but not readable right now: this round fails, the next one tries again
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    const ok = Object.entries(parsed as HistoryMap).filter(([, h]) => Array.isArray(h?.recent) && Array.isArray(h?.days));
    return Object.fromEntries(ok);
  } catch (err) {
    const aside = `${HISTORY_FILE}.unreadable-${Date.now()}`;
    fs.renameSync(HISTORY_FILE, aside);
    console.error(`[pulse] history.json can't be read, set aside as ${aside}:`, err);
    return {};
  }
}

/** Beside the file, then in its place: a stop halfway leaves the one before. */
function writeAll(data: HistoryMap): void {
  const next = `${HISTORY_FILE}.tmp`;
  const file = fs.openSync(next, "w");
  try {
    fs.writeFileSync(file, JSON.stringify(data), "utf8");
    fs.fsyncSync(file);
  } finally {
    fs.closeSync(file);
  }
  fs.renameSync(next, HISTORY_FILE);
}

function todayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function add(existing: ServiceHistory, check: RecentCheck): ServiceHistory {
  const recent = [...existing.recent, check].slice(-RECENT_LIMIT);

  const date = todayKey(new Date(check.timestamp));
  const days = [...existing.days];
  const todayIdx = days.findIndex((d) => d.date === date);

  const responseSample = check.responseTimeMs ?? 0;
  const responseSampleCount = check.responseTimeMs !== null ? 1 : 0;

  if (todayIdx === -1) {
    days.push({
      date,
      checks: 1,
      upChecks: check.ok ? 1 : 0,
      responseTimeSum: responseSample,
      responseTimeSamples: responseSampleCount,
    });
  } else {
    const day = days[todayIdx];
    days[todayIdx] = {
      date,
      checks: day.checks + 1,
      upChecks: day.upChecks + (check.ok ? 1 : 0),
      responseTimeSum: day.responseTimeSum + responseSample,
      responseTimeSamples: day.responseTimeSamples + responseSampleCount,
    };
  }

  days.sort((a, b) => a.date.localeCompare(b.date));
  return { recent, days: days.slice(-RETENTION_DAYS) };
}

/**
 * Adds one round's checks and returns every service's history. `prune` drops the services that
 * weren't in the round, so history.json doesn't grow with ones long removed: only for a round
 * whose services.json was read, never for one that went by the list before.
 */
export function recordRound(checks: Map<string, RecentCheck>, prune: boolean): HistoryMap {
  const all: HistoryMap = { ...(history ??= readAll()) };
  if (prune) {
    for (const id of Object.keys(all)) if (!checks.has(id)) delete all[id];
  }
  for (const [id, check] of checks) all[id] = add(all[id] ?? { recent: [], days: [] }, check);
  history = all;
  try {
    writeAll(all);
  } catch (err) {
    // A full disk: the page still shows this round, and the next one writes both.
    console.error("[pulse] failed to write history.json:", err);
  }
  return all;
}

export function toAvgResponseMs(day: DayAggregate): number | null {
  return day.responseTimeSamples > 0 ? Math.round(day.responseTimeSum / day.responseTimeSamples) : null;
}
