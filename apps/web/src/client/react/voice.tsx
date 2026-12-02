import { useEffect, useRef, type RefObject } from "react";
import { speechButton, speechService, type SpeechService } from "../speech-input.ts";
import type { Client } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { t } from "../i18n.ts";
import { useWorkspace } from "./context.ts";
import { useResource } from "./resources.ts";
import { Button, Field, Group, Read, useAction } from "./ui.tsx";

export function Voice({ field, service, change }: {
  field: RefObject<HTMLTextAreaElement | null>; service?: SpeechService; change(value: string): void;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const current = useRef(change);
  current.current = change;
  useEffect(() => {
    const input = field.current;
    const host = container.current;
    if (!service || !input || !host) return;
    const handle = (event: Event) => {
      if (!event.isTrusted) current.current(input.value);
    };
    const mic = speechButton(input);
    input.addEventListener("input", handle);
    host.append(mic);
    return () => { input.removeEventListener("input", handle); mic.remove(); };
  }, [field, service]);
  return <span ref={container} />;
}

export function SpeechSettings({ profiles }: { profiles: Awaited<ReturnType<Client["aiConfiguration"]>>["profiles"] }) {
  const { session, active, revision, refresh } = useWorkspace();
  const bindings = useResource("speech-bindings", revision, () => session.hub.speechBindings(), active);
  const action = useAction();
  return <Group title={t("Voice input")}>
    {!window.isSecureContext && <p className="rx-note">{t("Voice input needs HTTPS or localhost.")}</p>}
    <Read resource={bindings}>{items => {
      const current = items.find(item => item.purpose === "speech.asr");
      return <Field label={t("Speech recognition")}><select disabled={action.busy} value={current?.profile ?? ""} onChange={event => {
        const value = event.target.value;
        void action.run(() => session.hub.saveSpeechBinding({ purpose: "speech.asr", profile: value || null, request_id: newRequestId("speech"),
          expected_revision: current?.revision }), () => { void speechService()?.refresh(); refresh([]); });
      }}>
        <option value="">{t("Off")}</option>
        {profiles.filter(item => item.engine === "speech").map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></Field>;
    }}</Read>
    <Button disabled={action.busy} onClick={() => refresh([])}>{t("Refresh")}</Button>
    {action.alert}
  </Group>;
}
