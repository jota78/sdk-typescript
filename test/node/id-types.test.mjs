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

test("the schedule's floor and signingFacts give the floor of the draft, once the facts that decide it are named", () => {
  const schedule = id.FeeSchedule.fromConfiguration(configuration);
  const details = readFileSync(join(FIXTURES, "v2", "account-details.answer.json"), "utf8");
  const entries = [900, 901, 902].map((unlockSlot) => ({ address: B, amount: 5_000_000n, unlockSlot }));
  for (const [kind, draft, detail] of [
    ["burn", builder().burnAsset(ASSET, 500n), { burnsRoot: false }],
    ["burn", builder().burn(10n ** 17n), { burnsRoot: true }],
    ["burn", builder().burn(10n ** 17n), undefined],
    ["time-lock-transfer", builder().timeLockTransfer(ASSET, entries), { entries: 3 }],
    ["time-lock-transfer", builder().timeLockTransfer(ASSET, entries.slice(1, 2)), undefined],
    // The facts of another kind are ignored.
    ["transfer", builder().transferAsset(ASSET, [{ address: B, amount: 1n }]), { burnsRoot: false, entries: 3 }],
  ]) {
    const length = draft.sign(alice).bytes.length;
    const name = `${kind} ${JSON.stringify(detail)}`;
    assert.equal(schedule.floor(kind, length, 1, detail), draft.summary.feeFloor, name);
    assert.equal(id.signingFacts(details, [], schedule, kind, length, 1, detail).feeFloor, draft.summary.feeFloor, name);
  }
  for (const detail of [{ entries: 1.5 }, { entries: -1 }, { entries: 2 ** 32 }, { entries: Number.NaN }, { burnsRoot: "no" }]) {
    assert.throws(() => schedule.floor("burn", 1000, 1, detail), (error) => error.code === "InvalidArgument", JSON.stringify(detail));
    assert.throws(() => id.signingFacts(details, [], schedule, "burn", 1000, 1, detail), (error) => error.code === "InvalidArgument", JSON.stringify(detail));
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

