# Quickstart: Node script

A script that connects to a devnet, creates an account, funds it from a devnet test account and sends a transfer with a memo, ending with the transfer in a block. Use it to check that the SDK and the devnet work before wiring an app.

Requirements: Node.js 22 or later and a running devnet (see [Devnet](../devnet.md)): its relay URL, and its chain id and genesis hash (`/network/configuration` gives them).

## 1. Create the project

<!-- sample: pending; needs: release-tarball -->
```sh
mkdir iceroot-node-quickstart && cd iceroot-node-quickstart
npm init -y
npm pkg set type=module
npm install https://github.com/iceroot-network/sdk-typescript/releases/download/v0.1.0/iceroot-network-sdk-0.1.0.tgz
```

## 2. Write the script

Save as `transfer.mjs`. The funding account is the development genesis's `genesis-1`: its phrase is public (see [Devnet](../devnet.md#the-development-genesis-and-its-public-phrase)) and goes in `FUNDING_PHRASE`.

<!-- sample: verified 0.1.0 -->
```js
import { IceRootError, Mnemonic } from "@iceroot-network/sdk";
import { FeeSchedule, IdBuilder, IdChain, IdKey, IdRelay, Root, profiles } from "@iceroot-network/sdk/id";

const relayUrl = process.env.ICEROOT_RELAY ?? "https://api-devnet.iceroot.com/api";
const fundingPhrase = process.env.FUNDING_PHRASE;
if (!fundingPhrase) throw new Error("Set FUNDING_PHRASE to the development genesis phrase.");

// Pin the chain you expect; leave both out on first contact and keep what the relay shows.
const profile = profiles.idDevnet({
  relays: [relayUrl],
  chainId: process.env.ICEROOT_CHAIN_ID,
  genesisHash: process.env.ICEROOT_GENESIS_HASH,
});
const relay = await IdRelay.connect(profile, relayUrl);
const live = relay.configuration;
console.log(`Connected: ${live.network}, chain ${live.chain_id}, genesis ${live.genesis_hash}`);

// The network description the builders need comes from the configuration the relay gave.
const chain = IdChain.load(profile, {
  name: live.network,
  chainId: Number(live.chain_id),
  hrp: live.hrp,
  genesisHash: live.genesis_hash,
  epoch: live.epoch,
  token: live.token,
  slip44: 1,
});

const funder = IdKey.fromPhrase(fundingPhrase, chain.profile, { index: 1 });   // genesis-1
const phrase = Mnemonic.generate();
const alice = IdKey.fromPhrase(phrase, chain.profile);
console.log(`New account ${alice.address(chain.hrp)}. Devnet only: keep a real phrase out of logs.`);

async function send(from, to, amount, memo) {
  const address = from.address(chain.hrp);
  const details = await relay.request("accountDetails", { address });
  const nonce = BigInt(details.mempool_nonce) + 1n;
  const fees = FeeSchedule.fromNextBlockFees(await relay.request("networkFees", {}));
  const draft = IdBuilder.create(chain, fees, address, nonce, { memo }).transfer([{ address: to, amount }]);
  console.log(`Review: ${Root.format(amount)} ROOT to ${to}, fee ${Root.format(draft.summary.fee)} ROOT`);
  const transaction = draft.sign(from);
  // A real wallet stores `transaction.hex` before sending. When `submit` throws anything other than a rate limit
  // or a node error below HTTP 500, the node may have the transaction: resend `transaction.hex`, never a new one.
  let answer;
  try {
    answer = await relay.request("submit", { transactions: [transaction.hex] });
  } catch (error) {
    const clear =
      error instanceof IceRootError &&
      (error.code === "RateLimited" ||
        (error.code === "Node" && typeof error.details.status === "number" && error.details.status >= 400 && error.details.status < 500));
    if (!clear) console.error(`Outcome unknown for ${draft.id}: the node may have received it. Resend these signed bytes, do not run this script again: ${transaction.hex}`);
    throw error;
  }
  const accepted = answer.accepted.some((entry) => entry.hash === draft.id);
  const excess = answer.excess.find((entry) => entry.transaction_identifier.hash === draft.id);
  const invalid = answer.invalid.find((entry) => entry.index === 0);
  const refusal = invalid?.error.details?.refusal;
  const known = (refusal === "already_in_pool" || refusal === "already_confirmed") && invalid.transaction_identifier?.hash === draft.id;
  if (!accepted && !known) {
    if (excess) throw new Error(`Refused: ${JSON.stringify(excess)}`);
    if (invalid && refusal !== "already_in_pool" && refusal !== "already_confirmed" && (!invalid.transaction_identifier || invalid.transaction_identifier.hash === draft.id)) {
      throw new Error(`Refused: ${JSON.stringify(invalid.error)}`);
    }
    throw new Error(`Outcome unknown for ${draft.id}: the node may have received it; check the account or resend these signed bytes, do not run this script again: ${transaction.hex}`);
  }
  for (;;) {                                              // in a block when the confirmed nonce has passed
    const now = await relay.request("accountDetails", { address });
    if (BigInt(now.nonce) >= nonce) break;
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  console.log(`${draft.id} is in a block`);
}

try {
  await send(funder, alice.address(chain.hrp), Root.parse("100"), "quickstart funding");
  await send(alice, funder.address(chain.hrp), Root.parse("1.5"), "hello from the SDK");
  const balance = await relay.request("accountBalance", { address: alice.address(chain.hrp) });
  console.log(`Balance of the new account: ${Root.format(BigInt(balance.balances[0].value))} ROOT`);
} catch (error) {
  if (error instanceof IceRootError) console.error(`${error.code}: ${error.message}`, error.details);
  throw error;
} finally {
  funder.release();
  alice.release();
}
```

## 3. Run it

<!-- sample: plain -->
```sh
FUNDING_PHRASE="$(cat devnet-phrase.txt)" node transfer.mjs
```

The output ends with two transaction ids, each in a block, and the new account's balance: 100 received, minus 1.5 sent, minus the fee shown in the second review.

## What to notice

- `IdRelay.connect` held the relay to the pinned chain. A real app stores the chain id and genesis hash and passes them back as the profile's pin.
- The nonce comes from the node (`mempool_nonce` plus one) and the fee floor from the next block's fees, so the draft is checked against the rules that will judge it before anything is signed.
- Amounts are `bigint` base units from `Root.parse`. The draft's `summary` is what a review screen shows; a script prints it, an app renders it.
- The first transaction of an account carries its public key (nonce 1); the SDK does that by itself.
- Keys stay in WebAssembly memory: `release()` wipes them.
- `already_in_pool` and `already_confirmed` naming this transaction count as sent, while a lost answer, a server error or an answer without a verdict for this transaction leaves the outcome unknown. A real wallet stores `transaction.hex` before sending it so it can resend the same signed transaction instead of building a new one at the next nonce.

## Next steps

- Send to several recipients: up to 256 outputs in one `transfer`, one id and one memo.
- Vote: `builder.vote([{ validator, basisPoints }])` with 20 to 53 validators from the relay's `validatorList`.
- Read history: the [indexer](../id.md#the-indexer).
- Wire an app: the other quickstarts in the [reading order](../README.md#reading-order).
