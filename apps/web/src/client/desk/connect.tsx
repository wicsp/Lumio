import { useState, useSyncExternalStore } from "react";
import { createSession, errorText, LoginError } from "../api.ts";
import type { SetInterface } from "../frontend.ts";
import { lang, onLang, setLang, t } from "../i18n.ts";

export function Connect({
  signIn,
  setInterface,
  initialNotice,
  retry,
}: {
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
    } finally {
      guest?.close();
      setBusy(false);
    }
  }

  return (
    <main className="pd-root h-full w-full overflow-y-auto flex items-center justify-center p-4 sm:p-6">
      <div className="my-auto w-full max-w-[420px] rounded-2xl border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] p-6 sm:p-7 shadow-[var(--pd-shadow-float)] space-y-5">
        <header className="flex items-center justify-between">
          <strong className="pd-serif text-lg font-bold text-[var(--pd-ink)]">Lumio · 纸面书桌</strong>
          <button
            type="button"
            onClick={() => setLang(language === "zh" ? "en" : "zh")}
            className="rounded-lg border border-[var(--pd-edge)] px-2.5 py-1 text-xs text-[var(--pd-ink-2)] hover:bg-[var(--pd-back)]"
          >
            {language === "zh" ? "English" : "中文"}
          </button>
        </header>

        <h1 className="pd-serif text-xl font-bold text-[var(--pd-ink)]">{t("Connect to your Hub")}</h1>

        {error && (
          <p role="alert" className="rounded-lg bg-[var(--pd-crimson-soft)] px-3 py-2 text-xs text-[var(--pd-crimson)]">
            {error}
          </p>
        )}

        <div className="flex flex-wrap gap-2">
          {candidate && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void connect(candidate, false)}
              className="rounded-lg border border-[var(--pd-edge-strong)] px-3 py-1.5 text-xs text-[var(--pd-ink)]"
            >
              {t("Retry verification")}
            </button>
          )}
          {retry && (
            <button
              type="button"
              disabled={busy}
              onClick={retry}
              className="rounded-lg border border-[var(--pd-edge-strong)] px-3 py-1.5 text-xs text-[var(--pd-ink)]"
            >
              {t("Retry saved session")}
            </button>
          )}
        </div>

        <form
          className="space-y-3"
          onSubmit={event => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void connect(String(data.get("code")).trim(), true);
            event.currentTarget.reset();
          }}
        >
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-[var(--pd-ink-2)]">{t("Pairing code")}</span>
            <input
              name="code"
              required
              autoComplete="one-time-code"
              disabled={busy}
              className="w-full rounded-xl border border-[var(--pd-edge-strong)] bg-[var(--pd-back)] px-3 py-2 text-sm text-[var(--pd-ink)] focus:bg-[var(--pd-paper)]"
            />
          </label>
          <p className="text-xs text-[var(--pd-ink-3)] leading-relaxed">
            {t("Run lumio login-code --name web on the Hub machine. Valid for 10 minutes, single use.")}
          </p>
          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-xl bg-[var(--pd-ink)] py-2.5 text-sm font-medium text-[var(--pd-paper)] disabled:opacity-45"
          >
            {t("Connect")}
          </button>
        </form>

        <label className="flex items-center gap-2 text-xs text-[var(--pd-ink-2)] cursor-pointer">
          <input
            type="checkbox"
            checked={remember}
            onChange={event => setRemember(event.target.checked)}
            className="h-4 w-4 accent-[var(--pd-ink)]"
          />
          <span>{t("Stay signed in on this device")}</span>
        </label>

        <details className="text-xs text-[var(--pd-ink-2)]">
          <summary className="cursor-pointer hover:text-[var(--pd-ink)]">{t("Use an existing access token")}</summary>
          <form
            className="mt-3 space-y-2.5"
            onSubmit={event => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              void connect(String(data.get("token")).trim(), false);
              event.currentTarget.reset();
            }}
          >
            <input
              name="token"
              type="password"
              required
              autoComplete="off"
              disabled={busy}
              placeholder={t("Access token")}
              className="w-full rounded-xl border border-[var(--pd-edge-strong)] bg-[var(--pd-back)] px-3 py-2 text-sm text-[var(--pd-ink)] focus:bg-[var(--pd-paper)]"
            />
            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl border border-[var(--pd-edge-strong)] py-2 text-xs font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-back)]"
            >
              {t("Connect with token")}
            </button>
          </form>
        </details>

        <div className="pt-2 border-t border-dashed border-[var(--pd-edge)]">
          <button
            type="button"
            disabled={busy}
            onClick={() => void setInterface("classic").catch(cause => setError(errorText(cause)))}
            className="text-xs text-[var(--pd-ink-3)] hover:text-[var(--pd-ink)]"
          >
            {t("Classic interface")}
          </button>
        </div>
      </div>
    </main>
  );
}
