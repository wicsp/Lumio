import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DeskTopic } from "@lumio/schema";
import { ArchivedTopics } from "../../src/client/desk/topic-panel.tsx";

test("free desk offers restore only for archived topics, even if the home is shared", () => {
  const open = DeskTopic.parse({
    id: "desk_00000000000000000000000001", title: "Current topic", scope: "",
    home: "idea_00000000000000000000000001", watching: [], excluded: [],
  });
  const archived = DeskTopic.parse({ ...open, id: "desk_00000000000000000000000002", title: "Old trial", archived: true });
  const change = async () => {};
  expect(renderToStaticMarkup(<ArchivedTopics topics={[open]} change={change} />)).toBe("");
  const html = renderToStaticMarkup(<ArchivedTopics topics={[open, archived]} change={change} />);
  expect(html).toContain("Old trial");
  expect(html).not.toContain("Current topic");
});
