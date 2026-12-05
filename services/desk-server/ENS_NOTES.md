# ENSv2 Sepolia runbook for darwindesk.eth

Chain: Sepolia (11155111). Source of addresses: https://github.com/ensdomains/contracts-v2/blob/main/contracts/docs/addresses/sepolia.md (deployed 2026-06-29). ENSv2 is a beta; re-check that file before running.

Labels: [V] verified from contracts-v2 `main` source and/or a live read-only eth_call on Sepolia. [U] unverified, must be checked by the human. Nothing below has been broadcast.

## Addresses [V from sepolia.md; code present on Sepolia confirmed by ens-check]
| Contract | Address |
| --- | --- |
| ETHRegistrar | 0xa4449a0dd2b83007553d9b1d28b583a46a805a30 |
| ETHRegistry | 0x67b728a792e789a8978b30cf1b3b641f19354b43 |
| RootRegistry | 0x11b5bfbe9078d826b1edbdd1cfc12f5828d9f50c |
| UniversalResolverV2 | 0x85edf8b6b7d4211e2b07aa687506b746357b92cf |
| Entry point (UpgradableUniversalResolverProxy) | 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe |
| PublicResolverV2 | 0xd25f66dd4ff61486c2c5c1e6201a23576698d3df |
| PermissionedResolverImpl | 0x7e4b2d59938930168024201752ee5503df402303 |
| UserRegistryImpl | 0x840fa461059862ea466a711e8c98c8de732061c0 |
| VerifiableFactory | 0x118bc31a50d559f7015a8da26d54b3b030cdb70f |
| MockUSDC | 0xd3322b29a7bdee707d1684676f149bf41aa3422f |

## Findings that shape the design
- [V] Registration is commit/reveal (`ETHRegistrar`), paid in an ERC-20 via `safeTransferFrom(msg.sender, BENEFICIARY, base+premium)`, so the payment token needs an `approve` first. Live: MIN_COMMITMENT_AGE=60s, MAX_COMMITMENT_AGE=86400s, MIN_REGISTER_DURATION=2419200s (28 days). `isAvailable("darwindesk")` returned `true`; `getRegisterPrice("darwindesk", 1 year, MockUSDC)` returned base=8000021, premium=0 (so the oracle accepts MockUSDC).
- [V] The registrant only gets SET_SUBREGISTRY, SET_RESOLVER and transfer roles. It does NOT get ROLE_REGISTRAR, so the .eth name itself cannot mint subnames. Subnames are minted in a separate subregistry (a `UserRegistry` proxy) that you pass as `subregistry` at registration (or set later with `setSubregistry`).
- [V] `UserRegistry.initialize(address rootAccount, uint256 roleBitmap)` grants `roleBitmap` on the registry root to `rootAccount`. Deployed as a proxy via `VerifiableFactory.deployProxy(address implementation, uint256 salt, bytes data)`; `predictProxyAddress(address deployer, uint256 salt)` gives the address in advance.
- [V] Minting: `registry.register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)` requires ROLE_REGISTRAR on the registry root.
- [V] Prune: `registry.unregister(uint256 anyId)` requires ROLE_UNREGISTER on the token or registry root; `anyId = uint256(keccak256(label))`. It burns the token and sets expiry to now. `revokeRoles(uint256 anyId, uint256 roleBitmap, address account)` also exists (needs the matching admin role).
- [V] Role bits (RegistryRolesLib): REGISTRAR=1<<0, UNREGISTER=1<<12, SET_SUBREGISTRY=1<<20, SET_RESOLVER=1<<24; admin variant = role<<128.
- [V] `UniversalResolverV2.findExactRegistry(bytes dnsName) returns (address)` returns the registry that holds the children of a name (zero if no subregistry). Used by the adapter to find where to mint. Currently 0x0 for darwindesk.eth because it is unregistered.
- [V] Resolution works through the entry point with viem: `getEnsAddress`/`getEnsText` with `universalResolverAddress = 0xeEeE...` resolved `nick.eth` live (addr returned).
- Resolver authorization for a non-owner setting text:
  - PermissionedResolver [V source]: `authorizeTextRoles(bytes toName, string key, address account, bool grant)` grants ROLE_SET_TEXT per key; `setText(bytes32 node, string key, string value)` then works for `account`. `grantRoles/revokeRoles` are disabled on it. Deploy one per desk via VerifiableFactory with `initialize(address admin, uint256 roleBitmap, bytes[] setters)`.
  - PublicResolverV2 [V source]: owner calls `approve(bytes32 node, address delegate, bool approved)`. [U] BLOCKER RISK: its `canModifyName` first requires `NAME_WRAPPER.names(node)` to be non-empty, which looks like it only holds for names known to the ENSv1 NameWrapper. For a v2-native subname this probably returns false for everyone, so use the PermissionedResolver. Not tested on chain (needs a registered name).
- [U] Adapter default `resolverKind` should be `"permissioned"` with `addresses.resolver` = your PermissionedResolver proxy, not `ENS_PUBLIC_RESOLVER`.

## Human steps (all are transactions; you need Sepolia ETH and MockUSDC)
Requires Foundry `cast`. Set `RPC=https://ethereum-sepolia-rpc.publicnode.com`, and use `--private-key $DEPLOYER_PRIVATE_KEY` (environment only; never paste a key into a file). `DESK` = the address of that key.

```bash
REG=0xa4449a0dd2b83007553d9b1d28b583a46a805a30
TOKEN=0xd3322b29a7bdee707d1684676f149bf41aa3422f
FACTORY=0x118bc31a50d559f7015a8da26d54b3b030cdb70f
USERREG_IMPL=0x840fa461059862ea466a711e8c98c8de732061c0
RES_IMPL=0x7e4b2d59938930168024201752ee5503df402303
DESK=$(cast wallet address --private-key $DEPLOYER_PRIVATE_KEY)
```

1. Check availability and price (read-only). If `isAvailable` is false, use a variant label such as `darwindesk-demo` everywhere below.
   `cast call $REG "isAvailable(string)(bool)" darwindesk --rpc-url $RPC`
   `cast call $REG "getRegisterPrice(string,uint64,address)(uint256,uint256)" darwindesk 31536000 $TOKEN --rpc-url $RPC`
2. [U] Get MockUSDC. Its mint/faucet function was not inspected; check the contract on Etherscan. You need at least base+premium (about 8.0 units at 6 decimals [U decimals]).
3. Approve: `cast send $TOKEN "approve(address,uint256)" $REG 9000000 --private-key $DEPLOYER_PRIVATE_KEY --rpc-url $RPC`
4. Deploy the UserRegistry proxy. Roles bitmap 1394136857275084884809445766647954362339329 = REGISTRAR|REGISTRAR_ADMIN|UNREGISTER|UNREGISTER_ADMIN.
   ```bash
   DATA=$(cast calldata "initialize(address,uint256)" $DESK 1394136857275084884809445766647954362339329)
   cast call $FACTORY "predictProxyAddress(address,uint256)(address)" $DESK 1 --rpc-url $RPC   # note as SUBREG
   cast send $FACTORY "deployProxy(address,uint256,bytes)" $USERREG_IMPL 1 $DATA --private-key $DEPLOYER_PRIVATE_KEY --rpc-url $RPC
   ```
   [U] Whether the proxy works without extra LabelStore/namer setup was not tested.
5. Deploy the PermissionedResolver proxy. Roles 5784800237655953878877368326340059594769 = SET_TEXT|SET_TEXT_ADMIN|SET_ADDR|SET_ADDR_ADMIN.
   ```bash
   RDATA=$(cast calldata "initialize(address,uint256,bytes[])" $DESK 5784800237655953878877368326340059594769 "[]")
   cast call $FACTORY "predictProxyAddress(address,uint256)(address)" $DESK 2 --rpc-url $RPC   # note as RESOLVER
   cast send $FACTORY "deployProxy(address,uint256,bytes)" $RES_IMPL 2 $RDATA --private-key $DEPLOYER_PRIVATE_KEY --rpc-url $RPC
   ```
6. Commit, wait at least 60 s (and under 24 h), then register for 1 year, owner = DESK, subregistry = SUBREG, resolver = RESOLVER:
   ```bash
   SECRET=$(cast keccak "darwindesk-secret-$(date +%s)"); REFERRER=0x0000000000000000000000000000000000000000000000000000000000000000
   C=$(cast call $REG "makeCommitment(string,address,bytes32,address,address,uint64,bytes32)(bytes32)" darwindesk $DESK $SECRET $SUBREG $RESOLVER 31536000 $REFERRER --rpc-url $RPC)
   cast send $REG "commit(bytes32)" $C --private-key $DEPLOYER_PRIVATE_KEY --rpc-url $RPC
   # wait >= 60s
   cast send $REG "register(string,address,bytes32,address,address,uint64,address,bytes32)" darwindesk $DESK $SECRET $SUBREG $RESOLVER 31536000 $TOKEN $REFERRER --private-key $DEPLOYER_PRIVATE_KEY --rpc-url $RPC
   ```
7. Mint the subnames on the UserRegistry proxy. Owner bitmap 16781312 = SET_RESOLVER|UNREGISTER on the token; expiry max uint64 [U that the registry accepts it; otherwise pass a unix time before the parent's expiry]:
   ```bash
   for L in guard-01 maker-02 scout-03; do
     cast send $SUBREG "register(string,address,address,address,uint256,uint64)" $L $DESK 0x0000000000000000000000000000000000000000 $RESOLVER 16781312 18446744073709551615 --private-key $DEPLOYER_PRIVATE_KEY --rpc-url $RPC
   done
   ```
8. Grant record edit rights to the agent address `AGENT` for guard-01 (repeat for the other keys `agent-endpoint[mcp]`, `agent-endpoint[a2a]`, and the ENSIP-25 key). `toName` is the DNS-encoded name (use `cast`/viem `packetToBytes`):
   `cast send $RESOLVER "authorizeTextRoles(bytes,string,address,bool)" <dns-encoded guard-01.darwindesk.eth> "agent-context" $AGENT true --private-key $DEPLOYER_PRIVATE_KEY --rpc-url $RPC`
   Or let the adapter build one multicall: `new EnsV2Adapter({... resolverKind:"permissioned", dryRun:true}).grantRecordEditRole(...)` and send the returned `to`/`data`.
9. Set records (node = `cast namehash guard-01.darwindesk.eth`):
   - ENSIP-26: `agent-context`, `agent-endpoint[mcp]`, `agent-endpoint[a2a]`
   - ENSIP-25: `agent-registration[<erc7930_registry>][<agentId>]` = `1` [U: the erc7930 registry string and agentId come from your ERC-8004 registration, not covered here]
   `cast send $RESOLVER "setText(bytes32,string,string)" $NODE "agent-endpoint[mcp]" "https://..." --private-key ...`
10. Prune scout-03: first clear its endpoint (`setText(node, "agent-endpoint[mcp]", "")`), then
    `cast send $SUBREG "unregister(uint256)" $(cast keccak scout-03 | cast to-dec) --private-key $DEPLOYER_PRIVATE_KEY --rpc-url $RPC`
    The adapter's `pruneSubname` only unregisters; it does not clear text records (spec I3 wants the mcp record cleared, so do that first or add it).
11. Verify: run `node scripts/ens-check.ts` with `ENS_KNOWN_NAME=guard-01.darwindesk.eth`.

## Not verified
- ENSIP-25/26 key syntax beyond the strings in the brief (ENSIP-28/31 skipped as instructed).
- Adapter write paths were only unit-tested against a mocked client, never simulated against a real registered name.
- Whether `viem` `getEnsText` handles records stored in a PermissionedResolver (works for nick.eth, which is a different resolver).
- Fallback from the spec (ens-cli subprocess) not built.
