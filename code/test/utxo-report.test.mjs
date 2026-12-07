// utxo-report.mjs: script classes, Core's VARINT and amount vectors, the counts per group of a synthetic snapshot, the same
// result for any read size, and the header checks.  Run: node --test code/test/
import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {UTXO_TYPES, NETWORK_MAGIC, readVarInt, decompressAmount, classifyRaw, matchMultisig, parseSnapshot, buildReport, reportOf} from '../utxo-report.mjs';
import {HASH, COIN, HEIGHT, GROUPS, ALL, S, hex, varint, compressAmount, snapshot} from './fixtures.mjs';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'utxo-report-'));
const fileWith = (name, buf) => { const f = path.join(tmp(), name); writeFileSync(f, buf); return f; };

test('script classes of raw scripts follow Core\'s Solver', () => {
  const t = s => UTXO_TYPES[classifyRaw(s, 0, s.length)];
  const cases = {p2pkh: 'p2pkh', p2sh: 'p2sh', p2pk33: 'p2pk', p2pk65raw: 'p2pk', p2pkHybrid: 'p2pk', p2pkBadPrefix: 'nonstandard', p2wpkh: 'p2wpkh',
    p2wsh: 'p2wsh', p2tr: 'p2tr', p2a: 'p2a', v2: 'witness_unknown', v1len40: 'witness_unknown', v16len2: 'witness_unknown', v0len25: 'nonstandard',
    ms11: 'multisig', ms13: 'multisig', ms23: 'multisig', ms117: 'multisig', msMgtN: 'nonstandard', msCount: 'nonstandard', msBadKey: 'nonstandard',
    msTrailing: 'nonstandard', empty: 'nonstandard', opTrue: 'nonstandard', long: 'nonstandard'};
  for (const [name, type] of Object.entries(cases)) assert.equal(t(S[name]), type, name);
  assert.equal(matchMultisig(S.ms13, 0, S.ms13.length), '1-of-3');
  assert.equal(matchMultisig(S.ms117, 0, S.ms117.length), '1-of-17', 'n above 16 as a minimal push');
  const framed = Buffer.concat([Buffer.alloc(7, 0xae), S.ms23, Buffer.alloc(3, 0x51)]);
  assert.equal(UTXO_TYPES[classifyRaw(framed, 7, S.ms23.length)], 'multisig', 'inside a larger buffer at an offset');
});

test('VARINT and amount compression match Core\'s vectors', () => {
  // src/serialize.h comment vectors
  const vectors = [[0, '00'], [1, '01'], [127, '7f'], [128, '8000'], [255, '807f'], [256, '8100'], [16383, 'fe7f'], [16384, 'ff00'],
    [16511, 'ff7f'], [65535, '82fe7f'], [2 ** 32, '8efefeff00']];
  for (const [n, h] of vectors) {
    assert.equal(varint(n).toString('hex'), h, `encode ${n}`);
    assert.deepEqual(readVarInt(hex(h), 0), [n, h.length / 2], `decode ${n}`);
  }
  assert.deepEqual(readVarInt(varint(2n ** 64n - 1n), 0), [2n ** 64n - 1n, 10]);
  assert.throws(() => readVarInt(hex('80'), 0), /past the end/);
  // src/test/compress_tests.cpp
  for (const [amount, compressed] of [[0, 0x0], [1, 0x1], [1_000_000, 0x7], [COIN, 0x9], [50 * COIN, 0x32], [21_000_000 * COIN, 0x1406f40]]) {
    assert.equal(compressAmount(amount), BigInt(compressed));
    assert.equal(decompressAmount(compressed), amount);
  }
  assert.throws(() => decompressAmount(compressAmount(21_000_000 * COIN + 1)), /above 21 million/);
});

/** The counts computed the slow, obvious way from the coin list (types as the test data says). */
function expectedBuckets(coins) {
  const buckets = new Map();
  for (const x of coins) {
    const b = Math.floor(x.height / 1000);
    if (!buckets.has(b)) buckets.set(b, UTXO_TYPES.map(() => [0, 0]));
    const cell = buckets.get(b)[UTXO_TYPES.indexOf(x.type)];
    cell[0]++;
    cell[1] += x.amount;
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]);
}

test('a snapshot with every script class counts exactly per type and group of 1,000 blocks', async () => {
  const file = fileWith('utxo.dat', snapshot(GROUPS));
  const agg = await parseSnapshot(file, {coins: ALL.length, hash: HASH, height: HEIGHT});
  assert.equal(agg.hash, HASH, 'display order (reversed from the file)');
  const report = buildReport(agg, {height: HEIGHT, hash: HASH, builtAt: '2026-10-25T03:40:00.000Z'});
  assert.deepEqual(Object.keys(report), ['format', 'version', 'builtAt', 'height', 'hash', 'coins', 'totalAmount', 'bucketBlocks', 'types', 'buckets']);
  assert.deepEqual(report.types, [...UTXO_TYPES]);
  assert.equal(report.coins, ALL.length);
  assert.equal(report.totalAmount, ALL.reduce((s, x) => s + x.amount, 0));
  assert.deepEqual(report.buckets, expectedBuckets(ALL));
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report, 'plain numbers and arrays only');
  // without --height the highest coin height stands in
  const byCoins = await reportOf(file, {now: () => new Date('2026-12-06T03:00:00Z')});
  assert.equal(byCoins.height, HEIGHT);
  assert.deepEqual(byCoins.buckets, report.buckets);
});

test('the same result whatever the read size (records across buffer edges, a script longer than the buffer)', async () => {
  const file = fileWith('utxo.dat', snapshot(GROUPS));
  const big = buildReport(await parseSnapshot(file, {height: HEIGHT}), {height: HEIGHT, hash: HASH, builtAt: 'x'});
  for (const chunkBytes of [512, 777, 4096]) {
    const small = buildReport(await parseSnapshot(file, {height: HEIGHT, chunkBytes}), {height: HEIGHT, hash: HASH, builtAt: 'x'});
    assert.deepEqual(small, big, `chunk ${chunkBytes}`);
  }
});

test('header checks: coins count both ways, truncation, trailing bytes, magic, version, network, hash, height', async () => {
  const good = snapshot(GROUPS);
  await assert.rejects(parseSnapshot(fileWith('more.dat', snapshot(GROUPS, {coins: ALL.length + 1}))), /truncated: 1 of \d+ coins missing/);
  await assert.rejects(parseSnapshot(fileWith('fewer.dat', snapshot(GROUPS, {coins: ALL.length - 1}))), /bytes after the header's \d+ coins/);
  await assert.rejects(parseSnapshot(fileWith('good.dat', good), {coins: ALL.length + 5}), /dumptxoutset wrote/);
  await assert.rejects(parseSnapshot(fileWith('cut.dat', good.subarray(0, good.length - 3))), /truncated/);
  await assert.rejects(parseSnapshot(fileWith('tail.dat', Buffer.concat([good, Buffer.from([0])]))), /bytes after the header/);
  const bad = Buffer.from(good);
  bad[4] = 0xfe;
  await assert.rejects(parseSnapshot(fileWith('magic.dat', bad)), /not a UTXO snapshot/);
  await assert.rejects(parseSnapshot(fileWith('v3.dat', snapshot(GROUPS, {version: 3}))), /snapshot version 3/);
  const testnet = fileWith('test.dat', snapshot(GROUPS, {magic: NETWORK_MAGIC.testnet4}));
  await assert.rejects(parseSnapshot(testnet), /network magic 1c163f28, expected f9beb4d9/);
  assert.equal((await parseSnapshot(testnet, {network: 'testnet4'})).coins, ALL.length);
  await assert.rejects(parseSnapshot(fileWith('hash.dat', good), {hash: 'ab'.repeat(32)}), /base block/);
  await assert.rejects(parseSnapshot(fileWith('height.dat', good), {height: HEIGHT - 1}), /above the base height/);
  await assert.rejects(parseSnapshot(fileWith('short.dat', good.subarray(0, 20))), /shorter than a snapshot header/);
  assert.equal((await parseSnapshot(fileWith('empty.dat', snapshot([])))).coins, 0, 'an empty set is a valid snapshot');
});
