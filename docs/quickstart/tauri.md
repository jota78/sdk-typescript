# Quickstart: Tauri 2 desktop and mobile

Tauri apps can use the SDK in two ways. The native plugin, `tauri-plugin-iceroot`, and the package's Tauri entry, `@iceroot-network/sdk/tauri`, run recovery phrases, the keystore, the vote library and the wallet's chain operations (`IdWallet`: ML-DSA-65 keys, transaction drafts, previews, signing and submission) in Rust, outside the webview. An app that also reads the node API or the indexer (balances, history, search) can load `@iceroot-network/sdk/id` in the webview with Tauri's HTTP plugin as its transport.

| | Native plugin | WebAssembly in the webview |
|---|---|---|
| Import | `@iceroot-network/sdk/tauri`, `/tauri/keystore`, `/tauri/vote` | `@iceroot-network/sdk`, `@iceroot-network/sdk/id` |
| Recovery phrase, keystore, vote library | Rust, in the plugin; the page holds opaque handles | WebAssembly inside the webview |
| Keys, drafting, signing and submitting | Rust, in the plugin (`IdWallet`); no key or phrase leaves Rust | WebAssembly inside the webview |
| General node and indexer reads | The webview's `fetch`, or Tauri's HTTP plugin from Rust with `@iceroot-network/sdk/id` | the same |
| CSP change | None for the plugin | `'wasm-unsafe-eval'` for the module |

Requirements: the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your platforms, Node.js 22 or later, and a devnet (see [Devnet](../devnet.md)). The plugin's commands and capabilities are described in its [README](https://github.com/iceroot-network/sdk-rust/blob/dev/crates/tauri-plugin-iceroot/README.md).

## 1. Add the SDK

<!-- sample: pending; needs: release-tarball -->
```sh
npm install https://github.com/iceroot-network/sdk-typescript/releases/download/v0.1.0/iceroot-network-sdk-0.1.0.tgz
npm install @tauri-apps/plugin-http
```

Register `tauri-plugin-iceroot` in `src-tauri/src/lib.rs` (granting `iceroot:default` in your capability; see the plugin's README). If the page also makes general node or indexer reads through `@iceroot-network/sdk/id`, register Tauri's HTTP plugin (`tauri-plugin-http`, with its permission for the node's origin) so requests go out through Rust and the page needs no `connect-src` for the node.

## 2. Draft, sign and submit natively with `IdWallet`

`IdWallet` keeps ML-DSA-65 keys, drafts and signed transactions in Rust behind opaque numbers, and needs neither WebAssembly nor `'wasm-unsafe-eval'`. Open a checked link (`IdWallet.linkOpen`), unlock or derive a key (`IdWallet.keyUnlock` / `IdWallet.keyFromPhrase`), draft a transaction (`IdWallet.draftTransfer`), show the draft's `preview` to the holder, then sign once and submit.

The code below needs the plugin of sdk-rust commit `2bc6a610` or later: once a send may have reached the node, that plugin marks every later error for the held transaction with `details.maybeSent: true`. An older plugin answers `NotSent` for a refusal after a lost answer.

<!-- sample: verified 0.1.0 -->
```ts
// src/send.ts
import { IceRootError, IdWallet, KeyReleased, type IdWalletSigned } from "@iceroot-network/sdk/tauri";

export type SendOutcome =
  | { readonly kind: "busy" }
  | { readonly kind: "sent"; readonly id: string; readonly broadcast: boolean }
  | { readonly kind: "not-sent"; readonly message: string }
  | { readonly kind: "unknown"; readonly id: string; readonly message: string }
  | { readonly kind: "check-activity"; readonly id: string; readonly message: string };

const UNKNOWN = "No clear answer: the node may have received the transfer. Press again to send the same one. It is applied only once.";
const CHECK_ACTIVITY = "The transfer may have reached the node. Look at the account's activity before you send again.";

/** Whether the plugin's error clearly says the relay did not take the transaction. */
function notTaken(error: unknown): boolean {
  if (!(error instanceof IceRootError) || error.details["maybeSent"] === true) return false;
  if (error.code === "NotSent" || error.code === "RateLimited" || error.code === "WrongChain" || error.code === "WrongToken") {
    return true;
  }
  if (error.code !== "Node") return false;
  const status = error.details["status"];
  const nodeCode = error.details["code"];
  return (typeof status === "number" && status >= 400 && status < 500) || nodeCode === 4000 || nodeCode === 5003;
}

/**
 * Signs a confirmed draft once and submits it through the native plugin.
 *
 * `IdWallet.submit` resolves with `{ id, broadcast }` when the node admitted the transaction or
 * already has it (`already_in_pool` or `already_confirmed` naming this transaction, where
 * `broadcast` is `false`), and spends the signed handle. After an unclear answer, this keeps the
 * held handle so the next press resends only the same transfer. The plugin remembers whether an
 * earlier send of it may have arrived, so a later refusal without `maybeSent` is clear: the press
 * before it only failed the plugin's check of the relay, and nothing was sent. A real wallet also
 * records `id` before sending, because locking the wallet or closing the window drops held handles.
 */
export function createTransferSender() {
  let held: IdWalletSigned | null = null;
  let open = false;
  let sending = false;

  async function releaseHeld(): Promise<void> {
    if (held === null) return;
    const handle = held.signed;
    held = null;
    await IdWallet.signedRelease(handle).catch(() => undefined);
  }

  return {
    isOpen: (): boolean => open,

    async confirm(draft: number): Promise<SendOutcome> {
      if (sending) return { kind: "busy" };
      sending = true;
      const again = open;
      let asked = false;
      try {
        held ??= await IdWallet.sign(draft);
        asked = true;
        open = true;
        const result = await IdWallet.submit(held.signed);
        // The plugin spent the signed handle; broadcast: false still counts as sent.
        held = null;
        open = false;
        return { kind: "sent", id: result.id, broadcast: result.broadcast };
      } catch (error) {
        if (error instanceof KeyReleased) {
          const id = held?.id ?? "";
          held = null;
          open = false;
          if (error.details["maybeSent"] === true || again) {
            return { kind: "check-activity", id, message: CHECK_ACTIVITY };
          }
          return { kind: "not-sent", message: error.message };
        }
        if (
          error instanceof IceRootError &&
          error.code === "BadResponse" &&
          error.details["maybeSent"] === true &&
          typeof error.details["reason"] === "string"
        ) {
          const id = held?.id ?? "";
          open = false;
          await releaseHeld();
          return { kind: "check-activity", id, message: CHECK_ACTIVITY };
        }
        const unknown = asked && !notTaken(error);
        open = unknown;
        if (unknown) {
          return { kind: "unknown", id: held?.id ?? "", message: UNKNOWN };
        }
        await releaseHeld();
        return {
          kind: "not-sent",
          message: error instanceof Error ? error.message : "The transfer could not be sent.",
        };
      } finally {
        sending = false;
      }
    },
  };
}
```

## 3. Optional: read the node API in the webview through Rust

If the app also reads general node or indexer routes with `@iceroot-network/sdk/id` in the webview, pass `tauriFetch` as its transport (loading WebAssembly needs `'wasm-unsafe-eval'` in the webview's CSP):

<!-- sample: verified 0.1.0 -->
```ts
// src/main.ts
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { IdRelay, initId, profiles } from "@iceroot-network/sdk/id";

const url = "https://api-devnet.iceroot.com/api";   // your devnet's relay, with its API base path

await initId();
const profile = profiles.idDevnet({ relays: [url] });
const relay = await IdRelay.connect(profile, url, { transport: tauriFetch });
console.log(relay.configuration.network, relay.configuration.chain_id);
```

## 4. The policy of the webview

If you use only the native plugin (`@iceroot-network/sdk/tauri`), leave `'wasm-unsafe-eval'` out of `script-src`. Keep it only when the webview also loads `@iceroot-network/sdk/id`:

<!-- sample: plain -->
```json
{
  "app": {
    "security": {
      "csp": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'self'; form-action 'none'"
    }
  }
}
```

macOS 11 and iOS 15 may predate `'wasm-unsafe-eval'`; on those systems use the native plugin path (`@iceroot-network/sdk/tauri`), which loads no WebAssembly.

## 5. Keep the phrase and keys in the plugin

Use the plugin's keystore and `IdWallet.keyUnlock` so the recovery phrase and ML-DSA-65 keys stay in Rust and never enter JavaScript memory. See the [keystore page](../keystore.md) and the [wallet draft table](../id.md#wallet-draft-methods) for the plugin's calls.
