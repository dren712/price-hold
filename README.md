# Price Hold

Price Hold helps developers stop an automated tool from using a bad token price. It checks that the token is the one requested, that the price is recent, and that an independent Jupiter quote agrees with the CoinGecko price. When a check fails, it withholds the amount rather than guessing. A held price needs two passing checks on advancing Solana slots before it can be used again.

[Try the recorded replay](https://price-hold-long-tail.vercel.app) · [Run the hosted live check](https://price-hold-long-tail.vercel.app/?mode=live)

Entry for the AI Agents track of the CoinGecko x Superteam "Long Tail" hackathon. Price data by [CoinGecko](https://www.coingecko.com/en/api).

![First screen: a held price with its verdict](docs/screenshots/01-first-screen-held-desktop.png)

## Who it is for

A developer whose agent values a wallet or sizes an action from one price. If that one price is stale, scaled wrong, attached to the wrong mint, or missing, the agent acts on it anyway. Price Hold is the check in front of that number.

## What it does

1. **Identity first.** Asks CoinGecko whether it lists the exact mint (`/coins/solana/contract/{mint}`), and whether the ticker matches the one the caller expects. A mint with no CoinGecko contract match is held, even if Jupiter will quote it.
2. **Mark.** Reads the CoinGecko price and its `last_updated_at`. Freshness is measured from `last_updated_at`, not from when the request was made.
3. **Independent observation.** Reads the mint's decimals from Solana RPC, then asks Jupiter how much of the token $100 of USDC buys. If the two disagree it repeats at $10 to separate trade-size impact from a real disagreement. Reads the current slot to confirm the quote is at the chain tip.
4. **Five fixed rules decide** (`src/policy.mjs`). All must pass.
5. **Hold blocks something.** `src/sandbox.mjs` and `POST /api/v1/size` refuse to size an action from a held price. A held price needs 2 passes in a row, each on a newer Solana slot, to be released. The waiting sandbox action then runs without anyone pressing anything.

| Rule | Passes when |
|---|---|
| R1 | the request names a Solana mint |
| R2 | CoinGecko lists this exact mint, under the expected ticker if one was given |
| R3 | a CoinGecko mark exists and `last_updated_at` is at most 300 s old |
| R4 | a Jupiter quote exists, is at most 60 s old and within 150 slots of the chain tip |
| R5 | mark and quote differ by at most 2.5% |

### Difference from hiding unpriced tokens

A portfolio view that hides a token it cannot price (the demand research for this entry names Jupiter Portfolio; I did not verify that behaviour myself) leaves the agent with a smaller total and no explanation. Price Hold keeps the token visible, shows the held mark, the rule that failed, the evidence, and the last admitted price for display only, and restores the price when checks pass.

## Run it

Requires Node.js 20 or newer. `npm install` fetches one pinned dependency, the official MCP SDK (`@modelcontextprotocol/sdk` 1.32.2, plus `zod` 4.6.7 for its tool schemas). The web app, replay and agent run use none of it.

```bash
npm install
cp .env.example .env    # optional; every value may stay empty
npm test                # offline tests
npm run test:ui         # browser checks in headless Chrome (set CHROME_PATH if needed)
npm run replay          # the seven-step sample as text
npm run verify          # tests + replay self-check
npm start               # http://127.0.0.1:4317
npm run agent           # scheduled agent, live, 35 min by default (-- --minutes 5 for a short one)
npm run mcp             # MCP server on stdio
```

The page opens on step 2 of the replay: a held price, the reason, the evidence, and a refused action. "Run next check" walks the rest. "Live" runs the same code against CoinGecko, Jupiter and Solana mainnet for any mint you paste.

## The replay sample

`fixtures/recorded.json` holds seven rounds of real responses recorded on 12 Dec 2026 with `npm run record` (CoinGecko public API, Jupiter lite API, Solana mainnet RPC), for POPCAT, JUP, BONK, plus the CoinGecko 404 for a look-alike PYUSD mint. The replay feeds them through the same agent, policy, ledger and sandbox as live mode, on a clock taken from the recorded timestamps.

Faults are **injected** into the POPCAT responses only, and are labelled "Injected" in the UI, the CLI and the stored decision. Nothing injected is presented as a real incident.

| Step | Data | Result for POPCAT |
|---|---|---|
| 1 Clean | recorded | admitted |
| 2 Corrupt | injected: mark ÷ 1,000 | held, R5; diagnosed as a 10^-3 unit error; "$250 of POPCAT" refused (unguarded it would size 10.1 M tokens against a balance of 42,000) |
| 3 Conflicting | injected: quote returns 9% more tokens | held, R5 |
| 4 Unavailable | injected: CoinGecko HTTP 429 | 3 attempts with 0.5 s and 2 s pauses, then held, R3 |
| 5 Stale | injected: `last_updated_at` 21 min old | held, R3; no on-chain calls spent |
| 6 Recovering | recorded | all rules pass; still held, 1 of 2 |
| 7 Recovered | recorded | released; the waiting action runs |

Throughout, JUP and BONK stay admitted, and the look-alike PYUSD mint `8tVe…8RAw` stays held on identity after one call. Wallet balances are invented and simulated.

## Use it from an agent

```bash
curl http://127.0.0.1:4317/api/v1/price/7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr?symbol=POPCAT
curl -X POST http://127.0.0.1:4317/api/v1/size -H 'content-type: application/json' \
  -d '{"mint":"7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr","symbol":"POPCAT","usd":50}'
```

`POST /api/v1/check` with `{"mint", "ticker"}` returns the same body as the MCP `check_price` tool. `/size` returns the token amount when the price is admitted and HTTP 409 with the reason and no number when it is held. A decision is reused for 30 s, then checked again.

### MCP server

`src/mcp.mjs` is a stdio MCP server built on the official SDK. It wraps the same `LiveGate` object as the HTTP API (`src/gate.mjs`); there is no second copy of the rules.

| Tool | Input | Returns |
| --- | --- | --- |
| `check_price` | `mint`, optional `ticker` | `status` `admitted` with `price_usd`, or `held` with `reason`, the failed `rule`, all five rule results and the evidence (CoinGecko mark and `last_updated_at`, Jupiter quote and slot, chain tip, every attempt) |
| `size_action` | `mint`, `usd`, optional `ticker` | `tokens` and the admitted `price_usd`, or `refused: true` with the `reason` and no price or amount of any kind |

Claude Desktop (`claude_desktop_config.json`) or Cursor (`.cursor/mcp.json`), with your own absolute path:

```json
{
  "mcpServers": {
    "price-hold": {
      "command": "node",
      "args": ["/absolute/path/to/price-hold/src/mcp.mjs"],
      "env": { "COINGECKO_API_KEY": "" }
    }
  }
}
```

Tested with the SDK's own client, in memory and over real stdio (`test/mcp.test.mjs`). **Not tested inside Claude Desktop or Cursor.**

The public [live demo](https://price-hold-long-tail.vercel.app/?mode=live) also exposes a read-only Streamable HTTP MCP endpoint at `/api/mcp`. Its `demo_size_action` tool asks for simulated $250 POPCAT sizing, first with an intentionally wrong ticker and then with the correct one. Checks use live providers and an isolated ledger for that call. If live evidence still fails or the quote slot does not advance, the demo can end held instead of forcing a release. No funds move.

## The agent run

`npm run agent` starts `src/runner.mjs`: a loop with no language model and no one at the controls. For each token on a watchlist (POPCAT, JUP, BONK and the look-alike PYUSD mint) it plans a $20 sandbox action every 120 s, asks the gate, and runs the action only on an admitted price. A refused action is retried after 30 s, 60 s and 120 s, then given up after 4 attempts; a new one is planned at the next interval.

Every attempt is appended as one JSON line to `data/agent-run.jsonl`: time, input (ticker, mint, USD), verdict, reason, the five rule results, evidence, each tool call, the outcome and the next retry time. The file is only ever appended to.

**The 30-minute live run is not complete.** `evidence/` holds two real but partial live logs against CoinGecko (keyless), Jupiter and Solana mainnet: `agent-run-live-INTERRUPTED-17min.jsonl` (about 17 minutes of work on 12 Dec 2026, 49 attempts, 28 actions run, 21 refused, one hold for CoinGecko rate-limiting that released by itself; the machine was then suspended for hours, so its `run_end` duration is wrong) and `agent-run-live-STOPPED-EARLY.jsonl` (a rerun stopped after 92 seconds). Run `npm run agent` for a full one.

The "Agent run" tab shows `data/agent-run.jsonl` if present, otherwise `evidence/agent-run-live.jsonl` (not shipped yet), labelled with the mode recorded in the log.

## Keyless rate limits

- A good CoinGecko mark is reused for 30 s per mint (`PH_MARK_CACHE_SEC`). The freshness rule still measures age from `last_updated_at`, so a cached mark cannot look newer than it is. Cached evidence is labelled.
- Concurrent requests for one mint share one check and one CoinGecko call.
- A failed fetch is never cached.
- HTTP 429 after 3 attempts produces the reason **CoinGecko rate-limited**, in the rule detail, the API and MCP replies, the explanation ("held: CoinGecko rate-limited") and the agent log. It is never reported as a generic failure or as "not listed".

## How CoinGecko API is used

- `GET /coins/solana/contract/{mint}`: identity. The record must name the mint as its Solana contract.
- `GET /simple/token_price/solana?contract_addresses={mint}&vs_currencies=usd&include_last_updated_at=true`: the mark and its age.
- With `COINGECKO_API_KEY` set: `GET /onchain/networks/solana/tokens/{mint}` on the pro host with `x-cg-pro-api-key`, as a second identity source. The on-chain record must name the same address, the same ticker and (when present) the same coin id as the coin record, or rule R2 holds. **Tested with mocked responses only; the live keyed path is not tested** (no key was available).
- Works without a key, which is the default. `COINGECKO_API_KEY` is optional, read by the server only, sent as a header, and never appears in any response or in `public/`.
- Attribution is shown in the page footer and in API responses.

## Solana integration

- Solana mainnet RPC `getTokenSupply` for mint decimals (so the quote is scaled from the chain, not a token list) and `getSlot` for the chain tip.
- Jupiter quote API (`/swap/v1/quote`, USDC in, token out) as the on-chain price observation, with its `contextSlot`.
- Recovery counts only passes on a newer slot.
- The app and MCP tools are read-only: no keypair, no transaction, no swap endpoint. The separate operator script below can sign policy and log instructions, not trades.
- Keyboard: every control is a native button, link, field or disclosure; focus is kept when the page re-renders. Motion is removed under `prefers-reduced-motion`. `npm run test:ui` checks both in a real browser. **Screen readers were not tested.**

### Anchor policy and decision log

**On-chain:** [`programs/price_hold`](programs/price_hold) stores one policy PDA per owner. The owner sets the maximum age in seconds, divergence in basis points, and action notional in USD cents with `init_policy` and `update_policy`. Only that signer can append `record_decision` entries. Each entry uses the policy and its counter as PDA seeds and records the SPL mint, allow/refuse, rule ID, validator slot, and a 32-byte prices hash. It also emits `DecisionRecorded`. Rule `0` means allow, `1`–`5` match R1–R5, and `6` is the notional cap.

**Off-chain:** The MCP guard still checks identity and compares CoinGecko to the Jupiter quote. Set `PRICE_HOLD_POLICY` to the policy PDA in the stdio process or hosted MCP environment; the guard reads it at confirmed commitment for each tool call. It uses the policy age for both observations, the divergence for R5, and the notional cap for sizing. Without the variable, existing configuration applies. If the configured account cannot be read or validated, the tool returns an error rather than using defaults. `PRICE_HOLD_POLICY_RPC_URL` defaults to devnet and is separate from the mainnet price-evidence RPC. The program checks that the supplied mint is an initialized SPL Token or Token-2022 mint; it does **not** check ticker identity, fetch prices, recompute the owner's decision, or enforce swaps. The MCP tools do not automatically write to the log.

#### Mainnet fork

A local `solana-test-validator` (Agave 4.5.0) cloned the real [POPCAT mint](https://solscan.io/token/7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr) from mainnet. The cloned mint's account data matched the mainnet bytes (SHA-256 `9bf84997cf3a1db033cba338dbb164b96a00d0ef446a7ae636919c98bf61346c`). Anchor integration tests passed **6/6** there using the same SBPF v3 build deployed to devnet. The tests cover authorization, invalid limits and records, and allow/refuse accounts and events. The demo recorded an R5 refusal for **synthetic** prices; only the mint came from mainnet. These signatures are local-only, not public explorer links.

| Fork output | Value |
| --- | --- |
| Local program | `57XxNGyn31FxS5s7C2WXPGJp1jchtBQKvuFM2PpPB1Sk` |
| `init_policy` transaction | `4LkchKyvTWQYe9E8BvkEpLs2r77Meb6ggnKy6VQND6KJto9MzMM737UAn2nbadVtJhLNmjSGtCQAi4vDxpqLMZqM` |
| `record_decision` transaction | `uxrZp6u5kMoPeSi2VZtFvtDsZxYuujoq7a8TRdhedwRuQuz4FkSBHtEbSEPpHaeAwzN9ycCXcs7mf3SqCpXiG3D` |
| Decision PDA / local slot | `AtPuaUzZmFoijzK8qZNz3gJXoNytWrkKTxBKcREcwNj` / `136` |
| Prices hash | `9453bb319393b92d7a34d834106549ddc2ecd75103b4b224269e5fcdc1d62116` |

To reproduce, use Anchor CLI 0.31.1, Agave 4.5.0, a `cargo-build-sbf` that supports `--arch v3` (the one bundled with Agave 2.3.13 was used here), and Node.js. Generate a throwaway fork payer outside git first:

```sh
npm ci --prefix migrations
mkdir -p target/idl
cargo build-sbf --arch v3 --tools-version v1.54 -- --locked
anchor idl build -p price_hold -o target/idl/price_hold.json -- --locked
FORK_WALLET="$HOME/.private/price-hold/fork-payer.json"
solana-test-validator --bind-address 127.0.0.1 --ledger target/mainnet-fork \
  --url mainnet --clone 7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr \
  --bpf-program 57XxNGyn31FxS5s7C2WXPGJp1jchtBQKvuFM2PpPB1Sk target/deploy/price_hold.so \
  --mint "$(solana-keygen pubkey "$FORK_WALLET")"
```

With the validator running:

```sh
export ANCHOR_WALLET="$HOME/.private/price-hold/fork-payer.json"
export ANCHOR_PROVIDER_URL=http://127.0.0.1:8899
anchor test --skip-build --skip-deploy --skip-local-validator --provider.wallet "$ANCHOR_WALLET"
node migrations/record-decision.mjs
```

#### Devnet

Program ID: [`57XxNGyn31FxS5s7C2WXPGJp1jchtBQKvuFM2PpPB1Sk`](https://solscan.io/account/57XxNGyn31FxS5s7C2WXPGJp1jchtBQKvuFM2PpPB1Sk?cluster=devnet). See the [deployment transaction](https://solscan.io/tx/3Kk3saNrQa4BezWqZiTfhZGDY4Uw4YA6gAP2LtHd8bE4e1AWdbjEnAKeLPieVQk7P4tBa9DwYaQDvtX6zzRXFA9a?cluster=devnet) and [`init_policy`](https://solscan.io/tx/65ojLayXbn4jZo24JraB1g22q7zy3MZAAgw93yZATK5KYssMyYwGFRCd1qNBGmDb7hE2HxK1jdgYZemKpZx6Huqj?cluster=devnet) for the [policy PDA](https://solscan.io/account/DvSF9EU1Gowf52jN4K9dPNWZMfCJsCVw84TNBwNphHH8?cluster=devnet).

The [`record_decision` transaction](https://solscan.io/tx/4oXXVGYUjynagsodo8PNLdruFeqJsGKdwdWgEgiceNcHep2qdSr52UbveGd4QJzNmz6nyWw72nmb57xDtbt63Lq2?cluster=devnet) logged an R5 refusal for synthetic prices against the initialized [devnet USDC mint](https://solscan.io/token/4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU?cluster=devnet) at slot `533470134`. It did not trade or move tokens. All three transactions finalized on devnet; nothing was deployed to real mainnet.

The hosted demo reads this policy and shows its limits: prices may be at most **60 seconds old**, sources may differ by at most **2.5%**, and the simulated action is capped at **$250**. To use the same public account locally, set `PRICE_HOLD_POLICY=DvSF9EU1Gowf52jN4K9dPNWZMfCJsCVw84TNBwNphHH8` and `PRICE_HOLD_POLICY_RPC_URL=https://api.devnet.solana.com`. The live price check and the separate devnet decision-log transaction both move no funds.

## What is the agent, and what is not

- `src/planner.mjs` chooses the next call from the evidence so far, retries a failed call at most 3 times, skips calls that cannot change the outcome, and stops within a 12-call budget. It is ordinary code, not a language model.
- `src/policy.mjs` decides. It is a pure function of the evidence.
- `src/explain.mjs` writes the explanation from a template. With `LLM_API_KEY` set, a model may add a note to an already stored decision; the note is discarded if it cites a number that is not in the evidence. No model output reaches the policy or the ledger's state. **The model path has not been run against a real model** (no key was available).

## Layout

```
src/tools/     HTTP, live adapters, parsers
src/planner.mjs, agent.mjs   gather evidence
src/policy.mjs               rules and state transition
src/ledger.mjs               decisions, idempotency, what is served
src/sandbox.mjs              simulated wallet and action
src/gate.mjs                 live gate: cache, coalescing, check_price, size_action
src/server.mjs, mcp.mjs      HTTP API and MCP server over the same gate
src/runner.mjs               scheduled agent run and its log reader
evidence/                    the shipped live agent-run log
scripts/ui-check.mjs         keyboard and reduced-motion checks
src/replay.mjs               replay of recorded responses
fixtures/                    recorded responses, scenario, tokens
public/                      UI (no rules, no keys)
test/                        48 tests
```

## Security and limits

- Keep provider credentials in the server environment or a private local `.env` file. The hosted example exposes a read-only tool for simulated sizing, not a wallet or a trading endpoint.

- Agreement between two sources at one moment is not proof that a price is right. Both can be wrong together, and a thin pool can be moved.
- The Jupiter observation is a $100 (or $10) buy. It says nothing about larger sizes.
- Tokens CoinGecko does not list are always held. That is the intent, and it also means brand-new mints cannot be admitted.
- The keyless CoinGecko tier rate-limits quickly. Caching reduces calls, but under sustained 429 the price is held with the stated reason, which is safe but not useful. Use a key for regular live use.
- The mark cache and request coalescing are per process. The web server, the MCP server and the agent run each keep their own cache and ledger.
- Live decisions are stored in `data/live-ledger.json` on one machine. There are no accounts and no multi-process locking.
- The server binds to `127.0.0.1` and has no authentication. Do not expose it as is.
- Research prototype. Not financial advice.

## Screenshots

See `docs/screenshots/`: first screen (desktop, phone, dark), each replay state, the identity hold, duplicate delivery, and live mode (empty, admitted, identity hold, bad input).
