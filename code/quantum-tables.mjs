#!/usr/bin/env node
// Builds quantum-by-type.csv and quantum-by-year.csv from a report of utxo-report.mjs, in the form this repository publishes
// them (columns: README.md). Needs Node.js 22 or newer and uses built-in modules only.
//
//   node quantum-tables.mjs <report.json> [--out-dir .] [--rpc http://127.0.0.1:8332] [--cookie ~/.bitcoin/.cookie]
//   node quantum-tables.mjs <report.json> [--out-dir .] --rpc URL --rpcuser USER --rpcpassword PASSWORD
//   node quantum-tables.mjs <report.json> [--out-dir .] --headers headers.csv
//
// The year table needs block times. By default they come from a Bitcoin Core node over JSON-RPC: getblockhash and
// getblockheader, two headers per group of 1,000 blocks at most. With --headers they come from a CSV file with the columns
// height,hash,time (one row per block; only the heights the tables need are read).
//
// Rules (the same as on writteninbitcoin.com/en/quantum):
//   - Public key visibility per output type:
//     - P2PK, Taproot (P2TR) and bare multisig keep the public key in the output: public_key = visible, quantum_exposed = yes;
//     - P2PKH, P2SH, P2WPKH and P2WSH show only a hash until the coins are spent: onSpend;
//     - P2A has no key: none;
//     - other witness versions and nonstandard scripts: unknown.
//   - Shares are of all unspent bitcoin in the snapshot (the report's totalAmount), as plain fractions with up to 10 decimals.
//   - Each group of 1,000 blocks goes to the calendar year (UTC) of its middle block. If that block's time is not known, the
//     group's first block decides. A group with neither time goes to the row `undated`. Every year from the first to the last
//     gets a row, with zeros when no coins of that year are left.
//   - as_of_date is the UTC day of the snapshot's block when the node (or the headers file) has that block at that height;
//     otherwise it is the day the report was built.
//   - Rows of quantum-by-type.csv are sorted by amount (largest first), ties by type name. Line ends are CRLF (RFC 4180).
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {readFileSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';

export const UTXO_TYPES = Object.freeze(['p2pk', 'p2pkh', 'p2sh', 'p2wpkh', 'p2wsh', 'p2tr', 'p2a', 'multisig', 'witness_unknown', 'nonstandard']);
/** Output types whose public key is in the output itself, in column order. */
export const EXPOSED_TYPES = Object.freeze(['p2pk', 'p2tr', 'multisig']);
/** Where an output type keeps its public key. */
export const PUBLIC_KEY = Object.freeze({p2pk: 'visible', p2tr: 'visible', multisig: 'visible', p2pkh: 'onSpend', p2sh: 'onSpend',
  p2wpkh: 'onSpend', p2wsh: 'onSpend', p2a: 'none', witness_unknown: 'unknown', nonstandard: 'unknown'});
export const BY_TYPE_HEADER = Object.freeze(['output_type', 'public_key', 'quantum_exposed', 'outputs', 'amount_sats', 'amount_btc',
  'share_of_all_bitcoin', 'as_of_block', 'as_of_date']);
export const BY_YEAR_HEADER = Object.freeze(['year', ...EXPOSED_TYPES.map(type => `${type}_sats`), 'exposed_sats', 'exposed_btc', 'all_unspent_sats',
  'exposed_share_of_year', 'as_of_block', 'as_of_date']);

// ---- CSV ------------------------------------------------------------------------------------------------------------------
/** One RFC 4180 field: quoted when it holds a comma, a quote or a line break. */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : value;
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}
/** A CSV document: header row, then the rows, CRLF line ends. */
export const csvText = (header, rows) => [header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
/** Integer sats as an exact BTC string with 8 decimals ("1234.50000000"), never through floating point. */
export function btcString(sats) {
  if (!Number.isSafeInteger(sats)) return '';
  const sign = sats < 0 ? '-' : '', abs = Math.abs(sats);
  return sign + Math.floor(abs / 1e8) + '.' + String(abs % 1e8).padStart(8, '0');
}
/** A share (0-1) as a plain decimal fraction with up to 10 places, never in exponent notation; '' when unknown. */
export function shareString(share) {
  if (share === null || share === undefined || !Number.isFinite(share)) return '';
  return share.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
}
const share = (part, whole) => (whole > 0 ? part / whole : null);
const isCount = n => Number.isSafeInteger(n) && n >= 0;
const dayOf = time => (Number.isFinite(time) ? new Date(time * 1000).toISOString().slice(0, 10) : '');

// ---- report ---------------------------------------------------------------------------------------------------------------
/** Checks the report's shape and returns column index by type name. */
export function checkReport(report) {
  const {height, hash, builtAt, bucketBlocks, coins, totalAmount, types, buckets} = report ?? {};
  if (!isCount(height) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash) || typeof builtAt !== 'string' || Number.isNaN(Date.parse(builtAt))) {
    throw new Error('report: height, hash or builtAt missing');
  }
  if (!isCount(bucketBlocks) || bucketBlocks < 1 || !isCount(coins) || !isCount(totalAmount) || !Array.isArray(types) || !Array.isArray(buckets)) {
    throw new Error('report: bucketBlocks, coins, totalAmount, types or buckets missing');
  }
  const column = new Map();
  types.forEach((type, i) => { if (typeof type !== 'string' || column.has(type)) throw new Error('report: bad types'); column.set(type, i); });
  for (const type of EXPOSED_TYPES) if (!column.has(type)) throw new Error(`report: no ${type} column`);
  const seen = new Set();
  for (const entry of buckets) {
    if (!Array.isArray(entry) || entry.length !== 2 || !isCount(entry[0]) || seen.has(entry[0])) throw new Error('report: bad bucket');
    if (!Array.isArray(entry[1]) || entry[1].length !== types.length || !entry[1].every(c => Array.isArray(c) && c.length === 2 && isCount(c[0]) && isCount(c[1]))) {
      throw new Error(`report: bad cells in bucket ${entry[0]}`);
    }
    if (entry[0] * bucketBlocks > height) throw new Error(`report: bucket ${entry[0]} above the base height`);
    seen.add(entry[0]);
  }
  return column;
}

/** The heights whose times the tables need: the report's block, and each group's middle and first block. */
export function neededHeights(report) {
  const B = report.bucketBlocks, out = new Set([report.height]);
  for (const [bucket] of report.buckets) {
    const from = bucket * B, to = Math.min(from + B - 1, report.height);
    out.add(Math.floor((from + to) / 2));
    out.add(from);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Both tables. header(height) gives {time, hash} of the block at that height, or null when unknown.
 * Returns {byType, byYear} as CSV text.
 */
export function quantumTables(report, header) {
  const column = checkReport(report), B = report.bucketBlocks;
  const tip = header(report.height);
  const reportTime = tip && String(tip.hash).toLowerCase() === report.hash.toLowerCase() ? tip.time : null;
  const asOfBlock = report.height, asOfDate = dayOf(reportTime) || new Date(report.builtAt).toISOString().slice(0, 10);

  // per type: totals over all groups
  const totals = report.types.map(() => [0, 0]);
  for (const [, cells] of report.buckets) cells.forEach(([count, amount], i) => { totals[i][0] += count; totals[i][1] += amount; });
  const known = new Set(UTXO_TYPES);
  const rows = UTXO_TYPES.filter(type => column.has(type)).map(type => ({type, count: totals[column.get(type)][0], amount: totals[column.get(type)][1]}))
    .sort((a, b) => b.amount - a.amount || a.type.localeCompare(b.type))
    .map(({type, count, amount}) => [type, PUBLIC_KEY[type], PUBLIC_KEY[type] === 'visible' ? 'yes' : 'no', count, amount, btcString(amount),
      shareString(share(amount, report.totalAmount)), asOfBlock, asOfDate]);
  const unknown = report.types.map((type, i) => (known.has(type) ? null : i)).filter(i => i !== null);
  if (unknown.length) {
    const count = unknown.reduce((sum, i) => sum + totals[i][0], 0), amount = unknown.reduce((sum, i) => sum + totals[i][1], 0);
    rows.push(['other', 'unknown', 'no', count, amount, btcString(amount), shareString(share(amount, report.totalAmount)), asOfBlock, asOfDate]);
  }
  const byType = csvText(BY_TYPE_HEADER, rows);

  // per year of creation: each group in the year of its middle block
  const index = EXPOSED_TYPES.map(type => column.get(type));
  const emptyRow = () => ({amount: EXPOSED_TYPES.map(() => 0), all: 0});
  const add = (row, cells) => {
    index.forEach((i, k) => { row.amount[k] += cells[i][1]; });
    for (const [, amount] of cells) row.all += amount;
  };
  const years = new Map();
  let undated = null, dated = false;
  for (const [bucket, cells] of report.buckets) {
    const from = bucket * B, to = Math.min(from + B - 1, report.height);
    const at = header(Math.floor((from + to) / 2)) ?? header(from);
    if (!at) { add(undated ??= emptyRow(), cells); continue; }
    dated = true;
    const year = new Date(at.time * 1000).getUTCFullYear();
    if (!years.has(year)) years.set(year, emptyRow());
    add(years.get(year), cells);
  }
  const line = (year, row) => {
    const exposed = row.amount.reduce((sum, amount) => sum + amount, 0);
    return [year, ...row.amount, exposed, btcString(exposed), row.all, shareString(row.all ? exposed / row.all : null), asOfBlock, asOfDate];
  };
  const yearRows = [];
  if (dated) {
    const list = [...years.keys()].sort((a, b) => a - b);
    for (let year = list[0]; year <= list.at(-1); year++) yearRows.push(line(year, years.get(year) ?? emptyRow()));
    if (undated) yearRows.push(line('undated', undated));
  }
  return {byType, byYear: csvText(BY_YEAR_HEADER, yearRows)};
}

// ---- block headers --------------------------------------------------------------------------------------------------------
/** Block headers from a CSV file with the columns height,hash,time. */
export function headersFromCsv(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = lines.shift()?.split(',').map(s => s.trim());
  const [h, x, t] = ['height', 'hash', 'time'].map(name => head?.indexOf(name) ?? -1);
  if (h < 0 || x < 0 || t < 0) throw new Error('headers file: the first line must name the columns height, hash and time');
  const map = new Map();
  for (const row of lines) {
    const cells = row.split(',');
    const height = Number(cells[h]), time = Number(cells[t]), hash = cells[x]?.trim();
    if (!isCount(height) || !isCount(time) || !/^[0-9a-f]{64}$/i.test(hash ?? '')) throw new Error(`headers file: bad row ${row}`);
    map.set(height, {time, hash});
  }
  return height => map.get(height) ?? null;
}

/** JSON-RPC to a Bitcoin Core node (getblockhash, getblockheader), with the cookie file or a user and password. */
export function createRpc({url = 'http://127.0.0.1:8332', cookie = path.join(os.homedir(), '.bitcoin', '.cookie'), user, password, timeoutMs = 30_000} = {}) {
  const target = new URL(url);
  if (target.protocol !== 'http:') throw new Error(`${url}: only http (Bitcoin Core's RPC)`);
  return (method, params = []) => new Promise((resolve, reject) => {
    const auth = Buffer.from(user != null ? `${user}:${password ?? ''}` : String(readFileSync(cookie, 'utf8')).trim()).toString('base64');
    const body = JSON.stringify({jsonrpc: '1.0', id: 'quantum-tables', method, params});
    const req = http.request(target, {method: 'POST', headers: {'content-type': 'application/json', authorization: `Basic ${auth}`,
      'content-length': Buffer.byteLength(body)}}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        if (json?.error) reject(new Error(`${method}: ${json.error.message ?? 'error'}`));
        else if (res.statusCode !== 200 || !json) reject(new Error(`${method}: HTTP ${res.statusCode}`));
        else resolve(json.result);
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${method}: timeout`)));
    req.on('error', reject);
    req.end(body);
  });
}

/** Asks the node for the headers the tables need; heights above the node's tip are left out (unknown). */
export async function headersFromNode(report, rpc) {
  const map = new Map();
  for (const height of neededHeights(report)) {
    let hash;
    try {
      hash = await rpc('getblockhash', [height]);
    } catch (error) {
      if (/out of range/i.test(String(error?.message))) continue;
      throw error;
    }
    const header = await rpc('getblockheader', [hash, true]);
    map.set(height, {time: header.time, hash});
  }
  return height => map.get(height) ?? null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    'out-dir': {type: 'string', default: '.'}, rpc: {type: 'string', default: 'http://127.0.0.1:8332'}, cookie: {type: 'string'},
    rpcuser: {type: 'string'}, rpcpassword: {type: 'string'}, headers: {type: 'string'}}});
  if (positionals.length !== 1) {
    console.error('usage: node quantum-tables.mjs <report.json> [--out-dir DIR] [--rpc URL] [--cookie FILE | --rpcuser U --rpcpassword P | --headers FILE]');
    process.exit(2);
  }
  try {
    const report = JSON.parse(readFileSync(positionals[0], 'utf8'));
    checkReport(report);
    const header = values.headers ? headersFromCsv(readFileSync(values.headers, 'utf8'))
      : await headersFromNode(report, createRpc({url: values.rpc, cookie: values.cookie, user: values.rpcuser, password: values.rpcpassword}));
    const {byType, byYear} = quantumTables(report, header);
    await writeFile(path.join(values['out-dir'], 'quantum-by-type.csv'), byType);
    await writeFile(path.join(values['out-dir'], 'quantum-by-year.csv'), byYear);
    console.error(`wrote quantum-by-type.csv and quantum-by-year.csv for block ${report.height} to ${values['out-dir']}`);
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
}
