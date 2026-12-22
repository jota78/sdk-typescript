/**
 * The IceRoot chain's own formats, exported as `@iceroot-network/sdk/id`.
 *
 * Keys are ML-DSA-65 keys that stay in WebAssembly memory ({@link IdKey}): JavaScript receives
 * public keys, addresses and signatures, signs through the key, and has no way to read a seed
 * back. Addresses are Bech32m text with the prefix `tice` or `ice`, amounts of ROOT are `bigint`
 * base units with 18 decimals, and a chain is the network description a profile is bound to
 * ({@link IdChain}). Transactions are built by an {@link IdBuilder} into an {@link IdDraft}, whose
 * id and signing payload are fixed before anyone signs; each signer makes a witness entry, and
 * {@link IdDraft.attach} puts the entries together into the {@link IdTransaction} that
 * Heartwood's decoder accepts. The client of the node API (version 2) is sans-IO
 * ({@link IdSession}, {@link IdCall}); {@link IdRelay} sends its calls through a transport.
 *
 * Amounts, nonces, heights and chain ids are `bigint` (or a decimal string where noted), bytes
 * are `Uint8Array` or lowercase hex text, and the answers of the node are in the node's own field
 * names (the specification's `snake_case`). Every refusal is an `IceRootError` with a stable code;
 * the classes of the codes of this module are exported here.
 *
 * @module
 */

import { installValidatorBuilders } from "#id-validator";

import { BadResponse, InvalidArgument, KeyReleased } from "./errors.js";
import { InvalidHistoryBytes, SealedTransaction } from "./id-errors.js";
import type { ConnectOptions, Transport } from "./client.js";
import { parse } from "./internal/bindings.js";
import { idCall } from "./internal/id-bindings.js";
import { IdCall, bodyBytes, pairsJson, prepareIdCall, responseOf, sendIdCall, type IdAnswer, type IdNetworkOptions, type IdRequest, type IdResponse } from "./id-call.js";
import type {
  CeremonyHandle,
  IdAuthorizationHandle,
  IdBuilderHandle,
  IdChainHandle,
  IdDraftHandle,
  IdFeeScheduleHandle,
  IdKeyHandle,
  IdOfferHandle,
  IdSessionHandle,
  IdSignedHandle,
  IdSignedOfferHandle,
} from "./internal/id-bindings.js";
import { fromHex, messageBytes, toHex } from "./internal/hex.js";
import { registerRelaySession, relaySessionHandle } from "./internal/id-handles.js";
import { connectSettings, Relays, type Answer, type RequestJson } from "./internal/http.js";
import { defaultTransport, decimal, idProfileHandle, uint, ROOT_ASSET, U16, U32, U8, wire } from "./internal/id-wire.js";
import { pathNumber } from "./internal/key-args.js";
import { expectedWire, fieldsFromWire, requestWire, signingWire } from "./internal/signin-args.js";
import { profileFromText, profileOf, type Capabilities, type NetworkProfile, type ProfileSource } from "./profiles.js";
import type { MessageSignature } from "./messages.js";
import type { SignInExpectations, SignInFields, SignInRequest, SignInSigning } from "./signin.js";
import type { Capability, Hex } from "./types.js";
import {
  waitFinal,
  type IdBlockAnswer,
  type IdFinalityConfiguration,
  type IdFinalityElection,
  type IdFinalityStall,
  type IdFinalityStatus,
  type IdFinalityValidator,
  type IdStatusAnswer,
  type IdTransactionAnswer,
  type IdTransactionView,
  type IdWaitFinalOptions,
  type IdWaitFinalResult,
} from "./id-finality.js";
import type { IdValidatorSelector } from "./id-indexer.js";
import {
  detailOfSummary,
  type IdAssetMetadata,
  type IdHtlcLockTerms,
  type IdNewAsset,
  type IdOfferPreview,
  type IdOfferSummary,
  type IdOfferTerms,
  type IdOperationDetail,
  type IdResignKind,
  type IdTimeLockEntry,
} from "./id-activity.js";

export * from "./id-errors.js";
export * from "./id-activity.js";
export * from "./id-finality.js";
export * from "./id-signers.js";
export * from "./id-indexer.js";
export { IdCall, type IdAnswer, type IdNetworkOptions, type IdRequest, type IdResponse } from "./id-call.js";
export { initId, initIdSync, isIdInitialized } from "./id-init.js";
// The profile builders compute nothing in WebAssembly: an application that uses only this entry
// makes its profile here and never imports the root entry (which, in Node, loads the first module).
export { presets, profiles, type IdDevnetOptions, type NetworkPreset, type PresetEndpoint } from "./profiles.js";
export type { WasmModuleBytes, WasmSource } from "./id-init.js";

/** The prefix of Bech32m addresses: `tice` on test networks, `ice` on the main network. */
export type Hrp = "tice" | "ice";

/** Bytes given as hex text or as an array, as lowercase hex text. */
function hexOf(value: Uint8Array | string, what: string): Hex {
  if (typeof value === "string") {
    return value;
  }
  if (!(value instanceof Uint8Array)) {
    throw new InvalidArgument(`${what} is hex text or a Uint8Array`);
  }
  return toHex(value);
}

function bytesOf(value: Uint8Array | string, what: string): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  const bytes = typeof value === "string" ? fromHex(value) : undefined;
  if (bytes === undefined) {
    throw new InvalidArgument(`${what} is hex text or a Uint8Array`);
  }
  return bytes;
}

/** The bytes of hex text the module wrote; text that is not hex of whole bytes is a fault of the module, not empty bytes. */
function moduleBytes(text: string, what: string): Uint8Array {
  const bytes = fromHex(text);
  if (bytes === undefined) {
    throw new BadResponse(`${what} from the module is not hex`);
  }
  return bytes;
}

/** JSON text, given as text or as an object. */
function object(value: unknown, what: string): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    return wire(value);
  }
  throw new InvalidArgument(`${what} is JSON text or an object`);
}

// ---- keys -----------------------------------------------------------------------------------

const keyHandles = new WeakMap<IdKey, IdKeyHandle>();

/** What a key's public part gives, as hex. */
export interface IdKeyIdentity {
  /** The ML-DSA-65 public key (1,952 bytes). */
  readonly publicKey: Hex;
  /** The key id: the hash that names the key on the chain. */
  readonly keyId: Hex;
  /** The node id the key gives. */
  readonly nodeId: Hex;
  /** The 32 bytes of the key's address. */
  readonly address: Hex;
}

/** Where an account sits in a recovery phrase. */
export interface IdAccountOptions {
  /** The account number, from 0 to 2^31 − 1; 0 by default. */
  readonly account?: number;
  /** The address index within the account, from 0 to 2^31 − 1; 0 by default. */
  readonly index?: number;
  /** The optional BIP39 passphrase. */
  readonly passphrase?: string;
}

/**
 * An ML-DSA-65 key whose secret the SDK holds: the account at a path of a recovery phrase, or the
 * key of a 32-byte seed (a validator's consensus or node key, a second key or a multisig member).
 */
export class IdKey {
  /** The ML-DSA-65 public key (1,952 bytes) as hex. */
  readonly publicKey: Hex;
  /** The key id, as hex. */
  readonly keyId: Hex;
  /** The node id the key gives, as hex. */
  readonly nodeId: Hex;
  /** The 32 bytes of the key's address, as hex; {@link IdKey.address} writes them as text. */
  readonly addressBytes: Hex;
  /** The derivation path of a key from a recovery phrase, such as `m/44'/1'/0'/0'/0'`. */
  readonly path: string | undefined;

  private constructor(handle: IdKeyHandle) {
    keyHandles.set(this, handle);
    const identity = parse<IdKeyIdentity>(idCall(() => handle.identity()));
    this.publicKey = identity.publicKey;
    this.keyId = identity.keyId;
    this.nodeId = identity.nodeId;
    this.addressBytes = identity.address;
    this.path = handle.path;
  }

  private static of(handle: IdKeyHandle): IdKey {
    try {
      return new IdKey(handle);
    } catch (error) {
      idCall(() => {
        handle.release();
        handle.free();
      });
      throw error;
    }
  }

  /**
   * The account at `options.account` and `options.index` of a recovery phrase of 18, 21 or 24
   * words, derived with the key scheme of the profile of `source` (an IceRoot profile such as
   * {@link profiles.idDevnet}'s). When the phrase is given as UTF-8 bytes, the array is
   * overwritten with zeros once the key is derived, whatever the outcome.
   */
  static fromPhrase(phrase: string | Uint8Array, source: ProfileSource, options: IdAccountOptions = {}): IdKey {
    // The phrase and the passphrase cross as byte arrays, which are copied to a block of their own
    // size and wiped; a string passed to the module is copied into a block that moves to a larger
    // one at its first character outside ASCII, and the shorter text stays in the block it left.
    // The arrays made here from strings are overwritten once the key is derived. A JavaScript
    // string itself cannot be overwritten.
    let phraseBytes: Uint8Array | undefined;
    let passphraseBytes: Uint8Array | undefined;
    try {
      if (typeof phrase !== "string" && !(phrase instanceof Uint8Array)) {
        throw new InvalidArgument("a recovery phrase is a string or a Uint8Array of UTF-8");
      }
      const phraseArray = typeof phrase === "string" ? new TextEncoder().encode(phrase) : phrase;
      phraseBytes = phraseArray;
      const account = pathNumber(options.account, "account");
      const index = pathNumber(options.index, "index");
      const passphrase = options.passphrase ?? "";
      if (typeof passphrase !== "string") {
        throw new InvalidArgument("a passphrase is a string");
      }
      const passphraseArray = new TextEncoder().encode(passphrase);
      passphraseBytes = passphraseArray;
      const profile = idProfileHandle(source);
      return IdKey.of(
        idCall((module) => module.IdKeyHandle.fromPhraseBytes(profile, phraseArray, account, index, passphraseArray)),
      );
    } finally {
      phraseBytes?.fill(0);
      passphraseBytes?.fill(0);
    }
  }

  /**
   * The key of a 32-byte seed. The array is overwritten with zeros once the key is made, whatever
   * the outcome. A validator's keys are made this way and never from a phrase.
   */
  static fromSeed(seed: Uint8Array): IdKey {
    try {
      if (!(seed instanceof Uint8Array)) {
        throw new InvalidArgument("a seed is a Uint8Array of 32 bytes");
      }
      return IdKey.of(idCall((module) => module.IdKeyHandle.fromSeed(seed)));
    } finally {
      if (seed instanceof Uint8Array) {
        seed.fill(0);
      }
    }
  }

  /** A new key from `crypto.getRandomValues`. */
  static generate(): IdKey {
    return IdKey.of(idCall((module) => module.IdKeyHandle.generate()));
  }

  /** The public key (1,952 bytes) as a new array. */
  get publicKeyBytes(): Uint8Array {
    return moduleBytes(this.publicKey, "the public key");
  }

  /** The address as Bech32m text with the prefix `hrp`. */
  address(hrp: Hrp): string {
    return idCall((module) => module.idAddressText(hrp, this.addressBytes));
  }

  /** Whether the key was released. */
  get released(): boolean {
    return !keyHandles.has(this);
  }

  /**
   * Wipes the secret key from WebAssembly memory. The public key and the address stay readable;
   * signing afterwards throws `KeyReleased`. Calling it again does nothing.
   */
  release(): void {
    const handle = keyHandles.get(this);
    if (handle === undefined) {
      return;
    }
    keyHandles.delete(this);
    idCall(() => {
      handle.release();
      handle.free();
    });
  }
}

function keyOf(key: IdKey): IdKeyHandle {
  const handle = keyHandles.get(key);
  if (handle === undefined) {
    throw new KeyReleased();
  }
  return handle;
}

// ---- addresses, amounts and names -----------------------------------------------------------

/** Bech32m addresses. */
export const IdAddress = {
  /** The text of the address with the 32 bytes `address`, with the prefix `hrp`. */
  text(hrp: Hrp, address: Uint8Array | string): string {
    const hex = hexOf(address, "an address");
    return idCall((module) => module.idAddressText(hrp, hex));
  },

  /**
   * The 32 bytes of the address in `text`, which must carry the prefix `hrp`. The first failing
   * check is the refusal (`InvalidAddress`; `details.reason` is `mixed_case`, `bad_format`,
   * `bad_checksum`, `wrong_network`, `bad_length` or `bad_padding`, and the error's `reason`
   * the problem it falls under: `format`, `checksum`, `wrong-network` or `length`).
   */
  bytes(hrp: Hrp, text: string): Uint8Array {
    return moduleBytes(idCall((module) => module.idAddressBytes(hrp, text)), "the address bytes");
  },

  /** The address text of an ML-DSA-65 public key. */
  ofPublicKey(hrp: Hrp, publicKey: Uint8Array | string): string {
    const hex = hexOf(publicKey, "a public key");
    return idCall((module) => module.idAddressOfPublicKey(hrp, hex));
  },
} as const;

/** How {@link Root.format} writes an amount. */
export interface RootFormatOptions {
  /** The most digits after the point; further digits are cut off, never rounded. */
  readonly maxFraction?: number;
  /** Group the whole part in threes with commas. */
  readonly grouping?: boolean;
}

/** ROOT amounts: `bigint` base units with 18 decimals, and their display text. */
export const Root = {
  /** The decimals of ROOT. */
  DECIMALS: 18,

  /** The base units of the display text `text` (`"1.5"`): digits with at most one point and at most 18 digits after it. */
  parse(text: string): bigint {
    return BigInt(idCall((module) => module.idParseRoot(text)));
  },

  /** The display text of `baseUnits` of ROOT. */
  format(baseUnits: bigint, options: RootFormatOptions = {}): string {
    const units = decimal(baseUnits, "an amount");
    const fraction = options.maxFraction;
    if (fraction !== undefined && (!Number.isInteger(fraction) || fraction < 0 || fraction > 255)) {
      throw new InvalidArgument("maxFraction is a whole number from 0 to 255");
    }
    return idCall((module) => module.idFormatRoot(units, fraction, options.grouping ?? false));
  },

  /** The number of the base-unit text `text` of the wire: digits only, no sign, no leading zero, at most 2^128 − 1. */
  checkBaseUnits(text: string): bigint {
    return BigInt(idCall((module) => module.idCheckBaseUnits(text)));
  },

  /** The asset id in `text` (64 lowercase hex digits): `"ROOT"` for the ROOT asset, else the same text. */
  checkAssetId(text: string): string {
    return idCall((module) => module.idCheckAssetId(text));
  },
} as const;

/**
 * Whether `name` meets the syntax and the lists of the name list `version` (1 is the fresh
 * genesis's): 1 to 20 letters `a-z`, and not reserved, banned or holding a protected word. With
 * `inGenesis` the protected words are allowed. Throws `InvalidName` (`details.reason`).
 */
export function checkName(version: number, name: string, inGenesis = false): void {
  const list = uint(version, U32, "the name list version");
  idCall((module) => module.idCheckName(list, name, inGenesis));
}

// ---- chain, ceremony and fees ---------------------------------------------------------------

/** The chain, as the network description states it. */
export interface IdChainSummary {
  readonly name: string;
  readonly chainId: bigint;
  readonly genesisHash: Hex | undefined;
  readonly hrp: Hrp;
  readonly epoch: string;
  readonly epochSeconds: number;
}

/** The network an ID profile is bound to, read from the network description and checked against the profile. */
export class IdChain {
  readonly #handle: IdChainHandle;
  /** The chain's name, chain id, genesis hash, address prefix and epoch. */
  readonly summary: IdChainSummary;
  /** The profile with the chain id and genesis hash pinned. */
  readonly profile: NetworkProfile;

  private constructor(handle: IdChainHandle) {
    this.#handle = handle;
    const summary = parse<{
      name: string;
      chainId: string;
      genesisHash?: string;
      hrp: Hrp;
      epoch: string;
      epochSeconds: number;
    }>(idCall(() => handle.summary()));
    this.summary = Object.freeze({
      name: summary.name,
      chainId: BigInt(summary.chainId),
      genesisHash: summary.genesisHash,
      hrp: summary.hrp,
      epoch: summary.epoch,
      epochSeconds: summary.epochSeconds,
    });
    this.profile = profileFromText(idCall(() => handle.profileJson()));
  }

  /**
   * Loads the network description `network` (the `network.json` text or its parsed object) for
   * `source`, an IceRoot profile. The address prefix is checked always, the coin type when the
   * description states one, the chain id and genesis hash when the profile pins them
   * (`ChainMismatch`); a malformed description is `InvalidNetwork`.
   */
  static load(source: ProfileSource, network: string | object): IdChain {
    const profile = idProfileHandle(source);
    const text = object(network, "the network description");
    return new IdChain(idCall((module) => module.IdChain.load(profile, text)));
  }

  /** The address prefix. */
  get hrp(): Hrp {
    return this.summary.hrp;
  }

  /** Whether a node that reports `chainId` and `genesisHash` serves this chain; otherwise `ChainMismatch`. */
  checkIdentity(chainId: bigint | string, genesisHash: string): void {
    const id = decimal(chainId, "a chain id");
    idCall(() => this.#handle.checkIdentity(id, genesisHash));
  }

  /** The 32 bytes of the address in `text`, which must carry this chain's prefix. */
  parseAddress(text: string): Uint8Array {
    return moduleBytes(idCall(() => this.#handle.parseAddress(text)), "the address bytes");
  }

  /** The text of the address with the 32 bytes `address`, with this chain's prefix. */
  addressText(address: Uint8Array | string): string {
    const hex = hexOf(address, "an address");
    return idCall(() => this.#handle.addressText(hex));
  }

  /** @internal */
  get handle(): IdChainHandle {
    return this.#handle;
  }
}

// ---- message signatures and sign-in version 2 ------------------------------------------------

/**
 * Message signatures on the chain's own format: ML-DSA-65 over the off-chain message tag, the
 * chain id, the genesis hash and the SHA-256 of the text, so a message signature can never pass as
 * a transaction's, and one made for a chain does not verify on another.
 */
export const IdMessages = {
  /**
   * Signs `message` (text is signed as its UTF-8 bytes) with `key` on `chain`. A message given as
   * bytes must be UTF-8 text. The plain path refuses an ownership proof's text, an account link's
   * and any sign-in message, of version 1 or 2, with `InvalidArgument`, whatever its origin,
   * account, network or time: a sign-in message is signed only with {@link IdSignIn.sign}, which
   * checks it against the asking page's origin and the key's own account.
   */
  sign(key: IdKey, chain: IdChain, message: string | Uint8Array): MessageSignature {
    const handle = keyOf(key);
    const bytes = messageBytes(message);
    return Object.freeze(parse<MessageSignature>(idCall(() => handle.signMessage(chain.handle, bytes))));
  },
} as const;

/**
 * Sign-in challenges, version 2: the chain's own network name, an ML-DSA-65 public key and an
 * address of the chain's prefix. The wallet checks the message with {@link IdSignIn.parse} before
 * it asks the holder and signs it with {@link IdSignIn.sign}, which checks it again where the key
 * signs; the website's server builds it with {@link IdSignIn.build} and checks it again with
 * {@link IdSignIn.parse} before it verifies the signature. This module does not verify an ML-DSA-65
 * signature (the verifier would add about 600,000 bytes to the WebAssembly module): a server
 * verifies it with the Rust SDK's `iceroot_sdk_id::signin::verify`. {@link IdMessages.sign} refuses
 * sign-in text of both versions.
 */
export const IdSignIn = {
  /** The thirteen-line sign-in message of `request` on `chain`, for a server. */
  build(chain: IdChain, request: SignInRequest): string {
    const json = requestWire(request);
    return idCall((module) => module.idBuildSignIn(chain.handle, json));
  },

  /**
   * The fields of the sign-in `message` after every check: the fixed lines, a secure origin with
   * `URI` its `/login`, the chain's network name, the forms of the key, address and nonce, that the
   * address is the key's on this chain, the expected origin, public key and address, and the
   * times. A refusal is `InvalidSignIn` with the reason in `details.reason`.
   */
  parse(chain: IdChain, message: string, expected: SignInExpectations): SignInFields {
    const { json, now } = expectedWire(expected);
    return fieldsFromWire(idCall((module) => module.idParseSignIn(chain.handle, message, json, now)));
  },

  /**
   * Signs the sign-in `message` with `key`, for the page of `signing.origin`, at `signing.now`,
   * only after the checks of {@link IdSignIn.parse} against that origin and the key's own public
   * key and address: a challenge relayed by a page of another origin, one made for another
   * account or network and a lapsed one are refused with `InvalidSignIn`.
   */
  sign(key: IdKey, chain: IdChain, message: string, signing: SignInSigning): MessageSignature {
    const handle = keyOf(key);
    const args = signingWire(message, signing);
    return Object.freeze(
      parse<MessageSignature>(
        idCall(() => handle.signSignIn(chain.handle, args.message, args.origin, args.now)),
      ),
    );
  },
} as const;

/** The ceremony of a genesis block: the context the signatures of its transactions are bound to. */
export class IdCeremony {
  readonly #handle: CeremonyHandle;
  /** The ceremony id, as hex. */
  readonly id: Hex;
  /** The address prefix of the network the ceremony is for. */
  readonly hrp: Hrp;

  private constructor(handle: CeremonyHandle, hrp: Hrp) {
    this.#handle = handle;
    this.id = idCall(() => handle.id());
    this.hrp = hrp;
  }

  /** The ceremony of `chain`'s network with the 32-byte `nonce`. */
  static forChain(chain: IdChain, nonce: Uint8Array | string): IdCeremony {
    const hex = hexOf(nonce, "the ceremony nonce");
    return new IdCeremony(idCall((module) => new module.CeremonyHandle(chain.handle, hex)), chain.hrp);
  }

  /** The ceremony of a network described by its chain id, prefix, name, epoch and the 32-byte nonce. */
  static derive(fields: {
    readonly chainId: bigint | string;
    readonly hrp: Hrp;
    readonly networkName: string;
    readonly epochSeconds: number;
    readonly nonce: Uint8Array | string;
  }): IdCeremony {
    const chainId = decimal(fields.chainId, "a chain id");
    const nonce = hexOf(fields.nonce, "the ceremony nonce");
    const epoch = uint(fields.epochSeconds, U32, "the epoch");
    return new IdCeremony(
      idCall((module) => module.CeremonyHandle.derive(chainId, fields.hrp, fields.networkName, epoch, nonce)),
      fields.hrp,
    );
  }

  /** The ceremony with the id `id`, as the coordinator publishes it. */
  static fromId(chain: IdChain, id: Uint8Array | string): IdCeremony {
    const hex = hexOf(id, "the ceremony id");
    return new IdCeremony(idCall((module) => module.CeremonyHandle.fromId(chain.handle, hex)), chain.hrp);
  }

  /** @internal */
  get handle(): CeremonyHandle {
    return this.#handle;
  }
}

/** The values of a fee floor, as {@link FeeSchedule.fromValues} reads them. */
export interface FeeScheduleValues {
  /** The base rate, as a `bigint` or a decimal string. */
  readonly minFee: bigint | string;
  /** The signature allowance of the scheme, in units. */
  readonly witnessAllowance: number;
  /** The surcharge in bytes of each operation, by the specification's type name (`TRANSFER` ...). */
  readonly addonBytes: Readonly<Record<string, number>>;
}

/** The operations the builders make, in the lower-case form with hyphens. */
export type IdOperationKind =
  | "transfer"
  | "burn"
  | "vote"
  | "second-key-register"
  | "key-rotate"
  | "multisig-register"
  | "name-register"
  | "name-claim"
  | "share-declare"
  | "validator-register"
  | "validator-update"
  | "validator-resign"
  | "asset-create"
  | "asset-metadata-update"
  | "authority-propose"
  | "authority-accept"
  | "authority-cancel"
  | "authority-renounce"
  | "time-lock-transfer"
  | "time-lock-claim"
  | "htlc-lock"
  | "htlc-claim"
  | "htlc-refund"
  | "swap"
  | "asset-exit"
  | "genesis-issue"
  | "evidence";

/**
 * What decides the fee floor of two kinds beyond the kind itself. A member that does not apply to
 * the kind is ignored.
 */
export interface FeeFloorDetail {
  /** For a `burn`: whether it burns ROOT, which has a floor of 0; a burn of another asset pays for its size. `true` when left out. */
  readonly burnsRoot?: boolean;
  /** For a `time-lock-transfer`: its number of entries, each of which takes the surcharge. 1 when left out. */
  readonly entries?: number;
}

function floorDetailWire(detail: FeeFloorDetail | undefined): string | undefined {
  if (detail === undefined) {
    return undefined;
  }
  const entries = detail.entries === undefined ? undefined : uint(detail.entries, U32, "the number of entries");
  return wire({ burnsRoot: detail.burnsRoot, entries });
}

/** The values of the fee floor: the base rate, the allowance per signature and the surcharge of each operation. */
export class FeeSchedule {
  readonly #handle: IdFeeScheduleHandle;

  private constructor(handle: IdFeeScheduleHandle) {
    this.#handle = handle;
  }

  /** The schedule of the specification's first milestone entry. */
  static firstMilestone(): FeeSchedule {
    return new FeeSchedule(idCall((module) => module.IdFeeSchedule.firstMilestone()));
  }

  /** The schedule of `values`, as an object or as the JSON text {@link FeeSchedule.toJSON} gives. */
  static fromValues(values: FeeScheduleValues | string): FeeSchedule {
    const text = typeof values === "string" ? values : wire(values);
    return new FeeSchedule(idCall((module) => module.IdFeeSchedule.fromJson(text)));
  }

  /** The schedule a `networkConfiguration` answer states: the milestone in force at the tip. */
  static fromConfiguration(configuration: object | string): FeeSchedule {
    const text = object(configuration, "the configuration");
    return new FeeSchedule(idCall((module) => module.IdFeeSchedule.fromConfiguration(text)));
  }

  /** The schedule that judges the next block, from a `networkFees` answer. */
  static fromNextBlockFees(fees: object | string): FeeSchedule {
    const text = object(fees, "the fees");
    return new FeeSchedule(idCall((module) => module.IdFeeSchedule.fromNextBlockFees(text)));
  }

  /** The values, safe for `JSON.stringify` (the base rate is a decimal string); {@link FeeSchedule.fromValues} reads them back. */
  toJSON(): FeeScheduleValues & { readonly minFee: string } {
    return parse<{ minFee: string; witnessAllowance: number; addonBytes: Record<string, number> }>(
      idCall(() => this.#handle.toJson()),
    );
  }

  /**
   * The least fee of a transaction of `kind` that is `length` bytes long with `signatures`
   * signatures. Without `detail` a `burn` is a burn of ROOT (0) and a `time-lock-transfer` has one
   * entry: name the facts of a burn of another asset and of a transfer of several entries, whose
   * floor is higher.
   */
  floor(kind: IdOperationKind, length: number, signatures: number, detail?: FeeFloorDetail): bigint {
    const bytes = uint(length, U32, "the length");
    const count = uint(signatures, U32, "the number of signatures");
    const facts = floorDetailWire(detail);
    return BigInt(idCall(() => this.#handle.floor(kind, bytes, count, facts)));
  }

  /** @internal */
  get handle(): IdFeeScheduleHandle {
    return this.#handle;
  }
}

// ---- transactions ---------------------------------------------------------------------------

/** The fee a transaction pays. */
export type IdFeeChoice =
  /** The floor of the transaction (the default). */
  | { readonly kind: "floor" }
  /** An amount of at least the floor. */
  | { readonly kind: "exact"; readonly amount: bigint }
  /** Any amount, even one below the floor, to make the refusal of a low fee observable. */
  | { readonly kind: "unchecked"; readonly amount: bigint };

/** What every transaction of one builder shares. */
export interface IdBuilderOptions {
  /** A memo of at most 255 bytes. */
  readonly memo?: string;
  /** The fee; the floor by default. */
  readonly fee?: IdFeeChoice;
  /** The members that will sign; `[0]` by default. */
  readonly signers?: readonly number[];
  /** The version of the name lists in force; 1 by default. */
  readonly nameListVersion?: number;
  /**
   * Whether the asset release is in force: a transfer of another asset than ROOT is built only
   * then. `false` by default; {@link IdBuilder.withRelayMilestone} takes it from the relay.
   */
  readonly assets?: boolean;
}

/** A key with its proof of possession, made by {@link IdBuilder.prove}. */
export interface ProvenKey {
  /** The ML-DSA-65 public key, as hex. */
  readonly publicKey: Hex;
  /** The proof of possession (a signature), as hex. */
  readonly proof: Hex;
}

/**
 * The slot a key is proved for. `consensus` and `node` are a validator's keys: only the Node build
 * proves them, and a browser build refuses them with `InvalidArgument`.
 */
export type KeyRole = "account" | "second" | "consensus" | "node";

/** One recipient of a transfer. */
export interface IdRecipient {
  /** The address, with the chain's prefix. */
  readonly address: string;
  /** The amount in base units, above 0. */
  readonly amount: bigint;
}

/** One validator of a vote. */
export interface IdVoteEntry {
  /** The validator's name. */
  readonly validator: string;
  /** The share, 1 to 500 basis points. */
  readonly basisPoints: number;
}

/** A witness entry: one member's signature of the signing payload. */
export interface IdWitness {
  /** The member number. */
  readonly member: number;
  /** The signer's public key, carried exactly when the entry is member 0 of a transaction with nonce 1. */
  readonly publicKey?: Hex;
  /** The signature, as hex. */
  readonly signature: Hex;
}

/** One member's signature of a name authorization. */
export interface IdAuthorizationEntry {
  /** The member number. */
  readonly member: number;
  /** The signature, as hex. */
  readonly signature: Hex;
}

/** What a draft is. */
export interface IdDraftSummary {
  /** The transaction id, as hex, fixed before anyone signs. */
  readonly id: Hex;
  readonly kind: IdOperationKind;
  /** The fee in base units. */
  readonly fee: bigint;
  /** The least fee of this transaction. */
  readonly feeFloor: bigint;
  /** The length of the signed transaction in bytes. */
  readonly length: number;
  readonly signatureCount: number;
  /** The members the fee was worked out for. */
  readonly members: readonly number[];
  /** The message every member signs, as hex. */
  readonly signingPayload: Hex;
}

/** The fields of a transaction the decoder read. `operation` is `null` for the kinds without a summary. */
export type IdOperationSummary =
  /** A transfer; `asset` names the asset when it is not ROOT. */
  | { readonly asset?: string; readonly outputs: readonly IdRecipient[] }
  /** A burn; `asset` names the asset when it is not ROOT. */
  | { readonly asset?: string; readonly amount: bigint }
  | { readonly entries: readonly IdVoteEntry[] }
  | { readonly name: string }
  | { readonly name: string; readonly holder: string; readonly holderNonce: bigint; readonly expiry: number }
  | { readonly shareBasisPoints: number; readonly intervalDays: number; readonly payout: string }
  /** The other operations: the fields of {@link IdOperationDetail} without its `kind`. */
  | IdOperationFields
  | null;

/** The fields of each member of {@link IdOperationDetail}, without its `kind`. */
export type IdOperationFields = IdOperationDetail extends infer D
  ? D extends { readonly kind: string }
    ? Omit<D, "kind">
    : never
  : never;

/**
 * What signing a draft commits to, read back from its unsigned bytes: the same members as
 * {@link IdTransactionSummary} that no signature is needed for.
 */
export interface IdDraftPreview {
  readonly id: Hex;
  readonly kind: IdOperationKind;
  /** The sender's address with the prefix asked for. */
  readonly sender: string;
  readonly nonce: bigint;
  readonly fee: bigint;
  /** The least fee of this transaction. */
  readonly feeFloor: bigint;
  readonly memo: string;
  readonly operation: IdOperationSummary;
  /** The operation in plain values, with its `kind` to tell the shapes apart; `null` for a kind without one. */
  readonly detail: IdOperationDetail | null;
}

/** What a signed transaction is. */
export interface IdTransactionSummary {
  readonly id: Hex;
  readonly kind: IdOperationKind;
  /** The sender's address with the prefix asked for. */
  readonly sender: string;
  readonly nonce: bigint;
  readonly fee: bigint;
  readonly memo: string;
  /** The length in bytes. */
  readonly length: number;
  readonly signatureCount: number;
  readonly members: readonly number[];
  /** Whether the transaction carries the account's public key. */
  readonly carriedKey: boolean;
  readonly operation: IdOperationSummary;
  /** The operation in plain values, with its `kind` to tell the shapes apart; `null` for a kind without one. */
  readonly detail: IdOperationDetail | null;
}

/** A member and the key that signs for it. */
export type IdSigner = readonly [member: number, key: IdKey];

const LEGACY_OPERATIONS: ReadonlySet<string> = new Set(["transfer", "burn", "vote", "name-register", "name-claim", "share-declare"]);

/** The `operation` and the `detail` of a summary the module wrote for a transaction of `kind`. */
function operationOf(kind: string, operation: unknown): { operation: IdOperationSummary; detail: IdOperationDetail | null } {
  const detail = detailOfSummary(kind, operation);
  if (detail === null) {
    return { operation: null, detail };
  }
  if (LEGACY_OPERATIONS.has(kind)) {
    const fields = operation as Record<string, unknown>;
    if (detail.kind === "transfer") {
      return { operation: typeof fields["asset"] === "string" ? { asset: detail.asset, outputs: detail.outputs } : { outputs: detail.outputs }, detail };
    }
    if (detail.kind === "burn") {
      return { operation: typeof fields["asset"] === "string" ? { asset: detail.asset, amount: detail.amount } : { amount: detail.amount }, detail };
    }
  }
  const { kind: _kind, ...rest } = detail;
  return { operation: rest as IdOperationSummary, detail };
}

/** A transaction built and ready to sign. */
export class IdDraft {
  readonly #handle: IdDraftHandle;
  /** What the draft is. */
  readonly summary: IdDraftSummary;

  /** @internal */
  constructor(handle: IdDraftHandle) {
    this.#handle = handle;
    const summary = parse<Omit<IdDraftSummary, "fee" | "feeFloor"> & { fee: string; feeFloor: string }>(
      idCall(() => handle.summary()),
    );
    this.summary = Object.freeze({ ...summary, fee: BigInt(summary.fee), feeFloor: BigInt(summary.feeFloor) });
  }

  /** The transaction id, as hex, fixed before anyone signs. */
  get id(): Hex {
    return this.summary.id;
  }

  /** The message every member signs, as a new array. */
  get signingPayload(): Uint8Array {
    return idCall(() => this.#handle.signingPayload());
  }

  /** The unsigned transaction's bytes, whose hash is the transaction id. */
  get unsignedBytes(): Uint8Array {
    return idCall(() => this.#handle.unsignedBytes());
  }

  /**
   * For an `ASSET_CREATE`, the id the new asset gets (64 hex digits), known before anyone signs;
   * `undefined` for every other transaction.
   */
  get createdAsset(): string | undefined {
    return idCall(() => this.#handle.createdAsset());
  }

  /**
   * The ids of the locks the transaction opens (64 hex digits each): one per entry of a
   * `TIME_LOCK_TRANSFER`, in the order of its entries; the transaction's own id for an
   * `HTLC_LOCK`; none for every other transaction. A claim or a refund names these.
   */
  get escrowIds(): readonly string[] {
    return Object.freeze(parse<string[]>(idCall(() => this.#handle.escrowIds())));
  }

  /** The witness entry of `member`, made with `key`: each signer can make its own, offline and in any order. */
  witness(member: number, key: IdKey): IdWitness {
    const number = uint(member, U8, "a member");
    const handle = keyOf(key);
    return parse<IdWitness>(idCall(() => this.#handle.witness(number, handle)));
  }

  /**
   * What signing this draft commits to, read back from the unsigned bytes and written with the
   * prefix `hrp`. The first transaction of an account (nonce 1) is read back only with the key
   * that will sign (`key`); without it that preview is made from the builder's own fields.
   */
  preview(hrp: Hrp, key?: IdKey): IdDraftPreview {
    const preview = parse<
      Omit<IdDraftPreview, "nonce" | "fee" | "feeFloor" | "operation" | "detail"> & {
        nonce: string;
        fee: string;
        feeFloor: string;
        operation: unknown;
      }
    >(idCall(() => (key === undefined ? this.#handle.preview(hrp) : this.#handle.previewWithKey(hrp, keyOf(key)))));
    return Object.freeze({
      ...preview,
      nonce: BigInt(preview.nonce),
      fee: BigInt(preview.fee),
      feeFloor: BigInt(preview.feeFloor),
      ...operationOf(preview.kind, preview.operation),
    });
  }

  /** Puts the witness entries together with the draft; their members must be exactly the ones the fee was worked out for. */
  attach(witnesses: readonly IdWitness[]): IdTransaction {
    return new IdTransaction(idCall(() => this.#handle.attach(wire(witnesses))));
  }

  /** Signs with `signers`, (member, key) pairs, or with one key as member 0, and returns the transaction. */
  sign(signers: IdKey | readonly IdSigner[]): IdTransaction {
    const pairs: readonly IdSigner[] = signers instanceof IdKey ? [[0, signers]] : signers;
    return this.attach(pairs.map(([member, key]) => this.witness(member, key)));
  }
}

/** A signed transaction: one that Heartwood's decoder accepts. */
export class IdTransaction {
  readonly #handle: IdSignedHandle;
  /** The transaction id, as hex. */
  readonly id: Hex;

  /** @internal */
  constructor(handle: IdSignedHandle) {
    this.#handle = handle;
    this.id = idCall(() => handle.id());
  }

  /**
   * Reads signed bytes, their hex text, or a node transaction with matching `metadata.raw`.
   * Pass the whole view for history. A sealed row throws `SealedTransaction` before decoding.
   * Missing or mismatched signed bytes throw `InvalidHistoryBytes`. Heartwood's decoder
   * reports malformed bytes as `DecodeRefused` with its reason.
   *
   * Without `session` the bytes are read under the rules of the fresh genesis, which refuse every
   * operation of the asset group (a native asset, a time lock, a hash lock, a swap, an exit) as
   * `reserved_type`. With the session of a checked relay they are read under the rules of the
   * milestone the relay states, as the node reads them; throws `RelayNotChecked` until the
   * session accepted the relay's configuration.
   */
  static decode(bytes: Uint8Array | string | IdTransactionView, session?: IdSession): IdTransaction {
    if (typeof bytes === "object" && bytes !== null && !(bytes instanceof Uint8Array)) {
      const metadata = bytes.metadata;
      if (metadata?.witness_status === "sealed") {
        throw new SealedTransaction();
      }
      if (metadata?.kind !== "transaction" || typeof metadata.raw !== "string") {
        throw new InvalidHistoryBytes();
      }
      const signed = IdTransaction.decode(metadata.raw, session);
      if (signed.id !== bytes.transaction_identifier?.hash) {
        throw new InvalidHistoryBytes();
      }
      return signed;
    }
    const raw = bytesOf(bytes, "a transaction");
    if (session === undefined) {
      return new IdTransaction(idCall((module) => module.IdSigned.decode(raw)));
    }
    const handle = relaySessionHandle(session);
    if (handle === undefined) {
      throw new InvalidArgument("the session is not a session of this module");
    }
    return new IdTransaction(idCall((module) => module.IdSigned.decodeUnder(raw, handle)));
  }

  /** The wire bytes, as a new array. */
  get bytes(): Uint8Array {
    return idCall(() => this.#handle.bytes());
  }

  /** The wire bytes as lowercase hex. */
  get hex(): Hex {
    return idCall(() => this.#handle.toHex());
  }

  /** What the transaction is, with addresses written with the prefix `hrp`. */
  summary(hrp: Hrp): IdTransactionSummary {
    const summary = parse<
      Omit<IdTransactionSummary, "nonce" | "fee" | "operation" | "detail"> & { nonce: string; fee: string; operation: unknown }
    >(idCall(() => this.#handle.summary(hrp)));
    return Object.freeze({
      ...summary,
      nonce: BigInt(summary.nonce),
      fee: BigInt(summary.fee),
      ...operationOf(summary.kind, summary.operation),
    });
  }
}

/** A name authorization as the holder hands it to the claimant. */
export interface NameAuthorizationFields {
  readonly name: string;
  /** The holder's address. */
  readonly holder: string;
  /** The claimant's address. */
  readonly claimant: string;
  /** The holder's nonce, a decimal string. */
  readonly holderNonce: string;
  /** The height below which the authorization holds. */
  readonly expiry: number;
  /** The signature entries; at least one. */
  readonly entries: readonly IdAuthorizationEntry[];
}

/** What the holder reads before signing a name authorization. */
export interface NameAuthorizationPreview {
  readonly kind: "name-authorization";
  readonly name: string;
  readonly holder: string;
  readonly claimant: string;
  readonly holderNonce: string;
  readonly expiry: number;
}

/** The holder's signed permission for a name claim. */
export class NameAuthorization {
  readonly #handle: IdAuthorizationHandle;

  private constructor(handle: IdAuthorizationHandle) {
    this.#handle = handle;
  }

  /**
   * An authorization of `claimant` to claim `name` from `holder` (both address text), valid while
   * the holder's nonce is `holderNonce` and the height is below `expiry`, with no signature yet.
   * The chain must have a genesis hash.
   */
  static create(
    chain: IdChain,
    fields: {
      readonly name: string;
      readonly holder: string;
      readonly claimant: string;
      readonly holderNonce: bigint | string;
      readonly expiry: number;
    },
  ): NameAuthorization {
    const nonce = decimal(fields.holderNonce, "the holder's nonce");
    const expiry = uint(fields.expiry, U32, "the expiry height");
    return new NameAuthorization(
      idCall((module) => new module.IdAuthorization(chain.handle, fields.name, fields.holder, fields.claimant, nonce, expiry)),
    );
  }

  /** The message each signing member signs, as a new array. */
  get message(): Uint8Array {
    return idCall(() => this.#handle.message());
  }

  /** The entry of `member`, made with `key`. */
  entry(member: number, key: IdKey): IdAuthorizationEntry {
    const number = uint(member, U8, "a member");
    const handle = keyOf(key);
    return parse<IdAuthorizationEntry>(idCall(() => this.#handle.entry(number, handle)));
  }

  /** The authorization with the entries collected from the members in any order. */
  withEntries(entries: readonly IdAuthorizationEntry[]): NameAuthorization {
    return new NameAuthorization(idCall(() => this.#handle.withEntries(wire(entries))));
  }

  /** The authorization signed by `signers`, (member, key) pairs, or by one key as member 0. */
  sign(signers: IdKey | readonly IdSigner[]): NameAuthorization {
    const pairs: readonly IdSigner[] = signers instanceof IdKey ? [[0, signers]] : signers;
    return this.withEntries(pairs.map(([member, key]) => this.entry(member, key)));
  }

  /**
   * The authorization as the holder hands it to the claimant: the fields, with the addresses as
   * text of `chain`'s prefix, and the entries. {@link NameAuthorization.fromFields} reads it back.
   */
  toFields(chain: IdChain): NameAuthorizationFields {
    return parse<NameAuthorizationFields>(idCall(() => this.#handle.toJson(chain.handle)));
  }

  /** The authorization of the form {@link NameAuthorization.toFields} gives, on `chain`, with at least one entry; the node verifies the entries when the claim is applied. */
  static fromFields(chain: IdChain, fields: NameAuthorizationFields | string): NameAuthorization {
    const text = typeof fields === "string" ? fields : wire(fields);
    return new NameAuthorization(idCall((module) => module.IdAuthorization.fromJson(chain.handle, text)));
  }

  /** What the holder reads before signing, in the words of {@link NameAuthorization.toFields}; nothing of a signature is in it. */
  preview(chain: IdChain): NameAuthorizationPreview {
    return parse<NameAuthorizationPreview>(idCall(() => this.#handle.preview(chain.handle)));
  }

  /** The holder's address, as text of `chain`'s prefix. */
  holder(chain: IdChain): string {
    return idCall(() => this.#handle.holder(chain.handle));
  }

  /** The entries made so far. */
  get entries(): readonly IdAuthorizationEntry[] {
    return parse<IdAuthorizationEntry[]>(idCall(() => this.#handle.entries()));
  }

  /** Throws `BuildRefused` (`stale-authorization`, `authorization-expired`) unless the authorization still holds against the holder's nonce now and the next block's height. */
  checkCurrent(holderNonceNow: bigint | string, nextHeight: bigint | string): void {
    const nonce = decimal(holderNonceNow, "the holder's nonce");
    const height = decimal(nextHeight, "the next height");
    idCall(() => this.#handle.checkCurrent(nonce, height));
  }

  /** @internal */
  get handle(): IdAuthorizationHandle {
    return this.#handle;
  }
}

/** The builder of the transactions of one account at one nonce. */
export class IdBuilder {
  readonly #handle: IdBuilderHandle;

  private constructor(handle: IdBuilderHandle) {
    this.#handle = handle;
  }

  /**
   * A builder for a transaction of `sender` (address text) with `nonce` (the account's next nonce,
   * from 1) on `chain`, paying fees by `fees`.
   */
  static create(
    chain: IdChain,
    fees: FeeSchedule,
    sender: string,
    nonce: bigint | string,
    options: IdBuilderOptions = {},
  ): IdBuilder {
    const text = decimal(nonce, "the nonce");
    const settings = wire(options);
    return new IdBuilder(idCall((module) => new module.IdBuilder(chain.handle, fees.handle, sender, text, settings)));
  }

  /**
   * A builder for a transaction of the genesis block of `ceremony`: `sender` registers a
   * validator, a name or a multisig account. Every signature and proof is bound to the ceremony,
   * the fee is 0, and no other operation is admitted.
   */
  static forCeremony(
    ceremony: IdCeremony,
    sender: string,
    nonce: bigint | string,
    options: IdBuilderOptions = {},
  ): IdBuilder {
    const text = decimal(nonce, "the nonce");
    const settings = wire(options);
    return new IdBuilder(idCall((module) => module.IdBuilder.forCeremony(ceremony.handle, sender, text, settings)));
  }

  /** The proof of possession of `key` for the slot `role`, bound to this builder's sender, nonce and chain. A validator's roles (`consensus`, `node`) are proved in the Node build only. */
  prove(role: KeyRole, key: IdKey): ProvenKey {
    const handle = keyOf(key);
    return parse<ProvenKey>(idCall(() => this.#handle.prove(role, handle)));
  }

  private draft(make: (builder: IdBuilderHandle) => IdDraftHandle): IdDraft {
    return new IdDraft(idCall(() => make(this.#handle)));
  }

  /** `TRANSFER` of ROOT to 1 to 256 recipients, in the order given. */
  transfer(outputs: readonly IdRecipient[]): IdDraft {
    const text = wire(outputs);
    return this.draft((builder) => builder.transfer(text));
  }

  /**
   * `TRANSFER` of the asset `asset` (its id: 64 lowercase hex digits) to 1 to 256 recipients, each
   * amount in the asset's base units; the fee is in ROOT. Another asset than ROOT is built only
   * under the asset release (the option `assets`, or {@link IdBuilder.withRelayMilestone}); before
   * it the refusal is `BuildRefused` with the problem `asset_not_accepted`.
   */
  transferAsset(asset: string, outputs: readonly IdRecipient[]): IdDraft {
    const text = wire(outputs);
    return this.draft((builder) => builder.transferAsset(asset, text));
  }

  /**
   * The same builder with what the milestone of the relay's checked configuration says: the name
   * lists it sets and the asset release when it is on. Throws `RelayNotChecked` until `session`
   * accepted the relay's configuration.
   */
  withRelayMilestone(session: IdSession): IdBuilder {
    const handle = relaySessionHandle(session);
    if (handle === undefined) {
      throw new InvalidArgument("the session is not a session of this module");
    }
    return new IdBuilder(idCall(() => this.#handle.withRelayMilestone(handle)));
  }

  /** `BURN` of `amount` base units of ROOT. For a native asset, see {@link IdBuilder.burnAsset}. */
  burn(amount: bigint): IdDraft {
    const text = decimal(amount, "an amount");
    return this.draft((builder) => builder.burn(text));
  }

  /**
   * `BURN` of `amount` base units of `asset` (its id, 64 lowercase hex digits; `"ROOT"` is the ROOT
   * burn, the same as {@link IdBuilder.burn}): the units leave the supply for good. To take them to
   * another chain use {@link IdBuilder.assetExit}. The fee of a burn of a native asset is the
   * ordinary one, in ROOT; it needs the asset release ({@link IdBuilder.withRelayMilestone}). A burn
   * of ROOT under the network's minimum is refused (`BuildRefused`, problem `burn-below-minimum`)
   * once the builder knows the milestone.
   */
  burnAsset(asset: string, amount: bigint): IdDraft {
    if (asset === ROOT_ASSET) {
      return this.burn(amount);
    }
    const text = decimal(amount, "an amount");
    return this.draft((builder) => builder.burnAsset(asset, text));
  }

  /**
   * `VOTE`: the entries are put in the name order the wire requires. A vote names 20 to 53
   * validators with 1 to 500 basis points each, summing to 10,000; no entries withdraws the vote.
   */
  vote(entries: readonly IdVoteEntry[]): IdDraft {
    const text = wire(entries);
    return this.draft((builder) => builder.vote(text));
  }

  /** `SECOND_KEY_REGISTER` with a key proved for the role `second`. */
  secondKeyRegister(key: ProvenKey): IdDraft {
    const text = wire(key);
    return this.draft((builder) => builder.secondKeyRegister(text));
  }

  /** `KEY_ROTATE` of the `account` or the `second` key to a key proved for that role. */
  keyRotate(target: "account" | "second", key: ProvenKey): IdDraft {
    const text = wire(key);
    return this.draft((builder) => builder.keyRotate(target, text));
  }

  /** `MULTISIG_REGISTER`: the account becomes `threshold` of `members`, public keys whose order is the member numbering. */
  multisigRegister(threshold: number, members: readonly (Uint8Array | string)[]): IdDraft {
    const text = wire(members.map((member) => hexOf(member, "a member's public key")));
    const needed = uint(threshold, U8, "the threshold");
    return this.draft((builder) => builder.multisigRegister(needed, text));
  }

  /** `NAME_REGISTER` of `name`, judged by the name lists in force. */
  nameRegister(name: string): IdDraft {
    return this.draft((builder) => builder.nameRegister(name));
  }

  /**
   * `NAME_CLAIM`: the sender, a fresh account at nonce 1 signing with its one key, takes the name
   * `authorization` gives it. `holderNonceNow` and `nextHeight` come from the node: a stale or
   * expired authorization is refused.
   */
  nameClaim(authorization: NameAuthorization, holderNonceNow: bigint | string, nextHeight: bigint | string): IdDraft {
    const nonce = decimal(holderNonceNow, "the holder's nonce");
    const height = decimal(nextHeight, "the next height");
    return this.draft((builder) => builder.nameClaim(authorization.handle, nonce, height));
  }

  // ---- the asset group: native assets, their authority, the exit, locks and swaps -----------
  //
  // Each of these is built only under the milestone the relay states (IdBuilder.withRelayMilestone):
  // where the feature's switch is off the refusal is `BuildRefused` with the problem `not-in-force`,
  // as the node refuses the operation (`reserved_type`).

  /**
   * `ASSET_CREATE`: a new native asset whose authority is the sender. The whole supply is credited
   * at the creation, to the `distribution` and the rest to the sender. The id of the new asset is
   * {@link IdDraft.createdAsset}, known before anyone signs. The creation costs a surcharge the
   * fee floor includes.
   */
  assetCreate(spec: IdNewAsset): IdDraft {
    const decimals = uint(spec.decimals, U8, "the decimals");
    const text = wire({ ...spec, decimals });
    return this.draft((builder) => builder.assetCreate(text));
  }

  /**
   * `ASSET_METADATA_UPDATE`: the pointer to the hosted document of `asset`, which only its
   * authority may change; `null` removes the pointer.
   */
  assetMetadataUpdate(asset: string, metadata: IdAssetMetadata | null): IdDraft {
    const text = wire(metadata);
    return this.draft((builder) => builder.assetMetadataUpdate(asset, text));
  }

  /** `AUTHORITY_PROPOSE`: the sender, the authority of `asset`, offers the authority to `holder` (an address). */
  authorityPropose(asset: string, holder: string): IdDraft {
    return this.draft((builder) => builder.authorityPropose(asset, holder));
  }

  /** `AUTHORITY_ACCEPT`: the sender, the holder a proposal names, takes the authority of `asset`. */
  authorityAccept(asset: string): IdDraft {
    return this.draft((builder) => builder.authorityAccept(asset));
  }

  /** `AUTHORITY_CANCEL`: the authority of `asset` withdraws its pending proposal. */
  authorityCancel(asset: string): IdDraft {
    return this.draft((builder) => builder.authorityCancel(asset));
  }

  /** `AUTHORITY_RENOUNCE`: the authority of `asset` is given up for good; the asset can never be changed again. */
  authorityRenounce(asset: string): IdDraft {
    return this.draft((builder) => builder.authorityRenounce(asset));
  }

  /**
   * `ASSET_EXIT`: `amount` of `asset` leaves this chain. The builder's `memo` option names the
   * destination on the other chain; the chain never reads it, and an exit without one would lose
   * the units, so the Rust SDK refuses it (`BuildRefused`, problem `exit-needs-memo`; a memo of
   * blanks or of invisible characters is no memo). ROOT never exits (`root-cannot-exit`).
   */
  assetExit(asset: string, amount: bigint): IdDraft {
    const text = decimal(amount, "an amount");
    return this.draft((builder) => builder.assetExit(asset, text));
  }

  /**
   * `TIME_LOCK_TRANSFER`: 1 to 256 entries (the milestone's limit), each held in escrow for its
   * address until its slot. The ids of the locks, which the recipients claim with, are
   * {@link IdDraft.escrowIds}. The fee floor counts the surcharge once per entry.
   */
  timeLockTransfer(asset: string, entries: readonly IdTimeLockEntry[]): IdDraft {
    const text = wire(entries.map((entry) => ({ ...entry, unlockSlot: uint(entry.unlockSlot, U32, "an unlock slot") })));
    return this.draft((builder) => builder.timeLockTransfer(asset, text));
  }

  /** `TIME_LOCK_CLAIM`: 1 to 256 distinct ids of unlocked locks of `asset`; each entry is credited to its recipient, whoever sends the claim. */
  timeLockClaim(asset: string, lockIds: readonly string[]): IdDraft {
    const text = wire(lockIds);
    return this.draft((builder) => builder.timeLockClaim(asset, text));
  }

  /**
   * `HTLC_LOCK`: `terms.amount` of `asset` for `terms.recipient`, claimable with the secret whose
   * SHA-256 is `terms.hashLock` ({@link IdHtlc}) until `terms.expiryHeight`, and refundable to the
   * sender after it. The id of the lock is the transaction's own id ({@link IdDraft.escrowIds}).
   */
  htlcLock(asset: string, terms: IdHtlcLockTerms): IdDraft {
    const amount = decimal(terms.amount, "the amount");
    const expiry = uint(terms.expiryHeight, U32, "the expiry height");
    return this.draft((builder) => builder.htlcLock(asset, terms.recipient, amount, terms.hashLock, expiry));
  }

  /** `HTLC_CLAIM`: the recipient claims the lock `lockId` of `asset` with `secret` (64 hex digits), which the claim makes public. */
  htlcClaim(asset: string, lockId: string, secret: string): IdDraft {
    return this.draft((builder) => builder.htlcClaim(asset, lockId, secret));
  }

  /** `HTLC_REFUND`: the sender takes back the lock `lockId` of `asset` once its expiry is final. */
  htlcRefund(asset: string, lockId: string): IdDraft {
    return this.draft((builder) => builder.htlcRefund(asset, lockId));
  }

  /**
   * `SWAP`: the sender, the taker, carries the maker's signed offer: the two sides change hands in
   * one transaction. The maker cannot be the taker. The fee counts the offer's signatures too.
   */
  swap(offer: IdSignedOffer): IdDraft {
    const handle = offer.handle;
    return this.draft((builder) => builder.swap(handle));
  }

  /**
   * Whether every entry of a time-locked transfer is at least the network's minimum for an asset
   * with `decimals` decimals (the asset record's `currency.decimals`); `BuildRefused` with the
   * problem `time-lock-entry-below-minimum` otherwise. The node judges this against the asset's
   * record, so check before building. Nothing is checked until
   * {@link IdBuilder.withRelayMilestone} gave the builder the milestone's facts.
   */
  checkTimeLockMinimum(decimals: number, entries: readonly IdTimeLockEntry[]): void {
    const places = uint(decimals, U8, "the decimals");
    const text = wire(entries.map((entry) => ({ ...entry, unlockSlot: uint(entry.unlockSlot, U32, "an unlock slot") })));
    idCall(() => this.#handle.checkTimeLockMinimum(places, text));
  }

  /**
   * Whether a hash lock may expire at `expiryHeight` when the next block is at `nextHeight`: the
   * node refuses an expiry fewer than the milestone's `htlc.minLockBlocks` blocks away
   * (`BuildRefused`, problem `htlc-expiry-too-soon`). Nothing is checked until
   * {@link IdBuilder.withRelayMilestone} gave the builder the milestone's facts.
   */
  checkHtlcExpiry(nextHeight: bigint | string, expiryHeight: number): void {
    const height = decimal(nextHeight, "the next height");
    const expiry = uint(expiryHeight, U32, "the expiry height");
    idCall(() => this.#handle.checkHtlcExpiry(height, expiry));
  }
}

// The validator's own builders (`shareDeclare`, `validatorRegister`, `validatorUpdate`,
// `validatorResign`) are in the Node build only; in a browser build this installs nothing.
installValidatorBuilders(IdBuilder.prototype);

// ---- swap offers and hash locks --------------------------------------------------------------

/**
 * A swap offer: the maker's terms with no signature yet. The maker signs it ({@link IdOffer.sign},
 * or one witness entry at a time for a multisig maker) and hands the {@link IdSignedOffer}, as an
 * offer file, to a taker, who puts it into {@link IdBuilder.swap}.
 */
export class IdOffer {
  readonly #handle: IdOfferHandle;
  /** The offer's id, 64 hex digits. */
  readonly id: Hex;

  private constructor(handle: IdOfferHandle) {
    this.#handle = handle;
    this.id = idCall(() => handle.id());
  }

  /** An offer with the terms `terms`, on `chain`. See {@link IdOfferTerms.makerNonce} for the nonce to name. */
  static create(chain: IdChain, terms: IdOfferTerms): IdOffer {
    const text = wire({
      maker: terms.maker,
      give: terms.give,
      want: terms.want,
      expiryHeight: uint(terms.expiryHeight, U32, "the expiry height"),
      makerNonce: decimal(terms.makerNonce, "the maker's nonce"),
    });
    return new IdOffer(idCall((module) => new module.IdOffer(chain.handle, text)));
  }

  /** What signing the offer commits the maker to, written from the offer that is signed: show it before signing. */
  preview(): IdOfferPreview {
    const preview = parse<{
      kind: "offer";
      id: Hex;
      maker: string;
      give: { asset: string; amount: string };
      want: { asset: string; amount: string };
      expiryHeight: number;
      makerNonce: string;
    }>(idCall(() => this.#handle.preview()));
    return Object.freeze({
      kind: preview.kind,
      id: preview.id,
      maker: preview.maker,
      give: { asset: preview.give.asset, amount: BigInt(preview.give.amount) },
      want: { asset: preview.want.asset, amount: BigInt(preview.want.amount) },
      expiryHeight: preview.expiryHeight,
      makerNonce: BigInt(preview.makerNonce),
    });
  }

  /** The message every signing key of the maker signs, as a new array. */
  get signingPayload(): Uint8Array {
    return idCall(() => this.#handle.signingPayload());
  }

  /**
   * The witness entry of `member` made with `key`. `carryKey` is for a maker whose account has no
   * keys on the chain yet (it has only ever received): member 0's entry then carries the key.
   */
  witness(member: number, key: IdKey, carryKey = false): IdWitness {
    const number = uint(member, U8, "a member");
    const handle = keyOf(key);
    return parse<IdWitness>(idCall(() => this.#handle.witness(number, handle, carryKey)));
  }

  /** The offer with witness entries made by {@link IdOffer.witness}. */
  withWitness(witnesses: readonly IdWitness[]): IdSignedOffer {
    return new IdSignedOffer(idCall(() => this.#handle.withWitness(wire(witnesses))));
  }

  /** Signs with `signers`, (member, key) pairs, or with one key as member 0; every key the maker's account requires must sign. */
  sign(signers: IdKey | readonly IdSigner[], options: { readonly carryKey?: boolean } = {}): IdSignedOffer {
    const pairs: readonly IdSigner[] = signers instanceof IdKey ? [[0, signers]] : signers;
    return this.withWitness(pairs.map(([member, key]) => this.witness(member, key, options.carryKey === true && member === 0)));
  }
}

/** An offer with its maker's witness: what a taker puts into a swap. */
export class IdSignedOffer {
  readonly #handle: IdSignedOfferHandle;

  /** @internal */
  constructor(handle: IdSignedOfferHandle) {
    this.#handle = handle;
  }

  /** Reads the offer file ({@link IdSignedOffer.toFile}) made for `chain`, with the specification's refusal codes (`BuildRefused`, problem `offer-file:<code>` with the code in `details.code`). The signatures are not checked in this module (like every signature, it never verifies one): the node judges them when the swap is submitted, and a wrong one is refused there with `witness_members` or `bad_signature` before anything moves. The maker's nonce and the offer's expiry are the node's to judge too: read them from {@link IdSignedOffer.summary} and check the expiry before building the swap ({@link checkOfferExpiry}). */
  static fromFile(chain: IdChain, file: string | object): IdSignedOffer {
    const text = object(file, "the offer file");
    return new IdSignedOffer(idCall((module) => module.IdSignedOffer.fromFile(chain.handle, text)));
  }

  /** Reads the offer part of a swap's body (the maker's terms and witness) strictly. */
  static fromBytes(chain: IdChain, bytes: Uint8Array | string): IdSignedOffer {
    const raw = bytesOf(bytes, "an offer");
    return new IdSignedOffer(idCall((module) => module.IdSignedOffer.fromBytes(chain.handle, raw)));
  }

  /** The offer file, the portable JSON text a maker hands to a taker (keys sorted, no spaces). */
  toFile(): string {
    return idCall(() => this.#handle.toFile());
  }

  /** The offer part of a swap's body, as a new array. */
  toBytes(): Uint8Array {
    return idCall(() => this.#handle.toBytes());
  }

  /** What the offer says: the terms, its id and the members that signed. */
  summary(): IdOfferSummary {
    const summary = parse<{
      id: Hex;
      maker: string;
      give: { asset: string; amount: string };
      want: { asset: string; amount: string };
      expiryHeight: number;
      makerNonce: string;
      signers: number[];
      carriedKey: boolean;
    }>(idCall(() => this.#handle.summary()));
    return Object.freeze({
      id: summary.id,
      maker: summary.maker,
      give: { asset: summary.give.asset, amount: BigInt(summary.give.amount) },
      want: { asset: summary.want.asset, amount: BigInt(summary.want.amount) },
      expiryHeight: summary.expiryHeight,
      makerNonce: BigInt(summary.makerNonce),
      signers: Object.freeze(summary.signers),
      carriedKey: summary.carriedKey,
    });
  }

  /** @internal */
  get handle(): IdSignedOfferHandle {
    return this.#handle;
  }
}

/**
 * Whether a swap's offer is still open when the next block is at `nextHeight`: the node takes a
 * swap only below the offer's `expiryHeight` (`BuildRefused`, problem `offer-expired`).
 */
export function checkOfferExpiry(nextHeight: bigint | string, expiryHeight: number): void {
  const height = decimal(nextHeight, "the next height");
  const expiry = uint(expiryHeight, U32, "the expiry height");
  idCall((module) => module.idCheckOfferExpiry(height, expiry));
}

/** The secret and the hash lock of a hash time-locked transfer. */
export const IdHtlc = {
  /** A new random secret, 64 hex digits. Keep it private until the claim, which makes it public. */
  newSecret(): string {
    return idCall((module) => module.idHtlcSecretNew());
  },
  /** The hash lock of `secret` (64 hex digits): its plain SHA-256, 64 hex digits. */
  hashLock(secret: string): string {
    return idCall((module) => module.idHtlcHashLock(secret));
  },
};

// ---- the node API (version 2) ---------------------------------------------------------------

/** The pin a checked relay was found to serve. */
export interface IdPin {
  readonly chainId: string | null;
  readonly genesisHash: Hex | null;
  readonly network: string;
  readonly hrp: Hrp;
}

/** The pages of listing calls. */
export interface IdPage {
  readonly offset?: number;
  readonly limit?: number;
}

/** A block named by its height, its hash or both. */
export interface IdBlockQuery {
  readonly index?: number | bigint;
  readonly hash?: Hex;
}

/** A block identifier as the node writes it. */
export interface BlockIdentifier {
  readonly index: number;
  readonly hash: Hex;
}

/** The relay's current round roster. Seat order is independent of vote rank. */
export interface IdRoundValidators extends IdAnswer {
  readonly block_identifier: BlockIdentifier;
  readonly timestamp: number;
  readonly round: number;
  readonly first_height: number;
  readonly seats: number;
  readonly validators: readonly {
    readonly rank: number;
    readonly name: string;
    readonly address: string;
    readonly forging_position: number;
    readonly blocks_produced: number;
  }[];
}

/** The arguments and the answer of each operation of {@link IdSession.prepare}. */
export interface IdOperations {
  networkStatus: { args: Record<string, never>; answer: IdStatusAnswer };
  networkOptions: { args: Record<string, never>; answer: IdNetworkOptions };
  networkConfiguration: { args: Record<string, never>; answer: IdConfiguration };
  networkFees: {
    args: {
      estimates?: readonly {
        operation: IdOperationKind | string;
        size: number;
        signatures: number;
        /** The entries of a `TIME_LOCK_TRANSFER`, whose surcharge is paid once for each; where the asset release is in force. */
        units?: number;
      }[];
    };
    answer: IdFeesAnswer;
  };
  block: { args: { block?: IdBlockQuery; includeRaw?: boolean; historyVersion?: 1 }; answer: IdBlockAnswer };
  blockTransaction: {
    args: { block: { index: number | bigint; hash: Hex }; transaction: Hex; includeRaw?: boolean; historyVersion?: 1 };
    answer: IdTransactionAnswer;
  };
  mempool: { args: { page?: IdPage }; answer: IdMempoolPage };
  mempoolTransaction: { args: { transaction: Hex; includeRaw?: boolean; historyVersion?: 1 }; answer: IdTransactionAnswer };
  accountBalance: {
    args: { address: string; block?: IdBlockQuery; currencies?: readonly string[] };
    answer: IdAccountBalance;
  };
  accountAllBalances: {
    args: { address: string; block?: IdBlockQuery; currencies?: readonly string[] };
    answer: IdAccountAllBalances;
  };
  accountDetails: { args: { address: string; includeKeys?: boolean }; answer: IdAccountDetails };
  submit: { args: { transactions: readonly Hex[] }; answer: IdSubmitAnswer };
  validatorList: {
    args: { statuses?: readonly string[]; page?: IdPage; includeKeys?: boolean };
    answer: IdAnswer;
  };
  validator: { args: { name?: string; address?: string; includeKeys?: boolean }; answer: IdAnswer };
  validatorVoters: { args: { name?: string; address?: string; page?: IdPage }; answer: IdValidatorVoters };
  roundValidators: { args: { round?: number | bigint }; answer: IdRoundValidators };
  name: { args: { name: string }; answer: IdNameAnswer };
  /** The assets, in the order of their ids; `creator` (an address) and `symbol` filter where the asset release is in force. */
  assetList: { args: { page?: IdPage; creator?: string; symbol?: string }; answer: IdAssetList };
  /** One asset (`ROOT` or 64 hex digits). */
  asset: { args: { assetId: string }; answer: IdAssetAnswer };
  /** What left the chain through `ASSET_EXIT`, with the memo that names the destination. */
  assetExits: { args: { assetId: string; page?: IdPage }; answer: IdAssetExits };
  /** One lock: a time-lock entry (by its escrow id) or a hash lock (by the id of the transaction that opened it), open or closed. */
  lock: { args: { lockId: string }; answer: IdLockAnswer };
  /** The open locks of an account, as sender, as recipient, or both; with `claimableNow` for the ones it can claim. */
  accountLocks: {
    args: { address: string; role?: IdLockRole; kind?: IdLockKind; page?: IdPage };
    answer: IdAccountLocks;
  };
  /** The relay's finality routes: the indexer answers them `not_supported`. See `id-finality.ts`. */
  finalityStatus: { args: Record<string, never>; answer: IdFinalityStatus };
  finalityStall: { args: Record<string, never>; answer: IdFinalityStall };
  finalityValidator: { args: IdValidatorSelector; answer: IdFinalityValidator };
  finalityElection: { args: { page?: IdPage }; answer: IdFinalityElection };
  finalityConfiguration: { args: Record<string, never>; answer: IdFinalityConfiguration };
}

/** The currency of an asset: its symbol, decimals and id. */
export interface IdCurrency {
  readonly symbol: string;
  readonly decimals: number;
  readonly metadata: { readonly asset_id: Hex };
}

/** An asset as the node shows it. The members after `supply` and `root` are there where the asset release is in force. */
export interface IdAsset {
  readonly currency: IdCurrency;
  /** Units issued, burned, taken out of the chain by exits, and hosted (`issued - burned - migrated_out`), decimal strings. */
  readonly counters: {
    readonly issued: string;
    readonly burned: string;
    readonly migrated_out: string;
    readonly hosted: string;
  };
  readonly supply: string;
  /** ROOT only: the informational subtotals of its supply. */
  readonly root?: Readonly<Record<string, string>>;
  readonly name?: string;
  /** `fixed` for a native asset, `protocol` for ROOT. */
  readonly supply_policy?: "fixed" | "protocol";
  /** The pointer to the asset's hosted document, or `null`. */
  readonly metadata?: { readonly uri: string; readonly content_hash: Hex } | null;
  /** Who can change the asset: `{ asset: { holder, pending } }`, `renounced` or `protocol`. */
  readonly authorities?: { readonly asset: { readonly holder: string; readonly pending: string | null } | "renounced" | "protocol" } | string;
  /** The units in open locks, a decimal string. */
  readonly locked?: string;
  /** The transaction that created the asset; absent for ROOT. */
  readonly created?: {
    readonly transaction_identifier: { readonly hash: Hex };
    readonly height: number;
    readonly creator: string;
  };
}

/** The answer of `/asset`. */
export interface IdAssetAnswer extends IdAnswerStamp {
  readonly asset: IdAsset;
}

/** The answer of `/asset/list`. */
export interface IdAssetList extends IdAnswerStamp {
  readonly assets: readonly IdAsset[];
  readonly total_count: number;
  readonly next_offset?: number;
}

/** The answer of `/asset/exits`. */
export interface IdAssetExits extends IdAnswerStamp {
  readonly asset_id: Hex;
  /** The units that left the chain, a decimal string. */
  readonly migrated_out: string;
  readonly exits: readonly {
    readonly transaction_identifier: { readonly hash: Hex };
    readonly height: number;
    readonly sender: string;
    readonly amount: string;
    /** The memo that names the destination; the chain does not check it. */
    readonly memo: { readonly text: string; readonly hex: Hex };
  }[];
  readonly total_count: number;
  readonly next_offset?: number;
  readonly note: string;
}

/** What a lock is: a time lock or a hash lock. */
export type IdLockKind = "time-lock" | "htlc";
/** The role of an account in a lock. */
export type IdLockRole = "sender" | "recipient";

/** A lock as the node shows it. */
export interface IdLock {
  readonly lock_id: Hex;
  readonly kind: IdLockKind;
  readonly currency: IdCurrency;
  readonly amount: string;
  readonly sender: string;
  readonly recipient: string;
  readonly state: "open" | "claimed" | "refunded";
  readonly created: { readonly transaction_identifier: { readonly hash: Hex }; readonly height: number };
  /** The claim or refund that closed the lock, or `null` while it is open. */
  readonly closed: { readonly transaction_identifier: { readonly hash: Hex }; readonly height: number } | null;
  /** The secret a claim of a hash lock made public; `null` otherwise. */
  readonly secret: Hex | null;
  /** Time locks only: the slot, and the seconds after the network's epoch it stands for. */
  readonly unlock_slot?: number;
  readonly unlock_time?: number;
  /** Hash locks only. */
  readonly hash_lock?: Hex;
  readonly expiry_height?: number;
  /** Whether the finalized height has reached the expiry (always `false` where finality is not enforced). */
  readonly expiry_final?: boolean;
  /** The recipient's safe deadline: claim before this height. */
  readonly safe_claim_until_height?: number;
}

/** The answer of `/lock`. */
export interface IdLockAnswer extends IdAnswerStamp {
  readonly lock: IdLock;
}

/** The answer of `/account/locks`: the open locks of an account. */
export interface IdAccountLocks extends IdAnswerStamp {
  readonly locks: readonly {
    readonly lock_id: Hex;
    readonly kind: IdLockKind;
    /** The account's role in this lock; a lock the account holds in both roles appears once for each. */
    readonly role: IdLockRole;
    readonly currency: IdCurrency;
    readonly amount: string;
    readonly sender: string;
    readonly recipient: string;
    /** Whether a claim sent now would succeed (a time lock is unlocked; a hash lock is before its expiry). */
    readonly claimable_now: boolean;
  }[];
  readonly total_count: number;
  readonly next_offset?: number;
}

/** The answer of `/network/configuration`. */
export interface IdConfiguration {
  readonly chain_id: number;
  readonly network: string;
  readonly hrp: Hrp;
  readonly epoch: string;
  readonly epoch_unix: number;
  readonly genesis_hash: Hex;
  readonly ceremony_id: Hex;
  readonly token: { readonly symbol: string; readonly decimals: number };
  readonly crypto: Readonly<Record<string, unknown>>;
  readonly milestones: readonly { readonly height: number; readonly fingerprint: Hex }[];
  readonly next_milestone?: { readonly height: number } | null;
  /** The milestone in force at the tip, by the specification's key names. */
  readonly milestone: Readonly<Record<string, unknown>>;
}

/** The answer of `/network/fees`: the values that judge the next block. */
export interface IdFeesAnswer {
  readonly block_identifier: BlockIdentifier;
  readonly timestamp: number;
  readonly fees: {
    readonly min_fee: string;
    readonly witness_allowance: Readonly<Record<string, number>>;
    readonly fee_basis_points: number;
    readonly burn_minimum: string;
    readonly add_on_bytes: Readonly<Record<string, number>>;
  };
  readonly estimates?: readonly {
    readonly operation: string;
    readonly size: number;
    readonly signatures: number;
    readonly fee_units: number;
    readonly fee: string;
  }[];
}

/** The asset and decimal base-unit value of a balance. */
export interface IdBalanceAmount {
  readonly value: string;
  readonly currency: {
    readonly symbol: string;
    readonly decimals: number;
    readonly metadata: { readonly asset_id: Hex };
  };
}

/** The block and time at which a record was read. */
export interface IdAnswerStamp {
  readonly block_identifier: BlockIdentifier;
  readonly timestamp: number;
}

/** The answer of `/account/balance`. */
export interface IdAccountBalance extends IdAnswerStamp {
  readonly balances: readonly IdBalanceAmount[];
  readonly metadata: { readonly nonce: string; readonly exists: boolean };
}

/** The answer of `/account/all-balances`. */
export interface IdAccountAllBalances extends IdAnswerStamp {
  readonly account_balances: readonly {
    readonly balances: readonly IdBalanceAmount[];
    readonly balance_type: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }[];
}

/** The answer of `/mempool`. */
export interface IdMempoolPage {
  readonly transaction_identifiers: readonly { readonly hash: Hex }[];
  readonly total_count: number;
  readonly next_offset?: number;
}

/** The answer of `/validator/voters`. */
export interface IdValidatorVoters extends IdAnswerStamp {
  readonly voters: readonly {
    readonly address: string;
    readonly balance: string;
    readonly basis_points: number;
    readonly weight: string;
    readonly counts: boolean;
  }[];
  readonly total_count: number;
  readonly next_offset?: number;
}

/** The answer of `/name`. */
export interface IdNameAnswer extends IdAnswerStamp {
  readonly name: {
    readonly name: string;
    readonly holder: string;
    readonly registration_height: number;
    readonly transfer_count: number;
    readonly last_claim_height: number;
    readonly validator: boolean;
  };
}

/** The answer of `/account/details`. */
export interface IdAccountDetails extends IdAnswerStamp {
  readonly address: string;
  readonly exists: boolean;
  readonly nonce: string;
  readonly mempool_nonce: string;
  readonly authentication: {
    readonly state: "none" | "key" | "key_and_second" | "multisig";
    readonly key_id?: Hex;
    readonly key?: Hex;
    readonly second_key_id?: Hex;
    readonly second_key?: Hex;
    readonly threshold?: number;
    readonly members?: readonly { readonly member: number; readonly key_id: Hex; readonly public_key?: Hex }[];
  };
  readonly name?: string;
  readonly vote?: readonly { readonly validator: string; readonly basis_points: number }[];
  readonly validator?: { readonly name: string; readonly status: string };
  readonly ever_validator: boolean;
}

/** The answer of `/transaction/submit`. */
export interface IdSubmitAnswer {
  readonly accepted: readonly { readonly hash: Hex }[];
  readonly broadcast: readonly { readonly hash: Hex }[];
  readonly excess: readonly { readonly transaction_identifier: { readonly hash: Hex }; readonly reason: string }[];
  readonly invalid: readonly {
    readonly index: number;
    readonly transaction_identifier: { readonly hash: Hex };
    readonly error: {
      readonly code: number;
      readonly message: string;
      readonly retriable: boolean;
      readonly details?: Readonly<Record<string, unknown>>;
    };
  }[];
}

/**
 * The state of one relay: held to the profile's chain, and checked once its configuration was
 * read. Until then the one call that can be prepared is the configuration; any other is refused
 * with `RelayNotChecked`, so an unchecked relay can only be asked for its configuration.
 */
export class IdSession {
  readonly #handle: IdSessionHandle;

  /**
   * A session for a relay of the network `network` (from {@link IdCall.networkList}), held to the
   * chain id and genesis hash the profile of `source` pins, whichever it has: a profile with
   * neither pins by the first relay it checks.
   */
  constructor(source: ProfileSource, network: string) {
    const profile = idProfileHandle(source);
    this.#handle = idCall((module) => new module.IdSession(profile, network));
    registerRelaySession(this, this.#handle);
  }

  /** Whether the relay's configuration was read and checked. */
  get checked(): boolean {
    return this.#handle.checked;
  }

  /** The configuration request. */
  configuration(): IdCall<IdConfiguration> {
    return new IdCall(idCall(() => this.#handle.configuration()));
  }

  /** Reads the answer to {@link IdSession.configuration}; a relay of another chain is refused with `WrongChain`. */
  acceptConfiguration(response: IdResponse): IdConfiguration {
    const body = bodyBytes(response.body);
    const status = uint(response.status, U16, "the status");
    return parse<IdConfiguration>(idCall(() => this.#handle.acceptConfiguration(status, pairsJson(response.headers), body)));
  }

  /** The chain the relay was found to serve, once it is checked. */
  get pin(): IdPin | undefined {
    const text = idCall(() => this.#handle.pin());
    return text === undefined ? undefined : parse<IdPin>(text);
  }

  /** The fee floor the checked configuration states (the tip's; the next block's comes from `networkFees`). */
  feeSchedule(): FeeSchedule {
    const handle = idCall(() => this.#handle.feeSchedule());
    return FeeSchedule.fromValues(idCall(() => handle.toJson()));
  }

  /** What the milestone the checked configuration states says besides the fee floor; throws `RelayNotChecked` until the configuration was accepted. */
  milestoneFacts(): MilestoneFacts {
    return parse<MilestoneFacts>(idCall(() => this.#handle.milestoneFacts()));
  }

  /** Prepares `operation` with its arguments; refused with `RelayNotChecked` until the configuration was accepted. */
  prepare<K extends keyof IdOperations>(operation: K, args?: IdOperations[K]["args"]): IdCall<IdOperations[K]["answer"]> {
    const text = wire(args ?? {});
    return prepareIdCall(this, operation, () => this.#handle.prepare(operation, text));
  }
}

/** What the milestone in force says besides the fee floor. */
export interface MilestoneFacts {
  /** Whether the asset release is on: a transfer of another asset than ROOT is read by the node only then. */
  readonly assets: boolean;
  /** The version of the name lists, or `null` when the milestone sets none. */
  readonly nameListVersion: number | null;
  /** The four switches of the asset release: native assets (with their authority and the exit), time locks, hash locks and swaps. */
  readonly seedbed: {
    readonly assets: boolean;
    readonly timeLocks: boolean;
    readonly htlc: boolean;
    readonly swaps: boolean;
  };
  /** The bounds of a time-locked transfer, or `null` where the milestone sets none: the most entries, and the last unlock slot. */
  readonly timeLocks: { readonly maxEntries: number; readonly lastSlot: number } | null;
  /** The least amount of one time-locked entry in whole units of the asset, a decimal string, or `null`. */
  readonly timeLockMinEntryWholeUnits: string | null;
  /** The fewest blocks between the next block and a hash lock's expiry, or `null`. */
  readonly htlcMinLockBlocks: number | null;
}

/** The nonce and fee floor of an account's next transaction. */
export interface SigningFacts {
  /** The next nonce: the highest of the node's and the account's pending transactions, plus one. */
  readonly nonce: bigint;
  /** The account's confirmed nonce, the one a swap offer names as `makerNonce` (the next nonce is the wrong one for an offer). */
  readonly confirmedNonce: bigint;
  /** Whether the transaction carries the account key (the account's first). */
  readonly carriesKey: boolean;
  /** The fee floor of the transaction: of its kind alone when no {@link FeeFloorDetail} was given. */
  readonly feeFloor: bigint;
}

/**
 * The nonce, whether the transaction carries the account key, and the fee floor of an account's
 * next transaction of `kind` that is `length` bytes long with `signatures` signatures.
 * `details` is the `accountDetails` answer, `pending` the account's transactions read with
 * `mempoolTransaction`, and `fees` the schedule to sign against. `detail` is as for
 * {@link FeeSchedule.floor}: without it the floor of a burn of another asset than ROOT and of a
 * time-locked transfer of several entries is too low.
 */
export function signingFacts(
  details: IdAccountDetails | string,
  pending: readonly object[] | string,
  fees: FeeSchedule,
  kind: IdOperationKind,
  length: number,
  signatures: number,
  detail?: FeeFloorDetail,
): SigningFacts {
  const bytes = uint(length, U32, "the length");
  const count = uint(signatures, U32, "the number of signatures");
  const floorFacts = floorDetailWire(detail);
  const facts = parse<{ nonce: string; confirmedNonce: string; carriesKey: boolean; feeFloor: string }>(
    idCall((module) =>
      module.idSigningFacts(object(details, "the details"), typeof pending === "string" ? pending : wire(pending), fees.handle, kind, bytes, count, floorFacts),
    ),
  );
  return { nonce: BigInt(facts.nonce), confirmedNonce: BigInt(facts.confirmedNonce), carriesKey: facts.carriesKey, feeFloor: BigInt(facts.feeFloor) };
}

/** Options of {@link IdRelay.connect}. */
export interface IdRelayOptions extends Pick<ConnectOptions, "headers" | "rateLimit" | "timeoutMs" | "transport"> {
  /** The network to ask for when the relay serves several; otherwise the relay's only one. */
  readonly network?: string;
}

/**
 * A relay of the node API (version 2), reached through a transport (`fetch` unless another is
 * given). It keeps to the node's request allowance, refuses redirects, reads at most 8 MiB of an
 * answer, and honours a rate limit once: an HTTP 429 is waited out (the node's `Retry-After`, else
 * 2 seconds, never more than a minute) and the request sent again; a second 429, or a wait over a
 * minute, is the typed `RateLimited` error.
 */
export class IdRelay {
  readonly #relays: Relays;
  readonly #url: string;
  readonly #session: IdSession;
  /** The relay's configuration, as accepted. */
  readonly configuration: IdConfiguration;

  readonly #source: ProfileSource;

  private constructor(relays: Relays, url: string, session: IdSession, configuration: IdConfiguration, source: ProfileSource) {
    this.#relays = relays;
    this.#url = url;
    this.#session = session;
    this.configuration = configuration;
    this.#source = source;
  }

  /**
   * Asks the relay at `url` (with its API base path) for its network, then for its configuration,
   * and checks the chain against the profile of `source`: a relay of another chain is refused with
   * `WrongChain` before anything else of it is returned.
   */
  static async connect(source: ProfileSource, url: string, options: IdRelayOptions = {}): Promise<IdRelay> {
    const settings = connectSettings(options);
    const transport = options.transport ?? defaultTransport("IdRelay.connect");
    const relays = new Relays([url], transport, settings.headers, settings.rateLimit, settings.timeoutMs, 1, idCall);
    const relay = relays.relays[0] ?? url;
    const send = <T>(prepared: IdCall<T>): Promise<T> =>
      relays.sendTo(relay, prepared.request as RequestJson, (answer: Answer) =>
        prepared.decode(responseOf(answer)),
      );
    let network = options.network;
    if (network === undefined) {
      const listed = (await send(IdCall.networkList())).network_identifiers;
      if (listed.length !== 1 || listed[0] === undefined) {
        throw new InvalidArgument("the relay serves several networks: name the one to use with the network option");
      }
      network = listed[0].network;
    }
    const session = new IdSession(source, network);
    const prepared = session.configuration();
    const configuration = await relays.sendTo(relay, prepared.request as RequestJson, (answer: Answer) =>
      session.acceptConfiguration(responseOf(answer)),
    );
    return new IdRelay(relays, relay, session, configuration, source);
  }

  /** The session, for its pin and its fee schedule. */
  get session(): IdSession {
    return this.#session;
  }

  /** Sends a prepared call. A missing history version can refresh options and retry the read once. */
  send<T>(prepared: IdCall<T>): Promise<T> {
    return sendIdCall(this.#relays, this.#url, this.#session, prepared);
  }

  /** Prepares `operation` on the session and sends it. */
  request<K extends keyof IdOperations>(operation: K, args?: IdOperations[K]["args"]): Promise<IdOperations[K]["answer"]> {
    return this.send(this.#session.prepare(operation, args));
  }

  /**
   * Sends a request a session prepared and returns the response as it came, undecoded: for a
   * caller that reads it itself (the wait for finality hands it to its state machine, which decides
   * what an error of the node ends). The relay's allowance, redirect and size rules apply as for
   * {@link IdRelay.send}; an HTTP 429 and an error status come back as responses, not as errors.
   */
  exchange(request: IdRequest): Promise<IdResponse> {
    return this.#relays.sendTo(this.#url, request, responseOf);
  }

  /**
   * The figures of the node's finality tally at the tip, in the shadow mode and in the enforced
   * mode. On a network whose rules are enforced, the block and transaction views carry
   * `finalized` and the status carries `finalized_height`.
   */
  finalityStatus(): Promise<IdFinalityStatus> {
    return this.request("finalityStatus");
  }

  /**
   * The level of the stall rule (`ok`, `stalled`, `paused`) at the tip: the chain's own state,
   * which a client shows apart from the state of its connection to the relay. On a network that
   * does not enforce finality the answer is `enforced: false` and is not an error.
   */
  finalityStall(): Promise<IdFinalityStall> {
    return this.request("finalityStall");
  }

  /** Whether a validator holds a seat in the round of the tip, its ranks, its jail and its pending change. `NotFound`-type refusals are the node's (`validator_not_found`). */
  finalityValidator(validator: IdValidatorSelector): Promise<IdFinalityValidator> {
    return this.request("finalityValidator", validator);
  }

  /** One page of the election check's ranking of the tip's round (the first page without `page`). See {@link IdFinalityElection} for reading several pages. */
  finalityElection(page?: IdPage): Promise<IdFinalityElection> {
    return this.request("finalityElection", page === undefined ? {} : { page });
  }

  /** Whether the milestone values enforce finality and, if they do, the values in force. */
  finalityConfiguration(): Promise<IdFinalityConfiguration> {
    return this.request("finalityConfiguration");
  }

  /**
   * The capabilities of the network as this relay shows them: the profile's, with `assets`,
   * `migration-exit`, `time-locks`, `htlc` and `swaps` on exactly when the milestone of the relay's
   * configuration switches each on, and `finality` on exactly when
   * {@link IdRelay.finalityConfiguration} says the milestone values enforce finality.
   * It is off in the shadow mode and on a network that does not lift the finality fields, and it
   * is never assumed from anything else. Read from the relay's own answer for now; the answer of a
   * relay can only hide the capability or show `finalized`, which a client believes the relay about
   * in any case.
   */
  async capabilities(): Promise<Capabilities> {
    const finality = wire(await this.finalityConfiguration());
    const milestone = wire(this.configuration);
    const profile = idProfileHandle(this.#source);
    const names = idCall((module) =>
      module.idProfileWithFinality(module.idProfileWithMilestone(profile, milestone), finality).capabilities(),
    ) as Capability[];
    const list = Object.freeze([...names]);
    const set: ReadonlySet<string> = new Set(list);
    return Object.freeze({ has: (capability: Capability) => set.has(capability), list: () => list });
  }

  /**
   * Waits until the transaction `transaction` is final, asking the relay and sleeping between two
   * requests. It resolves with the block the transaction is final in, or with the reason the wait
   * ended without that: the network does not enforce finality (`notEnforced`, never read as
   * "not final yet"), the block is unknown (`blockUnknown`) or the time ran out (`timeout`). An
   * error that repeating the request does not mend is thrown with its code; a transport failure is
   * thrown as it is. See {@link IdWaitFinalOptions} and {@link IdFinalityWait}.
   */
  waitFinal(transaction: Hex, options?: IdWaitFinalOptions): Promise<IdWaitFinalResult> {
    return waitFinal(this, transaction, options);
  }
}
