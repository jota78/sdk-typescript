/**
 * The client of the IceRoot indexer, exported with the rest of `@iceroot-network/sdk/id`.
 *
 * The indexer answers history searches the relay cannot: transactions by their fields, the table
 * of what an account received, the history of an account's keys, a validator's rounds, terms,
 * sharing, declarations, funding and reliability, and the snapshot the vote library reads. Like
 * the client of the relay it is sans-IO: {@link IdIndexerSession} prepares each call and decodes
 * each answer, {@link IdIndexerStream} is the state machine of one connection of the event
 * stream, and {@link IdIndexer} sends the calls and opens the stream through a transport.
 *
 * An indexer is held to the profile's chain before any of its facts is used: its configuration
 * and its status are read first and must agree with the profile and with each other
 * ({@link IdIndexerSession.accept}), and a later answer of another chain is refused with
 * `WrongChain`. Its answers are in the node's own field names (`snake_case`, like every answer of
 * the node API); the values this module makes itself (the stream's events and cursor, the facts
 * about a name, the declaration of a memo) are `camelCase`. A value of 64 bits that the stream
 * hands over, such as an event id, is a decimal string, so that a cursor survives `JSON.stringify`.
 *
 * @module
 */

import type { ConnectOptions } from "./client.js";
import { IceRootError, InvalidArgument, NodeUnavailable } from "./errors.js";
import { IdCall, bodyBytes, pairsJson, prepareIdCall, responseOf, sendIdCall, type IdRequest, type IdResponse } from "./id-call.js";
import { EventStreamError, SnapshotPages, WrongChain } from "./id-errors.js";
import type { IdTransactionView } from "./id-finality.js";
import type { BlockIdentifier, IdBlockQuery, IdConfiguration, IdOperations, IdPage, IdPin, IdRelay } from "./id.js";
import { parse } from "./internal/bindings.js";
import { errorFromCode } from "./internal/error-codes.js";
import { idCall, type IdIndexerSessionHandle, type IdIndexerStreamHandle } from "./internal/id-bindings.js";
import { registerIndexerSession } from "./internal/id-handles.js";
import { decimal, defaultTransport, idProfileHandle, U16, uint, wire } from "./internal/id-wire.js";
import { connectSettings, Relays, type Answer, type RequestJson, type StreamBody } from "./internal/http.js";
import type { ProfileSource } from "./profiles.js";
import type { Hex } from "./types.js";

// ---- the arguments and the answers of the routes ---------------------------------------------

/** A height as a number, a `bigint` or a decimal string. */
export type IdHeight = number | bigint | string;

/** A validator named by its name or by its address. */
export type IdValidatorSelector = { readonly name: string } | { readonly address: string };

/** The kinds of row of the table of what an account received. */
export type IdReceivedKind = "issue" | "transfer" | "donation" | "reward";

/** The fields every list answer of the indexer begins with: the block it was read at. */
export interface IndexerStamp {
  readonly block_identifier: BlockIdentifier;
  /** Milliseconds since the Unix epoch, of that block. */
  readonly timestamp: number;
}

/** The fields of a list that is paged: how many records match and where the next page begins. */
export interface IndexerPaging {
  readonly total_count: number;
  /** Absent on the last page; {@link nextPage} reads it. */
  readonly next_offset?: number;
}

/** The currency of an amount: ROOT, or an asset by its id. */
export interface IndexerCurrency {
  readonly symbol: string;
  readonly decimals: number;
  readonly metadata?: { readonly asset_id: Hex };
}

/** An amount in base units, a decimal string, with its currency. */
export interface IndexerAmount {
  readonly value: string;
  readonly currency: IndexerCurrency;
}

/** The state an indexer reports. */
export type IndexerState = "following" | "catching_up" | "chain_mismatch" | "halted";

/** The answer of `/indexer/status`. */
export interface IdIndexerStatus {
  readonly chain_id: number | string;
  readonly genesis_hash: Hex;
  readonly ceremony_id: Hex;
  readonly indexed_block_identifier: BlockIdentifier;
  readonly indexed_timestamp: number;
  readonly state: IndexerState;
  /** The relay as the indexer last saw it. */
  readonly relay?: { readonly tip_index: number; readonly synced: boolean };
  /** The range of the events it still holds. */
  readonly events?: { readonly oldest_id: number; readonly newest_id: number };
  /** The two history cursors when sealing is configured. */
  readonly sealing?: { readonly primary_cursor: number; readonly index_cursor: number; readonly lag: number };
  readonly software_version: string;
}

/** The answer of `searchTransactions`. */
export interface IdTransactionSearch extends IndexerStamp, IndexerPaging {
  readonly transactions: readonly {
    readonly block_identifier: BlockIdentifier;
    /** The transaction in the node's own form. */
    readonly transaction: IdTransactionView;
  }[];
}

/** The answer of `eventsBlocks`: the log of blocks added and removed. */
export interface IdBlockEventLog {
  readonly max_sequence: number;
  readonly events: readonly {
    readonly sequence: number;
    readonly block_identifier: BlockIdentifier;
    readonly type: "block_added" | "block_removed" | string;
  }[];
}

/** One block of the answer of `searchBlocks`. */
export interface IdBlockSummary {
  readonly block_identifier: BlockIdentifier;
  readonly timestamp: number;
  readonly producer: string;
  readonly round: number;
  readonly number_of_transactions: number;
  readonly payload_length: number;
  readonly total_fee: string;
  readonly reward: string;
  readonly forger_payout: string;
}

/** The answer of `searchBlocks`. */
export interface IdBlockSearch extends IndexerStamp, IndexerPaging {
  readonly blocks: readonly IdBlockSummary[];
}

/** The answer of `searchMissedSlots`. */
export interface IdMissedSlots extends IndexerStamp, IndexerPaging {
  readonly missed_slots: readonly {
    readonly slot: number;
    readonly time_ms: number;
    readonly time_seconds: number;
    readonly validator: { readonly name: string; readonly address: string };
    readonly next_block_identifier: BlockIdentifier;
  }[];
}

/** One vote entry of a vote: a validator and the share of the voter's weight in basis points. */
export interface IndexerVoteEntry {
  readonly validator: string;
  readonly basis_points: number;
}

/** The answer of `searchVotes`. */
export interface IdVoteSearch extends IndexerStamp, IndexerPaging {
  readonly votes: readonly {
    readonly block_identifier: BlockIdentifier;
    readonly timestamp: number;
    readonly transaction_identifier: { readonly hash: Hex };
    readonly position: number;
    readonly voter: string;
    readonly votes: readonly IndexerVoteEntry[];
  }[];
}

/** The answer of `accountReceived`. */
export interface IdReceivedTable extends IndexerStamp, IndexerPaging {
  readonly rows: readonly {
    readonly block_identifier: BlockIdentifier;
    readonly timestamp: number;
    readonly transaction_identifier?: { readonly hash: Hex };
    readonly index: number;
    readonly kind: IdReceivedKind | string;
    readonly address: string;
    readonly sender?: string;
    readonly amount: IndexerAmount;
  }[];
}

/** The answer of `accountKeys`: how the account authenticates and what happened to its keys. */
export interface IdAccountKeys extends IndexerStamp {
  readonly authentication: {
    readonly state: string;
    readonly threshold?: number;
    readonly members?: readonly { readonly member: number; readonly key_id: Hex }[];
  };
  readonly events: readonly {
    readonly block_identifier: BlockIdentifier;
    readonly timestamp: number;
    readonly transaction_identifier: { readonly hash: Hex };
    readonly event: string;
    readonly key_id?: Hex;
    readonly replaced_key_id?: Hex;
    readonly threshold?: number;
    readonly members?: readonly Hex[];
    readonly public_key?: string;
  }[];
}

/** The answer of `validatorRounds`. */
export interface IdValidatorRounds extends IndexerStamp, IndexerPaging {
  readonly rounds: readonly {
    readonly round: number;
    readonly snapshot_block_identifier: BlockIdentifier;
    readonly snapshot_time_ms: number;
    readonly snapshot_time_seconds: number;
    readonly rank: number;
    readonly seated: boolean;
    readonly vote_weight: string;
    readonly voters: number;
  }[];
}

/** One declaration of reward-sharing terms. */
export interface IndexerTermsEntry {
  readonly block_identifier: BlockIdentifier;
  readonly timestamp: number;
  readonly transaction_identifier: { readonly hash: Hex };
  readonly share_basis_points: number;
  readonly interval_days: number;
  readonly payout_address: string;
  readonly effective_from_ms: number;
  readonly effective_from_seconds: number;
}

/** The answer of `validatorTerms`. */
export interface IdValidatorTerms extends IndexerStamp, IndexerPaging {
  readonly in_force?: IndexerTermsEntry;
  readonly terms: readonly IndexerTermsEntry[];
}

/** What one voter should have received and did, in base units (decimal strings). */
export interface IndexerVoterLine {
  readonly expected: string;
  readonly credited: string;
  readonly shortfall: string;
}

/** The answer of `validatorSharing`: what a validator promised its voters and paid them. */
export interface IdValidatorSharing extends IndexerStamp, IndexerPaging {
  readonly intervals: readonly {
    readonly start_seconds: number;
    readonly end_seconds: number;
    readonly start_ms: number;
    readonly end_ms: number;
    readonly state: "settling" | "closed";
    readonly terms: { readonly share_basis_points: number; readonly interval_days: number; readonly payout_address: string };
    readonly pool: string;
    readonly owed: string;
    readonly expected: string;
    readonly credited: string;
    readonly shortfall: string;
    readonly paid_total: string;
    readonly ratio_ppm: number;
    readonly shows_shortfall?: boolean;
    readonly snapshots: number;
    readonly voter?: IndexerVoterLine;
  }[];
  readonly summary: {
    readonly closed_intervals: number;
    readonly intervals_with_shortfall: number;
    readonly expected: string;
    readonly credited: string;
    readonly shortfall: string;
    readonly ratio_ppm: number;
    readonly voter?: IndexerVoterLine;
  };
}

/** One memo a validator's account sent, and what it declares if it parses. */
export interface IndexerDeclarationRecord {
  readonly block_identifier: BlockIdentifier;
  readonly timestamp: number;
  readonly transaction_identifier: { readonly hash: Hex };
  readonly memo: string;
  readonly parsed: boolean;
  readonly operator?: string;
  readonly host?: string;
  readonly country?: string;
  readonly complete?: boolean;
}

/** The answer of `validatorDeclarations`. */
export interface IdValidatorDeclarations extends IndexerStamp, IndexerPaging {
  /** The declaration that applies now, if there is one. */
  readonly current?: IndexerDeclarationRecord;
  readonly declarations: readonly IndexerDeclarationRecord[];
}

/** The answer of `validatorFunding`: how much of a validator's weight it funded itself. */
export interface IdValidatorFunding extends IndexerStamp {
  readonly funding: {
    readonly snapshot_round: number;
    readonly vote_weight: string;
    readonly self_funded_weight: string;
    readonly self_funded_bp: number;
    readonly funded_voters: number;
  };
}

/** The answer of `validatorReliability`: blocks produced against slots, per window. */
export interface IdValidatorReliability extends IndexerStamp {
  readonly as_of_seconds: number;
  readonly windows: readonly {
    readonly days: number;
    readonly produced: number;
    readonly missed: number;
    readonly seated_seconds: number;
    /** Parts per million; absent when `reason` says why there is no figure. */
    readonly ppm?: number;
    readonly reason?: "insufficient_history" | "no_slots";
  }[];
}

/** One validator of the snapshot. */
export interface IndexerSnapshotValidator {
  readonly name: string;
  readonly address: string;
  readonly status: "active" | "resigned_temporary" | "resigned_permanent" | string;
  readonly registration_height: number;
  readonly rank?: number;
  readonly seated: boolean;
  readonly seated_seconds: number;
  readonly vote_weight: string;
  readonly voters: number;
  readonly production: { readonly forged: number; readonly assigned: number };
  readonly declarations?: { readonly operator?: string; readonly host?: string; readonly country?: string; readonly complete: boolean };
  readonly payouts?: {
    readonly intervals: number;
    readonly expected: string;
    readonly credited: string;
    readonly weight_days: string;
    readonly per_weight_ppb?: number;
  };
  readonly self_funded_bp: number;
}

/** The answer of `validatorSnapshot`: one page of the snapshot the vote library reads. */
export interface IdValidatorSnapshot extends IndexerStamp, IndexerPaging {
  readonly window_days: number;
  readonly seats: number;
  readonly block_time_seconds: number;
  readonly source: string;
  readonly validators: readonly IndexerSnapshotValidator[];
}

/** The `page` argument of the paged routes. */
export type IdPageArgument = { readonly page?: IdPage };

/** The bounds on the block heights of a search. */
export interface IdBlockBounds {
  readonly minBlock?: IdHeight;
  readonly maxBlock?: IdHeight;
}

/** The arguments and the answer of each operation of {@link IdIndexerSession.prepare}. */
export interface IndexerOperations {
  networkStatus: IdOperations["networkStatus"];
  networkOptions: IdOperations["networkOptions"];
  networkFees: IdOperations["networkFees"];
  block: IdOperations["block"];
  blockTransaction: IdOperations["blockTransaction"];
  accountBalance: IdOperations["accountBalance"];
  accountAllBalances: IdOperations["accountAllBalances"];
  searchTransactions: {
    args: IdPageArgument &
      IdBlockBounds & {
        readonly historyVersion?: 1;
        readonly operator?: "and" | "or";
        readonly transaction?: Hex;
        readonly account?: string;
        readonly address?: string;
        readonly currency?: string;
        readonly status?: "SUCCESS";
        readonly type?: string;
        readonly success?: boolean;
        readonly sender?: string;
        readonly recipient?: string;
        readonly memo?: string;
      };
    answer: IdTransactionSearch;
  };
  eventsBlocks: { args: { readonly offset?: number; readonly limit?: number }; answer: IdBlockEventLog };
  searchBlocks: {
    args: IdPageArgument &
      IdBlockBounds & {
        readonly validator?: IdValidatorSelector;
        readonly minTimeMs?: IdHeight;
        readonly maxTimeMs?: IdHeight;
      };
    answer: IdBlockSearch;
  };
  searchMissedSlots: {
    args: IdPageArgument &
      IdBlockBounds & {
        readonly validator?: IdValidatorSelector;
        readonly minTimeMs?: IdHeight;
        readonly maxTimeMs?: IdHeight;
      };
    answer: IdMissedSlots;
  };
  searchVotes: {
    args: IdPageArgument & IdBlockBounds & { readonly voter?: string; readonly validator?: IdValidatorSelector };
    answer: IdVoteSearch;
  };
  accountReceived: {
    args: IdPageArgument &
      IdBlockBounds & {
        readonly address: string;
        readonly kinds?: readonly IdReceivedKind[];
        readonly currency?: string;
      };
    answer: IdReceivedTable;
  };
  accountKeys: { args: IdBlockBounds & { readonly address: string; readonly includeKeys?: boolean }; answer: IdAccountKeys };
  validatorRounds: {
    args: IdPageArgument & {
      readonly validator: IdValidatorSelector;
      readonly minRound?: IdHeight;
      readonly maxRound?: IdHeight;
    };
    answer: IdValidatorRounds;
  };
  validatorTerms: {
    args: IdPageArgument & { readonly validator: IdValidatorSelector; readonly block?: IdBlockQuery };
    answer: IdValidatorTerms;
  };
  validatorSharing: {
    args: IdPageArgument & {
      readonly validator: IdValidatorSelector;
      readonly block?: IdBlockQuery;
      readonly voter?: string;
      /** 30, 90 or 365. */
      readonly windowDays?: number;
    };
    answer: IdValidatorSharing;
  };
  validatorDeclarations: {
    args: IdPageArgument & { readonly validator: IdValidatorSelector; readonly block?: IdBlockQuery };
    answer: IdValidatorDeclarations;
  };
  validatorFunding: { args: { readonly validator: IdValidatorSelector; readonly block?: IdBlockQuery }; answer: IdValidatorFunding };
  validatorReliability: {
    args: { readonly validator: IdValidatorSelector; readonly block?: IdBlockQuery; readonly windows?: readonly number[] };
    answer: IdValidatorReliability;
  };
  validatorSnapshot: { args: IdPageArgument & { readonly block?: IdBlockQuery }; answer: IdValidatorSnapshot };
}

/** The operations whose answers are pages: {@link IdIndexer.pages} reads all of them. */
export type IndexerPagedOperation =
  | "searchTransactions"
  | "searchBlocks"
  | "searchMissedSlots"
  | "searchVotes"
  | "accountReceived"
  | "validatorRounds"
  | "validatorTerms"
  | "validatorSharing"
  | "validatorDeclarations"
  | "validatorSnapshot";

// ---- the session -----------------------------------------------------------------------------

/**
 * The state of one indexer: held to the profile's chain, and checked once its configuration and its
 * status were both read and agree. Until then the two calls that can be prepared are the
 * configuration and the status; any other is refused with `RelayNotChecked`, so an indexer of
 * another chain is never sent a request and none of its facts is used.
 *
 * The steps are visible: {@link IdIndexerSession.acceptConfiguration} and
 * {@link IdIndexerSession.acceptStatus} keep each answer, and {@link IdIndexerSession.accept}
 * judges them. After each later read of the status, call {@link IdIndexerSession.reaches} (or
 * `accept`) before a request that needs a height.
 */
export class IdIndexerSession {
  readonly #handle: IdIndexerSessionHandle;

  /**
   * A session for an indexer of the network `network`, held to the chain id and genesis hash the
   * profile of `source` pins, whichever it has.
   */
  constructor(source: ProfileSource, network: string) {
    const profile = idProfileHandle(source);
    this.#handle = idCall((module) => new module.IdIndexerSession(profile, network));
    registerIndexerSession(this, this.#handle);
  }

  /** Whether both answers were read and the indexer was accepted. */
  get checked(): boolean {
    return this.#handle.checked;
  }

  /** The configuration request: one of the two calls an unchecked indexer can be asked. */
  configuration(): IdCall<IdConfiguration> {
    return new IdCall(idCall(() => this.#handle.configuration()));
  }

  /** The status request: the other of the two. */
  status(): IdCall<IdIndexerStatus> {
    return new IdCall(idCall(() => this.#handle.status()));
  }

  /**
   * Reads the answer to {@link IdIndexerSession.configuration} and keeps it; an indexer of another
   * chain id, genesis hash or network is refused with `WrongChain`. On a checked session it reads
   * the configuration again, held to the ceremony the indexer was accepted with.
   */
  acceptConfiguration(response: IdResponse): IdConfiguration {
    const body = bodyBytes(response.body);
    const status = uint(response.status, U16, "the status");
    return parse<IdConfiguration>(idCall(() => this.#handle.acceptConfiguration(status, pairsJson(response.headers), body)));
  }

  /**
   * Reads the answer to {@link IdIndexerSession.status} and keeps it as the status `reaches` and
   * `lag` speak of; an indexer bound to another chain is refused with `WrongChain`. A status of a
   * halted indexer is returned and kept: {@link IdIndexerSession.accept} and
   * {@link IdIndexerSession.reaches} refuse to use it.
   */
  acceptStatus(response: IdResponse): IdIndexerStatus {
    const body = bodyBytes(response.body);
    const status = uint(response.status, U16, "the status");
    return parse<IdIndexerStatus>(idCall(() => this.#handle.acceptStatus(status, pairsJson(response.headers), body)));
  }

  /**
   * Accepts the indexer once both answers are held: they must name the same chain, genesis block
   * and ceremony (`WrongChain` otherwise), the relay behind it must serve that chain and it must
   * not have halted (`IndexerUnusable`, `details.problem` `relay-of-other-chain` or `halted`).
   * Returns the pin. On a session that is checked it judges the status held again.
   */
  accept(): IdPin {
    return parse<IdPin>(idCall(() => this.#handle.accept()));
  }

  /** The chain the indexer was found to serve, once it is checked. */
  get pin(): IdPin | undefined {
    const text = idCall(() => this.#handle.pin());
    return text === undefined ? undefined : parse<IdPin>(text);
  }

  /**
   * Whether the status held says the indexer can serve a request that needs `height`: it must be
   * following or catching up and have indexed that height. Otherwise `IndexerUnusable`, with
   * `details.problem` `behind` (and `needed`, `indexed`) or `halted`. Read the status again first
   * when the height may have been reached since.
   */
  reaches(height: IdHeight): void {
    const text = decimal(height, "the height");
    idCall(() => this.#handle.reaches(text));
  }

  /** How many blocks the indexer is behind its relay by the status held, if the status says. */
  lag(): bigint | null {
    const text = idCall(() => this.#handle.lag());
    return text === undefined ? null : BigInt(text);
  }

  /**
   * Prepares `operation` with its arguments, refused with `RelayNotChecked` until the indexer was
   * accepted. The operations of the relay that need its pool or its live state (`mempool`,
   * `submit`, `accountDetails`, `validatorList`, `name`, ...) are refused with `InvalidArgument`:
   * ask a relay.
   */
  prepare<K extends keyof IndexerOperations>(
    operation: K,
    args?: IndexerOperations[K]["args"],
  ): IdCall<IndexerOperations[K]["answer"]> {
    const text = wire(args ?? {});
    return prepareIdCall(this, operation, () => this.#handle.prepare(operation, text));
  }

  /**
   * One connection of the event stream, resuming at `cursor` (a first connection without one).
   * Refused with `RelayNotChecked` until the indexer was accepted.
   */
  eventStream(cursor?: IdStreamCursor): IdIndexerStream {
    const text = cursor === undefined ? "" : wire(cursor);
    return new IdIndexerStream(idCall(() => this.#handle.eventStream(text)));
  }
}

// ---- the event stream ------------------------------------------------------------------------

/**
 * Where a connection of the event stream resumes. Both members are text, so a cursor can be stored
 * with `JSON.stringify`: the id of the last event delivered as a decimal string, and the epoch of
 * the indexer's log (16 lowercase hex digits). Both are `null` before the first event.
 */
export interface IdStreamCursor {
  readonly lastId: string | null;
  readonly epoch: string | null;
}

/** The request that opens a connection: a `GET` with `Accept: text/event-stream`. */
export type IdStreamRequest = IdRequest;

/**
 * What one piece of the stream is. Every piece carries the `cursor` as it stood right after it: a
 * host that stops reading partway through a chunk of events resumes from the `cursor` of the last
 * piece it handled (the cursor of {@link IdIndexerStream} has already counted the whole chunk).
 */
export type IdStreamOutput =
  /** An event: its id (`null` for an event outside the log, such as `hello`), its name, and its data in the node's JSON. */
  | { readonly kind: "event"; readonly id: string | null; readonly name: string; readonly data: unknown; readonly cursor: IdStreamCursor }
  /** A keep-alive comment. */
  | { readonly kind: "keepalive"; readonly cursor: IdStreamCursor }
  /** Any other comment. */
  | { readonly kind: "comment"; readonly text: string; readonly cursor: IdStreamCursor };

/** The advice for the next connection. The delay is a value for the host to decide on; nothing waits for it. */
export interface IdStreamReconnect {
  /** The indexer's last `retry` (1,000 to 300,000), else 3,000; at least 3,000 after a failure. */
  readonly delayMs: number;
  readonly cursor: IdStreamCursor;
  readonly request: IdStreamRequest;
}

/** What {@link IdIndexerStream.push} found in a chunk. */
export interface IdStreamPushed {
  /** What the chunk completed, in order. These count into the cursor even when `error` is set. */
  readonly outputs: readonly IdStreamOutput[];
  /** The error that stopped the stream, if one did: close the connection and reconnect. */
  readonly error: EventStreamError | null;
}

/**
 * One connection of the indexer's event stream, as a state machine the host feeds: send
 * {@link IdIndexerStream.request}, give the head of the response to {@link IdIndexerStream.open},
 * then every chunk of the body, in whatever size, to {@link IdIndexerStream.push}. When the
 * connection ends or fails, {@link IdIndexerStream.reconnect} says where the next one resumes and
 * after how long, and nothing here waits. The outputs do not depend on how the bytes are cut.
 */
export class IdIndexerStream {
  readonly #handle: IdIndexerStreamHandle;
  /** The request that opens this connection. */
  readonly request: IdStreamRequest;

  /** @internal */
  constructor(handle: IdIndexerStreamHandle) {
    this.#handle = handle;
    this.request = Object.freeze(parse<IdStreamRequest>(idCall(() => handle.request())));
  }

  /**
   * Reads the head of the response before any byte of its body: a refusal of the route is the node's
   * error (`Node`, `RateLimited`), a `200` that is no event stream is `BadResponse`. The headers
   * that matter are `content-type` and `retry-after`. After an error the stream reads no body.
   */
  open(response: Omit<IdResponse, "body"> & { readonly body?: Uint8Array | string }): void {
    const body = bodyBytes(response.body ?? "");
    const status = uint(response.status, U16, "the status");
    idCall(() => this.#handle.open(status, pairsJson(response.headers), body));
  }

  /**
   * Reads the next chunk of the body (any size, down to one byte). The stream's own error is a
   * value, not thrown.
   */
  push(chunk: Uint8Array): IdStreamPushed {
    if (!(chunk instanceof Uint8Array)) {
      throw new InvalidArgument("a chunk of the event stream is a Uint8Array");
    }
    const pushed = parse<{ outputs: IdStreamOutput[]; error: StreamErrorValue | null }>(idCall(() => this.#handle.push(chunk)));
    return { outputs: pushed.outputs, error: streamError(pushed.error) };
  }

  /**
   * The connection ended (the host read to the end of the body, or it dropped): whether a partial
   * event was dropped, and the advice for the next connection.
   */
  end(): { readonly partialDropped: boolean; readonly reconnect: IdStreamReconnect } {
    return parse<{ partialDropped: boolean; reconnect: IdStreamReconnect }>(idCall(() => this.#handle.end()));
  }

  /** The advice for the next connection; valid at any time. */
  reconnect(): IdStreamReconnect {
    return parse<IdStreamReconnect>(idCall(() => this.#handle.reconnect()));
  }

  /**
   * Where a new connection resumes: after the last event this connection read. It has counted every
   * output of the chunks pushed; a host that handled fewer outputs resumes from the `cursor` of the
   * last one it handled.
   */
  get cursor(): IdStreamCursor {
    return parse<IdStreamCursor>(idCall(() => this.#handle.cursor()));
  }

  /** The error that stopped the stream, if one did. */
  get error(): EventStreamError | null {
    const text = idCall(() => this.#handle.error());
    return text === undefined ? null : streamError(parse<StreamErrorValue>(text));
  }
}

interface StreamErrorValue {
  readonly code: string;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}

function streamError(value: StreamErrorValue | null): EventStreamError | null {
  return value === null ? null : (errorFromCode(value.code, value.message, value.details) as EventStreamError);
}

// ---- pure functions --------------------------------------------------------------------------

/** What a validator's declaration memo states. A field the memo leaves out is absent. */
export interface IdDeclarationFields {
  readonly operator?: string;
  readonly host?: string;
  readonly country?: string;
}

/** A declaration as read from a memo. */
export interface IdDeclaration extends IdDeclarationFields {
  /** Whether it states the operator, the host and the country. */
  readonly complete: boolean;
}

/** A declaration is a memo of the form `iceroot:decl:v1 operator=... host=... country=...`. */
export const IdDeclaration = Object.freeze({
  /** The declaration a memo makes, or `InvalidDeclaration` (`details.problem`): a memo that breaks a rule is unparsed. */
  parse(memo: string): IdDeclaration {
    return parse<IdDeclaration>(idCall((module) => module.idDeclarationParse(memo)));
  },

  /** The memo of a declaration, values written with `%XX` outside the unreserved set; at most 255 bytes. */
  build(declaration: IdDeclarationFields): string {
    const text = wire(declaration);
    return idCall((module) => module.idDeclarationBuild(text));
  },

  /** `text` safe to show: every character a declaration refuses is written as an escape (`\u{XXXX}`), and a backslash is doubled. */
  escape(text: string): string {
    return idCall((module) => module.idDeclarationEscape(text));
  },

  /**
   * The declaration the memo of `transaction` (a transaction of a `blockTransaction` answer) makes:
   * `null` for a transaction with no memo, `InvalidDeclaration` for a memo that does not parse. That
   * the sender is a validator's account, and that this is the memo that applies, are questions of
   * the chain's history (`validatorDeclarations`).
   */
  fromTransaction(transaction: object | string): IdDeclaration | null {
    const text = typeof transaction === "string" ? transaction : wire(transaction);
    const read = idCall((module) => module.idDeclarationFromTransaction(text));
    return read === undefined ? null : parse<IdDeclaration>(read);
  },
});

/** The facts a display shows about a name, as of the block the record was read at. Counts are in blocks. */
export interface IdNameFacts {
  readonly name: string;
  readonly address: string;
  readonly asOf: { readonly index: bigint; readonly hash: Hex };
  readonly registrationHeight: bigint;
  readonly ageBlocks: bigint;
  readonly transferCount: bigint;
  /** `null` for a name never claimed. */
  readonly lastClaimHeight: bigint | null;
  readonly sinceLastClaimBlocks: bigint | null;
  /** Whether the holder is or was a validator, so the name never moves. */
  readonly validator: boolean;
  /** `null` unless `blockTimeSeconds` was given. */
  readonly ageSeconds: bigint | null;
  /** `null` unless `blockTimeSeconds` was given, and for a name never claimed. */
  readonly sinceLastClaimSeconds: bigint | null;
}

type Decimal = string | null;

/**
 * The facts about a name from a `name` answer of a relay. The seconds are the counts of blocks times
 * `blockTimeSeconds` (the configuration's), for a chain that keeps its block time.
 */
export function nameFacts(answer: object | string, blockTimeSeconds?: number): IdNameFacts {
  const text = typeof answer === "string" ? answer : wire(answer);
  const seconds = blockTimeSeconds === undefined ? undefined : uint(blockTimeSeconds, 0xffff_ffff, "the block time");
  const facts = parse<{
    name: string;
    address: string;
    asOf: { index: string; hash: Hex };
    registrationHeight: string;
    ageBlocks: string;
    transferCount: string;
    lastClaimHeight: Decimal;
    sinceLastClaimBlocks: Decimal;
    validator: boolean;
    ageSeconds: Decimal;
    sinceLastClaimSeconds: Decimal;
  }>(idCall((module) => module.idNameFacts(text, seconds)));
  const optional = (value: Decimal): bigint | null => (value === null ? null : BigInt(value));
  return {
    name: facts.name,
    address: facts.address,
    asOf: { index: BigInt(facts.asOf.index), hash: facts.asOf.hash },
    registrationHeight: BigInt(facts.registrationHeight),
    ageBlocks: BigInt(facts.ageBlocks),
    transferCount: BigInt(facts.transferCount),
    lastClaimHeight: optional(facts.lastClaimHeight),
    sinceLastClaimBlocks: optional(facts.sinceLastClaimBlocks),
    validator: facts.validator,
    ageSeconds: optional(facts.ageSeconds),
    sinceLastClaimSeconds: optional(facts.sinceLastClaimSeconds),
  };
}

/**
 * The page after a paged `answer`, given the `page` that asked for it (none for a call without
 * one): `null` when the list ends. `InvalidRequest` when the node's paging does not reach the
 * rest, `InvalidArgument` for an answer without `total_count` or a `next_offset` that does not
 * move forward.
 */
export function nextPage(answer: object | string, asked?: IdPage): { readonly offset: number; readonly limit: number } | null {
  const text = typeof answer === "string" ? answer : wire(answer);
  const page = idCall((module) => module.idNextPage(text, asked === undefined ? "" : wire(asked)));
  return page === undefined ? null : parse<{ offset: number; limit: number }>(page);
}

/**
 * The vote library's snapshot, as the text `VoteSnapshot.deserialize` of `@iceroot-network/sdk/vote`
 * reads, from the pages of one read of `validatorSnapshot` (in order, each decoded by a checked
 * session, all read at the block the first was). Every registered validator is kept, resigned ones
 * included. `SnapshotPages` (`details.problem`) when the pages are not one read, or the vote
 * library's `InvalidSnapshot`. The pages are not judged against the chain again: they are answers
 * {@link IdIndexerSession} decoded. This low-level conversion preserves the indexer's seat flags.
 * For live recommendations use {@link IdIndexer.voteSnapshot} to check the current roster even
 * when an older indexer reports the vote cutoff.
 */
export function voteSnapshotFromIndexer(pages: readonly object[] | string): string {
  const text = typeof pages === "string" ? pages : wire(pages);
  return idCall((module) => module.idVoteSnapshotFromIndexer(text));
}

// ---- the transport ---------------------------------------------------------------------------

/** Options of {@link IdIndexer.connect}. */
export interface IdIndexerOptions extends Pick<ConnectOptions, "headers" | "rateLimit" | "timeoutMs" | "transport"> {
  /** The network to ask for when the indexer serves several; otherwise its only one. */
  readonly network?: string;
}

/** Options of {@link IdIndexer.events}. */
export interface IdEventStreamOptions {
  /** Ends the stream when it aborts: the iteration stops without an error. */
  readonly signal?: AbortSignal;
}

const asRequest = (request: IdRequest): RequestJson => request as RequestJson;

/**
 * An indexer of the node API (version 2), reached through a transport (`fetch` unless another is
 * given). Every call of the indexer is a `POST` of a JSON body to its route under the base path,
 * sent as {@link IdRelay} sends the relay's: it keeps to the node's request allowance, follows no
 * redirect, reads at most 8 MiB of an answer, and waits out an HTTP 429 once (the node's
 * `Retry-After`, else 2 seconds, never more than a minute); a second 429 or a longer wait is the
 * typed `RateLimited` error. The event stream is a `GET` read as it arrives
 * ({@link IdIndexer.events}); the indexer's advice to reconnect is a value for the host.
 */
export class IdIndexer {
  readonly #relays: Relays;
  readonly #url: string;
  readonly #session: IdIndexerSession;
  /** The indexer's configuration, as accepted. */
  readonly configuration: IdConfiguration;
  #status: IdIndexerStatus;

  private constructor(
    relays: Relays,
    url: string,
    session: IdIndexerSession,
    configuration: IdConfiguration,
    status: IdIndexerStatus,
  ) {
    this.#relays = relays;
    this.#url = url;
    this.#session = session;
    this.configuration = configuration;
    this.#status = status;
  }

  /**
   * Asks the indexer at `url` (with its API base path) for its network, its configuration and its
   * status, and checks them against the profile of `source` and against each other: an indexer of
   * another chain is refused with `WrongChain`, one that cannot be used with `IndexerUnusable`,
   * before anything else of it is returned.
   *
   * Without the `network` option the first thing asked is `/network/list`, so an indexer that is
   * not yet judged is asked three things before it is accepted (its network list, its
   * configuration and its status). Only the name of the network is taken from the list, and the
   * configuration that follows must name that network under the pin, so no fact of another chain
   * is used. Name the network in `options.network` to ask two things only.
   */
  static async connect(source: ProfileSource, url: string, options: IdIndexerOptions = {}): Promise<IdIndexer> {
    const settings = connectSettings(options);
    const transport = options.transport ?? defaultTransport("IdIndexer.connect");
    const relays = new Relays([url], transport, settings.headers, settings.rateLimit, settings.timeoutMs, 1, idCall);
    const base = relays.relays[0] ?? url;
    let network = options.network;
    if (network === undefined) {
      const list = IdCall.networkList();
      const listed = (await relays.sendTo(base, asRequest(list.request), (answer: Answer) => list.decode(responseOf(answer)))).network_identifiers;
      if (listed.length !== 1 || listed[0] === undefined) {
        throw new InvalidArgument("the indexer serves several networks: name the one to use with the network option");
      }
      network = listed[0].network;
    }
    const session = new IdIndexerSession(source, network);
    const configuration = await relays.sendTo(base, asRequest(session.configuration().request), (answer: Answer) =>
      session.acceptConfiguration(responseOf(answer)),
    );
    const status = await relays.sendTo(base, asRequest(session.status().request), (answer: Answer) =>
      session.acceptStatus(responseOf(answer)),
    );
    session.accept();
    return new IdIndexer(relays, base, session, configuration, status);
  }

  /** The session, for its pin, its `reaches` and its `lag`. */
  get session(): IdIndexerSession {
    return this.#session;
  }

  /** The status the last read of {@link IdIndexer.refresh} (or `connect`) found. */
  get status(): IdIndexerStatus {
    return this.#status;
  }

  /** Sends a prepared call. A missing history version can refresh options and retry the read once. */
  send<T>(prepared: IdCall<T>): Promise<T> {
    return sendIdCall(this.#relays, this.#url, this.#session, prepared);
  }

  /**
   * Sends a request a session prepared and returns the response as it came, undecoded: for a
   * caller that reads it itself (the wait for finality asks the indexer where a transaction is).
   * The allowance, redirect and size rules apply as for {@link IdIndexer.send}; an HTTP 429 and an
   * error status come back as responses, not as errors.
   */
  exchange(request: IdRequest): Promise<IdResponse> {
    return this.#relays.sendTo(this.#url, asRequest(request), responseOf);
  }

  /** Prepares `operation` on the session and sends it. */
  request<K extends keyof IndexerOperations>(operation: K, args?: IndexerOperations[K]["args"]): Promise<IndexerOperations[K]["answer"]> {
    return this.send(this.#session.prepare(operation, args));
  }

  /**
   * Reads the current round from a checked relay and every snapshot page at that block. Returns
   * the text for `VoteSnapshot.deserialize`. If the tip moves between reads, the roster is
   * incomplete or a page is unavailable, withhold seat-based recommendations and retry the read.
   * Window statistics still come from the indexer.
   */
  async voteSnapshot(relay: IdRelay): Promise<string> {
    for (const [key, problem] of [
      ["chain_id", "chain-id"], ["genesis_hash", "genesis-hash"], ["ceremony_id", "ceremony-id"],
      ["hrp", "address-prefix"], ["network", "network"],
    ] as const) {
      const expected = relay.configuration[key];
      const actual = this.configuration[key];
      if (expected !== actual) {
        throw new WrongChain("the relay and indexer serve different chains", { problem, expected: String(expected), actual: String(actual) });
      }
    }

    const tip = await relay.request("networkStatus");
    const block = tip.current_block_identifier;
    const roster = await relay.request("roundValidators", { round: tip.metadata.round });
    if (
      roster.block_identifier.index !== block.index || roster.block_identifier.hash !== block.hash ||
      roster.timestamp !== tip.current_block_timestamp || roster.seats !== tip.metadata.seats ||
      roster.first_height > block.index
    ) {
      throw new SnapshotPages("the roster and relay status are from different tips", { problem: "mixed-pages" });
    }
    const remaining = new Map(roster.validators.map((seat) => [seat.address, seat.name]));
    if (remaining.size !== roster.seats) {
      throw new SnapshotPages("the current roster is incomplete or repeats an address", { problem: "roster" });
    }

    // The checked calls validate the block, paging, names and individual records. Match each
    // seat exactly once by account, keeping the independent vote rank and window measurements.
    const pages: IdValidatorSnapshot[] = [];
    const seen = new Set<string>();
    for await (const page of this.pages("validatorSnapshot", { block })) {
      if (page.seats !== roster.seats || page.timestamp !== roster.timestamp) {
        throw new SnapshotPages("the roster and snapshot disagree on the block or seats", { problem: "mixed-pages" });
      }
      const validators = page.validators.map((validator) => {
        const { address, name } = validator;
        if (seen.has(address) || (remaining.has(address) && remaining.get(address) !== name)) {
          throw new SnapshotPages("the snapshot repeats or misidentifies a validator", { problem: "roster" });
        }
        seen.add(address);
        return { ...validator, seated: remaining.delete(address) };
      });
      pages.push({ ...page, validators });
    }
    if (remaining.size !== 0) {
      throw new SnapshotPages("the snapshot is missing a seated validator", { problem: "roster" });
    }
    return voteSnapshotFromIndexer(pages);
  }

  /**
   * Every page of a paged `operation`, one request at a time as the iteration goes, starting at the
   * `page` of `args` (the first page without one). A list that ends is the end of the iteration;
   * the paging of the node that cannot reach the rest is the `InvalidRequest` of {@link nextPage}.
   */
  async *pages<K extends IndexerPagedOperation>(
    operation: K,
    args?: IndexerOperations[K]["args"],
  ): AsyncGenerator<IndexerOperations[K]["answer"], void, undefined> {
    let current: IndexerOperations[K]["args"] = args ?? ({} as IndexerOperations[K]["args"]);
    for (;;) {
      const answer = await this.request(operation, current);
      yield answer;
      const asked = (current as IdPageArgument).page;
      const next = nextPage(answer, asked);
      if (next === null) {
        return;
      }
      current = { ...current, page: next };
    }
  }

  /**
   * Reads the indexer's status again and judges it: the status is kept (the session's `reaches` and
   * `lag` speak of it) and returned. `WrongChain` for an indexer that now reports another chain,
   * `IndexerUnusable` for one that halted.
   */
  async refresh(): Promise<IdIndexerStatus> {
    const prepared = this.#session.status();
    const status = await this.#relays.sendTo(this.#url, asRequest(prepared.request), (answer: Answer) =>
      this.#session.acceptStatus(responseOf(answer)),
    );
    this.#status = status;
    this.#session.accept();
    return status;
  }

  /**
   * Makes sure the indexer has indexed `height` before a request that needs it: judged by the status
   * held, and when the indexer is behind, by the status read once more. `IndexerUnusable`
   * (`details.problem` `behind`, with `needed` and `indexed`) when it still is: the host decides
   * whether to ask later.
   */
  async ensureIndexed(height: IdHeight): Promise<void> {
    try {
      this.#session.reaches(height);
    } catch (error) {
      if (!isBehind(error)) {
        throw error;
      }
      await this.refresh();
      this.#session.reaches(height);
    }
  }

  /**
   * Opens the event stream, resuming at `cursor` (a first connection without one). Nothing is sent
   * until the first read of the result, which is an async iterable of the stream's outputs, in order,
   * each exactly once. The request is sent with the headers the state machine asks for
   * (`Accept: text/event-stream`, `Last-Event-ID`); an HTTP 429 on opening is waited out once; the
   * body is read as it arrives and every chunk is given to the state machine as it is.
   *
   * The iteration ends when the connection does. The stream's own error (a gap, a duplicate, an
   * event of another chain, ...) is thrown as `EventStreamError` after the outputs that came before
   * it, and a connection that breaks is thrown as `NodeUnavailable`. Either way
   * {@link IdEventStream.reconnect} then says where to resume and after how long; this class never
   * waits or reconnects by itself, the host decides.
   */
  events(cursor?: IdStreamCursor, options: IdEventStreamOptions = {}): IdEventStream {
    const make = (at?: IdStreamCursor): IdIndexerStream => this.#session.eventStream(at ?? cursor);
    return new IdEventStream(this.#relays, this.#url, make, options.signal);
  }
}

function sameCursor(left: IdStreamCursor, right: IdStreamCursor): boolean {
  return left.lastId === right.lastId && left.epoch === right.epoch;
}

function isBehind(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "Indexer" &&
    (error as { details?: { problem?: unknown } }).details?.problem === "behind"
  );
}

/**
 * One connection of the event stream, read as it arrives: an async iterable of {@link IdStreamOutput}
 * that can be read once.
 */
export class IdEventStream implements AsyncIterable<IdStreamOutput> {
  readonly #relays: Relays;
  readonly #url: string;
  readonly #make: (at?: IdStreamCursor) => IdIndexerStream;
  readonly #signal: AbortSignal | undefined;
  /** Ends the opening, the wait on a rate limit and the reading: aborted by `close()` and by the caller's signal. */
  readonly #abort = new AbortController();
  /** The state machine of the connection: a new one for each attempt to open it, since a refused opening ends it. */
  #stream: IdIndexerStream;
  /** The cursor right after the last output handed to the caller: what a resumption starts from. */
  #delivered: IdStreamCursor;
  #started = false;
  #partialDropped: boolean | undefined;

  /** @internal */
  constructor(relays: Relays, url: string, make: (at?: IdStreamCursor) => IdIndexerStream, signal: AbortSignal | undefined) {
    this.#relays = relays;
    this.#url = url;
    this.#make = make;
    this.#stream = make();
    this.#delivered = this.#stream.cursor;
    this.#signal = signal;
  }

  /** The request that opens the connection. */
  get request(): IdStreamRequest {
    return this.#stream.request;
  }

  /**
   * Where a new connection resumes: after the last output this iteration handed over, so an
   * iteration that was stopped partway through a chunk (a `break`, `close()`, an aborted signal)
   * resumes at the first event it did not hand over, with no gap and no duplicate.
   */
  get cursor(): IdStreamCursor {
    return this.#delivered;
  }

  /** The error that stopped the stream, if one did. */
  get error(): EventStreamError | null {
    return this.#stream.error;
  }

  /**
   * The advice for the next connection: valid at any time, final once the iteration has ended. Its
   * cursor and request are those of the last output handed over; the delay is the state machine's.
   */
  reconnect(): IdStreamReconnect {
    const advice = this.#stream.reconnect();
    if (sameCursor(advice.cursor, this.#delivered)) {
      return advice;
    }
    return { delayMs: advice.delayMs, cursor: this.#delivered, request: this.#make(this.#delivered).request };
  }

  /** Whether the end of the connection dropped a partial event; `undefined` while it is open or when none was opened. */
  get partialDropped(): boolean | undefined {
    return this.#partialDropped;
  }

  /**
   * Stops the stream, whenever it is: before the first read nothing is sent, while it opens the request
   * and the wait on a rate limit are cancelled, and while it is read the connection is closed and the
   * events already read are not delivered. The iteration ends without an error, and
   * {@link IdEventStream.cursor} names the last event that was delivered, so a resumption from it
   * misses none of the events that were not.
   */
  close(): void {
    this.#abort.abort();
  }

  [Symbol.asyncIterator](): AsyncIterator<IdStreamOutput> {
    // Refused here too, so that a caller that hands the stream on (`waitFinal`) learns it before it reads.
    this.#refuseSecondRead();
    return this.#read();
  }

  #refuseSecondRead(): void {
    if (this.#started) {
      throw new InvalidArgument("this event stream was already read: start another with IdIndexer.events");
    }
  }

  async *#read(): AsyncGenerator<IdStreamOutput, void, undefined> {
    this.#refuseSecondRead();
    this.#started = true;
    const signal = this.#abort.signal;
    // The caller's signal may outlive this stream: it is listened to only while the stream is read.
    const caller = this.#signal;
    const onCaller = (): void => this.#abort.abort();
    if (caller?.aborted === true) {
      this.#abort.abort();
    } else {
      caller?.addEventListener("abort", onCaller, { once: true });
    }
    try {
      if (signal.aborted) {
        return;
      }
      let attempts = 0;
      let body: StreamBody;
      try {
        body = await this.#relays.openStream(
          this.#url,
          asRequest(this.#stream.request),
          (answer: Answer) => {
            if (attempts > 0) {
              this.#stream = this.#make(this.#delivered);
            }
            attempts += 1;
            this.#stream.open(responseOf(answer));
          },
          signal,
        );
      } catch (error) {
        if (signal.aborted && isAbortShaped(error)) {
          return;
        }
        throw error;
      }
      signal.addEventListener("abort", () => body.cancel(), { once: true });
      const chunks = body.chunks[Symbol.asyncIterator]();
      try {
        for (;;) {
          if (signal.aborted) {
            return;
          }
          let step: IteratorResult<Uint8Array>;
          try {
            step = await chunks.next();
          } catch (error) {
            if (signal.aborted && isAbortShaped(error)) {
              return;
            }
            if (error instanceof IceRootError) {
              throw error;
            }
            // A connection that breaks is retriable; the state machine's own refusals are not.
            throw new NodeUnavailable(
              `the event stream broke: ${error instanceof Error ? error.message : String(error)}`,
              { url: this.#url },
              { cause: error },
            );
          }
          if (step.done === true) {
            return;
          }
          const pushed = this.#stream.push(step.value);
          for (const output of pushed.outputs) {
            if (signal.aborted) {
              return;
            }
            // Counted before the hand-over: a caller that stops here has handled this output.
            this.#delivered = output.cursor;
            yield output;
          }
          if (pushed.error !== null) {
            throw pushed.error;
          }
        }
      } finally {
        body.cancel();
        try {
          await chunks.return?.();
        } catch {
          // The body is not read further either way.
        }
        this.#partialDropped = this.#stream.end().partialDropped;
      }
    } finally {
      caller?.removeEventListener("abort", onCaller);
    }
  }
}

/** Whether `error` is what a transport raises when a request or a read is aborted. */
function isAbortShaped(error: unknown): boolean {
  if (error instanceof IceRootError) {
    return error.code === "NodeUnavailable" || error.code === "Timeout";
  }
  return error instanceof Error && error.name === "AbortError";
}
