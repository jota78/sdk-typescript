// The example wallet (examples/vite-react-wallet) as built, run in Chromium against a model of the
// chain's node API (test/e2e/model-chain.mjs) that is served next to it, under the page policy the
// build sets. The wallet's own components and the SDK's own build run; only the chain is a model.
// The behaviours here were wrong once: a confirmation that could show other fields than the
// draft it signs, a late balance answer replacing a newer one, blocked site storage reported as a
// network outage, a sign-in whose website origin came from a text box, and a send whose outcome
// was unknown or already admitted, which could be made a second time as a new transfer.

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// @ts-expect-error plain JavaScript modules without declarations
import { buildExample, EXAMPLE, prepareExample } from "../../scripts/example.mjs";
// @ts-expect-error plain JavaScript module without declarations
import { modelChain } from "../e2e/model-chain.mjs";
// @ts-expect-error built package without declarations for this import path
import * as id from "../../dist/node/id.js";
import { serve } from "./static-server.mjs";

const ROOT = new URL("../..", import.meta.url).pathname;
const GENESIS = "745c690eeb2919b8eb82643a220ac49d880e8765d9bc134aa88ca69e0c7d30eb";
const PHRASE = readFileSync(join(ROOT, "test", "vectors", "id", "devnet-fixtures", "devnet-phrase.txt"), "utf8").trim();
const SEEDS = readFileSync(join(ROOT, "test", "vectors", "id", "devnet-fixtures", "devnet-seeds.json"), "utf8");
const ROOT_UNIT = 10n ** 18n;
const SITE = "https://validators.example";

test.describe.configure({ mode: "serial" });

interface Held {
  /** Called with each request of the wallet to the model; may delay or change the answer. */
  hook?: (path: string, body: any, answer: () => Promise<{ status: number; text: string }>) => Promise<{ status: number; text: string }>;
  /** The `/transaction/submit` bodies the model received. */
  submissions: { transactions: { signed_transaction: string }[] }[];
}

let server: Server;
let wallet: { url: string; close: () => Promise<void> };
let model: any;
let relayUrl = "";
const held: Held = { submissions: [] };
let profile: any;
let chain: any;

const addressOf = (index: number): string => {
  const key = id.IdKey.fromPhrase(PHRASE, profile, { index });
  const address = key.address(chain.hrp);
  key.release();
  return address;
};

function bodyOf(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
  });
}

test.beforeAll(async () => {
  test.setTimeout(600_000);
  model = modelChain({ id, phrase: PHRASE, fixtures: join(ROOT, "test", "fixtures", "v2"), seeds: SEEDS, genesisHash: GENESIS });
  // The relay's address is part of the build, so the model is listening before the wallet is built.
  // Like the public devnet, it sends CORS headers: the wallet's page is on another origin.
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, accept", "Access-Control-Allow-Methods": "POST, OPTIONS" };
  const relayServer = createServer((request, response) => {
    void (async () => {
      if (request.method === "OPTIONS") {
        response.writeHead(204, cors).end();
        return;
      }
      const path = new URL(request.url ?? "/", "http://x").pathname.replace(/^\/api/, "");
      const text = await bodyOf(request);
      const body = text === "" ? {} : JSON.parse(text);
      if (path === "/transaction/submit") held.submissions.push(body);
      const answer = async () => {
        const result = await model.transport(`http://127.0.0.1${request.url}`, { method: request.method, body: text === "" ? "{}" : text });
        return { status: result.status, text: await result.text() };
      };
      const result = held.hook === undefined ? await answer() : await held.hook(path, body, answer);
      response.writeHead(result.status, { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" }).end(result.text);
    })();
  });
  await new Promise<void>((done) => relayServer.listen(0, "127.0.0.1", done));
  server = relayServer;
  relayUrl = `http://127.0.0.1:${(relayServer.address() as { port: number }).port}/api`;

  prepareExample();
  await buildExample(relayUrl);
  // The page is served by its own origin; the build allows connections to the relay's.
  wallet = await serve(join(EXAMPLE, "dist"), { connect: [new URL(relayUrl).origin] });

  profile = id.profiles.idDevnet({ relays: [relayUrl], chainId: "27668", genesisHash: GENESIS });
  const relay = await id.IdRelay.connect(profile, relayUrl, { transport: model.transport, rateLimit: false });
  const live = relay.configuration;
  chain = id.IdChain.load(profile, { name: live.network, chainId: Number(live.chain_id), hrp: live.hrp, genesisHash: live.genesis_hash, epoch: live.epoch, token: live.token, slip44: 1 });
});

test.afterAll(async () => {
  await wallet?.close();
  await new Promise<void>((done) => (server === undefined ? done() : server.close(() => done())));
});

test.beforeEach(() => {
  held.hook = undefined;
  held.submissions = [];
});

async function open(page: Page): Promise<void> {
  await page.goto(wallet.url + "/index.html");
  await unlock(page, PHRASE);
}

async function unlock(page: Page, phrase: string): Promise<void> {
  await page.getByLabel("Recovery phrase").fill(phrase);
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
}

test("the confirmation shows the draft that will be signed, and an edit after Review discards it", async ({ page }) => {
  const first = addressOf(1);
  const second = addressOf(2);
  await open(page);
  await page.getByLabel("To", { exact: true }).fill(first);
  await page.getByLabel("Amount (ROOT)").fill("5");
  await page.getByLabel("Memo").fill("first memo");
  await page.getByRole("button", { name: "Review" }).click();
  const confirmation = page.locator(".notice", { hasText: "Sign and send" });
  await expect(confirmation).toContainText(`Send 5 ROOT to ${first}`);
  await expect(confirmation).toContainText("first memo");

  // An ordinary edit: the held draft is gone, so nothing stale can be confirmed.
  await page.getByLabel("Amount (ROOT)").fill("11");
  await page.getByLabel("To", { exact: true }).fill(second);
  await expect(page.getByRole("button", { name: "Sign and send" })).toHaveCount(0);
  expect(held.submissions).toHaveLength(0);

  await page.getByLabel("Memo").fill("second memo");
  await page.getByRole("button", { name: "Review" }).click();
  await expect(confirmation).toContainText(`Send 11 ROOT to ${second}`);
  await expect(confirmation).toContainText("second memo");
  const shown = await confirmation.innerText();
  await page.getByRole("button", { name: "Sign and send" }).click();
  await expect(page.getByRole("status")).toContainText("Sent:");

  // What was displayed, approved and dispatched agree.
  expect(held.submissions).toHaveLength(1);
  const sent = id.IdTransaction.decode(held.submissions[0]!.transactions[0]!.signed_transaction).summary(chain.hrp);
  expect(sent.detail.outputs).toEqual([{ address: second, amount: 11n * ROOT_UNIT }]);
  expect(sent.memo).toBe("second memo");
  expect(shown).toContain(second);
  expect(shown).toContain("second memo");
  expect(shown).toContain("Send 11 ROOT");
});

/** Fills the form and asks for a review confirmation. */
async function prepareReview(page: Page, amount: string): Promise<void> {
  await page.getByLabel("To", { exact: true }).fill(addressOf(1));
  await page.getByLabel("Amount (ROOT)").fill(amount);
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.locator(".notice", { hasText: "Sign and send" })).toContainText(`Send ${amount} ROOT`);
}

/** The raw signed hex strings and decoded ids submitted so far. */
const submittedHex = (): string[] => held.submissions.map((body) => body.transactions[0]!.signed_transaction);
const submittedIds = (): string[] => submittedHex().map((hex) => id.IdTransaction.decode(hex).id);

test("a second press while the node answers sends nothing more", async ({ page }) => {
  let release = (): void => {};
  held.hook = async (path, _body, answer) => {
    if (path === "/transaction/submit") await new Promise<void>((resolve) => (release = resolve));
    return answer();
  };
  await open(page);
  await prepareReview(page, "1");
  const press = page.getByRole("button", { name: "Sign and send" });
  await press.dblclick();
  await expect.poll(() => held.submissions.length).toBe(1);
  await expect(press).toBeDisabled();
  await expect(page.getByLabel("Amount (ROOT)")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Review" })).toBeDisabled();
  await page.waitForTimeout(300);
  release();
  await expect(page.getByRole("status")).toContainText("Sent:");
  expect(held.submissions).toHaveLength(1);
  await expect(page.getByLabel("Amount (ROOT)")).toBeEnabled();
});

for (const { name, first } of [
  { name: "a server error", first: { status: 503, text: JSON.stringify({ code: 6001, message: "unavailable", retriable: true }) } },
  { name: "a proxy error page", first: { status: 502, text: "<html>Bad Gateway</html>" } },
]) {
  for (const { then, refusal, says } of [
    { then: "already in pool", refusal: "already_in_pool", says: "Sent:" },
    { then: "already confirmed", refusal: "already_confirmed", says: "Sent:" },
    { then: "refused on retry", refusal: "bad_nonce", says: "may have received it before" },
  ]) {
    test(`${name} keeps the same signed transfer open, then ${then}`, async ({ page }) => {
      held.hook = async (path, body, answer) => {
        if (path !== "/transaction/submit") return answer();
        if (held.submissions.length === 1) return first;
        const hash = id.IdTransaction.decode(body.transactions[0].signed_transaction).id;
        const reply = model.refusal(0, hash, refusal);
        return { status: reply.status, text: JSON.stringify(reply.body) };
      };
      await open(page);
      await prepareReview(page, "1");
      const press = page.getByRole("button", { name: "Sign and send" });
      await press.click();
      await expect(page.getByRole("status")).toContainText("may have received the transfer");
      await expect(page.getByRole("button", { name: "Review" })).toBeDisabled();
      await expect(page.getByLabel("To", { exact: true })).toBeDisabled();
      await expect(press).toBeEnabled();
      await press.click();
      await expect(page.getByRole("status")).toContainText(says);
      await expect(press).toHaveCount(0);
      expect(submittedIds()).toHaveLength(2);
      expect(submittedIds()[1]).toBe(submittedIds()[0]);
      expect(submittedHex()[1]).toBe(submittedHex()[0]);
    });
  }
}

test("Lock keeps a transfer without a clear answer for the account that signed it", async ({ page }) => {
  held.hook = async (path, body, answer) => {
    if (path !== "/transaction/submit") return answer();
    if (held.submissions.length === 1) return { status: 503, text: JSON.stringify({ code: 6001, message: "unavailable", retriable: true }) };
    const reply = model.refusal(0, id.IdTransaction.decode(body.transactions[0].signed_transaction).id, "already_in_pool");
    return { status: reply.status, text: JSON.stringify(reply.body) };
  };
  await open(page);
  await prepareReview(page, "1");
  const press = page.getByRole("button", { name: "Sign and send" });
  await press.click();
  await expect(page.getByRole("status")).toContainText("may have received the transfer");

  // Another account sees nothing of it.
  await page.getByRole("button", { name: "Lock" }).click();
  await unlock(page, `${"abandon ".repeat(23)}art`);
  await expect(page.getByLabel("Amount (ROOT)")).toBeEnabled();
  await expect(press).toHaveCount(0);

  // The same account can only send the same signed transfer again.
  await page.getByRole("button", { name: "Lock" }).click();
  await unlock(page, PHRASE);
  await expect(page.getByRole("status")).toContainText("may have received the transfer");
  await expect(page.locator(".notice", { hasText: "Sign and send" })).toContainText(`Send 1 ROOT to ${addressOf(1)}`);
  await expect(page.getByLabel("Amount (ROOT)")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Review" })).toBeDisabled();
  await press.click();
  await expect(page.getByRole("status")).toContainText("Sent:");
  await expect(page.getByLabel("Amount (ROOT)")).toBeEnabled();
  expect(submittedHex()).toHaveLength(2);
  expect(submittedHex()[1]).toBe(submittedHex()[0]);

  // After the clear answer the transfer is not offered again.
  await page.getByRole("button", { name: "Lock" }).click();
  await unlock(page, PHRASE);
  await expect(page.getByLabel("Amount (ROOT)")).toBeEnabled();
  await expect(press).toHaveCount(0);
});

test("an ambiguous submit verdict or a rate limit after an unclear answer stays open", async ({ page }) => {
  held.hook = async (path, body, answer) => {
    if (path !== "/transaction/submit") return answer();
    const hash = id.IdTransaction.decode(body.transactions[0].signed_transaction).id;
    if (held.submissions.length === 1) {
      // already_in_pool without transaction_identifier leaves the outcome unknown.
      return {
        status: 422,
        text: JSON.stringify({
          accepted: [],
          broadcast: [],
          excess: [],
          invalid: [{ index: 0, error: { code: 3000, message: "transaction_refused", retriable: false, details: { refusal: "already_in_pool" } } }],
        }),
      };
    }
    if (held.submissions.length === 2) {
      // RateLimited on retry must not clear the open state or claim "could not be sent".
      return { status: 429, text: JSON.stringify({ code: 5000, message: "rate_limited", retriable: true, details: { retry_after_seconds: 120 } }) };
    }
    const confirmed = model.refusal(0, hash, "already_confirmed");
    return { status: confirmed.status, text: JSON.stringify(confirmed.body) };
  };
  await open(page);
  await prepareReview(page, "1");
  const press = page.getByRole("button", { name: "Sign and send" });
  await press.click();
  await expect(page.getByRole("status")).toContainText("may have received the transfer");
  await expect(page.getByLabel("Amount (ROOT)")).toBeDisabled();
  await press.click();
  await expect(page.getByRole("status")).toContainText("may have received the transfer");
  await expect(page.getByLabel("Amount (ROOT)")).toBeDisabled();
  await press.click();
  await expect(page.getByRole("status")).toContainText("Sent:");
  expect(submittedHex()).toHaveLength(3);
  expect(submittedHex()[1]).toBe(submittedHex()[0]);
  expect(submittedHex()[2]).toBe(submittedHex()[0]);
});

test("clear errors below HTTP 500, rate limits, excess and refusals leave the form free", async ({ page }) => {
  held.hook = async (path, body, answer) => {
    if (path !== "/transaction/submit") return answer();
    const hash = id.IdTransaction.decode(body.transactions[0].signed_transaction).id;
    if (held.submissions.length === 1) {
      return { status: 400, text: JSON.stringify({ code: 1000, message: "invalid_request", retriable: false }) };
    }
    if (held.submissions.length === 2) {
      return { status: 429, text: JSON.stringify({ code: 5000, message: "rate_limited", retriable: true, details: { retry_after_seconds: 120 } }) };
    }
    if (held.submissions.length === 3) {
      return { status: 422, text: JSON.stringify({ accepted: [], broadcast: [], excess: [{ transaction_identifier: { hash }, reason: "pool_full" }], invalid: [] }) };
    }
    const refused = model.refusal(0, hash, "fee_too_low");
    return { status: refused.status, text: JSON.stringify(refused.body) };
  };
  await open(page);
  await prepareReview(page, "1");
  const press = page.getByRole("button", { name: "Sign and send" });
  await press.click();
  await expect(page.getByRole("status")).not.toContainText("may have received");
  await expect(page.getByLabel("Amount (ROOT)")).toBeEnabled();
  await press.click();
  await expect(page.getByRole("status")).not.toContainText("may have received");
  await expect(page.getByLabel("Amount (ROOT)")).toBeEnabled();
  await press.click();
  await expect(page.getByRole("status")).toHaveText("The node refused the transfer.");
  await expect(page.getByLabel("Amount (ROOT)")).toBeEnabled();

  await prepareReview(page, "2");
  await press.click();
  await expect(page.getByRole("status")).toHaveText("The node refused the transfer.");
  await expect(page.getByLabel("Amount (ROOT)")).toBeEnabled();
});

test("an edit while Review waits on the node discards that confirmation", async ({ page }) => {
  let release = (): void => {};
  held.hook = async (path, _body, answer) => {
    const real = await answer();
    if (path === "/network/fees") await new Promise<void>((resolve) => (release = resolve));
    return real;
  };
  await open(page);
  await page.getByLabel("To", { exact: true }).fill(addressOf(1));
  await page.getByLabel("Amount (ROOT)").fill("5");
  const asked = page.waitForRequest((request) => request.url().endsWith("/network/fees"));
  await page.getByRole("button", { name: "Review" }).click();
  await asked;
  await page.getByLabel("Amount (ROOT)").fill("11");
  await page.waitForTimeout(200);
  release();
  await page.waitForTimeout(500);
  await expect(page.getByRole("button", { name: "Sign and send" })).toHaveCount(0);
});

test("a balance answer that arrives late does not replace a newer one", async ({ page }) => {
  const balances: { release: () => void }[] = [];
  let reads = 0;
  held.hook = async (path, _body, answer) => {
    if (path !== "/account/balance") return answer();
    reads += 1;
    const mine = reads;
    const real = await answer();
    const body = JSON.parse(real.text);
    if (mine === 1) {
      body.balances[0].value = String(5n * ROOT_UNIT);
      await new Promise<void>((resolve) => balances.push({ release: resolve }));
    } else {
      body.balances[0].value = String(11n * ROOT_UNIT);
    }
    return { status: real.status, text: JSON.stringify(body) };
  };
  await page.clock.install();
  await open(page);
  await expect.poll(() => reads).toBe(1);
  // The second periodic read overtakes the first, which is still held by the relay.
  await page.clock.fastForward(8_000);
  await expect(page.getByText("11 ROOT")).toBeVisible();
  balances[0]!.release();
  await expect.poll(() => reads).toBe(2);
  await page.waitForTimeout(500);
  await expect(page.getByText("11 ROOT")).toBeVisible();
  await expect(page.getByText("5 ROOT")).toHaveCount(0);
});

test("a browser that blocks site storage still connects and says what it cannot keep", async ({ context, page }) => {
  await context.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("storage is blocked", "SecurityError");
      },
    });
  });
  await page.goto(wallet.url + "/index.html");
  await expect(page.getByRole("heading", { name: "Restore" })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("blocks site storage");
  await expect(page.getByText("network is unavailable")).toHaveCount(0);
  await page.getByLabel("Recovery phrase").fill(PHRASE);
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
});

/** A website at an https origin that opens the wallet and hears its replies. */
async function website(context: BrowserContext, origin: string): Promise<Page> {
  await context.route(`${origin}/**`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>site</title>" }));
  const site = await context.newPage();
  await site.goto(origin + "/");
  await site.evaluate(() => {
    (window as any).replies = [];
    window.addEventListener("message", (event) => (window as any).replies.push({ origin: event.origin, data: event.data }));
  });
  return site;
}

test("a sign-in is signed for the origin the browser reports for the website, never for a typed one", async ({ context, page: unused }) => {
  void unused;
  const site = await website(context, SITE);
  const [popup] = await Promise.all([context.waitForEvent("page"), site.evaluate((url) => void ((window as any).wallet = window.open(url)), wallet.url + "/index.html")]);
  await open(popup);
  await expect(popup.getByLabel("Website origin")).toHaveCount(0);
  const walletOrigin = new URL(wallet.url).origin;
  const ask = (data: unknown) => site.evaluate(([payload, target]) => (window as any).wallet.postMessage(payload, target), [data, walletOrigin] as const);
  const replies = () => site.evaluate(() => (window as any).replies as { origin: string; data: any }[]);

  await ask({ type: "iceroot.signin.identity" });
  await expect.poll(async () => (await replies()).length).toBe(1);
  const identity = (await replies())[0]!;
  expect(identity.origin).toBe(walletOrigin);
  const challenge = (origin: string): string => {
    const now = new Date();
    return id.IdSignIn.build(chain, { origin, publicKey: identity.data.publicKey, nonce: "ab".repeat(32), issuedAt: now, expiresAt: new Date(now.getTime() + 300_000) });
  };

  // A challenge for another website, relayed by this one, is refused: the browser says who asks.
  await ask({ type: "iceroot.signin.request", message: challenge("https://evil.example"), origin: "https://evil.example" });
  await expect(popup.getByText(`${SITE} asks you to sign in.`)).toBeVisible();
  await popup.getByRole("button", { name: "Sign", exact: true }).click();
  await expect(popup.getByRole("alert")).toBeVisible();
  expect((await replies()).filter((reply) => reply.data.type === "iceroot.signin.signature")).toHaveLength(0);

  // The challenge the website built for itself is signed, and the signature goes back to it.
  await ask({ type: "iceroot.signin.request", message: challenge(SITE) });
  await popup.getByRole("button", { name: "Sign", exact: true }).click();
  await expect.poll(async () => (await replies()).filter((reply) => reply.data.type === "iceroot.signin.signature").length).toBe(1);
  const signature = (await replies()).find((reply) => reply.data.type === "iceroot.signin.signature")!;
  expect(signature.origin).toBe(walletOrigin);
  expect(signature.data.signature).toMatch(/^[0-9a-f]{6618}$/);
});
