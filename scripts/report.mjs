// Day report from recorded trades: completeness (trade_id gaps), volume, traders,
// and a first leaderboard by realized PnL rebuilt from each fill's position fields.
//
//   node scripts/report.mjs 2026-12-14            # writes reports/2026-12-14.json
//   node scripts/report.mjs 2026-12-14 --resolve  # also looks up wallet addresses of the top accounts
import fs from 'node:fs';
import path from 'node:path';
import { DATA, ROOT, readLines, fillLegs, getJson } from './lib.mjs';

const day = process.argv[2];
if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) {
  console.error('usage: node scripts/report.mjs <YYYY-MM-DD> [--resolve]');
  process.exit(1);
}
const resolve = process.argv.includes('--resolve');
const base = path.join(DATA, 'trades', `${day}.ndjson`);
const file = fs.existsSync(`${base}.gz`) ? `${base}.gz` : base;
if (!fs.existsSync(file)) {
  console.error(`no recorded trades for ${day} (${file})`);
  process.exit(1);
}

const seen = new Set();
let duplicates = 0;
let minId = Infinity;
let maxId = -Infinity;
let minTs = Infinity;
let maxTs = -Infinity;
const types = {};
const markets = new Map(); // symbol -> { trades, usd }
const accounts = new Map(); // id -> { fills, usd, realized, takerFills, markets:Set }
let usd = 0;

for await (const line of readLines(file)) {
  const t = JSON.parse(line);
  if (seen.has(t.trade_id)) { duplicates++; continue; }
  seen.add(t.trade_id);
  minId = Math.min(minId, t.trade_id);
  maxId = Math.max(maxId, t.trade_id);
  minTs = Math.min(minTs, t.timestamp);
  maxTs = Math.max(maxTs, t.timestamp);
  types[t.type] = (types[t.type] || 0) + 1;
  const amount = Number(t.usd_amount);
  usd += amount;
  const key = `${t.market_symbol}${t.market_kind === 'spot' ? ' (spot)' : ''}`;
  const m = markets.get(key) || { trades: 0, usd: 0 };
  m.trades++; m.usd += amount; markets.set(key, m);
  if (t.market_kind !== 'perps') continue;
  for (const leg of fillLegs(t)) {
    const a = accounts.get(leg.account) || { fills: 0, usd: 0, realized: 0, takerFills: 0, markets: new Set() };
    a.fills++; a.usd += amount; a.realized += leg.realized; a.markets.add(t.market_symbol);
    if (leg.role === 'taker') a.takerFills++;
    accounts.set(leg.account, a);
  }
}

// Gaps inside the recorded id range. Ids look dense near the head; the gap file from the
// recorder says which holes were seen live.
const span = maxId - minId + 1;
const missing = span - seen.size;
const gapRanges = [];
if (missing > 0) {
  const ids = [...seen].sort((a, b) => a - b);
  for (let i = 1; i < ids.length && gapRanges.length < 50; i++) if (ids[i] !== ids[i - 1] + 1) gapRanges.push([ids[i - 1] + 1, ids[i] - 1]);
}

const round = (x) => Math.round(x * 100) / 100;
const row = ([id, a]) => ({ account: id, fills: a.fills, takerShare: round(a.takerFills / a.fills), volumeUsd: round(a.usd), realizedPnlUsd: round(a.realized), markets: a.markets.size });
const ranked = [...accounts];
const topPnl = ranked.sort((x, y) => y[1].realized - x[1].realized).slice(0, 25).map(row);
const worstPnl = ranked.sort((x, y) => x[1].realized - y[1].realized).slice(0, 25).map(row);
const topVolume = ranked.sort((x, y) => y[1].usd - x[1].usd).slice(0, 25).map(row);

if (resolve) {
  const wanted = new Set([...topPnl, ...worstPnl, ...topVolume].map((r) => r.account));
  const wallets = new Map();
  for (const id of wanted) {
    try {
      const res = await getJson(`/account?by=index&value=${id}`);
      const acc = res.accounts?.[0];
      wallets.set(id, { wallet: acc?.l1_address, accountType: acc?.account_type, name: acc?.name || undefined });
    } catch (err) {
      wallets.set(id, { error: String(err.message || err) });
    }
  }
  for (const list of [topPnl, worstPnl, topVolume]) for (const r of list) Object.assign(r, wallets.get(r.account));
}

const report = {
  day,
  file: path.relative(ROOT, file),
  coverage: { first: new Date(minTs).toISOString(), last: new Date(maxTs).toISOString(), hours: round((maxTs - minTs) / 3_600_000) },
  trades: seen.size,
  duplicatesSkipped: duplicates,
  tradeIds: { min: minId, max: maxId, span, missing, firstGaps: gapRanges },
  types,
  volumeUsd: round(usd),
  perpAccounts: accounts.size,
  markets: markets.size,
  topMarkets: [...markets].sort((a, b) => b[1].usd - a[1].usd).slice(0, 15).map(([symbol, m]) => ({ symbol, trades: m.trades, usd: round(m.usd) })),
  leaderboard: { note: 'realized PnL from position fields on each fill, fees excluded; one UTC day only', topPnl, worstPnl, topVolume },
};

fs.mkdirSync(path.join(ROOT, 'reports'), { recursive: true });
const out = path.join(ROOT, 'reports', `${day}.json`);
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ ...report, topMarkets: report.topMarkets.slice(0, 5), leaderboard: { topPnl: topPnl.slice(0, 5), worstPnl: worstPnl.slice(0, 5) } }, null, 2));
console.log(`wrote ${path.relative(ROOT, out)}`);
