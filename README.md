# vfat Token Lists

This repo contains chain token list definitions and normalized token logos.

## Layout
- tokenLists/<chainId>.json: JSON array of tokens for a chain
- feeOnTransferTokens/<chainId>.json: JSON array of tokens that take a fee on transfer or otherwise restrict transfers. Consumers like vfat-router exclude these from routing paths because AMM swap execution assumes token transfers into and out of pools are unrestricted and match the quoted amount.
- logos/<chainId>/<address>.png: lowercased address, 128x128 PNG
- scripts/add-tokens.mjs: add tokens + normalize logo images
- scripts/remove-token.mjs: remove tokens by address + delete matching logos
- tags.json: supported token tags and their membership policies
- tagging/: reviewed batches recording the evidence for token tags
- scripts/update-token-tags.mjs: set or remove tags on existing tokens without touching logos

## Token list format
Each token entry uses:
- chainId (number)
- address (hex string)
- symbol (string)
- decimals (number)
- tags (optional array of identifiers from `tags.json`)

Tags belong to the token at its exact chain and address. A pool matches a selection when any underlying token has any selected tag. Untagged tokens are unclassified. Never infer tags from symbols, names, prices, or price-oracle relationships.

The initial tags are `stablecoin`, `stock`, and `bluechip`; see `tags.json` for definitions. `stock` covers individual company equities and verified wrappers, excluding ETFs. `bluechip` covers a curated set of established crypto assets, including individually verified direct wrapped or bridged representations. Staking derivatives and yield-bearing receipts are excluded. Categories describe assets, not their safety.

### Bluechip membership policy

Review underlying assets against all three criteria:

- Broad, sustained adoption beyond vfat.
- An established project with several years of operating history.
- Deep liquidity across major trading venues.

The initial underlying asset set is BTC, ETH, and SOL. This is a curated policy, not a universal definition. Market capitalization can help identify candidates, but rankings and short-term price movements never assign the tag automatically. Additions or removals require a reviewed PR documenting the evidence for membership and updating this policy. Each token representation still needs an independently verified chain/address and evidence URL in the tagging batch; approving an underlying asset does not classify every token sharing its symbol.

## Fee-on-transfer token list format
Same shape as the standard token list, plus optional fields:
- `feeBps` — measured tax in bps
- `evidence` — structured object documenting the on-chain proof. Recommended keys: `txHash`, `blockNumber`, `explorer` (URL to the tx on a block explorer), `sender`, `recipient`, the actual amounts split between recipient and tax destination, and a one-line `computation` showing the bps derivation
- `note` — free-form summary

Consumers should treat presence in the list as opaque: any token here is excluded from routing regardless of `feeBps`. Including reproducible `evidence` lets future contributors verify the classification without needing to re-run an audit from scratch.

## Transfer safety check

Every token added to `tokenLists/` must transfer normally. Tokens with transfer caps,
blacklists, sell blocks or transfer fees make every deposit, exit and swap through their
pools fail, so they must not be listed. The one exception is a reviewed token whose issuer can
freeze individual accounts; see [Issuer freezes](#issuer-freezes).

The `Token transfer safety` workflow runs on pull requests and on pushes to `master`. For each
added token it takes up to 60 recent participants from Transfer logs and probes every one with a
positive balance, largest first. This keeps a smaller pool in the sample even when larger wallets
transfer without fees. It simulates moving 50% of a holder's balance to a fresh address and back,
using `eth_call` with a code state override
(`scripts/transfer-probe/TransferProbe.sol`). Nothing is sent on chain. By default, a revert,
short delivery, or excess sender debit beyond the 0.1% tolerance on either leg fails the check.
The probe measures both sides of each transfer, including the `transferFrom` return leg.

Many fee-on-transfer tokens tax only transfers into or out of their trading pairs, so
wallet-to-wallet transfers look clean. The check therefore also looks up the token's pairs in
the AMM factories listed in `scripts/transfer-probe/pair-sources.json` and probes each one as
the pair itself: moving tokens out of the pair is a buy and returning them is a sell. Pairs are
probed with 0.1% of their balance, so per-transaction caps do not hide the fee. When that is
under 1,000,000 base units, the amount is raised toward 1,000,000 but never above 1% of the
pair's balance. Every pair is judged on its own probe. A pair whose 1% is too small to resolve the
tolerance (under 1,000 base units at the default 10 bps) is not probed and stays unresolved,
whatever other pairs or wallets show. The measured fee is
reported in basis points, together with the pair probe that measured it.

While the probe stands in for a pair, the pair's own code is kept at a separate address and every
call the probe does not handle is forwarded to it, against the pair's storage. A token that reads
the pair's reserves, or swaps its collected fees through the pair during a sell, still works. When
a pair's round trip reverts, the buy leg is measured on its own, and a short buy is reported as a
fee. A pair whose transfer reverts without a measured shortfall is left unresolved rather than
restricted: a bare transfer is not a swap, so a token can reject it, for example as a liquidity
removal, while real swaps work. Pairs are found even for tokens with no recent transfers.

A chain with no configured RPC is reported as a warning. These tokens fail the check, because
their transfers cannot be verified:

- a token with no holder and no pair to probe;
- a token with an unresolved pair, even when a wallet transfer succeeds;
- a token for which an RPC read or probe failed, including the initial block read, so that a
  holder or pair may have been missed. Rerun the check.

The sample is bounded; a passing result does not establish safety for pools outside it.

For Aave V3 deployments (`scripts/transfer-probe/aave.mjs`), the checker verifies each aToken
against the chain's official Pool(s) at the same block as the simulation. A balance difference is
attributed to rounding only if every measured delta matches the scaled-balance calculation on both
legs. Aave's two borrower collateral errors are reported for the affected holders. Passing still
requires a successful round trip and no other transfer failure among the sampled holders.

### Issuer freezes

Issuers of regulated tokens, such as USDC, USDT, PYUSD and FDUSD, can freeze single accounts, for
example after a theft or under sanctions. One frozen holder in the sample must not keep such a
token off the list, so `scripts/transfer-probe/issuer-freezes.json` names the tokens for which
this is accepted. For those tokens only, a reverted transfer is excused when, at the same block:

- the token's own view (`frozenGetter`) reports the sending account as frozen; and
- that account is a wallet. A frozen contract may be a pool, so it still fails the check.

Passing still requires another sampled holder to complete the round trip and no other transfer
failure. Transfer fees, caps and sell blocks are never excused, and neither is a pair.

Add an entry only when all of these hold, and link the evidence in it:

- the issuer is an identified organization whose terms cover freezing accounts;
- the verified contract source shows that a freeze names one account at a time, that only the
  issuer can apply it, and that `frozenGetter` reads the same state the transfer checks;
- past freezes, if any, hit individual accounts for a stated legal or security reason, not
  ordinary holders or pools.

An anonymous or unexplained blacklist does not qualify, whatever its getter returns. An entry
accepts that the issuer could also freeze a pool or a user's Sickle, and on some tokens take the
frozen balance.

Run it locally before adding a token:

```bash
RPC_URL_8453=https://... npm run check-transfer-safety -- --chain-id 8453 --address 0x...
RPC_URL_8453=https://... npm run check-transfer-safety -- --base origin/master
```

Audit every token already listed for a chain, probing only their pairs, and write a JSON report:

```bash
RPC_URL_56=https://... npm run check-transfer-safety -- --chain-id 56 --all --pairs-only --concurrency 6 --report report.json
```

CI reads endpoints from the `TRANSFER_PROBE_RPC_URLS` repository secret, a JSON object of chain
id to RPC URL. If the secret is unavailable, CI uses PublicNode for Polygon. Each RPC must support
`eth_getLogs` and `eth_call` state overrides.

After editing `TransferProbe.sol`, regenerate its embedded runtime with `npm run build:transfer-probe`.
The build pins solc 0.8.35, optimizer runs 200 and the Shanghai EVM target. CI verifies the bytecode
against the source and runs Solidity regressions in an in-process EVM, including sender-paid fees
on both legs and a taxed pool behind three larger wallets.

## Pull request reviews

GitHub automatically requests review from `@SHA-2048` for changes anywhere in this
repository through [CODEOWNERS](.github/CODEOWNERS). Draft pull requests request
review when marked ready. This applies once the file is merged into the pull
request's target branch.

## Add tokens (contributors)
Contributions must use the `add-tokens` script. Manual edits to `tokenLists/` or `logos/` should be avoided.
Run the script, review the changes, then commit them with a clear message (for example: `Add ABC token on chain 1`).

Provide a JSON file with `chainId`, `address`, `symbol`, `decimals`, `logoURI`.
New token inputs can also include `tags`, for example `"tags": ["stablecoin"]`. The script validates tags and stores them as a sorted, unique array. Use `update-token-tags` to change tags on tokens that are already listed.
`logoURI` can be an `http(s)` URL or a local file path (absolute or relative to the input file).

IMPORTANT: local logo files inside the repo are removed after successful processing (use `--dry-run` to keep them).

Example input:

```json
[
  {
    "chainId": 1,
    "address": "0xabc123...",
    "symbol": "ABC",
    "decimals": 18,
    "logoURI": "https://example.com/token.png"
  },
  {
    "chainId": 1,
    "address": "0xdef456...",
    "symbol": "DEF",
    "decimals": 18,
    "logoURI": "./logos/def.png"
  }
]
```

Run:

```shell
npm run add-tokens -- --input ./new-tokens.json
```

The script also fills missing logos for tokens already in the list, preserving their
existing metadata. Existing logo files are kept unless `--force-logo` is supplied.
Use `--force-logo` to replace an incorrect logo with the input's `logoURI`.

Options:
- --input tokens.json
- --token-lists-dir tokenLists
- --logos-dir logos
- --size 128
- --format png
- --force-logo
- --logos-only (write images without changing whitelist membership)
- --dry-run

## Tag existing tokens

Create a reviewed JSON batch in `tagging/` with the exact chain/address, the complete desired tag list, and an evidence URL. `expectedSymbol` is an optional guard against selecting the wrong entry; the address remains the identity. Preserve the evidence batch in the contribution so reviewers can check membership.

```json
[
  {
    "chainId": 8453,
    "address": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    "expectedSymbol": "USDC",
    "tags": ["stablecoin"],
    "source": "https://developers.circle.com/stablecoins/usdc-contract-addresses"
  }
]
```

Preview the batch, apply it, then validate the lists:

```shell
npm run update-token-tags -- --input tagging/initial-tags-2026-10-07.json --dry-run
npm run update-token-tags -- --input tagging/initial-tags-2026-10-07.json
npm run validate:tags
npm test
```

The updater validates the whole batch and all token matches before writing. It changes only existing tokens on the specified chains, preserves other metadata, and never changes logos. Legacy entries without `chainId` use their chain filename; conflicting explicit chain IDs fail. Tag lists replace the existing tags; use `"tags": []` to remove the optional field. Reapplying a batch makes no changes. Missing tokens, duplicate updates, ambiguous matches, unexpected symbols, and unknown input tags fail the batch. Reviewed updates can replace or remove invalid or retired existing tags.

The initial batch is a dated review, not an exhaustive classification or an automatically refreshed registry. It records issuer sources and review notes alongside each update; only `tags` are copied into token entries. Review new addresses and wrappers individually. Leave uncertain assets unclassified, and retain existing data when external sources cannot be fetched.

The initial xStocks feed returned null underlying types, so company equity membership was reviewed individually and ETFs were excluded. Each stock entry retains the company name, underlying ISIN, and issuer deployment field used to verify its chain/address.

## Compare and align logos across chains

Generate a self-contained HTML review, JSON report and CSV of tokens sharing an
exact symbol across multiple chains:

```shell
npm run audit-logos -- --output /tmp/logo-audit --symbols ETH,WETH,WBTC,cbBTC,USDC,USDT,AAVE --live
```

By default, the audit reads this repo's token lists. To include native currencies
and automatically listed tokens visible in the app, pass `--input tokens.json`
with an array of `chainId`, `address`, `symbol`, `decimals`, and optional `name`.
Use `--chains chains.json` for chain labels, with entries containing `chainId` and
`name`. `--live` reads the current public Cloudflare images and requires Node 18+;
omit it for an offline GitHub-only report. The audit does not modify logos or
whitelists.

Open `/tmp/logo-audit/index.html`. It shows GitHub and live images side by side,
approximate visual variants, missing images, and visible GitHub/CDN differences.
Images are compared after resizing to 32×32 on white, using a mean channel
difference threshold of 3/255. This groups small encoding/resolution differences;
padding, backgrounds and artwork changes can still form separate variants.
Identical symbols are review candidates, not proof of shared token identity.
Wrappers such as WBTC/cbBTC and ETH/WETH remain separate groups.

After verifying the contracts in a group, choose its GitHub source image and
select the targets to align. Export `logo-alignment.json`, then run:

```shell
npm run add-tokens -- --input logo-alignment.json --logos-only --force-logo
```

The export pins each source to this repo's audited commit. Only committed,
unchanged source PNGs can be selected. `--logos-only` preserves whitelist
membership, including for native currency images. Review and commit the PNG diff,
then use the API repo's `manage-token-logo` CLI to replace the selected Cloudflare
images from that commit. The regular logo batch skips existing Cloudflare images,
so a GitHub correction alone will not replace a stale live image.

## Remove tokens (contributors)
Remove a token by address from all chain lists, plus any matching logo files:

```shell
npm run remove-token -- --remove-address 0xabc123abc123abc123abc123abc123abc123abcd
```

To remove from one specific chain only:

```shell
npm run remove-token -- --remove-address 0xabc123abc123abc123abc123abc123abc123abcd --chain-id 1
```

Options:
- --remove-address 0x...
- --chain-id 1
- --token-lists-dir tokenLists
- --logos-dir logos
- --dry-run
