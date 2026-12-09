import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { normalizeTags, tagDefinitions } from '../scripts/token-tags.mjs';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VALIDATOR_PATH = fileURLToPath(new URL('../scripts/validate-token-tags.mjs', import.meta.url));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const LOWERCASE_ADDRESS = /^0x[0-9a-f]{40}$/;
const POSITIVE_CHAIN_FILE = /^[1-9]\d*\.json$/;
const POSITIVE_CHAIN_DIR = /^[1-9]\d*$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

test('tags.json defines valid non-empty tag entries', () => {
  assert.ok(isPlainObject(tagDefinitions), 'tags.json must be an object');
  const keys = Object.keys(tagDefinitions);
  assert.ok(keys.length > 0, 'tags.json must define at least one tag');
  for (const key of keys) {
    const def = tagDefinitions[key];
    assert.ok(isPlainObject(def), `tag ${key} must be an object`);
    assert.ok(typeof def.name === 'string' && def.name.trim().length > 0, `tag ${key} needs a name`);
    assert.ok(typeof def.description === 'string' && def.description.trim().length > 0, `tag ${key} needs a description`);
  }
});

test('tokenLists/*.json entries satisfy schema, address uniqueness, decimals, and tag invariants', async () => {
  const dir = path.join(ROOT, 'tokenLists');
  const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  assert.ok(entries.length > 0, 'tokenLists/ must not be empty');
  const errors = [];

  for (const entry of entries) {
    if (!entry.isFile() || !POSITIVE_CHAIN_FILE.test(entry.name)) {
      errors.push(`tokenLists/${entry.name}: unexpected entry (expected <positiveChainId>.json)`);
      continue;
    }
    const chainId = Number(entry.name.slice(0, -5));
    const tokens = JSON.parse(await fs.readFile(path.join(dir, entry.name), 'utf8'));
    if (!Array.isArray(tokens)) {
      errors.push(`tokenLists/${entry.name}: root value must be an array`);
      continue;
    }
    const seen = new Set();
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      const loc = `tokenLists/${entry.name}[${i}]`;
      if (!isPlainObject(token)) {
        errors.push(`${loc}: entry must be a JSON object`);
        continue;
      }
      if (token.chainId !== undefined && token.chainId !== chainId) {
        errors.push(`${loc}: chainId ${JSON.stringify(token.chainId)} does not match ${chainId}`);
      }
      if (typeof token.address !== 'string' || !LOWERCASE_ADDRESS.test(token.address)) {
        errors.push(`${loc}: invalid lowercase EVM address ${JSON.stringify(token.address)}`);
      } else if (seen.has(token.address)) {
        errors.push(`${loc}: duplicate address ${token.address}`);
      } else {
        seen.add(token.address);
      }
      if (typeof token.symbol !== 'string' || token.symbol.trim().length === 0) {
        errors.push(`${loc}: symbol must be a non-empty string`);
      }
      if ('decimal' in token) {
        errors.push(`${loc}: uses singular "decimal" instead of "decimals"`);
      }
      if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 255) {
        errors.push(`${loc}: decimals must be an integer in 0..255 (got ${JSON.stringify(token.decimals)})`);
      }
      if (token.tags !== undefined) {
        try {
          const normalized = normalizeTags(token.tags, `${loc}.tags`);
          if (normalized.length === 0 || JSON.stringify(normalized) !== JSON.stringify(token.tags)) {
            errors.push(`${loc}: tags must be nonempty, unique, and sorted`);
          }
        } catch (error) {
          errors.push(error.message);
        }
      }
    }
  }

  assert.deepEqual(errors, [], `tokenLists integrity errors:\n${errors.slice(0, 20).join('\n')}`);
});

test('feeOnTransferTokens/*.json entries satisfy schema, uniqueness, and decimals consistency with tokenLists', async () => {
  const fotDir = path.join(ROOT, 'feeOnTransferTokens');
  const tlDir = path.join(ROOT, 'tokenLists');
  const entries = (await fs.readdir(fotDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  assert.ok(entries.length > 0, 'feeOnTransferTokens/ must not be empty');
  const errors = [];

  for (const entry of entries) {
    if (!entry.isFile() || !POSITIVE_CHAIN_FILE.test(entry.name)) {
      errors.push(`feeOnTransferTokens/${entry.name}: unexpected entry (expected <positiveChainId>.json)`);
      continue;
    }
    const chainId = Number(entry.name.slice(0, -5));
    const tokens = JSON.parse(await fs.readFile(path.join(fotDir, entry.name), 'utf8'));
    if (!Array.isArray(tokens)) {
      errors.push(`feeOnTransferTokens/${entry.name}: root value must be an array`);
      continue;
    }

    const listedDecimals = new Map();
    try {
      const listed = JSON.parse(await fs.readFile(path.join(tlDir, entry.name), 'utf8'));
      if (Array.isArray(listed)) {
        for (const item of listed) {
          if (item && typeof item.address === 'string') {
            listedDecimals.set(item.address.toLowerCase(), item.decimals);
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const seen = new Set();
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      const loc = `feeOnTransferTokens/${entry.name}[${i}]`;
      if (!isPlainObject(token)) {
        errors.push(`${loc}: entry must be a JSON object`);
        continue;
      }
      if (token.chainId !== chainId) {
        errors.push(`${loc}: chainId ${JSON.stringify(token.chainId)} does not match ${chainId}`);
      }
      if (typeof token.address !== 'string' || !LOWERCASE_ADDRESS.test(token.address)) {
        errors.push(`${loc}: invalid lowercase EVM address ${JSON.stringify(token.address)}`);
      } else if (seen.has(token.address)) {
        errors.push(`${loc}: duplicate address ${token.address}`);
      } else {
        seen.add(token.address);
      }
      if (typeof token.symbol !== 'string' || token.symbol.trim().length === 0) {
        errors.push(`${loc}: symbol must be a non-empty string`);
      }
      if ('decimal' in token) {
        errors.push(`${loc}: uses singular "decimal" instead of "decimals"`);
      }
      if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 255) {
        errors.push(`${loc}: decimals must be an integer in 0..255 (got ${JSON.stringify(token.decimals)})`);
      } else if (typeof token.address === 'string' && listedDecimals.has(token.address)) {
        const expected = listedDecimals.get(token.address);
        if (expected !== token.decimals) {
          errors.push(`${loc}: decimals ${token.decimals} disagrees with tokenLists/${entry.name} (${expected}) for ${token.address}`);
        }
      }
      if (token.feeBps !== undefined && (typeof token.feeBps !== 'number' || !Number.isFinite(token.feeBps) || token.feeBps <= 0)) {
        errors.push(`${loc}: feeBps must be a finite positive number (got ${JSON.stringify(token.feeBps)})`);
      }
      if (token.evidence !== undefined && !isPlainObject(token.evidence)) {
        errors.push(`${loc}: evidence must be an object`);
      }
      if (token.note !== undefined && (typeof token.note !== 'string' || token.note.trim().length === 0)) {
        errors.push(`${loc}: note must be a non-empty string`);
      }
    }
  }

  assert.deepEqual(errors, [], `feeOnTransferTokens integrity errors:\n${errors.slice(0, 20).join('\n')}`);
});

test('logos/<chainId>/<address>.png files have lowercase addresses and valid 128x128 PNG headers', async () => {
  const logosDir = path.join(ROOT, 'logos');
  const chainDirs = (await fs.readdir(logosDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  assert.ok(chainDirs.length > 0, 'logos/ must not be empty');
  const errors = [];
  const files = [];

  for (const dirEntry of chainDirs) {
    if (!dirEntry.isDirectory() || !POSITIVE_CHAIN_DIR.test(dirEntry.name)) {
      errors.push(`logos/${dirEntry.name}: expected numeric chainId directory`);
      continue;
    }
    const chainPath = path.join(logosDir, dirEntry.name);
    for (const fileEntry of await fs.readdir(chainPath, { withFileTypes: true })) {
      const rel = `logos/${dirEntry.name}/${fileEntry.name}`;
      if (!fileEntry.isFile() || !/^0x[0-9a-f]{40}\.png$/.test(fileEntry.name)) {
        errors.push(`${rel}: expected lowercase <address>.png file`);
        continue;
      }
      files.push({ rel, fullPath: path.join(chainPath, fileEntry.name) });
    }
  }

  let next = 0;
  const checkOne = async ({ rel, fullPath }) => {
    const buf = Buffer.alloc(24);
    const fh = await fs.open(fullPath, 'r');
    try {
      const { bytesRead } = await fh.read(buf, 0, 24, 0);
      if (bytesRead < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE) || buf.toString('ascii', 12, 16) !== 'IHDR') {
        errors.push(`${rel}: not a valid PNG file`);
        return;
      }
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width !== 128 || height !== 128) {
        errors.push(`${rel}: expected 128x128 PNG, got ${width}x${height}`);
      }
    } finally {
      await fh.close();
    }
  };
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (next < files.length) {
      await checkOne(files[next++]);
    }
  }));

  errors.sort();
  assert.deepEqual(errors, [], `logos integrity errors:\n${errors.slice(0, 20).join('\n')}`);
});

test('validate-token-tags rejects non-object token entries cleanly', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vfat-validate-tags-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, '1.json'), JSON.stringify([null]));
  await assert.rejects(
    execFileAsync(process.execPath, [VALIDATOR_PATH, dir]),
    /1\.json\[0\]: token entry must be an object/,
  );
});
