# IceRoot SDK documentation

These pages explain how to use the SDK in wallets, explorers and services.

This package compiles the SDK's Rust crates to WebAssembly with a typed wrapper. [sdk-rust](https://github.com/iceroot-network/sdk-rust) provides the native Rust interface. Both share types and rules.

## Status of these pages

The package is pre-release and speaks the IceRoot network's own chain: the one profile is `id-devnet`. The earlier, classical devnet formats and the Solar-compatible backend are gone; the ownership proofs of Solar addresses are the separate package `@iceroot-network/sdk-legacy`. Samples keep their verification markers (see [Sample status](#sample-status)). `verified 0.1.0` names the package version used for checking, not a published release.

## Reading order

1. [Installation](installation.md): build today or prepare for a GitHub release.
2. [Concepts](concepts.md): the package in one page, from loading the modules to errors.
3. [The IceRoot chain's formats](id.md): ML-DSA-65 keys, Bech32m addresses, ROOT amounts, its transactions, its node API and its indexer.
4. [Vote selection](vote.md) and the [keystore](keystore.md), for wallets.
5. [Devnet](devnet.md) and the quickstarts: [Node](quickstart/node.md), [Vite and React](quickstart/vite-react.md), [Next.js](quickstart/nextjs.md), [Manifest V3 extension](quickstart/mv3-extension.md), [Tauri](quickstart/tauri.md) and [Rust backend](quickstart/rust-backend.md).
6. [The legacy proof package](legacy.md) (`@iceroot-network/sdk-legacy`, a separate package): ownership proofs of Solar addresses, for the Legacy Signer and the services that check its proofs.
7. [The end-to-end run](e2e.md) and [Development](development.md): testing against a devnet, building, testing and releasing the package.
8. [Vendor notes](vendor.md): the commit of sdk-rust this package is built from, and what it adds to it.

## What version 0.1.0 covers

| Area | 0.1.0 |
|---|---|
| Loading in Node, browsers, Next.js, Vite, Tauri webviews and Manifest V3 extensions | Yes |
| 24-word recovery phrases, import of 18, 21 or 24 words | Yes |
| The IceRoot chain's own formats (`@iceroot-network/sdk/id`): ML-DSA-65 keys, Bech32m addresses, ROOT with 18 decimals, builders for transfers, burns, votes, second keys, key rotation, multisig, names and reward sharing, and for the asset release (native assets, time locks, hash locks, swaps; the validator operations for desktop wallets), their history readers, message signatures, the sign-in message of version 2, the node API and the indexer | Yes, in a WebAssembly module of its own |
| Vote selection library (Diversity, Reliability, Maximum Rewards, Support Newcomers), `check`, manual votes | Yes |
| Keystore format: a recovery phrase encrypted under a password | Yes, in WebAssembly and natively in the Tauri plugin |
| Ownership proofs of Solar addresses (version 1, the Legacy Signer's format) | Yes, in the separate package `@iceroot-network/sdk-legacy`, with a WebAssembly module of its own, pinned to the last classical release of Heartwood Core |
| Tauri apps on the native plugin (`@iceroot-network/sdk/tauri`): the recovery phrase, the keystore, the vote library, and the chain's keys and transactions (`IdWallet`) in Rust (the legacy proofs: `@iceroot-network/sdk-legacy/tauri`) | Yes |

See [Development](development.md) for build, test and release instructions.

## Sample status

Every fenced code block in these pages is preceded by an HTML comment that states its status. On GitHub the comment is hidden; in the Markdown source it reads like this:

<!-- sample: plain -->
```text
<!-- sample: pending; needs: mnemonic, id-key -->
```

| Status | Meaning |
|---|---|
| `pending` | Uses SDK functions that were not yet built or not yet checked when the page was written. `needs` names them. Verify the sample against the build and change its status to `verified` |
| `later` | Uses a feature of a later release. It shows the intended shape so an app can plan for it; do not implement a stand-in for it |
| `verified` | Checked against the named release, for example `verified 0.1.0` |
| `plain` | Uses no SDK function (a shell command, a format, a configuration line that does not depend on the SDK) |

To list the samples that still need checking, and the SDK names they depend on:

<!-- sample: plain -->
```sh
node scripts/check-docs.mjs            # checks markers and relative links
node scripts/check-docs.mjs --list     # every pending and later sample, with its needs
node scripts/check-docs.mjs --needs    # every SDK name the pages depend on, with the pages
node scripts/check-docs.mjs --extract out/samples   # writes each TypeScript sample to a file for type checking
```

## Conventions

- Amounts are `bigint` base units everywhere. ROOT has 18 decimals: 1 ROOT is `1000000000000000000n`.
- Relay URLs include the API base path: `http://127.0.0.1:4003/api`, not `http://127.0.0.1:4003`.
- Words follow the IceRoot whitepaper: account, validator, voter, memo, name, asset, finality. Older terms of the reference implementation's API ("delegate", "username", "vendor field") never appear in the SDK; the SDK translates them.
