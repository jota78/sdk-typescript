//! The IceRoot chain's own formats: ML-DSA-65 keys, Bech32m addresses, ROOT amounts, the builders
//! of its transactions and the client of its node API (version 2).
//!
//! Every function and type here wraps the one of the same name in the shared bindings' `id`
//! module (`iceroot_sdk_bindings::id`), which the native plugin shares: this module adds the
//! exports and the handles that keep the core's values in WebAssembly memory, and no logic. A
//! secret key stays in WebAssembly memory ([`IdKeyHandle`] has no seed accessor), and a witness
//! entry or a signed transaction is made by signing through the key. Structured values cross as
//! JSON text, bytes as hexadecimal text or as byte arrays, and amounts, nonces and chain ids as
//! decimal strings, as the shared bindings document.

use iceroot_sdk::profile::Hrp;
use iceroot_sdk_bindings::id as shared;
use iceroot_sdk_bindings::id::api::{PreparedCall, Session};
use iceroot_sdk_bindings::id::build::{Authorization, Builder, Draft, Signed};
use iceroot_sdk_bindings::id::chain::{Ceremony, FeeScheduleHandle, IdChainHandle};
use iceroot_sdk_bindings::id::keys::IdKey;
use iceroot_sdk_bindings::id::offer::{Offer, SignedOffer};
use wasm_bindgen::prelude::wasm_bindgen;

use crate::error::{BindingError, Result};
use crate::profile::ProfileHandle;

/// The address prefix named by `text`: `tice` or `ice`.
fn hrp(text: &str) -> Result<Hrp> {
    shared::parse_hrp(text)
}

/// An ML-DSA-65 key whose secret is held in WebAssembly memory: the account at a path of a
/// recovery phrase, or the key of a 32-byte seed (a validator's consensus or node key, a second
/// key, a multisig member). JavaScript receives public keys, addresses and signatures only.
///
/// [`IdKeyHandle::release`] wipes the key; dropping the handle wipes it too.
#[wasm_bindgen]
#[derive(Debug)]
pub struct IdKeyHandle {
    key: IdKey,
}

#[wasm_bindgen]
impl IdKeyHandle {
    /// The account at `account` and `index` of the recovery phrase `phrase`, with the optional
    /// BIP39 `passphrase`, on `profile` (an IceRoot profile in the chain's own formats). The copies
    /// of the phrase and passphrase in WebAssembly memory are wiped.
    #[wasm_bindgen(js_name = fromPhrase)]
    pub fn from_phrase(
        profile: &ProfileHandle,
        phrase: String,
        account: u32,
        index: u32,
        passphrase: String,
    ) -> Result<IdKeyHandle> {
        IdKey::from_phrase(profile.profile(), phrase, account, index, passphrase)
            .map(|key| IdKeyHandle { key })
    }

    /// As [`IdKeyHandle::from_phrase`], from the phrase's and the passphrase's UTF-8 bytes, which
    /// are overwritten with zeros in WebAssembly memory and in the caller's arrays, whatever the
    /// outcome. No string is made of either: a string passed across the boundary is copied into a
    /// block that grows when it holds a character outside ASCII, and leaves the shorter text in the
    /// block it left.
    #[wasm_bindgen(js_name = fromPhraseBytes)]
    pub fn from_phrase_bytes(
        profile: &ProfileHandle,
        phrase: &mut [u8],
        account: u32,
        index: u32,
        passphrase: &mut [u8],
    ) -> Result<IdKeyHandle> {
        IdKey::from_phrase_secrets(profile.profile(), phrase, account, index, passphrase)
            .map(|key| IdKeyHandle { key })
    }

    /// The key of the 32-byte seed `seed`, overwritten with zeros in WebAssembly memory and in the
    /// caller's array, whatever the outcome.
    #[wasm_bindgen(js_name = fromSeed)]
    pub fn from_seed(seed: &mut [u8]) -> Result<IdKeyHandle> {
        IdKey::from_seed(seed).map(|key| IdKeyHandle { key })
    }

    /// A new key from `crypto.getRandomValues`.
    pub fn generate() -> Result<IdKeyHandle> {
        IdKey::generate().map(|key| IdKeyHandle { key })
    }

    /// The public key (1,952 bytes).
    #[wasm_bindgen(js_name = publicKey)]
    pub fn public_key(&self) -> Result<Vec<u8>> {
        self.key.public_key()
    }

    /// The identifiers the public key gives, in JSON: `{ publicKey, keyId, nodeId, address }`, all
    /// hexadecimal text.
    pub fn identity(&self) -> Result<String> {
        self.key.identity()
    }

    /// The address as Bech32m text with the prefix `hrp` (`tice` or `ice`).
    pub fn address(&self, hrp_text: &str) -> Result<String> {
        self.key.address(hrp(hrp_text)?)
    }

    /// The message signature of `message` (UTF-8 text) on `chain`. JSON: `{ publicKey, signature,
    /// algorithm, network }`, hexadecimal text. Text that is not UTF-8 and any ownership proof,
    /// account link or sign-in message of version 1 or 2 are refused with `InvalidArgument`: a
    /// sign-in message is signed only with [`IdKeyHandle::sign_sign_in`].
    #[wasm_bindgen(js_name = signMessage)]
    pub fn sign_message(&self, chain: &IdChain, message: &[u8]) -> Result<String> {
        self.key.sign_message(&chain.chain, message)
    }

    /// The signature of the sign-in `message` of version 2, for the website of `origin` (as the
    /// browser reports it), at `now_ms` (milliseconds since 1970-01-01T00:00:00Z). The message is
    /// checked first against that origin, this key's public key and address, the network of
    /// `chain` and the time, and signed only if every check passes. JSON as
    /// [`IdKeyHandle::sign_message`]; a refusal is `InvalidSignIn` with the reason.
    #[wasm_bindgen(js_name = signSignIn)]
    pub fn sign_sign_in(
        &self,
        chain: &IdChain,
        message: &str,
        origin: &str,
        now_ms: f64,
    ) -> Result<String> {
        self.key.sign_sign_in(&chain.chain, message, origin, now_ms)
    }

    /// The derivation path of a key from a recovery phrase, for example `m/44'/1'/0'/0'/0'`.
    #[wasm_bindgen(getter)]
    pub fn path(&self) -> Option<String> {
        self.key.path()
    }

    /// Whether the key was released.
    #[wasm_bindgen(getter)]
    pub fn released(&self) -> bool {
        self.key.released()
    }

    /// Wipes the secret key. Every later call that needs the key fails with `KeyReleased`.
    pub fn release(&mut self) {
        self.key.release();
    }
}

/// The network an ID profile is bound to, read from the network description and checked against
/// the profile.
#[wasm_bindgen]
#[derive(Debug, Clone)]
pub struct IdChain {
    chain: IdChainHandle,
}

#[wasm_bindgen]
impl IdChain {
    /// The network description `network_json` for `profile`: the address prefix is checked
    /// always, the coin type when the file states one, the chain id and genesis hash when the
    /// profile pins them.
    pub fn load(profile: &ProfileHandle, network_json: &str) -> Result<IdChain> {
        IdChainHandle::load(profile.profile(), network_json).map(|chain| IdChain { chain })
    }

    /// The profile with the chain identity pinned, in the profile object's JSON form.
    #[wasm_bindgen(js_name = profileJson)]
    pub fn profile_json(&self) -> String {
        self.chain.profile_json()
    }

    /// The chain, in JSON: `{ name, chainId, genesisHash?, hrp, epoch, epochSeconds }`.
    pub fn summary(&self) -> String {
        self.chain.summary()
    }

    /// Whether a node that reports `chain_id` and `genesis_hash` serves this chain; otherwise
    /// `ChainMismatch`.
    #[wasm_bindgen(js_name = checkIdentity)]
    pub fn check_identity(&self, chain_id: &str, genesis_hash: &str) -> Result<()> {
        self.chain.check_identity(chain_id, genesis_hash)
    }

    /// The address in `text` (this network's prefix) as its 32 bytes in hexadecimal text.
    #[wasm_bindgen(js_name = parseAddress)]
    pub fn parse_address(&self, text: &str) -> Result<String> {
        self.chain.parse_address(text)
    }

    /// The text of the address with the 32 bytes `address` (hexadecimal text).
    #[wasm_bindgen(js_name = addressText)]
    pub fn address_text(&self, address: &str) -> Result<String> {
        self.chain.address_text(address)
    }
}

/// The ceremony of a genesis block: the context its signatures are bound to.
#[wasm_bindgen]
#[derive(Debug, Clone, Copy)]
pub struct CeremonyHandle {
    ceremony: Ceremony,
}

#[wasm_bindgen]
impl CeremonyHandle {
    /// The ceremony of `chain`'s network with the 32-byte nonce `nonce` (hexadecimal text).
    #[wasm_bindgen(constructor)]
    pub fn new(chain: &IdChain, nonce: &str) -> Result<CeremonyHandle> {
        Ceremony::new(&chain.chain, nonce).map(|ceremony| CeremonyHandle { ceremony })
    }

    /// The ceremony of the network `network_name` with chain id `chain_id` (a decimal string),
    /// prefix `hrp_text`, epoch `epoch_seconds` and the 32-byte nonce `nonce`.
    pub fn derive(
        chain_id: &str,
        hrp_text: &str,
        network_name: &str,
        epoch_seconds: u32,
        nonce: &str,
    ) -> Result<CeremonyHandle> {
        Ceremony::derive(chain_id, hrp_text, network_name, epoch_seconds, nonce)
            .map(|ceremony| CeremonyHandle { ceremony })
    }

    /// The ceremony with the id `id` (hexadecimal text), as the coordinator publishes it.
    #[wasm_bindgen(js_name = fromId)]
    pub fn from_id(chain: &IdChain, id: &str) -> Result<CeremonyHandle> {
        Ceremony::from_id(&chain.chain, id).map(|ceremony| CeremonyHandle { ceremony })
    }

    /// The ceremony id, in hexadecimal text.
    pub fn id(&self) -> String {
        self.ceremony.id()
    }
}

/// The fee floor's values: the base rate, the allowance per signature and the surcharge of each
/// operation.
#[wasm_bindgen]
#[derive(Debug, Clone)]
pub struct IdFeeSchedule {
    schedule: FeeScheduleHandle,
}

#[wasm_bindgen]
impl IdFeeSchedule {
    /// The schedule of the specification's first milestone entry.
    #[wasm_bindgen(js_name = firstMilestone)]
    pub fn first_milestone() -> IdFeeSchedule {
        IdFeeSchedule {
            schedule: FeeScheduleHandle::first_milestone(),
        }
    }

    /// The schedule written by [`IdFeeSchedule::to_json`].
    #[wasm_bindgen(js_name = fromJson)]
    pub fn from_json(text: &str) -> Result<IdFeeSchedule> {
        FeeScheduleHandle::from_json(text).map(|schedule| IdFeeSchedule { schedule })
    }

    /// The schedule a `/network/configuration` answer states (the milestone in force at the tip).
    #[wasm_bindgen(js_name = fromConfiguration)]
    pub fn from_configuration(configuration: &str) -> Result<IdFeeSchedule> {
        FeeScheduleHandle::from_configuration(configuration)
            .map(|schedule| IdFeeSchedule { schedule })
    }

    /// The schedule that judges the next block, from a `/network/fees` answer.
    #[wasm_bindgen(js_name = fromNextBlockFees)]
    pub fn from_next_block_fees(fees: &str) -> Result<IdFeeSchedule> {
        FeeScheduleHandle::from_next_block_fees(fees).map(|schedule| IdFeeSchedule { schedule })
    }

    /// The schedule as JSON.
    #[wasm_bindgen(js_name = toJson)]
    pub fn to_json(&self) -> String {
        self.schedule.to_json()
    }

    /// The fee floor, a decimal string, of a transaction of `kind` that is `length` bytes long
    /// with `signatures` signatures. `detail` is the JSON object `{ burnsRoot?, entries? }` for a
    /// `burn` (is the asset ROOT) and a `time-lock-transfer` (its entries), whose floor the kind
    /// alone does not decide.
    pub fn floor(
        &self,
        kind: &str,
        length: u32,
        signatures: u32,
        detail: Option<String>,
    ) -> Result<String> {
        self.schedule
            .floor_detailed(kind, length, signatures, detail.as_deref())
    }
}

/// The builder of the transactions of one account at one nonce.
#[wasm_bindgen]
#[derive(Debug, Clone)]
pub struct IdBuilder {
    builder: Builder,
}

#[wasm_bindgen]
impl IdBuilder {
    /// A builder for a transaction of `sender` (address text) with `nonce` (a decimal string) on
    /// `chain`, paying fees by `fees`. `options` is a JSON object, or empty text: `{ memo?, fee?,
    /// signers?, nameListVersion? }`.
    #[wasm_bindgen(constructor)]
    pub fn new(
        chain: &IdChain,
        fees: &IdFeeSchedule,
        sender: &str,
        nonce: &str,
        options: &str,
    ) -> Result<IdBuilder> {
        Builder::new(&chain.chain, &fees.schedule, sender, nonce, options)
            .map(|builder| IdBuilder { builder })
    }

    /// A builder for a transaction of the genesis block of `ceremony`.
    #[wasm_bindgen(js_name = forCeremony)]
    pub fn for_ceremony(
        ceremony: &CeremonyHandle,
        sender: &str,
        nonce: &str,
        options: &str,
    ) -> Result<IdBuilder> {
        Builder::for_ceremony(&ceremony.ceremony, sender, nonce, options)
            .map(|builder| IdBuilder { builder })
    }

    /// The proof of possession of `key` for the slot `role` (`account` or `second`; with the
    /// feature `validator-builders` also `consensus` or `node`), as `{ publicKey, proof }` in JSON.
    /// A build without the feature refuses the roles of a validator's keys.
    pub fn prove(&self, role: &str, key: &IdKeyHandle) -> Result<String> {
        self.builder.prove(role, &key.key)
    }

    /// `TRANSFER` of ROOT: `outputs` is `[{ address, amount }]` in JSON.
    pub fn transfer(&self, outputs: &str) -> Result<IdDraft> {
        self.builder.transfer(outputs).map(IdDraft::of)
    }

    /// `TRANSFER` of the asset `asset` (its id, 64 lower-case hexadecimal digits): `outputs` is as
    /// for [`IdBuilder::transfer`], each amount in the asset's base units, and the fee is in ROOT.
    /// Another asset than ROOT is built only under the asset release (the option `assets`, or
    /// [`IdBuilder::with_relay_milestone`]); before it the refusal is `BuildRefused` with the
    /// problem `asset_not_accepted`.
    #[wasm_bindgen(js_name = transferAsset)]
    pub fn transfer_asset(&self, asset: &str, outputs: &str) -> Result<IdDraft> {
        self.builder
            .transfer_asset(asset, outputs)
            .map(IdDraft::of)
            .map_err(|error| {
                if error.code() == "BuildRefused"
                    && error
                        .details()
                        .get("reason")
                        .and_then(serde_json::Value::as_str)
                        == Some("asset_not_accepted")
                {
                    BindingError::with_details(
                        error.code(),
                        error.message(),
                        serde_json::json!({
                            "problem": "asset_not_accepted",
                            "reason": "asset_not_accepted",
                        }),
                    )
                } else {
                    error
                }
            })
    }

    /// The same builder with what the milestone of the relay's checked configuration says: the
    /// name lists it sets and the asset release when it is on. Refused with `RelayNotChecked`
    /// until the session's configuration was accepted.
    #[wasm_bindgen(js_name = withRelayMilestone)]
    pub fn with_relay_milestone(&self, session: &IdSession) -> Result<IdBuilder> {
        let facts = session.session.milestone_facts()?;
        self.builder
            .clone()
            .with_milestone(facts)
            .map(|builder| IdBuilder { builder })
    }

    /// `BURN` of `amount` (a decimal string).
    pub fn burn(&self, amount: &str) -> Result<IdDraft> {
        self.builder.burn(amount).map(IdDraft::of)
    }

    /// `VOTE`: `entries` is `[{ validator, basisPoints }]` in JSON; no entries withdraws the vote.
    pub fn vote(&self, entries: &str) -> Result<IdDraft> {
        self.builder.vote(entries).map(IdDraft::of)
    }

    /// `SECOND_KEY_REGISTER` with the key `{ publicKey, proof }` proved for the role `second`.
    #[wasm_bindgen(js_name = secondKeyRegister)]
    pub fn second_key_register(&self, key: &str) -> Result<IdDraft> {
        self.builder.second_key_register(key).map(IdDraft::of)
    }

    /// `KEY_ROTATE` of the `account` or the `second` key, with the new key `{ publicKey, proof }`.
    #[wasm_bindgen(js_name = keyRotate)]
    pub fn key_rotate(&self, target: &str, key: &str) -> Result<IdDraft> {
        self.builder.key_rotate(target, key).map(IdDraft::of)
    }

    /// `MULTISIG_REGISTER`: `threshold` of `members`, a JSON array of public keys in hexadecimal
    /// text whose order is the member numbering.
    #[wasm_bindgen(js_name = multisigRegister)]
    pub fn multisig_register(&self, threshold: u8, members: &str) -> Result<IdDraft> {
        self.builder
            .multisig_register(threshold, members)
            .map(IdDraft::of)
    }

    /// `NAME_REGISTER` of `name`.
    #[wasm_bindgen(js_name = nameRegister)]
    pub fn name_register(&self, name: &str) -> Result<IdDraft> {
        self.builder.name_register(name).map(IdDraft::of)
    }

    /// `NAME_CLAIM` with the holder's signed `authorization`; `holder_nonce_now` and `next_height`
    /// (decimal strings) come from the node.
    #[wasm_bindgen(js_name = nameClaim)]
    pub fn name_claim(
        &self,
        authorization: &IdAuthorization,
        holder_nonce_now: &str,
        next_height: &str,
    ) -> Result<IdDraft> {
        self.builder
            .name_claim(&authorization.authorization, holder_nonce_now, next_height)
            .map(IdDraft::of)
    }

    /// `SHARE_DECLARE`: a validator's reward-sharing terms, paid from the address `payout`. Only
    /// with the feature `validator-builders`: the browser's module does not have it.
    #[cfg(feature = "validator-builders")]
    #[wasm_bindgen(js_name = shareDeclare)]
    pub fn share_declare(
        &self,
        share_basis_points: u16,
        interval_days: u8,
        payout: &str,
    ) -> Result<IdDraft> {
        self.builder
            .share_declare(share_basis_points, interval_days, payout)
            .map(IdDraft::of)
    }

    /// `VALIDATOR_REGISTER` with the `consensus` and `node` keys, each `{ publicKey, proof }`.
    /// `name` is the name to register with the validator, or `undefined` for an account that
    /// holds one. Only with the feature `validator-builders`.
    #[cfg(feature = "validator-builders")]
    #[wasm_bindgen(js_name = validatorRegister)]
    pub fn validator_register(
        &self,
        name: Option<String>,
        consensus: &str,
        node: &str,
    ) -> Result<IdDraft> {
        self.builder
            .validator_register(name.as_deref(), consensus, node)
            .map(IdDraft::of)
    }

    /// `VALIDATOR_UPDATE`: the key of `slot` (`consensus` or `node`) becomes `key`. Only with the
    /// feature `validator-builders`.
    #[cfg(feature = "validator-builders")]
    #[wasm_bindgen(js_name = validatorUpdate)]
    pub fn validator_update(&self, slot: &str, key: &str) -> Result<IdDraft> {
        self.builder.validator_update(slot, key).map(IdDraft::of)
    }

    /// `VALIDATOR_RESIGN`: `kind` is `temporary`, `permanent` or `revoke`. A validator operation:
    /// the fee is 0. The SDKs and the desktop wallet build it; a phone or browser wallet does not,
    /// and the browser's module is built without it (the feature `validator-builders`).
    #[cfg(feature = "validator-builders")]
    #[wasm_bindgen(js_name = validatorResign)]
    pub fn validator_resign(&self, kind: &str) -> Result<IdDraft> {
        self.builder.validator_resign(kind).map(IdDraft::of)
    }

    /// `BURN` of `amount` (a decimal string of base units) of `asset` (its id, 64 hexadecimal
    /// digits; the ROOT burn is [`IdBuilder::burn`], which the TypeScript wrapper uses for `ROOT`).
    #[wasm_bindgen(js_name = burnAsset)]
    pub fn burn_asset(&self, asset: &str, amount: &str) -> Result<IdDraft> {
        self.builder.burn_asset(asset, amount).map(IdDraft::of)
    }

    /// `ASSET_CREATE`: `spec` is JSON `{ name, symbol, decimals, supply, metadata?, distribution? }`.
    #[wasm_bindgen(js_name = assetCreate)]
    pub fn asset_create(&self, spec: &str) -> Result<IdDraft> {
        self.builder.asset_create(spec).map(IdDraft::of)
    }

    /// `ASSET_METADATA_UPDATE`: `metadata` is JSON `{ uri, contentHash }`, or `null` to remove the
    /// pointer.
    #[wasm_bindgen(js_name = assetMetadataUpdate)]
    pub fn asset_metadata_update(&self, asset: &str, metadata: &str) -> Result<IdDraft> {
        self.builder
            .asset_metadata_update(asset, metadata)
            .map(IdDraft::of)
    }

    /// `AUTHORITY_PROPOSE`: the authority of `asset` is offered to `holder` (address text).
    #[wasm_bindgen(js_name = authorityPropose)]
    pub fn authority_propose(&self, asset: &str, holder: &str) -> Result<IdDraft> {
        self.builder
            .authority_propose(asset, holder)
            .map(IdDraft::of)
    }

    /// `AUTHORITY_ACCEPT`: the proposed holder takes the authority of `asset`.
    #[wasm_bindgen(js_name = authorityAccept)]
    pub fn authority_accept(&self, asset: &str) -> Result<IdDraft> {
        self.builder.authority_accept(asset).map(IdDraft::of)
    }

    /// `AUTHORITY_CANCEL`: the authority withdraws its pending proposal.
    #[wasm_bindgen(js_name = authorityCancel)]
    pub fn authority_cancel(&self, asset: &str) -> Result<IdDraft> {
        self.builder.authority_cancel(asset).map(IdDraft::of)
    }

    /// `AUTHORITY_RENOUNCE`: the authority of `asset` is given up for good.
    #[wasm_bindgen(js_name = authorityRenounce)]
    pub fn authority_renounce(&self, asset: &str) -> Result<IdDraft> {
        self.builder.authority_renounce(asset).map(IdDraft::of)
    }

    /// `ASSET_EXIT`: `amount` of `asset` leaves this chain; the builder's memo names the
    /// destination and an exit without one is refused.
    #[wasm_bindgen(js_name = assetExit)]
    pub fn asset_exit(&self, asset: &str, amount: &str) -> Result<IdDraft> {
        self.builder.asset_exit(asset, amount).map(IdDraft::of)
    }

    /// `TIME_LOCK_TRANSFER`: `entries` is `[{ address, amount, unlockSlot }]` in JSON.
    #[wasm_bindgen(js_name = timeLockTransfer)]
    pub fn time_lock_transfer(&self, asset: &str, entries: &str) -> Result<IdDraft> {
        self.builder
            .time_lock_transfer(asset, entries)
            .map(IdDraft::of)
    }

    /// `TIME_LOCK_CLAIM`: `ids` is a JSON array of lock ids (64 hexadecimal digits each).
    #[wasm_bindgen(js_name = timeLockClaim)]
    pub fn time_lock_claim(&self, asset: &str, ids: &str) -> Result<IdDraft> {
        self.builder.time_lock_claim(asset, ids).map(IdDraft::of)
    }

    /// `HTLC_LOCK`: `amount` of `asset` for `recipient`, claimable with the secret of `hash_lock`
    /// until `expiry_height`, refundable to the sender after it.
    #[wasm_bindgen(js_name = htlcLock)]
    pub fn htlc_lock(
        &self,
        asset: &str,
        recipient: &str,
        amount: &str,
        hash_lock: &str,
        expiry_height: u32,
    ) -> Result<IdDraft> {
        self.builder
            .htlc_lock(asset, recipient, amount, hash_lock, expiry_height)
            .map(IdDraft::of)
    }

    /// `HTLC_CLAIM`: the recipient claims the lock `lock_id` of `asset` with `secret`.
    #[wasm_bindgen(js_name = htlcClaim)]
    pub fn htlc_claim(&self, asset: &str, lock_id: &str, secret: &str) -> Result<IdDraft> {
        self.builder
            .htlc_claim(asset, lock_id, secret)
            .map(IdDraft::of)
    }

    /// `HTLC_REFUND`: the sender takes back the lock `lock_id` of `asset` after its expiry.
    #[wasm_bindgen(js_name = htlcRefund)]
    pub fn htlc_refund(&self, asset: &str, lock_id: &str) -> Result<IdDraft> {
        self.builder.htlc_refund(asset, lock_id).map(IdDraft::of)
    }

    /// `SWAP`: the account, the taker, carries the maker's signed offer.
    pub fn swap(&self, offer: &IdSignedOffer) -> Result<IdDraft> {
        self.builder.swap(&offer.offer).map(IdDraft::of)
    }

    /// Whether every entry of `entries` (as for [`IdBuilder::time_lock_transfer`]) is at least the
    /// network's minimum for an asset of `decimals` decimals; `BuildRefused` otherwise. Nothing is
    /// checked until [`IdBuilder::with_relay_milestone`] gave the builder the milestone's facts.
    #[wasm_bindgen(js_name = checkTimeLockMinimum)]
    pub fn check_time_lock_minimum(&self, decimals: u8, entries: &str) -> Result<()> {
        self.builder.check_time_lock_minimum(decimals, entries)
    }

    /// Whether a hash lock may expire at `expiry_height` when the next block is at `next_height`
    /// (a decimal string); `BuildRefused` otherwise. Nothing is checked until
    /// [`IdBuilder::with_relay_milestone`] gave the builder the milestone's facts.
    #[wasm_bindgen(js_name = checkHtlcExpiry)]
    pub fn check_htlc_expiry(&self, next_height: &str, expiry_height: u32) -> Result<()> {
        self.builder.check_htlc_expiry(next_height, expiry_height)
    }
}

/// A transaction built and ready to sign.
#[wasm_bindgen]
#[derive(Debug, Clone)]
pub struct IdDraft {
    draft: Draft,
}

impl IdDraft {
    fn of(draft: Draft) -> IdDraft {
        IdDraft { draft }
    }
}

#[wasm_bindgen]
impl IdDraft {
    /// What the draft is, in JSON: `{ id, kind, fee, feeFloor, length, signatureCount, members,
    /// signingPayload }`.
    pub fn summary(&self) -> String {
        self.draft.summary()
    }

    /// The transaction id in hexadecimal text, fixed before anyone signs.
    pub fn id(&self) -> String {
        self.draft.id()
    }

    /// The message every member signs.
    #[wasm_bindgen(js_name = signingPayload)]
    pub fn signing_payload(&self) -> Vec<u8> {
        self.draft.signing_payload()
    }

    /// The unsigned transaction's bytes, whose hash is the transaction id.
    #[wasm_bindgen(js_name = unsignedBytes)]
    pub fn unsigned_bytes(&self) -> Result<Vec<u8>> {
        self.draft.unsigned_bytes()
    }

    /// The witness entry of `member` made with `key`, as `{ member, publicKey?, signature }`.
    pub fn witness(&self, member: u8, key: &IdKeyHandle) -> Result<String> {
        self.draft.witness(member, &key.key)
    }

    /// What signing this draft will commit to, read back from the unsigned bytes, in JSON, with
    /// addresses written with the prefix `hrp_text`. The first transaction of an account (nonce
    /// 1) can be read back only with the key that will sign: see [`IdDraft::preview_with_key`];
    /// without it that preview is made from the builder's own fields.
    pub fn preview(&self, hrp_text: &str) -> Result<String> {
        self.draft.preview_for(hrp_text, None)
    }

    /// [`IdDraft::preview`] with the key that will sign.
    #[wasm_bindgen(js_name = previewWithKey)]
    pub fn preview_with_key(&self, hrp_text: &str, key: &IdKeyHandle) -> Result<String> {
        self.draft.preview_for(hrp_text, Some(&key.key))
    }

    /// For an `ASSET_CREATE`, the id the new asset gets (64 hexadecimal digits), known before
    /// anyone signs; `undefined` for every other operation.
    #[wasm_bindgen(js_name = createdAsset)]
    pub fn created_asset(&self) -> Option<String> {
        self.draft.created_asset()
    }

    /// The ids of the locks the transaction opens, a JSON array of 64-digit hexadecimal text: one
    /// per entry of a `TIME_LOCK_TRANSFER`, the transaction's own id for an `HTLC_LOCK`, `[]` for
    /// every other operation.
    #[wasm_bindgen(js_name = escrowIds)]
    pub fn escrow_ids(&self) -> String {
        self.draft.escrow_ids()
    }

    /// Puts the witness entries (a JSON array, in any order) together with the draft.
    pub fn attach(&self, witnesses: &str) -> Result<IdSigned> {
        self.draft
            .attach(witnesses)
            .map(|signed| IdSigned { signed })
    }
}

/// A signed transaction: one that Heartwood's decoder accepts.
#[wasm_bindgen]
#[derive(Debug, Clone)]
pub struct IdSigned {
    signed: Signed,
}

#[wasm_bindgen]
impl IdSigned {
    /// Reads `bytes` with Heartwood's decoder under the transaction rules of the fresh genesis.
    pub fn decode(bytes: &[u8]) -> Result<IdSigned> {
        Signed::decode(bytes).map(|signed| IdSigned { signed })
    }

    /// Reads `bytes` under the rules of the milestone the checked relay `session` states: the
    /// switches of the asset release and the time-lock bounds. A transaction of the asset group
    /// (a native asset, a time lock, a hash lock, a swap) is read only under them;
    /// [`IdSigned::decode`] refuses it as `reserved_type`. Refused with `RelayNotChecked` until
    /// the session's configuration was accepted.
    #[wasm_bindgen(js_name = decodeUnder)]
    pub fn decode_under(bytes: &[u8], session: &IdSession) -> Result<IdSigned> {
        let facts = session.session.milestone_facts()?;
        Signed::decode_under(bytes, &facts).map(|signed| IdSigned { signed })
    }

    /// The wire bytes.
    pub fn bytes(&self) -> Vec<u8> {
        self.signed.bytes()
    }

    /// The wire bytes in lower-case hexadecimal text.
    #[wasm_bindgen(js_name = toHex)]
    pub fn to_hex(&self) -> String {
        self.signed.to_hex()
    }

    /// The transaction id in hexadecimal text.
    pub fn id(&self) -> String {
        self.signed.id()
    }

    /// What the transaction is, in JSON, with addresses written with the prefix `hrp_text`.
    pub fn summary(&self, hrp_text: &str) -> Result<String> {
        self.signed.summary(hrp_text)
    }
}

/// The holder's signed permission for a name claim.
#[wasm_bindgen]
#[derive(Debug, Clone)]
pub struct IdAuthorization {
    authorization: Authorization,
}

#[wasm_bindgen]
impl IdAuthorization {
    /// An authorization of `claimant` to claim `name` from `holder` (both address text), valid
    /// while the holder's nonce is `holder_nonce` and the height is below `expiry`.
    #[wasm_bindgen(constructor)]
    pub fn new(
        chain: &IdChain,
        name: &str,
        holder: &str,
        claimant: &str,
        holder_nonce: &str,
        expiry: u32,
    ) -> Result<IdAuthorization> {
        Authorization::new(&chain.chain, name, holder, claimant, holder_nonce, expiry)
            .map(|authorization| IdAuthorization { authorization })
    }

    /// The message each signing member signs.
    pub fn message(&self) -> Vec<u8> {
        self.authorization.message()
    }

    /// The entry of `member` made with `key`, as `{ member, signature }` in JSON.
    pub fn entry(&self, member: u8, key: &IdKeyHandle) -> Result<String> {
        self.authorization.entry(member, &key.key)
    }

    /// The authorization with the entries (a JSON array of `{ member, signature }`).
    #[wasm_bindgen(js_name = withEntries)]
    pub fn with_entries(&self, entries: &str) -> Result<IdAuthorization> {
        self.authorization
            .with_entries(entries)
            .map(|authorization| IdAuthorization { authorization })
    }

    /// Whether the authorization still holds against the holder's nonce and the next block's
    /// height (decimal strings from the node).
    #[wasm_bindgen(js_name = checkCurrent)]
    pub fn check_current(&self, holder_nonce_now: &str, next_height: &str) -> Result<()> {
        self.authorization
            .check_current(holder_nonce_now, next_height)
    }

    /// The entries made so far, as a JSON array.
    pub fn entries(&self) -> String {
        self.authorization.entries()
    }

    /// The authorization as the holder hands it to the claimant, in JSON: `{ name, holder,
    /// claimant, holderNonce, expiry, entries }`.
    #[wasm_bindgen(js_name = toJson)]
    pub fn to_json(&self, chain: &IdChain) -> String {
        self.authorization.to_json(&chain.chain)
    }

    /// The authorization of [`IdAuthorization::to_json`]'s form, on `chain`, with at least one
    /// entry. The entries are verified by the node when the claim is applied.
    #[wasm_bindgen(js_name = fromJson)]
    pub fn from_json(chain: &IdChain, text: &str) -> Result<IdAuthorization> {
        Authorization::from_json(&chain.chain, text)
            .map(|authorization| IdAuthorization { authorization })
    }

    /// What the holder reads before signing, in JSON: `{ kind: "name-authorization", name,
    /// holder, claimant, holderNonce, expiry }`.
    pub fn preview(&self, chain: &IdChain) -> String {
        self.authorization.preview(&chain.chain)
    }

    /// The holder's address, as text of the chain's prefix.
    pub fn holder(&self, chain: &IdChain) -> String {
        self.authorization.holder(&chain.chain)
    }
}

/// A swap offer: the maker's terms with no signature yet.
#[wasm_bindgen]
#[derive(Debug, Clone)]
pub struct IdOffer {
    offer: Offer,
}

#[wasm_bindgen]
impl IdOffer {
    /// The offer in `terms` (JSON): `{ maker, give: { asset, amount }, want: { asset, amount },
    /// expiryHeight, makerNonce }`. `makerNonce` is the maker's confirmed nonce (the node's
    /// `accountDetails` `nonce`): the offer holds while the maker's nonce is still that value.
    #[wasm_bindgen(constructor)]
    pub fn new(chain: &IdChain, terms: &str) -> Result<IdOffer> {
        Offer::new(&chain.chain, terms).map(|offer| IdOffer { offer })
    }

    /// The offer's id in hexadecimal text.
    pub fn id(&self) -> String {
        self.offer.id()
    }

    /// What signing the offer commits the maker to, in JSON: `{ kind: "offer", id, maker, give,
    /// want, expiryHeight, makerNonce }`.
    pub fn preview(&self) -> String {
        self.offer.preview()
    }

    /// The message every signing key of the maker signs.
    #[wasm_bindgen(js_name = signingPayload)]
    pub fn signing_payload(&self) -> Result<Vec<u8>> {
        self.offer.signing_payload()
    }

    /// The witness entry of `member` made with `key`, as `{ member, publicKey?, signature }`;
    /// `carry_key` is for a maker whose account has no keys on chain yet.
    pub fn witness(&self, member: u8, key: &IdKeyHandle, carry_key: bool) -> Result<String> {
        self.offer.witness(member, &key.key, carry_key)
    }

    /// The offer with witness entries (a JSON array) made by [`IdOffer::witness`].
    #[wasm_bindgen(js_name = withWitness)]
    pub fn with_witness(&self, witnesses: &str) -> Result<IdSignedOffer> {
        self.offer
            .with_witness(witnesses)
            .map(|offer| IdSignedOffer { offer })
    }
}

/// An offer with its maker's witness: what a taker puts into a `SWAP`.
#[wasm_bindgen]
#[derive(Debug, Clone)]
pub struct IdSignedOffer {
    offer: SignedOffer,
}

#[wasm_bindgen]
impl IdSignedOffer {
    /// Reads the body of a `SWAP`'s offer part strictly.
    #[wasm_bindgen(js_name = fromBytes)]
    pub fn from_bytes(chain: &IdChain, bytes: &[u8]) -> Result<IdSignedOffer> {
        SignedOffer::from_bytes(&chain.chain, bytes).map(|offer| IdSignedOffer { offer })
    }

    /// Reads an offer file made for this chain. The signatures are not checked here: the node checks
    /// them when the swap is submitted (verifying one is ML-DSA work this module leaves out).
    #[wasm_bindgen(js_name = fromFile)]
    pub fn from_file(chain: &IdChain, text: &str) -> Result<IdSignedOffer> {
        SignedOffer::from_file(&chain.chain, text).map(|offer| IdSignedOffer { offer })
    }

    /// The body of a `SWAP`'s offer part.
    #[wasm_bindgen(js_name = toBytes)]
    pub fn to_bytes(&self) -> Vec<u8> {
        self.offer.to_bytes()
    }

    /// The offer file, a JSON object with sorted keys.
    #[wasm_bindgen(js_name = toFile)]
    pub fn to_file(&self) -> String {
        self.offer.to_file()
    }

    /// What the offer says, in JSON: `{ id, maker, give, want, expiryHeight, makerNonce, signers,
    /// carriedKey }`.
    pub fn summary(&self) -> String {
        self.offer.summary()
    }
}

/// One prepared call of the node API (version 2): the request to send and the decoder of its
/// answer.
#[wasm_bindgen]
#[derive(Debug)]
pub struct IdCall {
    call: PreparedCall,
}

#[wasm_bindgen]
impl IdCall {
    /// `/network/list`: the name of the network a relay serves.
    #[wasm_bindgen(js_name = networkList)]
    pub fn network_list() -> IdCall {
        IdCall {
            call: PreparedCall::network_list(),
        }
    }

    /// The request to send, in JSON: `{ method, path, query, body?, target, headers }`.
    pub fn request(&self) -> String {
        self.call.request()
    }

    /// Decodes the answer to [`IdCall::request`]: the HTTP status, the headers as a JSON array of
    /// `[name, value]` pairs, and the body. A refusal is an error with its code (`RateLimited`,
    /// `Node`, `WrongChain`, `BadResponse`, ...).
    pub fn decode(&self, status: u16, headers: &str, body: &[u8]) -> Result<String> {
        self.call.decode(status, headers, body)
    }
}

impl IdCall {
    /// A call prepared by another session type of this module.
    pub(crate) fn of(call: PreparedCall) -> IdCall {
        IdCall { call }
    }
}

/// The state of one relay of the node API: held to the profile's chain, and checked once its
/// configuration was read.
#[wasm_bindgen]
#[derive(Debug)]
pub struct IdSession {
    session: Session,
}

#[wasm_bindgen]
impl IdSession {
    /// A session for a relay of the network `network`, held to the chain `profile` pins.
    #[wasm_bindgen(constructor)]
    pub fn new(profile: &ProfileHandle, network: &str) -> Result<IdSession> {
        Session::new(profile.profile(), network).map(|session| IdSession { session })
    }

    /// Whether the relay's configuration was read and checked.
    #[wasm_bindgen(getter)]
    pub fn checked(&self) -> bool {
        self.session.is_checked()
    }

    /// The configuration request: the one call an unchecked relay can be asked.
    pub fn configuration(&self) -> IdCall {
        IdCall {
            call: self.session.configuration(),
        }
    }

    /// Reads the answer to [`IdSession::configuration`]; a relay of another chain is refused.
    /// Returns the configuration in JSON.
    #[wasm_bindgen(js_name = acceptConfiguration)]
    pub fn accept_configuration(
        &mut self,
        status: u16,
        headers: &str,
        body: &[u8],
    ) -> Result<String> {
        self.session.accept_configuration(status, headers, body)
    }

    /// The chain the relay was found to serve, in JSON, once it is checked.
    pub fn pin(&self) -> Option<String> {
        self.session.pin()
    }

    /// The fee floor the checked configuration states.
    #[wasm_bindgen(js_name = feeSchedule)]
    pub fn fee_schedule(&self) -> Result<IdFeeSchedule> {
        self.session
            .fee_schedule()
            .map(|schedule| IdFeeSchedule { schedule })
    }

    /// What the milestone of the checked configuration says besides the fee floor, in JSON:
    /// `{ assets, nameListVersion, seedbed: { assets, timeLocks, htlc, swaps }, timeLocks: {
    /// maxEntries, lastSlot } | null, timeLockMinEntryWholeUnits (a decimal string) | null,
    /// htlcMinLockBlocks | null }` (the version is `null` when the milestone sets none). Refused
    /// with `RelayNotChecked` until the configuration was accepted.
    #[wasm_bindgen(js_name = milestoneFacts)]
    pub fn milestone_facts(&self) -> Result<String> {
        let facts = self.session.milestone_facts()?;
        Ok(serde_json::json!({
            "assets": facts.assets,
            "nameListVersion": facts.name_list_version,
            "seedbed": {
                "assets": facts.seedbed.assets,
                "timeLocks": facts.seedbed.time_locks,
                "htlc": facts.seedbed.htlc,
                "swaps": facts.seedbed.swaps,
            },
            "timeLocks": facts.time_locks.map(|bounds| serde_json::json!({
                "maxEntries": bounds.max_entries,
                "lastSlot": bounds.last_slot,
            })),
            "timeLockMinEntryWholeUnits": facts
                .time_lock_min_entry_whole_units
                .map(|units| units.to_string()),
            "htlcMinLockBlocks": facts.htlc_min_lock_blocks,
        })
        .to_string())
    }

    /// Prepares `operation` with its arguments `args` (a JSON object), refused with
    /// `RelayNotChecked` until the configuration was accepted.
    pub fn prepare(&self, operation: &str, args: &str) -> Result<IdCall> {
        self.session
            .prepare(operation, args)
            .map(|call| IdCall { call })
    }
}

impl IdSession {
    /// The shared bindings' session, for the wait for finality.
    pub(crate) fn inner(&self) -> &Session {
        &self.session
    }
}

/// The nonce, whether the transaction carries the account key, and the fee floor of an account's
/// next transaction, in JSON, from the `accountDetails` answer, the pending transactions (a JSON
/// array) and the fee schedule. `detail` is as for [`IdFeeSchedule::floor`].
#[wasm_bindgen(js_name = idSigningFacts)]
pub fn id_signing_facts(
    details: &str,
    pending: &str,
    fees: &IdFeeSchedule,
    kind: &str,
    length: u32,
    signatures: u32,
    detail: Option<String>,
) -> Result<String> {
    shared::api::signing_facts_for(
        details,
        pending,
        &fees.schedule,
        kind,
        length,
        signatures,
        detail.as_deref(),
    )
}

/// The sign-in message of version 2 of `request` on `chain`. `request` is JSON: `{ origin,
/// publicKey, nonce, issuedAt, expiresAt }`, the key as 3,904 hexadecimal digits and the times in
/// whole seconds since 1970-01-01T00:00:00Z.
#[wasm_bindgen(js_name = idBuildSignIn)]
pub fn id_build_sign_in(chain: &IdChain, request: &str) -> Result<String> {
    shared::signin::build_sign_in(&chain.chain, request)
}

/// The fields of the sign-in `message` of version 2 after every check on `chain`, at `now_ms`
/// (milliseconds since 1970-01-01T00:00:00Z). `expected` is JSON: `{ origin?, publicKey?,
/// address? }`. Returns JSON: `{ origin, uri, network, publicKey, address, nonce, issuedAtMs,
/// expiresAtMs }`; a refusal is `InvalidSignIn` with the reason.
#[wasm_bindgen(js_name = idParseSignIn)]
pub fn id_parse_sign_in(
    chain: &IdChain,
    message: &str,
    expected: &str,
    now_ms: f64,
) -> Result<String> {
    shared::signin::parse_sign_in(&chain.chain, message, expected, now_ms)
}

/// The address text for the 32 bytes `address` (hexadecimal text) with the prefix `hrp_text`.
#[wasm_bindgen(js_name = idAddressText)]
pub fn id_address_text(hrp_text: &str, address: &str) -> Result<String> {
    shared::chain::address_text(hrp_text, address)
}

/// The 32 bytes (hexadecimal text) of the address in `text`, which must carry the prefix
/// `hrp_text`.
#[wasm_bindgen(js_name = idAddressBytes)]
pub fn id_address_bytes(hrp_text: &str, text: &str) -> Result<String> {
    shared::chain::address_bytes(hrp_text, text)
}

/// The address text of the ML-DSA-65 public key `public_key` (hexadecimal text).
#[wasm_bindgen(js_name = idAddressOfPublicKey)]
pub fn id_address_of_public_key(hrp_text: &str, public_key: &str) -> Result<String> {
    shared::chain::address_of_public_key(hrp_text, public_key)
}

/// The base units, a decimal string, of the ROOT amount `text` in display form.
#[wasm_bindgen(js_name = idParseRoot)]
pub fn id_parse_root(text: &str) -> Result<String> {
    shared::chain::parse_root(text)
}

/// The display text of `base_units` (a decimal string) of ROOT.
#[wasm_bindgen(js_name = idFormatRoot)]
pub fn id_format_root(
    base_units: &str,
    max_fraction: Option<u8>,
    grouping: bool,
) -> Result<String> {
    shared::chain::format_root(base_units, max_fraction, grouping)
}

/// The base-unit text `text` of the wire, checked.
#[wasm_bindgen(js_name = idCheckBaseUnits)]
pub fn id_check_base_units(text: &str) -> Result<String> {
    shared::chain::check_base_units(text)
}

/// The asset id in `text`, as `ROOT` for 64 zeros.
#[wasm_bindgen(js_name = idCheckAssetId)]
pub fn id_check_asset_id(text: &str) -> Result<String> {
    shared::chain::check_asset_id(text)
}

/// Whether `name` meets the syntax and the lists of the name list `version`.
#[wasm_bindgen(js_name = idCheckName)]
pub fn id_check_name(version: u32, name: &str, in_genesis: bool) -> Result<()> {
    shared::chain::check_name(version, name, in_genesis)
}

/// The hash lock of `secret` (64 hexadecimal digits): its plain SHA-256, as 64 hexadecimal
/// digits.
#[wasm_bindgen(js_name = idHtlcHashLock)]
pub fn id_htlc_hash_lock(secret: &str) -> Result<String> {
    shared::offer::hash_lock(secret)
}

/// A new random secret for a hash lock, as 64 hexadecimal digits. Keep it private until the claim.
#[wasm_bindgen(js_name = idHtlcSecretNew)]
pub fn id_htlc_secret_new() -> Result<String> {
    shared::offer::new_secret()
}

/// Whether a swap's offer is still open when the next block is at `next_height` (a decimal
/// string): the node takes a swap only below the offer's `expiry_height`; `BuildRefused`
/// otherwise.
#[wasm_bindgen(js_name = idCheckOfferExpiry)]
pub fn id_check_offer_expiry(next_height: &str, expiry_height: u32) -> Result<()> {
    Builder::check_offer_expiry(next_height, expiry_height)
}

/// `profile` with the capabilities of the asset release (`assets`, `migration-exit`,
/// `time-locks`, `htlc`, `swaps`) read from `configuration`, the answer to `networkConfiguration`
/// (JSON): each on exactly when the milestone it states has the matching switch on.
#[wasm_bindgen(js_name = idProfileWithMilestone)]
pub fn id_profile_with_milestone(
    profile: &ProfileHandle,
    configuration: &str,
) -> Result<ProfileHandle> {
    shared::api::profile_with_milestone(profile.profile(), configuration).map(ProfileHandle::of)
}
