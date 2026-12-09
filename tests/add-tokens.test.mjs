import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL('../scripts/add-tokens.mjs', import.meta.url));

const SVG_LOGO = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#fff"/></svg>';

function makeToken(chainId, address, symbol, logoURI) {
  return {
    chainId,
    address,
    symbol,
    decimals: 18,
    logoURI,
  };
}

async function createFixture() {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vfat-token-lists-'));
  await fs.mkdir(path.join(rootDir, 'tokenLists'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'logos', '1'), { recursive: true });
  return rootDir;
}

async function writeTokenList(rootDir, chainId, tokens) {
  const filePath = path.join(rootDir, 'tokenLists', `${chainId}.json`);
  await fs.writeFile(filePath, JSON.stringify(tokens, null, 2) + '\n');
}

async function readTokenList(rootDir, chainId) {
  const filePath = path.join(rootDir, 'tokenLists', `${chainId}.json`);
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

async function writeInput(rootDir, tokens) {
  const filePath = path.join(rootDir, 'tokens.json');
  await fs.writeFile(filePath, JSON.stringify(tokens, null, 2) + '\n');
  return filePath;
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    return false;
  }
}

test('adds token only after writing its logo', async (t) => {
  const rootDir = await createFixture();
  const address = '0x1111111111111111111111111111111111111111';

  t.after(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  await writeTokenList(rootDir, 1, []);
  const sourceLogoPath = path.join(rootDir, 'source.svg');
  await fs.writeFile(sourceLogoPath, SVG_LOGO);
  const inputPath = await writeInput(rootDir, [makeToken(1, address, 'AAA', sourceLogoPath)]);

  const { stdout } = await execFileAsync(process.execPath, [scriptPath, '--input', inputPath], { cwd: rootDir });

  assert.match(stdout, /Added: 1/);
  assert.match(stdout, /Logos written: 1/);
  assert.deepEqual(await readTokenList(rootDir, 1), [
    {
      chainId: 1,
      address,
      symbol: 'AAA',
      decimals: 18,
    },
  ]);
  assert.equal(await pathExists(path.join(rootDir, 'logos', '1', `${address}.png`)), true);
});

test('preserves validated tags when adding a token', async (t) => {
  const rootDir = await createFixture();
  const address = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  await writeTokenList(rootDir, 1, []);
  await fs.writeFile(path.join(rootDir, 'logos', '1', `${address}.png`), 'existing');
  const input = { ...makeToken(1, address, 'TEST', 'unused.png'), tags: ['stock', 'bluechip', 'stock'] };
  const inputPath = await writeInput(rootDir, [input]);
  await execFileAsync(process.execPath, [scriptPath, '--input', inputPath], { cwd: rootDir });
  assert.deepEqual(await readTokenList(rootDir, 1), [{
    chainId: 1, address, symbol: 'TEST', decimals: 18, tags: ['bluechip', 'stock'],
  }]);
});

test('rejects invalid optional tags anywhere in a batch before changing token lists or logos', async (t) => {
  const rootDir = await createFixture();
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const firstAddress = '0x1111111111111111111111111111111111111111';
  const secondAddress = '0x2222222222222222222222222222222222222222';
  await writeTokenList(rootDir, 1, []);
  const listPath = path.join(rootDir, 'tokenLists', '1.json');
  const originalList = await fs.readFile(listPath, 'utf8');
  const sourceLogoPath = path.join(rootDir, 'source.svg');
  await fs.writeFile(sourceLogoPath, SVG_LOGO);
  for (const tags of [null, 'stock', ['unknown'], [42], ['__proto__']]) {
    const inputPath = await writeInput(rootDir, [
      { ...makeToken(1, firstAddress, 'FIRST', sourceLogoPath), tags: ['stablecoin'] },
      { ...makeToken(1, secondAddress, 'SECOND', sourceLogoPath), tags },
    ]);
    await assert.rejects(execFileAsync(process.execPath, [scriptPath, '--input', inputPath], { cwd: rootDir }), /must be an array|unknown tag/);
    assert.equal(await fs.readFile(listPath, 'utf8'), originalList);
    assert.deepEqual(await fs.readdir(path.join(rootDir, 'logos', '1')), []);
    assert.equal(await pathExists(sourceLogoPath), true);
  }
});

test('fails without adding token when logo cannot be resolved', async (t) => {
  const rootDir = await createFixture();
  const address = '0x2222222222222222222222222222222222222222';

  t.after(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  await writeTokenList(rootDir, 1, []);
  const missingLogoPath = path.join(rootDir, 'missing.png');
  const inputPath = await writeInput(rootDir, [makeToken(1, address, 'BBB', missingLogoPath)]);

  await assert.rejects(
    execFileAsync(process.execPath, [scriptPath, '--input', inputPath], { cwd: rootDir }),
    (error) => {
      assert.match(error.stderr, /logo failed/);
      assert.match(error.stderr, /failed to add 1 token logo/);
      return true;
    }
  );

  assert.deepEqual(await readTokenList(rootDir, 1), []);
  assert.equal(await pathExists(path.join(rootDir, 'logos', '1', `${address}.png`)), false);
});

test('adds token when the target logo already exists', async (t) => {
  const rootDir = await createFixture();
  const address = '0x3333333333333333333333333333333333333333';

  t.after(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  await writeTokenList(rootDir, 1, []);
  await fs.writeFile(path.join(rootDir, 'logos', '1', `${address}.png`), 'existing');
  const inputPath = await writeInput(rootDir, [makeToken(1, address, 'CCC', path.join(rootDir, 'missing.png'))]);

  const { stdout } = await execFileAsync(process.execPath, [scriptPath, '--input', inputPath], { cwd: rootDir });

  assert.match(stdout, /Added: 1/);
  assert.match(stdout, /Logos skipped: 1/);
  assert.deepEqual(await readTokenList(rootDir, 1), [
    {
      chainId: 1,
      address,
      symbol: 'CCC',
      decimals: 18,
    },
  ]);
});

test('repairs logos of listed tokens without changing their metadata', async (t) => {
  const cases = [
    { name: 'fills a missing logo' },
    { name: 'preserves an existing logo by default', existingLogo: true, invalidSource: true },
    { name: 'replaces an existing logo when forced', existingLogo: true, force: true },
    { name: 'preserves an existing logo when replacement fails', existingLogo: true, force: true, invalidSource: true },
    { name: 'reports a failed backfill', invalidSource: true },
    { name: 'does not backfill during a dry run', dryRun: true },
    { name: 'does not replace during a dry run', existingLogo: true, force: true, dryRun: true },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const rootDir = await createFixture();
      t.after(() => fs.rm(rootDir, { recursive: true, force: true }));

      const address = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
      const tokenListPath = path.join(rootDir, 'tokenLists', '1.json');
      const originalList = JSON.stringify([
        { chainId: 1, address: address.toUpperCase(), symbol: 'ORIGINAL', decimals: 6 },
      ]);
      await fs.writeFile(tokenListPath, originalList);

      const targetPath = path.join(rootDir, 'logos', '1', `${address}.png`);
      const originalLogo = await sharp({
        create: { width: 128, height: 128, channels: 4, background: '#000' },
      }).png().toBuffer();
      if (scenario.existingLogo) {
        await fs.writeFile(targetPath, originalLogo);
      }

      const sourcePath = path.join(rootDir, 'source.svg');
      await fs.writeFile(sourcePath, scenario.invalidSource ? 'invalid image' : SVG_LOGO);
      const inputPath = await writeInput(rootDir, [makeToken(1, address, 'CHANGED', sourcePath)]);
      const args = [scriptPath, '--input', inputPath];
      if (scenario.force) args.push('--force-logo');
      if (scenario.dryRun) args.push('--dry-run');

      const shouldWrite = (!scenario.existingLogo || scenario.force) && !scenario.dryRun;
      const shouldFail = shouldWrite && scenario.invalidSource;
      if (shouldFail) {
        await assert.rejects(execFileAsync(process.execPath, args, { cwd: rootDir }), (error) => {
          assert.match(error.stderr, /logo failed/);
          assert.match(error.stdout, /Added: 0/);
          assert.match(error.stdout, /Logos failed: 1/);
          return true;
        });
      } else {
        const { stdout } = await execFileAsync(process.execPath, args, { cwd: rootDir });
        assert.match(stdout, /Added: 0/);
        assert.match(stdout, new RegExp(`Logos written: ${shouldWrite ? 1 : 0}`));
      }

      assert.equal(await fs.readFile(tokenListPath, 'utf8'), originalList);
      if (shouldWrite && !shouldFail) {
        const { data, info } = await sharp(targetPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        assert.equal(info.width, 128);
        assert.equal(info.height, 128);
        assert.equal(data.every((value) => value === 255), true);
      } else if (scenario.existingLogo) {
        assert.deepEqual(await fs.readFile(targetPath), originalLogo);
      } else {
        assert.equal(await pathExists(targetPath), false);
      }
      if (!shouldWrite || shouldFail) {
        assert.equal(await pathExists(sourcePath), true);
      }
    });
  }
});

test('logos-only writes an unlisted native logo without adding whitelist entries', async (t) => {
  const rootDir = await createFixture();
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const address = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  await writeTokenList(rootDir, 1, []);
  const sourcePath = path.join(rootDir, 'source.svg');
  await fs.writeFile(sourcePath, SVG_LOGO);
  const inputPath = await writeInput(rootDir, [makeToken(1, address, 'ETH', sourcePath)]);
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, '--input', inputPath, '--logos-only'], { cwd: rootDir });
  assert.match(stdout, /Added: 0/);
  assert.match(stdout, /Logos written: 1/);
  assert.deepEqual(await readTokenList(rootDir, 1), []);
  const metadata = await sharp(path.join(rootDir, 'logos', '1', `${address}.png`)).metadata();
  assert.equal(metadata.width, 128);
  assert.equal(metadata.height, 128);
});

test('rejects unknown CLI flags and invalid token entries before mutating files', async (t) => {
  const rootDir = await createFixture();
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const address = '0x1111111111111111111111111111111111111111';
  await writeTokenList(rootDir, 1, []);
  const sourcePath = path.join(rootDir, 'source.svg');
  await fs.writeFile(sourcePath, SVG_LOGO);

  const validInput = await writeInput(rootDir, [makeToken(1, address, 'AAA', sourcePath)]);
  await assert.rejects(
    execFileAsync(process.execPath, [scriptPath, '--input', validInput, '--dryrun'], { cwd: rootDir }),
    /unknown option: --dryrun/,
  );
  assert.deepEqual(await readTokenList(rootDir, 1), []);
  assert.equal(await pathExists(sourcePath), true);

  const badEntries = [
    { ...makeToken(0, address, 'AAA', sourcePath), expected: /chainId must be a positive integer/ },
    { ...makeToken(1.5, address, 'AAA', sourcePath), expected: /chainId must be a positive integer/ },
    { ...makeToken(1, '../evil', 'AAA', sourcePath), expected: /invalid token address/ },
    { ...makeToken(1, address, '   ', sourcePath), expected: /symbol must be a non-empty string/ },
    { ...makeToken(1, address, 'AAA', sourcePath), decimals: -1, expected: /decimals must be an integer/ },
    { ...makeToken(1, address, 'AAA', sourcePath), decimals: 18.5, expected: /decimals must be an integer/ },
    { ...makeToken(1, address, 'AAA', sourcePath), decimals: 256, expected: /decimals must be an integer/ },
    { chainId: 1, address, symbol: 'AAA', decimals: 18, expected: /logoURI is required/ },
  ];
  for (const { expected, ...entry } of badEntries) {
    const inputPath = await writeInput(rootDir, [makeToken(1, '0x2222222222222222222222222222222222222222', 'GOOD', sourcePath), entry]);
    await assert.rejects(execFileAsync(process.execPath, [scriptPath, '--input', inputPath], { cwd: rootDir }), expected);
    assert.deepEqual(await readTokenList(rootDir, 1), []);
    assert.equal(await pathExists(sourcePath), true);
  }
});

test('supports --allow-missing-logo when logoURI is omitted', async (t) => {
  const rootDir = await createFixture();
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const address = '0x4444444444444444444444444444444444444444';
  await writeTokenList(rootDir, 1, []);
  const inputPath = await writeInput(rootDir, [{ chainId: 1, address, symbol: 'NOLOGO', decimals: 6 }]);
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, '--input', inputPath, '--allow-missing-logo'], { cwd: rootDir });
  assert.match(stdout, /Added: 1/);
  assert.deepEqual(await readTokenList(rootDir, 1), [{ chainId: 1, address, symbol: 'NOLOGO', decimals: 6 }]);
});

test('handles shared local staging logos across chains and never deletes existing logos under logosDir', async (t) => {
  const rootDir = await createFixture();
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const addr1 = '0x1111111111111111111111111111111111111111';
  const addr2 = '0x2222222222222222222222222222222222222222';
  await writeTokenList(rootDir, 1, []);
  await writeTokenList(rootDir, 10, []);

  // Case 1: shared staging file in repo root is used for both chains, then cleaned up once after batch.
  const stagingPath = path.join(rootDir, 'shared.svg');
  await fs.writeFile(stagingPath, SVG_LOGO);
  const inputPath = await writeInput(rootDir, [
    makeToken(1, addr1, 'SHARED', stagingPath),
    makeToken(10, addr1, 'SHARED', stagingPath),
  ]);
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, '--input', inputPath], { cwd: rootDir });
  assert.match(stdout, /Added: 2/);
  assert.match(stdout, /Logos written: 2/);
  assert.equal(await pathExists(path.join(rootDir, 'logos', '1', `${addr1}.png`)), true);
  assert.equal(await pathExists(path.join(rootDir, 'logos', '10', `${addr1}.png`)), true);
  assert.equal(await pathExists(stagingPath), false);

  // Case 2: referencing an existing committed logo inside logos/ copies it without deleting the original.
  const existingLogoPath = path.join(rootDir, 'logos', '1', `${addr1}.png`);
  const copyInputPath = await writeInput(rootDir, [makeToken(10, addr2, 'REUSED', existingLogoPath)]);
  await execFileAsync(process.execPath, [scriptPath, '--input', copyInputPath], { cwd: rootDir });
  assert.equal(await pathExists(existingLogoPath), true, 'must never delete existing logo inside logosDir');
  assert.equal(await pathExists(path.join(rootDir, 'logos', '10', `${addr2}.png`)), true);
});

test('fails without clobbering when an existing token list JSON is not an array', async (t) => {
  const rootDir = await createFixture();
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const listPath = path.join(rootDir, 'tokenLists', '1.json');
  await fs.writeFile(listPath, '{"corrupt":true}\n');
  const sourcePath = path.join(rootDir, 'source.svg');
  await fs.writeFile(sourcePath, SVG_LOGO);
  const inputPath = await writeInput(rootDir, [makeToken(1, '0x1111111111111111111111111111111111111111', 'AAA', sourcePath)]);
  await assert.rejects(execFileAsync(process.execPath, [scriptPath, '--input', inputPath], { cwd: rootDir }), /token list must be an array/);
  assert.equal(await fs.readFile(listPath, 'utf8'), '{"corrupt":true}\n');
});

test('rejects HTTP redirects to non-http(s) protocols cleanly', async (t) => {
  const rootDir = await createFixture();
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  await writeTokenList(rootDir, 1, []);
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'file:///etc/passwd' });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const inputPath = await writeInput(rootDir, [
    makeToken(1, '0x1111111111111111111111111111111111111111', 'AAA', `http://127.0.0.1:${port}/logo.png`),
  ]);
  await assert.rejects(
    execFileAsync(process.execPath, [scriptPath, '--input', inputPath], { cwd: rootDir }),
    /unsupported URL protocol/,
  );
  assert.deepEqual(await readTokenList(rootDir, 1), []);
});

test('handles malformed file:// logoURI inside per-token error handling and honors --allow-missing-logo', async (t) => {
  const rootDir = await createFixture();
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const badAddr = '0x1111111111111111111111111111111111111111';
  const goodAddr = '0x2222222222222222222222222222222222222222';
  const sourcePath = path.join(rootDir, 'good.svg');
  await fs.writeFile(sourcePath, SVG_LOGO);
  const inputPath = await writeInput(rootDir, [
    makeToken(1, badAddr, 'BADURL', 'file:///tmp/logo%2Fname.png'),
    makeToken(1, goodAddr, 'GOOD', sourcePath),
  ]);

  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [scriptPath, '--input', inputPath, '--allow-missing-logo'],
    { cwd: rootDir },
  );
  assert.match(stderr, /logo failed for 0x1111/);
  assert.match(stdout, /Added: 2/);
  assert.match(stdout, /Logos written: 1/);
  assert.match(stdout, /Logos failed: 1/);
  assert.deepEqual(await readTokenList(rootDir, 1), [
    { chainId: 1, address: badAddr, symbol: 'BADURL', decimals: 18 },
    { chainId: 1, address: goodAddr, symbol: 'GOOD', decimals: 18 },
  ]);
  assert.equal(await pathExists(path.join(rootDir, 'logos', '1', `${goodAddr}.png`)), true);
});
