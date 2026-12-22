// Compiled against the published declarations (dist/web/*.d.ts) through the package's exports, as
// an app sees them. Nothing here runs; the compiler checks the public types.

import {
  IceRootError,
  InvalidAddress,
  Mnemonic,
  VERSION,
  bindingsVersion,
  capabilitiesOf,
  init,
  initSync,
  isInitialized,
  profiles,
  type Capabilities,
  type ErrorCode,
  type NetworkProfile,
  type PhraseCheck,
  type Transport,
} from "@iceroot-network/sdk";
import {
  BreaksRules,
  VoteRules,
  VoteSnapshot,
  check,
  select,
  split,
  validateVote,
  type Mode,
  type Reason,
  type SnapshotProblem,
  Selection,
} from "@iceroot-network/sdk/vote";
import * as keystore from "@iceroot-network/sdk/keystore";
import * as idFormats from "@iceroot-network/sdk/id";

export async function example(bytes: Uint8Array): Promise<string> {
  await init();
  await init(new URL("https://example.com/iceroot_sdk_bg.wasm"));
  initSync(bytes);

  const devnet: NetworkProfile = profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] });
  const capabilities: Capabilities = capabilitiesOf(devnet);
  const phrase: string = Mnemonic.generate();
  const feedback: PhraseCheck = Mnemonic.check(phrase);
  try {
    void Mnemonic.check("one two");
  } catch (error) {
    if (error instanceof IceRootError) {
      const code: ErrorCode = error.code;
      return code;
    }
  }
  return `${capabilities.has("transfer")} ${feedback.ok} ${VERSION} ${bindingsVersion()} ${isInitialized()} ${devnet.id}`;
}

export function votes(snapshot: VoteSnapshot, saved: string, mode: Mode, address: string): string {
  const rules: VoteRules = VoteRules.ICEROOT;
  let selection: Selection;
  try {
    selection = select(snapshot, { mode, account: address, rules, count: 20, draw: 0 });
  } catch (error) {
    if (error instanceof BreaksRules) {
      return error.problems.map((problem) => problem.reason).join(", ");
    }
    throw error;
  }
  const lines: string[] = selection.entries.flatMap((pick) => pick.reasons.map((reason: Reason) => reason.text));
  const drawn = selection.entries[0]?.reasons.find((reason) => reason.kind === "drawn");
  const weight: bigint | undefined = drawn?.kind === "drawn" ? drawn.totalWeight : undefined;
  const findings = check(Selection.deserialize(saved), snapshot);
  const problems = validateVote(split(["genesis_1", "genesis_2"]), rules, "ordinary");
  // Every reason the Rust library gives an InvalidSnapshot is one the type names.
  const snapshotProblems: SnapshotProblem[] = ["window", "no-seats", "no-block-time", "name", "duplicate-name", "duplicate-address", "inconsistent", "too-many-records"];
  return `${lines.length} ${weight} ${findings.length} ${problems.length} ${snapshotProblems.length} ${Selection.serialize(selection).length}`;
}

export function keys(phrase: string, password: Uint8Array, stored: Uint8Array | string): string {
  const bytes: Uint8Array = keystore.encrypt(phrase, password, "web");
  const header: keystore.KeystoreHeader = keystore.inspect(bytes);
  const opened: keystore.DecryptedPhrase = keystore.decrypt(stored, password, { maxMemoryKib: 65_536 });
  const words: 18 | 21 | 24 = opened.words;
  opened.phrase.fill(0);
  const upgrade: boolean = keystore.isWeakerThan(header, keystore.PRESETS.web);
  const text: string = keystore.armor(keystore.reencrypt(bytes, password, "web", { maxMemoryKib: 65_536 }));
  const changed: Uint8Array = keystore.changePassword(bytes, password, "new password", "web", { maxMemoryKib: 65_536 });
  try {
    keystore.decrypt(text, "wrong");
  } catch (error) {
    if (error instanceof keystore.WrongPasswordOrCorrupt || error instanceof keystore.Malformed) {
      return error.code;
    }
  }
  return `${words} ${upgrade} ${text.length} ${changed.length}`;
}

export async function idFormatsExample(phrase: string, network: string, transport: Transport): Promise<string> {
  await idFormats.initId();
  await idFormats.initId(new URL("https://example.com/iceroot_sdk_id_bg.wasm"));
  const loaded: boolean = idFormats.isIdInitialized();
  void loaded;
  const profile: NetworkProfile = profiles.idDevnet({ relays: ["http://127.0.0.1:4003/api"] });
  const key: idFormats.IdKey = idFormats.IdKey.fromPhrase(phrase, profile, { account: 0, index: 1 });
  const chain: idFormats.IdChain = idFormats.IdChain.load(profile, network);
  const sender: string = key.address(chain.hrp);
  const builder: idFormats.IdBuilder = idFormats.IdBuilder.create(chain, idFormats.FeeSchedule.firstMilestone(), sender, 1n, {
    memo: "hello",
    fee: { kind: "floor" },
  });
  const draft: idFormats.IdDraft = builder.transfer([{ address: sender, amount: idFormats.Root.parse("1.5") }]);
  const fee: bigint = draft.summary.fee;
  const signed: idFormats.IdTransaction = draft.sign(key);
  const read: idFormats.IdTransactionSummary = idFormats.IdTransaction.decode(signed.bytes).summary("tice");
  const burnt: idFormats.IdDraft = builder.burnAsset("ROOT", 5n);
  void burnt;
  const vote: idFormats.IdDraft = builder.vote([{ validator: "validatoraa", basisPoints: 500 }]);
  const relay: idFormats.IdRelay = await idFormats.IdRelay.connect(profile, "http://127.0.0.1:4003/api", { transport });
  const details: idFormats.IdAccountDetails = await relay.request("accountDetails", { address: sender });
  const facts: idFormats.SigningFacts = idFormats.signingFacts(details, [], relay.session.feeSchedule(), "transfer", signed.bytes.length, 1);
  const ofLocks: idFormats.FeeFloorDetail = { entries: 3 };
  const lockFloor: bigint = relay.session.feeSchedule().floor("time-lock-transfer", signed.bytes.length, 1, ofLocks);
  void lockFloor;
  try {
    idFormats.checkName(1, "alice");
    idFormats.IdAddress.bytes("tice", sender);
  } catch (error) {
    if (error instanceof idFormats.BuildRefused) {
      // The refusal as a value: branch on `problem`, and its fields are typed.
      const problem: idFormats.BuildRefusalProblem = error.problem;
      const refusal: idFormats.BuildRefusal = error.refusal;
      if (refusal.problem === "htlc-expiry-too-soon") {
        const expiry: number = refusal.expiry;
        const earliest: string = refusal.earliest;
        return `${problem} ${expiry} ${earliest}`;
      }
      if (refusal.problem === "burn-below-minimum") {
        const minimum: string = refusal.minimum;
        return minimum;
      }
      return error.code;
    }
    if (error instanceof idFormats.NodeError) {
      return error.code;
    }
    if (error instanceof InvalidAddress) {
      const problem: "checksum" | "length" | "wrong-network" | "format" = error.reason;
      return problem;
    }
  }
  key.release();
  return `${fee} ${read.kind} ${vote.id} ${facts.nonce} ${key.released}`;
}

async function historyViews(relay: idFormats.IdRelay, indexer: idFormats.IdIndexer) {
  const versions: readonly number[] | undefined = (await relay.request("networkOptions")).history_versions;
  const { block } = await relay.request("block", { historyVersion: 1 });
  const { transactions } = await indexer.request("searchTransactions", { historyVersion: 1 });
  const row = transactions[0]?.transaction;
  if (row && !idFormats.isBlockLevel(row)) {
    const activity = idFormats.readActivity(row);
    const bytes: number | null = activity.size;
    const status: "sealed" | "full" | undefined = activity.witnessStatus;
    const digest: string | undefined = activity.witnessDigest;
    const key: string | undefined = activity.carriedKey;
    const unsigned: string | undefined = row.metadata?.unsigned;
    const lookup = await relay.request("blockTransaction", {
      block: block.block_identifier, transaction: row.transaction_identifier.hash, includeRaw: true, historyVersion: 1,
    });
    if (lookup.transaction.metadata?.raw) idFormats.IdTransaction.decode(lookup.transaction, relay.session);
    return { versions, bytes, status, digest, key, unsigned, lag: indexer.status.sealing?.lag };
  }
  // @ts-expect-error Only history v1 is supported.
  relay.session.prepare("block", { historyVersion: 2 });
}
