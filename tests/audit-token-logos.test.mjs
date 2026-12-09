import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import {
  csvCell,
  getCommittedUnchangedFiles,
  groupCandidates,
  inspectImage,
  loadRepoTokenLists,
  normalizeTokens,
  pixelDifference,
  prepareTokens,
  SIMILARITY_THRESHOLD,
} from '../scripts/audit-token-logos.mjs';

const address = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const token = (chainId, symbol = 'ETH') => ({ chainId, address, symbol, decimals: 18 });

test('exports untrusted token names as CSV text rather than spreadsheet formulas', () => {
  assert.equal(csvCell('=1+1'), '"\'=1+1"');
  assert.equal(csvCell('Token "A", Inc.'), '"Token ""A"", Inc."');
  assert.equal(csvCell('ETH'), '"ETH"');
});

test('reports incomplete metadata without blocking valid tokens', () => {
  const { tokens, skipped } = prepareTokens([token(1), token(10, ''), null]);
  assert.equal(tokens.length, 1);
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0].address, address);
  assert.throws(() => prepareTokens([token(1), token(1, 'WETH')]), /Conflicting metadata/);
});

test('keeps the same address on different chains and rejects conflicting token metadata', () => {
  const rows = normalizeTokens([token(10), token(1), { ...token(1), address: address.toUpperCase() }]);
  assert.deepEqual(rows.map((row) => row.chainId), [1, 10]);
  assert.equal(rows[0].address, address);
  assert.throws(() => normalizeTokens([token(1), token(1, 'WBTC')]), /Conflicting metadata/);
  assert.throws(() => normalizeTokens([{ ...token(1), address: '../bad' }]), /Invalid token/);
});

test('compares decoded imagery independently of image encoding and resolution', async () => {
  const small = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#2277ee' } }).png().toBuffer();
  const large = await sharp({ create: { width: 256, height: 256, channels: 4, background: '#2277ee' } }).png().withMetadata().toBuffer();
  const other = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#ee3322' } }).png().toBuffer();
  const [a, b, c] = await Promise.all([small, large, other].map(inspectImage));
  assert.equal(pixelDifference(a.pixels, b.pixels), 0);
  assert.ok(pixelDifference(a.pixels, c.pixels) > SIMILARITY_THRESHOLD);
  assert.equal(a.hash, b.hash);
});

test('keeps wrapper symbols separate and retains ticker collisions for explicit review', () => {
  const logo = { pixels: Buffer.alloc(12, 100) };
  const rows = [
    { ...token(1), repo: logo }, { ...token(10), repo: logo },
    { ...token(1, 'WETH'), repo: logo }, { ...token(10, 'WETH'), repo: logo },
    { ...token(1, 'BTC'), name: 'Bitcoin', repo: logo },
    { ...token(369, 'BTC'), name: 'Bitcorn', repo: logo },
    { ...token(1, 'SINGLE'), repo: logo },
  ];
  const groups = groupCandidates(rows);
  assert.deepEqual(groups.map((group) => group.symbol).sort(), ['BTC', 'ETH', 'WETH']);
  assert.deepEqual(groups.find((group) => group.symbol === 'BTC').tokens.map((row) => row.name), ['Bitcoin', 'Bitcorn']);
  assert.ok(groups.every((group) => group.variantCount === 1));
});

test('uses live imagery for variants and falls back to GitHub after a failed live check', () => {
  const blue = { pixels: Buffer.alloc(12, 20) };
  const red = { pixels: Buffer.alloc(12, 200) };
  const rows = [
    { ...token(1), repo: blue, live: red },
    { ...token(10), repo: blue, live: { error: 'HTTP 404' } },
    { ...token(8453), repo: { error: 'missing' }, live: red },
  ];
  const [group] = groupCandidates(rows);
  assert.equal(group.variantCount, 2);
  assert.equal(rows[0].variant, rows[2].variant);
  assert.notEqual(rows[0].variant, rows[1].variant);
});

test('normalizeTokens rejects non-objects and whitespace symbols, and preserves name across duplicates', () => {
  assert.throws(() => normalizeTokens([null]), /Invalid token/);
  assert.throws(() => normalizeTokens([[]]), /Invalid token/);
  assert.throws(() => normalizeTokens([token(1, '   ')]), /Invalid token/);
  const rows = normalizeTokens([
    { ...token(1), name: 'Ether' },
    { ...token(1), address: address.toUpperCase() },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Ether');
});

test('loadRepoTokenLists backfills omitted legacy chainId from the list filename', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vfat-audit-lists-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, '146.json'), JSON.stringify([{ address, symbol: 'LEGACY', decimals: 18 }]));
  await fs.writeFile(path.join(dir, 'notes.json'), '{"ignored":true}');
  const loaded = await loadRepoTokenLists(dir);
  assert.deepEqual(loaded, [{ chainId: 146, address, symbol: 'LEGACY', decimals: 18 }]);
});

test('getCommittedUnchangedFiles identifies committed unchanged logos and excludes modified or untracked files', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vfat-audit-git-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'test']);
  await fs.mkdir(path.join(dir, 'logos', '1'), { recursive: true });
  const cleanFile = 'logos/1/0x1111111111111111111111111111111111111111.png';
  const modifiedFile = 'logos/1/0x2222222222222222222222222222222222222222.png';
  const stagedFile = 'logos/1/0x3333333333333333333333333333333333333333.png';
  const deletedFile = 'logos/1/0x4444444444444444444444444444444444444444.png';
  const untrackedFile = 'logos/1/0x5555555555555555555555555555555555555555.png';
  const renamedFrom = 'logos/1/0x6666666666666666666666666666666666666666.png';
  const renamedTo = 'logos/1/0x7777777777777777777777777777777777777777.png';
  for (const rel of [cleanFile, modifiedFile, stagedFile, deletedFile, renamedFrom]) {
    await fs.writeFile(path.join(dir, rel), 'v1');
  }
  git(['add', '.']);
  git(['commit', '-qm', 'init']);
  const head = git(['rev-parse', 'HEAD']).trim();

  await fs.writeFile(path.join(dir, modifiedFile), 'v2');
  await fs.writeFile(path.join(dir, stagedFile), 'v2');
  git(['add', stagedFile]);
  await fs.unlink(path.join(dir, deletedFile));
  await fs.writeFile(path.join(dir, untrackedFile), 'new');
  git(['mv', renamedFrom, renamedTo]);
  await fs.writeFile(path.join(dir, renamedFrom), 'replaced-at-source');

  const unchanged = getCommittedUnchangedFiles(dir, head, 'logos');
  assert.equal(unchanged.has(cleanFile), true);
  assert.equal(unchanged.has(modifiedFile), false);
  assert.equal(unchanged.has(stagedFile), false);
  assert.equal(unchanged.has(deletedFile), false);
  assert.equal(unchanged.has(untrackedFile), false);
  assert.equal(unchanged.has(renamedFrom), false);
  assert.equal(unchanged.has(renamedTo), false);
});
