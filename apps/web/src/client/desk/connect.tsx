import { useState, useSyncExternalStore } from "react";
import { Moon, Sun } from "lucide-react";
import { createSession, errorText, LoginError } from "../api.ts";
import type { SetInterface } from "../frontend.ts";
import { lang, onLang, setLang, t } from "../i18n.ts";
import { onTheme, resolvedTheme, setTheme } from "../theme.ts";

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
  const theme = useSyncExternalStore(cb => onTheme(() => cb()), resolvedTheme, () => "light" as const);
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
    <main className="pd-root h-full w-full overflow-y-auto flex items-center justify-center p-5 sm:p-8 bg-[var(--pd-desk)]">
      <div className="my-auto w-full max-w-[420px] rounded-[20px] border border-[var(--pd-edge-strong)] bg-[var(--pd-paper)] p-7 sm:p-8 shadow-[var(--pd-shadow-float)] space-y-6">
        <header className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/assets/icon.svg" alt="" aria-hidden="true" className="h-6 w-6 rounded-md shrink-0" />
            <div className="flex items-baseline gap-2 min-w-0">
              <strong className="text-[16px] font-semibold tracking-[-0.02em] text-[var(--pd-ink)]">Lumio</strong>
              <span className="text-[12px] text-[var(--pd-ink-3)] truncate">{t("Paper desk")}</span>
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              aria-label={t("Theme")}
              title={t("Theme")}
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              className="pd-icon-btn"
            >
              {theme === "dark" ? <Sun size={15} strokeWidth={1.6} /> : <Moon size={15} strokeWidth={1.6} />}
            </button>
            <button
              type="button"
              onClick={() => setLang(language === "zh" ? "en" : "zh")}
              className="pd-btn pd-btn-ghost pd-btn-sm"
            >
              {language === "zh" ? "EN" : "中文"}
            </button>
          </div>
        </header>

        <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--pd-ink)]">
          {t("Connect to your Hub")}
        </h1>

        {error && (
          <p role="alert" className="pd-alert">
            {error}
          </p>
        )}

        {(candidate || retry) && (
          <div className="flex flex-wrap gap-2">
            {candidate && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void connect(candidate, false)}
                className="pd-btn pd-btn-sm"
              >
                {t("Retry verification")}
              </button>
            )}
            {retry && (
              <button
                type="button"
                disabled={busy}
                onClick={retry}
                className="pd-btn pd-btn-sm"
              >
                {t("Retry saved session")}
              </button>
            )}
          </div>
        )}

        <form
          className="space-y-3.5"
          onSubmit={event => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void connect(String(data.get("code")).trim(), true);
            event.currentTarget.reset();
          }}
        >
          <label className="block space-y-1.5">
            <span className="block text-[12.5px] font-medium text-[var(--pd-ink-2)]">{t("Pairing code")}</span>
            <input
              name="code"
              required
              autoComplete="one-time-code"
              spellCheck={false}
              disabled={busy}
              placeholder={t("Pairing code")}
              className="pd-input h-11 text-center pd-mono text-[16px] tracking-[0.14em]"
            />
          </label>
          <p className="text-[12px] text-[var(--pd-ink-3)] leading-relaxed">
            {t("Run lumio login-code --name web on the Hub machine. Valid for 10 minutes, single use.")}
          </p>
          <button
            type="submit"
            disabled={busy}
            className="pd-btn pd-btn-primary w-full h-11 rounded-[11px] text-[14px]"
          >
            {t("Connect")}
          </button>
        </form>

        <label className="flex items-center gap-2.5 text-[13px] text-[var(--pd-ink-2)] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={remember}
            onChange={event => setRemember(event.target.checked)}
            className="pd-checkbox"
          />
          <span>{t("Stay signed in on this device")}</span>
        </label>

        <details className="pd-disclosure">
          <summary>{t("Use an existing access token")}</summary>
          <form
            className="pd-disclosure-body"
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
              spellCheck={false}
              disabled={busy}
              placeholder={t("Access token")}
              className="pd-input h-10"
            />
            <button
              type="submit"
              disabled={busy}
              className="pd-btn w-full h-10 rounded-[10px]"
            >
              {t("Connect with token")}
            </button>
          </form>
        </details>

        <div className="pt-4 border-t border-[var(--pd-edge)] flex items-center justify-between">
          <button
            type="button"
            disabled={busy}
            onClick={() => void setInterface("classic").catch(cause => setError(errorText(cause)))}
            className="text-[12.5px] text-[var(--pd-ink-3)] hover:text-[var(--pd-ink)] transition-colors"
          >
            {t("Classic interface")}
          </button>
        </div>
      </div>
    </main>
  );
}
