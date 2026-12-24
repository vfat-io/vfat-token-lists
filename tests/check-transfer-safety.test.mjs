import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import solc from 'solc';
import {
  DEFAULTS,
  RpcError,
  addedTokens,
  checkToken,
  createRpc,
  describeRevert,
  classifyRoundTrip,
  main,
  discoverPairs,
  feeBps,
  minMeasurableAmount,
  pairProbeAmount,
  recentParticipants,
  rpcUrlsFromEnv,
  supportsStateOverride,
} from '../scripts/check-transfer-safety.mjs';
import { AAVE_V3_POOLS } from '../scripts/transfer-probe/aave.mjs';
import { FROZEN_GETTERS, loadIssuerFreezes, parseIssuerFreezes } from '../scripts/transfer-probe/issuer-freezes.mjs';
import { PAIR_CODE_ADDRESS, PROBE_RECIPIENT, SELECTORS, TRANSFER_TOPIC } from '../scripts/transfer-probe/probe-contract.mjs';

const execFileAsync = promisify(execFile);

const TOKEN = '0x00000000000000000000000000000000000000aa';
const POOL = '0x00000000000000000000000000000000000000b1';
const USER = '0x00000000000000000000000000000000000000c2';

function word(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function topic(address) {
  return `0x${address.slice(2).padStart(64, '0')}`;
}

// A fake JSON-RPC node. `roundTrip(holder, amount)` decides what the probe does at each holder:
// return the balance deltas, or throw an RpcError to simulate a revert.
// `pairs` maps a factory lookup's calldata prefix (selector + token + quote) to the pair it returns.
// `fail(method, data)` returning true makes that request fail like a rate-limited endpoint.
function fakeRpc({ balances, roundTrip, overrides = true, logs, read, pairs = {}, oneWay, fail } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (fail?.(method, params[0]?.data)) {
      throw new RpcError(`${method}: HTTP 429`, { transport: true });
    }
    if (method === 'eth_blockNumber') {
      return '0x1000';
    }
    if (method === 'eth_getCode') {
      return '0x6000';
    }
    if (method === 'eth_getLogs') {
      return (
        logs ?? [
          { topics: [TRANSFER_TOPIC, topic(POOL), topic(USER)] },
          { topics: [TRANSFER_TOPIC, topic(USER), topic(POOL)] },
        ]
      );
    }
    if (method === 'eth_call') {
      const [{ to, data }] = params;
      if (data.startsWith(SELECTORS.magicThrough)) {
        if (!overrides) {
          return '0x';
        }
        return `0x${word(0x5afe70be)}`;
      }
      if (data.startsWith('0xe6a43905') || data.startsWith('0x79bc57d5')) {
        const pair = Object.entries(pairs).find(([prefix]) => data.startsWith(prefix))?.[1];
        return `0x${word(pair ?? 0n)}`;
      }
      if (data.startsWith(SELECTORS.balanceOf)) {
        const holder = `0x${data.slice(-40)}`;
        return `0x${word(balances?.[holder] ?? 0n)}`;
      }
      if (data.startsWith(SELECTORS.probe) && oneWay) {
        return `0x${word(oneWay(to, BigInt(`0x${data.slice(-64)}`)))}`;
      }
      if (data.startsWith(SELECTORS.probeRoundTrip)) {
        const amount = BigInt(`0x${data.slice(-64)}`);
        const [received, returned, spent = amount, spentReturning = received] = roundTrip(to, amount);
        return `0x${word(received)}${word(returned)}${word(spent)}${word(spentReturning)}`;
      }
    }
    if (read) {
      return read(method, params);
    }
    if (method === 'eth_call' && params[0].data === '0xb16a19de') {
      return '0x'; // A regular ERC-20 without UNDERLYING_ASSET_ADDRESS().
    }
    throw new Error(`unexpected ${method}`);
  };
  rpc.calls = calls;
  return rpc;
}

function rpcWithResponse(rpc, matches, envelope, status = 200) {
  return createRpc('https://rpc.example', {
    async fetchImpl(_url, { body }) {
      const { id, method, params } = JSON.parse(body);
      if (matches(method, params)) {
        return { ok: status === 200, status, json: async () => ({ jsonrpc: '2.0', id, ...envelope }) };
      }
      let reply;
      try {
        reply = { result: await rpc(method, params) };
      } catch (error) {
        assert.ok(error instanceof RpcError && !error.transport, error.message);
        reply = { error: { code: error.code, message: error.message.replace(`${method}: `, ''), data: error.data } };
      }
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id, ...reply }) };
    },
  });
}

test('addedTokens returns only tokens missing from the base lists', () => {
  const base = { 8453: [{ chainId: 8453, address: '0xAA', symbol: 'A' }] };
  const head = {
    8453: [
      { chainId: 8453, address: '0xaa', symbol: 'A' },
      { chainId: 8453, address: '0xBB', symbol: 'B' },
    ],
    1: [{ chainId: 1, address: '0xaa', symbol: 'A' }],
  };
  assert.deepEqual(addedTokens(base, head), [
    { chainId: 1, address: '0xaa', symbol: 'A' },
    { chainId: 8453, address: '0xbb', symbol: 'B' },
  ]);
});

test('addedTokens falls back to the file chain id for entries without one', () => {
  const base = { 146: [{ address: '0xAA', symbol: 'A' }] };
  const head = { 146: [{ address: '0xaa', symbol: 'A' }, { address: '0xbb', symbol: 'B' }] };
  assert.deepEqual(addedTokens(base, head), [{ chainId: 146, address: '0xbb', symbol: 'B' }]);
});

test('classifyRoundTrip flags short deliveries in either direction', () => {
  const classify = (received, returned) => classifyRoundTrip(1000n, {
    received, returned, spent: 1000n, spentReturning: received,
  }, 10).status;
  assert.equal(classify(1000n, 1000n), 'safe');
  assert.equal(classify(999n, 999n), 'safe');
  assert.equal(classify(990n, 990n), 'restricted');
  assert.equal(classify(1000n, 0n), 'restricted');
});

test('sender debits respect the tolerance on each leg with exact integer rounding', () => {
  const classify = (amount, spent, spentReturning) => classifyRoundTrip(amount, {
    received: amount, returned: amount, spent, spentReturning,
  }, 10).status;
  assert.equal(classify(1000n, 1001n, 1001n), 'safe');
  assert.equal(classify(1000n, 1002n, 1000n), 'restricted');
  assert.equal(classify(1000n, 1000n, 1002n), 'restricted');
  assert.equal(classify(5n, 6n, 5n), 'restricted');
  assert.equal(classify(5n, 5n, 6n), 'restricted');
  const large = 2n ** 200n;
  assert.equal(classify(large, large + large / 1000n, large), 'safe');
  assert.equal(classify(large, large + large / 1000n + 1n, large), 'restricted');
});

test('checkToken passes a token that moves the full amount', async () => {
  const rpc = fakeRpc({
    balances: { [POOL]: 1000n, [USER]: 10n },
    roundTrip: (_holder, amount) => [amount, amount],
  });
  const result = await checkToken(rpc, { chainId: 8453, address: TOKEN });
  assert.equal(result.status, 'safe');
  assert.equal(result.probes[0].holder, POOL);
  assert.equal(result.probes[0].amount, 500n);
});

test('checkToken fails when a transfer from any probed holder reverts', async () => {
  // A capped token: small transfers pass, the pool-sized one reverts (VCNT TransferTooLarge).
  const rpc = fakeRpc({
    balances: { [POOL]: 1000n, [USER]: 10n },
    roundTrip: (_holder, amount) => {
      if (amount > 6n) {
        throw new RpcError('eth_call: execution reverted', { code: 3, data: '0x1b97a875' });
      }
      return [amount, amount];
    },
  });
  const result = await checkToken(rpc, { chainId: 8453, address: TOKEN });
  assert.equal(result.status, 'restricted');
  assert.match(result.reason, /0x1b97a875/);
});

test('checkToken fails a fee-on-transfer token', async () => {
  const rpc = fakeRpc({
    balances: { [POOL]: 1000n },
    roundTrip: (_holder, amount) => [(amount * 99n) / 100n, (amount * 98n) / 100n],
  });
  const result = await checkToken(rpc, { chainId: 8453, address: TOKEN });
  assert.equal(result.status, 'restricted');
});

test('checkToken probes a smaller taxed pool even when three larger wallets transfer normally', async () => {
  const whales = ['b2', 'b3', 'b4'].map((suffix) => `0x${suffix.padStart(40, '0')}`);
  const rpc = fakeRpc({
    balances: { [POOL]: 1000n, ...Object.fromEntries(whales.map((holder) => [holder, 10_000n])) },
    logs: [POOL, ...whales].map((holder) => ({ topics: [TRANSFER_TOPIC, topic(USER), topic(holder)] })),
    roundTrip: (holder, amount) => holder === POOL ? [(amount * 99n) / 100n, amount] : [amount, amount],
  });
  const result = await checkToken(rpc, { chainId: 8453, address: TOKEN });
  assert.equal(result.status, 'restricted');
  assert.equal(result.probes.find((probe) => probe.holder === POOL)?.status, 'restricted');
  assert.ok(whales.every((holder) => result.probes.find((probe) => probe.holder === holder)?.status === 'safe'));
});

test('holder probing stays bounded by the existing participant limit', async () => {
  const holders = Array.from({ length: DEFAULTS.maxBalanceReads + 10 }, (_, i) =>
    `0x${(0x1000 + i).toString(16).padStart(40, '0')}`,
  );
  const rpc = fakeRpc({
    balances: Object.fromEntries(holders.map((holder) => [holder, 1000n])),
    logs: holders.map((holder) => ({ topics: [TRANSFER_TOPIC, topic(holder), topic(holder)] })),
    roundTrip: (_holder, amount) => [amount, amount],
  });
  const result = await checkToken(rpc, { chainId: 8453, address: TOKEN });
  assert.equal(result.status, 'safe');
  assert.equal(result.probes.length, DEFAULTS.maxBalanceReads);
});

test('checkToken is inconclusive on transport errors and when no holder is found', async () => {
  const failing = fakeRpc({
    balances: { [POOL]: 1000n },
    roundTrip: () => {
      throw new RpcError('eth_call: HTTP 502', { transport: true });
    },
  });
  assert.equal((await checkToken(failing, { chainId: 8453, address: TOKEN })).status, 'inconclusive');

  const empty = fakeRpc({ logs: [], roundTrip: () => [0n, 0n] });
  assert.equal((await checkToken(empty, { chainId: 8453, address: TOKEN })).status, 'inconclusive');
});

const POLYGON_AAVE = { chainId: 137, address: TOKEN };
const AAVE_POOL = '0x794a61358d6845594f94dc1db02a252b5b4814ad';
const AAVE_INDEX = 1235125837814019991654501472n;

function aaveRpc({ registeredToken = TOKEN, chain = '0x89', recipientScaled = 0n, balances = { [POOL]: 6n }, roundTrip }) {
  return fakeRpc({
    balances,
    roundTrip,
    read(method, params) {
      if (method === 'eth_chainId') {
        return chain;
      }
      assert.equal(method, 'eth_call');
      const [{ to, data }, block] = params;
      assert.equal(block, '0x1000');
      if (to === TOKEN && data === '0xb16a19de') {
        return topic(USER);
      }
      if (to === AAVE_POOL && data === '0xcff027d9' + topic(USER).slice(2)) {
        return topic(registeredToken);
      }
      if (to === AAVE_POOL && data === '0xd15e0053' + topic(USER).slice(2)) {
        return `0x${word(AAVE_INDEX)}`;
      }
      if (to === TOKEN && data === '0x1da24f3e' + topic(POOL).slice(2)) {
        return `0x${word(5)}`;
      }
      if (to === TOKEN && data === '0x1da24f3e' + topic(PROBE_RECIPIENT).slice(2)) {
        return `0x${word(recipientScaled)}`;
      }
      throw new Error(`unexpected eth_call for ${to}: ${data}`);
    },
  });
}

test('verified Polygon aToken must match rounding on all four balance deltas', async () => {
  // This existing recipient balance exercises different scaled amounts on send and return.
  const expected = [4n, 5n, 4n, 5n];
  const run = (deltas) => checkToken(aaveRpc({ recipientScaled: 4n, roundTrip: () => deltas }), POLYGON_AAVE);
  const result = await run(expected);
  assert.equal(result.status, 'safe');
  assert.match(result.probes[0].reason, /Aave scaled-balance rounding/);

  for (let i = 0; i < expected.length; i += 1) {
    const changed = [...expected];
    changed[i] += 1n;
    assert.equal((await run(changed)).status, 'restricted');
  }
});

test('Polygon token cannot claim Aave rounding by exposing the same token methods', async () => {
  const rpc = aaveRpc({ registeredToken: USER, roundTrip: () => [3n, 4n, 4n, 3n] });
  const result = await checkToken(rpc, POLYGON_AAVE);
  assert.equal(result.status, 'restricted');
  assert.match(result.reason, /sender-paid transfer fee/);
});

function revert(data) {
  throw new RpcError('eth_call: execution reverted', { code: 3, data });
}

test('known Polygon Aave collateral errors require another successful sampled holder', async () => {
  const collateralErrors = ['0x6679996d', '0x5b263df7'];
  for (const error of collateralErrors) {
    const rpc = aaveRpc({
      balances: { [POOL]: 6n, [USER]: 4n },
      roundTrip: (holder, amount) => holder === POOL ? revert(error) : [amount, amount],
    });
    const result = await checkToken(rpc, POLYGON_AAVE);
    assert.equal(result.status, 'safe');
    assert.deepEqual(result.probes.map(({ status }) => status), ['collateral-limited', 'safe']);
  }
  const rpc = aaveRpc({ roundTrip: () => revert(collateralErrors[0]) });
  assert.equal((await checkToken(rpc, POLYGON_AAVE)).status, 'restricted');
});

test('collateral reverts retain normal failure for an unverified token, wrong chain or unknown error', async () => {
  const collateralRevert = () => revert('0x6679996d');
  const cases = [
    { registeredToken: USER, roundTrip: collateralRevert },
    { chain: '0x1', roundTrip: collateralRevert },
    { roundTrip: () => revert('0x6679996d00') },
  ];
  for (const options of cases) {
    const result = await checkToken(aaveRpc(options), POLYGON_AAVE);
    assert.equal(result.status, 'restricted');
    assert.equal(result.probes[0].status, 'restricted');
  }
});

test('supportsStateOverride requires the probe magic value', async () => {
  assert.equal(await supportsStateOverride(fakeRpc({ roundTrip: () => [0n, 0n] })), true);
  assert.equal(await supportsStateOverride(fakeRpc({ overrides: false, roundTrip: () => [0n, 0n] })), false);
});

test('rpcUrlsFromEnv merges the JSON map and per-chain variables', () => {
  assert.deepEqual(
    rpcUrlsFromEnv({ TRANSFER_PROBE_RPC_URLS: '{"8453":"https://a","1":""}', RPC_URL_56: 'https://b' }),
    { 8453: 'https://a', 56: 'https://b' },
  );
});

async function gitFixture(baseTokens, headTokens) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vfat-transfer-safety-'));
  const run = (args) => execFileAsync('git', args, { cwd: root });
  await run(['init', '-q']);
  await run(['config', 'user.email', 'test@example.com']);
  await run(['config', 'user.name', 'test']);
  await fs.mkdir(path.join(root, 'tokenLists'));
  const listPath = path.join(root, 'tokenLists', '8453.json');
  await fs.writeFile(listPath, JSON.stringify(baseTokens));
  await run(['add', '.']);
  await run(['commit', '-qm', 'base']);
  await fs.writeFile(listPath, JSON.stringify(headTokens));
  return root;
}

async function captureLog(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    return { code: await fn(), output: lines.join('\n') };
  } finally {
    console.log = original;
  }
}

test('main fails when an added token is restricted and ignores tokens already listed', async () => {
  const listed = { chainId: 8453, address: '0x00000000000000000000000000000000000000dd', symbol: 'OLD' };
  const added = { chainId: 8453, address: TOKEN, symbol: 'CAP' };
  const root = await gitFixture([listed], [listed, added]);
  const probed = [];
  const makeRpc = () => {
    const rpc = fakeRpc({
      balances: { [POOL]: 1000n },
      roundTrip: () => {
        throw new RpcError('eth_call: execution reverted', { code: 3, data: '0x1b97a875' });
      },
    });
    return async (method, params) => {
      if (method === 'eth_getLogs') {
        probed.push(params[0].address);
      }
      return rpc(method, params);
    };
  };
  const { code, output } = await captureLog(() =>
    main(['--base', 'HEAD'], { rootDir: root, env: { RPC_URL_8453: 'http://fake' }, makeRpc }),
  );
  assert.equal(code, 1);
  assert.match(output, /::error::CAP on chain 8453/);
  assert.deepEqual([...new Set(probed)], [TOKEN]);
});

test('main warns but passes when no RPC is configured for the chain', async () => {
  const root = await gitFixture([], [{ chainId: 8453, address: TOKEN, symbol: 'NEW' }]);
  const { code, output } = await captureLog(() => main(['--base', 'HEAD'], { rootDir: root, env: {} }));
  assert.equal(code, 0);
  assert.match(output, /::warning::Transfer safety not checked for NEW/);
});

// ---------- pair probing ----------

const QUOTE = '0x00000000000000000000000000000000000000e1';
const FACTORY = '0x00000000000000000000000000000000000000f1';
const PAIR = '0x00000000000000000000000000000000000000b9';
const SOURCES = { factories: [{ name: 'TestSwap', kind: 'v2', address: FACTORY }], quoteTokens: [QUOTE] };
const PAIR_LOOKUP = `0xe6a43905${TOKEN.slice(2).padStart(64, '0')}${QUOTE.slice(2).padStart(64, '0')}`;

function addressWordOf(address) {
  return `0x${address.slice(2).padStart(64, '0')}`;
}

test('feeBps reports the taken share in basis points', () => {
  assert.equal(feeBps(1000n, 1000n), 0);
  assert.equal(feeBps(1000n, 910n), 900);
  assert.equal(feeBps(3n, 2n), 3333.33);
  assert.equal(feeBps(0n, 0n), 0);
});

test('discoverPairs asks each factory for the pair against each quote token', async () => {
  const rpc = fakeRpc({ pairs: { [PAIR_LOOKUP]: BigInt(PAIR) } });
  assert.deepEqual(await discoverPairs(rpc, TOKEN, SOURCES, 'latest'), [{ address: PAIR, source: 'TestSwap' }]);
  const solidly = { factories: [{ name: 'Velo', kind: 'solidly', address: FACTORY }], quoteTokens: [QUOTE] };
  const lookups = [];
  const counting = async (method, params) => {
    lookups.push(params[0].data);
    return addressWordOf('0x0000000000000000000000000000000000000000');
  };
  assert.deepEqual(await discoverPairs(counting, TOKEN, solidly, 'latest'), []);
  assert.equal(lookups.length, 2, 'both stable and volatile pools are looked up');
  assert.ok(lookups.every((data) => data.startsWith('0x79bc57d5')));
});

test('a fee charged only on pair transfers is caught even when wallet transfers are clean', async () => {
  const probedAmounts = {};
  const rpc = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000_000n, [USER]: 5_000_000n },
    logs: [{ topics: [TRANSFER_TOPIC, topic(USER), topic(QUOTE)] }],
    roundTrip: (holder, amount) => {
      probedAmounts[holder] = amount;
      // 9% on the buy out of the pair and on the sell back into it, as floor(x * 9 / 100) like
      // the real token computes it; wallets move freely.
      if (holder !== PAIR) {
        return [amount, amount];
      }
      const received = amount - (amount * 9n) / 100n;
      return [received, received - (received * 9n) / 100n];
    },
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'restricted');
  assert.equal(result.feeBps, 900);
  assert.match(result.reason, /^TestSwap pair 0x0+b9: recipient received/);
  assert.equal(probedAmounts[PAIR], 1_000_000n, 'pairs are probed with 0.1% of their balance');
  assert.equal(probedAmounts[USER], 2_500_000n, 'wallets keep the 50% probe');
});

test('a token with no recent transfers is still probed through its pair', async () => {
  const rpc = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000n },
    logs: [],
    roundTrip: (holder, amount) => [amount, amount],
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'safe');
  assert.equal(result.probes[0].pool, 'TestSwap');
});

test('pairsOnly skips the log scan', async () => {
  const rpc = fakeRpc({ pairs: { [PAIR_LOOKUP]: BigInt(PAIR) }, balances: { [PAIR]: 1_000_000n }, roundTrip: (h, a) => [a, a] });
  await checkToken(rpc, { chainId: 56, address: TOKEN }, { ...DEFAULTS, pairsOnly: true }, SOURCES);
  assert.equal(rpc.calls.filter(({ method }) => method === 'eth_getLogs').length, 0);
});

test('main fails an added token that has no holder and no pair to probe', async () => {
  const listed = { chainId: 8453, address: '0x00000000000000000000000000000000000000dd', symbol: 'OLD' };
  const added = { chainId: 8453, address: TOKEN, symbol: 'GHOST' };
  const root = await gitFixture([listed], [listed, added]);
  const makeRpc = () => fakeRpc({ logs: [], roundTrip: (h, a) => [a, a] });
  const { code, output } = await captureLog(() =>
    main(['--base', 'HEAD'], { rootDir: root, env: { RPC_URL_8453: 'http://fake' }, makeRpc, pairSources: { 8453: SOURCES } }),
  );
  assert.equal(code, 1);
  assert.match(output, /::error::GHOST on chain 8453 .* could not be checked: no holder with a balance found in recent Transfer logs and no pair found/);
});

test('main --all audits every listed token and writes a report', async () => {
  const taxed = { chainId: 8453, address: TOKEN, symbol: 'TAX' };
  const clean = { chainId: 8453, address: '0x00000000000000000000000000000000000000dd', symbol: 'OK' };
  const root = await gitFixture([taxed, clean], [taxed, clean]);
  const reportPath = path.join(root, 'report.json');
  const makeRpc = () => fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000n },
    logs: [],
    roundTrip: (holder, amount) => {
      const received = amount - (amount * 5n) / 100n;
      return [received, received - (received * 5n) / 100n];
    },
  });
  const { code, output } = await captureLog(() =>
    main(['--chain-id', '8453', '--all', '--pairs-only', '--report', reportPath], {
      rootDir: root, env: { RPC_URL_8453: 'http://fake' }, makeRpc, pairSources: { 8453: SOURCES },
    }),
  );
  assert.equal(code, 1);
  assert.match(output, /::error::TAX on chain 8453 .*\(500 bps fee\)/);
  assert.match(output, /Audited 2 tokens: \{"inconclusive:no-holder":1,"restricted":1\}/);
  assert.match(output, /^progress 2 2$/m);
  const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
  assert.deepEqual(report.map(({ symbol, status, feeBps: fee }) => [symbol, status, fee]), [
    ['TAX', 'restricted', 500],
    ['OK', 'inconclusive', undefined],
  ]);
});

test('a pair whose sell leg reverts under the probe still reports the fee measured on the buy', async () => {
  const rpc = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000_000n },
    logs: [],
    roundTrip: () => {
      throw new RpcError('eth_call: execution reverted', { code: 3, data: '0x' });
    },
    oneWay: (holder, amount) => amount - (amount * 9n) / 100n,
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'restricted');
  assert.equal(result.feeBps, 900);
  assert.match(result.reason, /received 910000 of 1000000 out of the pair \(fee-on-transfer\); the round trip reverted/);
});

test('a wallet whose round trip reverts is not retried one way', async () => {
  const rpc = fakeRpc({
    balances: { [USER]: 1_000_000n },
    logs: [{ topics: [TRANSFER_TOPIC, topic(USER), topic(QUOTE)] }],
    roundTrip: () => {
      throw new RpcError('eth_call: execution reverted', { code: 3, data: '0x' });
    },
    oneWay: () => {
      throw new Error('one-way probe must not run for wallets');
    },
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'restricted');
  assert.match(result.reason, /^transfer reverted/);
  assert.equal(result.feeBps, undefined);
});

test('a pair whose round trip reverts but whose buy leg is clean is inconclusive, not restricted', async () => {
  const rpc = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000n },
    logs: [],
    roundTrip: () => {
      throw new RpcError('eth_call: execution reverted', { code: 3, data: '0x' });
    },
    oneWay: (holder, amount) => amount,
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'pair-unresolved');
  assert.match(result.reason, /sell back into the pair reverted.*received the full amount/);
});

const sellRevertsAtPair = (holder, amount) => {
  if (holder === PAIR) {
    throw new RpcError('eth_call: execution reverted', { code: 3, data: '0x' });
  }
  return [amount, amount];
};

test('a clean wallet probe does not clear a token whose sell into its pair reverts', async () => {
  const rpc = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000n, [USER]: 5_000_000n },
    logs: [{ topics: [TRANSFER_TOPIC, topic(USER), topic(QUOTE)] }],
    roundTrip: sellRevertsAtPair,
    oneWay: (holder, amount) => amount,
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.probes.find((probe) => probe.holder === USER).status, 'safe');
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'pair-unresolved');
});

test('main fails a listing whose pair sell could not be cleared', async () => {
  const listed = { chainId: 8453, address: '0x00000000000000000000000000000000000000dd', symbol: 'OLD' };
  const added = { chainId: 8453, address: TOKEN, symbol: 'NOSELL' };
  const root = await gitFixture([listed], [listed, added]);
  const makeRpc = () => fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000n, [USER]: 5_000_000n },
    logs: [{ topics: [TRANSFER_TOPIC, topic(USER), topic(QUOTE)] }],
    roundTrip: sellRevertsAtPair,
    oneWay: (holder, amount) => amount,
  });
  const { code, output } = await captureLog(() =>
    main(['--base', 'HEAD'], { rootDir: root, env: { RPC_URL_8453: 'http://fake' }, makeRpc, pairSources: { 8453: SOURCES } }),
  );
  assert.equal(code, 1);
  assert.match(output, /::error::NOSELL .* could not be checked: TestSwap pair .* sell back into the pair reverted/);
  assert.doesNotMatch(output, /NOSELL.*transfers work/);
});

test('a pair buy that reverts leaves the pair unresolved, and the probe forwards to the pair code', async () => {
  const reverting = () => {
    throw new RpcError('eth_call: execution reverted', { code: 3, data: '0x' });
  };
  const rpc = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) }, balances: { [PAIR]: 1_000_000_000n }, logs: [], roundTrip: reverting,
    read: (method, [{ data }]) => {
      if (method === 'eth_call' && data.startsWith(SELECTORS.probe)) reverting();
      throw new Error(`unexpected ${method}`);
    },
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'pair-unresolved');
  assert.match(result.reason, /transfer out of the pair reverted \(0x\); a swap may still work/);
  const probeCall = rpc.calls.find(({ method, params }) => method === 'eth_call' && params[0].data.startsWith(SELECTORS.probeRoundTrip));
  assert.equal(Object.values(probeCall.params[2][PAIR].stateDiff)[0], `0x${word(BigInt(PAIR_CODE_ADDRESS))}`);
  assert.equal(probeCall.params[2][PAIR_CODE_ADDRESS].code, '0x6000');
});


test('a failed factory lookup still probes the holders found in logs, but cannot clear the token', async () => {
  const rpc = fakeRpc({
    balances: { [USER]: 5_000_000n },
    logs: [{ topics: [TRANSFER_TOPIC, topic(USER), topic(QUOTE)] }],
    fail: (method, data) => method === 'eth_call' && data?.startsWith('0xe6a43905'),
    roundTrip: (holder, amount) => [amount, amount],
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.probes.find((probe) => probe.holder === USER)?.status, 'safe');
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'incomplete');
  assert.match(result.reason, /TestSwap pair lookup failed: eth_call: HTTP 429/);
});

test('a failed log scan still probes the pairs discovery found', async () => {
  const rpc = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000n },
    fail: (method) => method === 'eth_getLogs',
    roundTrip: (holder, amount) => {
      const received = amount - (amount * 9n) / 100n;
      return [received, received];
    },
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'restricted');
  assert.equal(result.feeBps, 900);
});

test('unreadable balances are incomplete coverage, not a missing holder', async () => {
  const rpc = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000n },
    logs: [],
    fail: (method, data) => method === 'eth_call' && data?.startsWith(SELECTORS.balanceOf),
    roundTrip: (holder, amount) => [amount, amount],
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'incomplete');
  assert.match(result.reason, /balance of 0x0+b9 could not be read/);
});

test('describeRevert decodes Error(string) and shortens other revert data', () => {
  const message = Buffer.from('HP: BUY_FAILED').toString('hex');
  const data = `0x08c379a0${word(32)}${word(14)}${message.padEnd(64, '0')}`;
  assert.equal(describeRevert(data), 'Error: HP: BUY_FAILED');
  assert.equal(describeRevert(`0x08c379a0${word(32)}`), `0x08c379a0${word(32)}`);
  assert.equal(describeRevert(`0xdeadbeef${word(1)}${word(2)}`).length, 74);
});

test('the reported fee comes from the pair probe that measured it, and dust pairs are not probed', async () => {
  const OTHER = '0x00000000000000000000000000000000000000ba';
  const DUST = '0x00000000000000000000000000000000000000bb';
  const QUOTE2 = '0x00000000000000000000000000000000000000e2';
  const QUOTE3 = '0x00000000000000000000000000000000000000e3';
  const lookup = (quote) => `0xe6a43905${TOKEN.slice(2).padStart(64, '0')}${quote.slice(2).padStart(64, '0')}`;
  const rpc = fakeRpc({
    pairs: { [lookup(QUOTE)]: BigInt(PAIR), [lookup(QUOTE2)]: BigInt(OTHER), [lookup(QUOTE3)]: BigInt(DUST) },
    // PAIR is the largest pair and reverts; OTHER takes 10%; DUST holds 2 wei.
    balances: { [PAIR]: 9_000_000_000n, [OTHER]: 2_000_000_000n, [DUST]: 2n },
    logs: [],
    roundTrip: (holder, amount) => {
      if (holder === PAIR) throw new RpcError('eth_call: execution reverted', { code: 3, data: '0x' });
      if (holder === DUST) return [1n, 0n];
      const received = amount - amount / 10n;
      return [received, received - received / 10n];
    },
    oneWay: (holder, amount) => (holder === PAIR ? amount - amount / 100n : amount),
  });
  const sources = { ...SOURCES, quoteTokens: [QUOTE, QUOTE2, QUOTE3] };
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, sources);
  assert.equal(result.status, 'restricted');
  assert.equal(result.feeBps, 1000);
  assert.equal(result.evidence.holder, OTHER);
  assert.equal(result.evidence.amount, 2_000_000n);
  assert.match(result.reason, new RegExp(`pair ${OTHER}: recipient received`));
  const dust = result.probes.find((probe) => probe.holder === DUST);
  assert.equal(dust.code, 'pair-too-small', 'a dust pair is recorded but not probed');
  assert.equal(dust.received, undefined);
});

test('pair probe sizing raises small probes toward the target, capped at 1% of the pair', () => {
  assert.equal(pairProbeAmount(10_000_000_000n, 10), 10_000_000n, '0.1% when that reaches the target');
  assert.equal(pairProbeAmount(500_000_000n, 10), 1_000_000n, 'raised to the target when 1% allows it');
  // A pair holding 1,093,074 units is probed with 1% of it, not 91%.
  assert.equal(pairProbeAmount(1_093_074n, 10), 10_930n);
  assert.equal(pairProbeAmount(900_000n, 10), 9_000n);
});

test('a small taxed pair is measured within 1% of its balance; a clean wallet does not clear it', async () => {
  const listed = { chainId: 8453, address: '0x00000000000000000000000000000000000000dd', symbol: 'OLD' };
  const added = { chainId: 8453, address: TOKEN, symbol: 'SMALL' };
  const root = await gitFixture([listed], [listed, added]);
  const makeRpc = () => fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 900_000n, [USER]: 5_000_000n },
    logs: [{ topics: [TRANSFER_TOPIC, topic(USER), topic(QUOTE)] }],
    roundTrip: (holder, amount) => (holder === PAIR ? [amount - amount / 10n, amount] : [amount, amount]),
  });
  const { code, output } = await captureLog(() =>
    main(['--base', 'HEAD'], { rootDir: root, env: { RPC_URL_8453: 'http://fake' }, makeRpc, pairSources: { 8453: SOURCES } }),
  );
  assert.equal(code, 1);
  assert.match(output, /::error::SMALL .* failed the transfer safety check \(1000 bps fee\): TestSwap pair .*: recipient received 8100 of 9000/);
  assert.doesNotMatch(output, /SMALL.*transfers work/);
});

test('every pair is judged on its own probe: a small taxed pair is caught next to a clean large one', async () => {
  const OTHER = '0x00000000000000000000000000000000000000ba';
  const QUOTE2 = '0x00000000000000000000000000000000000000e2';
  const lookup = (quote) => `0xe6a43905${TOKEN.slice(2).padStart(64, '0')}${quote.slice(2).padStart(64, '0')}`;
  const rpc = fakeRpc({
    pairs: { [lookup(QUOTE)]: BigInt(PAIR), [lookup(QUOTE2)]: BigInt(OTHER) },
    balances: { [PAIR]: 1_000_000_000n, [OTHER]: 900_000n },
    logs: [],
    roundTrip: (holder, amount) => (holder === OTHER ? [amount - amount / 10n, amount - amount / 10n] : [amount, amount]),
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, { ...SOURCES, quoteTokens: [QUOTE, QUOTE2] });
  assert.equal(result.status, 'restricted');
  assert.equal(result.evidence.holder, OTHER);
  assert.equal(result.evidence.amount, 9_000n);
  assert.equal(result.feeBps, 1000);
});

test('a pair too small to resolve the tolerance stays unresolved even next to a clean large pair', async () => {
  const OTHER = '0x00000000000000000000000000000000000000ba';
  const QUOTE2 = '0x00000000000000000000000000000000000000e2';
  const lookup = (quote) => `0xe6a43905${TOKEN.slice(2).padStart(64, '0')}${quote.slice(2).padStart(64, '0')}`;
  const rpc = fakeRpc({
    pairs: { [lookup(QUOTE)]: BigInt(PAIR), [lookup(QUOTE2)]: BigInt(OTHER) },
    balances: { [PAIR]: 1_000_000_000n, [OTHER]: 50_000n },
    logs: [],
    roundTrip: (holder, amount) => [amount, amount],
  });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, { ...SOURCES, quoteTokens: [QUOTE, QUOTE2] });
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'pair-unresolved');
  assert.match(result.reason, /below the 1000 needed to resolve the 10 bps tolerance/);
  assert.equal(minMeasurableAmount(10), 1000n);
  assert.equal(minMeasurableAmount(3), 3334n);
});


test('RPC failures on a balance read or a holder probe fail the listing as incomplete', async () => {
  const listed = { chainId: 8453, address: '0x00000000000000000000000000000000000000dd', symbol: 'OLD' };
  const added = { chainId: 8453, address: TOKEN, symbol: 'FLAKY' };
  const root = await gitFixture([listed], [listed, added]);
  const OTHER = '0x00000000000000000000000000000000000000ba';
  const makeRpc = () => fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000_000n, [OTHER]: 5_000_000n },
    logs: [{ topics: [TRANSFER_TOPIC, topic(OTHER), topic(QUOTE)] }],
    fail: (method, data) => method === 'eth_call' && (
      data === `${SELECTORS.balanceOf}${PAIR.slice(2).padStart(64, '0')}` || data?.startsWith(SELECTORS.probeRoundTrip)
    ),
    roundTrip: (holder, amount) => [amount, amount],
  });
  const { code, output } = await captureLog(() =>
    main(['--base', 'HEAD'], { rootDir: root, env: { RPC_URL_8453: 'http://fake' }, makeRpc, pairSources: { 8453: SOURCES } }),
  );
  assert.equal(code, 1);
  assert.match(output, /::error::FLAKY .* could not be checked: \d+ read\(s\) failed/);
});

test('an RPC failure on the initial block read fails the listing as incomplete', async () => {
  const rpc = fakeRpc({ fail: (method) => method === 'eth_blockNumber', roundTrip: (h, a) => [a, a] });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'incomplete');
});

test('a token whose only pairs are dust is not reported safe', async () => {
  const rpc = fakeRpc({ pairs: { [PAIR_LOOKUP]: BigInt(PAIR) }, balances: { [PAIR]: 99_999n }, logs: [], roundTrip: (h, a) => [a, a] });
  const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'pair-unresolved');
  assert.match(result.reason, /below the 1000 needed to resolve the 10 bps tolerance/);
});

const BASE_AAVE = { chainId: 8453, address: TOKEN };

function baseRoundingRpc() {
  const basePool = AAVE_V3_POOLS[8453][0];
  return fakeRpc({
    balances: { [POOL]: 6n },
    roundTrip: () => [4n, 5n, 4n, 5n],
    read(method, params) {
      if (method === 'eth_chainId') return '0x2105';
      const [{ to, data }] = params;
      if (to === TOKEN && data === '0xb16a19de') return topic(USER);
      if (to === basePool && data === '0xcff027d9' + topic(USER).slice(2)) return topic(TOKEN);
      if (to === basePool && data === '0xd15e0053' + topic(USER).slice(2)) return `0x${word(AAVE_INDEX)}`;
      if (to === TOKEN && data === '0x1da24f3e' + topic(POOL).slice(2)) return `0x${word(5)}`;
      if (to === TOKEN && data === '0x1da24f3e' + topic(PROBE_RECIPIENT).slice(2)) return `0x${word(4)}`;
      throw new Error(`unexpected ${method} for ${to}: ${data}`);
    },
  });
}

test('Aave V3 verification works across non-Polygon chains and multi-pool deployments', async () => {
  const baseResult = await checkToken(baseRoundingRpc(), BASE_AAVE);
  assert.equal(baseResult.status, 'safe');
  assert.match(baseResult.probes[0].reason, /Aave scaled-balance rounding/);

  // Ethereum Lido is the second configured pool on chain 1; collateral revert resolves against it.
  const ethCore = AAVE_V3_POOLS[1][0];
  const ethLido = AAVE_V3_POOLS[1][1];
  const ethRpc = fakeRpc({
    balances: { [POOL]: 6n, [USER]: 4n },
    roundTrip: (holder, amount) => (holder === POOL ? revert('0x5b263df7') : [amount, amount]),
    read(method, params) {
      if (method === 'eth_chainId') return '0x1';
      const [{ to, data }] = params;
      if (to === TOKEN && data === '0xb16a19de') return topic(USER);
      if (to === ethCore && data === '0xcff027d9' + topic(USER).slice(2)) revert('0x');
      if (to === ethLido && data === '0xcff027d9' + topic(USER).slice(2)) return topic(TOKEN);
      throw new Error(`unexpected ${method} for ${to}: ${data}`);
    },
  });
  const ethResult = await checkToken(ethRpc, { chainId: 1, address: TOKEN });
  assert.equal(ethResult.status, 'safe');
  assert.deepEqual(ethResult.probes.map(({ status }) => status), ['collateral-limited', 'safe']);
});

function callWithData(prefix) {
  return (method, params) => method === 'eth_call' && params[0].data.startsWith(prefix);
}

const AAVE_CONTRACT_READS = [
  ['UNDERLYING_ASSET_ADDRESS', callWithData('0xb16a19de')],
  ['getReserveAToken', callWithData('0xcff027d9')],
  ['getReserveNormalizedIncome', callWithData('0xd15e0053')],
  ['scaledBalanceOf(holder)', callWithData('0x1da24f3e' + topic(POOL).slice(2))],
  ['scaledBalanceOf(recipient)', callWithData('0x1da24f3e' + topic(PROBE_RECIPIENT).slice(2))],
];
const isChainIdRead = (method) => method === 'eth_chainId';

test('non-revert RPC failures at any Aave rounding read leave the token incomplete', async () => {
  const failures = [
    { code: -32005, message: 'rate limit exceeded' },
    { code: -32000, message: 'missing trie node' },
    { code: -32603, message: 'upstream server unavailable', data: '0x' },
    { code: -32603, message: 'Internal JSON-RPC error.', data: { originalError: { code: -32000, message: 'state unavailable' } } },
    { code: -32002, message: 'request timed out' },
  ];
  for (const [name, matches] of [...AAVE_CONTRACT_READS, ['eth_chainId', isChainIdRead]]) {
    for (const error of failures) {
      const rpc = rpcWithResponse(baseRoundingRpc(), matches, { error });
      const result = await checkToken(rpc, BASE_AAVE);
      assert.equal(result.status, 'inconclusive', `${name}: ${error.message}`);
      assert.equal(result.code, 'incomplete', name);
      assert.ok(result.reason.includes(error.message), `${name}: ${result.reason}`);
    }
    const rpc = rpcWithResponse(baseRoundingRpc(), matches, {}, 503);
    const result = await checkToken(rpc, BASE_AAVE);
    assert.equal(result.status, 'inconclusive', name);
    assert.equal(result.code, 'incomplete', name);
    assert.match(result.reason, /HTTP 503/);
  }
});

test('Aave contract reverts and missing optional return data fall back to the measured restriction', async () => {
  const responses = [
    { error: { code: 3, message: 'execution reverted', data: '0x' } },
    { error: { code: -32000, message: 'execution reverted: unknown selector', data: '0x1b97a875' } },
    { error: { code: -32603, message: 'VM Exception while processing transaction: revert' } },
    { error: { code: -32603, message: 'Internal JSON-RPC error.', data: { originalError: { code: 3, data: '0x1b97a875' } } } },
    { error: { code: -32015, message: 'VM execution error.', data: 'Reverted 0x' } },
    { result: '0x' },
  ];
  for (const [name, matches] of AAVE_CONTRACT_READS) {
    for (const response of responses) {
      const rpc = rpcWithResponse(baseRoundingRpc(), matches, response);
      const result = await checkToken(rpc, BASE_AAVE);
      assert.equal(result.status, 'restricted', `${name}: ${JSON.stringify(response)}`);
      assert.match(result.reason, /holder spent 4 to send 3/);
    }
  }
});

test('chain ID read failures cannot be treated as token execution reverts', async () => {
  for (const response of [
    { error: { code: 3, message: 'execution reverted' } },
    { result: '' },
  ]) {
    const rpc = rpcWithResponse(baseRoundingRpc(), isChainIdRead, response);
    const result = await checkToken(rpc, BASE_AAVE);
    assert.equal(result.status, 'inconclusive');
    assert.equal(result.code, 'incomplete');
    assert.match(result.reason, /eth_chainId/);
  }
});

test('transport errors during Aave verification produce incomplete instead of restricted', async () => {
  const rpc = fakeRpc({
    balances: { [POOL]: 6n },
    roundTrip: () => revert('0x6679996d'),
    read(method, params) {
      if (method === 'eth_call' && params[0].data === '0xb16a19de') {
        throw new RpcError('eth_call: HTTP 502', { transport: true });
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  const result = await checkToken(rpc, { chainId: 43114, address: TOKEN });
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'incomplete');
  assert.match(result.reason, /HTTP 502/);
});

test('createRpc wraps malformed JSON and missing-result responses as transport RpcErrors', async () => {
  const cases = [
    { response: { ok: true, json: async () => { throw new SyntaxError('Unexpected token <'); } }, pattern: /invalid JSON/ },
    { response: { ok: true, json: async () => null }, pattern: /malformed JSON-RPC/ },
    { response: { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1 }) }, pattern: /missing result/ },
  ];
  for (const { response, pattern } of cases) {
    const rpc = createRpc('http://fake', { fetchImpl: async () => response });
    await assert.rejects(
      () => rpc('eth_blockNumber', []),
      (error) => error instanceof RpcError && error.transport === true && pattern.test(error.message),
    );
  }
});

test('pair RPC transport failures report incomplete instead of pair-unresolved', async () => {
  const getCodeFailed = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000_000n },
    logs: [],
    fail: (method) => method === 'eth_getCode',
    roundTrip: () => revert('0x'),
    oneWay: (_holder, amount) => amount,
  });
  const codeResult = await checkToken(getCodeFailed, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(codeResult.status, 'inconclusive');
  assert.equal(codeResult.code, 'incomplete');
  assert.match(codeResult.reason, /code of pair 0x0+b9 could not be read/);

  const probeTransportFailed = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000_000n },
    logs: [],
    fail: (method, data) => method === 'eth_call' && data?.startsWith(SELECTORS.probeRoundTrip),
    roundTrip: (_holder, amount) => [amount, amount],
  });
  const probeResult = await checkToken(probeTransportFailed, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(probeResult.status, 'inconclusive');
  assert.equal(probeResult.code, 'incomplete');
  assert.match(probeResult.reason, /TestSwap pair 0x0+b9 could not be probed: eth_call: HTTP 429/);

  const oneWayTransportFailed = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000_000n },
    logs: [],
    fail: (method, data) => method === 'eth_call' && data?.startsWith(SELECTORS.probe),
    roundTrip: () => revert('0x'),
  });
  const oneWayResult = await checkToken(oneWayTransportFailed, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
  assert.equal(oneWayResult.status, 'inconclusive');
  assert.equal(oneWayResult.code, 'incomplete');
  assert.match(oneWayResult.reason, /buy leg could not be measured: eth_call: HTTP 429/);
});

test('non-revert RPC errors preserve incomplete coverage across pair reads and probes', async () => {
  const error = { code: -32000, message: 'upstream unavailable after state was reverted', data: '0x' };
  for (const matches of [
    callWithData('0xe6a43905'),
    callWithData(SELECTORS.balanceOf),
    (method) => method === 'eth_getCode',
    callWithData(SELECTORS.probeRoundTrip),
    callWithData(SELECTORS.probe),
  ]) {
    const fixture = fakeRpc({
      pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
      balances: { [PAIR]: 1_000_000_000n },
      logs: [],
      roundTrip: () => revert('0x'),
      oneWay: (_holder, amount) => amount / 2n,
    });
    const rpc = rpcWithResponse(fixture, matches, { error });
    const result = await checkToken(rpc, { chainId: 56, address: TOKEN }, DEFAULTS, SOURCES);
    assert.equal(result.status, 'inconclusive', result.reason);
    assert.equal(result.code, 'incomplete', result.reason);
    assert.ok(result.reason.includes(error.message), result.reason);
  }
});

test('state override preflight distinguishes RPC failure from unsupported overrides', async () => {
  const cases = [
    { error: { code: -32005, message: 'rate limit exceeded' }, code: 1, reason: /could not be checked:.*rate limit exceeded/ },
    { http: 503, code: 1, reason: /could not be checked:.*HTTP 503/ },
    { error: { code: -32602, message: 'too many arguments, want at most 2' }, code: 0, reason: /does not support eth_call state overrides/ },
  ];
  for (const { error, http, code: expected, reason } of cases) {
    const makeRpc = () => rpcWithResponse(fakeRpc(), callWithData(SELECTORS.magicThrough), { error }, http);
    const { code, output } = await captureLog(() =>
      main(['--chain-id', '8453', '--address', TOKEN], {
        env: { RPC_URL_8453: 'https://rpc.example' }, makeRpc, pairSources: {},
      }),
    );
    assert.equal(code, expected, output);
    assert.match(output, reason);
  }
});

test('discoverPairs and recentParticipants normalize mixed-case token addresses', async () => {
  const mixedToken = `0x${TOKEN.slice(2).toUpperCase()}`;
  const mixedQuote = `0x${QUOTE.slice(2).toUpperCase()}`;
  const rpc = fakeRpc({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    logs: [{ topics: [TRANSFER_TOPIC, topic(TOKEN), topic(USER)] }],
  });
  assert.deepEqual(
    await discoverPairs(rpc, mixedQuote, SOURCES, 'latest'),
    [],
    'skips self-quote pair regardless of input address casing',
  );
  assert.deepEqual(
    await recentParticipants(rpc, mixedToken, 0x1000n, { ...DEFAULTS, maxLogChunks: 1 }),
    [USER],
    'excludes the token contract itself regardless of input address casing',
  );
});

test('main deduplicates chainRpc initialization under concurrency and sorts multi-chain reports deterministically', async (t) => {
  const tokenA = { chainId: 8453, address: '0x00000000000000000000000000000000000000a1', symbol: 'A1' };
  const tokenB = { chainId: 8453, address: '0x00000000000000000000000000000000000000a2', symbol: 'A2' };
  const tokenC = { chainId: 8453, address: '0x00000000000000000000000000000000000000a3', symbol: 'A3' };
  const tokenD = { chainId: 8453, address: '0x00000000000000000000000000000000000000a4', symbol: 'A4' };
  const root = await gitFixture([tokenA, tokenB, tokenC, tokenD], [tokenA, tokenB, tokenC, tokenD]);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const reportPath = path.join(root, 'nested', 'report.json');
  let makeRpcCalls = 0;
  let overrideCalls = 0;
  const makeRpc = () => {
    makeRpcCalls += 1;
    const base = fakeRpc({
      balances: { [USER]: 1_000_000n },
      logs: [{ topics: [TRANSFER_TOPIC, topic(USER), topic(POOL)] }],
      roundTrip: (_holder, amount) => [amount, amount],
    });
    return async (method, params) => {
      if (method === 'eth_call' && params[0].data.startsWith(SELECTORS.magicThrough)) {
        overrideCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return base(method, params);
    };
  };
  const { code } = await captureLog(() =>
    main(['--chain-id=8453', '--all', '--concurrency=4', `--report=${reportPath}`], {
      rootDir: root, env: { RPC_URL_8453: 'http://fake' }, makeRpc, pairSources: {},
    }),
  );
  assert.equal(code, 0);
  assert.equal(makeRpcCalls, 1);
  assert.equal(overrideCalls, 1);
  const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
  assert.deepEqual(report.map((entry) => entry.address), [tokenA.address, tokenB.address, tokenC.address, tokenD.address]);

  // Multi-chain diff with the same address across two chains sorts by (chainId, address).
  await fs.writeFile(path.join(root, 'tokenLists', '1.json'), JSON.stringify([{ chainId: 1, address: TOKEN, symbol: 'SAME' }]));
  await fs.writeFile(path.join(root, 'tokenLists', '8453.json'), JSON.stringify([tokenA, tokenB, tokenC, tokenD, { chainId: 8453, address: TOKEN, symbol: 'SAME' }]));
  const multiReportPath = path.join(root, 'nested', 'multi-report.json');
  const multi = await captureLog(() =>
    main(['--base', 'HEAD', '--report', multiReportPath], {
      rootDir: root, env: {}, pairSources: {},
    }),
  );
  assert.equal(multi.code, 0);
  const multiReport = JSON.parse(await fs.readFile(multiReportPath, 'utf8'));
  assert.deepEqual(multiReport.map(({ chainId, address }) => [chainId, address]), [
    [1, TOKEN],
    [8453, TOKEN],
  ]);
});

test('main rejects unknown options and invalid CLI parameter values with exit code 2', async () => {
  const cases = [
    ['--unknown'],
    ['--address', TOKEN],
    ['--chain-id', '8453', '--address', 'not-an-address'],
    ['--chain-id', '0', '--all'],
    ['--chain-id', '1abc', '--all'],
    ['--chain-id', '8453', '--all', '--concurrency', '0'],
    ['--chain-id', '8453', '--all', '--concurrency', '0.5'],
    ['--chain-id', '8453', '--all', '--concurrency', 'Infinity'],
    ['--all=true'],
  ];
  const originalError = console.error;
  console.error = () => {};
  try {
    for (const argv of cases) {
      const { code } = await captureLog(() => main(argv, { env: {} }));
      assert.equal(code, 2, `expected exit code 2 for ${argv.join(' ')}`);
    }
  } finally {
    console.error = originalError;
  }
});

// ---------- issuer freezes ----------

const FREEZE_ENTRY = { address: TOKEN, symbol: 'ISS', issuer: 'Issuer Ltd', frozenGetter: 'frozen(address)', evidence: ['https://example.com'] };
const FREEZES = parseIssuerFreezes({ 1: [FREEZE_ENTRY] });
const FROZEN_CALL = FROZEN_GETTERS['frozen(address)'];

// POOL's transfers revert because the issuer froze it; USER transfers normally. `frozen` answers
// the token's getter and `code` is the code at every address.
function freezeRpc({ frozen = (holder) => word(holder === POOL ? 1 : 0), code = '0x', ...options } = {}) {
  const base = fakeRpc({
    balances: { [POOL]: 1000n, [USER]: 10n },
    roundTrip: (holder, amount) => holder === POOL ? revert('0x') : [amount, amount],
    ...options,
  });
  const rpc = async (method, params) => {
    if (method === 'eth_getCode') {
      return code;
    }
    if (method === 'eth_call' && params[0].data.startsWith(FROZEN_CALL)) {
      assert.equal(params[0].to, TOKEN);
      assert.equal(params[1], '0x1000', 'the freeze is read at the probed block');
      return `0x${frozen(`0x${params[0].data.slice(-40)}`)}`;
    }
    return base(method, params);
  };
  return rpc;
}

const checkFreeze = (options, { chainId = 1, freezes = FREEZES, sources } = {}) =>
  checkToken(freezeRpc(options), { chainId, address: TOKEN }, DEFAULTS, sources, freezes);

test('a wallet the issuer has frozen does not fail a reviewed token', async () => {
  for (const code of ['0x', `0xef0100${'ab'.repeat(20)}`]) {
    const result = await checkFreeze({ code });
    assert.equal(result.status, 'safe');
    assert.deepEqual(result.probes.map(({ holder, status }) => [holder, status]), [[POOL, 'issuer-frozen'], [USER, 'safe']]);
    assert.match(result.reason, /1 of 2 sampled holders are wallets frozen by the issuer/);
  }
});

test('a reverted transfer is excused only for a reviewed token, by its own getter, at a wallet', async () => {
  const cases = {
    'token not reviewed': [{}, { freezes: new Map() }],
    'same address on another chain': [{}, { chainId: 56 }],
    'holder not frozen': [{ frozen: () => word(0) }],
    'getter reverts': [{ frozen: () => revert('0x') }],
    'getter returns nothing': [{ frozen: () => '' }],
    'getter does not return a boolean': [{ frozen: () => word(2) }],
    'frozen contract': [{ code: '0x6000' }],
  };
  for (const [name, [options, setup]] of Object.entries(cases)) {
    const result = await checkFreeze(options, setup);
    assert.equal(result.status, 'restricted', name);
    assert.match(result.reason, /transfer reverted/, name);
  }
});

test('a reviewed token still fails for a fee, another revert or no working holder', async () => {
  const fee = await checkFreeze({ roundTrip: (holder, amount) => holder === POOL ? revert('0x') : [(amount * 9n) / 10n, amount] });
  assert.equal(fee.status, 'restricted');
  assert.match(fee.reason, /fee-on-transfer/);

  const frozenFee = await checkFreeze({ roundTrip: (holder, amount) => [holder === POOL ? amount / 2n : amount, amount] });
  assert.equal(frozenFee.status, 'restricted', 'being frozen does not excuse a short delivery');

  const cap = await checkFreeze({ roundTrip: () => revert('0x1b97a875') });
  assert.equal(cap.status, 'restricted');
  assert.match(cap.reason, /0x1b97a875/);

  const allFrozen = await checkFreeze({ frozen: () => word(1), roundTrip: () => revert('0x') });
  assert.equal(allFrozen.status, 'restricted');
  assert.match(allFrozen.reason, /no successful round trip/);
});

test('a frozen pair is never excused', async () => {
  const result = await checkFreeze({
    pairs: { [PAIR_LOOKUP]: BigInt(PAIR) },
    balances: { [PAIR]: 1_000_000_000n, [USER]: 10n },
    frozen: (holder) => word(holder === PAIR ? 1 : 0),
    roundTrip: (holder, amount) => holder === PAIR ? revert('0x') : [amount, amount],
    oneWay: () => revert('0x'),
  }, { sources: SOURCES });
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'pair-unresolved');
});

test('a failed freeze lookup leaves the token unverified', async () => {
  const result = await checkFreeze({
    frozen: () => {
      throw new RpcError('eth_call: HTTP 502', { transport: true });
    },
  });
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.code, 'incomplete');
});

test('main applies the freeze list and reports the frozen wallets', async () => {
  const run = (issuerFreezes) => captureLog(() =>
    main(['--chain-id', '1', '--address', TOKEN], {
      env: { RPC_URL_1: 'http://fake' }, makeRpc: () => freezeRpc(), pairSources: {}, issuerFreezes,
    }),
  );
  const reviewed = await run(FREEZES);
  assert.equal(reviewed.code, 0);
  assert.match(reviewed.output, /-> issuer-frozen: Issuer Ltd has frozen this wallet/);
  assert.match(reviewed.output, /transfers work \(.*1 of 2 sampled holders are wallets frozen/);
  assert.equal((await run(new Map())).code, 1);
});

test('the shipped freeze list is valid and malformed entries are rejected', async () => {
  assert.ok((await loadIssuerFreezes()).size > 0);
  for (const change of [
    { address: TOKEN.toUpperCase() }, { frozenGetter: 'locked(address)' }, { frozenGetter: 'toString' },
    { issuer: '' }, { symbol: undefined }, { evidence: [] }, { evidence: ['http://example.com'] },
  ]) {
    assert.throws(() => parseIssuerFreezes({ 1: [{ ...FREEZE_ENTRY, ...change }] }), /issuer-freezes\.json/, JSON.stringify(change));
  }
  assert.throws(() => parseIssuerFreezes({ 1: [FREEZE_ENTRY, FREEZE_ENTRY] }), /listed twice/);
  assert.throws(() => parseIssuerFreezes({ ethereum: [FREEZE_ENTRY] }), /numeric chain id/);
});

test('freeze getter selectors match their signatures', () => {
  const source = `interface I { ${Object.keys(FROZEN_GETTERS).map((getter) => `function ${getter} external;`).join(' ')} }`;
  const output = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity',
    sources: { 'I.sol': { content: source } },
    settings: { outputSelection: { '*': { '*': ['evm.methodIdentifiers'] } } },
  })));
  const selectors = output.contracts['I.sol'].I.evm.methodIdentifiers;
  assert.deepEqual(Object.fromEntries(Object.entries(selectors).map(([getter, selector]) => [getter, `0x${selector}`])), { ...FROZEN_GETTERS });
});
