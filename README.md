# lighter-poc

Proof of concept: can LuckyPlans build its own trader leaderboard, and later copy trading, on [Lighter](https://lighter.xyz) the way it does on on-chain perps DEXs? Lighter is an order-book perps DEX running as a zk rollup on Ethereum.

This repo is standalone. It needs only Node 20+ and has no dependencies. Nothing here touches `be` or `fe`.

## What is verified (2026-12-14)

| Fact | Value | How it was checked |
| --- | --- | --- |
| Public API | `https://mainnet.zklighter.elliot.ai/api/v1`, no key needed for the endpoints below | live calls |
| Every trade names both traders | `ask_account_id`, `bid_account_id`, `is_maker_ask`, plus each side's `*_position_size_before` (signed) and `*_entry_quote_before` | live `trades` / `recentTrades` |
| Account trade history | `trades?account_index=N&sort_by=trade_id&limit=100&cursor=…`, newest first | paged accounts 1000, 27927, 713270 |
| Account history depth | ~3,000 most recent fills for busy accounts; a quiet account (1000) returned all 1,063 fills back to 2025-06-24 | paging until the cursor ran out |
| Live positions + wallet | `account?by=index&value=N` gives `l1_address` and positions (`position` + `sign`, `avg_entry_price`) | live |
| Position math | rebuilding positions from fills gives 0 chain breaks, and the end position equals the live account (accounts 1000, 713270) | `scripts/check-account.mjs` |
| Global trade list | `trades?sort_by=trade_id&sort_dir=asc&from=<id>&limit=100`; `from` is exclusive; max `limit` is 100 | live |
| Trade ids | dense (+1) near the head across all markets, so a gap means a missed trade | live head samples |
| **Global list retention** | complete for about **20–30 min**, then thinned (36 min old: 87% dense, 72 min: 79%, 6 h-old trades of a known account: 0 of 10 found). Same for the per-market list. The account endpoint stays complete. | `from=` probes at head − N |
| Activity | ~11–14 trades/s; first 1.5 min recorded: 1,563 trades, $1.1M, 670 perp accounts, 77 markets, including stocks (AMZN) | `scripts/report.mjs` |
| Blocked | `/txs`, `/blocks`, `/accountTxs` answer CloudFront 403 to this host | live |

Consequences:

- **History cannot be backfilled from the global list.** The recorder has to keep up with the head. An outage longer than ~20 min loses trades from the global list. They can be repaired per account from the account endpoint, but only for accounts we already know.
- **Per-trader history exists for the last ~3,000 fills**, which covers months for normal traders and hours for market makers. That is enough to backtest normal traders before our own recording has built up.
- **Live signals are possible.** Open positions are public per account, and so is every fill as it happens.

## Recording

`scripts/record.mjs` follows the global list by trade id and appends every trade, minus the `*_str` duplicate fields, to `data/trades/<UTC day>.ndjson`. Progress lives in `data/state.json`, so a restart resumes where it stopped. Id gaps go to `data/gaps.ndjson`. A gap seen right at the head gets 5 × 2 s to fill in before it is accepted. Day files are gzipped (and checked) an hour after their UTC day ends. It makes at most 4 requests/s and backs off on 429/403/5xx.

It runs as a systemd user service:

```bash
cp systemd/lighter-recorder.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now lighter-recorder
journalctl --user -u lighter-recorder -f -o cat     # one "minute" line per minute: trades, lag, gaps
```

Disk: about 860 bytes per trade raw, so roughly 1 GB per day before gzip.

## Reports and checks

```bash
node scripts/report.mjs 2026-12-14            # reports/<day>.json: id gaps, volume, markets, day leaderboard
node scripts/report.mjs 2026-12-14 --resolve  # also wallet addresses of the leaderboard accounts
node scripts/check-account.mjs 702384 --day 2026-12-14   # account API vs our recording, position chain
```

Realized PnL comes from the position fields on each fill: closed size × (fill price − average entry) on the side that reduces. Fees and funding are not included yet.

First cross-check (2026-12-14 06:31–06:33 UTC): the busiest account (702384) had 148 fills in the recorded range from the account API, and all 148 are in our recording, with 0 position-chain breaks.

## Next steps

1. Let the recorder run for days. Check `data/gaps.ndjson` and the lag lines.
2. Daily leaderboard over several days. Add fees (`maker_fee` and the taker fee units still need checking) and funding.
3. Split market makers from directional traders (taker share, fill counts, how long positions are held).
4. Backtest seed: per-account history (~3,000 fills) for the leaderboard accounts.
5. Copy execution research: Lighter API keys signed by the follower's own wallet, and the order-book slippage and latency model shared with Hyperliquid.
