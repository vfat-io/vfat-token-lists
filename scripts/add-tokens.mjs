import fs from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { normalizeTags } from './token-tags.mjs';

const LOGO_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'];
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_LOGO_BYTES = 20 * 1024 * 1024;
const BOOLEAN_FLAGS = new Set(['help', 'force-logo', 'logos-only', 'allow-missing-logo', 'dry-run']);
const VALUE_FLAGS = new Set(['input', 'token-lists-dir', 'logos-dir', 'size', 'format']);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) {
      throw new Error(`unexpected argument: ${raw}`);
    }

    const arg = raw.slice(2);
    const eqIndex = arg.indexOf('=');
    const key = eqIndex === -1 ? arg : arg.slice(0, eqIndex);

    if (BOOLEAN_FLAGS.has(key)) {
      if (eqIndex !== -1) {
        throw new Error(`--${key} does not take a value`);
      }
      out[key] = true;
      continue;
    }

    if (!VALUE_FLAGS.has(key)) {
      throw new Error(`unknown option: --${key}`);
    }

    if (eqIndex !== -1) {
      const value = arg.slice(eqIndex + 1);
      if (!value) {
        throw new Error(`--${key} requires a value`);
      }
      out[key] = value;
      continue;
    }

    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      throw new Error(`--${key} requires a value`);
    }

    out[key] = next;
    i += 1;
  }
  return out;
}

function printUsage() {
  console.log('Usage: node scripts/add-tokens.mjs --input tokens.json [options]');
  console.log('');
  console.log('Options:');
  console.log('  --input tokens.json');
  console.log('  --token-lists-dir tokenLists');
  console.log('  --logos-dir logos');
  console.log('  --size 128');
  console.log('  --format png');
  console.log('  --force-logo');
  console.log('  --logos-only');
  console.log('  --allow-missing-logo');
  console.log('  --dry-run');
}

function normalizeChainId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isSafeInteger(num) && num > 0 ? num : null;
    }
  }
  return null;
}

function normalizeAddress(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(normalized) ? normalized : null;
}

function normalizeDecimals(value) {
  return Number.isInteger(value) && value >= 0 && value <= 255 ? value : null;
}

function isInsideDir(filePath, dirPath) {
  const rel = path.relative(path.resolve(dirPath), path.resolve(filePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function readJsonFile(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

async function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    await fs.writeFile(tmpPath, content);
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeJsonFile(filePath, data) {
  await writeFileAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
}

function requestBuffer(url, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      reject(new Error(`too many redirects for ${url}`));
      return;
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error(`invalid URL: ${url}`));
      return;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error(`unsupported URL protocol (${parsed.protocol}) for ${url}`));
      return;
    }

    let settled = false;
    let timer;
    const finish = (fn, value) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn(value);
      }
    };

    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.request(
      parsed,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'vfat-token-lists/1.0',
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          clearTimeout(timer);
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsed).toString();
          } catch {
            finish(reject, new Error(`invalid redirect location for ${url}`));
            return;
          }
          requestBuffer(nextUrl, redirectCount + 1).then(
            (buf) => finish(resolve, buf),
            (err) => finish(reject, err),
          );
          return;
        }

        if (status !== 200) {
          res.resume();
          finish(reject, new Error(`request failed (${status}) for ${url}`));
          return;
        }

        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_LOGO_BYTES) {
            req.destroy();
            res.destroy();
            finish(reject, new Error(`response exceeded ${MAX_LOGO_BYTES} bytes for ${url}`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => finish(reject, error));
        res.on('aborted', () => finish(reject, new Error(`response aborted for ${url}`)));
        res.on('end', () => finish(resolve, Buffer.concat(chunks)));
      },
    );

    timer = setTimeout(() => {
      req.destroy(new Error(`request timed out after ${REQUEST_TIMEOUT_MS}ms for ${url}`));
    }, REQUEST_TIMEOUT_MS);
    req.on('error', (error) => finish(reject, error));
    req.end();
  });
}

function resolveLocalLogoPath(logoURI, baseDir) {
  if (logoURI.startsWith('http://') || logoURI.startsWith('https://')) {
    return null;
  }

  if (logoURI.startsWith('file://')) {
    return fileURLToPath(logoURI);
  }

  return path.isAbsolute(logoURI) ? logoURI : path.resolve(baseDir, logoURI);
}

async function readLogoBuffer(logoURI, baseDir) {
  const localPath = resolveLocalLogoPath(logoURI, baseDir);
  if (localPath) {
    return { buffer: await fs.readFile(localPath), localPath };
  }
  return { buffer: await requestBuffer(logoURI), localPath: null };
}

async function writeLogo(buffer, targetDir, targetPath, size, format) {
  let pipeline = sharp(buffer, { failOn: 'none' }).resize(size, size, {
    fit: 'contain',
    background: { r: 0, g: 0, b: 0, alpha: 0 },
  });

  if (format === 'png') {
    pipeline = pipeline.png();
  } else if (format === 'webp') {
    pipeline = pipeline.webp();
  } else {
    pipeline = pipeline.jpeg({ quality: 92 });
  }

  const output = await pipeline.toBuffer();
  await fs.mkdir(targetDir, { recursive: true });
  await writeFileAtomic(targetPath, output);
}

function shouldRemoveSourceLogo(localPath, targetPath, logosDir) {
  if (!localPath) {
    return false;
  }

  const repoRoot = process.cwd();
  const resolvedLocal = path.resolve(localPath);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedLocal === resolvedTarget) {
    return false;
  }
  // Never delete existing committed logos stored under the logos directory.
  if (isInsideDir(resolvedLocal, logosDir)) {
    return false;
  }
  return isInsideDir(resolvedLocal, repoRoot);
}

async function removeSourceLogo(localPath) {
  try {
    await fs.unlink(localPath);
    console.log(`Removed source logo: ${localPath}`);
  } catch (error) {
    console.warn(`failed to remove source logo ${localPath}: ${error.message}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const inputPath = args.input;
  if (!inputPath) {
    printUsage();
    throw new Error('--input is required');
  }

  const tokenListsDir = args['token-lists-dir'] || 'tokenLists';
  const logosDir = args['logos-dir'] || 'logos';
  const sizeArg = args.size ?? '128';
  const size = normalizeChainId(sizeArg);
  const format = String(args.format || 'png').toLowerCase();
  const forceLogo = Boolean(args['force-logo']);
  const logosOnly = Boolean(args['logos-only']);
  const allowMissingLogo = Boolean(args['allow-missing-logo']);
  const dryRun = Boolean(args['dry-run']);

  if (!size) {
    throw new Error(`invalid --size: ${args.size}`);
  }
  const allowedFormats = new Set(LOGO_EXTENSIONS);
  if (!allowedFormats.has(format)) {
    throw new Error(`invalid --format: ${format}`);
  }

  const inputFilePath = path.resolve(inputPath);
  const inputDir = path.dirname(inputFilePath);

  const input = await readJsonFile(inputFilePath);
  if (!Array.isArray(input)) {
    throw new Error('input JSON must be an array');
  }

  const tokensByChain = new Map();
  const seen = new Set();

  for (let index = 0; index < input.length; index += 1) {
    const entry = input[index];
    const context = `input[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${context}: token entry must be an object`);
    }

    const chainId = normalizeChainId(entry.chainId);
    if (!chainId) {
      throw new Error(`${context}: chainId must be a positive integer`);
    }
    const address = normalizeAddress(entry.address);
    if (!address) {
      throw new Error(`${context}: invalid token address ${JSON.stringify(entry.address)}`);
    }
    const symbol = typeof entry.symbol === 'string' && entry.symbol.trim().length > 0 ? entry.symbol : null;
    if (!symbol) {
      throw new Error(`${context}: symbol must be a non-empty string`);
    }
    const decimals = normalizeDecimals(entry.decimals);
    if (decimals === null) {
      throw new Error(`${context}: decimals must be an integer in 0..255`);
    }
    const logoURI = typeof entry.logoURI === 'string' && entry.logoURI.trim().length > 0 ? entry.logoURI.trim() : null;
    if (!logoURI && !allowMissingLogo) {
      throw new Error(`${context}: logoURI is required unless --allow-missing-logo is set`);
    }
    const tags = entry.tags === undefined ? [] : normalizeTags(entry.tags, `input token ${chainId}:${address}.tags`);

    const key = `${chainId}:${address}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const list = tokensByChain.get(chainId) || [];
    list.push({ chainId, address, symbol, decimals, logoURI, tags });
    tokensByChain.set(chainId, list);
  }

  let added = 0;
  let logosWritten = 0;
  let logosSkipped = 0;
  let logosFailed = 0;
  const removableSources = new Set();
  const failedSources = new Set();

  for (const [chainId, tokens] of tokensByChain.entries()) {
    const tokenListPath = path.join(tokenListsDir, `${chainId}.json`);
    let existing = [];
    try {
      existing = await readJsonFile(tokenListPath);
      if (!Array.isArray(existing)) {
        throw new Error(`${tokenListPath}: token list must be an array`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }

    const existingByAddress = new Map();
    for (const item of existing) {
      if (item && typeof item.address === 'string') {
        existingByAddress.set(item.address.toLowerCase(), item);
      }
    }

    let chainChanged = false;

    for (const token of tokens) {
      const existingToken = existingByAddress.get(token.address);
      const extension = format === 'jpeg' ? 'jpg' : format;
      const targetDir = path.join(logosDir, String(token.chainId));
      const targetPath = path.join(targetDir, `${token.address}.${extension}`);
      let logoReady = false;

      if (!forceLogo) {
        try {
          await fs.access(targetPath);
          logosSkipped += 1;
          logoReady = true;
        } catch {
          // continue
        }
      }

      if (!logoReady && dryRun) {
        logosSkipped += 1;
        logoReady = true;
      }

      if (!logoReady && token.logoURI) {
        const localSource = resolveLocalLogoPath(token.logoURI, inputDir);
        try {
          const { buffer, localPath } = await readLogoBuffer(token.logoURI, inputDir);
          await writeLogo(buffer, targetDir, targetPath, size, format);
          logosWritten += 1;
          logoReady = true;

          if (shouldRemoveSourceLogo(localPath, targetPath, logosDir)) {
            removableSources.add(path.resolve(localPath));
          }
        } catch (error) {
          logosFailed += 1;
          if (localSource) {
            failedSources.add(path.resolve(localSource));
          }
          console.warn(`logo failed for ${token.address} on ${token.chainId}: ${error.message}`);
        }
      }

      if (logosOnly || existingToken || (!logoReady && !allowMissingLogo)) {
        continue;
      }

      const newToken = {
        chainId: token.chainId,
        address: token.address,
        symbol: token.symbol,
      };
      newToken.decimals = token.decimals;
      if (token.tags.length > 0) {
        newToken.tags = token.tags;
      }
      existing.push(newToken);
      existingByAddress.set(token.address, newToken);
      chainChanged = true;
      added += 1;
    }

    if (!dryRun && chainChanged) {
      await writeJsonFile(tokenListPath, existing);
    }
  }

  for (const localPath of removableSources) {
    if (!failedSources.has(localPath)) {
      await removeSourceLogo(localPath);
    }
  }

  console.log('Done');
  console.log(`Added: ${added}`);
  console.log(`Logos written: ${logosWritten}`);
  console.log(`Logos skipped: ${logosSkipped}`);
  console.log(`Logos failed: ${logosFailed}`);

  if (logosFailed > 0 && !allowMissingLogo) {
    throw new Error(`failed to add ${logosFailed} token logo(s)`);
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
