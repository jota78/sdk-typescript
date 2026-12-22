// The IceRoot chain's formats (`@iceroot-network/sdk/id`) through the WebAssembly builds in Node:
// the specification vectors replayed record by record, the three transactions built, signed and
// decoded as native Rust builds and reads them (test/shared/id-checks.js, which the Chromium page
// runs as well), and the node API client against the recorded answers.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import "../shared/id-checks.js";
import * as sdk from "../../dist/node/index.js";
import * as id from "../../dist/node/id.js";
import * as webId from "../../dist/web/id.js";
import * as webSdk from "../../dist/web/index.js";
import { dist, root } from "./helpers.mjs";

const VECTORS = join(root, "test", "vectors");
const FIXTURES = join(root, "test", "fixtures", "v2");
const GENESIS = "745c690eeb2919b8eb82643a220ac49d880e8765d9bc134aa88ca69e0c7d30eb";

const text = (file) => readFileSync(join(VECTORS, "id", file), "utf8");
const fixture = (name) => readFileSync(join(FIXTURES, name));
const json = (name) => JSON.parse(fixture(name).toString("utf8"));

const files = () => ({
  I01: text("I01.jsonl"),
  I02: text("I02.jsonl"),
  I03: text("I03.jsonl"),
  I07: text("I07.jsonl"),
  I09: text("I09.jsonl"),
  I10: text("I10.jsonl"),
  I14: text("I14.jsonl"),
  phrase: text("devnet-fixtures/devnet-phrase.txt"),
  seeds: text("devnet-fixtures/devnet-seeds.json"),
  native: readFileSync(join(VECTORS, "wasm-native-id.json"), "utf8"),
});

test("the copied vector files are byte for byte the stored ones", () => {
  const manifest = JSON.parse(text("manifest.json"));
  for (const name of ["I01", "I02", "I03", "I07", "I09", "I10", "I14"]) {
    const entry = manifest.files[`${name}.jsonl`];
    const bytes = readFileSync(join(VECTORS, "id", `${name}.jsonl`));
    assert.equal(bytes.length, entry.bytes, name);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256, name);
  }
});

test("the copied recorded answers are byte for byte the stored ones", () => {
  const manifest = JSON.parse(readFileSync(join(FIXTURES, "manifest.json"), "utf8"));
  const names = Object.keys(manifest.files);
  assert.ok(names.length > 30);
  for (const name of names) {
    const bytes = readFileSync(join(FIXTURES, name));
    assert.equal(bytes.length, manifest.files[name].bytes, name);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.files[name].sha256, name);
  }
});

test("the vectors, the three transactions and their decodes in the Node build", async () => {
  const report = await globalThis.IceRootIdChecks.run({ sdk, id, files: files() });
  assert.deepEqual(report.failures, []);
  assert.equal(report.ok, true);
  assert.equal(report.tally["I02 transactions"], 26);
  assert.equal(report.tally["I03 signing payloads"], 22);
  assert.equal(report.tally["transactions signed and decoded"], 3);
  // The rest of the surface: the generated key, the proofs, the checks of plain values.
  assert.equal(report.tally["generated keys signed"], 1);
  assert.equal(report.tally["proofs"], 7);
  assert.equal(report.tally["authorization checks"], 3);
  assert.equal(report.tally["chain.parseAddress"], 12);
  assert.equal(report.tally["fee schedule round trips"], 1);
  // Every transaction listed here is verified in native Rust by scripts/check-id-signatures.mjs.
  assert.equal(report.signed.length, 10);
});

test("the same checks in the browser build run as a second module instance", async () => {
  await webSdk.init(readFileSync(join(dist, "web", "iceroot_sdk_bg.wasm")));
  await webId.initId(readFileSync(join(dist, "web", "iceroot_sdk_id_bg.wasm")));
  const report = await globalThis.IceRootIdChecks.run({ sdk: webSdk, id: webId, files: files() });
  assert.deepEqual(report.failures, []);
  assert.equal(report.ok, true);
});

function assetTransferVector() {
  // ac-bodies:725 in the frozen core's vectors/ac/ac-bodies.jsonl.
  const vector = JSON.parse(text("asset-transfer.json"));
  const { asset, items } = vector.input.body;
  const native = JSON.parse(files().native);
  const chain = id.IdChain.load(sdk.profiles.idDevnet(), native.network);
  const sender = native.accounts[0].address;
  const outputs = items.map(({ amount, recipient }) => ({
    address: chain.addressText(recipient),
    amount: BigInt(amount),
  }));
  const fees = id.FeeSchedule.firstMilestone();
  return { vector, asset, chain, sender, outputs, fees };
}

test("an asset transfer requires the asset release", () => {
  const { asset, chain, sender, outputs, fees } = assetTransferVector();
  const builder = id.IdBuilder.create(chain, fees, sender, 2n);
  assert.throws(
    () => builder.transferAsset(asset, outputs),
    (error) =>
      error.code === "BuildRefused" && error.details.problem === "asset_not_accepted" &&
      error.problem === "asset_not_accepted" && error.refusal.problem === "asset_not_accepted",
  );
});

test("an asset transfer encodes the frozen core's two-recipient body", () => {
  const { vector, asset, chain, sender, outputs, fees } = assetTransferVector();
  const draft = id.IdBuilder.create(chain, fees, sender, 2n, { assets: true }).transferAsset(asset, outputs);
  assert.equal(Buffer.from(draft.unsignedBytes.slice(-vector.output.length)).toString("hex"), vector.output.hex);
  assert.deepEqual(draft.preview("tice").operation, { asset, outputs });
  const root = "0".repeat(64);
  const builder = id.IdBuilder.create(chain, fees, sender, 2n);
  assert.deepEqual(builder.transferAsset(root, outputs).unsignedBytes, builder.transfer(outputs).unsignedBytes);
});

test("a signed name authorization round trips into a claim", () => {
  const record = text("I02.jsonl").trim().split("\n").map(JSON.parse).find(
    (entry) => entry.op === "tx_encode" && entry.input.fields.type_name === "NAME_CLAIM",
  );
  const { body, sender, nonce, fee, witness } = record.input.fields;
  const chain = id.IdChain.load(sdk.profiles.idDevnet(), JSON.parse(files().native).network);
  const authorization = id.NameAuthorization.create(chain, {
    name: body.name,
    holder: chain.addressText(body.holder),
    claimant: chain.addressText(sender),
    holderNonce: body.holder_nonce,
    expiry: body.expiry,
  });
  assert.equal(authorization.preview(chain).claimant, chain.addressText(sender));
  const entries = body.authorization.map(({ member, signature }) => ({ member, signature }));
  const signed = authorization.withEntries(entries).toFields(chain);
  const imported = id.NameAuthorization.fromFields(chain, JSON.stringify(signed));
  assert.deepEqual(imported.toFields(chain), signed);
  const builder = id.IdBuilder.create(chain, id.FeeSchedule.firstMilestone(), signed.claimant, nonce, {
    fee: { kind: "unchecked", amount: BigInt(fee) },
    signers: witness.map((entry) => entry.member),
  });
  assert.equal(Buffer.from(builder.nameClaim(imported, body.holder_nonce, 1n).unsignedBytes).toString("hex"), record.output.u);
});

test("the DNS presets pin network identities and require a live service", () => {
  const { presets, profiles } = sdk;
  assert.deepEqual(profiles.idDevnet().api, {
    relays: ["https://api-devnet.iceroot.com/api"],
    indexer: "https://api-devnet.iceroot.com/indexer/api",
  });
  assert.deepEqual(profiles.idDevnet().chain, { chainId: "27668", hrp: "tice" });
  assert.equal(presets.devnet.base, "https://api-devnet.iceroot.com");
  assert.deepEqual(presets.devnet.relay, { path: "/api" });
  assert.deepEqual(presets.devnet.indexer, { path: "/indexer/api" });
  assert.equal(presets.testnet.base, "https://api-testnet.iceroot.com");
  assert.deepEqual(presets.testnet.relay, { path: "/api" });
  assert.deepEqual(presets.testnet.indexer, { path: "/indexer/api" });
  assert.equal(presets.testnet.chainId, "17668");
  assert.equal(presets.testnet.hrp, "tice");
  assert.equal(presets.mainnet.base, "https://api-mainnet.iceroot.com");
  assert.equal(presets.mainnet.chainId, "7668");
  assert.equal(presets.mainnet.hrp, "ice");
  assert.throws(() => profiles.idTestnet(), sdk.InvalidProfile);
  assert.throws(() => profiles.idMainnet(), sdk.InvalidProfile);
  assert.throws(
    () => new id.IdSession(profiles.idDevnet(), "iceroot-devnet")
      .acceptConfiguration(answer("network-configuration.other-chain-id.answer.json")),
    (error) => error.code === "WrongChain" && error.details.problem === "chain-id",
  );
});

// ---- the node API client ------------------------------------------------------------------

const profile = (chain) =>
  sdk.profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"], ...chain });
const pinned = () => profile({ chainId: "27668", genesisHash: GENESIS });
const answer = (name, status = 200, headers = []) => ({ status, headers, body: fixture(name) });

function checkedSession(configuration = "network-configuration.answer.json") {
  const session = new id.IdSession(pinned(), "iceroot-devnet");
  session.acceptConfiguration(answer(configuration));
  return session;
}

test("an unchecked relay can only be asked for its configuration", () => {
  const session = new id.IdSession(pinned(), "iceroot-devnet");
  assert.equal(session.checked, false);
  assert.equal(session.pin, undefined);
  const request = session.configuration().request;
  assert.equal(request.method, "POST");
  assert.equal(request.target, "/network/configuration");
  assert.deepEqual(JSON.parse(request.body), json("request-common.json"));
  for (const operation of ["networkStatus", "accountDetails", "submit", "mempool"]) {
    assert.throws(
      () => session.prepare(operation, operation === "accountDetails" ? { address: "x" } : undefined),
      (error) => error instanceof id.RelayNotChecked && error.code === "RelayNotChecked",
      operation,
    );
  }
});

test("the network list names the network, and the configuration makes the session", () => {
  const list = id.IdCall.networkList();
  assert.equal(list.request.target, "/network/list");
  assert.equal(list.decode(answer("network-list.answer.json")).network_identifiers[0].network, "iceroot-devnet");
  const session = new id.IdSession(pinned(), "iceroot-devnet");
  const configuration = session.acceptConfiguration(answer("network-configuration.answer.json"));
  assert.deepEqual(configuration, json("network-configuration.answer.json"));
  assert.equal(session.checked, true);
  assert.deepEqual(session.pin, { chainId: "27668", genesisHash: GENESIS, network: "iceroot-devnet", hrp: "tice" });
  // A profile that pins nothing pins by the first relay.
  const open = new id.IdSession(profile({}), "iceroot-devnet");
  open.acceptConfiguration(answer("network-configuration.answer.json"));
  assert.equal(open.pin.chainId, "27668");
});

test("a relay of another chain is refused before anything of it is used", () => {
  for (const [file, problem] of [
    ["network-configuration.other-genesis.answer.json", "genesis-hash"],
    ["network-configuration.other-chain-id.answer.json", "chain-id"],
    ["network-configuration.other-network.answer.json", "network"],
  ]) {
    const session = new id.IdSession(pinned(), "iceroot-devnet");
    assert.throws(
      () => session.acceptConfiguration(answer(file)),
      (error) => error instanceof id.WrongChain && error.details.problem === problem,
      file,
    );
    assert.equal(session.checked, false, file);
  }
  assert.throws(
    () => checkedSession().prepare("networkStatus").decode(answer("network-status.other-genesis.answer.json")),
    (error) => error.code === "WrongChain",
  );
});

test("every route is a POST of the fixture's body and its answer comes back field for field", () => {
  const session = checkedSession();
  const cases = [
    ["networkStatus", {}, "/network/status", "request-common.json", "network-status.answer.json"],
    ["networkFees", { estimates: [{ operation: "TRANSFER", size: 5426, signatures: 1 }] }, "/network/fees", "network-fees.request.json", "network-fees.answer.json"],
    ["mempool", {}, "/mempool", "mempool.request.json", "mempool.answer.json"],
    ["mempoolTransaction", { transaction: "ab5de93e311dd1430b1c69616b8b693028ba985dcfaef649f9a8071256f3c378" }, "/mempool/transaction", "mempool-transaction.request.json", "mempool-transaction.answer.json"],
    ["accountBalance", { address: json("account-balance.request.json").account_identifier.address }, "/account/balance", "account-balance.request.json", "account-balance.answer.json"],
    ["accountAllBalances", { address: json("account-all-balances.request.json").account_identifier.address }, "/account/all-balances", "account-all-balances.request.json", "account-all-balances.answer.json"],
    ["accountDetails", { address: json("account-details.request.json").account_identifier.address }, "/account/details", "account-details.request.json", "account-details.answer.json"],
    ["submit", { transactions: ["0102030405", "06070809"] }, "/transaction/submit", "transaction-submit.request.json", "transaction-submit.answer.json"],
    ["validatorList", { statuses: ["active"] }, "/validator/list", "validator-list.request.json", "validator-list.answer.json"],
    ["roundValidators", {}, "/round/validators", "round-validators.request.json", "round-validators.answer.json"],
    ["block", {}, "/block", "block.request.json", "block-two.answer.json"],
    ["validator", { name: "exampleval" }, "/validator", "validator.request.json", "validator.answer.json"],
    ["validatorVoters", { name: json("validator-voters.request.json").validator_identifier.name }, "/validator/voters", "validator-voters.request.json", "validator-voters.answer.json"],
    ["name", { name: "exampleval" }, "/name", "name.request.json", "name.answer.json"],
    ["asset", { assetId: "ROOT" }, "/asset", "asset.request.json", "asset.answer.json"],
    ["assetList", {}, "/asset/list", "asset-list.request.json", "asset-list.answer.json"],
  ];
  for (const [operation, args, route, body, expected] of cases) {
    const call = session.prepare(operation, args);
    assert.equal(call.request.method, "POST", operation);
    assert.equal(call.request.target, route, operation);
    assert.deepEqual(JSON.parse(call.request.body), json(body), operation);
    assert.deepEqual(call.decode(answer(expected)), json(expected), operation);
  }
  assert.throws(() => session.prepare("noSuchOperation"), (error) => error.code === "InvalidArgument");
  assert.throws(() => session.prepare("networkStatus", { includeRaw: true }), (error) => error.code === "InvalidArgument");
});

test("a rate limit is a typed value and the node's errors keep their table", () => {
  const call = checkedSession().prepare("mempool");
  assert.throws(
    () => call.decode(answer("rate-limited.answer.json", 429)),
    (error) => error instanceof sdk.IceRootError && error.code === "RateLimited" && error.details.retryAfterSeconds === 60,
  );
  assert.throws(
    () => call.decode(answer("error-rate-limited-no-wait.answer.json", 429, [["Retry-After", "7"]])),
    (error) => error.code === "RateLimited" && error.details.retryAfterSeconds === 7,
  );
  assert.throws(
    () => call.decode(answer("error-block-not-found.answer.json", 404)),
    (error) =>
      error instanceof id.NodeError &&
      error.details.code === 2000 &&
      error.details.status === 404 &&
      typeof error.details.retriable === "boolean",
  );
  const submit = checkedSession().prepare("submit", { transactions: ["0102030405", "06070809"] });
  assert.equal(submit.decode(answer("transaction-submit.none-accepted.answer.json", 422)).invalid.length, 1);
});

test("the fee schedule of a configuration, and the nonce and floor of the next transaction", () => {
  assert.throws(() => checkedSession().feeSchedule(), (error) => error.code === "FeeUnavailable");
  const schedule = checkedSession("network-configuration.full-milestone.answer.json").feeSchedule();
  assert.equal(schedule.floor("transfer", 5426, 1), 40562500000000000n);
  const first = id.FeeSchedule.firstMilestone();
  const details = json("account-details.answer.json");
  const facts = id.signingFacts(details, [], first, "transfer", 5426, 1);
  assert.equal(facts.nonce, 2n);
  assert.equal(facts.carriesKey, false);
  assert.ok(facts.feeFloor > 0n);
  const pooled = json("mempool-transaction.nonce-five.answer.json").transaction;
  const pending = id.signingFacts(details, [pooled], first, "transfer", 5426, 1);
  assert.equal(pending.nonce, 6n);
  // The confirmed nonce, which a swap offer names, is not moved by the pool.
  // (the account's `nonce` is 0 and the pool holds 1: the next nonce is 2, the confirmed one 0).
  assert.equal(facts.confirmedNonce, 0n);
  assert.equal(pending.confirmedNonce, 0n);
  const fresh = id.signingFacts(json("account-details.new.answer.json"), [], first, "name-register", 400, 1);
  assert.deepEqual([fresh.nonce, fresh.carriesKey], [1n, true]);
});

// ---- sending through a transport ---------------------------------------------------------

/** A transport that answers a relay with the recorded answers, by route. */
function relayTransport(routes) {
  const sent = [];
  const transport = async (url, init) => {
    const path = new URL(url).pathname.slice("/api".length);
    sent.push({ path, method: init.method, headers: init.headers, redirect: init.redirect });
    const route = routes[path];
    assert.ok(route, path);
    const next = Array.isArray(route) ? route.shift() : route;
    return new Response(next.body ?? fixture(next.file), { status: next.status ?? 200, headers: next.headers ?? {} });
  };
  return { transport, sent };
}

const RELAY = "http://127.0.0.1:4003/api";

test("the fee schedule is read from the configuration and from the next block's fees, and serializes", () => {
  const expected = 40562500000000000n;
  const fromConfiguration = id.FeeSchedule.fromConfiguration(json("network-configuration.full-milestone.answer.json"));
  const fromFees = id.FeeSchedule.fromNextBlockFees(json("network-fees.answer.json"));
  assert.equal(fromConfiguration.floor("transfer", 5426, 1), expected);
  assert.equal(fromFees.floor("transfer", 5426, 1), expected);
  assert.equal(fromFees.floor("burn", 1000, 1), 0n);
  // The same schedule from the answer as text, and from the session that checked the relay.
  assert.deepEqual(id.FeeSchedule.fromConfiguration(fixture("network-configuration.full-milestone.answer.json").toString("utf8")).toJSON(), fromConfiguration.toJSON());
  assert.deepEqual(checkedSession("network-configuration.full-milestone.answer.json").feeSchedule().toJSON(), fromConfiguration.toJSON());
  // JSON.stringify gives the values, with the base rate as a decimal string, and they read back.
  const values = JSON.parse(JSON.stringify(fromFees));
  assert.equal(typeof values.minFee, "string");
  assert.deepEqual(id.FeeSchedule.fromValues(values).toJSON(), fromFees.toJSON());
  assert.equal(id.FeeSchedule.fromValues(JSON.stringify(fromFees)).floor("transfer", 5426, 1), expected);
  // A configuration without the fee values gives no schedule.
  assert.throws(() => id.FeeSchedule.fromConfiguration(json("network-configuration.answer.json")), (error) => error.code === "FeeUnavailable");
});

test("a relay is asked its network and its configuration, then serves the routes", async () => {
  const { transport, sent } = relayTransport({
    "/network/list": { file: "network-list.answer.json" },
    "/network/configuration": { file: "network-configuration.answer.json" },
    "/account/details": { file: "account-details.answer.json" },
  });
  const relay = await id.IdRelay.connect(pinned(), RELAY, { transport });
  assert.equal(relay.configuration.network, "iceroot-devnet");
  assert.equal(relay.session.checked, true);
  const details = await relay.request("accountDetails", { address: json("account-details.request.json").account_identifier.address });
  assert.equal(details.nonce, "0");
  assert.deepEqual(sent.map((request) => request.path), ["/network/list", "/network/configuration", "/account/details"]);
  assert.ok(sent.every((request) => request.method === "POST" && request.redirect === "manual"));
  assert.ok(sent.every((request) => request.headers["Content-Type"] === "application/json" || request.headers["content-type"] === "application/json"));
});

test("a relay of another chain is refused when it is connected", async () => {
  const { transport } = relayTransport({
    "/network/list": { file: "network-list.answer.json" },
    "/network/configuration": { file: "network-configuration.other-genesis.answer.json" },
  });
  await assert.rejects(
    id.IdRelay.connect(pinned(), RELAY, { transport }),
    (error) => error instanceof id.WrongChain && error.details.problem === "genesis-hash",
  );
});

test("a rate limit is waited out once and then returned as the typed value", async () => {
  const limited = { status: 429, file: "error-rate-limited-no-wait.answer.json", headers: { "retry-after": "1" } };
  // One 429, then the answer: the transport waits the node's one second and sends again.
  const once = relayTransport({
    "/network/list": { file: "network-list.answer.json" },
    "/network/configuration": { file: "network-configuration.answer.json" },
    "/mempool": [limited, { file: "mempool.answer.json" }],
  });
  const relay = await id.IdRelay.connect(pinned(), RELAY, { transport: once.transport });
  const started = Date.now();
  const page = await relay.request("mempool");
  assert.ok(Date.now() - started >= 900);
  assert.deepEqual(page, json("mempool.answer.json"));
  assert.equal(once.sent.filter((request) => request.path === "/mempool").length, 2);
  // A second 429 is the error, after the one wait.
  const twice = relayTransport({
    "/network/list": { file: "network-list.answer.json" },
    "/network/configuration": { file: "network-configuration.answer.json" },
    "/mempool": [limited, limited],
  });
  const stuck = await id.IdRelay.connect(pinned(), RELAY, { transport: twice.transport });
  await assert.rejects(stuck.request("mempool"), (error) => error.code === "RateLimited");
  assert.equal(twice.sent.filter((request) => request.path === "/mempool").length, 2);
  // The wait the node names in the body of its answer counts too (a recorded answer with one plain
  // number edited in memory: it carries no key, signature, proof or hash).
  const named = (seconds) => {
    const body = json("rate-limited.answer.json");
    body.details.retry_after_seconds = seconds;
    return { status: 429, body: JSON.stringify(body) };
  };
  const bodyWait = relayTransport({
    "/network/list": { file: "network-list.answer.json" },
    "/network/configuration": { file: "network-configuration.answer.json" },
    "/mempool": [named(1), { file: "mempool.answer.json" }],
  });
  const waiting = await id.IdRelay.connect(pinned(), RELAY, { transport: bodyWait.transport });
  const waitStart = Date.now();
  assert.deepEqual(await waiting.request("mempool"), json("mempool.answer.json"));
  assert.ok(Date.now() - waitStart >= 900, "the wait named in the body was kept");
  const bodyLong = relayTransport({
    "/network/list": { file: "network-list.answer.json" },
    "/network/configuration": { file: "network-configuration.answer.json" },
    "/mempool": [named(120)],
  });
  const tooLong = await id.IdRelay.connect(pinned(), RELAY, { transport: bodyLong.transport });
  const tooLongStart = Date.now();
  await assert.rejects(tooLong.request("mempool"), (error) => error.code === "RateLimited" && error.details.retryAfterSeconds === 120);
  assert.ok(Date.now() - tooLongStart < 1000);
  assert.equal(bodyLong.sent.filter((request) => request.path === "/mempool").length, 1);
  // A wait over a minute is not waited for at all.
  const long = relayTransport({
    "/network/list": { file: "network-list.answer.json" },
    "/network/configuration": { file: "network-configuration.answer.json" },
    "/mempool": [{ ...limited, headers: { "retry-after": "120" } }],
  });
  const refused = await id.IdRelay.connect(pinned(), RELAY, { transport: long.transport });
  const before = Date.now();
  await assert.rejects(refused.request("mempool"), (error) => error.code === "RateLimited" && error.details.retryAfterSeconds === 120);
  assert.ok(Date.now() - before < 1000);
  assert.equal(long.sent.filter((request) => request.path === "/mempool").length, 1);
});

test("a public key or address the module wrote that is not hex is a BadResponse, not empty bytes", () => {
  const key = id.IdKey.fromSeed(new Uint8Array(32).fill(7));
  try {
    assert.equal(key.publicKeyBytes.length, 1952);
    // The module always writes hex; a fault of it must not read as a zero-length key.
    key.publicKey = "zz";
    assert.throws(() => key.publicKeyBytes, (error) => error instanceof sdk.BadResponse);
  } finally {
    key.release();
  }
});

const history = (file) => json(`sealed-v1/${file}.json`);

test("the complete history fixture set matches the pinned Core manifest", () => {
  const sums = fixture("sealed-v1/SHA256SUMS");
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  assert.equal(hash(sums), "2c55d880a79a2d9307d998682dc39bb36faacada6c6089ec1dca638edd3db65c");
  for (const line of sums.toString().trimEnd().split("\n")) {
    const [digest, name] = line.split("  ");
    assert.equal(hash(fixture(`sealed-v1/${name}`)), digest, name);
  }
});

test("all unconfigured relay captures decode and history request bytes stay unchanged", () => {
  function capture(n) {
    const bytes = fixture(`sealed-v1/unchanged-off/api-${n}`);
    return { status: Number(bytes.subarray(0, 3)), body: bytes.subarray(bytes.indexOf(10) + 1) };
  }
  function check(call, n) {
    const response = capture(n);
    assert.ok(!call.request.body.includes("history_version"));
    const result = call.decode(response);
    assert.deepEqual(result, JSON.parse(response.body), `capture ${n}`);
    return result;
  }
  const network_identifier = check(id.IdCall.networkList(), 0).network_identifiers[0];
  const session = new id.IdSession(profile({}), network_identifier.network);
  // The recording's genesis differs from the one in the configuration example.
  const configuration = json("network-configuration.answer.json");
  configuration.genesis_hash = JSON.parse(capture(2).body).genesis_block_identifier.hash;
  session.acceptConfiguration({ status: 200, body: JSON.stringify(configuration) });
  assert.equal(check(session.prepare("networkOptions"), 1).history_versions, undefined);
  check(session.prepare("networkStatus"), 2);
  check(session.prepare("mempool"), 3);
  for (let index = 1; index <= 4; index++) {
    const n = 1 + 3 * index;
    const call = session.prepare("block", { block: { index }, includeRaw: true, historyVersion: 1 });
    assert.equal(call.request.body, JSON.stringify({ network_identifier, block_identifier: { index }, include_raw: true }));
    const { block } = check(call, n);
    for (const [i, row] of block.transactions.entries()) {
      const lookup = session.prepare("blockTransaction", {
        block: block.block_identifier, transaction: row.transaction_identifier.hash, includeRaw: true, historyVersion: 1,
      });
      assert.equal(lookup.request.body, JSON.stringify({
        network_identifier, block_identifier: block.block_identifier, transaction_identifier: row.transaction_identifier, include_raw: true,
      }));
      assert.deepEqual(check(lookup, n + 1 + i).transaction, row);
      if (!id.isBlockLevel(row)) {
        const activity = id.readActivity(row);
        assert.equal(activity.size, row.metadata.size);
        assert.equal("witnessStatus" in activity, false);
      }
    }
  }
  assert.throws(() => session.prepare("block").decode(capture(16)), (e) => e.historyRefusal === "unknown_field");
});

test("signed decoding checks a full row's id and refuses sealed input before parsing bytes", () => {
  const full = history("block-transaction.full-negotiated").transaction;
  const sealed = history("block-transaction.sealed").transaction;
  for (const session of [undefined, checkedSession("network-configuration.full-milestone.answer.json")]) {
    assert.equal(id.IdTransaction.decode(full, session).hex, full.metadata.raw);
    assert.throws(() => id.IdTransaction.decode(sealed, session), id.SealedTransaction);
    const contradictory = { ...sealed, metadata: { ...sealed.metadata, raw: full.metadata.raw } };
    assert.throws(() => id.IdTransaction.decode(contradictory, session), id.SealedTransaction);
    assert.throws(() => id.readActivity(contradictory), sdk.BadResponse);
    assert.throws(() => id.IdTransaction.decode({ ...full, transaction_identifier: { hash: GENESIS } }, session), id.InvalidHistoryBytes);
  }
  assert.throws(() => id.IdTransaction.decode(json("block-transaction.answer.json").transaction), id.InvalidHistoryBytes);
});

test("only options on this session enable history, never for pool requests", () => {
  const session = checkedSession();
  const other = checkedSession();
  const block = history("block.sealed").block;
  const transaction = block.transactions[0].transaction_identifier.hash;
  const lookup = { block: block.block_identifier, transaction, includeRaw: true, historyVersion: 1 };
  const body = (call) => JSON.parse(call.request.body);
  for (const versions of [undefined, [2], [1, 2], [1], undefined]) {
    const options = history("options.unconfigured.relay");
    options.history_versions = versions;
    session.prepare("networkOptions").decode({ status: 200, body: JSON.stringify(options) });
    const version = versions?.includes(1) ? 1 : undefined;
    assert.equal(body(session.prepare("block")).history_version, version);
    assert.equal(body(session.prepare("blockTransaction", lookup)).history_version, version);
    assert.equal(body(other.prepare("blockTransaction", lookup)).history_version, undefined);
    assert.equal(body(session.prepare("mempoolTransaction", { transaction, historyVersion: 1 })).history_version, undefined);
  }
  assert.throws(() => session.prepare("block", { historyVersion: 2 }), sdk.InvalidArgument);
  assert.throws(() => session.prepare("block", { historyVersion: "1" }), sdk.InvalidArgument);
});
