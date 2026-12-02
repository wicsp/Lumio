import type { PersonalDateTime, PersonalEvent } from "@lumio/schema";
import { locale } from "./i18n.ts";

export const personalDateTime = (value: PersonalDateTime) => value.kind === "date" ? value.date : formatPersonalTime(value.at, value.timezone);
const dateTimeFormat = (timeZone: string) => new Intl.DateTimeFormat(locale(), {
  dateStyle: "medium", timeStyle: "short", timeZone,
});
export const formatPersonalTime = (value: string, timeZone: string) => dateTimeFormat(timeZone).format(new Date(value));
export const calendarDay = (value: number) => new Date(value).toISOString().slice(0, 10);

export function personalSchedule(value: PersonalEvent["schedule"]) {
  if (value.kind === "timed") return dateTimeFormat(value.timezone).formatRange(new Date(value.start), new Date(value.end));
  const last = calendarDay(Date.parse(value.end) - 86_400_000);
  return value.start === last ? value.start : `${value.start} – ${last}`;
}
