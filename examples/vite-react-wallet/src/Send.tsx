// src/Send.tsx
import { useRef, useState } from "react";
import { FeeSchedule, IdBuilder, Root, type Hrp, type IdDraft, type IdKey } from "@iceroot-network/sdk/id";
import type { Session } from "./chain";

const LOST = "No clear answer: the node may have received the transfer. Press again to send the same one. It is applied only once.";
const REFUSED_LATER = "The node refuses the transfer now, but it may have received it before. Look at the account's activity before you send again.";

// Whether the node said that it did not take a submission: a rate limit, or an error below HTTP 500. After a
// server error, a lost answer or one that cannot be read, it may have the transaction.
function notTaken(error: unknown): boolean {
  const { code, details } = error as { code?: string; details?: { status?: unknown } };
  return code === "RateLimited" || (code === "Node" && Number(details?.status) < 500);
}

export function Send({ session, keyOf }: { session: Session; keyOf: IdKey }) {
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [draft, setDraft] = useState<IdDraft | null>(null);
  const [state, setState] = useState("");
  // From the first press until a clear answer: the node may have the transfer, so only the same one can be sent.
  const [open, setOpen] = useState(false);
  const sending = useRef(false);
  const latest = useRef(0);

  const { relay, chain } = session;
  const address = keyOf.address(chain.hrp);

  // Any edit after Review discards the held draft: what is on screen is then what was typed, and
  // the confirmation below is always of a draft built from exactly these fields.
  function edit(change: () => void) {
    latest.current += 1;
    change();
    setDraft(null);
    setState("");
  }

  // Build: the nonce and the fee floor come from the node, and nothing is signed yet.
  async function review() {
    const mine = ++latest.current;
    setDraft(null);
    try {
      const details = await relay.request("accountDetails", { address });
      const fees = FeeSchedule.fromNextBlockFees(await relay.request("networkFees", {}));
      if (mine !== latest.current) return; // edited, or asked again, while the node answered
      const nonce = BigInt(details.mempool_nonce) + 1n;
      const builder = IdBuilder.create(chain, fees, address, nonce, { memo });
      setDraft(builder.transfer([{ address: to.trim(), amount: Root.parse(amount) }]));
      setState("");
    } catch (error) {
      if (mine === latest.current) setState(error instanceof Error ? error.message : "The transfer could not be prepared.");
    }
  }

  // Sign what was reviewed, then submit it. A second press while the node answers does nothing.
  async function confirm() {
    if (draft === null || sending.current) return;
    sending.current = true;
    const again = open;
    let asked = false;
    try {
      const { hex } = draft.sign(keyOf);
      asked = true;
      setOpen(true);
      const answer = await relay.request("submit", { transactions: [hex] });
      const refusal = answer.invalid[0]?.error.details?.refusal;
      if (answer.accepted.some((entry) => entry.hash === draft.id) || refusal === "already_in_pool" || refusal === "already_confirmed") {
        setState(`Sent: ${draft.id}`); // or an earlier send of the same transfer got there
      } else {
        setState(again ? REFUSED_LATER : "The node refused the transfer.");
      }
      setOpen(false);
      setDraft(null);
    } catch (error) {
      const lost = asked && !notTaken(error);
      setOpen(again || lost);
      setState(lost ? LOST : error instanceof Error ? error.message : "The transfer could not be sent.");
    } finally {
      sending.current = false;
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
      {draft !== null && <Confirmation draft={draft} hrp={chain.hrp} onConfirm={() => void confirm()} />}
      {state !== "" && <p role="status">{state}</p>}
    </section>
  );
}

/**
 * The confirmation shows what the draft holds, read back from its unsigned bytes: the recipients,
 * the amounts, the memo and the fee that signing commits to. It never shows the form's fields.
 */
function Confirmation({ draft, hrp, onConfirm }: { draft: IdDraft; hrp: Hrp; onConfirm: () => void }) {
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
      <button onClick={onConfirm}>Sign and send</button>
    </div>
  );
}
