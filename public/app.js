// Renders what the server decided. No rule, threshold or key lives in this file.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const state = { mode: ['live', 'agent'].includes(new URLSearchParams(location.search).get('mode')) ? new URLSearchParams(location.search).get('mode') : 'replay', view: null, mint: null, seq: null, busy: false, error: null, resubmit: null, mcp: null };

const price = (n) => {
  if (n === null || n === undefined) return 'no price';
  if (n >= 1) return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return '$' + Number(n.toPrecision(4)).toLocaleString('en-US', { maximumFractionDigits: 12 });
};
const money = (n) => (n === null || n === undefined ? 'not valued' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const qty = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const clock = (ms) => new Date(ms).toISOString().slice(11, 19) + ' UTC';
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const short = (m) => m.slice(0, 4) + '…' + m.slice(-4);
const TOOL = { identity: 'CoinGecko · contract lookup', onchain: 'CoinGecko · on-chain token record', coingecko: 'CoinGecko · price', decimals: 'Solana RPC · mint decimals', jupiter: 'Jupiter · $100 quote', jupiterSmall: 'Jupiter · $10 quote', slot: 'Solana RPC · current slot' };

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

async function run(fn) {
  if (state.busy) return;
  state.busy = true; state.error = null; render();
  try { await fn(); } catch (e) { state.error = e.message === 'Failed to fetch' ? 'Could not reach Price Hold. Check your connection and try again.' : e.message; }
  state.busy = false; render();
}

function take(view, { follow = true } = {}) {
  state.view = view;
  if (view.mode === 'agent') return;
  if (follow || !view.events.some((e) => e.seq === state.seq)) {
    const hero = view.rows[0]?.mint;
    const latest = view.mode === 'replay' ? view.events.find((e) => e.request.mint === (state.mint && follow === 'mint' ? state.mint : hero)) : view.events[0];
    state.seq = latest?.seq ?? null; state.mint = latest?.request.mint ?? null;
  }
}
const load = () => run(async () => take(await api(state.mode === 'agent' ? '/api/agent-run' : `/api/${state.mode}`)));

function setMode(mode) {
  state.mode = mode; state.resubmit = null; document.body.dataset.mode = mode;
  $('network').textContent = mode === 'live' ? 'Solana mainnet reads' : 'Recorded mainnet data';
  $('mode-replay').setAttribute('aria-pressed', String(mode === 'replay'));
  $('mode-live').setAttribute('aria-pressed', String(mode === 'live'));
  $('mode-agent').setAttribute('aria-pressed', String(mode === 'agent'));
  history.replaceState(null, '', mode === 'replay' ? location.pathname : `?mode=${mode}`);
  load();
}

// Rendering replaces the markup, so remember which control had keyboard focus and give it back.
const focusKey = (el) => {
  if (!el || el === document.body) return null;
  if (el.id) return `#${el.id}`;
  for (const k of ['act', 'goto', 'seq', 'mint', 'preset']) if (el.dataset?.[k] !== undefined) return `[data-${k}="${CSS.escape(el.dataset[k])}"]`;
  if (el.name && el.form?.id) return `#${el.form.id} [name="${el.name}"]`;
  return null;
};
let lastFocus = null;
function render() {
  // Controls are disabled while a request runs, which drops focus; keep the last key until it can be restored.
  const key = focusKey(document.activeElement) ?? lastFocus;
  lastFocus = state.busy ? key : null;
  paint();
  if (key && !state.busy && focusKey(document.activeElement) !== key) {
    const el = document.querySelector(key);
    (el && !el.disabled ? el : $('main-title')).focus({ preventScroll: true });
  }
}
function paint() {
  const v = state.view;
  document.body.classList.toggle('busy', state.busy);
  if (!v) {
    $('label').innerHTML = state.error
      ? `<div class="empty"><p role="alert">${esc(state.error)}</p><button type="button" class="btn" data-act="retry-load">Try again</button></div>`
      : '<div class="empty skeleton" role="status">Loading the example…</div>';
    return;
  }
  for (const el of document.querySelectorAll('[data-cfg]')) el.textContent = v.cfg[el.dataset.cfg];
  const agent = v.mode === 'agent';
  $('agentrun').hidden = !agent; $('grid').hidden = agent; $('controls').hidden = agent;
  if (agent) { $('modeline').innerHTML = agentLine(v.run); $('agentrun').innerHTML = agentRun(v.run); return; }
  if (v.unavailable) {
    $('grid').hidden = true; $('controls').hidden = true;
    $('modeline').textContent = v.unavailable;
    return;
  }
  $('modeline').innerHTML = v.mode === 'replay'
    ? `<span class="pill real">Replay</span> Real responses recorded ${esc(stamp(v.recordedAt))}. Injected faults are labelled. Wallet balances are simulated.`
    : `<span class="pill real">Live</span> Checks call CoinGecko, Jupiter and Solana mainnet now. Read-only. ${v.isolated ? 'Hosted checks are isolated. The MCP demo keeps recovery history for one run only.' : `CoinGecko key: ${esc(v.coingeckoKey)}.`}`;
  const form = $('liveform'); const keep = form ? { mint: form.mint.value, symbol: form.symbol.value } : null;
  $('controls').innerHTML = v.mode === 'replay' ? replayControls(v) : liveControls(v);
  if (keep && $('liveform')) { $('liveform').mint.value = keep.mint; $('liveform').symbol.value = keep.symbol; }
  const e = v.events.find((x) => x.seq === state.seq);
  $('label').innerHTML = e ? label(e, v) : `<p class="empty">${v.mode === 'live' ? 'No live check yet. Paste a Solana mint above, or pick one of the examples. A check takes a few seconds and makes up to 12 read-only calls.' : 'The replay is at the start. Press “Run next check”.'}</p>`;
  $('trace').innerHTML = e ? trace(e) : '';
  $('rules').innerHTML = e ? rules(e) : '';
  $('action').innerHTML = v.mode === 'replay' ? action(v) : liveApi(v);
  $('wallet').innerHTML = wallet(v);
  $('log').innerHTML = log(v);
}

const runLabel = (r) => (r.start?.mode === 'live' ? 'Live' : `Not live (${esc(r.start?.mode ?? 'unknown')})`);
function agentLine(r) {
  if (!r) return '<span class="pill">No run yet</span> <span>No agent log was found.</span>';
  return `<span class="pill real">${runLabel(r)}</span> <span>A scheduled run against CoinGecko, Jupiter and Solana mainnet. Actions are sandbox only; balances are simulated.</span>`;
}
const dur = (s) => (s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`);
function agentRun(r) {
  if (!r) return `<p class="empty">No agent run has been recorded. Start one with <code>npm run agent</code>; it appends to <code>data/agent-run.jsonl</code> and appears here.</p>`;
  const s = r.summary; const st = r.start;
  const paused = (r.pauses ?? []).reduce((n, p) => n + p.paused_sec, 0);
  const secs = r.end?.active_sec ?? Math.round((Date.parse(s.lastAt) - Date.parse(st.at)) / 1000) - paused;
  const reasons = Object.entries(s.reasons).sort((a, b) => b[1] - a[1]);
  const by = new Map();
  for (const a of r.attempts) { const t = by.get(a.input.ticker) ?? { ticker: a.input.ticker, mint: a.input.mint, ex: 0, ref: 0, last: null }; a.outcome === 'EXECUTED' ? t.ex++ : t.ref++; t.last = a; by.set(a.input.ticker, t); }
  return `
  <h2>Agent run · ${runLabel(r)} · ${esc(stamp(Date.parse(st.at)))} to ${esc(clock(Date.parse(s.lastAt)))}</h2>
  <div class="panel"><p>The agent worked through a watchlist of ${st.watchlist.length} tokens with no one at the controls. Every ${st.schedule.intervalSec} s per token it planned a sandbox action worth $${st.schedule.usd}, asked the gate, and either ran it or backed off (${st.schedule.retryBackoffSec.join(' s, ')} s) and tried again, giving up after ${st.schedule.maxAttempts} attempts. ${r.end ? '' : '<strong>This run is still in progress or was cut short: it has no end record.</strong>'}</p>
  <dl class="stats">
    <div><dt>Ran for</dt><dd>${dur(secs)}</dd></div>
    <div><dt>Attempts</dt><dd>${s.attempts}</dd></div>
    <div><dt>Actions run</dt><dd>${s.executed}</dd></div>
    <div><dt>Refused</dt><dd>${s.refused}</dd></div>
    <div><dt>Retries</dt><dd>${s.retries}</dd></div>
    <div><dt>Released after a hold</dt><dd>${s.releasedAfterHold}</dd></div>
    <div><dt>Given up</dt><dd>${s.abandoned}</dd></div>
    <div><dt>Longest silence</dt><dd>${dur(s.longestGapSec)}</dd></div>
  </dl>
  ${reasons.length ? `<p class="sub">Why actions were refused: ${reasons.map(([k, n]) => `${esc(k)} (${n})`).join(' · ')}</p>` : '<p class="sub">No action was refused in this run.</p>'}
  ${paused ? `<p class="sub">The machine running the agent was suspended ${r.pauses.length} time(s), ${dur(paused)} in total. The agent resumed on its own; that time is not counted in “Ran for”.</p>` : ''}
  <p class="sub">Log file: <code>${esc(r.file)}</code>, append-only, one JSON object per attempt.</p>
  ${r.badLines ? `<p class="err">${r.badLines} line(s) of the log could not be read and are not shown.</p>` : ''}</div>
  <h2>By token</h2>
  <div class="panel scroll"><table><thead><tr><th>Token</th><th>Actions run</th><th>Refused</th><th>Last result</th></tr></thead><tbody>
  ${[...by.values()].map((t) => `<tr><td><strong>${esc(t.ticker)}</strong> <span class="mono sub">${esc(short(t.mint))}</span></td><td>${t.ex}</td><td>${t.ref}</td><td>${t.last.outcome === 'EXECUTED' ? '<span class="pill ok">Ran</span>' : `<span class="pill hold">Refused</span> ${esc(t.last.reason)}`}</td></tr>`).join('')}
  </tbody></table></div>
  <h2>Every attempt · newest first</h2>
  <ul class="attempts">${r.attempts.slice().reverse().map(attemptRow).join('')}</ul>`;
}
function attemptRow(a) {
  const ok = a.outcome === 'EXECUTED'; const ev = a.evidence ?? {};
  const head = ok ? `ran: ${esc(qty(a.tokens))} ${esc(a.input.ticker)} at ${esc(price(a.price_usd))}` : `refused: ${esc(a.reason)}${a.next === 'retry' ? `, retry in ${a.retry_in_sec} s` : a.next === 'abandoned' ? ', gave up' : ''}`;
  const m = ev.coingecko_mark; const q = ev.jupiter_quote; const id = ev.identity;
  return `<li><details><summary><span class="mono">${esc(a.at.slice(11, 19))}</span> <span class="pill ${ok ? 'ok' : 'hold'}">${ok ? 'Ran' : 'Refused'}</span> <strong>${esc(a.input.ticker)}</strong> $${a.input.usd} · ${head}${a.attempt > 1 ? ` · attempt ${a.attempt}` : ''}</summary>
  <div class="detail"><p class="sub">${esc(a.action)} · decision ${a.decision} · ${a.calls} calls in ${a.duration_ms} ms · <span class="mono">${esc(a.input.mint)}</span></p>
  <ul class="plain">
    <li>CoinGecko identity: ${id ? (id.error ? esc(id.error) : `${esc(id.name)} (${esc(id.symbol)})${id.cached ? ', cached' : ''}`) : 'not checked'}</li>
    <li>CoinGecko mark: ${m ? (m.error ? esc(m.error) : `${esc(price(m.usd))}, updated ${esc(m.last_updated_at.slice(11, 19))} UTC${m.cached ? ', cached' : ''}`) : 'not fetched'}</li>
    <li>Jupiter quote: ${q ? (q.error ? esc(q.error) : `${esc(price(q.usd_per_token))} at slot ${q.slot} ($${q.probe_usd} probe)`) : 'not fetched'}</li>
    <li>Solana tip slot: ${ev.solana_tip_slot ?? 'not read'}</li>
  </ul>
  <table><tbody>${a.rules.map((x) => `<tr><td>${esc(x.id)} ${esc(x.name)}<br><span class="sub">${esc(x.detail ?? '')}</span></td><td>${x.result === 'pass' ? '<span class="pill ok">Pass</span>' : x.result === 'fail' ? '<span class="pill hold">Fail</span>' : '<span class="pill">Not run</span>'}</td></tr>`).join('')}</tbody></table></div></details></li>`;
}

function replayControls(v) {
  const cur = v.step ? v.steps[v.step - 1] : null;
  const done = v.step >= v.steps.length;
  return `<ol class="rail">${v.steps.map((s, i) => `<li><button type="button" data-goto="${i + 1}" class="${i + 1 === v.step ? 'current' : i + 1 < v.step ? 'done' : ''}" ${i + 1 === v.step ? 'aria-current="step"' : ''} aria-label="Step ${i + 1}: ${esc(s.title)}${s.injected ? ', injected fault' : ''}"><span class="n">${i + 1}</span><span class="tt">. ${esc(s.title)}</span><small>${s.injected ? 'injected fault' : 'recorded'}</small></button></li>`).join('')}</ol>
  <div class="stepbar">
    <div class="what">${cur ? `<strong>Step ${v.step} of ${v.steps.length}: ${esc(cur.title)}</strong> <span class="pill ${cur.injected ? 'inject' : 'real'}">${cur.injected ? 'Injected fault' : 'Recorded, unaltered'}</span><p>${esc(cur.blurb)}</p>` : '<strong>Start</strong><p>No check has run.</p>'}
    ${state.resubmit ? `<p role="status">Request <code>${esc(state.resubmit.requestId)}</code> delivered again: ${state.resubmit.duplicate && state.resubmit.unchanged ? 'recognised as a duplicate, nothing changed, no calls spent.' : 'state changed. This is a bug.'}</p>` : ''}
    ${state.error ? `<p class="err" role="alert">${esc(state.error)}</p>` : ''}</div>
    <div class="acts">
      <button type="button" class="btn primary" data-act="next" ${done || state.busy ? 'disabled' : ''}>${done ? 'Replay finished' : state.busy ? 'Checking…' : 'Run next check'}</button>
      <button type="button" class="btn" data-act="resubmit" ${!v.step || state.busy ? 'disabled' : ''}>Send same request again</button>
      <button type="button" class="btn" data-act="reset" ${state.busy ? 'disabled' : ''}>Start over</button>
    </div>
  </div>`;
}

function liveControls(v) {
  return `<div class="stepbar"><form id="liveform" class="what" novalidate>
    <div class="liveform">
      <label>Solana mint address<input name="mint" required autocomplete="off" spellcheck="false" placeholder="7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr"></label>
      <label>Ticker you expect (optional)<input name="symbol" autocomplete="off" spellcheck="false" placeholder="POPCAT" maxlength="20"></label>
      <button class="btn primary" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Checking…' : 'Check price'}</button>
    </div>
    <div class="presets">Examples: ${v.rows.slice(0, 4).map((r) => `<button type="button" class="btn" data-preset="${esc(r.mint)}" data-symbol="${esc(r.symbol)}">${esc(r.symbol)}</button>`).join('')}
      ${v.events.length ? '<button type="button" class="ghost" data-act="clear">Clear live history</button>' : ''}</div>
    ${state.error ? `<p class="err" role="alert">${esc(state.error)}</p>` : ''}
  </form></div>`;
}

function label(e, v) {
  const held = e.after === 'HELD';
  const inj = e.meta?.injected;
  const sym = e.request.symbol ?? e.evidence.identity?.symbol ?? 'Unnamed mint';
  return `<h2>Decision ${e.seq} · ${esc(stamp(e.decidedAt))}</h2>
  <article class="tag fade ${held ? 'held' : ''}">
    <div class="who"><span>${esc(sym)}</span>
      <span class="pill ${inj ? 'inject' : 'real'}">${inj ? 'Injected fault' : v.mode === 'live' ? 'Live' : 'Recorded, unaltered'}</span></div>
    <div class="mint"><a href="https://explorer.solana.com/address/${esc(e.request.mint)}" target="_blank" rel="noopener" title="${esc(e.request.mint)}">Mint ${esc(short(e.request.mint))} ↗</a><button type="button" class="btn" data-copy-mint="${esc(e.request.mint)}" aria-label="Copy mint address">Copy</button></div>
    <div class="price num ${e.markUsd === null ? 'none' : ''}">${e.markUsd === null ? 'No price' : esc(price(e.markUsd))}</div>
    <div class="sub">${e.markUsd === null ? 'No CoinGecko mark was obtained.' : `CoinGecko mark${inj ? ' as delivered with the injected fault' : ''}`}</div>
    <div class="row"><span class="stamp ${held ? 'held' : 'ok'}">${held ? 'HELD' : e.change === 'released' ? 'RELEASED' : 'ADMITTED'}</span>
      <strong>${held ? esc(cap(e.change.startsWith('recovering') ? `passing, not yet released (${e.streak} of ${v.cfg.recoveryPasses})` : e.causeLabel)) : 'All five rules passed'}</strong></div>
    <ul class="say">${e.explanation.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
    ${e.aiNote ? `<div class="note"><b>Model note · not part of the decision</b>${esc(e.aiNote.text ?? e.aiNote.error ?? '')}</div>` : ''}
    ${v.llm && !e.aiNote ? `<div class="row"><button type="button" class="btn" data-act="note">Add a model note</button><span class="sub">Optional. Cannot change the decision.</span></div>` : ''}
  </article>`;
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function trace(e) {
  return `<h2>What the agent did · ${e.calls} call${e.calls === 1 ? '' : 's'} in ${((e.decidedAt - e.startedAt) / 1000).toFixed(1)} s</h2>
  <ol class="thread">${e.trace.map((s) => s.type === 'stop'
    ? `<li class="stop"><div class="head"><span>Stop</span><span class="t">${esc(clock(s.at))}</span></div><div class="why">${esc(s.why)}</div></li>`
    : `<li class="${s.ok ? 'ok' : 'fail'}"><div class="head"><span>${esc(TOOL[s.tool])}${s.attempt > 1 ? ` · attempt ${s.attempt}` : ''}</span><span class="t">${esc(clock(s.at))}</span>${s.injected ? '<span class="pill inject">Injected</span>' : ''}${s.cached ? '<span class="pill">Cached</span>' : ''}</div>
       <div class="res">${s.ok ? '' : 'Failed: '}${esc(s.summary)}</div><div class="why">${esc(s.why)}${s.waitedMs ? ` Waited ${s.waitedMs} ms.` : ''} ${/^https:\S+$/.test(s.url ?? "") ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">Request URL</a>` : ''}</div></li>`).join('')}</ol>`;
}

function rules(e) {
  return `<h2>Rules · fixed code, not a model</h2><div class="panel"><table><thead><tr><th>Rule and evidence</th><th>Result</th></tr></thead><tbody>
  ${e.rules.map((r) => `<tr><td><strong>${r.id}</strong> ${esc(r.name)}<div class="sub" style="font-size:13px;color:var(--ink-2)">${esc(r.detail)}</div></td>
    <td class="${r.pass === true ? 'rule-pass' : r.pass === false ? 'rule-fail' : 'rule-na'}">${r.pass === true ? '✓ Pass' : r.pass === false ? '✕ Fail' : '– Not run'}</td></tr>`).join('')}
  </tbody></table></div>`;
}

function action(v) {
  const i = v.intents[0];
  if (!i) return `<h2>Agent action · simulated</h2><div class="panel act"><div class="big">No action queued yet</div><p>At step 2 the sandbox agent tries to send $250 of POPCAT, sized from the price Price Hold serves.</p></div>`;
  const a = i.attempts.at(-1);
  const refusals = i.attempts.filter((x) => x.outcome === 'REFUSED');
  const first = refusals.find((x) => x.unguardedTokens);
  return `<h2>Agent action · simulated</h2><div class="panel act fade">
    <div class="big">Send $${i.usd} of ${esc(i.symbol)} <span class="pill ${i.status === 'EXECUTED' ? 'ok' : 'hold'}">${i.status === 'EXECUTED' ? 'Ran' : 'Refused'}</span></div>
    ${i.status === 'EXECUTED'
      ? `<p><strong>Ran at ${esc(clock(i.result.at))}</strong> on decision ${i.result.decision}: ${qty(i.result.tokens)} ${esc(i.symbol)} at ${price(i.result.priceUsd)}. Nobody pressed anything; it ran when the price was released.</p><p>Refused ${refusals.length} time${refusals.length === 1 ? '' : 's'} while the price was held.</p>`
      : `<p><strong>Refused at ${esc(clock(a.at))}</strong> on decision ${a.decision}: ${esc(a.reason)}. Attempt ${i.attempts.length}; it is retried after every check.</p>`}
    ${first ? `<div class="cf">Sized from the faulty mark at step 2, this action would have sent <strong>${qty(Math.round(first.unguardedTokens))} ${esc(i.symbol)}</strong>. The simulated wallet holds ${qty(first.balance)}.</div>` : ''}
    <p>Simulated balance only. Nothing is signed or sent.</p></div>`;
}

function liveApi(v) {
  if (v.isolated) {
    const policy = state.mcp?.policy;
    return `<h2>Live agent action</h2><div class="panel act"><div class="big">Ask before you size</div>
    <p>The hosted MCP demo starts with a deliberately wrong ticker for the POPCAT mint, then corrects it. Live providers and the usual recovery rules decide if it can size a simulated $250 action. Nothing is signed or sent.</p>
    <button type="button" id="mcp-demo" data-act="mcp" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Working…' : 'Run live MCP demo'}</button>
    ${policy ? `<p><a href="https://solscan.io/account/${encodeURIComponent(policy.address)}?cluster=devnet">On-chain policy · Devnet</a>: ${esc(policy.maxStalenessSec)} s max age · ${esc(policy.maxDivergenceBps)} bps max divergence · $${esc(policy.maxNotionalUsd)} cap.</p>` : ''}
    <ol aria-live="polite">${(state.mcp?.attempts ?? []).map((a) => `<li><strong>${a.refused ? 'Refused' : 'Allowed'}</strong> · expected ${esc(a.expectedTicker)} · ${a.refused ? esc(a.reason) : `${qty(a.tokens)} POPCAT at ${price(a.price_usd)}`}${a.slot ? ` · slot ${a.slot}` : ''}</li>`).join('')}</ol></div>`;
  }
  const m = state.mint ?? v.rows[0].mint;
  return `<h2>Use it from your agent</h2><div class="panel act"><div class="big">Ask before you size</div>
  <p>Your agent calls the local gate, not CoinGecko. A held price returns HTTP 409 and no number.</p>
  <p><code style="overflow-wrap:anywhere">GET /api/v1/price/${esc(short(m))}</code><br><code>POST /api/v1/size {"mint","usd"}</code></p>
  <p>Decisions are reused for ${v.cfg.serveTtlSec} s, then checked again.</p></div>`;
}

function wallet(v) {
  const t = v.totals;
  const replay = v.mode === 'replay';
  return `<h2>${replay ? 'Simulated wallet as the agent sees it' : 'Mints checked live'}</h2><div class="panel">
  ${replay ? `<div class="totals"><div><span>With Price Hold</span><b>${money(t.shown)}</b></div><div class="${Math.abs(t.unguarded - t.shown) / (t.shown || 1) > 0.05 ? 'bad' : ''}"><span>Trusting the last mark alone</span><b>${money(t.unguarded)}</b></div></div>` : ''}
  ${v.rows.map((r) => { const s = r.served; const held = s.status === 'HELD';
    return `<button type="button" class="wrow" data-mint="${esc(r.mint)}" ${r.mint === state.mint ? 'aria-current="true"' : ''}>
      <span class="s">${esc(r.symbol)} <span class="pill ${held ? 'hold' : s.status === 'ADMITTED' ? 'ok' : ''}">${held ? 'Held' : s.status === 'ADMITTED' ? 'Admitted' : 'Not checked'}</span></span>
      <span class="v">${replay ? money(r.value) : price(r.displayPrice)}</span>
      <span class="d">${held ? `${esc(cap(s.cause))}. ${s.heldMarkUsd !== null && s.heldMarkUsd !== undefined ? `Held mark ${price(s.heldMarkUsd)}. ` : ''}${s.lastAdmitted ? `Showing last admitted ${price(s.lastAdmitted.priceUsd)} from ${clock(s.lastAdmitted.admittedAt)}.` : 'Never admitted, so not valued.'}`
        : s.status === 'ADMITTED' ? `${replay ? `${qty(r.balance)} × ` : ''}${price(s.priceUsd)} · admitted ${clock(s.admittedAt)}` : esc(short(r.mint))}</span></button>`; }).join('')}
  </div>`;
}

function log(v) {
  if (!v.events.length) return '';
  return `<h2>Decision log · ${v.events.length}</h2><div class="panel logscroll">${v.events.map((e) => `<button type="button" class="logrow" data-seq="${e.seq}" ${e.seq === state.seq ? 'aria-current="true"' : ''}>
    <span class="t">${e.seq}</span><span>${esc(e.request.symbol ?? short(e.request.mint))} · ${esc(e.change)}${e.meta?.injected ? ' <span class="pill inject">Injected</span>' : ''}</span><span class="t">${esc(clock(e.decidedAt))}</span></button>`).join('')}</div>`;
}

document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  if (b.dataset.goto) return run(async () => { state.resubmit = null; take(await api('/api/replay/goto', { step: Number(b.dataset.goto) })); });
  if (b.dataset.seq) { const e = state.view.events.find((x) => x.seq === Number(b.dataset.seq)); state.seq = e.seq; state.mint = e.request.mint; return render(); }
  if (b.dataset.mint) { const e = state.view.events.find((x) => x.request.mint === b.dataset.mint); state.mint = b.dataset.mint; state.seq = e?.seq ?? null; return render(); }
  if (b.dataset.preset) { const f = $('liveform'); f.mint.value = b.dataset.preset; f.symbol.value = b.dataset.symbol; return f.requestSubmit(); }
  const act = b.dataset.act;
  if (act === 'retry-load') return load();
  if (b.dataset.copyMint) {
    try {
      await navigator.clipboard.writeText(b.dataset.copyMint);
      b.textContent = 'Copied';
      $('copy-state').textContent = 'Mint address copied.';
    } catch {
      b.textContent = 'Copy blocked';
      $('copy-state').textContent = 'Copy blocked. Open the mint in Solana Explorer to copy it.';
    }
    return;
  }
  if (act === 'next') return run(async () => { state.resubmit = null; take(await api('/api/replay/next', { step: state.view.step })); });
  if (act === 'reset') return run(async () => { state.resubmit = null; take(await api('/api/replay/reset', {})); });
  if (act === 'resubmit') return run(async () => { const r = await api('/api/replay/resubmit', { step: state.view.step }); state.resubmit = r.resubmit; take(r, { follow: false }); });
  if (act === 'clear') return run(async () => take(await api('/api/live/clear', {})));
  if (act === 'mcp') return run(async () => {
    state.mcp = null;
    const response = await fetch('/api/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'demo_size_action', arguments: {} } }),
      signal: AbortSignal.timeout(55000),
    });
    const { result } = await response.json();
    if (!response.ok || result?.isError || !result?.structuredContent) throw new Error('Live MCP demo unavailable. Try again.');
    state.mcp = result.structuredContent;
  });
  if (act === 'note') return run(async () => { await api('/api/note', { mode: state.mode, seq: state.seq }); take(await api(`/api/${state.mode}`), { follow: false }); });
});
document.addEventListener('submit', (ev) => {
  if (ev.target.id !== 'liveform') return;
  ev.preventDefault();
  const mint = ev.target.mint.value.trim(); const symbol = ev.target.symbol.value.trim();
  if (!mint) { state.error = 'Paste a Solana mint address first.'; return render(); }
  run(async () => { const r = await api('/api/live/check', { mint, symbol }); take(r); state.seq = r.decision; state.mint = mint; });
});
$('mode-replay').addEventListener('click', () => setMode('replay'));
$('mode-live').addEventListener('click', () => setMode('live'));
$('mode-agent').addEventListener('click', () => setMode('agent'));
$('theme').addEventListener('click', () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = t; localStorage.setItem('ph-theme', t); });
setMode(state.mode);
