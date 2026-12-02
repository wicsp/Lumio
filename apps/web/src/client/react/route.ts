import { SECTIONS, type Section } from "../navigation.ts";

export interface Route {
  section: Section;
  id?: string;
  intent?: string;
}

export function readRoute(hash: string): Route {
  const [section, id] = hash.replace(/^#/, "").split(/\/(.*)/s);
  const known = section === "settings" || section === "trash" ? section : SECTIONS.find(item => item.key === section)?.key ?? "overview";
  try { return { section: known, ...(id ? { id: decodeURIComponent(id) } : {}) }; }
  catch { return { section: known }; }
}

export function routeHref(section: Section, id?: string): string {
  return "#" + section + (id ? "/" + encodeURIComponent(id) : "");
}
