// Shared helpers: polite HTTP client for the public Lighter API, day files, trade math.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { pipeline } from 'node:stream/promises';

export const API = 'https://mainnet.zklighter.elliot.ai/api/v1';
export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const DATA = path.join(ROOT, 'data');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let lastRequestAt = 0;
const MIN_SPACING_MS = 250; // at most 4 requests per second from this process

/** GET a public endpoint. Retries 429 / 403 (CloudFront throttling) / 5xx / network errors with backoff. */
export async function getJson(pathAndQuery, { retries = 8 } = {}) {
  let delay = 1000;
  for (let attempt = 0; ; attempt++) {
    const wait = lastRequestAt + MIN_SPACING_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    let status = 0;
    let body;
    try {
      const res = await fetch(API + pathAndQuery, {
        headers: { accept: 'application/json', 'user-agent': 'lighter-poc/0.1' },
        signal: AbortSignal.timeout(20_000),
      });
      status = res.status;
      if (res.ok) {
        body = await res.json();
        if (body.code === undefined || body.code === 200) return body;
        // API-level error (e.g. 20001 invalid param) is not retryable
        throw Object.assign(new Error(`api ${body.code}: ${body.message} for ${pathAndQuery}`), { fatal: true });
      }
    } catch (err) {
      if (err.fatal) throw err;
      status = status || `network ${err.code || err.name}`;
    }
    if (attempt >= retries) throw new Error(`GET ${pathAndQuery} failed after ${attempt + 1} tries (last ${status})`);
    await sleep(delay + Math.random() * 250);
    delay = Math.min(delay * 2, 60_000);
  }
}

export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Drop the *_str duplicates the API sends next to every big integer. */
export function compactTrade(t) {
  const out = {};
  for (const [k, v] of Object.entries(t)) if (!k.endsWith('_str')) out[k] = v;
  return out;
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

/** Gzip a finished day file in place (file.ndjson -> file.ndjson.gz), verify, then delete the original. */
export async function gzipFile(file) {
  const gz = `${file}.gz`;
  await pipeline(fs.createReadStream(file), zlib.createGzip({ level: 9 }), fs.createWriteStream(`${gz}.tmp`));
  let lines = 0;
  for await (const _ of readLines(`${gz}.tmp`)) lines++;
  const original = await countLines(file);
  if (lines !== original) throw new Error(`gzip check failed for ${file}: ${lines} != ${original}`);
  fs.renameSync(`${gz}.tmp`, gz);
  fs.unlinkSync(file);
  return { file: gz, lines };
}

async function countLines(file) {
  let n = 0;
  for await (const _ of readLines(file)) n++;
  return n;
}

/** Async iterator over non-empty lines of a .ndjson or .ndjson.gz file. */
export async function* readLines(file) {
  let stream = fs.createReadStream(file);
  if (file.endsWith('.gz') || file.endsWith('.gz.tmp')) stream = stream.pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) if (line) yield line;
}

/**
 * One account's side of a fill, rebuilt from the position fields every trade carries.
 * Sizes are signed (long > 0). entry_quote_before is |size| * average entry price.
 * Returns the signed size delta and the realized PnL in USD (fees not included).
 */
export function fillLegs(t) {
  const size = Number(t.size);
  const price = Number(t.price);
  const takerIsBuyer = t.is_maker_ask; // maker sells -> taker buys
  const legs = [
    {
      account: takerIsBuyer ? t.bid_account_id : t.ask_account_id,
      role: 'taker',
      delta: takerIsBuyer ? size : -size,
      before: Number(t.taker_position_size_before),
      entryQuote: Number(t.taker_entry_quote_before),
    },
    {
      account: takerIsBuyer ? t.ask_account_id : t.bid_account_id,
      role: 'maker',
      delta: takerIsBuyer ? -size : size,
      before: Number(t.maker_position_size_before),
      entryQuote: Number(t.maker_entry_quote_before),
    },
  ];
  for (const leg of legs) {
    leg.realized = 0;
    if (leg.before !== 0 && Math.sign(leg.delta) !== Math.sign(leg.before)) {
      const closed = Math.min(Math.abs(leg.delta), Math.abs(leg.before));
      const avg = leg.entryQuote / Math.abs(leg.before);
      leg.realized = closed * (price - avg) * Math.sign(leg.before);
    }
  }
  return legs;
}
