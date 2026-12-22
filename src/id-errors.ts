/**
 * The errors of the IceRoot chain's own formats, exported by `@iceroot-network/sdk/id`. Each is an
 * `IceRootError` with the Rust SDK's stable code and details. The codes the other modules share
 * (`InvalidAddress`, `InvalidAmount`, `InvalidName`, `InvalidFee`, `FeeUnavailable`, `InvalidPath`,
 * `SigningFailed`, `RateLimited`, `BadResponse`, `InvalidRequest`, `KeyReleased` ...) keep their
 * classes from the package root.
 *
 * @module
 */

import { IceRootError, type ErrorDetails } from "./errors.js";

/** A seed is not 32 bytes. `details.actual` is the length it had. */
export class InvalidSeed extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("InvalidSeed", message, details);
  }
}

/** A key could not be derived from the phrase at the path. */
export class DerivationFailed extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("DerivationFailed", message, details);
  }
}

/** An asset id was refused. `details.reason` says why. */
export class InvalidAsset extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("InvalidAsset", message, details);
  }
}

/** A network description was refused. `details.reason` names the problem and `details.detail` says more. */
export class InvalidNetwork extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("InvalidNetwork", message, details);
  }
}

/**
 * A network, a relay or an answer is not the profile's chain. `details.problem` names the
 * mismatch (`prefix`, `coin-type`, `chain-id`, `genesis-hash`, ...), with `expected` and `actual`
 * where there are both.
 */
export class ChainMismatch extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("ChainMismatch", message, details);
  }
}

/** A fee below the floor of its transaction. `details.floor` and `details.fee` are decimal strings of base units. */
export class FeeBelowFloor extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("FeeBelowFloor", message, details);
  }
}

/** The name of a refusal of a builder, `details.problem` of a {@link BuildRefused}: the Rust SDK's stable name for each rule. */
export type BuildRefusalProblem =
  | "nonce-zero"
  | "nonce-exhausted"
  | "signers"
  | "witness-members"
  | "missing-signers"
  | "not-in-genesis"
  | "genesis-fee"
  | "claim-not-first"
  | "claimant-mismatch"
  | "foreign-authorization"
  | "self-claim"
  | "no-authorization"
  | "authorization-members"
  | "stale-authorization"
  | "authorization-expired"
  | "milestone-unset"
  | "not-in-force"
  | "exit-needs-memo"
  | "root-cannot-exit"
  | "burn-below-minimum"
  | "htlc-expiry-too-soon"
  | "offer-expired"
  | "time-lock-entry-below-minimum"
  | "witness-verify"
  | "offer-signature"
  | "offer-maker"
  | "swap-self-trade"
  | "swap-too-large"
  | `offer-file:${string}`
  | "asset_not_accepted"
  | "builder"
  | "other";

/** Why a signature does not hold: the verifier's code, or `unavailable` when it could not judge. */
export type BuildVerifyReason = "witness_members" | "bad_signature" | "unavailable";

/**
 * The refusal of a builder as a value to branch on: `problem` names the rule, and the other fields
 * are the ones the Rust SDK states for it (heights, amounts and nonces are decimal strings, except
 * the `expiry` of a hash lock, an offer or an authorization, which is a number). Read it with
 * {@link BuildRefused.refusal}.
 */
export type BuildRefusal =
  | {
      readonly problem:
        | "nonce-zero"
        | "nonce-exhausted"
        | "signers"
        | "genesis-fee"
        | "claim-not-first"
        | "claimant-mismatch"
        | "foreign-authorization"
        | "self-claim"
        | "no-authorization"
        | "authorization-members"
        | "exit-needs-memo"
        | "root-cannot-exit"
        | "offer-maker"
        | "swap-self-trade"
        | "swap-too-large"
        | "other";
    }
  | { readonly problem: "witness-members"; readonly planned: readonly number[]; readonly given: readonly number[] }
  | { readonly problem: "missing-signers"; readonly state: string; readonly needed: string }
  | { readonly problem: "not-in-genesis"; readonly operation: string }
  | { readonly problem: "milestone-unset"; readonly key: string }
  | { readonly problem: "stale-authorization"; readonly signedFor: string; readonly current: string }
  | { readonly problem: "authorization-expired"; readonly expiry: number; readonly height: string }
  | { readonly problem: "not-in-force"; readonly operation: string }
  | { readonly problem: "burn-below-minimum"; readonly amount: string; readonly minimum: string }
  | { readonly problem: "time-lock-entry-below-minimum"; readonly amount: string; readonly minimum: string }
  | { readonly problem: "htlc-expiry-too-soon"; readonly expiry: number; readonly earliest: string }
  | { readonly problem: "offer-expired"; readonly expiry: number; readonly height: string }
  | {
      readonly problem: "witness-verify" | "offer-signature";
      readonly reason: BuildVerifyReason;
      readonly member?: number;
    }
  | { readonly problem: `offer-file:${string}`; readonly code: string }
  | { readonly problem: "asset_not_accepted"; readonly reason: string }
  | { readonly problem: "builder"; readonly reason: string };

/**
 * A transaction cannot be put together. `details.problem` names the rule, one name for each
 * refusal of the Rust SDK ({@link BuildRefusalProblem}: `nonce-zero`, `signers`, `witness-members`,
 * `not-in-genesis`, `stale-authorization`, `exit-needs-memo`, `burn-below-minimum`,
 * `htlc-expiry-too-soon`, `offer-expired`, `offer-file:<code>`, `builder` with `details.reason`,
 * ...), with the fields the rule states. {@link BuildRefused.problem} and {@link BuildRefused.refusal}
 * read them as typed values; a refusal of a later release is `other`.
 */
export class BuildRefused extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("BuildRefused", message, details);
  }

  /** The name of the rule (`details.problem`), or `other` for a name this release does not know. */
  get problem(): BuildRefusalProblem {
    const problem = this.details["problem"];
    return typeof problem === "string" && isProblemName(problem) ? problem : "other";
  }

  /** The refusal with its fields, to branch on `problem`. */
  get refusal(): BuildRefusal {
    return { ...this.details, problem: this.problem } as BuildRefusal;
  }
}

const PROBLEM_NAMES: ReadonlySet<string> = new Set<BuildRefusalProblem>([
  "nonce-zero",
  "nonce-exhausted",
  "signers",
  "witness-members",
  "missing-signers",
  "not-in-genesis",
  "genesis-fee",
  "claim-not-first",
  "claimant-mismatch",
  "foreign-authorization",
  "self-claim",
  "no-authorization",
  "authorization-members",
  "stale-authorization",
  "authorization-expired",
  "milestone-unset",
  "not-in-force",
  "exit-needs-memo",
  "root-cannot-exit",
  "burn-below-minimum",
  "htlc-expiry-too-soon",
  "offer-expired",
  "time-lock-entry-below-minimum",
  "witness-verify",
  "offer-signature",
  "offer-maker",
  "swap-self-trade",
  "swap-too-large",
  "asset_not_accepted",
  "builder",
  "other",
]);

function isProblemName(name: string): name is BuildRefusalProblem {
  return PROBLEM_NAMES.has(name) || (name.startsWith("offer-file:") && name.length > "offer-file:".length);
}

/** The release has no list for the name list version asked for. */
export class NameListUnavailable extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("NameListUnavailable", message, details);
  }
}

/** A sealed row has no signed bytes to decode or verify. */
export class SealedTransaction extends IceRootError {
  constructor(message = "the transaction is sealed and its signatures cannot be verified", details: ErrorDetails = {}) {
    super("SealedTransaction", message, details);
  }
}

/** A history row does not carry signed bytes matching its transaction id. */
export class InvalidHistoryBytes extends IceRootError {
  constructor(message = "the history row lacks matching signed transaction bytes", details: ErrorDetails = {}) {
    super("InvalidHistoryBytes", message, details);
  }
}

/** Transaction bytes were refused by Heartwood's decoder. `details.reason` is the decoder's reason. */
export class DecodeRefused extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("DecodeRefused", message, details);
  }
}

/** A public key is not 1,952 bytes of an ML-DSA-65 key. */
export class InvalidPublicKey extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("InvalidPublicKey", message, details);
  }
}

/** A signature is not 3,309 bytes of an ML-DSA-65 signature. */
export class InvalidSignature extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("InvalidSignature", message, details);
  }
}

/**
 * An error of the node's own table. `details`: `status`, `code`, `retriable` (the table's flag: a
 * client reads it, the node's message is advice), and `message`, `refusal`, `field`,
 * `currentRound` and `servedBy` where the node gave them.
 */
export class NodeError extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("Node", message, details);
  }

  /** The two history negotiation refusals, only for the version field of an invalid request. */
  get historyRefusal(): "history_version_required" | "unknown_field" | undefined {
    const { status, code, field, refusal } = this.details;
    if (status === 400 && code === 1000 && field === "history_version" &&
        (refusal === "history_version_required" || refusal === "unknown_field")) {
      return refusal;
    }
    return undefined;
  }
}

/**
 * A relay or an indexer of another chain id, genesis hash, network or ceremony. `details.problem`
 * names which (`chain-id`, `genesis-hash`, `network`, `address-prefix`, `ceremony-id`), with `expected`
 * and (except for the prefix) `actual`; `other` stands for a mismatch a later release adds.
 */
export class WrongChain extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("WrongChain", message, details);
  }
}

/** A call other than the configuration was prepared on a relay whose configuration was not accepted yet. */
export class RelayNotChecked extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("RelayNotChecked", message, details);
  }
}

/**
 * An indexer that cannot be used (code `Indexer`). `details.problem` is `relay-of-other-chain` (the
 * relay behind the indexer serves another chain), `halted` (the indexer stopped following), or
 * `behind` (it has not indexed the height asked for, with `details.needed` and `details.indexed` as
 * decimal strings; read its status again and ask later), or `other` for a problem a later release
 * adds that this one cannot name.
 */
export class IndexerUnusable extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("Indexer", message, details);
  }
}

/**
 * A memo that breaks the grammar of a validator's declaration, or a declaration that cannot be
 * written. `details.problem` names the rule, with `details.field` and `details.reason` for a value.
 */
export class InvalidDeclaration extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("InvalidDeclaration", message, details);
  }
}

/**
 * Pages of the indexer's snapshot route that do not make one read. `details.problem` is `no-pages`,
 * `mixed-pages` (pages of different reads), `out-of-order` or `incomplete` (with `details.held` and
 * `details.total`), `roster` (missing or inconsistent identities), or `other` for an unknown problem.
 */
export class SnapshotPages extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("SnapshotPages", message, details);
  }
}

/**
 * The event stream cannot be used any further (code `EventStream`). It is handed over as a value by
 * the stream (`push` and `error`), not thrown by them: the host closes the connection and starts
 * another from the stream's cursor. `details.problem` is `framing`, `bad-id`, `missing-id`,
 * `unexpected-id`, `bad-event`, `other-network`, `chain`, `gap`, `duplicate`, `hello-missing`,
 * `hello-late`, `reset-missing`, `reset-unexpected`, `bad-range` or `not-opened`, with the numbers
 * of the problem. {@link IdEventStream} throws it after the events that came before it.
 */
export class EventStreamError extends IceRootError {
  constructor(message: string, details: ErrorDetails = {}) {
    super("EventStream", message, details);
  }
}
