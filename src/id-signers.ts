/**
 * Which of a wallet's keys sign for an account, from the account's record on the chain.
 *
 * An account is not always signed by the key its address came from. After a key rotation the
 * account key is another key; with a second key every transaction needs both keys; a multisig
 * account needs a threshold of its members. The node's `accountDetails` answer says which keys the
 * account has (their ids, in the member numbering); {@link planSigners} refuses a record that is
 * malformed or names a member number or a key more than once (`InvalidArgument`), matches it with
 * the keys a wallet holds and answers the sender and the (member, key) pairs that sign, or refuses
 * with `BuildRefused` (problem `missing-signers`) when the keys held are not enough. A transaction
 * built with the plan is never one the node would refuse as `witness_members`, and a transaction
 * of a rotated account has the account's address as its sender, not the address of the key that
 * signs.
 *
 * The record is read at the confirmed height: a key operation still in the pool is not in it, so
 * read the details again once the operation is confirmed before you build the next transaction.
 *
 * @module
 */

import { InvalidArgument } from "./errors.js";
import { BuildRefused } from "./id-errors.js";
import type { Hrp, IdAccountDetails, IdBuilderOptions, IdKey, IdSigner } from "./id.js";
import { idCall } from "./internal/id-bindings.js";

/** The sender and the signers of an account's next transaction. */
export interface IdSignerPlan {
  /** The account's address: the sender of its transactions, whichever key signs. */
  readonly address: string;
  /** The state of the account's record: `none`, `key`, `key_and_second` or `multisig`. */
  readonly state: "none" | "key" | "key_and_second" | "multisig";
  /** The members that sign and the key of each, in increasing member order: for `IdDraft.sign`. */
  readonly signers: readonly IdSigner[];
  /** The builder options for these signers (`signers`, absent when the account key alone signs): spread into `IdBuilder.create`'s options, since the fee is worked out for exactly these witness entries. */
  readonly options: Pick<IdBuilderOptions, "signers">;
}

function missing(needed: string, state: string): BuildRefused {
  return new BuildRefused(`the keys held do not sign for this account (${state}): ${needed}; nothing was built`, {
    problem: "missing-signers",
    state,
    needed,
  });
}

/**
 * Matches the `keys` the wallet holds with the record of an account. `details` is the node's
 * `accountDetails` answer; `hrp` the address prefix of the network. The members that sign are:
 *
 * - `none` (no key on record, the account's first transaction): the key whose own address is the
 *   account's, as member 0;
 * - `key`: the key with the account key's id, as member 0 (the key of a rotation, whose address
 *   is another);
 * - `key_and_second`: the keys with the account key's id (member 0) and the second key's id
 *   (member 1), both;
 * - `multisig`: the keys with the ids of the members, the threshold's worth of them, lowest
 *   member numbers first.
 */
export function planSigners(details: IdAccountDetails | string, hrp: Hrp, keys: readonly IdKey[]): IdSignerPlan {
  let parsed: unknown;
  if (typeof details === "string") {
    try {
      parsed = JSON.parse(details);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new InvalidArgument(`the account details are not JSON: ${detail}`);
    }
  } else {
    parsed = details;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InvalidArgument("the account details have no address");
  }
  const record = parsed as Partial<IdAccountDetails>;
  const rawAddress = record.address;
  if (typeof rawAddress !== "string") {
    throw new InvalidArgument("the account details have no address");
  }
  if (typeof hrp !== "string") {
    throw new InvalidArgument('an address prefix is "tice" or "ice"');
  }
  const address = idCall((module) => module.idAddressText(hrp, module.idAddressBytes(hrp, rawAddress)));
  const authentication = record.authentication;
  if (typeof authentication !== "object" || authentication === null || Array.isArray(authentication)) {
    throw new InvalidArgument("the account details have no authentication");
  }
  if (typeof authentication.state !== "string") {
    throw new InvalidArgument("the authentication has no state");
  }
  if (!Array.isArray(keys)) {
    throw new InvalidArgument("keys is an array of keys");
  }
  const state = authentication.state;
  const held = (id: string): IdKey | undefined => {
    const wanted = id.toLowerCase();
    return keys.find((key) => key.keyId.toLowerCase() === wanted);
  };
  const need = (id: unknown, what: string): string => {
    if (typeof id !== "string") {
      throw new InvalidArgument(`the authentication of this state has no ${what}`);
    }
    return id;
  };

  let signers: IdSigner[];
  switch (state) {
    case "none": {
      const own = keys.find((key) => key.address(hrp) === address);
      if (own === undefined) {
        throw missing("the key of this address", state);
      }
      signers = [[0, own]];
      break;
    }
    case "key": {
      const account = held(need(authentication.key_id, "key_id"));
      if (account === undefined) {
        throw missing("the account key", state);
      }
      signers = [[0, account]];
      break;
    }
    case "key_and_second": {
      const accountId = need(authentication.key_id, "key_id");
      const secondId = need(authentication.second_key_id, "second_key_id");
      if (accountId.toLowerCase() === secondId.toLowerCase()) {
        throw new InvalidArgument("the account key and the second key are the same key");
      }
      const account = held(accountId);
      const second = held(secondId);
      if (account === undefined || second === undefined) {
        throw missing("the account key and the second key", state);
      }
      signers = [
        [0, account],
        [1, second],
      ];
      break;
    }
    case "multisig": {
      const threshold: unknown = authentication.threshold;
      const members: unknown = authentication.members;
      if (typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold < 1) {
        throw new InvalidArgument("the authentication has no threshold");
      }
      if (!Array.isArray(members)) {
        throw new InvalidArgument("the authentication has no members");
      }
      const found = new Map<number, IdKey>();
      const seenMembers = new Set<number>();
      const seenIds = new Set<string>();
      for (const entry of members) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          throw new InvalidArgument("a member has no number");
        }
        const item = entry as { readonly member?: unknown; readonly key_id?: unknown };
        const member = item.member;
        if (typeof member !== "number" || !Number.isInteger(member) || member < 0 || member > 255) {
          throw new InvalidArgument("a member has no number");
        }
        const keyId = item.key_id;
        if (typeof keyId !== "string") {
          throw new InvalidArgument("a member has no key id");
        }
        if (seenMembers.has(member)) {
          throw new InvalidArgument("a member number appears twice");
        }
        seenMembers.add(member);
        if (seenIds.has(keyId.toLowerCase())) {
          throw new InvalidArgument("a member key id appears twice");
        }
        seenIds.add(keyId.toLowerCase());
        const key = held(keyId);
        if (key !== undefined) {
          found.set(member, key);
        }
      }
      if (found.size < threshold) {
        throw missing(`${threshold} of the members' keys, ${found.size} held`, state);
      }
      signers = [...found.entries()]
        .sort(([a], [b]) => a - b)
        .slice(0, threshold)
        .map(([member, key]): IdSigner => [member, key]);
      break;
    }
    default:
      throw new InvalidArgument(`the authentication state ${JSON.stringify(state)} is not one this release knows`);
  }
  const members = signers.map(([member]) => member);
  const alone = members.length === 1 && members[0] === 0;
  return Object.freeze({
    address,
    state,
    signers: Object.freeze(signers),
    options: Object.freeze(alone ? {} : { signers: Object.freeze(members) }),
  });
}
