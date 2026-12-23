// The sandbox page of the Manifest V3 quickstart (docs/quickstart/mv3-extension.md) is run as the page
// runs it: the two classic scripts and the page's own script in one scope with no fetch, a message in, a
// message out. The wallet page's script is run too, with a page and a relay that are models. Both
// scripts are taken from the page's text, so the page and the test cannot differ.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";

import * as id from "../../dist/node/id.js";
import { modelChain } from "../e2e/model-chain.mjs";
import { dist, root } from "./helpers.mjs";

const PHRASE = readFileSync(join(root, "test", "vectors", "id", "devnet-fixtures", "devnet-phrase.txt"), "utf8").trim();
const NETWORK = {
  name: "iceroot-devnet",
  chainId: 27668,
  hrp: "tice",
  genesisHash: "745c690eeb2919b8eb82643a220ac49d880e8765d9bc134aa88ca69e0c7d30eb",
  epoch: "2026-01-01T00:00:00Z",
  token: { symbol: "ROOT", decimals: 18 },
  slip44: 1,
};

/** The text of the code block that begins with `first`, from the page. */
function block(first) {
  const text = readFileSync(join(root, "docs", "quickstart", "mv3-extension.md"), "utf8");
  const start = text.indexOf(first);
  assert.ok(start > 0, `${first} is in the page`);
  const open = text.lastIndexOf("```", start);
  const bodyStart = text.indexOf("\n", open) + 1;
  return text.slice(bodyStart, text.indexOf("\n```", start));
}

function sandbox() {
  const listeners = [];
  const parent = {};
  const replies = [];
  const context = vm.createContext({
    TextEncoder,
    TextDecoder,
    URL,
    WebAssembly,
    FinalizationRegistry,
    crypto: globalThis.crypto,
    atob,
    console,
    parent,
    BigInt,
  });
  context.globalThis = context;
  context.self = context;
  context.window = context;
  context.parent = parent;
  context.addEventListener = (type, listener) => listeners.push([type, listener]);
  const iife = join(dist, "iife");
  for (const file of ["iceroot-sdk-id.js", "iceroot-sdk-id-bytes.js"]) {
    vm.runInContext(readFileSync(join(iife, file), "utf8"), context, { filename: file });
  }
  vm.runInContext(block("// extension/sandbox.js"), context, { filename: "sandbox.js" });
  const post = (data, source = parent) => {
    for (const [, listener] of listeners) {
      listener({ source: Object.assign(source, { postMessage: (reply) => replies.push(reply) }), data });
    }
  };
  return { post, replies, parent };
}

function description(draftOverride = {}) {
  const profile = id.profiles.idDevnet({ relays: ["http://127.0.0.1:1/api"], chainId: "27668", genesisHash: NETWORK.genesisHash });
  const chain = id.IdChain.load(profile, NETWORK);
  const key = id.IdKey.fromPhrase(PHRASE, chain.profile, { index: 1 });
  const fees = id.FeeSchedule.firstMilestone();
  const outputs = [{ address: id.IdAddress.text("tice", new Uint8Array(32).fill(7)), amount: 12345n }];
  const draft = id.IdBuilder.create(chain, fees, key.address("tice"), 1n, { memo: "mv3" }).transfer(outputs);
  const request = {
    network: NETWORK,
    fees: fees.toJSON(),
    sender: key.address("tice"),
    nonce: "1",
    memo: "mv3",
    index: 1,
    phrase: PHRASE,
    outputs: outputs.map((output) => ({ address: output.address, amount: String(output.amount) })),
    expectedId: draft.id,
    expectedPayload: Buffer.from(draft.signingPayload).toString("hex"),
    ...draftOverride,
  };
  key.release();
  return { request, id: draft.id };
}

test("the quickstart's sandbox builds the draft again and signs the one that was reviewed", () => {
  const { post, replies } = sandbox();
  const { request, id: draftId } = description();
  post({ id: 1, op: "sign", args: request });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].ok, true, replies[0].error);
  assert.equal(replies[0].result.id, draftId);
  const read = id.IdTransaction.decode(replies[0].result.hex).summary("tice");
  assert.equal(read.id, draftId);
  assert.equal(read.operation.outputs[0].amount, 12345n);
});

test("the sandbox refuses a draft that is not the one reviewed, a phrase of another wallet, and a message from another window", () => {
  const { post, replies, parent } = sandbox();
  const { request } = description();
  post({ id: 2, op: "sign", args: { ...request, outputs: [{ ...request.outputs[0], amount: "99999" }] } });
  assert.equal(replies.at(-1).ok, false);
  assert.match(replies.at(-1).error, /not the transaction you reviewed/);
  post({ id: 3, op: "sign", args: { ...request, index: 2 } });
  assert.equal(replies.at(-1).ok, false);
  assert.match(replies.at(-1).error, /another wallet/);
  const before = replies.length;
  post({ id: 4, op: "sign", args: request }, { not: "the parent" });
  assert.equal(replies.length, before, "a message from a window that is not the parent gets no answer");
  assert.ok(parent);
});

const SEEDS = readFileSync(join(root, "test", "vectors", "id", "devnet-fixtures", "devnet-seeds.json"), "utf8");

/** The wallet page (extension/wallet.js) with a model page, the real sandbox and a model relay. */
async function walletPage(submit) {
  const elements = new Map();
  const element = (name) => {
    if (!elements.has(name)) elements.set(name, { value: "", textContent: "", hidden: name === "confirm", disabled: false, on: {}, addEventListener(type, listener) { this.on[type] = listener; } });
    return elements.get(name);
  };
  const signer = sandbox();
  let heard;
  const frame = element("signer");
  frame.contentWindow = {
    postMessage(data) {
      signer.post(data);
      const reply = signer.replies.at(-1);
      queueMicrotask(() => heard({ source: frame.contentWindow, data: reply }));
    },
  };
  const sent = [];
  const model = modelChain({ id, phrase: PHRASE, fixtures: join(root, "test", "fixtures", "v2"), seeds: SEEDS, genesisHash: NETWORK.genesisHash });
  const gate = { fees: undefined };
  const json = (value, status = 200) => new Response(typeof value === "string" ? value : JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const fetchModel = async (input, init) => {
    const url = String(input?.url ?? input);
    if (url.endsWith(".wasm")) return new Response(readFileSync(join(dist, "iife", "iceroot-sdk-id_bg.wasm")), { headers: { "content-type": "application/wasm" } });
    const path = new URL(url).pathname.replace(/^\/api/, "");
    if (path === "/network/fees") await gate.fees;
    if (path !== "/transaction/submit") return model.transport(url, init);
    const hash = id.IdTransaction.decode(JSON.parse(init.body).transactions[0].signed_transaction).id;
    sent.push(hash);
    const outcome = await submit(sent.length);
    if (outcome === "lost") throw new TypeError("Failed to fetch");
    if (outcome === "accepted") return json({ accepted: [{ hash }], broadcast: [{ hash }], excess: [], invalid: [] });
    if (typeof outcome === "number") return json({ code: outcome === 503 ? 6001 : 1000, message: outcome === 503 ? "unavailable" : "invalid_request", retriable: outcome === 503 }, outcome);
    return json({ accepted: [], broadcast: [], excess: [], invalid: [{ index: 0, transaction_identifier: { hash }, error: { code: 3000, message: "transaction_refused", retriable: false, details: { refusal: outcome } } }] }, 422);
  };
  const context = vm.createContext({
    TextEncoder, TextDecoder, URL, WebAssembly, FinalizationRegistry, Response, Request, Headers, AbortController, AbortSignal,
    crypto: globalThis.crypto, atob, btoa, console, BigInt, setTimeout, clearTimeout, queueMicrotask, fetch: fetchModel,
    location: { href: "https://extension.example/wallet.html" }, document: { getElementById: element },
  });
  context.globalThis = context;
  context.self = context;
  context.window = context;
  context.addEventListener = (_type, listener) => (heard = listener);
  vm.runInContext(readFileSync(join(dist, "iife", "iceroot-sdk-id.js"), "utf8"), context, { filename: "iceroot-sdk-id.js" });
  await vm.runInContext(block("// extension/wallet.js"), context, { filename: "wallet.js" });
  element("phrase").value = PHRASE;
  element("to").value = id.IdAddress.text("tice", new Uint8Array(32).fill(7));
  element("amount").value = "1.5";
  return {
    sent, gate, element,
    review: () => element("send").on.submit({ preventDefault() {} }),
    // As a browser does: a hidden or a disabled button hears no press.
    press: async () => (element("confirm").hidden || element("confirm").disabled ? undefined : element("confirm").on.click()),
    status: () => element("status").textContent,
  };
}

test("the wallet page sends once for two presses, and says what the node said", async () => {
  const page = await walletPage(() => "accepted");
  await page.review();
  assert.match(page.element("review").textContent, /Send 1\.5 ROOT/, page.status());
  await Promise.all([page.press(), page.press()]);
  assert.equal(page.sent.length, 1);
  assert.match(page.status(), /^Sent: /);
  assert.equal(page.element("confirm").hidden, true);

  const refused = await walletPage(() => "insufficient_balance");
  await refused.review();
  await refused.press();
  assert.equal(refused.status(), "The node refused the transfer.");
  assert.equal(refused.element("confirm").hidden, true);

  const turnedDown = await walletPage(() => 400);
  await turnedDown.review();
  await turnedDown.press();
  assert.match(turnedDown.status(), /could not be sent/);
  assert.equal(turnedDown.element("confirm").hidden, true);
});

for (const first of ["lost", 503]) {
  for (const [second, says] of [["already_in_pool", /^Sent: /], ["already_confirmed", /^Sent: /], ["accepted", /^Sent: /], ["bad_nonce", /may have received it before/]]) {
    test(`the wallet page sends the same transfer again after ${first === 503 ? "a server error" : "a lost answer"}, then ${second}`, async () => {
      const page = await walletPage((count) => (count === 1 ? first : second));
      await page.review();
      await page.press();
      assert.match(page.status(), /may have received the transfer/);
      // No other transfer can be prepared meanwhile.
      await page.review();
      await page.press();
      assert.match(page.status(), says);
      assert.equal(page.sent.length, 2);
      assert.equal(page.sent[1], page.sent[0]);
      assert.equal(page.element("confirm").hidden, true);
    });
  }
}

test("a Review that ends after the press does not replace the transfer that was sent", async () => {
  const page = await walletPage((count) => (count === 1 ? "lost" : "already_in_pool"));
  await page.review();
  let open;
  page.gate.fees = new Promise((resolve) => (open = resolve));
  const late = page.review();
  await page.press();
  assert.equal(page.sent.length, 0, "a new Review takes the earlier confirmation away");
  open();
  await late;
  await page.press();
  await page.press();
  assert.equal(page.sent.length, 2);
  assert.equal(page.sent[1], page.sent[0]);
});
