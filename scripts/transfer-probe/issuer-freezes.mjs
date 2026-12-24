import fs from 'node:fs/promises';
import { isExecutionRevert } from './rpc.mjs';

// Views that report whether the issuer has frozen an account, by the names issuers use.
export const FROZEN_GETTERS = Object.freeze({
  'frozen(address)': '0xd0516650',
  'isFrozen(address)': '0xe5839836',
  'isBlacklisted(address)': '0xfe575a87',
  'isBlackListed(address)': '0xe47d6060',
});

const TRUE_WORD = `0x${'1'.padStart(64, '0')}`;

export function parseIssuerFreezes(registry) {
  const entries = new Map();
  for (const [chainId, tokens] of Object.entries(registry)) {
    if (chainId === '_comment') {
      continue;
    }
    for (const token of tokens) {
      const label = `issuer-freezes.json: ${token.symbol ?? token.address} on chain ${chainId}`;
      if (!/^[1-9]\d*$/.test(chainId) || !/^0x[0-9a-f]{40}$/.test(token.address)) {
        throw new Error(`${label}: needs a numeric chain id and a lowercase address`);
      }
      if (!Object.hasOwn(FROZEN_GETTERS, token.frozenGetter)) {
        throw new Error(`${label}: unknown frozenGetter ${token.frozenGetter}`);
      }
      if (!token.symbol || !token.issuer || !token.evidence?.length || !token.evidence.every((url) => /^https:\/\//.test(url))) {
        throw new Error(`${label}: needs a symbol, an issuer and https evidence links`);
      }
      const key = `${chainId}:${token.address}`;
      if (entries.has(key)) {
        throw new Error(`${label}: listed twice`);
      }
      entries.set(key, token);
    }
  }
  return entries;
}

export async function loadIssuerFreezes() {
  return parseIssuerFreezes(JSON.parse(await fs.readFile(new URL('./issuer-freezes.json', import.meta.url), 'utf8')));
}

// True only when the token itself reports this account as frozen and the account is a wallet. A
// frozen contract may be a pool, whose deposits, exits and swaps would then fail, so it is never
// excused. An RPC failure is thrown: it must not read as either answer.
export async function isFrozenWallet(rpc, token, entry, holder, block) {
  let answer;
  try {
    answer = await rpc('eth_call', [
      { to: token, data: FROZEN_GETTERS[entry.frozenGetter] + holder.slice(2).toLowerCase().padStart(64, '0') },
      block,
    ]);
  } catch (error) {
    if (isExecutionRevert(error)) {
      return false;
    }
    throw error;
  }
  if (answer !== TRUE_WORD) {
    return false;
  }
  const code = await rpc('eth_getCode', [holder, block]);
  // A wallet has no code, or only an EIP-7702 delegation.
  return code === '0x' || /^0xef0100[0-9a-f]{40}$/i.test(code);
}
