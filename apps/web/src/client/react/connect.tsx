import { useState } from "react";
import { createSession, errorText, LoginError } from "../api.ts";
import type { SetInterface } from "../frontend.ts";
import { lang, onLang, setLang, t } from "../i18n.ts";
import { useSyncExternalStore } from "react";
import { Button, Field } from "./ui.tsx";

export function Connect({ signIn, setInterface, initialNotice, retry }: {
  signIn(token: string, remember: boolean): Promise<void>;
  setInterface: SetInterface;
  initialNotice?: string;
  retry?: () => void;
}) {
  const language = useSyncExternalStore(onLang, lang);
  const [error, setError] = useState(initialNotice ?? "");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [candidate, setCandidate] = useState<string>();
  async function connect(value: string, pairing: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    const guest = pairing ? createSession(undefined, () => {}) : undefined;
    let token = value;
    try {
      if (guest) token = (await guest.client.clientJoin(value)).token;
      await signIn(token, remember);
      setCandidate(undefined);
    } catch (cause) {
      const canRetry = cause instanceof LoginError && cause.retryable;
      setCandidate(canRetry ? token : undefined);
      setError(cause instanceof LoginError ? cause.message : errorText(cause));
    } finally { guest?.close(); setBusy(false); }
  }

  return <main className="rx-connect">
    <div className="rx-connect-card">
      <header><strong className="rx-connect-brand"><span className="brand-mark" aria-hidden="true" />Lumio</strong>
        <Button onClick={() => setLang(language === "zh" ? "en" : "zh")}>{language === "zh" ? "English" : "中文"}</Button>
      </header>
      <h1>{t("Connect to your Hub")}</h1>
      {error && <p className="rx-error" role="alert">{error}</p>}
      {candidate && <Button disabled={busy} onClick={() => void connect(candidate, false)}>{t("Retry verification")}</Button>}
      {retry && <Button disabled={busy} onClick={retry}>{t("Retry saved session")}</Button>}
      <form onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void connect(String(data.get("code")).trim(), true);
        event.currentTarget.reset();
      }}>
        <Field label={t("Pairing code")}><input name="code" required autoComplete="one-time-code" disabled={busy} /></Field>
        <p className="rx-note">{t("Run lumio login-code --name web on the Hub machine. Valid for 10 minutes, single use.")}</p>
        <Button primary type="submit" disabled={busy}>{t("Connect")}</Button>
      </form>
      <label className="rx-check"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />{t("Stay signed in on this device")}</label>
      <details><summary>{t("Use an existing access token")}</summary>
        <form onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          void connect(String(data.get("token")).trim(), false);
          event.currentTarget.reset();
        }}>
          <Field label={t("Access token")}><input name="token" type="password" required autoComplete="off" disabled={busy} /></Field>
          <Button type="submit" disabled={busy}>{t("Connect with token")}</Button>
        </form>
      </details>
      <Button disabled={busy} onClick={() => void setInterface("classic").catch(cause => setError(errorText(cause)))}>{t("Classic interface")}</Button>
    </div>
  </main>;
}
