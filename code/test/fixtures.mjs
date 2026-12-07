// Synthetic UTXO snapshots for the tests, built with an encoder written after Bitcoin Core v31.1:
//   src/node/utxo_snapshot.h, src/rpc/blockchain.cpp WriteUTXOSnapshot, src/coins.h, src/compressor.cpp,
//   src/serialize.h WriteVarInt.
import {NETWORK_MAGIC} from '../utxo-report.mjs';

export const HASH = '00000000000000000001a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7';
export const COIN = 100_000_000;

/** src/serialize.h WriteVarInt */
export function varint(value) {
  let n = BigInt(value);
  const out = [];
  for (;;) {
    out.push(Number(n & 0x7fn) | (out.length ? 0x80 : 0));
    if (n <= 0x7fn) break;
    n = (n >> 7n) - 1n;
  }
  return Buffer.from(out.reverse());
}
/** src/serialize.h WriteCompactSize */
export function compactSize(n) {
  if (n < 253) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 253; b.writeUInt16LE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = 254; b.writeUInt32LE(n, 1); return b;
}
/** src/compressor.cpp CompressAmount */
export function compressAmount(value) {
  let n = BigInt(value);
  if (n === 0n) return 0n;
  let e = 0n;
  while (n % 10n === 0n && e < 9n) { n /= 10n; e++; }
  if (e < 9n) { const d = n % 10n; n /= 10n; return 1n + (n * 9n + d - 1n) * 10n + e; }
  return 1n + (n - 1n) * 10n + 9n;
}
export const hex = s => Buffer.from(s.replace(/\s+/g, ''), 'hex');
const bytes = (n, fill) => Buffer.alloc(n, fill);
/** src/compressor.cpp CompressScript for P2PKH, P2SH, compressed P2PK; `special` forces codes 4/5 (a valid uncompressed key) */
function scriptField(script, special) {
  if (special != null) return Buffer.concat([varint(special), bytes(32, 0x44)]);
  const s = script;
  if (s.length === 25 && s[0] === 0x76 && s[1] === 0xa9 && s[2] === 20 && s[23] === 0x88 && s[24] === 0xac) return Buffer.concat([Buffer.from([0]), s.subarray(3, 23)]);
  if (s.length === 23 && s[0] === 0xa9 && s[1] === 20 && s[22] === 0x87) return Buffer.concat([Buffer.from([1]), s.subarray(2, 22)]);
  if (s.length === 35 && s[0] === 33 && s[34] === 0xac && (s[1] === 2 || s[1] === 3)) return Buffer.concat([Buffer.from([s[1]]), s.subarray(2, 34)]);
  return Buffer.concat([varint(s.length + 6), s]);
}
/** src/coins.h Coin::Serialize */
const coinBytes = c => Buffer.concat([varint(c.height * 2 + (c.coinbase ? 1 : 0)), varint(compressAmount(c.amount)), scriptField(c.script, c.special)]);
/** src/node/utxo_snapshot.h SnapshotMetadata + src/rpc/blockchain.cpp WriteUTXOSnapshot; one group = the coins of one txid */
export function snapshot(groups, {coins, magic = NETWORK_MAGIC.main, version = 2, hash = HASH} = {}) {
  const total = groups.reduce((n, g) => n + g.length, 0);
  const head = Buffer.alloc(51);
  Buffer.from('utxo\xff', 'latin1').copy(head, 0);
  head.writeUInt16LE(version, 5);
  hex(magic).copy(head, 7);
  Buffer.from(hash, 'hex').reverse().copy(head, 11);   // internal byte order
  head.writeBigUInt64LE(BigInt(coins ?? total), 43);
  const parts = [head];
  groups.forEach((group, i) => {
    const txid = Buffer.alloc(32);
    txid.writeUInt32BE(i + 1, 28);
    parts.push(txid, compactSize(group.length));
    for (const c of group) parts.push(compactSize(c.vout ?? 0), coinBytes(c));
  });
  return Buffer.concat(parts);
}

// ------------------------------------------------------------------------------------------------- scripts per class
const K33 = (p = 2) => Buffer.concat([Buffer.from([p]), bytes(32, 0x11)]);
const K65 = (p = 4) => Buffer.concat([Buffer.from([p]), bytes(64, 0x22)]);
const push = d => Buffer.concat([Buffer.from([d.length]), d]);
const ms = (m, keys, n = keys.length, tail = []) => Buffer.concat([Buffer.from([0x50 + m]), ...keys.map(push),
  n <= 16 ? Buffer.from([0x50 + n]) : Buffer.from([0x01, n]), Buffer.from([0xae, ...tail])]);
export const S = {
  p2pkh: Buffer.concat([hex('76a914'), bytes(20, 1), hex('88ac')]),
  p2sh: Buffer.concat([hex('a914'), bytes(20, 2), hex('87')]),
  p2pk33: Buffer.concat([hex('21'), K33(3), hex('ac')]),
  p2pk65raw: Buffer.concat([hex('41'), K65(4), hex('ac')]),      // an uncompressed key that is no valid point: stored raw
  p2pkHybrid: Buffer.concat([hex('41'), K65(6), hex('ac')]),
  p2pkBadPrefix: Buffer.concat([hex('41'), K65(5), hex('ac')]),
  p2wpkh: Buffer.concat([hex('0014'), bytes(20, 3)]),
  p2wsh: Buffer.concat([hex('0020'), bytes(32, 4)]),
  p2tr: Buffer.concat([hex('5120'), bytes(32, 5)]),
  p2a: hex('51024e73'),
  v2: Buffer.concat([hex('5220'), bytes(32, 6)]),
  v1len40: Buffer.concat([hex('5128'), bytes(40, 7)]),
  v16len2: hex('6002abcd'),
  v0len25: Buffer.concat([hex('0019'), bytes(25, 8)]),
  ms11: ms(1, [K33()]),
  ms13: ms(1, [K33(2), K33(3), K65(4)]),
  ms23: ms(2, [K33(), K33(), K33()]),
  ms117: ms(1, Array.from({length: 17}, () => K33())),
  msMgtN: ms(2, [K33()], 1),
  msCount: ms(1, [K33(), K33()], 1),
  msBadKey: Buffer.concat([hex('51'), push(bytes(32, 2)), hex('51ae')]),
  msTrailing: ms(1, [K33()], 1, [0xae]),
  empty: Buffer.alloc(0),
  opTrue: hex('51'),
  long: Buffer.concat([hex('6a'), bytes(4999, 0x61)]),          // 5 000 bytes: longer than the small test buffers
  tooLong: bytes(10_001, 0x61),                                    // above MAX_SCRIPT_SIZE
};

// ------------------------------------------------------------------------------------------------ the synthetic set
const c = (type, height, amount, script, extra = {}) => ({type, height, amount, script, ...extra});
/** Every script class, coinbase flags, several coins per txid, a three-byte vout, an 8-byte amount VARINT. */
export const GROUPS = [
  [c('p2pkh', 1, 50 * COIN, S.p2pkh, {coinbase: true}), c('p2pk', 1, 0, S.p2pk33, {vout: 1, coinbase: true})],
  [c('p2pk', 9, 50 * COIN, null, {special: 4, coinbase: true})],
  [c('p2pk', 170, 10 * COIN, null, {special: 5}), c('p2pk', 999, 1, S.p2pk65raw, {vout: 300}), c('p2pk', 999, 2, S.p2pkHybrid, {vout: 70000})],
  [c('p2sh', 1000, 1_000_000, S.p2sh), c('nonstandard', 1000, 3, S.p2pkBadPrefix)],
  [c('p2pkh', 209_999, 2_099_999_999_999_999, S.p2pkh, {coinbase: true})],
  [c('p2pkh', 210_000, 25 * COIN, S.p2pkh, {coinbase: true})],
  [c('multisig', 300_000, 7800, S.ms13), c('multisig', 300_001, 7800, S.ms13, {vout: 1}), c('multisig', 300_500, 5000, S.ms11, {vout: 2}),
    c('multisig', 400_000, 1, S.ms23, {vout: 3}), c('multisig', 400_000, 2, S.ms117, {vout: 4})],
  [c('nonstandard', 400_001, 5, S.msMgtN), c('nonstandard', 400_002, 6, S.msBadKey), c('nonstandard', 400_003, 0, S.empty),
    c('nonstandard', 400_004, 7, S.opTrue), c('nonstandard', 400_005, 8, S.long), c('nonstandard', 400_006, 9, S.tooLong)],
  [c('p2wpkh', 481_824, 123_456, S.p2wpkh), c('p2wsh', 481_824, 654_321, S.p2wsh, {vout: 1}), c('nonstandard', 481_825, 10, S.v0len25)],
  [c('p2a', 900_000, 240, S.p2a), c('witness_unknown', 900_001, 330, S.v2), c('witness_unknown', 900_002, 331, S.v1len40),
    c('witness_unknown', 900_003, 332, S.v16len2)],
  ...Array.from({length: 25}, (_, i) => [c('p2tr', 973_000 + (i % 7), (i < 23 ? i + 1 : 6) * 100_000, S.p2tr, {coinbase: i === 24})]),
  [c('p2tr', 973_500, 3 * COIN, S.p2tr, {coinbase: true})],
];
export const ALL = GROUPS.flat();
export const HEIGHT = 973_500;
