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

  const storage = session.pinSaved ? null : (
    <p className="notice" role="status">
      This browser blocks site storage, so the chain's identity (a public value) is not kept for your next visit. This
      visit is held to the chain it connected to; allow storage for this site to keep that check across visits.
    </p>
  );

  if (key === null) {
    return (
      <main>
        <h1>IceRoot example wallet</h1>
        <p className="notice">Devnet only. This wallet keeps the key in memory while it is open and nothing else.</p>
        {storage}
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
      {storage}
      <Overview session={session} address={key.address(session.chain.hrp)} />
      <Send session={session} keyOf={key} openTransfers={openTransfers} />
      <SignIn session={session} keyOf={key} />
      <button onClick={lock}>Lock</button>
    </main>
  );
}
