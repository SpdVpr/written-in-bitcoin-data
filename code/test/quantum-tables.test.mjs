// quantum-tables.mjs: both CSV tables from a synthetic report and block headers (rows, flags, exact amounts, shares, years by
// the middle block, undated groups, the as-of date), the headers file, and the JSON-RPC client against a fake node.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {parseSnapshot, buildReport} from '../utxo-report.mjs';
import {quantumTables, neededHeights, headersFromCsv, headersFromNode, createRpc, btcString, shareString, BY_TYPE_HEADER, BY_YEAR_HEADER,
  EXPOSED_TYPES} from '../quantum-tables.mjs';
import {HASH, HEIGHT, GROUPS, ALL, snapshot} from './fixtures.mjs';

const GENESIS_TIME = 1231006505;
/** A made-up chain: one block every ten minutes from the genesis time. */
const timeAt = height => GENESIS_TIME + height * 600;
const hashAt = height => (height === HEIGHT ? HASH : height.toString(16).padStart(64, '0'));
const chain = height => (height <= HEIGHT ? {time: timeAt(height), hash: hashAt(height)} : null);
const rows = csv => { assert.ok(csv.endsWith('\r\n'), 'CRLF line ends'); return csv.slice(0, -2).split('\r\n').map(line => line.split(',')); };

async function report() {
  const dir = mkdtempSync(path.join(tmpdir(), 'quantum-tables-'));
  const file = path.join(dir, 'utxo.dat');
  writeFileSync(file, snapshot(GROUPS));
  return buildReport(await parseSnapshot(file, {height: HEIGHT}), {height: HEIGHT, hash: HASH, builtAt: '2026-12-06T03:40:00.000Z'});
}

test('quantum-by-type.csv: every type, largest first, the exposure flags, exact amounts and shares', async () => {
  const r = await report();
  const [head, ...body] = rows(quantumTables(r, chain).byType);
  assert.deepEqual(head, [...BY_TYPE_HEADER]);
  const total = ALL.reduce((s, x) => s + x.amount, 0);
  const want = ['p2pk', 'p2pkh', 'p2sh', 'p2wpkh', 'p2wsh', 'p2tr', 'p2a', 'multisig', 'witness_unknown', 'nonstandard'].map(type => {
    const coins = ALL.filter(x => x.type === type);
    return {type, count: coins.length, amount: coins.reduce((s, x) => s + x.amount, 0)};
  }).sort((a, b) => b.amount - a.amount || a.type.localeCompare(b.type));
  assert.deepEqual(body.map(row => row[0]), want.map(x => x.type));
  const date = new Date(timeAt(HEIGHT) * 1000).toISOString().slice(0, 10);
  for (const [i, x] of want.entries()) {
    const visible = EXPOSED_TYPES.includes(x.type);
    assert.equal(body[i][2], visible ? 'yes' : 'no', x.type);
    assert.equal(body[i][1], visible ? 'visible' : ['p2pkh', 'p2sh', 'p2wpkh', 'p2wsh'].includes(x.type) ? 'onSpend' : x.type === 'p2a' ? 'none' : 'unknown');
    assert.deepEqual(body[i].slice(3), [String(x.count), String(x.amount), btcString(x.amount), shareString(x.amount / total), String(HEIGHT), date]);
  }
  assert.equal(btcString(2_099_999_999_999_999), '20999999.99999999');
  assert.equal(shareString(1.23e-12), '0', 'never exponent notation');
  assert.equal(shareString(1.23e-8), '0.0000000123');
  assert.equal(shareString(0.25), '0.25');
});

test('quantum-by-year.csv: each group of 1,000 blocks in the year of its middle block, every year a row, zeros kept', async () => {
  const r = await report();
  const [head, ...body] = rows(quantumTables(r, chain).byYear);
  assert.deepEqual(head, [...BY_YEAR_HEADER]);
  // the slow way: each coin's group, the group's middle block, that block's year
  const yearOf = h => { const from = Math.floor(h / 1000) * 1000, to = Math.min(from + 999, HEIGHT); return new Date(timeAt(Math.floor((from + to) / 2)) * 1000).getUTCFullYear(); };
  const years = new Map();
  for (const x of ALL) {
    const y = yearOf(x.height), row = years.get(y) ?? {p2pk: 0, p2tr: 0, multisig: 0, all: 0};
    if (x.type in row) row[x.type] += x.amount;
    row.all += x.amount;
    years.set(y, row);
  }
  const first = Math.min(...years.keys()), last = Math.max(...years.keys());
  assert.equal(body.length, last - first + 1, 'one row per year from the first to the last');
  for (const row of body) {
    const y = Number(row[0]), want = years.get(y) ?? {p2pk: 0, p2tr: 0, multisig: 0, all: 0};
    const exposed = want.p2pk + want.p2tr + want.multisig;
    assert.deepEqual(row.slice(1, 8), [want.p2pk, want.p2tr, want.multisig, exposed].map(String).concat([btcString(exposed), String(want.all),
      want.all ? shareString(exposed / want.all) : '']), `year ${y}`);
  }
  assert.ok(body.some(row => row[6] === '0' && row[7] === ''), 'a year without coins: zeros and an empty share');
});

test('unknown block times: groups go to "undated", no times at all gives the header only, the date falls back to the build day', async () => {
  const r = await report();
  // the node knows nothing above block 900,000: the last group (973,000-973,500) has no time, and neither has the report's block
  const partial = height => (height < 900_000 ? chain(height) : null);
  const t = quantumTables(r, partial);
  const year = rows(t.byYear).slice(1);
  assert.equal(year.at(-1)[0], 'undated');
  assert.equal(year.at(-1)[9], '2026-12-06', 'as_of_date from builtAt');
  assert.equal(rows(t.byType)[1][8], '2026-12-06');
  // the time of the group's first block decides when the middle one is missing
  const firstOnly = height => (height % 1000 === 0 || height === HEIGHT ? chain(height) : null);
  assert.ok(!rows(quantumTables(r, firstOnly).byYear).some(row => row[0] === 'undated'));
  assert.equal(rows(quantumTables(r, () => null).byYear).length, 1, 'header only');
  // a different block at the report's height (a reorg since the snapshot): the build day, not that block's time
  const reorged = height => (height === HEIGHT ? {time: timeAt(HEIGHT), hash: 'ff'.repeat(32)} : chain(height));
  assert.equal(rows(quantumTables(r, reorged).byType)[1][8], '2026-12-06');
});

test('broken reports are refused', async () => {
  const r = await report();
  assert.throws(() => quantumTables({...r, hash: 'x'}, chain), /height, hash or builtAt/);
  assert.throws(() => quantumTables({...r, types: r.types.filter(t => t !== 'p2tr')}, chain), /no p2tr column|bad cells/);
  assert.throws(() => quantumTables({...r, buckets: [[999_999, r.buckets[0][1]]]}, chain), /above the base height/);
});

test('headers file: height,hash,time in any column order', () => {
  const header = headersFromCsv(`time,height,hash\r\n${timeAt(5)},5,${hashAt(5)}\r\n`);
  assert.deepEqual(header(5), {time: timeAt(5), hash: hashAt(5)});
  assert.equal(header(6), null);
  assert.throws(() => headersFromCsv('height,time\n1,2\n'), /must name the columns/);
});

test('JSON-RPC: getblockhash and getblockheader with the cookie; heights above the tip are unknown', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quantum-rpc-'));
  const cookie = path.join(dir, '.cookie');
  writeFileSync(cookie, '__cookie__:secret\n');
  const calls = [];
  const tip = 973_200;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const {method, params} = JSON.parse(body);
      calls.push([method, req.headers.authorization]);
      const answer = result => res.end(JSON.stringify({result, error: null, id: 1}));
      if (method === 'getblockhash') {
        if (params[0] > tip) { res.statusCode = 500; return res.end(JSON.stringify({result: null, error: {code: -8, message: 'Block height out of range'}})); }
        return answer(hashAt(params[0]));
      }
      if (method === 'getblockheader') return answer({hash: params[0], time: timeAt(params[0] === HASH ? HEIGHT : parseInt(params[0], 16))});
      res.statusCode = 500;
      res.end(JSON.stringify({result: null, error: {code: -32601, message: 'Method not found'}}));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const r = await report();
    const header = await headersFromNode(r, createRpc({url: `http://127.0.0.1:${server.address().port}`, cookie}));
    assert.deepEqual(header(499), {time: timeAt(499), hash: hashAt(499)}, 'the middle block of the first group');
    assert.deepEqual(header(0), {time: timeAt(0), hash: hashAt(0)}, 'and its first block');
    assert.equal(header(HEIGHT), null, 'above the tip');
    assert.equal(calls[0][1], `Basic ${Buffer.from('__cookie__:secret').toString('base64')}`);
    assert.deepEqual(new Set(calls.map(([method]) => method)), new Set(['getblockhash', 'getblockheader']));
    assert.ok(calls.filter(([m]) => m === 'getblockhash').length <= neededHeights(r).length);
  } finally {
    server.close();
  }
});
