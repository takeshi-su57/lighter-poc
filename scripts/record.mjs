// Forward recorder: follows Lighter's public trade list by trade_id and appends every trade
// to data/trades/<UTC day>.ndjson. The global list is only complete for roughly 20 minutes,
// so this must keep running; state in data/state.json lets a restart resume where it stopped.
//
//   node scripts/record.mjs
import fs from 'node:fs';
import path from 'node:path';
import { DATA, getJson, sleep, utcDay, compactTrade, readJson, writeJsonAtomic, gzipFile } from './lib.mjs';

const TRADES_DIR = path.join(DATA, 'trades');
const STATE_FILE = path.join(DATA, 'state.json');
const GAPS_FILE = path.join(DATA, 'gaps.ndjson');
const PAGE = 100; // API maximum
const HEAD_GAP_GRACE_MS = 30_000; // a missing id this close to the head may still appear: wait for it
const HEAD_GAP_RETRIES = 5;

fs.mkdirSync(TRADES_DIR, { recursive: true });

const log = (event, fields = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));

let state = readJson(STATE_FILE, null);
if (!state) {
  const head = await getJson('/trades?sort_by=trade_id&limit=1');
  const id = head.trades[0].trade_id;
  state = { lastTradeId: id - 1, startedAt: new Date().toISOString(), startTradeId: id, recorded: 0, gaps: 0, missingIds: 0 };
  writeJsonAtomic(STATE_FILE, state);
  log('start-fresh', { fromTradeId: id });
} else {
  log('resume', { lastTradeId: state.lastTradeId });
}

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; });

let minute = { at: Date.now(), trades: 0, requests: 0, lagMs: 0 };
let lastCompressCheck = 0;
let headGapTries = 0;

while (!stopping) {
  let page;
  try {
    page = await getJson(`/trades?sort_by=trade_id&sort_dir=asc&from=${state.lastTradeId}&limit=${PAGE}`);
  } catch (err) {
    log('fetch-failed', { error: String(err.message || err) });
    await sleep(10_000);
    continue;
  }
  minute.requests++;
  const rows = (page.trades || []).filter((t) => t.trade_id > state.lastTradeId);

  // Gap at the very start of the page, close to the head: give the API a moment before accepting it.
  if (rows.length && rows[0].trade_id !== state.lastTradeId + 1) {
    const age = Date.now() - rows[0].timestamp;
    if (age < HEAD_GAP_GRACE_MS && headGapTries < HEAD_GAP_RETRIES) {
      headGapTries++;
      await sleep(2000);
      continue;
    }
  }
  headGapTries = 0;

  const byDay = new Map();
  let expected = state.lastTradeId + 1;
  for (const t of rows) {
    if (t.trade_id !== expected) {
      const gap = { from: expected, to: t.trade_id - 1, missing: t.trade_id - expected, nextTimestamp: t.timestamp, lagMs: Date.now() - t.timestamp, detectedAt: new Date().toISOString() };
      fs.appendFileSync(GAPS_FILE, JSON.stringify(gap) + '\n');
      state.gaps++;
      state.missingIds += gap.missing;
      log('gap', gap);
    }
    expected = t.trade_id + 1;
    const day = utcDay(t.timestamp);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(JSON.stringify(compactTrade(t)));
  }
  for (const [day, lines] of byDay) fs.appendFileSync(path.join(TRADES_DIR, `${day}.ndjson`), lines.join('\n') + '\n');

  if (rows.length) {
    const last = rows[rows.length - 1];
    state.lastTradeId = last.trade_id;
    state.lastTimestamp = last.timestamp;
    state.recorded += rows.length;
    writeJsonAtomic(STATE_FILE, state);
    minute.trades += rows.length;
    minute.lagMs = Date.now() - last.timestamp;
  }

  if (Date.now() - minute.at >= 60_000) {
    log('minute', { trades: minute.trades, requests: minute.requests, lagSec: Math.round(minute.lagMs / 1000), lastTradeId: state.lastTradeId, recorded: state.recorded, gaps: state.gaps });
    if (minute.lagMs > 10 * 60_000) log('warn-lag', { lagSec: Math.round(minute.lagMs / 1000), note: 'global list prunes after ~20 min; trades may be lost' });
    minute = { at: Date.now(), trades: 0, requests: 0, lagMs: minute.lagMs };
  }

  if (Date.now() - lastCompressCheck > 10 * 60_000) {
    lastCompressCheck = Date.now();
    await compressFinishedDays();
  }

  if (rows.length < PAGE) await sleep(1000); // caught up with the head
}

writeJsonAtomic(STATE_FILE, state);
log('stopped', { lastTradeId: state.lastTradeId });

/** Gzip day files once their UTC day ended more than an hour ago. */
async function compressFinishedDays() {
  for (const name of fs.readdirSync(TRADES_DIR)) {
    const m = name.match(/^(\d{4}-\d{2}-\d{2})\.ndjson$/);
    if (!m) continue;
    const dayEnd = Date.parse(`${m[1]}T00:00:00Z`) + 86_400_000;
    if (Date.now() < dayEnd + 3_600_000) continue;
    try {
      const res = await gzipFile(path.join(TRADES_DIR, name));
      log('compressed', res);
    } catch (err) {
      log('compress-failed', { name, error: String(err.message || err) });
    }
  }
}
