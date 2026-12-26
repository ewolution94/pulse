// What Folio's browser-test runner needs to know about Pulse (folio/e2e/README.md). From development/:
//   node folio/e2e/run.mjs pulse            [--grep words] [--browser webkit]
// Local only, never in CI. The services it checks are the stand-in below, every two seconds; their
// ninety days are made up.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const target = http.createServer((req, res) => res.writeHead(req.url === '/broken' ? 502 : 200).end('ok'));
await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
target.unref();
const lan = `http://127.0.0.1:${target.address().port}`;

const SERVICES = [
  { id: 'clinch', name: 'Clinch', url: lan, link: 'https://clinch.example', description: 'Tennis, live', group: 'Apps' },
  { id: 'long', name: 'A service with quite a long name for a phone', url: lan, link: 'https://long.example', group: 'Apps' },
  { id: 'gone', name: 'Not answering', url: 'http://127.0.0.1:9', group: 'Apps' },
  { id: 'broken', name: 'Broken', url: lan, healthPath: '/broken', group: 'Machine' },
  { id: 'plain', name: 'NAS', url: lan },
];
const DAY = 864e5;
const days = (n) =>
  Array.from({ length: n }, (_, i) => ({
    date: new Date(Date.now() - (n - i) * DAY).toISOString().slice(0, 10),
    checks: 1440,
    upChecks: i % 17 === 3 ? 1400 : 1440,
    responseTimeSum: 1440 * 80,
    responseTimeSamples: 1440,
  }));
let folder;

const KEY = 'pulse-last-status-v1';
const status = (over = {}) => ({
  overall: 'operational',
  services: [
    { id: 'a', name: 'Clinch', link: null, description: null, group: null, state: 'operational', uptimePct90d: 100, days: [], current: { timestamp: Date.now(), ok: true, httpStatus: 200, responseTimeMs: 40, error: null } },
  ],
  generatedAt: Date.now(),
  pollIntervalMs: 60_000,
  sentAt: Date.now(),
  ...over,
});
/** A page whose stream says `first` once and is silent from then on. */
async function silent(t, first, options = {}) {
  const page = await t.page({ ...t.DESK, lang: 'en', ...options });
  await page.addInitScript((data) => {
    window.streams = 0;
    window.EventSource = class extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      readyState = 0;
      constructor() {
        super();
        window.streams += 1;
        setTimeout(() => {
          this.readyState = 1;
          this.dispatchEvent(new Event('open'));
          this.dispatchEvent(new MessageEvent('status', { data }));
        }, 20);
      }
      close() {
        this.readyState = 2;
      }
    };
  }, JSON.stringify(first));
  await page.goto(t.base);
  await page.locator('h1').waitFor();
  return page;
}
const text = (page) => page.locator('main').innerText();

export default {
  start: {
    file: 'server/dist/index.js',
    env: ({ port, data }) => {
      folder = data;
      writeFileSync(path.join(data, 'services.json'), JSON.stringify(SERVICES));
      writeFileSync(path.join(data, 'history.json'), JSON.stringify(Object.fromEntries(SERVICES.map((s, i) => [s.id, { recent: [], days: days(89 - i * 20) }]))));
      return { PORT: String(port), PULSE_DATA_DIR: data, PULSE_POLL_INTERVAL_MS: '2000' };
    },
  },
  align: ['header > div', 'main'],
  pages: [{ name: 'status', path: '/', ready: 'ewo-ticks' }],
  langKey: 'pulse:lang',
  // The server goes away in the update check, and its stream with it.
  quiet: [/ERR_INCOMPLETE_CHUNKED_ENCODING/],
  sheets: [{ name: 'settings', opener: (page) => page.locator('ewo-settings-button button') }],

  tests: {
    'a stream that goes silent is opened again': async (t) => {
      const page = await silent(t, status({ pollIntervalMs: 1000 }));
      await t.until(() => page.evaluate(() => window.streams > 1), 'a second stream', 9000);
    },
    'a server that stopped checking is not shown as current': async (t) => {
      const page = await silent(t, status({ generatedAt: Date.now() - 10 * 60_000 }));
      await page.getByText('Last known').waitFor();
      assert.equal(await page.title(), 'Pulse');
    },
    'a device whose clock runs late tells the right age': async (t) => {
      const ahead = Date.now() + 3_600_000;
      const first = status({ generatedAt: ahead - 120_000, sentAt: ahead });
      first.services[0].current.timestamp = ahead - 120_000;
      const page = await silent(t, first);
      await page.getByText('checked 2m ago').first().waitFor();
    },
    'a damaged saved status doesn’t keep the page from opening': async (t) => {
      const damaged = ['{"services":[null],"generatedAt":1}', '{"services":[{"id":"a","name":"A","state":"fine"}],"generatedAt":1,"pollIntervalMs":60000,"overall":"operational"}', '{"serv', 'null'];
      for (const saved of damaged) {
        const page = await t.page({ ...t.PHONE, storage: { [KEY]: saved } });
        t.quiet(/Failed to load resource|Load failed|access control|EventSource|MIME/);
        await page.route('**/api/stream', (route) => route.abort());
        await page.goto(t.base);
        await page.waitForTimeout(3000);
        assert.ok((await text(page)).length > 10, `an empty page with ${saved}`);
      }
    },
    'offline: the last status, as last known': async (t) => {
      const page = await t.page({ ...t.PHONE, lang: 'en', storage: { [KEY]: JSON.stringify(status({ generatedAt: Date.now() - 3 * 3_600_000 })) } });
      t.quiet(/Failed to load resource|Load failed|access control|EventSource|MIME/);
      await page.route('**/api/stream', (route) => route.abort());
      await page.goto(t.base);
      await page.getByText('Last known').waitFor();
      await page.getByText('Clinch').first().waitFor();
    },
    'a typo in services.json costs no history': async (t) => {
      const read = () => JSON.parse(readFileSync(path.join(folder, 'history.json'), 'utf8'));
      const before = read().clinch.days.length;
      const file = path.join(folder, 'services.json');
      try {
        writeFileSync(file, '[{ "id": "clinch", }]');
        await new Promise((r) => setTimeout(r, 4500));
        assert.ok(read().clinch?.days.length >= before, 'the ninety days are gone');
        const { services } = await (await fetch(`${t.base}/api/status`)).json();
        assert.equal(services.length, SERVICES.length);
      } finally {
        writeFileSync(file, JSON.stringify(SERVICES));
      }
    },
  },
};
