import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { Chain, Common, Hardfork } from '@ethereumjs/common';
import { EVM } from '@ethereumjs/evm';
import { Address, bytesToHex, hexToBytes, setLengthLeft } from '@ethereumjs/util';
import solc from 'solc';
import { DEFAULTS, RpcError, checkToken, probeHolder, supportsStateOverride } from '../scripts/check-transfer-safety.mjs';
import { SELECTORS, TRANSFER_TOPIC } from '../scripts/transfer-probe/probe-contract.mjs';

const TOKEN = '0x00000000000000000000000000000000000000aa';
const POOL = '0x00000000000000000000000000000000000000b1';
const WHALES = ['b2', 'b3', 'b4'].map((suffix) => `0x${suffix.padStart(40, '0')}`);
const fixtureSource = await fs.readFile(new URL('./fixtures/transfer-safety/ProbeToken.sol', import.meta.url), 'utf8');

function fixtureBytecode(mode, contract = 'ProbeToken') {
  const output = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity',
    sources: { 'ProbeToken.sol': { content: fixtureSource.replace('MODE_VALUE', String(mode)) } },
    settings: {
      evmVersion: 'shanghai',
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { '*': { '*': ['evm.deployedBytecode.object'] } },
    },
  })));
  assert.deepEqual(output.errors?.filter((error) => error.severity === 'error') ?? [], []);
  return hexToBytes(`0x${output.contracts['ProbeToken.sol'][contract].evm.deployedBytecode.object}`);
}

// Discovery is a fixture; eth_call executes the shipped probe and token bytecode in an EVM.
// Each call uses a fresh state, including nested overrides and token storage, just like eth_call.
// The pool carries FixturePair code with reserve0 = 7 in its storage, and FACTORY reports it as
// the token's pair.
const FACTORY = '0x00000000000000000000000000000000000000f1';
const QUOTE = '0x00000000000000000000000000000000000000e1';
const SOURCES = { factories: [{ name: 'TestSwap', kind: 'v2', address: FACTORY }], quoteTokens: [QUOTE] };
const pairCode = fixtureBytecode(0, 'FixturePair');

function fixtureRpc(mode, participants = [POOL]) {
  const tokenCode = fixtureBytecode(mode);
  return async (method, params) => {
    if (method === 'eth_blockNumber') return '0x1000';
    if (method === 'eth_getCode') return params[0] === POOL ? bytesToHex(pairCode) : '0x';
    if (method === 'eth_call' && params[0].to === FACTORY) return `0x${POOL.slice(2).padStart(64, '0')}`;
    if (method === 'eth_getLogs') {
      return participants.map((holder) => ({
        topics: [TRANSFER_TOPIC, `0x${'0'.repeat(64)}`, `0x${holder.slice(2).padStart(64, '0')}`],
      }));
    }
    assert.equal(method, 'eth_call');
    const [{ to, data }, , overrides = {}] = params;
    const evm = await EVM.create({ common: new Common({ chain: Chain.Mainnet, hardfork: Hardfork.Shanghai }) });
    await evm.stateManager.putContractCode(Address.fromString(TOKEN), tokenCode);
    await evm.stateManager.putContractCode(Address.fromString(POOL), pairCode);
    await evm.stateManager.putContractStorage(Address.fromString(POOL), setLengthLeft(hexToBytes('0x00'), 32), hexToBytes('0x07'));
    for (const [address, { code, stateDiff = {} }] of Object.entries(overrides)) {
      await evm.stateManager.putContractCode(Address.fromString(address), hexToBytes(code));
      for (const [slot, value] of Object.entries(stateDiff)) {
        await evm.stateManager.putContractStorage(Address.fromString(address), hexToBytes(slot), hexToBytes(value).slice(12));
      }
    }
    const { execResult } = await evm.runCall({ to: Address.fromString(to), data: hexToBytes(data), gasLimit: 5_000_000n });
    if (execResult.exceptionError) {
      throw new RpcError(`eth_call: execution reverted: ${execResult.exceptionError.error}`, {
        code: 3, data: bytesToHex(execResult.returnValue),
      });
    }
    return bytesToHex(execResult.returnValue);
  };
}

test('compiled probe accepts ordinary ERC20 transfers and approvals with pre-existing recipient funds', async () => {
  const rpc = fixtureRpc(0);
  assert.equal(await supportsStateOverride(rpc), true);
  const result = await probeHolder(rpc, TOKEN, POOL, 1000n, '0x1000');
  assert.equal(result.status, 'safe', result.reason);
});

test('compiled probe rejects an extra debit from the pool while the recipient receives the full amount', async () => {
  const result = await probeHolder(fixtureRpc(1), TOKEN, POOL, 1000n, '0x1000');
  assert.equal(result.status, 'restricted', result.reason);
  assert.match(result.reason, /spent 505.*500/);
});

test('compiled probe rejects an extra sender debit on the transferFrom return leg', async () => {
  const result = await probeHolder(fixtureRpc(2), TOKEN, POOL, 1000n, '0x1000');
  assert.equal(result.status, 'restricted', result.reason);
  assert.match(result.reason, /spent 505.*500/);
});

test('compiled probe checks a taxed pool behind three larger fee-exempt wallets', async () => {
  const result = await checkToken(fixtureRpc(3, [POOL, ...WHALES]), { chainId: 8453, address: TOKEN }, {
    ...DEFAULTS, maxLogChunks: 1,
  });
  assert.equal(result.status, 'restricted', result.reason);
  assert.equal(result.probes.find((probe) => probe.holder === POOL)?.status, 'restricted');
  assert.ok(WHALES.every((holder) => result.probes.find((probe) => probe.holder === holder)?.status === 'safe'));
});

test('legacy two-word probe results cannot produce a safe result without sender debit measurements', async () => {
  const rpc = async (method, [{ data }]) => {
    assert.equal(method, 'eth_call');
    assert.ok(data.startsWith(SELECTORS.probeRoundTrip));
    return `0x${(500n).toString(16).padStart(64, '0').repeat(2)}`;
  };
  assert.equal((await probeHolder(rpc, TOKEN, POOL, 1000n, 'latest')).status, 'inconclusive');
});

test('compiled probe does not clear a token that rejects sells into its pair, even with a clean wallet', async () => {
  const result = await checkToken(fixtureRpc(4, [WHALES[0]]), { chainId: 56, address: TOKEN }, {
    ...DEFAULTS, maxLogChunks: 1,
  }, SOURCES);
  assert.equal(result.probes.find((probe) => probe.holder === WHALES[0])?.status, 'safe');
  assert.equal(result.status, 'inconclusive', result.reason);
  assert.equal(result.code, 'pair-unresolved');
  assert.match(result.reason, /sell back into the pair reverted \(Error: sells disabled\)/);
});

test('compiled probe forwards pair calls, so a fee-free token that reads reserves passes', async () => {
  const result = await checkToken(fixtureRpc(5), { chainId: 56, address: TOKEN }, { ...DEFAULTS, pairsOnly: true }, SOURCES);
  assert.equal(result.status, 'safe', result.reason);
  assert.equal(result.probes[0].pool, 'TestSwap');
});

test('compiled probe still rejects unknown calls when it does not stand in for a pair', async () => {
  const rpc = fixtureRpc(5, [WHALES[0]]);
  // Without forwarding the pool runs probe code with no pair behind it, so reading reserves reverts.
  const result = await probeHolder(rpc, TOKEN, POOL, 1000n, '0x1000', { ...DEFAULTS, probeBps: 10 });
  assert.equal(result.status, 'restricted');
});
