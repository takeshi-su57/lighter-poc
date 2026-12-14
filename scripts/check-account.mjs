// Cross-check one account: pull its own trade history (public, up to ~3,000 most recent fills),
// verify the position chain per market (size_before + delta == next size_before), compare the
// rebuilt position with the live account endpoint, and optionally compare against our recording.
//
//   node scripts/check-account.mjs <account_index> [--pages N] [--day YYYY-MM-DD]
import fs from 'node:fs';
import path from 'node:path';
import { DATA, getJson, fillLegs, readLines } from './lib.mjs';

const account = Number(process.argv[2]);
if (!Number.isInteger(account)) {
  console.error('usage: node scripts/check-account.mjs <account_index> [--pages N] [--day YYYY-MM-DD]');
  process.exit(1);
}
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const maxPages = Number(arg('--pages') || 30);
const day = arg('--day');

const trades = [];
let cursor = '';
for (let p = 0; p < maxPages; p++) {
  const res = await getJson(`/trades?account_index=${account}&sort_by=trade_id&limit=100${cursor ? `&cursor=${cursor}` : ''}`);
  trades.push(...(res.trades || []));
  cursor = res.next_cursor;
  if (!cursor || !res.trades?.length) break;
}
trades.sort((a, b) => a.trade_id - b.trade_id);

const perMarket = new Map(); // market_id -> { symbol, next, breaks, fills, realized }
for (const t of trades) {
  if (t.market_kind !== 'perps') continue;
  const leg = fillLegs(t).find((l) => l.account === account);
  if (!leg) continue;
  const m = perMarket.get(t.market_id) || { symbol: t.market_symbol, next: null, breaks: 0, fills: 0, realized: 0 };
  if (m.next !== null && Math.abs(m.next - leg.before) > 1e-9) m.breaks++;
  m.next = leg.before + leg.delta;
  m.fills++;
  m.realized += leg.realized;
  perMarket.set(t.market_id, m);
}

const live = (await getJson(`/account?by=index&value=${account}`)).accounts?.[0];
const livePos = new Map((live?.positions || []).map((p) => [p.market_id, Number(p.position) * (p.sign === -1 ? -1 : 1)]));

const markets = [...perMarket].map(([id, m]) => ({
  market: m.symbol,
  fills: m.fills,
  chainBreaks: m.breaks,
  rebuiltPosition: Number(m.next.toFixed(8)),
  livePosition: livePos.get(id) ?? 0,
  matchesLive: Math.abs((livePos.get(id) ?? 0) - m.next) < 1e-9,
  realizedPnlUsd: Math.round(m.realized * 100) / 100,
}));

let recorded;
if (day) {
  const base = path.join(DATA, 'trades', `${day}.ndjson`);
  const file = fs.existsSync(`${base}.gz`) ? `${base}.gz` : base;
  const ours = new Set();
  for await (const line of readLines(file)) {
    const t = JSON.parse(line);
    if (t.ask_account_id === account || t.bid_account_id === account) ours.add(t.trade_id);
  }
  const theirs = trades.filter((t) => new Date(t.timestamp).toISOString().startsWith(day));
  const covered = ours.size ? theirs.filter((t) => t.trade_id >= Math.min(...ours) && t.trade_id <= Math.max(...ours)) : [];
  recorded = {
    day,
    inRecording: ours.size,
    accountApiSameRange: covered.length,
    missingFromRecording: covered.filter((t) => !ours.has(t.trade_id)).map((t) => t.trade_id).slice(0, 20),
  };
}

console.log(JSON.stringify({
  account,
  wallet: live?.l1_address,
  fillsFetched: trades.length,
  oldest: trades[0] && new Date(trades[0].timestamp).toISOString(),
  newest: trades.at(-1) && new Date(trades.at(-1).timestamp).toISOString(),
  historyComplete: !cursor,
  markets,
  recorded,
}, null, 2));
