import { localDay } from "./recall.ts";

export function turnClock(sentAt: string, zone?: string) {
  const timezone = zone ?? "UTC";
  return { current_date: localDay(sentAt, timezone), clock_timezone:timezone, ...(!zone && { timezone_fallback:true }) };
}

export function clockTool(now: () => Date, sentAt: string) {
  return {
    spec: { name: "time__now", description: "Read current UTC time and the original send time for relative deadlines.",
      input_schema: { type: "object", properties: {}, additionalProperties: false } },
    effect: "read" as const,
    async execute() { return { now_utc: now().toISOString(), sent_at_utc: sentAt }; },
  };
}
