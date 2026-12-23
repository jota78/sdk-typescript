# Example wallet: Vite and React

A small wallet for a devnet of the IceRoot chain's own formats, built on the IceRoot SDK. Devnet tokens have no value.

What it does, and where:

| Screen | What it shows | File |
|---|---|---|
| Create | A new 24-word recovery phrase | `src/App.tsx` |
| Restore | An 18-, 21- or 24-word phrase; a phrase that is not valid is refused with the reason | `src/App.tsx` |
| Account | The address and the ROOT balance, refreshed every few seconds | `src/Overview.tsx` |
| Send | One transfer with a memo, through a review screen that shows the fee before anything is signed | `src/Send.tsx` |
| Sign in | A sign-in message (version 2) that the website which opened the wallet sends with `postMessage`, checked for the origin the browser reports for it, this account, the chain and the times, then signed and sent back | `src/SignIn.tsx` |

The connection is `src/chain.ts`: it loads the two WebAssembly modules, connects to the relay held to the chain pinned last time (kept in the browser, a public value) and loads the chain's description from the relay's configuration. The key lives in WebAssembly memory while the wallet is open and is wiped on lock; the wallet keeps no phrase. A wallet app keeps its phrase in the [keystore](../../docs/keystore.md).

Four habits to copy. A draft is built before any key is used, so the review shows what will be signed (read back from the draft's own bytes, never from the form) and the key signs only when the holder confirms; editing a field after the review discards the draft. A lost answer, a server error or an answer that does not name the submitted transaction leaves the outcome open: the wallet keeps the signed bytes, offers only the same transfer again (also after Lock, when the same account is opened again), ignores a second press while the node answers, and counts `already_in_pool` and `already_confirmed` (naming that transaction) as sent (a real wallet stores the signed bytes durably before sending). The origin a sign-in is signed for is the one the browser attaches to the website's message, never text that the holder or the message supplies. A browser that blocks site storage still connects: the page says the chain's identity is not kept for the next visit. Text that comes from the chain, such as a memo or a name, must be shown as text and never as markup.

## Run it

You need Node.js 22 or later and a devnet (see [Devnet](../../docs/devnet.md)); the wallet connects to `VITE_ICEROOT_RELAY`, by default `https://api-devnet.iceroot.com/api`. The public devnet sends CORS headers; a relay you run yourself sends none, so a page on another origin reaches it through a proxy or through the devnet's app-wiring endpoint. `npm run example:dev` does the first: the page asks its own origin under `/relay` and the dev server (`server.proxy` in `vite.config.ts`) forwards the request to the relay named by `VITE_ICEROOT_RELAY`. A production build connects to `VITE_ICEROOT_RELAY` directly, so it is for a page served next to the relay or an endpoint that sends CORS headers; its page policy names that relay's origin.

In this repository, after `npm install` and `npm run build` at its root:

<!-- sample: plain -->
```sh
VITE_ICEROOT_RELAY=https://api-devnet.iceroot.com/api npm run example:dev     # installs the built package into the example and starts Vite
VITE_ICEROOT_RELAY=https://api-devnet.iceroot.com/api npm run example:build   # type-checks with TypeScript 7 and 5.7 and builds into examples/vite-react-wallet/dist
```

As a project of its own, copy this directory, point the `@iceroot-network/sdk` dependency of `package.json` at the release tarball (see [Installation](../../docs/installation.md)), then `npm install` and `npm run dev`.

The production build sets the page policy `script-src 'self' 'wasm-unsafe-eval'` and allows connections to the page's own origin and the relay only (`vite.config.ts`). Vite's pre-bundling is turned off for the SDK, which would separate its JavaScript from its `.wasm` files.

To try a transfer, restore a devnet account that holds some ROOT: the public development phrase of [Devnet](../../docs/devnet.md#the-development-genesis-and-its-public-phrase) funds three accounts.

## Tested

`test/node/example.test.mjs` builds it (the packed package installed, both compilers, Vite) and checks the build holds both modules and the page policy. `test/browser/example-wallet.spec.ts` runs the built wallet in Chromium against a model of the chain: the confirmation, the balance polling, blocked storage and the website sign-in. [The end-to-end run](../../docs/e2e.md) drives the same calls against a devnet.
