import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RecentCheck } from "./types.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-"));
process.env.PULSE_DATA_DIR = dir;
const HISTORY = path.join(dir, "history.json");
const SERVICES = path.join(dir, "services.json");
const { loadServices } = await import("./config.js");

/** The store as a restart finds it. */
let n = 0;
const store = async () => (await import(`./historyStore.js?${n++}`)) as typeof import("./historyStore.js");
const check = (ok = true): RecentCheck => ({ timestamp: Date.now(), ok, httpStatus: ok ? 200 : 500, responseTimeMs: 100, error: null });
const saved = () => JSON.parse(fs.readFileSync(HISTORY, "utf8"));

test("services.json that can't be read is no empty list", () => {
  fs.writeFileSync(SERVICES, '[{ "id": "a", "name": "A", "url": "http://a" }, ]');
  assert.equal(loadServices(), null);
  fs.writeFileSync(SERVICES, "");
  assert.equal(loadServices(), null);
  fs.writeFileSync(SERVICES, "{}");
  assert.equal(loadServices(), null);
  fs.writeFileSync(SERVICES, "[]");
  assert.deepEqual(loadServices(), []);
});

test("rounds add up, over a restart too", async () => {
  (await store()).recordRound(new Map([["a", check()], ["b", check(false)]]), true);
  const all = (await store()).recordRound(new Map([["a", check()], ["b", check()]]), true);
  assert.equal(all.a.recent.length, 2);
  assert.equal(saved().b.days[0].checks, 2);
  assert.equal(saved().b.days[0].upChecks, 1);
});

test("a removed service goes, but only when the list was read", async () => {
  const s = await store();
  s.recordRound(new Map([["a", check()]]), false);
  assert.ok(saved().b);
  s.recordRound(new Map([["a", check()]]), true);
  assert.equal(saved().b, undefined);
});

test("a history that can't be read is set aside, not written over", async () => {
  fs.writeFileSync(HISTORY, '{"a":{"recent":[');
  (await store()).recordRound(new Map([["a", check()]]), true);
  const aside = fs.readdirSync(dir).filter((f) => f.includes("unreadable"));
  assert.equal(aside.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, aside[0]), "utf8"), '{"a":{"recent":[');
  assert.equal(saved().a.recent.length, 1);
});
