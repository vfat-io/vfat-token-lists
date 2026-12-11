import { PROBE_RECIPIENT } from './probe-contract.mjs';
import { RpcError, isExecutionRevert } from './rpc.mjs';

// Official Aave V3 Pool contracts from https://github.com/aave-dao/aave-address-book
export const AAVE_V3_POOLS = Object.freeze({
  1: Object.freeze([
    '0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2', // Ethereum Core
    '0x4e033931ad43597d96d6bcc25c280717730b58b1', // Ethereum Lido
    '0x0aa97c284e98396202b6a04024f5e2c65026f3c0', // Ethereum EtherFi
    '0xae05cd22df81871bc7cc2a04becfb516bfe332c8', // Ethereum Horizon
  ]),
  10: Object.freeze(['0x794a61358d6845594f94dc1db02a252b5b4814ad']), // Optimism
  56: Object.freeze(['0x6807dc923806fe8fd134338eabca509979a7e0cb']), // BNB Chain
  100: Object.freeze(['0xb50201558b00496a145fe76f7424749556e326d8']), // Gnosis
  137: Object.freeze(['0x794a61358d6845594f94dc1db02a252b5b4814ad']), // Polygon
  143: Object.freeze(['0x69a5f9ad4f96ebf0a0c792dd42a01cc5c0102fef']), // Monad
  146: Object.freeze(['0x5362dbb1e601abf3a4c14c22ffeda64042e5eaa3']), // Sonic
  324: Object.freeze(['0x78e30497a3c7527d953c6b1e3541b021a98ac43c']), // ZKsync
  1868: Object.freeze(['0xdd3d7a7d03d9fd9ef45f3e587287922ef65ca38b']), // Soneium
  5000: Object.freeze(['0x458f293454fe0d67ec0655f3672301301dd51422']), // Mantle
  8453: Object.freeze(['0xa238dd80c259a72e81d7e4664a9801593f98d1c5']), // Base
  9745: Object.freeze(['0x925a2a7214ed92428b5b1b090f80b25700095e12']), // Plasma
  42161: Object.freeze(['0x794a61358d6845594f94dc1db02a252b5b4814ad']), // Arbitrum
  42220: Object.freeze(['0x3e59a31363e2ad014dcbc521c4a0d5757d9f3402']), // Celo
  43114: Object.freeze(['0x794a61358d6845594f94dc1db02a252b5b4814ad']), // Avalanche
  57073: Object.freeze(['0x2816cf15f6d2a220e789aa011d5ee4eb6c47feba']), // Ink
  59144: Object.freeze(['0xc47b8c00b0f69a36fa203ffeac0334874574a8ac']), // Linea
  534352: Object.freeze(['0x11fcfe756c05ad438e312a7fd934381537d3cffe']), // Scroll
});

const RAY = 10n ** 27n;
const SELECTORS = {
  underlyingAsset: '0xb16a19de', // UNDERLYING_ASSET_ADDRESS()
  reserveAToken: '0xcff027d9', // getReserveAToken(address)
  normalizedIncome: '0xd15e0053', // getReserveNormalizedIncome(address)
  scaledBalance: '0x1da24f3e', // scaledBalanceOf(address)
};

export const AAVE_COLLATERAL_ERRORS = new Map([
  ['0x6679996d', 'HealthFactorLowerThanLiquidationThreshold()'],
  ['0x5b263df7', 'LtvValidationFailed()'],
]);

export function hasAaveV3Pools(chainId) {
  return Boolean(AAVE_V3_POOLS[Number(chainId)]?.length);
}

function addressWord(address) {
  return address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

async function callWord(rpc, to, data, block) {
  let result;
  try {
    result = await rpc('eth_call', [{ to, data }, block]);
  } catch (error) {
    if (isExecutionRevert(error)) {
      return null;
    }
    throw error;
  }
  if (typeof result !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(result)) {
    throw new RpcError('eth_call: invalid return data for Aave verification');
  }
  // A fallback for an absent method may return empty bytes or a different ABI shape.
  return result.length === 66 ? result.toLowerCase() : null;
}

export async function aaveV3Reserve(rpc, chainId, token, block) {
  const pools = AAVE_V3_POOLS[Number(chainId)];
  if (!pools?.length) {
    return null;
  }
  // Check UNDERLYING_ASSET_ADDRESS() first so non-Aave tokens short-circuit without extra RPC calls.
  const underlyingWord = await callWord(rpc, token, SELECTORS.underlyingAsset, block);
  if (!underlyingWord?.startsWith('0x000000000000000000000000')) {
    return null;
  }
  const rpcChainId = await rpc('eth_chainId', []);
  if (typeof rpcChainId !== 'string' || !/^0x[0-9a-f]+$/i.test(rpcChainId)) {
    throw new RpcError('eth_chainId: invalid chain ID');
  }
  if (BigInt(rpcChainId) !== BigInt(chainId)) {
    return null;
  }
  const expectedTokenWord = '0x' + addressWord(token);
  for (const pool of pools) {
    const registeredAToken = await callWord(rpc, pool, SELECTORS.reserveAToken + underlyingWord.slice(2), block);
    if (registeredAToken === expectedTokenWord) {
      return { pool, underlyingWord };
    }
  }
  return null;
}

export async function matchesAaveRounding(rpc, token, reserve, holder, amount, actual, block) {
  const income = await callWord(rpc, reserve.pool, SELECTORS.normalizedIncome + reserve.underlyingWord.slice(2), block);
  const index = income === null ? 0n : BigInt(income);
  if (index < RAY) {
    return false;
  }
  const scaledBalanceWord = (account) => callWord(rpc, token, SELECTORS.scaledBalance + addressWord(account), block);
  const holderWord = await scaledBalanceWord(holder);
  if (holderWord === null) {
    return false;
  }
  const recipientWord = await scaledBalanceWord(PROBE_RECIPIENT);
  if (recipientWord === null) {
    return false;
  }
  const holderBefore = BigInt(holderWord);
  const recipientBefore = BigInt(recipientWord);

  // Aave V3 uses ceil for scaled transfers and floor for displayed balances.
  // The probe sends the measured recipient increase back to the original holder.
  const balance = (scaled) => scaled * index / RAY;
  const scaledAmount = (raw) => (raw * RAY + index - 1n) / index;
  const sent = scaledAmount(amount);
  if (sent > holderBefore) {
    return false;
  }
  const spent = balance(holderBefore) - balance(holderBefore - sent);
  const received = balance(recipientBefore + sent) - balance(recipientBefore);
  const sentBack = scaledAmount(received);
  if (sentBack > recipientBefore + sent) {
    return false;
  }
  const returned = balance(holderBefore - sent + sentBack) - balance(holderBefore - sent);
  const spentReturning = balance(recipientBefore + sent) - balance(recipientBefore + sent - sentBack);
  return actual.received === received && actual.spent === spent &&
    actual.returned === returned && actual.spentReturning === spentReturning;
}
