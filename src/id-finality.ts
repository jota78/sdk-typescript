/**
 * Finality on the IceRoot chain, exported with the rest of `@iceroot-network/sdk/id`.
 *
 * A network can enforce finality: a block at or below the finalized height is never reverted. On
 * such a network every block and every transaction in a block says whether it is final
 * (`finalized`), the network status gives the finalized height (`finalized_height`), and the
 * relay's `/finality/*` routes give the figures behind them. A network that does not enforce
 * finality has none of these members and this module never supplies one: a missing `finalized` is
 * not `false`, and a wait on such a network ends with the reason `notEnforced`.
 *
 * The routes are the relay's (the indexer answers them `not_supported`). They are prepared as the
 * other operations of {@link IdSession} are (`finalityStatus`, `finalityStall`,
 * `finalityValidator`, `finalityElection`, `finalityConfiguration`), and {@link IdRelay} has a
 * method for each. The wait for a transaction to be final is {@link IdRelay.waitFinal}: a loop
 * that owns the sleeping around {@link IdFinalityWait}, the state machine of the SDK, which never
 * sleeps. Nothing here proves finality to a client that does not trust its relay: the flag is the
 * relay's word.
 *
 * @module
 */

import { InvalidArgument } from "./errors.js";
import type { IdRequest, IdResponse } from "./id-call.js";
import { bodyBytes, pairsJson } from "./id-call.js";
import type { BlockIdentifier, IdIndexerSession, IdSession } from "./id.js";
import type { IdStreamOutput } from "./id-indexer.js";
import { parse } from "./internal/bindings.js";
import { errorFromCode } from "./internal/error-codes.js";
import { idCall, type IdFinalityWaitHandle } from "./internal/id-bindings.js";
import { indexerSessionHandle, relaySessionHandle } from "./internal/id-handles.js";
import { U16, uint, wire } from "./internal/id-wire.js";
import type { Hex } from "./types.js";

// ---- the answers of the finality routes --------------------------------------------------------

/** The tip an answer of a `/finality/*` route is of. */
export interface IdFinalityStamp {
  readonly block_identifier: BlockIdentifier;
  /** The tip's time in milliseconds since 1970. */
  readonly timestamp: number;
}

/** The recorder's five counters of the shadow period, each counted since the node started. */
export interface IdFinalityCounters {
  readonly tip_below_finalized: number;
  readonly prevote_unexpected: number;
  readonly contradicting_pairs: number;
  readonly branch_verdict_differs: number;
  readonly previous_forged_below_latest: number;
}

/** The answer of `/finality/status`: the figures of the node's finality tally at the tip, in both modes. */
export interface IdFinalityStatus extends IdFinalityStamp {
  /** `"shadow"` where the fields are lifted without the rules; `"enforced"` where the rules are in force. */
  readonly mode: "shadow" | "enforced";
  /** The highest height the node's tally holds final at the tip; it can step back after a branch switch above it. */
  readonly finalized_height: number;
  readonly expected_max_height_prevoted: number;
  readonly anchor: number;
  /** The tip's height less `finalized_height`. */
  readonly window_lag: number;
  readonly fields_from: boolean;
  readonly fields_from_height: number | null;
  /** `null` while no recorder of the shadow period runs (always, on a network that enforces finality). */
  readonly counters: IdFinalityCounters | null;
}

/** The level of the stall rule: the chain's own state, apart from the state of any connection to a relay. */
export type IdStallLevel = "ok" | "stalled" | "paused";

/** The answer of `/finality/stall`: the stamp and `enforced: false` alone on a network that does not enforce finality. */
export type IdFinalityStall =
  | (IdFinalityStamp & { readonly enforced: false })
  | (IdFinalityStamp & {
      readonly enforced: true;
      readonly level: IdStallLevel;
      /** The rounds from the round of the last advance of the finalized height to the tip's round. */
      readonly rounds_since_progress: number;
      /** The height of the last block whose application advanced the finalized height. */
      readonly last_finalized_at: number;
    });

/** The jail of a validator, while it lasts. */
export interface IdJail {
  readonly until_round: number;
  readonly withheld_until_round: number;
  readonly evidence_height: number;
}

/** A pending change of the set that names a validator. */
export interface IdPendingChange {
  readonly election_height: number;
  readonly role: "leaving" | "entering";
}

/**
 * The answer of `/finality/validator`. `seated` is the seat in the round of the tip, not the
 * `ranking.seated` of the `validator` route, which keeps its old meaning.
 */
export type IdFinalityValidator =
  | (IdFinalityStamp & { readonly enforced: false })
  | (IdFinalityStamp & {
      readonly enforced: true;
      readonly seated: boolean;
      readonly seated_rank: number | null;
      readonly ranking_rank: number | null;
      readonly eligible: boolean;
      readonly jailed: IdJail | null;
      readonly pending_change: IdPendingChange | null;
    });

/** One validator in the ranking of the election check. */
export interface IdElectionEntry {
  readonly address: string;
  readonly eligible: boolean;
  readonly seated: boolean;
}

/** The change of the set the block that opened the round recorded. */
export interface IdElectionChange {
  readonly election_height: number;
  readonly leaving: string;
  readonly entering: string;
}

/**
 * The answer of `/finality/election`: one page of the ranking of the tip's round. `ranking`,
 * `total_count` and `next_offset` are there only when the round was `checked`. The relay holds one
 * round: a reader of several pages compares the stamps and starts again when the round changed.
 */
export type IdFinalityElection =
  | (IdFinalityStamp & { readonly enforced: false })
  | (IdFinalityStamp & {
      readonly enforced: true;
      readonly round: number;
      readonly checked: boolean;
      readonly sequence: number;
      readonly ranking?: readonly IdElectionEntry[];
      readonly total_count?: number;
      readonly next_offset?: number;
      readonly change: IdElectionChange | null;
    });

/**
 * The answer of `/finality/configuration`: whether the milestone values enforce finality and, on a
 * network that does, the values in force. The finality capability is read from `rules_from`.
 */
export interface IdFinalityConfiguration extends IdFinalityStamp {
  readonly rules_from: boolean;
  readonly rules_from_height: number | null;
  readonly threshold?: number;
  readonly implied_vote_reach?: number;
  readonly seats_per_change?: number;
  readonly election_check_rounds?: number;
  readonly stall_alert_rounds?: number;
  readonly stall_pause_rounds?: number;
  readonly jail_election_checks?: number;
  readonly withheld_rounds?: number;
}

// ---- the members finality adds to the other answers --------------------------------------------
//
// Each member is there only on a network that enforces finality: on any other network, and for a
// transaction in the pool, it is absent, and it is never read as `false`.


/** The answer of `networkStatus`; `metadata.finalized_height` is there on a network that enforces finality. */
export interface IdStatusAnswer {
  readonly current_block_identifier: BlockIdentifier;
  readonly current_block_timestamp: number;
  readonly genesis_block_identifier: BlockIdentifier;
  readonly metadata: {
    readonly chain_id: number;
    readonly protocol_version: number;
    readonly software_version: string;
    readonly round: number;
    readonly seats: number;
    /** The height the node's tally holds final at the tip; absent on a network that does not enforce finality. */
    readonly finalized_height?: number;
    readonly [member: string]: unknown;
  };
  readonly [member: string]: unknown;
}

/** A transaction as the node shows it. `metadata.finalized` is there in a block of a network that enforces finality. */
export interface IdTransactionView {
  readonly transaction_identifier: { readonly hash: Hex };
  readonly operations: readonly Readonly<Record<string, unknown>>[];
  readonly metadata?: {
    readonly kind?: "transaction" | "block";
    /** Original byte length, omitted when it cannot be recovered. */
    readonly size?: number;
    /** Signed bytes when requested and available. Never present on a sealed transaction. */
    readonly raw?: Hex;
    readonly witness?: readonly Readonly<Record<string, unknown>>[];
    readonly witness_status?: "sealed" | "full";
    /** Unsigned bytes from history v1. These cannot be submitted as a signed transaction. */
    readonly unsigned?: Hex;
    readonly witness_digest?: Hex;
    readonly carried_key?: Hex;
    /** Whether the block is at or below the finalized height; absent in the pool and on a network that does not enforce finality. */
    readonly finalized?: boolean;
    readonly [member: string]: unknown;
  };
  readonly [member: string]: unknown;
}

/** The answer of `blockTransaction` and `mempoolTransaction`. */
export interface IdTransactionAnswer {
  readonly transaction: IdTransactionView;
  readonly [member: string]: unknown;
}

/** The answer of `block`. `block.metadata.finalized` is there on a network that enforces finality. */
export interface IdBlockAnswer {
  readonly block: {
    readonly block_identifier: BlockIdentifier;
    readonly parent_block_identifier: BlockIdentifier;
    readonly timestamp: number;
    readonly transactions: readonly IdTransactionView[];
    readonly metadata: {
      /** Whether the block is at or below the finalized height; absent on a network that does not enforce finality. */
      readonly finalized?: boolean;
      readonly [member: string]: unknown;
    };
    readonly [member: string]: unknown;
  };
  readonly [member: string]: unknown;
}

// ---- the wait ----------------------------------------------------------------------------------

/** What the wait is asked to fetch next. */
export type IdWaitWant = "pool" | "locate" | "status" | "inBlock";

/** What {@link IdFinalityWait} says after each answer. */
export type IdWaitStep =
  /** Send this request, when the host's schedule says so, and give the answer back. `retryAfterSeconds`: a rate limit that named a wait. */
  | {
      readonly next: "ask";
      readonly want: Exclude<IdWaitWant, "inBlock">;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly next: "ask";
      readonly want: "inBlock";
      readonly block: BlockIdentifier;
      readonly retryAfterSeconds?: number;
    }
  /** The transaction is final in this block: its own view, read in its block, says so. */
  | { readonly next: "final"; readonly block: BlockIdentifier }
  /** The network does not enforce finality: there is nothing to wait for. */
  | { readonly next: "stop"; readonly reason: "notEnforced" }
  /** An error that repeating the request does not mend. */
  | {
      readonly next: "stop";
      readonly reason: "failed";
      readonly error: { readonly code: string; readonly message: string; readonly details: Readonly<Record<string, unknown>> };
    };

/** What the wait knows, for a host that shows it. */
export interface IdWaitProgress {
  /** The block the transaction was found in, if it was. */
  readonly block: BlockIdentifier | null;
  /** The last finalized height the wait was given; a status answer replaces it, so it can step back. */
  readonly finalizedHeight: number | null;
  /** The last stall state given to the wait: the chain's own state, apart from the state of any connection. */
  readonly stall:
    | null
    | { readonly enforced: false }
    | {
        readonly enforced: true;
        readonly level: IdStallLevel;
        readonly roundsSinceProgress: number;
        readonly lastFinalizedAt: number;
      };
}

/**
 * The wait for one transaction to be final, as a state machine the host drives. It holds no
 * connection and no clock and never sleeps: it says what to ask next ({@link IdFinalityWait.next}),
 * gives the request ({@link IdFinalityWait.request}) and reads each answer
 * ({@link IdFinalityWait.feed}); how long to wait between two requests and when to give up are the
 * host's. {@link IdRelay.waitFinal} is the loop that does it with a transport.
 *
 * A transaction is final only when its own view, read in its block, says `finalized`. The
 * finalized height only tells the wait when to read it again. A block that was replaced is noticed
 * when the finalized height reaches the block, when the tip is below it, or on a `block.finalized`
 * event at or above it; until then the wait keeps naming the block it last read, which is a delay
 * and never a wrong answer.
 *
 * The relay has no route from a transaction's id to its block: once the pool lets go of the
 * transaction the step `locate` asks an indexer's `searchTransactions`. A host without an indexer
 * starts with the block it knows ({@link IdFinalityWait.inBlock}).
 */
export class IdFinalityWait {
  readonly #handle: IdFinalityWaitHandle;

  private constructor(handle: IdFinalityWaitHandle) {
    this.#handle = handle;
  }

  /** A wait for `transaction` (64 hex digits), whose block is not known: it is looked for in the pool, then in a block. */
  static start(transaction: Hex): IdFinalityWait {
    return new IdFinalityWait(idCall((module) => new module.IdFinalityWait(transaction)));
  }

  /** A wait for `transaction`, whose block is known. */
  static inBlock(transaction: Hex, block: BlockIdentifier): IdFinalityWait {
    return new IdFinalityWait(idCall((module) => module.IdFinalityWait.inBlockOf(transaction, wire(block))));
  }

  /** What to ask next, or the end of the wait. */
  next(): IdWaitStep {
    return parse<IdWaitStep>(idCall(() => this.#handle.next()));
  }

  /** What the wait knows. */
  get progress(): IdWaitProgress {
    return parse<IdWaitProgress>(idCall(() => this.#handle.progress()));
  }

  /**
   * The request for the step `pool`, `inBlock` or `status`, to send to the relay `session` is held
   * to. Refused with `RelayNotChecked` until the session accepted the relay's configuration, and
   * with `InvalidArgument` for the step `locate` (see {@link IdFinalityWait.requestLocate}) and for
   * a wait that is over.
   */
  request(session: IdSession): IdRequest {
    const handle = relaySessionHandle(session);
    if (handle === undefined) {
      throw new InvalidArgument("the session is not a relay session of this package");
    }
    return Object.freeze(parse<IdRequest>(idCall(() => this.#handle.request(handle))));
  }

  /** The request for the step `locate`, to send to the indexer `session` is held to. */
  requestLocate(session: IdIndexerSession): IdRequest {
    const handle = indexerSessionHandle(session);
    if (handle === undefined) {
      throw new InvalidArgument("the session is not an indexer session of this package");
    }
    return Object.freeze(parse<IdRequest>(idCall(() => this.#handle.requestLocate(handle))));
  }

  /**
   * Gives the wait the answer to the request that is outstanding, undecoded, as the transport got
   * it. An answer that is an error of the node is not thrown: the wait says what it ends, and a
   * rate limit that named a wait is `retryAfterSeconds` of the next step.
   */
  feed(response: IdResponse): IdWaitStep {
    const status = uint(response.status, U16, "the status");
    return parse<IdWaitStep>(idCall(() => this.#handle.feed(status, pairsJson(response.headers), bodyBytes(response.body))));
  }

  /** A `block.finalized` event of the indexer's stream (its `data`): a block at or above the transaction's makes the wait read it again. */
  finalizedBlock(data: unknown): IdWaitStep {
    return parse<IdWaitStep>(idCall(() => this.#handle.finalizedBlock(typeof data === "string" ? data : wire(data))));
  }

  /** An answer of `finalityStall`, kept for {@link IdFinalityWait.progress}; a stall ends nothing. */
  stall(answer: IdFinalityStall | string): void {
    idCall(() => this.#handle.stall(typeof answer === "string" ? answer : wire(answer)));
  }
}

/** What {@link waitFinal} needs of a relay: its session and the means to send a prepared request and get the answer undecoded. {@link IdRelay} is one. */
export interface IdFinalityRelay {
  readonly session: IdSession;
  exchange(request: IdRequest): Promise<IdResponse>;
}

/** What {@link waitFinal} needs of an indexer: its session and the same means. {@link IdIndexer} is one. */
export interface IdFinalityIndexer {
  readonly session: IdIndexerSession;
  exchange(request: IdRequest): Promise<IdResponse>;
}

/** Options of {@link IdRelay.waitFinal}. */
export interface IdWaitFinalOptions {
  /** The block the transaction is known to be in (from the answer of a submission's event or an earlier read); otherwise the wait looks in the pool first. */
  readonly block?: BlockIdentifier;
  /** Asked where the transaction is once the pool has let go of it. Without it, and without `block`, the wait ends with the reason `blockUnknown` at that point: the relay has no route from a transaction's id to its block. */
  readonly indexer?: IdFinalityIndexer;
  /**
   * An event stream of the indexer for this wait alone ({@link IdIndexer.events}): its
   * `block.finalized` events wake the wait and make it read the transaction again. The wait carries
   * on by polling when the stream ends or fails. A stream can be read once and the wait reads it:
   * its events reach nobody else, and it ends when the wait is over. A stream that was already read
   * is refused with `InvalidArgument` before any request.
   */
  readonly events?: AsyncIterable<IdStreamOutput>;
  /** The time between two requests, in milliseconds (0 to 2^31 - 1); 2,000 by default. A rate limit that names a longer wait is waited out, up to a minute. */
  readonly intervalMs?: number;
  /** The longest the wait lasts, in milliseconds, a request in flight included; none by default. The wait then ends with the reason `timeout`; an answer that arrives after it is not used. */
  readonly timeoutMs?: number;
  /** Ends the wait with the signal's reason (an `AbortError` when it names none). */
  readonly signal?: AbortSignal;
  /** Called after each answer was read. */
  readonly onProgress?: (progress: IdWaitProgress, step: IdWaitStep) => void;
  /** How the wait sleeps; by default a timer that an abort cancels. For tests and hosts with a clock of their own. */
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * How a wait ended without the transaction being final: `notEnforced` (the network does not
 * enforce finality), `blockUnknown` (the pool let go of the transaction and nothing says where it is
 * now), or `timeout`.
 */
export type IdWaitEnd = "notEnforced" | "blockUnknown" | "timeout";

/** The result of a wait: the block the transaction is final in, or why the wait ended. */
export type IdWaitFinalResult =
  | { readonly final: true; readonly block: BlockIdentifier; readonly progress: IdWaitProgress }
  | { readonly final: false; readonly reason: IdWaitEnd; readonly progress: IdWaitProgress };

const DEFAULT_INTERVAL_MS = 2_000;
const MAX_TIMER_MS = 2_147_483_647;
/** The longest wait a node's rate limit is honoured for, as the transports do for their own retries: one minute. */
const MAX_RETRY_WAIT_MS = 60_000;

function defaultSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortReason(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.min(milliseconds, MAX_TIMER_MS));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortReason(signal: AbortSignal | undefined): unknown {
  const reason: unknown = signal?.reason;
  return reason ?? new DOMException("the wait was aborted", "AbortError");
}

/**
 * The answer of `pending`, or `undefined` when `deadline` (a `Date.now()` value) comes first; the
 * signal's reason is thrown when it aborts first. An answer or a failure of `pending` that comes
 * later is dropped, and its failure is not reported as unhandled.
 */
function untilDeadlineOrAbort(pending: Promise<IdResponse>, deadline: number, signal: AbortSignal | undefined): Promise<IdResponse | undefined> {
  if (deadline === Number.POSITIVE_INFINITY && signal === undefined) {
    return pending;
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      done();
      reject(abortReason(signal));
    };
    if (signal?.aborted === true) {
      pending.catch(() => undefined);
      reject(abortReason(signal));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (deadline !== Number.POSITIVE_INFINITY) {
      // A timer holds at most 2^31 - 1 ms; a longer deadline checks again when it fires.
      const arm = (): void => {
        const left = deadline - Date.now();
        if (left <= 0) {
          done();
          resolve(undefined);
          return;
        }
        timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
      };
      arm();
    }
    pending.then(
      (response) => {
        done();
        resolve(response);
      },
      (failure: unknown) => {
        done();
        reject(failure);
      },
    );
  });
}

/**
 * Waits for `transaction` to be final, asking `relay` (and, for the step `locate`, the indexer of
 * the options) and sleeping between two requests. See {@link IdRelay.waitFinal}.
 *
 * @internal
 */
export async function waitFinal(relay: IdFinalityRelay, transaction: Hex, options: IdWaitFinalOptions = {}): Promise<IdWaitFinalResult> {
  const interval = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 0 || interval > MAX_TIMER_MS) {
    throw new InvalidArgument(`the interval is a whole number of milliseconds from 0 to ${MAX_TIMER_MS}`);
  }
  const timeout = options.timeoutMs;
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 0)) {
    throw new InvalidArgument("the timeout is a whole number of milliseconds");
  }
  const signal = options.signal;
  const sleep = options.sleep ?? defaultSleep;
  const wait = options.block === undefined ? IdFinalityWait.start(transaction) : IdFinalityWait.inBlock(transaction, options.block);
  const deadline = timeout === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeout;

  // The events wake the sleep and are handed to the wait between two requests.
  const notices: unknown[] = [];
  let wake: (() => void) | undefined;
  const woken = (): Promise<void> =>
    new Promise((resolve) => {
      wake = resolve;
    });
  let reading: AsyncIterator<IdStreamOutput> | undefined;
  if (options.events !== undefined) {
    const iterator = options.events[Symbol.asyncIterator]();
    reading = iterator;
    void (async () => {
      try {
        for (;;) {
          const item = await iterator.next();
          if (item.done === true) {
            return;
          }
          if (item.value.kind === "event" && item.value.name === "block.finalized") {
            notices.push(item.value.data);
            wake?.();
          }
        }
      } catch {
        // A stream that ends or fails only costs the wait its early wake-up: it polls anyway.
      }
    })();
  }

  const end = (reason: IdWaitEnd): IdWaitFinalResult => ({ final: false, reason, progress: wait.progress });
  try {
    for (;;) {
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      let step = wait.next();
      for (let notice = notices.shift(); notice !== undefined; notice = notices.shift()) {
        step = wait.finalizedBlock(notice);
      }
      if (step.next === "final") {
        return { final: true, block: step.block, progress: wait.progress };
      }
      if (step.next === "stop") {
        if (step.reason === "notEnforced") {
          return end("notEnforced");
        }
        throw errorFromCode(step.error.code, step.error.message, { ...step.error.details });
      }
      if (Date.now() >= deadline) {
        return end("timeout");
      }
      let pending: Promise<IdResponse>;
      if (step.want === "locate") {
        if (options.indexer === undefined) {
          return end("blockUnknown");
        }
        pending = options.indexer.exchange(wait.requestLocate(options.indexer.session));
      } else {
        pending = relay.exchange(wait.request(relay.session));
      }
      // The deadline and the signal bind the request in flight too: a slow relay does not hold the
      // wait past either, and an answer that comes after the deadline is not taken as the result.
      const response = await untilDeadlineOrAbort(pending, deadline, signal);
      if (response === undefined || Date.now() >= deadline) {
        return end("timeout");
      }
      step = wait.feed(response);
      options.onProgress?.(wait.progress, step);
      // The next turn ends the wait when the step is not a request, and when it needs the block that no
      // indexer was given to say: no pause comes before that end.
      if (step.next !== "ask" || (step.want === "locate" && options.indexer === undefined)) {
        continue;
      }
      // A first request goes at once; after each answer the host's pace applies, or the node's when it asked for more (up to a minute).
      const pause = Math.max(interval, Math.min((step.retryAfterSeconds ?? 0) * 1_000, MAX_RETRY_WAIT_MS));
      const remaining = deadline - Date.now();
      if (notices.length === 0 && pause > 0) {
        await Promise.race([sleep(Math.min(pause, Math.max(remaining, 0)), signal), woken()]);
      }
    }
  } finally {
    // Stops reading the stream, which ends it; a read that is waiting for its next event ends with that event.
    void reading?.return?.()?.catch(() => undefined);
  }
}
