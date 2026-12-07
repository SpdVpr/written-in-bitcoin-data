#!/usr/bin/env node
// Reads a Bitcoin Core UTXO snapshot, the file that `bitcoin-cli dumptxoutset <path> latest` writes, as a stream. Every unspent
// output is counted by script type, in groups of 1,000 blocks of creation height, and the result is a small JSON report. From
// it, quantum-tables.mjs builds quantum-by-type.csv and quantum-by-year.csv. Needs Node.js 22 or newer and uses built-in
// modules only. The snapshot file is only read.
//
//   node utxo-report.mjs <utxo.dat> [--height H] [--hash X] [--chain main] [--out report.json]
//
//   --height  the snapshot's base height (`base_height` in dumptxoutset's answer). Without it, the highest coin height stands
//             in, which in practice is the tip's coinbase output.
//   --hash    checks the base block hash in the file's header (display order, `base_hash` in dumptxoutset's answer)
//   --chain   main (default), test, testnet4, signet or regtest: checks the network magic in the header
//   --out     where to write the report (default: standard output)
//
// The report: {format, version, builtAt, height, hash, coins, totalAmount, bucketBlocks, types, buckets}. `buckets` lists
// [group, cells] for every group of `bucketBlocks` blocks that holds coins, where group = floor(height / bucketBlocks). Cells
// are [count, amount in sats], one per entry of `types`. All numbers are exact integers.
//
// Snapshot format (Bitcoin Core 28 and later, checked against the v31.1 sources):
//   src/node/utxo_snapshot.h SnapshotMetadata::Serialize: magic "utxo\xff", uint16 LE version (2; the only one 28-31 read),
//     4 bytes network magic (pchMessageStart), 32 bytes base block hash (internal byte order), uint64 LE coins count;
//   src/rpc/blockchain.cpp WriteUTXOSnapshot: then, grouped by txid in LevelDB order: 32 bytes txid, CompactSize number of
//     coins, and per coin CompactSize vout + Coin;
//   src/coins.h Coin::Serialize: VARINT(height * 2 + coinbase), then TxOutCompression (src/compressor.h): VARINT of
//     CompressAmount(value) and ScriptCompression: VARINT nSize; 0 = P2PKH (20 bytes hash), 1 = P2SH (20), 2/3 = P2PK with a
//     compressed key (32 bytes x), 4/5 = P2PK with an uncompressed key (32 bytes x, the parity in the code); nSize >= 6 = the
//     raw script of nSize - 6 bytes (src/compressor.cpp CompressScript / DecompressScript / DecompressAmount);
//   src/serialize.h ReadVarInt: VARINT is MSB base-128 with one added per continuation byte, NOT CompactSize.
// Raw scripts are classified like src/script/solver.cpp Solver:
//   - P2SH;
//   - witness programs: v0 key hash or script hash, v1 Taproot, the P2A anchor; other versions are witness_unknown, and other
//     v0 lengths are nonstandard;
//   - P2PK, P2PKH;
//   - bare multisig m-of-n (m and n up to 20, keys of a valid size);
//   - anything else is nonstandard. OP_RETURN outputs are never in the UTXO set.
import {open, writeFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';

export const FORMAT = 'utxo-report';
/** Output types, in the order of the report's `types` and cells. */
export const UTXO_TYPES = Object.freeze(['p2pk', 'p2pkh', 'p2sh', 'p2wpkh', 'p2wsh', 'p2tr', 'p2a', 'multisig', 'witness_unknown', 'nonstandard']);
const [P2PK, P2PKH, P2SH, P2WPKH, P2WSH, P2TR, P2A, MULTISIG, WITNESS_UNKNOWN, NONSTANDARD] = UTXO_TYPES.map((_, i) => i);
const NT = UTXO_TYPES.length;
export const BUCKET_BLOCKS = 1000;
export const SNAPSHOT_MAGIC = Buffer.from('utxo\xff', 'latin1');
export const SNAPSHOT_VERSIONS = Object.freeze([2]);
// pchMessageStart per chain (src/kernel/chainparams.cpp), keyed by getblockchaininfo's "chain"; signet = the default signet
export const NETWORK_MAGIC = Object.freeze({main: 'f9beb4d9', test: '0b110907', testnet4: '1c163f28', signet: '0a03cf40', regtest: 'fabfb5da'});
const MAX_MONEY = 21_000_000 * 100_000_000;
const MAX_SCRIPT_SIZE = 10_000;                 // src/script/script.h: longer scripts are unspendable, never in the set
const MAX_SANE_SCRIPT = 4_000_000;              // a scriptPubKey can never exceed a block: anything longer is a broken file
const MAX_SANE_HEIGHT = 50_000_000;             // without --height: a guard against a broken file, not a limit
const MARGIN = 256;                             // >= txid + CompactSize + the longest coin prefix (vout, 2 VARINTs, nSize, 32)
const HEADER_BYTES = 5 + 2 + 4 + 32 + 8;

// ------------------------------------------------------------------------------------------------- snapshot primitives
/** Core's VARINT (src/serialize.h ReadVarInt) at `pos`: [value, next position]. Exact up to 2^64 - 1 (BigInt beyond 2^53). */
export function readVarInt(buf, pos, end = buf.length) {
  let n = 0n, b;
  do {
    if (pos >= end) throw new Error('VARINT runs past the end');
    b = buf[pos++];
    n = (n << 7n) | BigInt(b & 0x7f);
    if (b & 0x80) n++;
    if (n > 0xffffffffffffffffn) throw new Error('VARINT larger than 64 bits');
  } while (b & 0x80);
  return [n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n, pos];
}

/** src/compressor.cpp DecompressAmount (x a Number or a BigInt); amounts above 21 million BTC are a broken file. */
export function decompressAmount(x) {
  const n = amountOf(x);
  if (n < 0) throw new Error(`amount above 21 million BTC (compressed ${x})`);
  return n;
}
/** DecompressAmount, -1 above MAX_MONEY (the hot loop's version: no throw). */
function amountOf(x) {
  let n;
  if (typeof x === 'bigint') {
    if (x === 0n) return 0;
    x--;
    let e = x % 10n;
    x /= 10n;
    if (e < 9n) {
      const d = x % 9n + 1n;
      n = (x / 9n) * 10n + d;
    } else n = x + 1n;
    for (; e > 0n; e--) n *= 10n;
    return n <= BigInt(MAX_MONEY) ? Number(n) : -1;
  }
  if (x === 0) return 0;
  x--;
  let e = x % 10;
  x = (x - e) / 10;
  if (e < 9) {
    const d = x % 9 + 1;
    n = (x - d + 1) / 9 * 10 + d;
  } else n = x + 1;
  while (e-- > 0) n *= 10;
  return n <= MAX_MONEY ? n : -1;
}

// src/pubkey.h CPubKey::GetLen by the first byte: 33 for 02/03, 65 for 04 and the hybrid 06/07
const pubkeyLen = first => (first === 2 || first === 3 ? 33 : first === 4 || first === 6 || first === 7 ? 65 : 0);

// src/script/script.cpp GetScriptOp: sets OP / DS (data start) / DL (data length), returns the next position or -1
let OP = 0, DS = 0, DL = 0;
function readOp(b, i, e) {
  if (i >= e) return -1;
  const op = b[i++];
  let n = 0;
  if (op < 0x4c) n = op;
  else if (op === 0x4c) { if (e - i < 1) return -1; n = b[i]; i += 1; }
  else if (op === 0x4d) { if (e - i < 2) return -1; n = b[i] | b[i + 1] << 8; i += 2; }
  else if (op === 0x4e) { if (e - i < 4) return -1; n = b.readUInt32LE(i); i += 4; }
  else { OP = op; DS = i; DL = 0; return i; }
  if (e - i < n) return -1;
  OP = op; DS = i; DL = n;
  return i + n;
}
// src/script/solver.cpp GetScriptNumber for the range 1..20: OP_1..OP_16, or the minimal one-byte push of 17..127
const smallNumber = b => (OP >= 0x51 && OP <= 0x60 ? OP - 0x50 : OP === 0x01 && DL === 1 && b[DS] >= 17 && b[DS] <= 0x7f ? b[DS] : -1);

/** src/script/solver.cpp MatchMultisig on b[s, s + L): "m-of-n" or null. */
export function matchMultisig(b, s, L) {
  const e = s + L;
  if (L < 1 || b[e - 1] !== 0xae) return null;
  let i = readOp(b, s, e);
  if (i < 0) return null;
  const m = smallNumber(b);
  if (m < 1 || m > 20) return null;
  let keys = 0;
  for (;;) {
    i = readOp(b, i, e);
    if (i < 0) return null;
    if (DL > 0 && pubkeyLen(b[DS]) === DL) keys++;
    else break;
  }
  const n = smallNumber(b);
  if (n < m || n > 20 || keys !== n || i + 1 !== e) return null;
  return `${m}-of-${n}`;
}

/** Type index (UTXO_TYPES) of the raw script b[s, s + L). */
export function classifyRaw(b, s, L) {
  const op0 = L > 0 ? b[s] : -1;
  if (L === 23 && op0 === 0xa9 && b[s + 1] === 0x14 && b[s + 22] === 0x87) return P2SH;
  // witness program: OP_0 or OP_1..OP_16, then exactly one direct push of 2..40 bytes
  if (L >= 4 && L <= 42 && (op0 === 0x00 || (op0 >= 0x51 && op0 <= 0x60)) && b[s + 1] + 2 === L) {
    if (op0 === 0x00) return L === 22 ? P2WPKH : L === 34 ? P2WSH : NONSTANDARD;
    if (op0 === 0x51 && L === 34) return P2TR;
    if (op0 === 0x51 && L === 4 && b[s + 2] === 0x4e && b[s + 3] === 0x73) return P2A;
    return WITNESS_UNKNOWN;
  }
  if ((L === 35 || L === 67) && op0 === L - 2 && b[s + L - 1] === 0xac && pubkeyLen(b[s + 1]) === L - 2) return P2PK;
  if (L === 25 && op0 === 0x76 && b[s + 1] === 0xa9 && b[s + 2] === 0x14 && b[s + 23] === 0x88 && b[s + 24] === 0xac) return P2PKH;
  if (L <= MAX_SCRIPT_SIZE && L >= 3 && b[s + L - 1] === 0xae && matchMultisig(b, s, L)) return MULTISIG;
  return NONSTANDARD;
}

// -------------------------------------------------------------------------------------------------------- aggregation
/** Empty totals; parseSnapshot fills them. */
export function createAggregate() {
  return {coins: 0, totalAmount: 0, maxHeight: -1, bucketCap: 1024, counts: new Float64Array(1024 * NT), amounts: new Float64Array(1024 * NT)};
}

function growBuckets(agg, bucket) {
  let cap = agg.bucketCap;
  while (cap <= bucket) cap *= 2;
  const counts = new Float64Array(cap * NT), amounts = new Float64Array(cap * NT);
  counts.set(agg.counts);
  amounts.set(agg.amounts);
  Object.assign(agg, {bucketCap: cap, counts, amounts});
}

/**
 * Parses coins from st.buf[st.pos, st.end) until the buffer runs low (MARGIN), a script body is not in the buffer yet
 * (st.need = bytes from st.pos) or all coins are read. Synchronous and with locals only: this loop runs once per coin.
 */
function parseAvailable(st, agg, maxHeight) {
  const buf = st.buf, end = st.end, limit = st.eof ? end : end - MARGIN;
  let pos = st.pos, inTx = st.inTx, coinsLeft = st.coinsLeft;
  let cnt = agg.counts, amts = agg.amounts, cap = agg.bucketCap, coins = agg.coins, total = agg.totalAmount, hmax = agg.maxHeight;
  st.need = 0;
  while (coinsLeft > 0 && pos < limit) {
    const p0 = pos, i0 = inTx;
    let b;
    if (inTx === 0) {
      pos += 32;                                            // txid
      b = buf[pos++];
      const count = b < 253 ? b : b === 253 ? buf.readUInt16LE(pos) : b === 254 ? buf.readUInt32LE(pos) : Number(buf.readBigUInt64LE(pos));
      pos += b < 253 ? 0 : b === 253 ? 2 : b === 254 ? 4 : 8;
      if (pos > end) break;                                 // past the end of a complete file: truncated (caller)
      if (count === 0) throw new Error(`snapshot: a txid with no coins at byte ${st.fileOff + p0}`);
      if (count > coinsLeft) throw new Error(`snapshot has more coins than its header count (${st.headerCoins})`);
      inTx = count;
    }
    // vout (CompactSize; the counts do not need it)
    b = buf[pos++];
    if (b >= 253) pos += b === 253 ? 2 : b === 254 ? 4 : 8;
    // VARINT height * 2 + coinbase (uint32)
    let code = 0, k = 0;
    do { b = buf[pos++]; code = code * 128 + (b & 0x7f); if (b & 0x80) code++; } while ((b & 0x80) && ++k < 6);
    if ((b & 0x80) || code > 0xffffffff) { if (pos > end) break; throw new Error(`snapshot: bad coin code at byte ${st.fileOff + p0}`); }
    // VARINT compressed amount (exact as a Number up to 7 bytes; longer ones only in a broken file or near MAX_MONEY)
    const a0 = pos;
    let x = 0;
    k = 0;
    do { b = buf[pos++]; x = x * 128 + (b & 0x7f); if (b & 0x80) x++; } while ((b & 0x80) && ++k < 7);
    let amount;
    if (b & 0x80) {
      [x, pos] = readVarInt(buf, a0);
      amount = amountOf(typeof x === 'bigint' ? x : BigInt(x));
    } else amount = amountOf(x);
    if (amount < 0) { if (pos > end) break; throw new Error(`snapshot: amount above 21 million BTC at byte ${st.fileOff + p0}`); }
    // VARINT nSize of the compressed script
    let nSize = 0;
    k = 0;
    do { b = buf[pos++]; nSize = nSize * 128 + (b & 0x7f); if (b & 0x80) nSize++; } while ((b & 0x80) && ++k < 5);
    if (b & 0x80) { if (pos > end) break; throw new Error(`snapshot: bad script size at byte ${st.fileOff + p0}`); }
    let t;
    if (nSize < 6) {
      t = nSize === 0 ? P2PKH : nSize === 1 ? P2SH : P2PK;
      pos += nSize < 2 ? 20 : 32;
    } else {
      const L = nSize - 6;
      if (L > MAX_SANE_SCRIPT || st.fileOff + pos + L > st.fileSize) {
        if (pos > end) break;                               // the prefix itself ran past the end: reported below
        throw new Error(`snapshot truncated or broken: script of ${L} bytes at byte ${st.fileOff + p0}`);
      }
      if (pos + L > end) {                                  // the body is not in the buffer yet: come back after a refill
        st.need = pos + L - p0;
        pos = p0;
        inTx = i0;
        break;
      }
      t = L > MAX_SCRIPT_SIZE ? NONSTANDARD : classifyRaw(buf, pos, L);
      pos += L;
    }
    if (pos > end) break;                                   // ran past the end of a complete file: truncated (caller)
    const h = code >>> 1;
    if (h > maxHeight) throw new Error(`snapshot: coin at height ${h} above the base height ${maxHeight}`);
    const bucket = (h / BUCKET_BLOCKS) | 0;
    if (bucket >= cap) {
      growBuckets(agg, bucket);
      cnt = agg.counts; amts = agg.amounts; cap = agg.bucketCap;
    }
    const idx = bucket * NT + t;
    cnt[idx]++;
    amts[idx] += amount;
    coins++;
    total += amount;
    if (h > hmax) hmax = h;
    inTx--;
    coinsLeft--;
  }
  Object.assign(st, {pos, inTx, coinsLeft});
  Object.assign(agg, {coins, totalAmount: total, maxHeight: hmax});
}

/**
 * Streams a dumptxoutset file with big sequential reads into one reusable buffer, in bounded memory (the buffer and the group
 * arrays). Checks the magic, the version, the network, the expected base hash and coins count if given, every coin height
 * against the base height, and that the file ends exactly after the header's number of coins. Returns the aggregate plus
 * {version, network, hash, headerCoins}.
 */
export async function parseSnapshot(file, {network = 'main', coins: expectCoins, hash: expectHash, height: maxHeight = MAX_SANE_HEIGHT,
  chunkBytes = 16 * 1024 * 1024, onProgress = () => {}, progressEvery = 1024 ** 3} = {}) {
  const magic = NETWORK_MAGIC[network];
  if (!magic) throw new Error(`unknown chain ${network}`);
  const fh = await open(file, 'r');
  try {
    const fileSize = (await fh.stat()).size;
    const st = {buf: Buffer.allocUnsafe(Math.max(chunkBytes, MARGIN * 2)), pos: 0, end: 0, fileOff: 0, fileSize, eof: false, need: 0,
      inTx: 0, coinsLeft: 0, headerCoins: 0};
    const fill = async need => {
      if (st.pos > 0) {
        st.buf.copy(st.buf, 0, st.pos, st.end);
        st.fileOff += st.pos;
        st.end -= st.pos;
        st.pos = 0;
      }
      if (need > st.buf.length) {
        const bigger = Buffer.allocUnsafe(Math.max(need, st.buf.length * 2));
        st.buf.copy(bigger, 0, 0, st.end);
        st.buf = bigger;
      }
      while (st.end < st.buf.length && !st.eof) {
        const {bytesRead} = await fh.read(st.buf, st.end, st.buf.length - st.end, st.fileOff + st.end);
        if (bytesRead === 0) st.eof = true;
        else st.end += bytesRead;
      }
    };
    await fill(HEADER_BYTES);
    if (st.end < HEADER_BYTES) throw new Error(`${file}: ${fileSize} bytes, shorter than a snapshot header`);
    const head = st.buf;
    if (!head.subarray(0, 5).equals(SNAPSHOT_MAGIC)) throw new Error(`${file}: not a UTXO snapshot (magic ${head.subarray(0, 5).toString('hex')})`);
    const version = head.readUInt16LE(5);
    if (!SNAPSHOT_VERSIONS.includes(version)) throw new Error(`${file}: snapshot version ${version} (this reader knows ${SNAPSHOT_VERSIONS.join(', ')})`);
    const netMagic = head.subarray(7, 11).toString('hex');
    if (netMagic !== magic) throw new Error(`${file}: network magic ${netMagic}, expected ${magic} (${network})`);
    const hash = Buffer.from(head.subarray(11, 43)).reverse().toString('hex');
    if (expectHash != null && hash !== expectHash) throw new Error(`${file}: base block ${hash}, expected ${expectHash}`);
    const headerCoins = Number(head.readBigUInt64LE(43));
    if (!Number.isSafeInteger(headerCoins)) throw new Error(`${file}: implausible coins count`);
    if (expectCoins != null && headerCoins !== expectCoins) throw new Error(`${file}: header counts ${headerCoins} coins, dumptxoutset wrote ${expectCoins}`);
    Object.assign(st, {pos: HEADER_BYTES, coinsLeft: headerCoins, headerCoins});
    const agg = createAggregate();
    let nextProgress = progressEvery;
    while (st.coinsLeft > 0) {
      parseAvailable(st, agg, maxHeight);
      if (st.pos > st.end) throw new Error(`${file}: truncated: ${st.coinsLeft} of ${headerCoins} coins missing`);
      if (st.coinsLeft === 0) break;
      if (st.eof) throw new Error(`${file}: truncated: ${st.coinsLeft} of ${headerCoins} coins missing`);
      await fill(Math.max(MARGIN, st.need));
      if (st.fileOff >= nextProgress) {
        onProgress({bytes: st.fileOff, fileSize, coins: agg.coins, headerCoins});
        nextProgress += progressEvery;
      }
    }
    if (st.pos < st.end || st.fileOff + st.end < fileSize) {
      throw new Error(`${file}: ${fileSize - st.fileOff - st.pos} bytes after the header's ${headerCoins} coins (count mismatch or broken file)`);
    }
    return Object.assign(agg, {version, network, hash, headerCoins});
  } finally {
    await fh.close();
  }
}

/** The report (see the top of this file) from parseSnapshot's aggregate. */
export function buildReport(agg, {height, hash, builtAt = new Date().toISOString()}) {
  if (!Number.isSafeInteger(height) || height < 0) throw new Error('report: no base height');
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('report: no base hash');
  const buckets = [];
  for (let bucket = 0; bucket < agg.bucketCap; bucket++) {
    let any = false;
    const cells = [];
    for (let t = 0; t < NT; t++) {
      const c = agg.counts[bucket * NT + t];
      if (c) any = true;
      cells.push([c, agg.amounts[bucket * NT + t]]);
    }
    if (any) buckets.push([bucket, cells]);
  }
  return {format: FORMAT, version: 1, builtAt, height, hash, coins: agg.coins, totalAmount: agg.totalAmount, bucketBlocks: BUCKET_BLOCKS,
    types: [...UTXO_TYPES], buckets};
}

/** Parses `file` and returns the report. Without `height`, the highest coin height stands in for the base height. */
export async function reportOf(file, {height, hash, chain = 'main', now = () => new Date(), onProgress} = {}) {
  if (hash != null && !/^[0-9a-f]{64}$/.test(hash)) throw new Error('--hash: 64 hex digits (display order)');
  if (height != null && !(Number.isSafeInteger(height) && height >= 0)) throw new Error('--height: a block height');
  const agg = await parseSnapshot(file, {network: chain, hash, height: height ?? MAX_SANE_HEIGHT, onProgress});
  if (height == null && agg.coins === 0) throw new Error('an empty snapshot: give --height');
  return buildReport(agg, {height: height ?? agg.maxHeight, hash: agg.hash, builtAt: now().toISOString()});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    height: {type: 'string'}, hash: {type: 'string'}, chain: {type: 'string', default: 'main'}, out: {type: 'string'}}});
  if (positionals.length !== 1) {
    console.error('usage: node utxo-report.mjs <utxo.dat> [--height H] [--hash X] [--chain main] [--out report.json]');
    process.exit(2);
  }
  try {
    const report = await reportOf(positionals[0], {height: values.height == null ? undefined : Number(values.height), hash: values.hash,
      chain: values.chain, onProgress: p => console.error(`read ${(p.bytes / 1e9).toFixed(1)} GB of ${(p.fileSize / 1e9).toFixed(1)} GB`)});
    const json = `${JSON.stringify(report)}\n`;
    if (values.out) await writeFile(values.out, json);
    else process.stdout.write(json);
    console.error(`report: block ${report.height}, ${report.coins} coins, ${report.totalAmount} sats`);
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
}
