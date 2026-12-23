# Quickstart: Tauri 2 desktop and mobile

Tauri apps can use the SDK in two ways. The native plugin, `tauri-plugin-iceroot`, and the package's Tauri entry, `@iceroot-network/sdk/tauri`, run the recovery phrase, the keystore and the vote library in Rust, outside the webview. The chain's own formats (ML-DSA-65 keys, the transaction builders and the node API client) are not in the plugin yet: an app that builds and signs transactions uses the WebAssembly module of `@iceroot-network/sdk/id` in the webview, and the plugin for the keystore.

| | Native plugin | WebAssembly in the webview |
|---|---|---|
| Import | `@iceroot-network/sdk/tauri`, `/tauri/keystore`, `/tauri/vote` | `@iceroot-network/sdk`, `@iceroot-network/sdk/id` |
| Recovery phrase, keystore, vote library | Rust, in the plugin; the page holds opaque handles | WebAssembly inside the webview |
| Keys and transactions of the chain | Rust, in the plugin (`IdWallet`); the page holds opaque handles | WebAssembly inside the webview |
| Node requests | The webview's `fetch`, or Tauri's HTTP plugin from Rust | the same |
| CSP change | None for the plugin | `'wasm-unsafe-eval'` for the module |

Requirements: the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your platforms, Node.js 22 or later, and a devnet (see [Devnet](../devnet.md)). The plugin is described in its own [README](https://github.com/iceroot-network/sdk-rust/blob/dev/crates/tauri-plugin-iceroot/README.md); there is no Tauri example application for the chain's formats until the plugin carries them.

## 1. Add the SDK

<!-- sample: pending; needs: release-tarball -->
```sh
npm install https://github.com/iceroot-network/sdk-typescript/releases/download/v0.1.0/iceroot-network-sdk-0.1.0.tgz
npm install @tauri-apps/plugin-http
```

Register Tauri's HTTP plugin (`tauri-plugin-http`, with its permission for the node's origin in the app's capability) so that requests go out through Rust and the page needs no `connect-src` for the node.

## 2. Load the chain's module in the webview and connect through Rust

A page that loads WebAssembly needs `'wasm-unsafe-eval'` in its policy. The node API client takes the transport to send through:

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

Everything else is the same as in a browser: the [Vite and React quickstart](vite-react.md) builds accounts, drafts and transfers on this connection, with `tauriFetch` as the transport of `IdRelay.connect`.

## 3. The policy of the webview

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

macOS 11 and iOS 15 may predate `'wasm-unsafe-eval'`; on those systems use the plugin's native calls instead of the WebAssembly path, `IdWallet` for the chain's keys and transactions. Check the platforms you target before relying on it.

## 4. Keep the phrase in the plugin

For the recovery phrase and the keystore, use the plugin's entry, which keeps the secret out of the webview. A wallet that signs in the webview still receives the phrase to derive its key, so it keeps that window short: derive, sign, release. See the [keystore page](../keystore.md) for the plugin's keystore calls.
