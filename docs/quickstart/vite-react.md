# Quickstart: Vite and React wallet

A small React wallet page: open an account from a recovery phrase, show its balance, send a transfer through a review screen and sign in to a website. The full wallet is [`examples/vite-react-wallet`](../../examples/vite-react-wallet/README.md); the code below is its core. Desktop and mobile applications can use the same pattern in a Tauri webview; see the [Tauri quickstart](tauri.md).

Requirements: Node.js 22 or later, and a devnet (see [Devnet](../devnet.md)).

## 1. Create the project

<!-- sample: pending; needs: release-tarball -->
```sh
npm create vite@latest iceroot-wallet -- --template react-ts
cd iceroot-wallet
npm install
npm install https://github.com/iceroot-network/sdk-typescript/releases/download/v0.1.0/iceroot-network-sdk-0.1.0.tgz
```

## 2. Configure Vite

Vite's dependency pre-bundling moves the SDK's JavaScript away from its `.wasm` files. Exclude the SDK from it:

<!-- sample: verified 0.1.0 -->
```ts
// vite.config.ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  optimizeDeps: { exclude: ["@iceroot-network/sdk"] },
  // A relay you run yourself sends no CORS headers: in development the page asks its own origin, which forwards to the relay.
  server: { proxy: { "/relay": { target: "https://api-devnet.iceroot.com", rewrite: (path) => path.replace(/^\/relay/, "") } } },
});
```

If the page sets a Content Security Policy, `script-src` needs `'wasm-unsafe-eval'`, and `connect-src` needs the relay's origin:

<!-- sample: plain -->
```html
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://api-devnet.iceroot.com; object-src 'none'; base-uri 'none'">
```

The public devnet sends CORS headers, so a page may fetch it from any origin. A relay you run yourself sends none: a page on another origin reaches it through a proxy, or through the app-wiring endpoint of the devnet you use. In development the configuration above does it: the page asks its own origin under `/relay` (`openSession` below builds that address when `import.meta.env.DEV` is set) and Vite's `server.proxy` forwards the request to the relay. The page policy keeps `connect-src 'self'` for that; it names the relay's origin only for a build that talks to a relay or endpoint that sends CORS headers.

## 3. Load the SDK and connect once

The page loads both WebAssembly modules (the root's, for recovery phrases, and the chain's own, for keys and transactions), connects to the relay held to the chain pinned last time, and shares the connection:

<!-- sample: verified 0.1.0 -->
```ts
// src/chain.ts
import { IdChain, IdRelay, initId, profiles } from "@iceroot-network/sdk/id";
import { init } from "@iceroot-network/sdk";

/** The connection the pages share: a relay held to the pinned chain, and the chain's description. */
export interface Session {
  readonly relay: IdRelay;
  readonly chain: IdChain;
}

const PIN_KEY = "iceroot.devnet.pin";   // the public identity of the chain, not a secret

function savedPin(): { chainId?: string; genesisHash?: string } {
  try {
    return JSON.parse(localStorage.getItem(PIN_KEY) ?? "{}") as { chainId?: string; genesisHash?: string };
  } catch {
    return {};
  }
}

/** Loads the two WebAssembly modules, connects to the relay and holds it to the chain pinned last time. */
export async function openSession(): Promise<Session> {
  await init();     // the root module: recovery phrases
  await initId();   // the module of the chain's own formats
  const configured = import.meta.env.VITE_ICEROOT_RELAY ?? "https://api-devnet.iceroot.com/api";
  // In development the page asks its own origin, which Vite forwards to the relay (vite.config.ts).
  const url = import.meta.env.DEV ? `${location.origin}/relay${new URL(configured).pathname}` : configured;
  const profile = profiles.idDevnet({ relays: [url], ...savedPin() });
  const relay = await IdRelay.connect(profile, url);
  const live = relay.configuration;
  const chain = IdChain.load(profile, {
    name: live.network,
    chainId: Number(live.chain_id),
    hrp: live.hrp,
    genesisHash: live.genesis_hash,
    epoch: live.epoch,
    token: live.token,
    slip44: 1,
  });
  localStorage.setItem(PIN_KEY, JSON.stringify({ chainId: String(live.chain_id), genesisHash: live.genesis_hash }));
  return { relay, chain };
}

/** The ROOT balance of an address, in base units. */
export async function balanceOf(session: Session, address: string): Promise<bigint> {
  const answer = await session.relay.request("accountBalance", { address });
  return BigInt(answer.balances[0]?.value ?? "0");
}
```

<!-- sample: verified 0.1.0 -->
```tsx
// src/main.tsx
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { IceRootError } from "@iceroot-network/sdk";
import { App } from "./App";
import { openSession } from "./chain";
import "./styles.css";

const root = createRoot(document.getElementById("root")!);
openSession().then(
  (session) =>
    root.render(
      <StrictMode>
        <App session={session} />
      </StrictMode>,
    ),
  (error: unknown) =>
    root.render(
      <p role="alert">
        {error instanceof IceRootError && error.code === "WrongChain"
          ? "The devnet was reset. Clear its saved identity to continue."
          : "The network is unavailable. Reload to try again."}
      </p>,
    ),
);
```

A devnet that is reset has a new genesis; the saved pin then refuses it with `WrongChain`, and the page tells the holder instead of reading a different chain.

## 4. Open an account

For this quickstart the key is held in memory for the session only. A real wallet keeps the recovery phrase encrypted under the holder's password with the [keystore](../keystore.md).

<!-- sample: verified 0.1.0 -->
```tsx
// src/App.tsx
import { useState } from "react";
import { Mnemonic } from "@iceroot-network/sdk";
import { IdKey } from "@iceroot-network/sdk/id";
import type { Session } from "./chain";
import { Overview } from "./Overview";
import { Send, type OpenTransfer } from "./Send";
import { SignIn } from "./SignIn";

export function App({ session }: { session: Session }) {
  const [key, setKey] = useState<IdKey | null>(null);
  const [text, setText] = useState("");
  const [problem, setProblem] = useState("");
  // The transfers without a clear answer, by sender. They hold no key, so Lock keeps them: the account can only send the same one again.
  const [openTransfers] = useState(() => new Map<string, OpenTransfer>());

  function open(phrase: string) {
    const check = Mnemonic.check(phrase);
    if (!check.ok) return setProblem(`This phrase is not valid (${check.reason}).`);
    // Held in WebAssembly memory only: the page keeps no phrase and no key outside it.
    setKey(IdKey.fromPhrase(phrase.trim(), session.chain.profile));
    setText("");
    setProblem("");
  }

  function lock() {
    key?.release();
    setKey(null);
  }

  if (key === null) {
    return (
      <main>
        <h1>IceRoot example wallet</h1>
        <p className="notice">Devnet only. This wallet keeps the key in memory while it is open and nothing else.</p>
        <section>
          <h2>Create</h2>
          <button onClick={() => setText(Mnemonic.generate())}>New 24-word phrase</button>
        </section>
        <section>
          <h2>Restore</h2>
          <label>
            Recovery phrase (18, 21 or 24 words)
            <textarea value={text} onChange={(event) => setText(event.target.value)} autoComplete="off" spellCheck={false} />
          </label>
          <button disabled={text.trim() === ""} onClick={() => open(text)}>Open</button>
          {problem !== "" && <p role="alert">{problem}</p>}
        </section>
      </main>
    );
  }
  return (
    <main>
      <h1>IceRoot example wallet</h1>
      <Overview session={session} address={key.address(session.chain.hrp)} />
      <Send session={session} keyOf={key} openTransfers={openTransfers} />
      <SignIn session={session} keyOf={key} />
      <button onClick={lock}>Lock</button>
    </main>
  );
}
```

## 5. Show the balance and send

<!-- sample: verified 0.1.0 -->
```tsx
// src/Overview.tsx
import { useEffect, useState } from "react";
import { Root } from "@iceroot-network/sdk/id";
import { balanceOf, type Session } from "./chain";

export function Overview({ session, address }: { session: Session; address: string }) {
  const [balance, setBalance] = useState<bigint | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    const read = () =>
      balanceOf(session, address).then(
        (value) => live && (setBalance(value), setFailed(false)),
        () => live && setFailed(true),
      );
    void read();
    const timer = setInterval(read, 8000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [session, address]);

  return (
    <section>
      <h2>Account</h2>
      <dl>
        <dt>Address</dt>
        <dd className="mono">{address}</dd>
        <dt>Balance</dt>
        <dd>{balance === null ? "..." : `${Root.format(balance, { maxFraction: 4 })} ROOT`}</dd>
      </dl>
      {failed && <p role="alert">The network is unavailable. Try again in a moment.</p>}
    </section>
  );
}
```

The draft is built first and nothing is signed. The confirmation is read back from the draft: the recipient, the amount, the memo and the fee that signing commits to. It never shows the form's fields, and an edit drops the draft, so what the holder confirms is what the key signs.

An answer that got lost is no refusal, and neither is a server error or an answer that does not name this transaction: the node may have the transfer. The page keeps the signed bytes, offers only the same transfer again until a clear answer arrives (also after Lock, when the same account is opened again), ignores a second press while the node answers, and counts `already_in_pool` and `already_confirmed` (naming this transaction) as sent. A new transfer would take the next nonce and be paid too. A real wallet stores the signed transaction durably before sending so closing or reloading the page cannot lose it.

<!-- sample: verified 0.1.0 -->
```tsx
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
```

## 6. Sign in to a website

A website opens the wallet in a window and sends its sign-in message (version 2) with `postMessage`. The wallet signs it only for the website that asks, and only the browser says which one that is (`event.origin`): neither a field nor the message itself can. `IdSignIn.sign` checks the message against that origin, this account and this chain, and the times, before the key signs:

<!-- sample: verified 0.1.0 -->
```tsx
// src/SignIn.tsx
import { useEffect, useState } from "react";
import { IdSignIn, type IdKey } from "@iceroot-network/sdk/id";
import type { Session } from "./chain";

/** A sign-in request that a website sent: the origin is the one the browser attached to the message. */
interface Request {
  readonly origin: string;
  readonly message: string;
  readonly site: Window;
}

/**
 * Sign in to a website. The website opens this wallet in a window and talks to it with
 * `postMessage`:
 *
 *   { type: "iceroot.signin.identity" }              -> { type: "iceroot.signin.identity", publicKey, address }
 *   { type: "iceroot.signin.request", message }      -> { type: "iceroot.signin.signature", signature }
 *
 * The website needs the identity to build its challenge (`IdSignIn.build`); the wallet signs the
 * challenge only for the origin the browser reports for the message (`event.origin`), never for
 * a name that the holder or the message supplies. `IdSignIn.sign` checks the message against that
 * origin, this account and this chain before it signs.
 */
export function SignIn({ session, keyOf }: { session: Session; keyOf: IdKey }) {
  const [request, setRequest] = useState<Request | null>(null);
  const [answer, setAnswer] = useState("");
  const [problem, setProblem] = useState("");

  useEffect(() => {
    function onMessage(event: MessageEvent<unknown>) {
      // Only the window that opened this wallet is heard, and an opaque origin has no name to sign for.
      const site = window.opener as Window | null;
      if (site === null || event.source !== site || event.origin === "null") return;
      const data = event.data as { type?: unknown; message?: unknown } | null;
      if (data?.type === "iceroot.signin.identity") {
        site.postMessage(
          { type: "iceroot.signin.identity", publicKey: keyOf.publicKey, address: keyOf.address(session.chain.hrp) },
          { targetOrigin: event.origin },
        );
      } else if (data?.type === "iceroot.signin.request" && typeof data.message === "string") {
        setRequest({ origin: event.origin, message: data.message, site });
        setAnswer("");
        setProblem("");
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [keyOf, session]);

  function sign() {
    if (request === null) return;
    try {
      const signed = IdSignIn.sign(keyOf, session.chain, request.message, { origin: request.origin, now: new Date() });
      request.site.postMessage({ type: "iceroot.signin.signature", signature: signed.signature }, { targetOrigin: request.origin });
      setAnswer(signed.signature);
      setProblem("");
      setRequest(null);
    } catch (error) {
      setAnswer("");
      setProblem(error instanceof Error ? error.message : "The message could not be signed.");
    }
  }

  return (
    <section>
      <h2>Sign in to a website</h2>
      {request === null ? (
        <p>No website is asking. A website opens this wallet and sends its request; the wallet names the website as the browser reports it.</p>
      ) : (
        <div className="notice">
          <p>
            <span className="mono">{request.origin}</span> asks you to sign in.
          </p>
          <textarea value={request.message} readOnly spellCheck={false} />
          <button onClick={sign}>Sign</button>
        </div>
      )}
      {answer !== "" && <p className="mono">{answer}</p>}
      {problem !== "" && <p role="alert">{problem}</p>}
    </section>
  );
}
```

## What to notice

- What a holder confirms comes from the draft, and a website's name comes from the browser. A form field or a message only says what somebody typed or sent.
- The two components in which the holder confirms something are the example's own files, word for word; `npm run check:docs` compares them.
- Text from the chain (a memo, a name) is untrusted: show it escaped, never as markup.
- The nonce comes from the node and the fee floor from the next block's fees, so a review shows what the chain will charge.
- A transaction is in a block when the account's confirmed nonce has passed its nonce; poll `accountDetails`, as the [Node quickstart](node.md) does.
