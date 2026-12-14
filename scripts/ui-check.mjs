// npm run test:ui
// Keyboard and reduced-motion checks in a real headless Chrome, driven over the DevTools
// protocol with no extra dependency. Uses the replay and a tiny sample agent log: no network.
// Needs Chrome or Chromium; set CHROME_PATH if it is not found.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { fakeProviders, MINT } from '../test/helpers.mjs';

const chrome = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', `${process.env.HOME}/.local/bin/google-chrome`,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => p && existsSync(p));
if (!chrome) { console.error('UI checks NOT RUN: no Chrome found. Set CHROME_PATH.'); process.exit(2); }

const tmp = mkdtempSync(join(tmpdir(), 'ph-ui-'));
const rule = (id, result) => ({ id, name: `rule ${id}`, result, detail: 'sample' });
const sample = [
  { type: 'run_start', mode: 'test', at: '2026-01-01T00:00:00.000Z', schedule: { intervalSec: 120, usd: 20, retryBackoffSec: [30, 60, 120], maxAttempts: 4 }, watchlist: [{ ticker: 'POPCAT', mint: MINT, simulated_balance: 1 }] },
  { type: 'attempt', mode: 'test', at: '2026-01-01T00:00:05.000Z', action: 'act-0001', attempt: 1, input: { ticker: 'POPCAT', mint: MINT, usd: 20 }, verdict: 'held', change: 'held', reason: 'sources conflict', rule: 'R5', outcome: 'REFUSED', next: 'retry', retry_in_sec: 30, duration_ms: 5, decision: 1, calls: 5, rules: ['R1', 'R2', 'R3', 'R4'].map((r) => rule(r, 'pass')).concat(rule('R5', 'fail')), evidence: {} },
  { type: 'attempt', mode: 'test', at: '2026-01-01T00:00:40.000Z', action: 'act-0001', attempt: 2, input: { ticker: 'POPCAT', mint: MINT, usd: 20 }, verdict: 'admitted', change: 'released', reason: null, rule: null, outcome: 'EXECUTED', tokens: 800, price_usd: 0.025, duration_ms: 5, decision: 2, calls: 5, rules: ['R1', 'R2', 'R3', 'R4', 'R5'].map((r) => rule(r, 'pass')), evidence: {} },
];
writeFileSync(join(tmp, 'run.jsonl'), sample.map((l) => JSON.stringify(l)).join('\n'));
const app = await createApp({ env: {}, providers: fakeProviders().providers, dataFile: null, agentLogs: [join(tmp, 'run.jsonl')] });
await new Promise((r) => app.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.address().port}`;

const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', '--no-sandbox', '--disable-gpu', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((res, rej) => {
  let buf = ''; const t = setTimeout(() => rej(new Error('Chrome did not start')), 20000);
  proc.stderr.on('data', (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(t); res(m[1]); } });
});
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let n = 0; const waiting = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } };
const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++n; waiting.set(i, (d) => (d.error ? rej(new Error(`${method}: ${d.error.message}`)) : res(d.result))); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId: S } = await send('Target.attachToTarget', { targetId, flatten: true });
const cdp = (m, p) => send(m, p, S);
const pageErrors = [];
const prev = ws.onmessage;
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method === 'Runtime.exceptionThrown') pageErrors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); prev(m); };
await cdp('Runtime.enable');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const js = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page error'); return r.result.value; };
const KEYS = { Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' } };
const press = async (name, modifiers = 0) => { const k = KEYS[name]; await cdp('Input.dispatchKeyEvent', { type: 'keyDown', modifiers, ...k }); await cdp('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, ...k, text: undefined }); await sleep(40); };
const type = async (text) => { await cdp('Input.insertText', { text }); };
const open = async (path, { width = 1280, height = 900 } = {}) => {
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  await cdp('Page.navigate', { url: base + path });
  for (let i = 0; i < 100; i++) { await sleep(50); if (await js(`document.readyState === 'complete' && !document.body.classList.contains('busy') && !document.querySelector('#label .empty, #agentrun:not([hidden]) ~ x') `).catch(() => false)) break; }
  await sleep(150);
};
const settle = async () => { for (let i = 0; i < 100; i++) { await sleep(50); if (!(await js(`document.body.classList.contains('busy')`))) return; } throw new Error('page stayed busy'); };
const active = () => js(`(() => { const e = document.activeElement; return e ? { tag: e.tagName, id: e.id, text: (e.textContent || e.value || '').trim().slice(0, 40), act: e.dataset.act ?? null, cls: e.className } : null; })()`);
// Tab until `test` (a JS expression over `e` = activeElement) is true.
const tabTo = async (test, max = 80) => { for (let i = 0; i < max; i++) { await press('Tab'); if (await js(`(() => { const e = document.activeElement; return Boolean(${test}); })()`)) return i + 1; } throw new Error(`could not reach by Tab: ${test}`); };

const results = [];
const check = async (name, fn) => { try { const note = await fn(); results.push({ name, ok: true, note }); } catch (err) { results.push({ name, ok: false, note: err.message }); } };
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

const VISIBLE_FOCUSABLE = `[...document.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')].filter((e) => !e.disabled && e.tabIndex >= 0 && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden')`;

async function tabOrder(path, size) {
  await open(path, size);
  const expected = await js(`${VISIBLE_FOCUSABLE}.length`);
  const seen = new Set(); let unnamed = 0, noRing = 0, offscreen = 0;
  await js(`window.__ids = new Map(); 0`);
  for (let i = 0; i < expected + 5; i++) {
    await press('Tab');
    const r = await js(`(() => { const e = document.activeElement; if (!e || e === document.body) return null; if (!window.__ids.has(e)) window.__ids.set(e, window.__ids.size);
      const cs = getComputedStyle(e); const b = e.getBoundingClientRect();
      return { id: window.__ids.get(e), named: Boolean((e.getAttribute('aria-label') || e.textContent || e.value || e.placeholder || (e.labels && e.labels[0] && e.labels[0].textContent) || '').trim()),
        ring: cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2, inView: b.bottom > 0 && b.top < innerHeight && b.right > 0 && b.left < innerWidth, small: e.matches('button, summary, input') && b.height < 24 }; })()`);
    if (!r) break; // focus left the page: the cycle is complete
    if (seen.has(r.id)) break;
    seen.add(r.id); if (!r.named) unnamed++; if (!r.ring) noRing++; if (!r.inView) offscreen++;
  }
  must(seen.size === expected, `Tab reached ${seen.size} of ${expected} controls`);
  must(unnamed === 0, `${unnamed} focused controls have no accessible name`);
  must(noRing === 0, `${noRing} focused controls show no focus ring`);
  must(offscreen === 0, `${offscreen} focused controls were not scrolled into view`);
  return `${expected} controls`;
}

await check('keyboard: every control is reachable by Tab, named, ringed and scrolled into view (replay, desktop)', () => tabOrder('/'));
await check('keyboard: same on a 390 px phone layout (replay)', () => tabOrder('/', { width: 390, height: 844 }));
await check('keyboard: same in live mode', () => tabOrder('/?mode=live'));
await check('keyboard: same in the agent run view', () => tabOrder('/?mode=agent'));

await check('keyboard: no positive tabindex, and nothing clickable that is not a native control', async () => {
  await open('/');
  const bad = await js(`[...document.querySelectorAll('[tabindex]')].filter((e) => e.tabIndex > 0).length + [...document.querySelectorAll('[onclick], [role=button]:not(button)')].length`);
  must(bad === 0, `${bad} offending elements`);
});

await check('keyboard: first Tab is the skip link, and Enter moves past the header', async () => {
  await open('/');
  await press('Tab');
  const a = await active(); must(a.cls === 'skip', `first stop was ${a.tag} "${a.text}"`);
  await press('Enter'); await press('Tab');
  must(await js(`Boolean(document.activeElement.closest('main'))`), 'next stop after the skip link is not inside main');
});

await check('keyboard: Enter on "Run next check" advances the replay and focus stays on a control', async () => {
  await open('/');
  const before = await js(`fetch('/api/replay').then((r) => r.json()).then((v) => v.step)`);
  await tabTo(`e.dataset.act === 'next'`);
  await press('Enter'); await settle();
  const after = await js(`fetch('/api/replay').then((r) => r.json()).then((v) => v.step)`);
  must(after === before + 1, `step went ${before} -> ${after}`);
  const a = await active(); must(a.act === 'next', `focus landed on ${a.tag}#${a.id} "${a.text}"`);
  await press('Space'); await settle();
  must((await js(`fetch('/api/replay').then((r) => r.json()).then((v) => v.step)`)) === before + 2, 'Space did not activate the button');
});

await check('keyboard: focus is never dropped when a control disappears (replay run to the end, then reset)', async () => {
  await open('/');
  await tabTo(`e.dataset.act === 'next'`);
  for (let i = 0; i < 9; i++) { if (!(await js(`document.activeElement.dataset.act === 'next' && !document.activeElement.disabled`))) break; await press('Enter'); await settle(); }
  must(await js(`document.activeElement !== document.body && document.activeElement !== null`), 'focus fell back to the page body');
  await tabTo(`e.dataset.act === 'reset'`); await press('Enter'); await settle();
  must((await js(`fetch('/api/replay').then((r) => r.json()).then((v) => v.step)`)) === 0, 'reset by keyboard failed');
  await js(`fetch('/api/replay/goto', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"step":2}' }).then(() => 0)`);
});

await check('keyboard: the mode switch works with Enter and Space and reports its state', async () => {
  await open('/');
  await tabTo(`e.id === 'mode-live'`); await press('Enter'); await settle();
  must(await js(`document.getElementById('mode-live').getAttribute('aria-pressed') === 'true' && Boolean(document.getElementById('liveform'))`), 'Live did not open');
  must((await active()).id === 'mode-live', 'focus left the switch');
  await press('Tab'); await press('Space'); await settle();
  must(await js(`document.getElementById('mode-agent').getAttribute('aria-pressed') === 'true' && !document.getElementById('agentrun').hidden && document.getElementById('grid').hidden`), 'Agent run did not open');
});

await check('keyboard: an agent-run attempt opens and closes with Enter', async () => {
  await open('/?mode=agent');
  await tabTo(`e.tagName === 'SUMMARY'`); await press('Enter');
  must(await js(`document.activeElement.parentElement.open === true`), 'details did not open');
  await press('Enter');
  must(await js(`document.activeElement.parentElement.open === false`), 'details did not close');
});

await check('keyboard: the live form submits with Enter and shows the error in a live region', async () => {
  await open('/?mode=live');
  await tabTo(`e.name === 'mint'`); await type('0xdeadbeef'); await press('Enter'); await settle();
  const err = await js(`(() => { const e = document.querySelector('.err'); return e ? { text: e.textContent, role: e.getAttribute('role') } : null; })()`);
  must(err && /not a Solana address/.test(err.text), `no error shown (${JSON.stringify(err)})`);
  must(err.role === 'alert', 'the error is not announced (no role=alert)');
  must((await active()).tag === 'INPUT', 'focus left the field after the error');
});

await check('keyboard: the theme button toggles with Enter', async () => {
  await open('/');
  const t0 = await js(`document.documentElement.dataset.theme || ''`);
  await tabTo(`e.id === 'theme'`); await press('Enter');
  must((await js(`document.documentElement.dataset.theme`)) !== t0, 'theme did not change');
  await press('Enter');
});

const MOTION = `[...document.querySelectorAll('*')].filter((e) => { const cs = getComputedStyle(e); const d = (v) => v.split(',').some((x) => parseFloat(x) > 0); return (cs.animationName !== 'none' && d(cs.animationDuration)) || d(cs.transitionDuration); }).length`;
await check('reduced motion: with the setting on, no element animates or transitions in any view', async () => {
  let total = 0;
  for (const path of ['/', '/?mode=live', '/?mode=agent']) {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await open(path);
    const normal = await js(MOTION); total += normal;
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await open(path);
    must(await js(`matchMedia('(prefers-reduced-motion: reduce)').matches`), 'emulation not applied');
    const reduced = await js(MOTION);
    must(reduced === 0, `${reduced} elements still move on ${path}`);
    must((await js(`getComputedStyle(document.documentElement).scrollBehavior`)) !== 'smooth', 'smooth scrolling is still on');
  }
  must(total > 0, 'the check is vacuous: nothing moves even without the setting');
  return `${total} moving elements without the setting, 0 with it`;
});

await check('reduced motion: the replay still works with the setting on', async () => {
  await open('/');
  const before = await js(`fetch('/api/replay').then((r) => r.json()).then((v) => v.step)`);
  await tabTo(`e.dataset.act === 'next'`); await press('Enter'); await settle();
  must((await js(`fetch('/api/replay').then((r) => r.json()).then((v) => v.step)`)) === before + 1, 'did not advance');
  must(await js(`Boolean(document.querySelector('#label').textContent.trim())`), 'verdict did not render');
});

await check('decision mint has a Solana Explorer link and an accessible copy control', async () => {
  await open('/');
  const mint = await js(`document.querySelector('[data-copy-mint]').dataset.copyMint`);
  must(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint), 'invalid mint address');
  must(await js(`document.querySelector('.tag .mint a').href`) === 'https://explorer.solana.com/address/' + mint, 'missing Solana Explorer address');
  must(await js(`document.querySelector('[data-copy-mint]').getAttribute('aria-label')`) === 'Copy mint address', 'missing copy label');
});

await check('no uncaught page errors during any check', async () => { must(pageErrors.length === 0, pageErrors.slice(0, 3).join(' | ')); });
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}${r.note ? `  [${r.note}]` : ''}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\nUI checks: ${results.length - failed} passed, ${failed} failed (Chrome ${(await send('Browser.getVersion')).product})`);
ws.close(); proc.kill(); app.close(); await sleep(300); rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
