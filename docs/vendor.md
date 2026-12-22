# Vendor notes: the Rust SDK this package is built from

The WebAssembly modules of this package are compiled from the Rust SDK, [sdk-rust](https://github.com/iceroot-network/sdk-rust). It is not copied into this repository: `wasm/Cargo.toml` reads it by path from a checkout next to this one (`../sdk-rust`), and `Cargo.lock` records the versions of the crates it brings in. These notes name the exact checkout the current code was written and tested against.

## Transaction history v1

| | |
|---|---|
| Repository | `iceroot-network/sdk-rust` |
| Branch | `dev` |
| Commit | `96f83dfe3c828a47de97931a364de86821f5de49` |
| What it adds | Per-session history negotiation, full and sealed transaction views, and finality checks for history reads; the fee floor of a burn of an asset and of a time-locked transfer of several entries |

To reproduce a build of this package from that commit:

<!-- sample: plain -->
```sh
git clone https://github.com/iceroot-network/sdk-rust.git ../sdk-rust
git -C ../sdk-rust checkout 96f83dfe3c828a47de97931a364de86821f5de49
npm ci && npm run build
```

CI checks out this revision for both Linux and macOS. Release builds use the sdk-rust tag that matches the package version.

## What this package adds over the Rust SDK

- `wasm/src/id.rs` exposes the builders, `IdOffer`, `IdSignedOffer` and `decodeUnder` of the asset release, and the milestone facts of a checked relay. It writes no cryptography: every key, proof, signature and hash is the Rust SDK's.
- The module does not verify the signatures of a swap offer. Native ML-DSA verification costs about 530,000 bytes gzipped in WebAssembly, which no client of this package needs: the node judges the offer's signatures when the swap is submitted. The Rust SDK verifies it natively.
- The bindings name every refusal of the builders (`details.problem`, one name for each rule). `src/id-errors.ts` types them: `BuildRefused.problem` and `BuildRefused.refusal`.
- The browser's ID module is built without the cargo feature `validator-builders` (`wasm/Cargo.toml`): the web and classic-script builds have no validator builder, the Node build has them. `scripts/build.mjs` builds the module twice and checks the export names of each glue file; `scripts/check-size.mjs` looks for them in every file of the browser's builds.
- Values the bindings coerce are range-checked here first: expiry heights and unlock slots are `u32`, the decimals `u8`.

## Size

The ID module has a gzip budget of 580 KiB (593,920 bytes) for each build. With history v1, `wasm-opt -O1 --dae --converge` removes unused function arguments on each pass. Measured with `scripts/check-size.mjs` at gzip level 9, the browser module takes 586,806 bytes and the Node module takes 589,386 bytes. The Node build includes the validator builders.
