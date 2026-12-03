import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { browserChoice } from "../../src/client/browser-preferences.ts";
import { todayTaskGroups } from "../../src/client/workbench-data.ts";
import { SECTIONS } from "../../src/client/navigation.ts";
import { readRoute, routeHref } from "../../src/client/react/route.ts";
import { Collection, Group, Markdown, Page, RouteLink } from "../../src/client/react/ui.tsx";

test("both workbenches can reopen each existing section from the same bookmarks", () => {
  for (const { key } of SECTIONS) expect(readRoute(routeHref(key))).toEqual({ section: key });
  const note = "library/ideas/含 空格.md";
  expect(readRoute(routeHref("knowledge", note))).toEqual({ section: "knowledge", id: note });
  expect(readRoute("#settings/general")).toEqual({ section: "settings", id: "general" });
  expect(readRoute("#trash")).toEqual({ section: "trash" });
  expect(readRoute("#knowledge/%XY")).toEqual({ section: "knowledge" });
  expect(readRoute("#missing")).toEqual({ section: "overview" });
});

test("interface defaults safely and persists without requiring login storage", () => {
  const options = [{ value: "classic", label: "Classic interface" }, { value: "react", label: "React interface" }] as const;
  const preference = { key: "interface", label: "Web interface", options, fallback: "classic" } as const;
  let value: string | null = "unknown";
  const storage = { getItem: () => value, setItem: (_key: string, next: string) => { value = next; } };
  const original = browserChoice(preference, () => storage);
  expect(original.value).toBe("classic");
  expect(value).toBe("unknown");
  expect(original.choose("react")).toBe(true);
  expect(browserChoice(preference, () => storage).value).toBe("react");
  const restricted = browserChoice(preference, () => undefined);
  expect(restricted.choose("react")).toBe(false);
  expect(restricted.value).toBe("react");
});

test("React output escapes labels and uses the existing safe Markdown renderer", () => {
  const label = '<script>alert("label")</script>';
  const link = renderToStaticMarkup(createElement(RouteLink, {
    section: "knowledge", id: "notes/A B.md", navigate: () => {}, children: label,
  }));
  expect(link).toContain('href="#knowledge/notes%2FA%20B.md"');
  expect(link).toContain("&lt;script&gt;");
  expect(link).not.toContain("<script>");
  const markdown = renderToStaticMarkup(createElement(Markdown, {
    text: "<img src=x onerror=alert(1)>\n\n[unsafe](javascript:alert(1))\n\n[[Notes|Open note]]",
  }));
  expect(markdown).not.toContain("<img");
  expect(markdown).not.toContain('href="javascript:');
  expect(markdown).toContain('data-note="Notes"');
});

test("workbench summaries distinguish zero items from a count that is still unavailable", () => {
  const markup = renderToStaticMarkup(createElement(Page, {
    title: "Today", subtitle: "Monday, May 4", children: [
      createElement(Group, { key: "attention", title: "Needs you", icon: "alert", count: 0, children: "No pending decisions." }),
      createElement(Group, { key: "execution", title: "Agent activity", icon: "execution", children: "Loading…" }),
    ],
  }));
  expect(markup).toContain('<h1>Today</h1>');
  expect(markup.indexOf("Monday, May 4")).toBeLessThan(markup.indexOf("<h1>"));
  expect(markup.match(/rx-group-count/g)).toHaveLength(1);
  expect(markup).toContain('<span class="rx-group-count">0</span>');
  expect(markup).toContain('aria-hidden="true"');
});

test("both Today views separate overdue and same-day tasks from upcoming work", () => {
  const date = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();
  const tasks = [
    { id: "tomorrow", due: date(4, 0), updated: date(2, 8) },
    { id: "today", due: date(3, 23), updated: date(2, 8) },
    { id: "overdue", due: date(2, 8), updated: date(2, 8) },
    { id: "older", due: undefined, updated: date(2, 7) },
    { id: "newer", due: undefined, updated: date(2, 9) },
  ];
  const result = todayTaskGroups(tasks, new Date(2026, 11, 3, 14));
  expect(result.focus.map(task => task.id)).toEqual(["overdue", "today"]);
  expect(result.next.map(task => task.id)).toEqual(["tomorrow", "newer", "older"]);
  expect(tasks[0]?.id).toBe("tomorrow");
});

test("the collection keeps its list beside an open detail on desktop", () => {
  const markup = renderToStaticMarkup(createElement(Collection, { icon: "work", tools: "Search", list: "Tasks", detail: "Task details" }));
  expect(markup).toContain('class="split has-detail"');
  expect(markup).toContain('class="list-scroll">Tasks');
  expect(markup).toContain('class="rx-collection-detail">Task details');
});
