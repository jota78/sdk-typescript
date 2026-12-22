/**
 * The vote selection library, exported as `@iceroot-network/sdk/vote`.
 *
 * A vote names validators with a share of the account's vote weight each, so wallets offer to fill
 * a vote in one of four modes, or leave it to the holder:
 *
 * - `diversity`, the recommended default, spreads the vote across rank bands first and declared
 *   operators, hosting providers and regions second, among the seated validators and the next 10
 *   by rank that are in good health;
 * - `reliability` favours validators with a strong production record over a 30-day window;
 * - `maximum-rewards` favours the highest measured payouts per unit of vote weight, at most two
 *   picks per declared operator;
 * - `support-newcomers` favours healthy validators just above and below the seat cutoff, at most
 *   two picks per declared operator;
 * - manual voting has no mode: {@link validateVote} checks the holder's own vote.
 *
 * Every function is a pure function of its arguments, computed by the SDK's Rust core in
 * WebAssembly: no I/O, no clock, no floating point. Anyone with the same snapshot, account, mode,
 * number of picks, vote rules, draw number and library version gets the same selection. The
 * library never recasts a vote: {@link check} only reports the picks that no longer meet their
 * criteria, and a new selection is the holder's to review and sign.
 *
 * Heights, days since registration, vote weights, payouts and draw weights are `bigint`;
 * everything else is a `number`.
 *
 * @module
 */

// Loads the core module in Node when this entry is imported alone.
import "./init.js";
import { call, parse } from "./internal/bindings.js";
import {
  DEFAULT_PICKS,
  RULE_PRESETS,
  candidateFromWire,
  decode,
  findingFromWire,
  selectionFromWire,
  selectWire,
  snapshotFromWire,
  toWire,
  type Wire,
} from "./internal/vote-wire.js";

/** One entry of a vote: a validator, by name, and its share in basis points. */
export interface VoteEntry {
  /** The validator's name. */
  readonly validator: string;
  /** The share in whole basis points (10,000 is the whole vote). */
  readonly basisPoints: number;
}

export * from "./vote-errors.js";
export { DEFAULT_PICKS, LIBRARY_VERSION, MAX_PICKS, MIN_PICKS, MODE_NAMES, MODES } from "./internal/vote-wire.js";

// ---- modes, rules and snapshots -------------------------------------------------------------

/** A vote mode: the preference an automatic selection follows. */
export type Mode = "diversity" | "reliability" | "maximum-rewards" | "support-newcomers";

/** Which names a network accepts for validators. */
export type NameRule =
  /** 1 to 20 of `a-z`, `0-9` and `!@$&_.`, not starting with `_` and not only digits (today's devnet). */
  | "solar-compatible"
  /** 1 to 20 lowercase letters `a-z` (IceRoot's formats). */
  | "lowercase-letters";

/** A network's vote rules, as the node enforces them. */
export interface VoteRules {
  /** The fewest entries of a vote that is not empty. */
  readonly minEntries: number;
  /** The most entries of a vote. */
  readonly maxEntries: number;
  /** The largest share of one entry, in basis points. */
  readonly maxEntryBasisPoints: number;
  /** The largest vote contents in bytes: one count byte, then per entry a length byte, the name and two bytes of basis points. */
  readonly maxBytes: number;
  /** Which names are validator names. */
  readonly names: NameRule;
  /** Whether a validator's account may vote. */
  readonly validatorsMayVote: boolean;
}

/** The vote rules of a network. */
export const VoteRules = Object.freeze({
  /** IceRoot from its genesis: 20 to 53 entries of at most 500 basis points each, 1,280 bytes, lowercase names, no vote from a validator's account. */
  ICEROOT: RULE_PRESETS.ICEROOT,

  /** Today's devnet formats: 1 to 53 entries, any share, 1,024 bytes, the devnet's names, and validators may vote. */
  SOLAR_COMPATIBLE: RULE_PRESETS.SOLAR_COMPATIBLE,
});

/** A validator's registration status. */
export type ValidatorStatus = "active" | "standby" | "resigned-temporary" | "resigned-permanent";

/** Where a snapshot's data comes from. */
export type SnapshotSource =
  /** An indexer that keeps windowed production, penalties, declarations and measured payouts. */
  | "indexer"
  /** A node's API, which has lifetime counters only: see the relay-form snapshot of the library. */
  | "relay-approximate";

/** What a selection knows about one validator. Fields a source cannot supply are `null`. */
export interface ValidatorRecord {
  /** The validator's name, which a vote names. */
  readonly name: string;
  /** The validator's account address. */
  readonly address: string;
  /** Rank by vote weight (1 is first), or `null` when it has none, as for a resigned validator. */
  readonly rank: number | null;
  /** Whether the validator holds a seat. */
  readonly seated: boolean;
  /** Registration status. */
  readonly status: ValidatorStatus;
  /** The height of the registration. */
  readonly registeredHeight: bigint | null;
  /** Days with a seat in the 30-day window. */
  readonly seatedDaysInWindow: number | null;
  /** Vote weight in base units. */
  readonly voteWeight: bigint;
  /** Number of voting accounts. */
  readonly voters: number;
  /** Slots forged against slots assigned over the window (lifetime counts in a relay snapshot). */
  readonly production: { readonly forged: number; readonly assigned: number } | null;
  /** Penalties from the chain's record. */
  readonly penalties: {
    readonly jailedInWindow: boolean;
    readonly equivocationInWindow: boolean;
    readonly ever: boolean;
  } | null;
  /** The validator's own declarations: statements, not verified facts. The region comes from the country. */
  readonly declarations: {
    readonly operator?: string | null;
    readonly hosting?: string | null;
    /** An ISO 3166-1 alpha-2 code. */
    readonly country?: string | null;
    /** Whether every required declaration is present. */
    readonly complete: boolean;
  } | null;
  /** Payouts to voters as the indexer measures them, never as declared, per unit of vote weight over the window. */
  readonly payouts: { readonly perUnitWeight: bigint; readonly intervals: number } | null;
  /** The share of the vote weight from accounts the validator's account funded directly, in basis points. */
  readonly selfFundedWeightBp: number | null;
}

/** The input of every selection: validator data at one height. */
export interface VoteSnapshot {
  /** The height the data describes. Rounded down to its election interval, it seeds the draw. */
  readonly height: bigint;
  /** The window of the windowed data, in days: always 30. */
  readonly windowDays: number;
  /** The number of seats. */
  readonly seats: number;
  /** The target block time, in seconds, to turn heights into days. */
  readonly blockTimeSeconds: number;
  /** Where the data comes from; every selection records it. */
  readonly source: SnapshotSource;
  /** One record per registered validator, in any order. */
  readonly records: readonly ValidatorRecord[];
}

/** Snapshots of validator data. */
export const VoteSnapshot = Object.freeze({
  /** The window of windowed data, in days. */
  WINDOW_DAYS: 30,

  /**
   * Checks a snapshot as every function of the library does before using it: a 30-day window,
   * seats and a block time, at most 10,000 records (`too-many-records`), unique valid names and
   * addresses, and consistent records. Throws `InvalidSnapshot` with the problem.
   */
  validate(snapshot: VoteSnapshot): void {
    voteCall("validateSnapshot", toWire(snapshot));
  },

  /** The snapshot as JSON text, heights and weights as decimal strings, for storing or sending to a worker. */
  serialize(snapshot: VoteSnapshot): string {
    return toWire(snapshot);
  },

  /** A snapshot from {@link VoteSnapshot.serialize}'s text. Throws `InvalidArgument` for text of another shape. */
  deserialize(text: string): VoteSnapshot {
    return decode(text, "a vote snapshot", snapshotFromWire);
  },
});

/** Whether an account may vote under rules that forbid validators to vote. */
export type Voter =
  /** An ordinary account, or a validator's account after it resigned for good. */
  | "ordinary"
  /** A validator's account, including one resigned for now. */
  | "validator";

/** Whether the account `address` may vote as `snapshot` shows it: `validator` when it belongs to a validator that has not resigned for good. */
export function voterOf(snapshot: VoteSnapshot, address: string): Voter {
  return voteCall("voter", toWire(snapshot), address) as Voter;
}

// ---- selections -----------------------------------------------------------------------------

/** A grouping that Diversity spreads a vote across. */
export type Dimension = "operator" | "hosting" | "region" | "rank-band";

type Described<K extends string, F = object> = { readonly kind: K } & { readonly [P in keyof F]: F[P] } & {
  /**
   * The plain English sentence for the review screen. Declared names (operator, hosting provider)
   * appear quoted, as the validator's own statements, written as Rust writes a string literal:
   * control, invisible and direction characters, every space but the ASCII space, quotes and
   * backslashes are escaped (`\u{202e}`, `\n`, `\"`), and so is every space of a run of two or
   * more ASCII spaces (`\u{20}`), so no name can rearrange its sentence or set text apart with
   * blank space. Show each sentence on one line, or wrap it with the continuation indented.
   */
  readonly text: string;
};

/** One reason a validator was picked or meets a mode's criteria, with its values and a sentence. */
export type Reason =
  | Described<"drawn", { pool: Mode; step: number; candidates: number; weight: bigint; totalWeight: bigint }>
  | Described<"top-up", { mode: Mode; modePicks: number }>
  | Described<"status", { status: ValidatorStatus; rank: number | null; seated: boolean }>
  | Described<"production", { forged: number; assigned: number; approximate: boolean }>
  | Described<"no-production-record">
  | Described<"no-penalties-in-window">
  | Described<"no-penalties-ever">
  | Described<"no-penalty-record">
  | Described<"seated-days", { days: number }>
  /** Days since the registration: a `bigint`, as heights are. */
  | Described<"registered-days", { days: bigint }>
  | Described<"declarations-complete">
  | Described<"group", { dimension: Dimension; value: string | null; earlierPicks: number }>
  | Described<"measured-payouts", { perUnitWeight: bigint; intervals: number; ofBestPpm: number }>
  | Described<"operator-picks", { operator: string | null; picks: number; maximum: number }>
  | Described<"near-cutoff", { rank: number; seats: number }>
  | Described<"self-funded-weight", { basisPoints: number }>
  | Described<"chosen-by-holder">;

/** One criterion a validator fails, with its values and a sentence. */
export type Shortfall =
  | Described<"not-in-snapshot">
  | Described<"resigned", { status: ValidatorStatus }>
  | Described<"penalized-in-window", { jailed: boolean; equivocation: boolean }>
  | Described<"penalized-ever">
  | Described<"low-production", { forged: number; assigned: number; minimumBp: number }>
  | Described<"no-production-record">
  | Described<"too-few-seated-days", { days: number | null; minimum: number }>
  | Described<"registered-too-recently", { days: bigint | null; minimum: number }>
  | Described<"declarations-incomplete">
  | Described<"no-measured-payouts">
  | Described<"not-seated">
  | Described<"no-rank">
  | Described<"not-near-cutoff", { rank: number; seats: number }>
  | Described<"far-below-cutoff", { rank: number; seats: number; ranksBelow: number }>
  | Described<"operator-cap", { operator: string | null; maximum: number }>;

/** Where a pick came from. */
export type PickSource =
  /** Drawn from the mode's pool. */
  | "mode"
  /** Drawn from Diversity's pool because the mode's pool was too small. */
  | "top-up"
  /** Chosen by the holder on the review screen; the library never makes such picks. {@link check} judges them by their registration only. */
  | "holder";

/** One pick of a selection. */
export interface Pick {
  /** The validator's name. */
  readonly validator: string;
  /** Its share, in basis points. */
  readonly basisPoints: number;
  /** Where it came from. */
  readonly source: PickSource;
  /** The step at which it was drawn, from 1. */
  readonly step: number;
  /** Why it was picked: the criteria it meets, its groups and its chance at the step it was drawn. */
  readonly reasons: readonly Reason[];
}

/** A selection: the picks of one draw, with everything needed to reproduce and explain it. */
export interface Selection {
  /** {@link LIBRARY_VERSION} at the time of the draw. */
  readonly libraryVersion: string;
  readonly mode: Mode;
  /** The voting account's address. */
  readonly account: string;
  /** The snapshot's height. */
  readonly snapshotHeight: bigint;
  /** The snapshot's source; `relay-approximate` means production figures are lifetime counts. */
  readonly snapshotSource: SnapshotSource;
  /** The draw number: 0 first, one more for each "draw again". */
  readonly draw: number;
  /** The number of picks requested; more than the entries when that many did not fit the vote rules. */
  readonly requested: number;
  /** The vote rules the selection keeps within. */
  readonly rules: VoteRules;
  /** The seed, 64 hex digits. */
  readonly seed: string;
  /** Validators that met the mode's criteria. */
  readonly pool: number;
  /** Picks added from Diversity because the mode's pool was too small. */
  readonly toppedUp: number;
  /** The picks, in the protocol's canonical order. */
  readonly entries: readonly Pick[];
  /** The vote to sign: the picks' names and shares, in the canonical order, for `net.build.vote`. */
  readonly vote: readonly VoteEntry[];
  /** The sentence to show when fewer picks than requested fit the vote rules, else `null`. */
  readonly sizeNotice: string | null;
  /** The sentence to show when the selection was topped up from Diversity, else `null`. */
  readonly topUpNotice: string | null;
}

/** What to select. */
export interface SelectRequest {
  readonly mode: Mode;
  /** The voting account's address; part of the seed. */
  readonly account: string;
  /** The network's vote rules, such as {@link VoteRules.ICEROOT}. */
  readonly rules: VoteRules;
  /** The number of picks, from 20 to 53; {@link DEFAULT_PICKS} by default. */
  readonly count?: number;
  /** The draw number: 0 by default, one more for each "draw again". */
  readonly draw?: number;
}

/**
 * A selection of `request.count` validators (20 by default) from `snapshot` in `request.mode`,
 * drawn one at a time from the mode's pool and seeded by the account, the mode, the snapshot's
 * election interval and the draw number. When the mode's pool is too small, the rest comes from
 * Diversity and `topUpNotice` says so; when long names do not all fit the rules' byte limit, the
 * selection keeps the longest start of the draw that fits and `sizeNotice` says so.
 *
 * Throws `InvalidPickCount`, `InvalidSnapshot`, `ValidatorCannotVote` (the account belongs to a
 * validator that has not resigned for good), `NotEnoughValidators`, `DoesNotFit` (fewer than the
 * minimum fit the rules) or `BreaksRules` (the rules do not fit the snapshot's names or shares).
 */
export function select(snapshot: VoteSnapshot, request: SelectRequest): Selection {
  return selectionFromWire(parse<Wire>(voteCall("select", toWire(snapshot), selectWire(request, DEFAULT_PICKS))));
}

/** One validator judged by one mode. */
export interface Candidate {
  readonly validator: string;
  /** Whether it meets the mode's criteria. */
  readonly eligible: boolean;
  /** Its weight in the draw when eligible, else 0. Diversity's weight is before the spread, the same for every candidate. */
  readonly weight: bigint;
  /** The criteria it meets, with their values. */
  readonly reasons: readonly Reason[];
  /** The criteria it fails. */
  readonly shortfalls: readonly Shortfall[];
}

/** Every validator of `snapshot` judged by `mode`, in name order: for a screen that shows why a validator is or is not in a mode's pool. */
export function evaluate(snapshot: VoteSnapshot, mode: Mode): Candidate[] {
  return parse<Wire[]>(voteCall("evaluate", toWire(snapshot), mode)).map(candidateFromWire);
}

/** Whether one pick of a selection still meets its criteria. */
export interface Finding {
  readonly validator: string;
  readonly stillMeets: boolean;
  /** The criteria it meets. */
  readonly reasons: readonly Reason[];
  /** The criteria it no longer meets; empty when it still meets them. */
  readonly shortfalls: readonly Shortfall[];
  /** One line: what it no longer meets, or that it still meets its criteria. */
  readonly why: string;
}

/** The part of a selection {@link check} reads: its mode, and each pick's name, source and step. */
export interface CheckedSelection {
  readonly mode: Mode;
  readonly entries: readonly { readonly validator: string; readonly source: PickSource; readonly step: number }[];
}

/**
 * Each pick of an earlier selection checked against a newer snapshot, in the selection's order.
 * A mode pick is judged by the selection's mode, a top-up pick by Diversity, and a holder's pick by
 * its registration only. Nothing is changed: the wallet tells the holder which picks no longer
 * meet their criteria and may offer a new selection, which the holder reviews and signs.
 */
export function check(selection: CheckedSelection, snapshot: VoteSnapshot): Finding[] {
  const wire = {
    mode: selection.mode,
    entries: selection.entries.map(({ validator, source, step }) => ({ validator, source, step })),
  };
  return parse<Wire[]>(voteCall("check", toWire(wire), toWire(snapshot))).map(findingFromWire);
}

/** What is wrong with a vote: `reason` and its values. */
export type ProblemDetails =
  | { readonly reason: "validator-account" }
  | { readonly reason: "too-few-entries"; readonly count: number; readonly minimum: number }
  | { readonly reason: "too-many-entries"; readonly count: number; readonly maximum: number }
  | { readonly reason: "name" | "duplicate" | "zero-share"; readonly validator: string }
  | { readonly reason: "share-too-large"; readonly validator: string; readonly basisPoints: number; readonly maximum: number }
  | { readonly reason: "sum"; readonly basisPoints: number }
  | { readonly reason: "too-large"; readonly bytes: number; readonly maximum: number };

/** A problem of a vote, with its sentence. */
export type Problem = ProblemDetails & { readonly text: string };

/**
 * What is wrong with a vote under `rules` for a `voter`, in a fixed order (the voter, the entry
 * count, each entry in turn, the total and the size); empty for a valid vote. An empty vote, which
 * withdraws every vote, is valid unless the rules forbid the voter to vote.
 */
export function validateVote(entries: readonly VoteEntry[], rules: VoteRules, voter: Voter = "ordinary"): Problem[] {
  const wire = entries.map(({ validator, basisPoints }) => ({ validator, basisPoints }));
  return parse<Problem[]>(voteCall("validate", toWire(wire), toWire(rules), voter));
}

/**
 * 10,000 basis points shared among `validators` in whole basis points, as evenly as possible: the
 * remainder goes one basis point each to the first validators of the list, and the entries come in
 * the protocol's canonical order. For manual voting. More than 10,000 validators throw
 * `InvalidVote`.
 */
export function split(validators: readonly string[]): VoteEntry[] {
  return parse<VoteEntry[]>(voteCall("split", toWire(validators)));
}

/** Selections as text. */
export const Selection = Object.freeze({
  /** The selection as JSON text, for storing it until the next {@link check}. */
  serialize(selection: Selection): string {
    return toWire(selection);
  },

  /** A selection from {@link Selection.serialize}'s text. Throws `InvalidArgument` for text of another shape. */
  deserialize(text: string): Selection {
    return decode(text, "a selection", selectionFromWire);
  },
});

// ---- the module ------------------------------------------------------------------------------

/** One of the vote library's functions in the module, which share one export. */
function voteCall(operation: string, first: string, second = "", third = ""): string {
  return call((module) => module.voteCall(operation, first, second, third));
}
