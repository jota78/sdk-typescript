// src/Send.tsx
import { useRef, useState } from "react";
import { FeeSchedule, IdBuilder, Root, type Hrp, type IdDraft, type IdKey, type IdSubmitAnswer } from "@iceroot-network/sdk/id";
import type { Session } from "./chain";

const UNKNOWN = "No clear answer: the node may have received the transfer. Press again to send the same one. It is applied only once.";
const REFUSED_LATER = "The node refuses the transfer now, but it may have received it before. Look at the account's activity before you send again.";

/** Whether the node clearly said it did not take the submission: a rate limit, or an error below HTTP 500. */
function notTaken(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, details } = error as { code?: unknown; details?: { status?: unknown } };
  const status = details?.status;
  return code === "RateLimited" || (code === "Node" && typeof status === "number" && status >= 400 && status < 500);
}

/** Classifies a single-transaction submit answer for `id`; anything that does not name it stays unknown. */
function submitOutcome(answer: IdSubmitAnswer, id: string): "sent" | "refused" | "unknown" {
  if (answer.accepted.some((entry) => entry.hash === id)) return "sent";
  if (answer.excess.some((entry) => entry.transaction_identifier.hash === id)) return "refused";
  const invalid = answer.invalid.find((entry) => entry.index === 0);
  if (invalid === undefined) return "unknown";
  const refusal = invalid.error.details?.["refusal"];
  const hash = invalid.transaction_identifier?.hash;
  if (refusal === "already_in_pool" || refusal === "already_confirmed") {
    return hash === id ? "sent" : "unknown";
  }
  return hash === undefined || hash === id ? "refused" : "unknown";
}

/** A signed transfer the node may have: its confirmed draft and the signed bytes. */
export interface OpenTransfer {
  readonly draft: IdDraft;
  readonly hex: string;
}

export function Send({ session, keyOf, openTransfers }: { session: Session; keyOf: IdKey; openTransfers: Map<string, OpenTransfer> }) {
  const { relay, chain } = session;
  const address = keyOf.address(chain.hrp);
  const kept = openTransfers.get(address) ?? null;
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [draft, setDraft] = useState<IdDraft | null>(kept?.draft ?? null);
  const [state, setState] = useState(kept === null ? "" : UNKNOWN);
  // From the first press until a clear answer: the node may have the transfer, so only the same one can be sent.
  const [open, setOpen] = useState(kept !== null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  // A real wallet stores the signed transaction durably before sending so closing or reloading cannot lose it.
  const signedRef = useRef(kept);
  const latest = useRef(0);

  // Any edit after Review discards the held draft: what is on screen is then what was typed, and
  // the confirmation below is always of a draft built from exactly these fields.
  function edit(change: () => void) {
    if (sendingRef.current || open) return;
    latest.current += 1;
    change();
    setDraft(null);
    signedRef.current = null;
    setState("");
  }

  // Build: the nonce and the fee floor come from the node, and nothing is signed yet.
  async function review() {
    if (sendingRef.current || open) return;
    const mine = ++latest.current;
    setDraft(null);
    signedRef.current = null;
    try {
      const details = await relay.request("accountDetails", { address });
      const fees = FeeSchedule.fromNextBlockFees(await relay.request("networkFees", {}));
      if (mine !== latest.current || sendingRef.current || open) return;
      const nonce = BigInt(details.mempool_nonce) + 1n;
      const builder = IdBuilder.create(chain, fees, address, nonce, { memo });
      setDraft(builder.transfer([{ address: to.trim(), amount: Root.parse(amount) }]));
      setState("");
    } catch (error) {
      if (mine === latest.current) setState(error instanceof Error ? error.message : "The transfer could not be prepared.");
    }
  }

  // After a clear answer the transfer is not open any more. A late answer never drops a newer one.
  function settle() {
    if (openTransfers.get(address) === signedRef.current) openTransfers.delete(address);
  }

  // Sign once and submit. A second press while the node answers does nothing, and an unclear outcome keeps the signed bytes for retry.
  async function confirm() {
    if (draft === null || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    latest.current += 1;
    const again = open;
    let asked = false;
    try {
      const tx = signedRef.current ?? { draft, hex: draft.sign(keyOf).hex };
      signedRef.current = tx;
      openTransfers.set(address, tx);
      asked = true;
      setOpen(true);
      const answer = await relay.request("submit", { transactions: [tx.hex] });
      const outcome = submitOutcome(answer, draft.id);
      if (outcome === "unknown") {
        setState(UNKNOWN);
        return;
      }
      settle();
      setState(outcome === "sent" ? `Sent: ${draft.id}` : again ? REFUSED_LATER : "The node refused the transfer.");
      setOpen(false);
      setDraft(null);
      signedRef.current = null;
    } catch (error) {
      const unknown = again || (asked && !notTaken(error));
      if (!unknown) settle();
      setOpen(unknown);
      setState(unknown ? UNKNOWN : error instanceof Error ? error.message : "The transfer could not be sent.");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  return (
    <section>
      <h2>Send</h2>
      <label>
        To
        <input type="text" value={to} disabled={open} onChange={(event) => edit(() => setTo(event.target.value))} placeholder={`${chain.hrp}1...`} />
      </label>
      <label>
        Amount (ROOT)
        <input type="text" value={amount} disabled={open} onChange={(event) => edit(() => setAmount(event.target.value))} inputMode="decimal" />
      </label>
      <label>
        Memo
        <input type="text" value={memo} disabled={open} onChange={(event) => edit(() => setMemo(event.target.value))} />
      </label>
      <button onClick={() => void review()} disabled={open || to.trim() === "" || amount === ""}>Review</button>
      {draft !== null && <Confirmation draft={draft} hrp={chain.hrp} disabled={sending} onConfirm={() => void confirm()} />}
      {state !== "" && <p role="status">{state}</p>}
    </section>
  );
}

/**
 * The confirmation shows what the draft holds, read back from its unsigned bytes: the recipients,
 * the amounts, the memo and the fee that signing commits to. It never shows the form's fields.
 */
function Confirmation({ draft, hrp, disabled, onConfirm }: { draft: IdDraft; hrp: Hrp; disabled: boolean; onConfirm: () => void }) {
  const preview = draft.preview(hrp);
  const outputs = preview.detail?.kind === "transfer" ? preview.detail.outputs : [];
  return (
    <div className="notice">
      <p>
        From <span className="mono">{preview.sender}</span>
      </p>
      <ul>
        {outputs.map((output, position) => (
          <li key={position}>
            Send {Root.format(output.amount)} ROOT to <span className="mono">{output.address}</span>
          </li>
        ))}
      </ul>
      <p>
        Memo: <span className="mono">{preview.memo === "" ? "(none)" : preview.memo}</span>. Fee {Root.format(preview.fee)} ROOT.
      </p>
      <button onClick={onConfirm} disabled={disabled}>Sign and send</button>
    </div>
  );
}
