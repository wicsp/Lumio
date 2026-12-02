import { useEffect, useRef, type RefObject } from "react";
import { speechButton, type SpeechService } from "../speech-input.ts";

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
