// Every user transaction type of the asset release (native assets, time locks, hash locks, swaps,
// key operations): built, previewed, signed and decoded offline under a configuration that turns
// the release on, the refusals that keep a wrong one from being built, the swap offer's file, the
// signers of accounts with a second key or a multisig record, and the history reader over views of
// each type read from a local devnet (test/fixtures/alltx).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import * as sdk from "../../dist/node/index.js";
import * as id from "../../dist/node/id.js";
import { root } from "./helpers.mjs";

const FIXTURES = join(root, "test", "fixtures");
const GENESIS = "745c690eeb2919b8eb82643a220ac49d880e8765d9bc134aa88ca69e0c7d30eb";
const PHRASE = readFileSync(join(root, "test", "vectors", "id", "devnet-fixtures", "devnet-phrase.txt"), "utf8").trim();
const views = JSON.parse(readFileSync(join(FIXTURES, "alltx", "views.json"), "utf8")).views;
const accounts = JSON.parse(readFileSync(join(FIXTURES, "alltx", "accounts.json"), "utf8")).accounts;
const HRP = "tice";
const ROOT = id.ROOT_ASSET_ID;
const ASSET = "4ea3d4721eb4bce4cc37c5dd45029b533787da31dcf5ad2b90ab4d8d179dfbf9";

const profile = sdk.profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"], chainId: "27668", genesisHash: GENESIS });

function sessionWith(patch) {
  const configuration = JSON.parse(readFileSync(join(FIXTURES, "v2", "network-configuration.full-milestone.answer.json"), "utf8"));
  configuration.milestone = { ...configuration.milestone, ...patch };
  const session = new id.IdSession(profile, "iceroot-devnet");
  session.acceptConfiguration({ status: 200, headers: [], body: JSON.stringify(configuration) });
  return { session, configuration };
}

const RELEASE = {
  "dynamicFees.addonBytes": {
    transfer: 85, vote: 98, multiSignature: 16, secondKeyRegister: 99, keyRotate: 99,
    assetCreate: 2400000, assetMetadataUpdate: 32000, authorityPropose: 32000, authorityAccept: 32000,
    authorityCancel: 32000, authorityRenounce: 32000, timeLockTransfer: 32000, timeLockClaim: 0,
    htlcLock: 32000, htlcClaim: 0, htlcRefund: 0, swap: 0, assetExit: 0,
  },
  "seedbed.assets": true,
  "seedbed.timeLocks": true,
  "seedbed.htlc": true,
  "seedbed.swaps": true,
  "timeLocks.maxEntries": 256,
  "timeLocks.minEntryWholeUnits": 1,
  "htlc.minLockBlocks": 10,
};

const { session, configuration } = sessionWith(RELEASE);
const chain = id.IdChain.load(profile, {
  name: configuration.network, chainId: configuration.chain_id, hrp: configuration.hrp,
  genesisHash: configuration.genesis_hash, epoch: configuration.epoch, token: configuration.token, slip44: 1,
});
const keyAt = (index) => id.IdKey.fromPhrase(PHRASE, profile, { index });
const [alice, bob, carol] = [keyAt(0), keyAt(1), keyAt(2)];
const [A, B, C] = [alice, bob, carol].map((key) => key.address(HRP));
const builder = (sender = A, nonce = 2n, options = {}) =>
  id.IdBuilder.create(chain, id.FeeSchedule.fromConfiguration(configuration), sender, nonce, options).withRelayMilestone(session);
const bigintJson = (value) => JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

// Each case builds one type, signs it and reads the signed bytes back through the session.
const CASES = [
  ["asset-create", (b) => b.assetCreate({ name: "Test Coin", symbol: "TSTX", decimals: 6, supply: 1_000_000_000n, distribution: [{ address: B, amount: 50_000_000n }] })],
  ["transfer", (b) => b.transferAsset(ASSET, [{ address: B, amount: 1n }, { address: C, amount: 2n }])],
  ["burn", (b) => b.burnAsset(ASSET, 500n)],
  ["burn", (b) => b.burn(10n ** 17n)],
  ["asset-metadata-update", (b) => b.assetMetadataUpdate(ASSET, { uri: "https://example.com/a.json", contentHash: "ab".repeat(32) })],
  ["asset-metadata-update", (b) => b.assetMetadataUpdate(ASSET, null)],
  ["authority-propose", (b) => b.authorityPropose(ASSET, B)],
  ["authority-accept", (b) => b.authorityAccept(ASSET)],
  ["authority-cancel", (b) => b.authorityCancel(ASSET)],
  ["authority-renounce", (b) => b.authorityRenounce(ASSET)],
  ["asset-exit", (b) => b.assetExit(ASSET, 10n), { memo: "eth:0x00000000000000000000000000000000000000aa" }],
  ["time-lock-transfer", (b) => b.timeLockTransfer(ASSET, [{ address: B, amount: 5_000_000n, unlockSlot: 900 }, { address: C, amount: 1_000_000n, unlockSlot: 901 }])],
  ["time-lock-claim", (b) => b.timeLockClaim(ASSET, ["11".repeat(32)])],
  ["htlc-lock", (b) => b.htlcLock(ASSET, { recipient: B, amount: 10n, hashLock: id.IdHtlc.hashLock("22".repeat(32)), expiryHeight: 5000 })],
  ["htlc-claim", (b) => b.htlcClaim(ASSET, "33".repeat(32), "22".repeat(32))],
  ["htlc-refund", (b) => b.htlcRefund(ASSET, "33".repeat(32))],
];

test("every type of the asset release builds, previews, signs and decodes", () => {
  for (const [kind, make, options] of CASES) {
    const draft = make(builder(A, 2n, options));
    const preview = draft.preview(HRP, alice);
    assert.equal(preview.detail.kind, kind, kind);
    assert.equal(preview.sender, A);
    const signed = draft.sign(alice);
    const decoded = id.IdTransaction.decode(signed.bytes, session);
    assert.equal(decoded.id, draft.id, kind);
    const summary = decoded.summary(HRP);
    assert.equal(summary.detail.kind, kind, kind);
    assert.deepEqual(bigintJson(summary.detail), bigintJson(preview.detail), kind);
    assert.equal(summary.fee, preview.feeFloor, kind);
    assert.equal(summary.sender, A);
  }
});

test("an asset creation names its id; a time lock and a hash lock name the locks they open", () => {
  const create = builder().assetCreate({ name: "Test Coin", symbol: "TSTX", decimals: 6, supply: 10n });
  assert.match(create.createdAsset, /^[0-9a-f]{64}$/);
  assert.equal(builder().authorityAccept(ASSET).createdAsset, undefined);
  const lock = builder().timeLockTransfer(ASSET, [{ address: B, amount: 5_000_000n, unlockSlot: 900 }, { address: C, amount: 5_000_000n, unlockSlot: 900 }]);
  assert.equal(lock.escrowIds.length, 2);
  assert.notEqual(lock.escrowIds[0], lock.escrowIds[1]);
  const htlc = builder().htlcLock(ASSET, { recipient: B, amount: 10n, hashLock: id.IdHtlc.hashLock("22".repeat(32)), expiryHeight: 5000 });
  assert.deepEqual(htlc.escrowIds, [htlc.id]);
});

test("the asset group is refused until the relay's milestone brings it", () => {
  const plain = sessionWith({});
  const bare = id.IdBuilder.create(chain, id.FeeSchedule.fromConfiguration(plain.configuration), A, 2n).withRelayMilestone(plain.session);
  for (const make of [
    (b) => b.assetCreate({ name: "x", symbol: "X", decimals: 0, supply: 1n }),
    (b) => b.authorityAccept(ASSET),
    (b) => b.timeLockClaim(ASSET, ["11".repeat(32)]),
    (b) => b.htlcRefund(ASSET, "33".repeat(32)),
  ]) {
    assert.throws(() => make(bare), (error) => error.code === "BuildRefused", String(make));
  }
});

test("an exit without a memo that names the destination is refused", () => {
  for (const memo of [undefined, "", "   ", "\n\t"]) {
    assert.throws(
      () => builder(A, 2n, memo === undefined ? {} : { memo }).assetExit(ASSET, 10n),
      (error) => error.code === "BuildRefused" && error.details.problem === "exit-needs-memo",
      JSON.stringify(memo),
    );
  }
  assert.throws(() => builder(A, 2n, { memo: "x" }).assetExit(ROOT, 10n), (error) => error.code === "BuildRefused");
});

test("values out of range are refused before they reach the builder", () => {
  assert.throws(() => builder().htlcLock(ASSET, { recipient: B, amount: 10n, hashLock: "aa".repeat(32), expiryHeight: 2 ** 32 }), (error) => error.code === "InvalidArgument");
  assert.throws(() => builder().htlcLock(ASSET, { recipient: B, amount: 10n, hashLock: "aa".repeat(32), expiryHeight: -1 }), (error) => error.code === "InvalidArgument");
  assert.throws(() => builder().timeLockTransfer(ASSET, [{ address: B, amount: 1n, unlockSlot: 2 ** 32 }]), (error) => error.code === "InvalidArgument");
  assert.throws(() => builder().assetCreate({ name: "x", symbol: "X", decimals: 256, supply: 1n }), (error) => error.code === "InvalidArgument" || error.code === "BuildRefused");
  assert.throws(() => builder().timeLockTransfer(ASSET, []), (error) => error.code === "BuildRefused" || error.code === "InvalidArgument");
});

test("the checks of a hash lock's expiry, an offer's expiry and a time lock's minimum", () => {
  const b = builder();
  assert.throws(() => b.checkHtlcExpiry(100n, 105), (error) => error.code === "BuildRefused" && error.details.problem === "htlc-expiry-too-soon");
  b.checkHtlcExpiry(100n, 110);
  assert.throws(() => id.checkOfferExpiry(100n, 100), (error) => error.code === "BuildRefused" && error.details.problem === "offer-expired");
  id.checkOfferExpiry(100n, 101);
  assert.throws(
    () => b.checkTimeLockMinimum(6, [{ address: B, amount: 999_999n, unlockSlot: 900 }]),
    (error) => error.code === "BuildRefused" && error.details.problem === "time-lock-entry-below-minimum",
  );
  b.checkTimeLockMinimum(6, [{ address: B, amount: 1_000_000n, unlockSlot: 900 }]);
});

test("a hash lock's secret and its lock", () => {
  const secret = id.IdHtlc.newSecret();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.notEqual(secret, id.IdHtlc.newSecret());
  // SHA-256 of the 32 bytes of the secret.
  assert.equal(id.IdHtlc.hashLock("00".repeat(32)), "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925");
});

test("a swap offer is signed by its maker, travels as a file and is taken by a SWAP", () => {
  const terms = { maker: A, give: { asset: ASSET, amount: 2_000_000n }, want: { asset: ROOT, amount: 10n ** 18n }, expiryHeight: 600, makerNonce: 12n };
  const offer = id.IdOffer.create(chain, terms);
  const preview = offer.preview();
  assert.equal(preview.maker, A);
  assert.equal(preview.makerNonce, 12n);
  assert.deepEqual(preview.want, { asset: ROOT, amount: 10n ** 18n });
  const signed = offer.sign(alice);
  const file = signed.toFile();
  const again = id.IdSignedOffer.fromFile(chain, file);
  assert.equal(again.toFile(), file);
  assert.equal(again.summary().id, offer.id);
  assert.equal(again.summary().maker, A);
  const swap = builder(B).swap(again);
  const preview2 = swap.preview(HRP, bob);
  assert.equal(preview2.detail.kind, "swap");
  assert.equal(preview2.detail.offer.maker, A);
  const decoded = id.IdTransaction.decode(swap.sign(bob).bytes, session);
  assert.equal(decoded.summary(HRP).detail.offer.id, offer.id);
  // The maker cannot take its own offer.
  assert.throws(() => builder(A).swap(again), (error) => error.code === "BuildRefused" && error.details.problem === "swap-self-trade");
  // A damaged file is refused.
  assert.throws(() => id.IdSignedOffer.fromFile(chain, file.replace(A, B)), (error) => error.code === "BuildRefused" || error.code === "InvalidArgument");
});

test("offer bytes that carry a key other than the maker's are refused when read", () => {
  const terms = (maker) => ({
    maker,
    give: { asset: ASSET, amount: 2_000_000n },
    want: { asset: ROOT, amount: 10n ** 18n },
    expiryHeight: 600,
    makerNonce: 1n,
  });
  const aliceBytes = id.IdOffer.create(chain, terms(A)).sign(alice, { carryKey: true }).toBytes();
  const bobBytes = id.IdOffer.create(chain, terms(B)).sign(bob, { carryKey: true }).toBytes();
  // The first 141 bytes are the offer (naming A as maker); the rest is Bob's witness carrying Bob's key.
  const mismatched = new Uint8Array(aliceBytes.length);
  mismatched.set(aliceBytes.subarray(0, 141), 0);
  mismatched.set(bobBytes.subarray(141), 141);
  assert.throws(
    () => id.IdSignedOffer.fromBytes(chain, mismatched),
    (error) => error.code === "BuildRefused" && error.problem === "offer-maker" && error.refusal.problem === "offer-maker",
  );
  // Controls: the maker's own carried key, and an offer carrying no key, are both read.
  const own = id.IdSignedOffer.fromBytes(chain, aliceBytes).summary();
  assert.equal(own.maker, A);
  assert.equal(own.carriedKey, true);
  const keyless = id.IdSignedOffer.fromBytes(chain, id.IdOffer.create(chain, terms(A)).sign(alice).toBytes()).summary();
  assert.equal(keyless.maker, A);
  assert.equal(keyless.carriedKey, false);
});

test("key operations: a second key, a rotation and a multisig record", () => {
  const second = keyAt(70);
  const b = builder(B, 5n);
  const register = b.secondKeyRegister(b.prove("second", second));
  assert.equal(register.preview(HRP, bob).detail.kind, "second-key-register");
  assert.equal(register.preview(HRP, bob).detail.keyId, second.keyId);
  const rotate = builder(B, 5n);
  const rotation = rotate.keyRotate("account", rotate.prove("account", second));
  assert.equal(rotation.preview(HRP, bob).detail.target, "account");
  const members = [keyAt(71), keyAt(72), keyAt(73)];
  const multisig = builder(B, 5n).multisigRegister(2, members.map((key) => key.publicKey));
  const detail = multisig.preview(HRP, bob).detail;
  assert.equal(detail.kind, "multisig-register");
  assert.equal(detail.threshold, 2);
  assert.equal(detail.members.length, 3);
  assert.throws(() => builder(B, 5n).multisigRegister(4, members.map((key) => key.publicKey)), (error) => error.code === "BuildRefused" || error.code === "InvalidArgument");
});

test("planSigners finds the keys that sign for each state of an account", () => {
  const fresh = { address: C, exists: false, nonce: "0", mempool_nonce: "0", authentication: { state: "none" }, ever_validator: false };
  const none = id.planSigners(fresh, HRP, [carol]);
  assert.equal(none.state, "none");
  assert.equal(accounts.none.authentication.state, "key");
  const single = id.planSigners(accounts.none, HRP, [{ keyId: accounts.none.authentication.key_id, address: () => "x" }]);
  assert.deepEqual(single.signers.map(([member]) => member), [0]);
  assert.deepEqual(none.signers.map(([member]) => member), [0]);
  assert.deepEqual(none.options, {});
  assert.throws(() => id.planSigners(fresh, HRP, [alice]), (error) => error.code === "BuildRefused" && error.details.problem === "missing-signers");
  // Account B has a rotated account key and a second key on the chain of the fixture.
  const state = accounts.keyAndSecond.authentication;
  assert.equal(state.state, "key_and_second");
  const held = [{ key: "key_id", member: 0 }, { key: "second_key_id", member: 1 }];
  const fake = (keyId) => ({ keyId, address: () => "x" });
  const plan = id.planSigners(accounts.keyAndSecond, HRP, [fake(state.key_id), fake(state.second_key_id)]);
  assert.equal(plan.state, "key_and_second");
  assert.equal(plan.address, B);
  assert.deepEqual(plan.signers.map(([member]) => member), held.map((entry) => entry.member));
  assert.deepEqual(plan.options, { signers: [0, 1] });
  assert.throws(() => id.planSigners(accounts.keyAndSecond, HRP, [fake(state.key_id)]), (error) => error.details.problem === "missing-signers");
  const multisig = accounts.multisig.authentication;
  assert.equal(multisig.state, "multisig");
  const members = multisig.members.map((member) => fake(member.key_id));
  const planned = id.planSigners(accounts.multisig, HRP, [...members].reverse());
  assert.deepEqual(planned.signers.map(([member]) => member), [0, 1].slice(0, multisig.threshold));
  assert.throws(() => id.planSigners(accounts.multisig, HRP, [members[2]]), (error) => error.details.problem === "missing-signers");
  assert.throws(() => id.planSigners({ address: B }, HRP, []), (error) => error.code === "InvalidArgument");
});

test("planSigners refuses a record that names a member number or a key twice", () => {
  const multisig = accounts.multisig.authentication;
  const second = accounts.keyAndSecond.authentication;
  const fake = (keyId) => ({ keyId, address: () => "x" });
  const [first, other, third] = multisig.members;
  const planned = (members, held) =>
    id.planSigners({ ...accounts.multisig, authentication: { ...multisig, threshold: 2, members } }, HRP, held.map((entry) => fake(entry.key_id)));
  const twice = (message) => (error) => error.code === "InvalidArgument" && error.message === message;

  for (const spelling of [first.key_id, first.key_id.toUpperCase()]) {
    const members = [first, { member: other.member, key_id: spelling }, third];
    // The one key held is not two signers, and the record is refused with enough other keys too.
    assert.throws(() => planned(members, [first]), twice("a member key id appears twice"));
    assert.throws(() => planned(members, [first, third]), twice("a member key id appears twice"));
    assert.throws(() => planned(members, [third]), twice("a member key id appears twice"));
    assert.throws(
      () => id.planSigners({ ...accounts.keyAndSecond, authentication: { ...second, key_id: first.key_id, second_key_id: spelling } }, HRP, [fake(first.key_id)]),
      twice("the account key and the second key are the same key"),
    );
  }
  assert.throws(() => planned([first, other, { ...third, member: other.member }], [first, other]), twice("a member number appears twice"));

  // A right record gives the same plan as before, in any order.
  assert.deepEqual(planned([third, other, first], [third, first]).options, { signers: [first.member, third.member] });
});

test("planSigners refuses malformed multisig records and invalid account details", () => {
  const multisig = accounts.multisig.authentication;
  const fake = (keyId) => ({ keyId, address: () => "x" });
  const keys = multisig.members.map((entry) => fake(entry.key_id));
  const record = (authentication) => ({ ...accounts.multisig, authentication });

  for (const threshold of [0, 1.5, Number.NaN, "2", null]) {
    assert.throws(
      () => id.planSigners(record({ ...multisig, threshold }), HRP, keys),
      (error) => error.code === "InvalidArgument" && error.message === "the authentication has no threshold",
      `threshold ${String(threshold)}`,
    );
  }
  assert.throws(
    () => id.planSigners(record({ ...multisig, threshold: multisig.members.length + 1 }), HRP, keys),
    (error) => error.code === "BuildRefused" && error.details.problem === "missing-signers",
  );
  for (const members of [null, 2]) {
    assert.throws(
      () => id.planSigners(record({ ...multisig, members }), HRP, keys),
      (error) => error.code === "InvalidArgument" && error.message === "the authentication has no members",
      `members ${String(members)}`,
    );
  }

  // Every bad member entry refuses the plan even when enough other keys are held.
  const validTwo = multisig.members.slice(0, 2);
  const badNumberEntries = [
    null,
    2,
    { member: -1, key_id: multisig.members[2].key_id },
    { member: 1.5, key_id: multisig.members[2].key_id },
    { member: 256, key_id: multisig.members[2].key_id },
    { member: "0", key_id: multisig.members[2].key_id },
  ];
  for (const bad of badNumberEntries) {
    assert.throws(
      () => id.planSigners(record({ ...multisig, threshold: 2, members: [...validTwo, bad] }), HRP, keys),
      (error) => error.code === "InvalidArgument" && error.message === "a member has no number",
      `entry ${JSON.stringify(bad)}`,
    );
  }
  assert.throws(
    () => id.planSigners(record({ ...multisig, threshold: 2, members: [...validTwo, { member: 2 }] }), HRP, keys),
    (error) => error.code === "InvalidArgument" && error.message === "a member has no key id",
  );

  // Other record and state checks match the Rust side.
  assert.throws(() => id.planSigners("not json", HRP, keys), (error) => error.code === "InvalidArgument");
  assert.throws(() => id.planSigners(null, HRP, keys), (error) => error.code === "InvalidArgument");
  assert.throws(() => id.planSigners([], HRP, keys), (error) => error.code === "InvalidArgument");
  assert.throws(
    () => id.planSigners({ ...accounts.multisig, address: "tice1x" }, HRP, keys),
    (error) => error.code === "InvalidAddress",
  );
  assert.throws(
    () => id.planSigners(accounts.multisig, "ice", keys),
    (error) => error.code === "InvalidAddress",
  );
  assert.throws(() => id.planSigners(record([]), HRP, keys), (error) => error.code === "InvalidArgument");
  assert.throws(() => id.planSigners(record({ state: 1 }), HRP, keys), (error) => error.code === "InvalidArgument");
  assert.throws(() => id.planSigners(record({ state: "key", key_id: 1 }), HRP, keys), (error) => error.code === "InvalidArgument");
  assert.throws(
    () => id.planSigners(record({ state: "key_and_second", key_id: multisig.members[0].key_id, second_key_id: null }), HRP, []),
    (error) => error.code === "InvalidArgument",
  );

  // A right record (as object or JSON text) gives the same plan as before.
  const expected = id.planSigners(accounts.multisig, HRP, [...keys].reverse());
  assert.equal(expected.address, accounts.multisig.address);
  assert.equal(expected.state, "multisig");
  assert.equal(expected.signers.length, multisig.threshold);
  assert.deepEqual(expected.signers.map(([member]) => member), [0, 1]);
  assert.deepEqual(expected.options, { signers: [0, 1] });
  const fromJson = id.planSigners(JSON.stringify(accounts.multisig), HRP, [...keys].reverse());
  assert.deepEqual(fromJson, expected);
});

test("the history reader gives amounts, assets, counterparties and kinds of every type", () => {
  const expected = Object.keys(views).sort();
  assert.ok(expected.length >= 18);
  for (const [kind, view] of Object.entries(views)) {
    const activity = id.readActivity(view);
    assert.equal(activity.detail?.kind ?? activity.kind, kind, kind);
    assert.equal(activity.sender, view.metadata?.sender ?? activity.sender);
    const mine = activity.of(activity.sender);
    assert.ok(mine !== undefined, kind);
    assert.ok(activity.changes.length >= 1, kind);
    for (const change of activity.changes) {
      assert.match(change.asset, /^[0-9a-f]{64}$/, kind);
      assert.equal(typeof change.amount, "bigint", kind);
    }
  }
  const transfer = id.readActivity(views.transfer);
  assert.equal(transfer.detail.asset, ASSET);
  assert.deepEqual(transfer.detail.outputs.map((output) => output.amount), [1_000_000n, 2_000_000n]);
  const exit = id.readActivity(views["asset-exit"]);
  assert.equal(exit.memo, "eth:0x00000000000000000000000000000000000000aa");
  assert.equal(exit.detail.amount, 100_000n);
  const create = id.readActivity(views["asset-create"]);
  assert.equal(create.detail.symbol, "TSTX");
  assert.equal(create.detail.creatorRemainder, 950_000_000n);
  assert.equal(id.readActivity(views["time-lock-transfer"]).detail.entries.length, 2);
  assert.equal(id.readActivity(views["htlc-claim"]).detail.secret.length, 64);
  assert.equal(id.readActivity(views.swap).detail.offer.want.asset, ROOT);
  assert.equal(id.readActivity(views["multisig-register"]).detail.threshold, 2);
});

test("the history reader refuses amounts that cannot exist", () => {
  const changed = (change) => {
    const view = structuredClone(views["asset-create"]);
    change(view.metadata.body, view);
    return view;
  };
  const most = 2n ** 128n - 1n;
  const recipient = views["asset-create"].metadata.body.distribution[0].recipient;

  // The creator keeps what the distribution leaves, down to nothing.
  for (const [supply, given] of [["1000", "400"], ["400", "400"], [String(most), String(most)], [String(most), "0"]]) {
    const { detail } = id.readActivity(changed((body) => Object.assign(body, { supply, distribution: [{ recipient, amount: given }] })));
    assert.equal(detail.supply, BigInt(supply));
    assert.equal(detail.creatorRemainder, BigInt(supply) - BigInt(given));
  }
  const refused = [
    ["more given than there is", (body) => Object.assign(body, { supply: "100", distribution: [{ recipient, amount: "400" }] })],
    ["more given in parts", (body) => Object.assign(body, { supply: "100", distribution: [{ recipient, amount: "60" }, { recipient, amount: "41" }] })],
    ["a supply of 2^128", (body) => Object.assign(body, { supply: String(most + 1n) })],
    ["a share of 2^128", (body) => Object.assign(body, { supply: String(most), distribution: [{ recipient, amount: String(most + 1n) }] })],
    ["a supply of 40 digits", (body) => Object.assign(body, { supply: "1".repeat(40) })],
    ["a negative supply", (body) => Object.assign(body, { supply: "-1" })],
    ["a change of 2^128", (_, view) => (view.operations[1].amount.value = String(most + 1n))],
    ["a debit of 2^128", (_, view) => (view.operations[0].amount.value = `-${most + 1n}`)],
    ["two signs", (_, view) => (view.operations[0].amount.value = "--1")],
    ["a plus sign", (_, view) => (view.operations[0].amount.value = "+1")],
  ];
  for (const [what, change] of refused) {
    assert.throws(() => id.readActivity(changed(change)), sdk.BadResponse, what);
  }
  const { changes } = id.readActivity(changed((_, view) => (view.operations[0].amount.value = `-${most}`)));
  assert.equal(changes[0].amount, -most);

  // The length is refused before the text becomes a number, so a huge text costs nothing.
  const huge = changed((body) => (body.supply = "9".repeat(2_000_000)));
  const start = performance.now();
  assert.throws(() => id.readActivity(huge), sdk.BadResponse);
  assert.ok(performance.now() - start < 1_000);
});

test("burnAsset('ROOT') is the ROOT burn, as the documentation says", () => {
  const amount = 10n ** 17n;
  const burn = builder().burn(amount);
  assert.equal(builder().burnAsset("ROOT", amount).id, burn.id);
  assert.equal(builder().burnAsset(ROOT, amount).id, burn.id);
  assert.equal(builder().burnAsset(ASSET, amount).preview(HRP).operation.asset, ASSET);
  // A burn of ROOT under the network's minimum (0.02 ROOT here) is refused the same way by either name.
  const { session: strict } = sessionWith({ ...RELEASE, "burn.minimumAmount": "20000000000000000" });
  const minimal = () => id.IdBuilder.create(chain, id.FeeSchedule.fromConfiguration(configuration), A, 2n).withRelayMilestone(strict);
  for (const name of ["ROOT", ROOT]) {
    assert.throws(() => minimal().burnAsset(name, 1n), (error) => error.code === "BuildRefused" && error.problem === "burn-below-minimum");
  }
  assert.throws(() => minimal().burn(1n), (error) => error.problem === "burn-below-minimum");
  assert.equal(minimal().burnAsset("ROOT", 10n ** 17n).id, minimal().burn(10n ** 17n).id);
});

test("the validator's builders are in the Node build and in no browser build", async () => {
  const names = ["shareDeclare", "validatorRegister", "validatorUpdate", "validatorResign"];
  for (const name of names) {
    assert.equal(typeof builder()[name], "function", name);
  }
  const web = await import("../../dist/web/id.js");
  for (const name of names) {
    assert.equal(web.IdBuilder.prototype[name], undefined, name);
  }
});

test("a refusal of a builder is named by the Rust SDK and is a typed value", () => {
  const refused = (f) => {
    try {
      f();
    } catch (error) {
      return error;
    }
    assert.fail("expected a refusal");
  };
  const error = refused(() => builder().checkHtlcExpiry(1n, 1));
  assert.equal(error.code, "BuildRefused");
  assert.equal(error.details.problem, "htlc-expiry-too-soon");
  assert.equal(error.problem, "htlc-expiry-too-soon");
  assert.equal(error.details.expiry, 1);
  assert.ok(Number(error.details.earliest) >= 2);
  const refusal = error.refusal;
  assert.equal(refusal.problem, "htlc-expiry-too-soon");
  assert.equal(refusal.expiry, 1);
  assert.equal(refusal.earliest, error.details.earliest);
  // The other refusals the Rust SDK names: ROOT never exits, and a memo that shows nothing is no memo.
  assert.equal(refused(() => builder(A, 2n, { memo: "x" }).assetExit(ROOT, 10n)).problem, "root-cannot-exit");
  for (const memo of ["", "   ", "\u3164", "\u2800"]) {
    const exit = refused(() => builder(A, 2n, memo === "" ? {} : { memo }).assetExit(ASSET, 10n));
    assert.equal(exit.refusal.problem, "exit-needs-memo", JSON.stringify(memo));
  }
  // A name this release does not know is `other`, and an offer file's refusal keeps its code.
  assert.equal(new id.BuildRefused("x", { problem: "from-a-later-release" }).problem, "other");
  assert.equal(new id.BuildRefused("x", {}).problem, "other");
  const file = new id.BuildRefused("x", { problem: "offer-file:offer_expired", code: "offer_expired" });
  assert.equal(file.problem, "offer-file:offer_expired");
  assert.equal(file.refusal.code, "offer_expired");
});

test("FeeSchedule.floor and signingFacts honour FeeFloorDetail for asset burns and multi-entry time locks", () => {
  const schedule = id.FeeSchedule.fromConfiguration(configuration);
  const details = JSON.parse(readFileSync(join(FIXTURES, "v2", "account-details.answer.json"), "utf8"));

  const assetBurn = builder().burnAsset(ASSET, 500n);
  const assetBurnLength = assetBurn.sign(alice).bytes.length;
  assert.ok(assetBurn.summary.feeFloor > 0n);
  assert.equal(schedule.floor("burn", assetBurnLength, 1), 0n);
  assert.equal(schedule.floor("burn", assetBurnLength, 1, { burnsRoot: true }), 0n);
  assert.equal(schedule.floor("burn", assetBurnLength, 1, { burnsRoot: false }), assetBurn.summary.feeFloor);
  assert.equal(id.signingFacts(details, [], schedule, "burn", assetBurnLength, 1).feeFloor, 0n);
  assert.equal(
    id.signingFacts(details, [], schedule, "burn", assetBurnLength, 1, { burnsRoot: false }).feeFloor,
    assetBurn.summary.feeFloor,
  );

  const rootBurn = builder().burn(10n ** 17n);
  const rootBurnLength = rootBurn.sign(alice).bytes.length;
  assert.equal(rootBurn.summary.feeFloor, 0n);
  assert.equal(schedule.floor("burn", rootBurnLength, 1, { burnsRoot: true }), rootBurn.summary.feeFloor);
  assert.equal(id.signingFacts(details, [], schedule, "burn", rootBurnLength, 1, { burnsRoot: true }).feeFloor, 0n);

  const fourLocks = builder().timeLockTransfer(ASSET, [
    { address: B, amount: 1_000_000n, unlockSlot: 900 },
    { address: B, amount: 1_000_000n, unlockSlot: 901 },
    { address: C, amount: 1_000_000n, unlockSlot: 902 },
    { address: C, amount: 1_000_000n, unlockSlot: 903 },
  ]);
  const fourLocksLength = fourLocks.sign(alice).bytes.length;
  const oneEntryFloor = schedule.floor("time-lock-transfer", fourLocksLength, 1);
  assert.ok(fourLocks.summary.feeFloor > oneEntryFloor);
  assert.equal(schedule.floor("time-lock-transfer", fourLocksLength, 1, { entries: 4 }), fourLocks.summary.feeFloor);
  assert.equal(
    id.signingFacts(details, [], schedule, "time-lock-transfer", fourLocksLength, 1, { entries: 4 }).feeFloor,
    fourLocks.summary.feeFloor,
  );
  assert.equal(schedule.floor("time-lock-transfer", fourLocksLength, 1, { entries: 0 }), oneEntryFloor);
  assert.equal(schedule.floor("time-lock-transfer", fourLocksLength, 1, { entries: 1 }), oneEntryFloor);

  const transfer = builder().transfer([{ address: B, amount: 1n }]);
  const transferLength = transfer.sign(alice).bytes.length;
  assert.equal(schedule.floor("transfer", transferLength, 1), transfer.summary.feeFloor);
  assert.equal(
    schedule.floor("transfer", transferLength, 1, { burnsRoot: false, entries: 4 }),
    transfer.summary.feeFloor,
  );
  assert.equal(
    id.signingFacts(details, [], schedule, "transfer", transferLength, 1, { burnsRoot: false, entries: 4 }).feeFloor,
    transfer.summary.feeFloor,
  );

  for (const bad of [
    null,
    [],
    "bad",
    123,
    { entries: 1.5 },
    { entries: -1 },
    { entries: 2 ** 32 },
    { entries: Number.NaN },
    { burnsRoot: "no" },
    { burnsRoot: null },
  ]) {
    assert.throws(
      () => schedule.floor("burn", assetBurnLength, 1, bad),
      (error) => error instanceof sdk.InvalidArgument,
      `floor: ${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => id.signingFacts(details, [], schedule, "burn", assetBurnLength, 1, bad),
      (error) => error instanceof sdk.InvalidArgument,
      `signingFacts: ${JSON.stringify(bad)}`,
    );
  }
});

