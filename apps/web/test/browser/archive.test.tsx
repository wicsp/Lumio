import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DeskTopic } from "@lumio/schema";
import { ArchivedTopics } from "../../src/client/desk/topic-panel.tsx";
import { DeskSwitcherPopover } from "../../src/client/desk/overlays.tsx";
import type { TopicControls } from "../../src/client/desk/topic-actions.tsx";
import { t } from "../../src/client/i18n.ts";

test("free desk offers restore only for archived topics, even if the home is shared", () => {
  const open = DeskTopic.parse({
    id: "desk_00000000000000000000000001", title: "Current topic", scope: "",
    home: "idea_00000000000000000000000001", watching: [], excluded: [],
  });
  const archived = DeskTopic.parse({ ...open, id: "desk_00000000000000000000000002", title: "Old trial", archived: true });
  const restore = () => {};
  expect(renderToStaticMarkup(<ArchivedTopics topics={[open]} restore={restore} />)).toBe("");
  const html = renderToStaticMarkup(<ArchivedTopics topics={[open, archived]} restore={restore} />);
  expect(html).toContain("Old trial");
  expect(html).not.toContain("Current topic");
});

function switcher(overrides: Partial<TopicControls> = {}) {
  const topic = DeskTopic.parse({
    id: "desk_00000000000000000000000001", title: "First", scope: "",
    home: "idea_00000000000000000000000001", watching: [], excluded: [],
  });
  const second = { ...topic, title: "Second", id: "desk_00000000000000000000000002" };
  const archived = { ...topic, title: "Old", id: "desk_00000000000000000000000003", archived: true as const };
  const noop = () => undefined;
  const actions: TopicControls = {
    pending: undefined, error: "", undoId: undefined, canExport: true,
    download: noop, archive: noop, close: noop, ...overrides,
  };
  return renderToStaticMarkup(
    <DeskSwitcherPopover
      open modern activeDeskIdx={0} topics={[topic, second, archived]} actions={actions}
      desks={[
        ...[topic, second].map(topic => ({ id: topic.id, name: topic.title, topic, primaryDocs: [] })),
        { id: "free", name: "Free", primaryDocs: [] },
        { id: "legacy", name: "Project", primaryDocs: [] },
      ]}
      onSelectDesk={noop} onOpenOverview={noop} onOpenNewTopic={noop} onClose={noop}
    />,
  );
}

test("every open topic has three direct actions separate from its switch button", () => {
  const html = switcher();
  const groups = [...html.matchAll(/<div class="pd-topic-actions".*?<\/div>/g)].map(match => match[0]);
  expect(groups).toHaveLength(2);
  for (const [i, group] of groups.entries()) {
    expect(group).toContain('aria-label="' + ["First", "Second"][i] + '"');
    expect([...group.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1]))
      .toEqual([t("Export"), t("Archive"), t("Close")]);
    expect(html).toContain("</button>" + group);
    expect(group).not.toContain("disabled");
  }
  expect(html).not.toContain(t("Undo archive"));
});

test("missing conversation only gates export, pending actions lock rows, undo matches the archived ID", () => {
  const html = switcher({ canExport: false });
  expect(html.match(/disabled=""/g)).toHaveLength(2);
  expect(html).toMatch(/pd-topic-actions[^>]*><button[^>]*disabled/);
  const busy = switcher({ pending: "desk_00000000000000000000000001" });
  expect(busy.match(/disabled=""/g)).toHaveLength(7);
  expect(switcher({ undoId: "desk_00000000000000000000000001" })).not.toContain(t("Undo archive"));
  const undo = switcher({ undoId: "desk_00000000000000000000000003" });
  expect(undo).toContain(t("Archived “{0}”", "Old"));
  expect(undo).toContain(t("Undo archive"));
});
