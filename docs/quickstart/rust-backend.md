# Quickstart: Rust backend

Rust backends can use the Rust SDK natively: no WebAssembly, the same types and rules as the TypeScript package. The node API client is sans-IO: `Api` builds each call (the request and the decoder of its answer) and `HttpClient`, behind the `http` feature, sends it. The keys, the builders and the sign-in check are the crate `iceroot-sdk-id`. This page reads the validators of a devnet and checks a wallet's sign-in; the crates' own documentation (rustdoc) in [sdk-rust](https://github.com/iceroot-network/sdk-rust) is the reference for exact signatures.

Requirements: Rust 1.98 or later, HTTPS access to the public `heartwood-core` repository (see [Installation](../installation.md#rust)), and a devnet (see [Devnet](../devnet.md)).

## 1. Dependencies

<!-- sample: pending; needs: rust-release-tag -->
```toml
# Cargo.toml
[package]
name = "iceroot-backend-quickstart"
version = "0.1.0"
edition = "2024"
rust-version = "1.98"

[dependencies]
iceroot-sdk = { git = "https://github.com/iceroot-network/sdk-rust.git", tag = "v0.1.0", features = ["http"] }
iceroot-sdk-id = { git = "https://github.com/iceroot-network/sdk-rust.git", tag = "v0.1.0" }
tokio = { version = "1", features = ["macros", "rt"] }
```

<!-- sample: plain -->
```toml
# .cargo/config.toml
[net]
git-fetch-with-cli = true
```

## 2. Connect once and read

A relay is asked for its network, then for its configuration, which must be the pinned chain's: a relay of another chain is never made a client. Every later answer is held to the same pin, so a failover between relays never switches chain. The service below lists the active validators a page at a time:

<!-- sample: plain -->
```rust
// src/main.rs
use iceroot_sdk::api::v2::{ChainPin, Hash32, Paging, Unchecked, ValidatorStatus};
use iceroot_sdk::api::{HttpClient, Relay};

fn setting(name: &str) -> Result<String, String> {
    std::env::var(name).map_err(|_| format!("{name} is not set"))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let relay = Relay::parse(&setting("ICEROOT_RELAY")?)?;
    let client = HttpClient::new(vec![relay.clone()])?;

    // The pin: a relay of another chain is refused before anything else of it is used.
    let genesis = Hash32::from_hex(&setting("ICEROOT_GENESIS_HASH")?)
        .ok_or("the genesis hash is 64 hex digits")?;
    let pin = ChainPin::new(
        Some(setting("ICEROOT_CHAIN_ID")?.parse()?),
        Some(*genesis.as_bytes()),
    )?;
    let network = client.network_list_v2(&relay).await?;
    let name = &network
        .network_identifiers
        .first()
        .ok_or("the relay serves no network")?
        .network;
    let checked = client
        .connect_v2(&relay, &Unchecked::new(pin, name)?)
        .await?;

    // A page at a time; a page that says more remain names where the next one starts.
    let mut paging = Paging::new(0, 100)?;
    loop {
        let page = client
            .send_v2(&checked, |api| {
                api.validator_list(&[ValidatorStatus::Active], paging, false)
            })
            .await?;
        for validator in &page.validators {
            println!("{} {}", validator.name, validator.address);
        }
        match page.next_offset {
            Some(offset) => paging = Paging::new(u32::try_from(offset)?, 100)?,
            None => return Ok(()),
        }
    }
}
```

Keep the checked relay (`checked`) and the client for the life of the process, and share them with your handlers. This reads the active validators only; for the list that `iceroot_sdk_id::vote::vote_snapshot_with_relay` takes, read every page with no status filter (`&[]`), resigned validators included. A rate limit is waited for once; a second one is `RateLimited` with the wait the node asked for.

## 3. Check a wallet's sign-in

The wallet signs the sign-in message of version 2 (see the [Next.js quickstart](nextjs.md#5-wallet-sign-in-the-servers-side) for the server that issues it). This function is the check: it parses the message against the website's origin and the key's own address, checks the times, and verifies the ML-DSA-65 signature with Heartwood Core's verifier. The nonce it returns is compared with the one the server issued, and spent.

<!-- sample: plain -->
```rust
// src/bin/verify_sign_in.rs
use iceroot_sdk::Profile;
use iceroot_sdk::profile::IdDevnetOptions;
use iceroot_sdk::signin::SignInExpected;
use iceroot_sdk_id::wire::{AnyPublicKey, AnySignature, SchemeId};
use iceroot_sdk_id::{IdAddress, IdChain, signin};

fn setting(name: &str) -> Result<String, String> {
    std::env::var(name).map_err(|_| format!("{name} is not set"))
}

fn bytes(hex: &str) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    (0..hex.len() / 2)
        .map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).map_err(Into::into))
        .collect()
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // The chain the website serves, from the network description it was configured with.
    let chain = IdChain::load(
        &Profile::id_devnet(IdDevnetOptions::default())?,
        &std::fs::read_to_string(setting("ICEROOT_NETWORK_FILE")?)?,
    )?;
    let message = std::fs::read_to_string(setting("ICEROOT_MESSAGE_FILE")?)?;
    let public_hex = setting("ICEROOT_PUBLIC_KEY")?;
    let public = AnyPublicKey::from_bytes(SchemeId::MlDsa65, &bytes(&public_hex)?)?;
    let signature =
        AnySignature::from_bytes(SchemeId::MlDsa65, &bytes(&setting("ICEROOT_SIGNATURE")?)?)?;
    let address = IdAddress::from_public_key(&public).to_text(chain.hrp());
    let now_ms = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis(),
    )?;

    let challenge = signin::verify(
        &chain,
        &message,
        &SignInExpected {
            origin: Some(&setting("ICEROOT_ORIGIN")?),
            public_key: Some(&public_hex),
            address: Some(&address),
        },
        now_ms,
        &signature,
    )?;
    // Compare with the nonce this server issued for the challenge, then consume it.
    println!(
        "signed in as {} with nonce {}",
        challenge.address, challenge.nonce
    );
    Ok(())
}
```

## What to notice

- The verifier is the chain's own: a signature made for another chain, another key or another message does not verify.
- Nothing here panics on input from a client; every failure is an error with a stable code (`InvalidSignIn` with its reason, `WrongChain`, `NodeUnavailable`).
- The TypeScript package builds and signs, the Rust crates verify: both share the specification's formats and are tested against each other in the SDK's [end-to-end run](../e2e.md).
