# The IceRoot chain's formats

`@iceroot-network/sdk/id` is the SDK's interface to the IceRoot chain's own formats: ML-DSA-65 keys, Bech32m addresses, ROOT amounts with 18 decimals, the transactions the chain accepts, and the client of the node API (version 2). It is computed by the SDK's Rust core in WebAssembly, so its results are those of native Rust, in a second WebAssembly module of its own: an application that never imports this entry never fetches, compiles or instantiates it (see Loading the module, below). The Rust crate is `iceroot-sdk-id`; the TypeScript names are parallel to it.

- **Keys stay in the module.** An `IdKey` holds a secret key in WebAssembly memory. JavaScript receives the public key, the key id, the node id and the address; it signs through the key and has no way to read a seed back. `release()` wipes the key.
- **Amounts, nonces, heights and chain ids are `bigint`** (or a decimal string where noted). Bytes are `Uint8Array` or lowercase hex text.
- **Answers of the node are in the node's own field names** (the specification's `snake_case`). Nothing renames them.
- **Every refusal is an `IceRootError`** with a stable code. The classes of this page's codes are exported by `@iceroot-network/sdk/id`; the codes the other pages share keep their classes from the root.

## Loading the module

The root entry's `init()` loads the package's first module and never this one. This entry has its own `initId(source?)`, `initIdSync(bytes)` and `isIdInitialized()`, which do for the ID module what `init`, `initSync` and `isInitialized` do for the first: `await initId()` fetches `iceroot_sdk_id_bg.wasm` next to the build (or takes a URL, a `Response`, bytes or a compiled module), is idempotent, and rejects with `WasmLoadFailed` when the module cannot be fetched or compiled. A call of this entry before the module is loaded throws `SdkNotInitialized`. The Node build loads the module when this entry is imported, so no call is needed there. The two modules share no memory and no state: a profile or a key of one is never passed to the other, and an application that uses both calls both `init()` and `initId()`.

<!-- sample: verified 0.1.0 -->
```ts
import { init } from "@iceroot-network/sdk";
import { initId, isIdInitialized } from "@iceroot-network/sdk/id";

await init();                  // the first module, for the root entry's functions
await initId();                // the ID module, for this entry's functions
const ready: boolean = isIdInitialized();
```

## Keys, addresses and amounts

`profiles.idDevnet()` uses the DNS preset for chain 27668 with the `tice` prefix: the relay at `https://api-devnet.iceroot.com/api` and the indexer at `https://api-devnet.iceroot.com/indexer/api`. Pass relay and indexer options to use a custom devnet. The `presets` export lists all three DNS endpoints (the same paths on each network) and chain identities. `profiles.idTestnet()` is the public testnet, chain 17668, in the same way. To use a relay of your own on the testnet, give it to `profiles.idDevnet` with `chainId: "17668"`. `profiles.idMainnet()` throws `InvalidProfile` until launch.

Account keys come from a recovery phrase at `m/44'/1'/account'/0'/index'`. Validator, second and multisig member keys come from a 32-byte seed.

<!-- sample: verified 0.1.0 -->
```ts
import { profiles } from "@iceroot-network/sdk";
import { IdAddress, IdKey, Root } from "@iceroot-network/sdk/id";

const profile = profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] });
const phrase: string = process.env["RECOVERY_PHRASE"] ?? "";
const key = IdKey.fromPhrase(phrase, profile, { account: 0, index: 1 });
const address = key.address("tice");                     // tice1... (the main network's prefix is ice)
const bytes = IdAddress.bytes("tice", address);           // the 32 bytes; a refusal is InvalidAddress
const amount = Root.parse("1.5");                         // 1500000000000000000n
const shown = Root.format(amount, { maxFraction: 2 });    // "1.5"
key.release();
```

`InvalidAddress` keeps the specification's reason in `details.reason` (`mixed_case`, `bad_format`, `bad_checksum`, `wrong_network`, `bad_length`, `bad_padding`, in the order the specification checks them) and the problem it falls under in `reason`.

## The chain

An `IdChain` is the network description (`network.json`) read strictly and checked against the profile: the address prefix always, the coin type when the description states one, the chain id and genesis hash when the profile pins them (`ChainMismatch`). `chain.profile` is the profile with the identity pinned.

## Building and signing

An `IdBuilder` holds what the transactions of one account at one nonce share. Each method makes an `IdDraft` whose id, signing payload and fee are fixed before anyone signs. Each signer makes a witness entry (offline, in any order), and `attach` puts the entries together into the `IdTransaction` that Heartwood's decoder accepts. `sign` does both for keys held here.

`transfer` accepts up to 256 recipients. Use `transferAsset` with the asset id and the amounts in that asset's base units. Apply `withRelayMilestone` to the builder using a checked session to enable asset transfers when the relay's milestone allows them. The fee is paid in ROOT.

Use `burn` with an amount of ROOT in base units, `vote` with validator names and basis points, and `nameRegister` with the name to register. An empty vote withdraws the current vote.

Use `draft.preview(hrp, key)` to read the transaction before signing. A name holder can preview and sign a `NameAuthorization`, then send the output of `toFields(chain)` to the claimant, who imports it with `NameAuthorization.fromFields` before calling `nameClaim`. Tauri wallets can draft, preview and sign these operations with `IdWallet` from `@iceroot-network/sdk/tauri`.

<!-- sample: verified 0.1.0 -->
```ts
import { profiles } from "@iceroot-network/sdk";
import { FeeSchedule, IdBuilder, IdChain, IdKey, IdTransaction, Root } from "@iceroot-network/sdk/id";

declare const networkJson: string;                        // the network description of the chain
const profile = profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] });
const chain = IdChain.load(profile, networkJson);
const key = IdKey.fromPhrase(process.env["RECOVERY_PHRASE"] ?? "", chain.profile, { index: 1 });

const builder = IdBuilder.create(chain, FeeSchedule.firstMilestone(), key.address(chain.hrp), 1n, { memo: "hello" });
const draft = builder.transfer([{ address: key.address(chain.hrp), amount: Root.parse("1.5") }]);
console.log(draft.id, draft.summary.fee, draft.summary.feeFloor);   // the id is known before signing

const signed = draft.sign(key);                           // or draft.witness(member, key) on each signer's device
const read = IdTransaction.decode(signed.bytes).summary(chain.hrp);
console.log(read.kind, read.carriedKey, signed.hex.length);
key.release();
```

| Builder method | Transaction |
|---|---|
| `transfer(outputs)` | 1 to 256 recipients of ROOT |
| `transferAsset(asset, outputs)` | 1 to 256 recipients of the selected asset. The fee is paid in ROOT. |
| `burn(amount)` | a burn of ROOT |
| `burnAsset(asset, amount)` | a burn of a native asset, which leaves its supply; `burnAsset("ROOT", amount)` is the ROOT burn, the same as `burn(amount)` |
| `vote(entries)` | 20 to 53 validators with 1 to 500 basis points each, summing to 10,000; no entries withdraws the vote |
| `secondKeyRegister(key)`, `keyRotate(target, key)` | a second key, or a new account or second key; the key is `builder.prove(role, key)`, its proof of possession |
| `multisigRegister(threshold, members)` | the account becomes `threshold` of the members' public keys; each member signs with `draft.witness(member, key)` |
| `nameRegister(name)`, `nameClaim(authorization, nonce, height)` | a name for the account; or a claim of a name its holder authorized with `NameAuthorization` |
| `shareDeclare(basisPoints, days, payout)` | a validator's reward-sharing terms |
| `validatorRegister(name, consensus, node)`, `validatorUpdate(slot, key)`, `validatorResign(kind)` | a validator, its keys, its resignation (`temporary`, `permanent`) and its revocation (`revoke`). The Node build only: the browser's build has none of them, see below. |
| `assetCreate(spec)`, `assetMetadataUpdate(asset, metadata)` | a native asset, and the pointer to its document (`null` removes it) |
| `authorityPropose(asset, holder)`, `authorityAccept(asset)`, `authorityCancel(asset)`, `authorityRenounce(asset)` | the hand-over of an asset's authority, and the end of it |
| `assetExit(asset, amount)` | units that leave IceRoot for another chain; the builder's `memo` names the destination and is required |
| `timeLockTransfer(asset, entries)`, `timeLockClaim(asset, lockIds)` | up to `timeLocks.maxEntries` entries held for a recipient until a slot, and the claim of unlocked ones |
| `htlcLock(asset, terms)`, `htlcClaim(asset, lockId, secret)`, `htlcRefund(asset, lockId)` | a hash time-locked transfer, its claim with the secret and the sender's refund once the expiry is final |
| `swap(offer)` | the taker's side of a swap: it takes a maker's signed offer |

`IdBuilder.forCeremony` builds the transactions of a genesis block under an `IdCeremony`: every signature and proof is bound to the ceremony id, and the fee is 0.

`FeeSchedule` holds the fee floor's values: from the first milestone, from a `/network/configuration` answer (the tip's), or from a `/network/fees` answer (the next block's, the one that judges the transaction). `FeeSchedule.floor` and `signingFacts` also take an optional `FeeFloorDetail` (`{ burnsRoot?: boolean; entries?: number }`) for operations whose floor depends on more than their kind: pass `{ burnsRoot: false }` for a burn of another asset than ROOT, and `{ entries }` for a multi-entry time-locked transfer (without `detail`, they assume a ROOT burn and one entry). A fee below the floor is `FeeBelowFloor` with `details.floor` and `details.fee`.

### Wallet draft methods

The TypeScript package exposes the operations through the WebAssembly-backed `IdBuilder` and `NameAuthorization` classes. Tauri wallets use `IdWallet` with a connected link and a key handle.

| Operation | TypeScript package | Tauri `IdWallet` |
|---|---|---|
| Send ROOT to one or more recipients | `IdBuilder.transfer` | `draftTransfer` |
| Send an asset to one or more recipients | `IdBuilder.transferAsset` | `draftAssetTransfer` |
| Burn ROOT, or an asset | `IdBuilder.burn`, `burnAsset` (`"ROOT"` is the ROOT burn) | `draftBurn`, `draftBurnAsset` (`"ROOT"` is the ROOT burn) |
| Create an asset, change its metadata | `assetCreate`, `assetMetadataUpdate` | `draftAssetCreate`, `draftAssetMetadataUpdate` |
| Hand over an asset's authority | `authorityPropose`, `authorityAccept`, `authorityCancel`, `authorityRenounce` | `draftAuthorityPropose`, `draftAuthorityAccept`, `draftAuthorityCancel`, `draftAuthorityRenounce` |
| Exit an asset to another chain | `assetExit` | `draftAssetExit` |
| Time-locked transfer and claim | `timeLockTransfer`, `timeLockClaim` | `draftTimeLockTransfer`, `draftTimeLockClaim` |
| Hash lock, claim and refund | `htlcLock`, `htlcClaim`, `htlcRefund` | `draftHtlcLock`, `draftHtlcClaim`, `draftHtlcRefund` |
| Swap: make an offer, sign it, take it | `IdOffer.create`, `IdOffer.sign`, `IdBuilder.swap` | `draftOffer`, `offerSign`, `draftSwap` |
| Second key, rotation, multisig | `secondKeyRegister`, `keyRotate`, `multisigRegister` | `draftSecondKeyRegister`, `draftKeyRotate`, `draftMultisigRegister` |
| Set or withdraw a vote | `IdBuilder.vote` | `draftVote` |
| Register a name | `IdBuilder.nameRegister` | `draftNameRegister` |
| Authorize a name claim | `NameAuthorization.create`, then `NameAuthorization.sign` | `draftNameAuthorization`, then `signNameAuthorization` |
| Claim a name | `IdBuilder.nameClaim` | `draftNameClaim` |
| Validator: register, update, resign, revoke, declare a share | `validatorRegister`, `validatorUpdate`, `validatorResign`, `shareDeclare` | `draftValidatorRegister`, `draftValidatorUpdate`, `draftValidatorResign`, `draftShareDeclare` (desktop builds of the plugin only; the Node build of the web entry has the builders, a browser build has none) |

Show the draft preview before signing. In Tauri, pass the confirmed transaction draft's handle to `IdWallet.sign`. Pass a confirmed authorization draft's handle to `IdWallet.signNameAuthorization` and give its returned JSON to the claimant for `IdWallet.draftNameClaim`. An authorization is valid while the holder's nonce matches and the next block height is below its expiry.

## The asset release

From the asset release on, an account can hold, send, lock, swap and burn native assets besides ROOT. Every transaction of the release pays its fee in ROOT, and every amount of an asset is in the asset's own base units (the decimals are in the asset's record; ROOT's asset id is `ROOT_ASSET_ID`, 64 zeros).

**Switch it on from the relay.** The builders of the release refuse (`BuildRefused`, problem `not-in-force`) until the builder knows the network accepts them: call `builder.withRelayMilestone(session)` with a checked session, and the milestone's switches, the time-lock bounds and the hash-lock minimum come from the relay itself. `session.milestoneFacts()` shows them, and `relay.capabilities()` has `assets`, `time-locks`, `htlc` and `swaps` on exactly when the milestone switches each on.

**Fees.** The floor of each type is the base rate with the milestone's per-type surcharge: an asset creation, a metadata update, an authority proposal, a time-locked transfer and a hash lock carry one, a claim, a refund, a swap and an exit do not. `draft.preview(hrp, key).feeFloor` is the fee the transaction pays.

**What a draft tells.** `draft.createdAsset` is the id an asset creation will have; `draft.escrowIds` are the ids of the locks a time-locked transfer opens (one per entry, in the order of the entries) or the one lock a hash lock opens (its own transaction id). A claim or a refund names these ids.

<!-- sample: verified 0.1.0 -->
```ts
import { profiles } from "@iceroot-network/sdk";
import { IdBuilder, IdChain, IdHtlc, IdKey, IdRelay, FeeSchedule } from "@iceroot-network/sdk/id";

const profile = profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] });
const relay = await IdRelay.connect(profile, "http://127.0.0.1:4003/api");
declare const chain: IdChain;
declare const key: IdKey;
declare const recipient: string;
const sender = key.address(chain.hrp);
const details = await relay.request("accountDetails", { address: sender });
const fees = FeeSchedule.fromNextBlockFees(await relay.request("networkFees", {}));
const builder = IdBuilder.create(chain, fees, sender, BigInt(details.nonce) + 1n).withRelayMilestone(relay.session);

const create = builder.assetCreate({ name: "Test Coin", symbol: "TSTX", decimals: 6, supply: 1_000_000_000n });
console.log(create.createdAsset, create.preview(chain.hrp, key).detail);   // show it, then:
const signed = create.sign(key);
// Store `signed.hex` before sending; on a lost answer or server error, resend it instead of building a new transaction.
const answer = await relay.request("submit", { transactions: [signed.hex] });
const invalid = answer.invalid.find((entry) => entry.index === 0);
const refusal = invalid?.error.details?.["refusal"];
const sent =
  answer.accepted.some((entry) => entry.hash === signed.id) ||
  ((refusal === "already_in_pool" || refusal === "already_confirmed") && invalid?.transaction_identifier?.hash === signed.id);
if (!sent) throw new Error(`submission did not confirm admission for ${signed.id}`);

// A hash lock: keep the secret until the other side has locked too.
const secret = IdHtlc.newSecret();
const lock = IdBuilder.create(chain, fees, sender, BigInt(details.nonce) + 2n)
  .withRelayMilestone(relay.session)
  .htlcLock(create.createdAsset ?? "", { recipient, amount: 1_000_000n, hashLock: IdHtlc.hashLock(secret), expiryHeight: 100_000 });
console.log(lock.escrowIds);
```

### Native assets

`assetCreate({ name, symbol, decimals, supply, metadata?, distribution? })` creates an asset: the whole supply is credited at the creation, the `distribution` (up to 256 addresses) takes its units and the creator keeps the rest. The symbol is 1 to 12 characters of `A-Z` and `0-9`, and the id is the hash of the creation, so show it, and never rely on the symbol, which proves nothing. `assetMetadataUpdate(asset, { uri, contentHash } | null)` changes or removes the pointer to the asset's document while the asset has an authority. The authority is handed over in two steps: `authorityPropose(asset, holder)` by the holder, `authorityAccept(asset)` by the proposed account, `authorityCancel(asset)` to take a proposal back, and `authorityRenounce(asset)` to give it up for good (the metadata is then frozen). `transferAsset` and `burnAsset` use the asset's base units.

`assetExit(asset, amount)` burns units that leave IceRoot for another chain. The chain does not read the memo or check the destination: a memo that names none or a wrong one loses the units for good, and nothing refunds them. The builder therefore refuses an exit without a memo that names the destination (`BuildRefused`, problem `exit-needs-memo`, also for a memo of blanks), so pass `{ memo }` to `IdBuilder.create` and show the destination in full before signing. ROOT does not exit (`root-cannot-exit`).

### Time locks

`timeLockTransfer(asset, entries)` holds each entry `{ address, amount, unlockSlot }` in escrow for its recipient until the slot (the seconds after the network's epoch divided by the block time). It needs 1 to `timeLocks.maxEntries` entries, each at least `timeLockMinEntryWholeUnits` whole units of the asset, and an unlock slot after the current round (the node refuses one inside the round: `unlock_not_in_future`). `builder.checkTimeLockMinimum(decimals, entries)` checks the minimum without building (`time-lock-entry-below-minimum`). The recipient claims unlocked entries with `timeLockClaim(asset, lockIds)`.

The incoming locks of an account are the node's `accountLocks` answer: `relay.request("accountLocks", { address, role: "recipient" })` lists the open locks with `claimable_now`, `role: "sender"` the outgoing ones, and `relay.request("lock", { lockId })` shows one lock (its state, its unlock slot or its expiry, the secret once revealed; an unknown id returns `NodeError` with code `2006`, HTTP 404, `details.message === "lock_not_found"`, not retriable). `accountDetails` and `accountAllBalances` carry the same locks as `locks.as_recipient` and `locks.as_sender`. When the asset layer is in force, transaction views also carry `metadata.asset_totals` ordered by asset id.

### Hash locks

`IdHtlc.newSecret()` makes a secret (64 hex digits) and `IdHtlc.hashLock(secret)` its lock. `htlcLock(asset, { recipient, amount, hashLock, expiryHeight })` locks units for the recipient, who claims them with `htlcClaim(asset, lockId, secret)` (the claim makes the secret public) until the sender takes them back with `htlcRefund(asset, lockId)`, which the node takes once the expiry is final. The expiry must be at least `htlc.minLockBlocks` blocks after the next block: `builder.checkHtlcExpiry(nextHeight, expiryHeight)` checks it (`htlc-expiry-too-soon`, with `details.earliest`). For a swap with another chain the first lock must expire after the second, with a margin of finality rounds, never a gap of one block.

### Swaps

The maker prepares an `IdOffer` (`IdOffer.create(chain, { maker, give, want, expiryHeight, makerNonce })`), shows `offer.preview()`, and signs it: `offer.sign(key)` makes an `IdSignedOffer`, whose `toFile()` is a portable JSON file. `makerNonce` is the maker's **confirmed** nonce (the `nonce` of `accountDetails`, or `signingFacts(...).confirmedNonce`; not the next one): the offer lapses at once when its maker sends any transaction. The taker reads the file with `IdSignedOffer.fromFile(chain, file)`, shows `summary()` (both sides with their asset ids, the maker, the expiry and the nonce), checks that the offer is still open with `checkOfferExpiry(nextHeight, expiryHeight)` (`offer-expired`), and builds `builder.swap(offer)`; the taker cannot be the maker (`swap-self-trade`). The module does not verify the maker's signatures (that would add most of its size again): the node does when the swap is submitted. The offer's `give` and `want` may be ROOT (`ROOT_ASSET_ID`) or any asset.

### Keys and signers

`secondKeyRegister`, `keyRotate` and `multisigRegister` change who signs for an account, and the sender stays the account's address. After a rotation, with a second key or with a multisig record, the account's next transaction needs the keys the record names, in their member numbers, and its fee is worked out for exactly those witness entries. `planSigners(accountDetails, hrp, keys)` finds them: it reads the node's `accountDetails` answer and the keys the wallet holds, and answers the sender, the state (`none`, `key`, `key_and_second`, `multisig`), the `signers` for `draft.sign` and the builder `options` (`{ signers: [0, 1] }` when more than the account key signs). It refuses with `BuildRefused` (problem `missing-signers`) when the keys held are not enough. Read the details again once a key operation is confirmed, and plan again.

<!-- sample: verified 0.1.0 -->
```ts
import { FeeSchedule, IdBuilder, IdChain, IdKey, IdRelay, planSigners } from "@iceroot-network/sdk/id";

declare const relay: IdRelay;
declare const chain: IdChain;
declare const keys: readonly IdKey[];       // the keys this wallet holds for the account
declare const address: string;
const details = await relay.request("accountDetails", { address });
const plan = planSigners(details, chain.hrp, keys);
const fees = FeeSchedule.fromNextBlockFees(await relay.request("networkFees", {}));
const builder = IdBuilder.create(chain, fees, plan.address, BigInt(details.nonce) + 1n, plan.options);
const signed = builder.transfer([{ address: plan.address, amount: 1n }]).sign(plan.signers);
console.log(signed.hex.length);
```

### History

**Sealing is not active on any network.** Call `relay.request("networkOptions")` and `indexer.request("networkOptions")` separately. Each checked session remembers the versions its own server advertises in memory. Only a server listing `1` in `history_versions` gets `history_version: 1` on `block`, `blockTransaction` and indexer `searchTransactions`. The optional argument `historyVersion: 1` cannot override the server's options. Pool reads always omit the field.

A read can also start without options. If a block or search page needs a version, the client refreshes options and retries the read once if version 1 is advertised. A downgrade clears the version and returns the error immediately. For HTTP 400 code 1000 on the field `history_version`, `NodeError.historyRefusal` gives `history_version_required` or `unknown_field`. The original `details.refusal` and `details.field` remain available. When driving a session directly, decode `networkOptions` on that session before preparing the read again.

Check each transaction separately. A page may contain both `full` and `sealed` rows. History v1 supplies `activity.witnessStatus`, `activity.witnessDigest` and, for a first send carrying a public key, `activity.carriedKey`. A sealed row has no witness or signed bytes even with `includeRaw: true`. Its original `activity.size` is `null` when unknown. Use the body and operations for display. Never submit or decode `metadata.unsigned` as a signed transaction. `IdTransaction.decode(view)` checks the signed bytes against the row's id and throws `SealedTransaction` on a sealed row.

`readActivity(view)` reads a transaction as the node shows it (a block's `transactions`, a `blockTransaction` or `mempoolTransaction` answer, a row of the indexer's `searchTransactions`) and gives the kind, the sender, the fee, the memo, the typed fields of the operation as `detail` (amounts and heights as `bigint`, assets and counterparties as the node names them) and every balance change with its asset, symbol and decimals. `activity.of(address)` is what one account got and gave: its role (`sender` or `counterparty`) and the net change by asset. `isBlockLevel(view)` tells the block's own entry apart, which has no sender: the producer's reward and the payments to the Development and Ecosystem Funds, which the API calls `donations`. The same `detail` is on `draft.preview` and on a decoded `IdTransaction.summary`, so a wallet shows a transaction before and after in the same words; `IdTransaction.decode(bytes, session)` reads the asset group under the milestone of a checked relay.

<!-- sample: verified 0.1.0 -->
```ts
import { IdRelay, isBlockLevel, readActivity } from "@iceroot-network/sdk/id";

declare const relay: IdRelay;
declare const me: string;
await relay.request("networkOptions");
const block = await relay.request("block", {});
for (const view of block.block.transactions) {
  if (isBlockLevel(view)) continue;
  const activity = readActivity(view);
  const mine = activity.of(me);
  const size = activity.size === null ? "unknown size" : `${activity.size} bytes`;
  if (mine === undefined) continue;
  for (const change of mine.net) {
    console.log(activity.kind, size, mine.role, change.symbol, change.amount, "counterparties:", activity.counterparties);
  }
}
```

### Errors of the release

A refusal of a builder is `BuildRefused`, and the Rust SDK gives each rule its own name in `details.problem`: `nonce-zero`, `nonce-exhausted`, `signers`, `witness-members`, `missing-signers`, `not-in-genesis`, `genesis-fee`, `claim-not-first`, `claimant-mismatch`, `foreign-authorization`, `self-claim`, `no-authorization`, `authorization-members`, `stale-authorization`, `authorization-expired`, `milestone-unset`, `not-in-force` (the release is not on), `asset_not_accepted` (an asset transfer or burn before the asset release), `exit-needs-memo` (a memo that is empty, blank or shows nothing), `root-cannot-exit`, `burn-below-minimum` (a burn of ROOT under the network's minimum, with `amount` and `minimum`), `htlc-expiry-too-soon` (with `expiry` and `earliest`), `offer-expired` (with `expiry` and `height`), `time-lock-entry-below-minimum`, `witness-verify` and `offer-signature` (with `reason`: `witness_members`, `bad_signature` or `unavailable`), `offer-maker`, `swap-self-trade`, `swap-too-large`, `offer-file:<code>` (an offer file the specification refuses, with the specification's `code`), `builder` (with `details.reason`) and `other` for a rule of a later release. The error reads them as typed values: `error.problem` is the name (`BuildRefusalProblem`), and `error.refusal` is a union on `problem` with the fields of each rule (`BuildRefusal`), so `if (error.refusal.problem === "htlc-expiry-too-soon") { error.refusal.earliest }` type-checks.

A value out of range (an expiry above 2^32 - 1, an unlock slot, the decimals) is `InvalidArgument` before it reaches the builder. The node's own refusals of a submission (`unlock_not_in_future`, `htlc_not_expired`, `witness_members`, `key_in_use`, ...) arrive in the `invalid` list of the `submit` answer with the node's `details.refusal`. `already_in_pool` and `already_confirmed` there (when `transaction_identifier.hash` matches the submitted transaction's id) mean that this very transaction was sent before, not that it failed. An answer that does not give a verdict for the submitted transaction (including `already_in_pool` or `already_confirmed` without its id, or naming another hash) leaves the outcome unknown. When `submit` throws anything other than a rate limit (`RateLimited`) or a node error below HTTP 500 (`Node` with `details.status` in 400 to 499), such as no answer, a timeout, a server error or an unreadable answer, the node may have the transaction: send the same signed transaction again, which is applied only once, and never build a new one. A refusal of a repeated send does not settle the first one: look the transaction up before you build a new one. A real wallet stores the signed transaction before it sends it, so closing or reloading while the answer is missing does not lose it.

### Validators are for the desktop

The validator's own operations (`validatorRegister`, `validatorUpdate`, `validatorResign` with `temporary`, `permanent` or `revoke`, and `shareDeclare`) are for a desktop wallet or a node operator's tool. Mobile and browser wallets offer none of them, and the code of a browser build does not hold them:

- The Rust bindings keep the validator's builders and the proofs of a validator's keys behind the cargo feature `validator-builders`. The package builds its ID module twice: for the Node entry with the feature on, and for the browser's builds, the web entry (`dist/web`, which bundlers use) and the classic script (`dist/iife`), with it off. The browser's `iceroot_sdk_id_bg.wasm` has no export of them (the build and `npm run check:size` look for the names in every file of the browser's builds), `IdBuilder` has no such method there, and `prove("consensus", key)` and `prove("node", key)` are refused with `InvalidArgument`. The reading of a validator's operations in a history stays: a wallet shows them, it does not make them.
- The declarations follow the build: the `node` condition of `@iceroot-network/sdk/id` has `shareDeclare`, `validatorRegister`, `validatorUpdate` and `validatorResign` on `IdBuilder`, the default declarations do not.
- The Tauri plugin compiles the commands `id_draft_validator_register`, `id_draft_validator_update`, `id_draft_validator_resign` and `id_draft_share_declare` only for desktop targets, and a desktop application grants the matching `allow-id-draft-validator-*` permissions to itself; a phone build has no such command, and `profile_capabilities` has `validator-registration`, `validator-resignation` and `share-declare` off there.

A wallet that targets the browser or a phone does not call the matching builder or `IdWallet` method, and does not show the control.

## Messages and sign-in (version 2)

`IdMessages.sign(key, chain, message)` signs text with ML-DSA-65 over the off-chain message tag, the chain id, the genesis hash and the SHA-256 of the text, so a message signature is bound to one chain and can never pass as a transaction's. It is the plain path, and it refuses any text that parses as a sign-in message, of version 1 or version 2, whatever its origin, account, network or time, with `InvalidArgument` (`details.reason` says a sign-in message is signed only for the page that asks for it). A site therefore cannot get a sign-in signed through it.

A sign-in message of version 2 has thirteen lines: the title, `Version: 2`, the origin, `URI` (the origin and `/login`), the chain's network name, `Algorithm: ml-dsa-65`, the public key (3,904 hexadecimal digits), the address (`tice1...` or `ice1...`), a 64-digit nonce, the issue and expiry times, and the two fixed intent lines. The server builds it with `IdSignIn.build`. The wallet checks it with `IdSignIn.parse` before the holder is asked, and signs it with `IdSignIn.sign`, which checks it again where the key signs: the origin of the asking page as the browser reports it, the key's own public key and address, the network and the times. A refusal is `InvalidSignIn` with `details.reason`: `format`, `field`, `origin`, `network`, `identity`, `mismatch` or `expired`. The server checks the message again with `IdSignIn.parse`, compares the nonce with the one it issued, and verifies the signature with the Rust SDK (`iceroot_sdk_id::signin::verify`): this module signs but does not verify ML-DSA-65 signatures, which would add about 600,000 bytes to the WebAssembly module.

<!-- sample: verified 0.1.0 -->
```ts
import { profiles } from "@iceroot-network/sdk";
import { IdChain, IdKey, IdSignIn } from "@iceroot-network/sdk/id";

declare const networkJson: string;                        // the network description of the chain
const chain = IdChain.load(profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] }), networkJson);
const key = IdKey.fromPhrase(process.env["RECOVERY_PHRASE"] ?? "", chain.profile);
const origin = "https://validators.example";              // on the server: the site's own origin

// The server builds the challenge for the account that asks.
const now = new Date();
const message = IdSignIn.build(chain, {
  origin,
  publicKey: key.publicKey,
  nonce: "00".repeat(32),                                 // 32 random bytes, used once
  issuedAt: now,
  expiresAt: new Date(now.getTime() + 300_000),
});

// The wallet signs it only for the page that asks, as the browser reports its origin.
const signed = IdSignIn.sign(key, chain, message, { origin, now });

// The server checks the message again and the nonce it issued, then verifies the signature
// natively (the Rust SDK).
const fields = IdSignIn.parse(chain, message, {
  origin,
  publicKey: key.publicKey,
  address: key.address(chain.hrp),
  now,
});
console.log(fields.nonce, fields.address, signed.signature.length);
key.release();
```

## The node API (version 2)

The client is sans-IO: `IdSession` prepares each call and decodes each answer, and the host sends the request. An unchecked relay can only be asked for its configuration (`RelayNotChecked` otherwise), and a relay of another chain is refused with `WrongChain` before anything else of it is used. `IdRelay` sends the calls through a transport (`fetch` by default): it keeps to the node's request allowance, follows no redirect, and answers an HTTP 429 once. It waits the node's `Retry-After` (else 2 seconds, never more than a minute) and sends again; a second 429 or a longer wait is the typed `RateLimited` error with `details.retryAfterSeconds`.

<!-- sample: verified 0.1.0 -->
```ts
import { profiles } from "@iceroot-network/sdk";
import { IdRelay, signingFacts, FeeSchedule } from "@iceroot-network/sdk/id";

const profile = profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] });
const relay = await IdRelay.connect(profile, "http://127.0.0.1:4003/api");
declare const address: string;
const details = await relay.request("accountDetails", { address });
const fees = FeeSchedule.fromNextBlockFees(await relay.request("networkFees", {}));
const facts = signingFacts(details, [], fees, "transfer", 5426, 1);   // the next nonce, the confirmed nonce (for an offer), whether the key is carried, the floor
console.log(facts.nonce, facts.carriesKey, facts.feeFloor);
```

A node's own error is `NodeError` (code `Node`) with the table's `retriable` flag: a client reads the flag, and the node's wording is advice (for example `lock_not_found`, code `2006`, HTTP 404, not retriable, when `/lock` does not know an id). The operations are `networkStatus`, `networkOptions`, `networkConfiguration`, `networkFees`, `block`, `blockTransaction`, `mempool`, `mempoolTransaction`, `accountBalance`, `accountAllBalances`, `accountDetails`, `submit`, `validatorList`, `validator`, `validatorVoters`, `roundValidators`, `name`, `assetList`, `asset`, `assetExits`, `lock` and `accountLocks`.

Paged calls take an optional `page` object `{ offset?, limit? }`: an omitted `offset` defaults to `0`, an omitted `limit` defaults to `100`, and an explicit `limit` of `0` is refused with `InvalidRequest`.

`networkStatus` reports `sync_status.stage` (`"idle"`, `"syncing"`, `"upgrade_required"`, or a stage a later release adds) alongside `current_index`, `target_index` and `synced`. Validator records on `/validator` and `/validator/list` carry optional `resignation` details on automatic temporary resignations, `vote_offline` (whether this relay would refuse a vote naming the validator under its offline rule; absent when unknown), `ranking.within_cutoff` (with `ranking.seated` as its deprecated alias) and `attestation.release` (prefer over `software_version` when present). On slot-based chains, `/round/validators` entries also carry `consensus_key_id`, `vote_weight` and `ranking_rank`.

## Finality

A network can enforce finality: a block at or below the finalized height is never reverted. On such a network the status carries `metadata.finalized_height`, every block carries `metadata.finalized`, and every transaction in a block carries `metadata.finalized`. A transaction in the pool has no such member, and a network that does not enforce finality has none of them. The SDK never supplies one: a missing `finalized` is not `false`, and it is never read as `true`.

The relay serves the figures behind these members on routes of their own (the indexer answers them `not_supported`): `finalityStatus` (the tally's finalized height, its lag and its counters, in the shadow mode and in the enforced mode), `finalityStall` (the level `ok`, `stalled` or `paused`, which is the chain's own state and is shown apart from the state of the connection to a relay), `finalityValidator` (whether a validator holds a seat, its ranks, its jail and its pending change), `finalityElection` (one page of the ranking of the round's election check; read several pages by comparing the stamps and starting again when the round changed) and `finalityConfiguration` (whether the milestone values enforce finality, and the values in force). Each is an operation of `IdSession.prepare` and a method of `IdRelay`. The `seated` member of the `validator` route keeps its old meaning, a rank within the seats; the seat is `finalityValidator(...).seated`.

`relay.capabilities()` is the profile's capabilities with `finality` on exactly when `finalityConfiguration` says the rules are enforced. It is off in the shadow mode and on a network that does not lift the finality fields. For now it is read from the relay's own answer.

`relay.waitFinal(transaction, options)` waits until a transaction is final. It owns the sleeping around `IdFinalityWait`, a state machine that never sleeps, and it asks for what the machine names: the transaction in the pool, in its block, and the finalized height. Only the transaction's own view, read in its block, makes it final; the finalized height only says when to read it again. A block that was replaced is noticed when the finalized height reaches it or the tip falls below it, which is a delay and never a wrong answer.

<!-- sample: verified 0.1.0 -->
```ts
import { profiles } from "@iceroot-network/sdk";
import { IdIndexer, IdRelay } from "@iceroot-network/sdk/id";

const profile = profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] });
const relay = await IdRelay.connect(profile, "http://127.0.0.1:4003/api");
const indexer = await IdIndexer.connect(profile, "http://127.0.0.1:4004/api");
declare const transaction: string;
const result = await relay.waitFinal(transaction, {
  indexer,                    // asked where the transaction went once the pool lets go of it
  events: indexer.events(),   // dedicated stream for this wait alone; it polls if the stream ends
  intervalMs: 2000,
  timeoutMs: 5 * 60_000,
});
if (result.final) {
  console.log("final in block", result.block.index);
} else {
  console.log("not final:", result.reason);   // "notEnforced", "blockUnknown" or "timeout"
}
```

A network that does not enforce finality ends the wait with the reason `notEnforced`, never as "not final yet" and never as final. The pool does not say where a transaction went and the relay has no route from a transaction's id to its block, so once the pool lets go the wait asks the indexer's search; without an indexer, start from the block you know (`block` in the options) or the wait ends with `blockUnknown`. Give `events` a stream of its own (`indexer.events()`): the wait reads it and closes it when the wait ends, and refuses an `IdEventStream` that is already being read or was already read with `InvalidArgument` before sending any request; if the stream ends or fails during the wait, the wait carries on by polling. An error that repeating the request does not mend (another chain, a route the process does not serve, or a node error that contradicts its HTTP status) is thrown with its code; a transport failure is thrown as it is; an HTTP 429 that names a wait is waited out; a node that is syncing or unavailable is asked again, and so is a non-node-error HTTP 502, 503 or 504 page from a web server in front of the relay. `signal` ends the wait with its reason, and `timeoutMs` ends it with the reason `timeout`, each also while a request is in flight: an answer that arrives after the deadline is not used, and a request that is already on its way is not cancelled by the wait (give the transport its own timeout or signal to stop it). The flag is the relay's word: it is not a proof that a client who distrusts its relay can check.

A sealed transaction still requires its own `metadata.finalized: true` in a block lookup. The wait handles negotiation internally. Send the exact target returned for each step, which can include `/network/options` on either server.

A host with a transport of its own drives `IdFinalityWait` itself: `IdFinalityWait.start(transaction)` (or `IdFinalityWait.inBlock(transaction, block)`), then `next()` says what to ask, `request(session)` gives the request, and `feed(response)` reads the answer as the transport got it. The state machine holds no clock and no connection.

## The indexer

The indexer answers the searches a relay cannot: transactions by their fields, what an account received, the history of an account's keys, a validator's rounds, terms, sharing, declarations, funding and reliability, and the snapshot the vote library reads. It is a service next to a relay, on a port and URL of its own, with the same base path `/api`. The client is built like the relay's: `IdIndexerSession` prepares each call and decodes each answer, `IdIndexerStream` is the state machine of one connection of the event stream, and `IdIndexer` sends the calls through a transport.

An indexer is held to the profile's chain before any of its facts is used. `IdIndexer.connect` asks for its network (unless you name it in the `network` option, which leaves two questions), its configuration and its status, and they must agree with the profile and with each other: an indexer of another chain id, genesis hash or ceremony is refused with `WrongChain`, and one that halted, or whose relay serves another chain, with `IndexerUnusable` (`details.problem` `halted`, `relay-of-other-chain` or `behind`, which also names `needed` and `indexed`; `other` stands for a problem a later release adds). Its answers are in the node's own field names, like every other answer of the node API. The values the SDK makes itself are `camelCase`: the stream's events and cursor, the facts about a name and the declaration of a memo. A value of 64 bits that the stream hands over, such as an event id, is a decimal string, so that a cursor can be stored with `JSON.stringify`.

<!-- sample: verified 0.1.0 -->
```ts
import { IdIndexer, IdDeclaration, nameFacts, IdRelay } from "@iceroot-network/sdk/id";
import { profiles } from "@iceroot-network/sdk";

const profile = profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] });
const indexer = await IdIndexer.connect(profile, "https://indexer.example/api");

// A search is one request; a paged list is read page after page.
const found = await indexer.request("searchTransactions", { account: "tice1...", page: { offset: 0, limit: 20 } });
for await (const page of indexer.pages("validatorDeclarations", { validator: { name: "exampleval" } })) {
  for (const record of page.declarations) {
    console.log(record.parsed ? IdDeclaration.parse(record.memo).operator : IdDeclaration.escape(record.memo));
  }
}

// Before a request that needs a height, make sure the indexer has indexed it.
await indexer.ensureIndexed(found.block_identifier.index);

// Check the relay roster and read every snapshot page at the same block.
const relay = await IdRelay.connect(profile, "http://127.0.0.1:4003/api");
const snapshotText = await indexer.voteSnapshot(relay);
console.log(snapshotText.length, typeof nameFacts);
```

The event stream is a `GET` that the transport reads as it arrives. `indexer.events(cursor)` returns an async iterable of events, each exactly once and in order; a first connection takes no cursor, and a connection that was cut resumes from the cursor of the one before it, with the header `Last-Event-ID` (a browser's `EventSource` cannot send it with the epoch, so the SDK reads the stream with `fetch`). The client never waits or reconnects by itself: when the connection ends or fails, `reconnect()` says where to resume (`cursor`) and how long the indexer advised to wait (`delayMs`), and the application decides. An HTTP 429 on opening is waited out once, as for any other call. The stream's own errors (an event missing or repeated, an event of another chain, a stream that does not begin with `hello`) are thrown as `EventStreamError` after the events that came before them, and the cursor still names the last event delivered. That holds when you stop reading partway through a batch of events too (a `break`, `close()` or an aborted signal): `stream.cursor` and `reconnect().cursor` name the last event you were handed, and each piece of the stream carries the `cursor` right after it, so a resumption from there delivers the rest with no gap and no duplicate.

<!-- sample: verified 0.1.0 -->
```ts
import { IdIndexer, type IdStreamCursor } from "@iceroot-network/sdk/id";
import { profiles } from "@iceroot-network/sdk";

const profile = profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] });
const indexer = await IdIndexer.connect(profile, "https://indexer.example/api");
let cursor: IdStreamCursor | undefined;     // keep it between runs: its members are text
for (;;) {
  const stream = indexer.events(cursor);
  try {
    for await (const output of stream) {
      if (output.kind === "event" && output.id !== null) {
        console.log(output.id, output.name, output.data);
      }
    }
  } catch (error) {
    console.error(error);                     // EventStreamError, NodeUnavailable, ...
  }
  const advice = stream.reconnect();          // the position to resume at, and the indexer's advice
  cursor = advice.cursor;
  await new Promise((resolve) => setTimeout(resolve, advice.delayMs));
}
```

A validator's declaration is a memo of the form `iceroot:decl:v1 operator=... host=... country=...`. `IdDeclaration.parse(memo)` reads it (a memo that breaks the grammar is `InvalidDeclaration`, and exists in history without applying), `IdDeclaration.build({ operator, host, country })` writes one with every value escaped, and `IdDeclaration.escape(text)` makes any text a validator chose safe to show. `nameFacts(answer, blockTimeSeconds)` turns a `name` answer of a relay into the facts a display shows beside a name, counted in blocks (and in seconds when the block time is given). `nextPage(answer, asked)` is the page after a paged answer, or `null` (an omitted `offset` in `asked` defaults to `0` and an omitted `limit` to `100`).

`accountReceived` accepts the known row kinds `issue`, `transfer`, `donation`, `reward`, `asset_create`, `time_lock_claim`, `htlc_claim`, `htlc_refund` and `swap` in its `kinds` filter; decoded rows keep any kind a later release adds as a string. `indexer.status.release` carries the indexer's build stamp when present, `validatorSnapshot` records keep optional `resignation` details, and `validatorRounds` entries carry optional `within_cutoff`, `ranking_rank` and `consensus_key_id`.

## Errors

| Code | Class | Raised for |
|---|---|---|
| `InvalidSeed`, `DerivationFailed` | `InvalidSeed`, `DerivationFailed` | a seed that is not 32 bytes; a key that cannot be derived |
| `InvalidAsset`, `InvalidNetwork` | the same | an asset id; a network description |
| `ChainMismatch`, `WrongChain` | the same | a network or profile that is not the chain; a relay or an indexer of another chain or ceremony |
| `FeeBelowFloor`, `BuildRefused`, `NameListUnavailable` | the same | a fee below the floor; a transaction that cannot be put together (`details.problem`); a name list this release lacks |
| `SealedTransaction`, `InvalidHistoryBytes` | the same | the original signatures are unavailable, or the signed bytes are missing or disagree with the row's id |
| `DecodeRefused`, `InvalidPublicKey`, `InvalidSignature` | the same | bytes Heartwood's decoder refuses (`details.reason`); a key or signature of the wrong size |
| `Node`, `RelayNotChecked` | `NodeError`, `RelayNotChecked` | an error of the node's table; a call on a relay not checked yet |
| `Indexer` | `IndexerUnusable` | an indexer that halted, whose relay serves another chain, or that has not indexed the height asked for (`details.problem`) |
| `InvalidDeclaration`, `SnapshotPages` | the same | a memo that breaks the declaration grammar; pages of the snapshot route that are not one read |
| `EventStream` | `EventStreamError` | the event stream cannot be used any further (`details.problem`): a gap, a duplicate, an event of another chain, ... |

The classic-script build carries these functions in a script of their own with a global of its own, `IceRootSdkId`: `IceRootSdkId.IdKey.fromPhrase(...)`, loaded by `await IceRootSdkId.initId()` or, where fetching is not possible, `IceRootSdkId.initIdSync(IceRootSdkIdWasmBytes)` with `iceroot-sdk-id-bytes.js`. Its error classes are its own: tell its errors apart by their `code`, not by `instanceof` against the classes of the other script.
