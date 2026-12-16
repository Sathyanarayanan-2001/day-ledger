// End-to-end checks in a real browser. Run with: npm test
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { chromium } from 'playwright';
import { serve } from '../scripts/serve.mjs';

const URL = 'http://localhost:8123/';
const OUT = 'test-output';
mkdirSync(OUT, { recursive: true });
const server = await serve();
// Full Chromium in headless mode: the lighter headless shell can't show notifications.
const browser = await chromium.launch({ channel: 'chromium' });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => m.type() === 'error' && errors.push(m.text()));

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
};
const go = async (p, hash, wait = 300) => { await p.evaluate(h => { location.hash = h; }, hash); await p.waitForTimeout(wait); };

await page.goto(URL);
await page.waitForSelector('.guide');

await test('first visit opens the guide', async () => {
  assert.equal(await page.textContent('h1'), 'Start here');
  assert.ok((await page.$$('.golist a')).length === 5);
});

await test('no Microsoft sign-in code is left in the page', async () => {
  const html = await page.content();
  for (const word of ['login.microsoftonline', 'graph.microsoft', 'msToken', 'Sign in to OneDrive']) assert.ok(!html.includes(word), word);
});

await test('quick log parsing', async () => {
  const r = await page.evaluate(() => ['10:15 restroom 5m', '9-11:30 grid code review', '2-3:30 CEA report', '1.5h PQ test', '2pm-4pm call', '1h 30m training'].map(s => TT.parseQuick(s, '2026-11-02')));
  assert.deepEqual([r[0].start, r[0].mins, r[0].title], [615, 5, 'restroom']);
  assert.deepEqual([r[1].start, r[1].mins], [540, 150]);
  assert.deepEqual([r[2].start, r[2].mins], [840, 90]);
  assert.deepEqual([r[3].start, r[3].mins], [null, 90]);
  assert.deepEqual([r[4].start, r[4].mins], [840, 120]);
  assert.equal(r[5].mins, 90);
});

await test('breaks inside a task come off its time', async () => {
  const r = await page.evaluate(() => {
    const c = n => Object.values(TT.S.data.categories).find(x => x.name === n).id, D = '2026-10-05';
    TT.saveEntry({ date: D, start: 540, mins: 120, title: 'Two hours', category: c('Work') });
    TT.saveEntry({ date: D, start: 600, mins: 5, title: 'Restroom', category: c('Restroom') });
    return Object.values(TT.S.data.logs).filter(x => x.date === D).map(x => [x.title, TT.netOf(x)]);
  });
  assert.equal(r.find(x => x[0] === 'Two hours')[1], 115);
});

await test('clashing work asks, and can cut the existing entry', async () => {
  await page.evaluate(() => { const c = Object.values(TT.S.data.categories).find(x => x.name === 'Work').id; TT.saveEntry({ date: '2026-10-05', start: 600, mins: 90, title: 'Clash', category: c }); });
  await page.waitForSelector('dialog h2');
  await page.click('[data-c=split]');
  await page.waitForTimeout(100);
  const r = await page.evaluate(() => Object.values(TT.S.data.logs).filter(x => !x.del && x.title === 'Two hours').map(x => x.mins));
  assert.deepEqual(r, [60]);
});

await test('dates, weeks and merging', async () => {
  const r = await page.evaluate(() => {
    const a = { logs: { x: { id: 'x', u: 5, title: 'old' }, y: { id: 'y', u: 9, title: 'a' } } };
    const b = { logs: { x: { id: 'x', u: 7, title: 'new' }, y: { id: 'y', u: 1, del: true }, z: { id: 'z', u: 2 } } };
    return { m: TT.mergeData(a, b).data.logs, mid: TT.splitMidnight('2026-10-05', 1410, 60), w: [TT.isoWeek('2026-11-02'), TT.isoWeek('2027-01-01')], fy: TT.fyOf('2027-03-31') };
  });
  assert.deepEqual([r.m.x.title, r.m.y.title, !!r.m.z], ['new', 'a', true]);
  assert.equal(r.mid[1].date, '2026-10-06');
  assert.deepEqual([r.w[0].w, r.w[1].w, r.w[1].y, r.fy], [45, 53, 2026, 2026]);
});

await test('folder sync keeps 3 saves and picks up another device', async () => {
  const r = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('sync', { create: true });
    const S = TT.Sync; TT.Folder.dir = dir; S.state = 'ok';
    const names = async () => { const n = []; for await (const [k] of dir.entries()) n.push(k); return n.sort(); };
    await S.push();
    for (let i = 0; i < 3; i++) { S.sessionFile = null; await new Promise(f => setTimeout(f, 1100)); await S.push(); }
    const kept = await names();
    const read = async n => JSON.parse(await new Response((await (await dir.getFileHandle(n)).getFile()).stream().pipeThrough(new DecompressionStream('gzip'))).text());
    const write = async (n, j) => { const b = await new Response(new Blob([JSON.stringify(j)]).stream().pipeThrough(new CompressionStream('gzip'))).blob(); const w = await (await dir.getFileHandle(n, { create: true })).createWritable(); await w.write(b); await w.close(); };
    const base = await read(kept[2]);
    const phone = 'tracker-save-29990101000000-phone.json.gz';
    base.data.logs.p1 = { id: 'p1', date: '2026-10-07', start: null, mins: 30, title: 'From phone', category: 'c0', u: Date.now() + 5 };
    await write(phone, base); await S.pull(); const first = !!TT.S.data.logs.p1;
    /* the phone updates the same session file */
    base.data.logs.p2 = { ...base.data.logs.p1, id: 'p2', u: Date.now() + 9 };
    await new Promise(f => setTimeout(f, 50)); await write(phone, base); await S.pull(); const second = !!TT.S.data.logs.p2;
    /* a half-delivered file must not stop sync */
    const w = await (await dir.getFileHandle('tracker-save-29990102000000-bad.json.gz', { create: true })).createWritable(); await w.write('not finished'); await w.close();
    await S.pull();
    const state = S.state; TT.Folder.dir = null; S.state = 'off';
    return { count: kept.length, first, second, state };
  });
  assert.deepEqual(r, { count: 3, first: true, second: true, state: 'ok' });
});

await page.evaluate(() => { TT.sampleData(); return TT.commit({ silent: true }); });

await test('every period opens on the dashboard', async () => {
  await go(page, 'dash');
  for (const k of ['day', 'cw', 'fy', 'year', 'custom', 'month']) { await page.click(`[data-act=pKind][data-k=${k}]`); await page.waitForTimeout(80); }
});

await test('CSV, Excel and PDF exports download', async () => {
  await go(page, 'ledger');
  await page.click('[data-act=pKind][data-k=fy]');
  await page.waitForTimeout(150);
  for (const f of ['csv', 'xlsx', 'pdf']) {
    const [d] = await Promise.all([page.waitForEvent('download'), page.click(`[data-act=exp][data-f=${f}]`)]);
    await d.saveAs(`${OUT}/export.${f}`);
    assert.ok(statSync(`${OUT}/export.${f}`).size > 1000, f);
  }
});

await test('Excel import assigns project IDs', async () => {
  const r = await page.evaluate(async () => {
    const b = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(b, XLSX.utils.aoa_to_sheet([['Date', 'Activity', 'Start', 'End', 'Project'], ['15/06/2026', 'Imported job', '09:00', '10:30', 'Legacy thing']]), 'S');
    await TT.importFile(new File([XLSX.write(b, { type: 'array', bookType: 'xlsx' })], 'a.xlsx'));
    document.querySelector('#doImport').click();
    await new Promise(f => setTimeout(f, 100));
    const l = Object.values(TT.S.data.logs).find(x => x.title === 'Imported job');
    return { mins: l.mins, date: l.date, code: TT.S.data.projects[l.projectId].code };
  });
  assert.deepEqual(r, { mins: 90, date: '2026-06-15', code: 'P-003' });
});

await test('project prompt shows for work, not for restroom', async () => {
  await go(page, 'log');
  await page.fill('#quickIn', '9-10 Yaw brake audit');
  await page.waitForTimeout(80);
  assert.ok((await page.textContent('#quickPrev')).includes('No matching project'));
  await page.fill('#quickIn', '10:15 restroom 5m');
  await page.waitForTimeout(80);
  assert.ok(!(await page.textContent('#quickPrev')).includes('No matching project'));
  await page.fill('#quickIn', '');
});

await test('focus timer runs', async () => {
  await page.evaluate(() => TT.actions.focusTask({ dataset: { id: Object.values(TT.S.data.tasks).find(x => x.status === 'Planned').id } }));
  await page.waitForTimeout(1200);
  assert.ok(await page.isVisible('#dock'));
  await page.evaluate(() => TT.Timer.stop());
});

await test('page reloads offline', async () => {
  await page.evaluate(() => Promise.race([navigator.serviceWorker.ready, new Promise(f => setTimeout(f, 4000))]));
  await page.reload(); await page.waitForTimeout(400);
  await context.setOffline(true); await page.reload();
  await page.waitForSelector('.nav');
  await context.setOffline(false);
});

await test('a reminder push shows a notification', async () => {
  await context.grantPermissions(['notifications'], { origin: URL });
  const cdp = await context.newCDPSession(page);
  const regs = [];
  cdp.on('ServiceWorker.workerRegistrationUpdated', e => regs.push(...e.registrations));
  await cdp.send('ServiceWorker.enable');
  await page.waitForTimeout(200);
  const reg = regs.find(r => r.scopeURL === URL && !r.isDeleted);
  assert.ok(reg, 'service worker registration');
  const shown = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(n => [n.title, n.tag, n.actions.map(a => a.action).join()]));
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: URL.slice(0, -1), registrationId: reg.registrationId, data: JSON.stringify({ kind: 'morning' }) });
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: URL.slice(0, -1), registrationId: reg.registrationId, data: JSON.stringify({ kind: 'night', pauseIn: 4, pauseUrl: 'https://github.com/x/y/pulls' }) });
  await page.waitForTimeout(400);
  const n = await shown();
  assert.deepEqual(n.find(x => x[1] === 'reminder-morning'), ['Morning check-in', 'reminder-morning', 'today,yesterday']);
  assert.deepEqual(n.find(x => x[1] === 'reminder-night'), ['Log today before you sleep', 'reminder-night', 'today']);
  assert.equal(n.find(x => x[1] === 'reminder-pause')?.[0], 'Reminders pause in 4 days');
  await page.evaluate(() => TT.Push.test());
  await page.waitForTimeout(300);
  assert.ok((await shown()).some(x => x[0] === 'Test reminder'));
  await cdp.detach();
});

await test('reminder links open the right day', async () => {
  const r = await page.evaluate(async () => {
    const wait = () => new Promise(f => setTimeout(f, 150)), out = {};
    location.hash = 'log/yesterday'; await wait(); out.y = [TT.UI.page, TT.UI.date === addDays(today(), -1), location.hash];
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { open: 'log/today' } })); await wait(); out.t = [TT.UI.page, TT.UI.date === today(), location.hash];
    location.hash = 'log/2026-10-05'; await wait(); out.d = TT.UI.date;
    return out;
  });
  assert.deepEqual(r, { y: ['log', true, '#log'], t: ['log', true, '#log'], d: '2026-10-05' });
});

await test('settings shows reminders for this device', async () => {
  await go(page, 'settings', 500);
  assert.ok((await page.textContent('#app')).includes('Reminders'));
  assert.ok(await page.isVisible('[data-act=pushOn]'), 'Turn on button');
});

const shots = [['home', 'home'], ['dash', 'dashboard'], ['log', 'log-time'], ['guide', 'guide']];
for (const [hash, name] of shots) { await go(page, hash, 400); await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true }); }

const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
const mp = await phone.newPage();
mp.on('pageerror', e => errors.push(`phone: ${e.message}`));
await mp.goto(URL + '#home');
await mp.waitForSelector('.hero');
await mp.evaluate(() => { TT.sampleData(); return TT.commit({ silent: true }); });
for (const h of ['home', 'dash', 'log', 'plan', 'ledger', 'settings', 'guide']) {
  await test(`phone layout fits: ${h}`, async () => {
    await go(mp, h, 350);
    assert.ok(await mp.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await mp.screenshot({ path: `${OUT}/phone-${h}.png`, fullPage: true });
  });
}

/* ---------- suite (Hub) contract ---------- */
const liveLogs = title => page.evaluate(t => Object.values(TT.S.data.logs).filter(l => !l.del && l.title === t).map(l => [l.start, l.mins]), title);
await test('suite: a link without the Hub token fills the box and saves nothing', async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(URL + '?add=' + encodeURIComponent('2-3:30 Suite link test') + '#log');
  await page.waitForSelector('#quickIn');
  await page.waitForTimeout(300);
  assert.equal(await page.inputValue('#quickIn'), '2-3:30 Suite link test');
  assert.equal(await page.evaluate(() => location.search), '');
  assert.deepEqual(await liveLogs('Suite link test'), []);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'quickIn');
});
await test('suite: the Hub token saves straight away, and a reload does not repeat it', async () => {
  const n = await page.evaluate(() => Suite.issueNonce());
  // 23:00-23:30 is clear of the entries earlier tests made today, so no clash dialog opens.
  await page.goto(URL + '?add=' + encodeURIComponent('23:00-23:30 Suite token test') + '&n=' + n + '#log');
  await page.waitForFunction(() => /Logged 30m/.test(document.querySelector('#toast')?.textContent || ''));
  assert.deepEqual(await liveLogs('Suite token test'), [['23:00', 30]]); // stored as clock time
  await page.reload();
  await page.waitForTimeout(400);
  assert.deepEqual(await liveLogs('Suite token test'), [['23:00', 30]]);
});
await test('suite: a used or wrong token does not save', async () => {
  await page.goto(URL + '?add=' + encodeURIComponent('15m Suite stale token') + '&n=' + '0'.repeat(32) + '#log');
  await page.waitForTimeout(400);
  assert.deepEqual(await liveLogs('Suite stale token'), []);
  assert.equal(await page.inputValue('#quickIn'), '15m Suite stale token');
});
await test('suite: Ctrl+K logs in place without leaving the app', async () => {
  await page.goto(URL + '#home');
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+K');
  await page.waitForSelector('#suite-palette-list li');
  await page.keyboard.type('standup 15m');
  assert.equal(await page.textContent('#suite-palette-list li span'), 'Log in Day ledger');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  assert.deepEqual(await liveLogs('standup'), [[null, 15]]);
  assert.equal(await page.evaluate(() => location.pathname), '/');
});
await test('suite: "n" jumps to the quick-log box', async () => {
  await page.goto(URL + '#dash');
  await page.waitForTimeout(300);
  await page.keyboard.press('n');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => [location.hash, document.activeElement.id].join(' ')), '#log quickIn');
});
await test('suite: the Hub status line is written after saving', async () => {
  const s = await page.evaluate(() => JSON.parse(localStorage.getItem('suite:v1:status:day-ledger')));
  assert.match(s.line, /logged today$/);
  assert.deepEqual([s.v, s.href, s.tone], [1, '#log', 'ok']);
});
await test('suite: the service worker deletes only its own caches, and the page has a CSP', async () => {
  assert.match(readFileSync('dist/sw.js', 'utf8'), /k\.startsWith\('day-ledger-'\) && k !== CACHE/);
  assert.match(await page.getAttribute('meta[http-equiv="Content-Security-Policy"]', 'content'), /default-src 'none'.*connect-src 'self'/);
});

await test('no page errors', async () => assert.deepEqual(errors, []));
await browser.close();
server.close();
if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('All passed');
