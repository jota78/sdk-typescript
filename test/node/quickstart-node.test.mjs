// The Node quickstart script (docs/quickstart/node.md) is run directly from the page's text against
// the model chain, so the documentation and the behaviour tested cannot drift apart.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import * as sdk from "../../dist/node/index.js";
import * as id from "../../dist/node/id.js";
import { modelChain } from "../e2e/model-chain.mjs";
import { root } from "./helpers.mjs";

const GENESIS = "745c690eeb2919b8eb82643a220ac49d880e8765d9bc134aa88ca69e0c7d30eb";
const PHRASE = readFileSync(join(root, "test", "vectors", "id", "devnet-fixtures", "devnet-phrase.txt"), "utf8").trim();
const SEEDS = readFileSync(join(root, "test", "vectors", "id", "devnet-fixtures", "devnet-seeds.json"), "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/** Extracts the `transfer.mjs` sample block from `docs/quickstart/node.md`. */
function scriptBody() {
  const page = readFileSync(join(root, "docs", "quickstart", "node.md"), "utf8");
  const marker = 'import { IceRootError, Mnemonic } from "@iceroot-network/sdk";';
  const start = page.indexOf(marker);
  assert.ok(start > 0, "the quickstart script is in docs/quickstart/node.md");
  const end = page.indexOf("\n```", start);
  const code = page.slice(start, end);
  // Strip the two static package import lines; the harness supplies those exact exports.
  return code
    .split("\n")
    .filter((line) => !line.startsWith("import "))
    .join("\n");
}

/** Runs `docs/quickstart/node.md` against `modelChain`, letting `onSubmit` override `/transaction/submit`. */
async function runQuickstart(onSubmit) {
  const model = modelChain({ id, phrase: PHRASE, fixtures: join(root, "test", "fixtures", "v2"), seeds: SEEDS, genesisHash: GENESIS });
  const logs = [];
  const errors = [];
  const submissions = [];
  const fakeConsole = {
    log: (...args) => logs.push(args.map(String).join(" ")),
    error: (...args) => errors.push(args.map(String).join(" ")),
  };
  const fakeProcess = {
    env: {
      ICEROOT_RELAY: "http://relay.model/api",
      FUNDING_PHRASE: PHRASE,
      ICEROOT_CHAIN_ID: "27668",
      ICEROOT_GENESIS_HASH: GENESIS,
    },
  };
  const fastTimeout = (fn) => setTimeout(fn, 1);
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    const path = new URL(url).pathname.replace(/^\/api/, "");
    if (path !== "/transaction/submit") {
      return model.transport(url, init);
    }
    const hex = JSON.parse(init.body).transactions[0].signed_transaction;
    const hash = id.IdTransaction.decode(hex).id;
    submissions.push({ hash, hex });
    if (onSubmit !== undefined) {
      const override = await onSubmit({ count: submissions.length, hash, hex, model, submitReal: () => model.transport(url, init) });
      if (override !== undefined) {
        return override;
      }
    }
    return model.transport(url, init);
  };
  const runner = new AsyncFunction(
    "IceRootError",
    "Mnemonic",
    "FeeSchedule",
    "IdBuilder",
    "IdChain",
    "IdKey",
    "IdRelay",
    "Root",
    "profiles",
    "console",
    "process",
    "setTimeout",
    scriptBody(),
  );
  try {
    await runner(
      sdk.IceRootError,
      sdk.Mnemonic,
      id.FeeSchedule,
      id.IdBuilder,
      id.IdChain,
      id.IdKey,
      id.IdRelay,
      id.Root,
      id.profiles,
      fakeConsole,
      fakeProcess,
      fastTimeout,
    );
    return { ok: true, logs, errors, submissions };
  } catch (error) {
    return { ok: false, error, logs, errors, submissions };
  } finally {
    globalThis.fetch = savedFetch;
  }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("the Node quickstart counts accepted, already_in_pool and already_confirmed for this tx as sent", async () => {
  const normal = await runQuickstart();
  assert.equal(normal.ok, true, String(normal.error));
  assert.equal(normal.submissions.length, 2);

  for (const refusal of ["already_in_pool", "already_confirmed"]) {
    const result = await runQuickstart(async ({ count, hash, submitReal, model }) => {
      if (count !== 1) return undefined;
      // Admit the transaction in the model first (as if an earlier attempt had succeeded).
      await submitReal();
      if (refusal === "already_confirmed") model.mine();
      return json(model.refusal(0, hash, refusal).body, 422);
    });
    assert.equal(result.ok, true, `${refusal}: ${String(result.error)}`);
    assert.equal(result.submissions.length, 2);
  }
});

test("the Node quickstart reports excess and invalid refusals clearly instead of Refused: undefined", async () => {
  const full = await runQuickstart(({ hash }) =>
    json({ accepted: [], broadcast: [], excess: [{ transaction_identifier: { hash }, reason: "pool_full" }], invalid: [] }, 422),
  );
  assert.equal(full.ok, false);
  assert.match(full.error.message, /^Refused:.*pool_full/);
  assert.doesNotMatch(full.error.message, /undefined/);

  const refused = await runQuickstart(({ hash, model }) => json(model.refusal(0, hash, "insufficient_balance").body, 422));
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /^Refused:.*insufficient_balance/);
});

test("the Node quickstart treats ambiguous verdicts and server errors as unknown outcome, never Refused", async () => {
  const missingId = await runQuickstart(() =>
    json(
      {
        accepted: [],
        broadcast: [],
        excess: [],
        invalid: [{ index: 0, error: { code: 3000, message: "transaction_refused", retriable: false, details: { refusal: "already_in_pool" } } }],
      },
      422,
    ),
  );
  assert.equal(missingId.ok, false);
  assert.match(missingId.error.message, /unknown/i);
  assert.ok(missingId.error.message.endsWith(`: ${missingId.submissions[0].hex}`), "it shows the signed bytes to send again");
  assert.doesNotMatch(missingId.error.message, /^Refused:/);

  const wrongHash = await runQuickstart(() =>
    json({ accepted: [{ hash: "00".repeat(32) }], broadcast: [{ hash: "00".repeat(32) }], excess: [], invalid: [] }, 200),
  );
  assert.equal(wrongHash.ok, false);
  assert.match(wrongHash.error.message, /unknown/i);
  assert.doesNotMatch(wrongHash.error.message, /^Refused:/);

  const serverError = await runQuickstart(() =>
    json({ code: 6001, message: "unavailable", retriable: true }, 503),
  );
  assert.equal(serverError.ok, false);
  assert.ok(
    serverError.errors.some((line) => /unknown/i.test(line)),
    `expected unknown-outcome warning in stderr, got: ${JSON.stringify(serverError.errors)}`,
  );
  assert.ok(serverError.errors.some((line) => line.endsWith(`: ${serverError.submissions[0].hex}`)), "it shows the signed bytes to send again");

  const clientError = await runQuickstart(() =>
    json({ code: 1000, message: "invalid_request", retriable: false }, 400),
  );
  assert.equal(clientError.ok, false);
  assert.equal(
    clientError.errors.some((line) => /unknown/i.test(line)),
    false,
    `HTTP 400 is a clear refusal, not an unknown outcome: ${JSON.stringify(clientError.errors)}`,
  );
});
