# Quickstart: Manifest V3 extension

A Chromium extension with three isolated contexts:

- a **wallet page** (an extension page) that talks to the network and builds drafts;
- a **sandbox page** that holds a key only while it signs, and has no network access at all (`connect-src 'none'`);
- a **service worker** that can check website sign-in messages with the SDK's parser (loaded the same way as the sandbox; this page does not repeat it).

The wallet page reviews a transfer, describes it to the sandbox, the sandbox builds the same draft again, checks that it is the one reviewed, and signs it, and the wallet page submits the result.

Requirements: Node.js 22 or later, Chromium or Chrome 120 or later, and a devnet (see [Devnet](../devnet.md)).

## How each context loads the SDK

The chain's formats are a module of their own, `iceroot_sdk_id_bg.wasm`, with a classic-script build `iceroot-sdk-id.js` (global `IceRootSdkId`) and its bytes in `iceroot-sdk-id-bytes.js` (global `IceRootSdkIdWasmBytes`).

| Context | Loading | Why |
|---|---|---|
| Wallet page | `await IceRootSdkId.initId(url)` fetches the `.wasm` file | Extension pages may fetch their own files |
| Sandbox page | `IceRootSdkId.initIdSync(IceRootSdkIdWasmBytes)` | `connect-src 'none'` also blocks fetching the module |
| Service worker | `importScripts` of the same two files, then `initIdSync` | Synchronous compilation is allowed off the main thread |

All three need `'wasm-unsafe-eval'` in their Content Security Policy.

## 1. Project layout

<!-- sample: plain -->
```text
iceroot-mv3-quickstart/
  package.json
  scripts/copy-sdk.mjs
  extension/
    manifest.json
    wallet.html
    wallet.js
    sandbox.html
    sandbox.js
    vendor/iceroot-sdk/      written by scripts/copy-sdk.mjs
```

<!-- sample: pending; needs: release-tarball -->
```sh
mkdir iceroot-mv3-quickstart && cd iceroot-mv3-quickstart
npm init -y
npm pkg set type=module scripts.build="node scripts/copy-sdk.mjs"
npm install https://github.com/iceroot-network/sdk-typescript/releases/download/v0.1.0/iceroot-network-sdk-0.1.0.tgz
```

## 2. Copy the SDK's files into the extension

An extension cannot load files from `node_modules`. Copy the classic-script build into the extension at build time:

<!-- sample: plain -->
```js
// scripts/copy-sdk.mjs
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.resolve("@iceroot-network/sdk/iife/id"));
const source = path.dirname(script);
const target = path.resolve("extension/vendor/iceroot-sdk");
await mkdir(target, { recursive: true });
for (const file of ["iceroot-sdk-id.js", "iceroot-sdk-id_bg.wasm", "iceroot-sdk-id-bytes.js"]) {
  await cp(path.join(source, file), path.join(target, file));
}
console.log(`Copied the SDK into ${target}`);
```

Add `extension/vendor/` to `.gitignore`, and run `npm run build` after every SDK upgrade.

## 3. Manifest

<!-- sample: plain -->
```json
{
  "manifest_version": 3,
  "name": "IceRoot SDK quickstart",
  "version": "0.1.0",
  "minimum_chrome_version": "120",
  "action": { "default_title": "Open the wallet" },
  "sandbox": { "pages": ["sandbox.html"] },
  "content_security_policy": {
    "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; frame-src 'self'",
    "sandbox": "sandbox allow-scripts; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; connect-src 'none'; default-src 'none'"
  }
}
```

## 4. Sandbox page: keys only, no network

<!-- sample: plain -->
```html
<!-- extension/sandbox.html -->
<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'; object-src 'none'; base-uri 'none'">
<script src="vendor/iceroot-sdk/iceroot-sdk-id.js"></script>
<script src="vendor/iceroot-sdk/iceroot-sdk-id-bytes.js"></script>
<script src="sandbox.js"></script>
```

The sandbox answers one operation, `sign`. It is described a transfer as plain data (the network description, the fee values, the sender, the nonce, the outputs and the memo), builds the draft itself, and signs it only if its id and signing payload are the ones the wallet page showed the holder. It derives the key for this one operation and wipes it. Deriving a key needs no network.

<!-- sample: plain -->
```js
// extension/sandbox.js
(function () {
  "use strict";
  const Id = globalThis.IceRootSdkId;
  Id.initIdSync(globalThis.IceRootSdkIdWasmBytes);

  const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

  const ops = {
    // `request` is the description the wallet page reviewed, with the id and the payload it showed.
    sign(request) {
      const profile = Id.profiles.idDevnet({
        relays: ["http://127.0.0.1:1/api"],   // never contacted: the sandbox has no network
        chainId: String(request.network.chainId),
        genesisHash: request.network.genesisHash,
      });
      const chain = Id.IdChain.load(profile, request.network);
      const key = Id.IdKey.fromPhrase(request.phrase, chain.profile, { account: 0, index: request.index });
      try {
        if (key.address(chain.hrp) !== request.sender) throw new Error("This recovery phrase belongs to another wallet.");
        const fees = Id.FeeSchedule.fromValues(request.fees);
        const builder = Id.IdBuilder.create(chain, fees, request.sender, BigInt(request.nonce), { memo: request.memo });
        const draft = builder.transfer(request.outputs.map((output) => ({ address: output.address, amount: BigInt(output.amount) })));
        if (draft.id !== request.expectedId || toHex(draft.signingPayload) !== request.expectedPayload) {
          throw new Error("This is not the transaction you reviewed. Review it again.");
        }
        return { id: draft.id, hex: draft.sign(key).hex };
      } finally {
        key.release();
      }
    },
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;   // only the embedding wallet page may drive the sandbox
    const { id, op, args } = event.data || {};
    if (!Object.hasOwn(ops, op)) return;
    let reply;
    try { reply = { id, ok: true, result: ops[op](args) }; }
    catch (error) { reply = { id, ok: false, error: String(error?.message ?? error) }; }
    event.source.postMessage(reply, "*");   // a sandbox page has an opaque origin
  });
})();
```

## 5. Wallet page: network, review and submission

<!-- sample: plain -->
```html
<!-- extension/wallet.html -->
<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://api-devnet.iceroot.com; frame-src 'self'; object-src 'none'; base-uri 'none'">
<title>IceRoot SDK quickstart</title>
<form id="send">
  <label>Recovery phrase (devnet only) <input id="phrase" type="password" autocomplete="off"></label>
  <label>Recipient <input id="to" spellcheck="false"></label>
  <label>Amount <input id="amount" inputmode="decimal"></label>
  <button>Review</button>
</form>
<pre id="review"></pre>
<button id="confirm" hidden>Sign and send</button>
<p id="status" role="status"></p>
<iframe id="signer" src="sandbox.html" hidden></iframe>
<script src="vendor/iceroot-sdk/iceroot-sdk-id.js"></script>
<script src="wallet.js"></script>
```

Replace `https://api-devnet.iceroot.com` with your devnet's origin; the relay must be reachable from the extension page (the public devnet sends CORS headers, but a relay you run yourself does not: an extension page with the origin in `host_permissions` can fetch either).

<!-- sample: plain -->
```js
// extension/wallet.js
(async function () {
  "use strict";
  const Id = globalThis.IceRootSdkId;
  const $ = (id) => document.getElementById(id);
  const RELAY = "https://api-devnet.iceroot.com/api";
  const frame = $("signer");
  let sequence = 0;
  const pending = new Map();
  const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

  function sandbox(op, args) {
    return new Promise((resolve, reject) => {
      sequence += 1;
      pending.set(sequence, { resolve, reject });
      frame.contentWindow.postMessage({ id: sequence, op, args }, "*");
    });
  }
  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow) return;
    const waiting = pending.get(event.data?.id);
    pending.delete(event.data?.id);
    if (waiting) event.data.ok ? waiting.resolve(event.data.result) : waiting.reject(new Error(event.data.error));
  });

  await Id.initId(new URL("vendor/iceroot-sdk/iceroot-sdk-id_bg.wasm", location.href));
  const profile = Id.profiles.idDevnet({ relays: [RELAY] });
  const relay = await Id.IdRelay.connect(profile, RELAY);
  const live = relay.configuration;
  const network = { name: live.network, chainId: Number(live.chain_id), hrp: live.hrp, genesisHash: live.genesis_hash, epoch: live.epoch, token: live.token, slip44: 1 };
  const chain = Id.IdChain.load(profile, network);
  let prepared = null;
  let open = false;   // from the press until a clear answer: the node may have the transfer, so only the same one can be sent
  // Whether the node said that it did not take a submission: a rate limit, or an error below HTTP 500.
  const notTaken = (error) => error.code === "RateLimited" || (error.code === "Node" && Number(error.details.status) < 500);

  $("send").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (open) return;
    prepared = null;
    $("confirm").hidden = true;
    try {
      const phrase = $("phrase").value;
      const key = Id.IdKey.fromPhrase(phrase, chain.profile);   // only to find the sender's address; released at once
      const sender = key.address(chain.hrp);
      key.release();
      const outputs = [{ address: $("to").value.trim(), amount: Id.Root.parse($("amount").value) }];
      const details = await relay.request("accountDetails", { address: sender });
      const feeValues = Id.FeeSchedule.fromNextBlockFees(await relay.request("networkFees", {}));
      if (open) return;   // an earlier Review was confirmed while the relay answered
      const nonce = BigInt(details.mempool_nonce) + 1n;
      const draft = Id.IdBuilder.create(chain, feeValues, sender, nonce, { memo: "" }).transfer(outputs);
      prepared = {
        network, fees: feeValues.toJSON(), sender, nonce: String(nonce), memo: "", index: 0, phrase,
        outputs: outputs.map((output) => ({ address: output.address, amount: String(output.amount) })),
        expectedId: draft.id, expectedPayload: toHex(draft.signingPayload),
      };
      // Read back from the draft, not from the form: the fields can have changed while the relay answered.
      const { detail, fee } = draft.preview(chain.hrp);
      $("review").textContent = `Send ${Id.Root.format(detail.outputs[0].amount)} ROOT to ${detail.outputs[0].address}\nfee ${Id.Root.format(fee)} ROOT\nid ${draft.id}`;
      $("confirm").hidden = false;
    } catch (error) {
      $("status").textContent = `The transfer could not be prepared: ${error.message}`;
    }
  });

  $("confirm").addEventListener("click", async () => {
    $("confirm").disabled = true;
    const again = open;
    let asked = false;
    open = true;
    try {
      const signed = await sandbox("sign", prepared);
      asked = true;
      const answer = await relay.request("submit", { transactions: [signed.hex] });
      const refusal = answer.invalid[0]?.error.details?.refusal;
      if (answer.accepted.some((entry) => entry.hash === signed.id) || refusal === "already_in_pool" || refusal === "already_confirmed") {
        $("status").textContent = `Sent: ${signed.id}`;   // or an earlier send of the same transfer got there
      } else {
        $("status").textContent = again ? "The node refuses the transfer now, but it may have received it before. Look at the account's activity before you send again." : "The node refused the transfer.";
      }
      open = false;
    } catch (error) {
      const lost = asked && !notTaken(error);
      open = again || lost;
      $("status").textContent = lost ? "No clear answer: the node may have received the transfer. Press again to send the same one. It is applied only once." : `The transfer could not be sent: ${error.message}`;
    } finally {
      if (!open) prepared = null;
      $("confirm").hidden = !open;
      $("confirm").disabled = false;
    }
  });
})();
```

## What to notice

- The recovery phrase goes to the sandbox with the description and is used there only; the page's own use (the sender's address) releases its key at once. A real extension keeps the phrase in the keystore and unlocks it in the sandbox.
- The sandbox builds the draft again and compares the id and the signing payload, so a compromised wallet page cannot get it to sign a transaction the holder did not review.
- The sandbox has no network: even a bug there cannot send a key out.
