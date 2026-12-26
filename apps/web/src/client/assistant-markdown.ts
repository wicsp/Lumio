import { SkillPath, markdownLimit, type MarkdownCommand, type MarkdownResult } from "@lumio/schema";
import { type Client, errorText } from "./api.ts";
import { h, clear, openDialog, confirmDialog, promptDialog } from "./dom.ts";
import { t } from "./i18n.ts";
import { NoteEditor } from "./note-editor.ts";
import { markdownDiff } from "./markdown-diff.ts";

type FileView = Extract<MarkdownResult, { kind: "file" }>;
type Listing = Extract<MarkdownResult, { kind: "list" }>["files"];

export function openAssistantMarkdown(client: Pick<Client, "assistantMarkdown">) {
  const labels: Record<string, string> = {
    "prompts/report.md": t("Reporting style"),
    "prompts/knowledge.md": t("Knowledge organization"),
    "prompts/coordination.md": t("Task coordination"),
  };
  const button = (label: string, onclick: () => void, primary = false) =>
    h("button", { type: "button", class: primary ? "btn btn-primary" : "btn btn-quiet", onclick }, label);
  const picker = h("select", { "aria-label": t("Configuration file") });
  const status = h("div", { role: "status", class: "config-status" });
  const sheet = h("section", { class: "config-sheet" });
  const actions = h("div", { class: "config-actions" });
  const body = h(
    "div",
    { class: "config-body" },
    h(
      "div",
      { class: "config-row" },
      picker,
      button(t("New skill"), () => void createSkill()),
    ),
    status,
    sheet,
  );
  const dialog = openDialog(t("System configuration"), body, [actions], { wide: true });
  dialog.classList.add("config-dialog");
  let files: Listing = [],
    file: FileView | undefined,
    editor: NoteEditor | undefined;
  let busy = false,
    dirty = false;
  const canLeave = async () =>
    !dirty || (await confirmDialog({ title: t("Discard unsaved changes?"), confirm: t("Discard changes") }));
  const warn = (event: BeforeUnloadEvent) => {
    if (dirty) {
      event.preventDefault();
      event.returnValue = "";
    }
  };
  window.addEventListener("beforeunload", warn);
  dialog.addEventListener("close", () => {
    editor?.destroy();
    window.removeEventListener("beforeunload", warn);
  });
  const close = async () => {
    if (await canLeave()) dialog.close();
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    void close();
  });
  dialog.addEventListener(
    "click",
    (event) => {
      if (event.target === dialog || (event.target as Element).closest(".dialog-head button,.dialog-foot > button")) {
        event.stopImmediatePropagation();
        void close();
      }
    },
    true,
  );

  function options(path: string) {
    clear(picker);
    for (const [prefix, title] of [
      ["prompts/", t("Assistant behavior")],
      ["methods/", t("Built-in skills")],
      ["skills/", t("Workspace skills")],
    ] as const) {
      const group = h("optgroup", { label: title });
      for (const row of files.filter((f) => f.path.startsWith(prefix))) {
        const name = labels[row.path] ?? row.path;
        group.append(h("option", { value: row.path }, row.pending ? name + " · " + t("Draft") : name));
      }
      if (group.childElementCount) picker.append(group);
    }
    picker.value = path;
  }

  async function run(cmd: MarkdownCommand) {
    if (busy || !dialog.open) return;
    busy = body.inert = actions.inert = true;
    status.textContent = t("Loading…");
    try {
      let result = await client.assistantMarkdown(cmd);
      if (result.kind === "list") {
        files = result.files;
        result = await client.assistantMarkdown({ op: "read", path: "prompts/report.md" });
      }
      if (!dialog.open || result.kind !== "file") return;
      const { path, pending, active } = result;
      const row = {
        path,
        revision: active?.revision ?? 0,
        pending: !!pending,
        summary: pending?.summary ?? active?.summary ?? path,
      };
      const index = files.findIndex((f) => f.path === path);
      if (index >= 0) files[index] = row;
      else files.push(row);
      if (cmd.op === "discard" && !active) {
        files = files.filter((f) => f.path !== path);
        busy = false;
        return await run({ op: "list" });
      }
      options(path);
      file = result;
      status.textContent = "";
      render(result);
    } catch (error) {
      status.textContent = errorText(error);
      if (file) picker.value = file.path;
    } finally {
      busy = body.inert = actions.inert = false;
    }
  }
  picker.onchange = async () => {
    const path = picker.value;
    if (await canLeave()) await run({ op: "read", path });
    else if (file) picker.value = file.path;
  };
  async function createSkill() {
    if (!(await canLeave())) return;
    const name = await promptDialog({ title: t("New skill"), label: t("Skill name"), placeholder: "example.md" });
    if (!name) return;
    const path = "skills/" + name.replace(/^skills\//, "").replace(/\.md$/, "") + ".md";
    if (!SkillPath.safeParse(path).success) {
      status.textContent = t("Invalid skill name");
      return;
    }
    await run({ op: "read", path });
  }
  function render(view: FileView) {
    editor?.destroy();
    dirty = false;
    const { active, pending, path, selected, history } = view;
    const revision = active?.revision ?? 0;
    const observed = { path, revision, draft: pending?.id ?? null };
    const base = selected ?? pending ?? active;
    const contents = base?.content ?? "";
    const initial = base?.summary ?? path.replace(/^skills\//, "").replace(/\.md$/, "");
    const summary = h("input", {
      type: "text",
      value: initial,
      maxlength: 240,
      "aria-label": t("Summary"),
      readonly: !!selected,
    });
    const versions = h(
      "select",
      { "aria-label": t("Version history") },
      h("option", { value: "" }, pending ? (pending.ai ? t("AI draft") : t("Draft")) : t("Edit")),
      ...history.map((v) =>
        h(
          "option",
          { value: v.revision },
          (v.revision === revision ? t("Current version") + " · " : "") +
            (v.revision === 0 ? t("Default version") : "v" + v.revision) +
            (v.created ? " · " + new Date(v.created).toLocaleString() : "") +
            (v.restored !== null ? " ↩ v" + v.restored : ""),
        ),
      ),
    );
    versions.value = selected ? String(selected.revision) : "";
    versions.onchange = async () => {
      const version = versions.value === "" ? undefined : Number(versions.value);
      if (await canLeave()) await run({ op: "read", path, version });
      else versions.value = selected ? String(selected.revision) : "";
    };
    const surface = h("div", { class: "config-surface" });
    const diff = h("div", { class: "config-diff", hidden: true });
    const compare = button(t("Show changes"), () => {
      if (!editor) return;
      const show = diff.hidden;
      diff.hidden = !show;
      editor.root.hidden = show;
      compare.textContent = show ? t("Back to text") : t("Show changes");
      if (show) {
        const before = active?.content ?? "";
        const changes = markdownDiff(before, editor.value);
        if (summary.value !== (active?.summary ?? "") && path.startsWith("skills/"))
          changes.unshift({ op: "-", text: active?.summary ?? "" }, { op: "+", text: summary.value });
        clear(diff, ...changes.map((line) => h("div", { "data-op": line.op }, line.op + " " + line.text)));
      } else editor.focus();
    });
    const save = button(
      t("Save draft"),
      () => {
        if (editor && !save.disabled)
          void run({ ...observed, op: "save", summary: summary.value, content: editor.value });
      },
      true,
    );
    const apply = button(
      t("Apply draft"),
      () => {
        if (pending) void run({ ...observed, op: "apply", draft: pending.id });
      },
      true,
    );
    const ai = button(t("Ask AI to edit"), async () => {
      const instruction = await promptDialog({
        title: t("Ask AI to edit"),
        multiline: true,
        message: t("Send this document and your instructions to the configured model for one draft."),
        label: t("Requested changes"),
        confirm: t("Generate draft"),
      });
      if (instruction && instruction.length > 2000) {
        status.textContent = t("Maximum length is {0} characters.", 2000);
        return;
      }
      if (instruction) await run({ ...observed, op: "rewrite", instruction });
    });
    const discard = button(t("Discard draft"), async () => {
      if (pending && (await confirmDialog({ title: t("Discard draft?"), confirm: t("Discard draft") })))
        await run({ ...observed, op: "discard", draft: pending.id });
    });
    const disable = button(t("Disable skill"), async () => {
      if (await confirmDialog({ title: t("Disable skill?"), confirm: t("Disable skill") }))
        await run({ ...observed, op: "disable" });
    });
    const limit = markdownLimit(path);
    const update = () => {
      if (!editor) return;
      dirty = !selected && (editor.value !== contents || summary.value !== initial);
      dialog.dataset.dirty = String(dirty);
      const tooLong = editor.value.length > limit;
      if (!selected) status.textContent = tooLong ? t("Maximum length is {0} characters.", limit) : "";
      save.disabled = tooLong || !dirty || !editor.value.trim() || !summary.value.trim();
      save.hidden = !!pending && !dirty;
      apply.hidden = !pending || dirty;
      ai.disabled = dirty || !base?.content;
      discard.disabled = disable.disabled = dirty;
      if (!diff.hidden) compare.click();
    };
    editor = new NoteEditor({
      value: contents,
      sourceOnly: true,
      change: update,
      context() {},
      open() {},
      save: () => {
        if (!selected) save.click();
      },
    });
    editor.setReadOnly(!!selected);
    summary.oninput = update;
    const state =
      active?.state === "invalid"
        ? path.startsWith("skills/")
          ? t("Invalid version")
          : t("Invalid version · using defaults")
        : active?.state === "disabled"
          ? t("Disabled skill")
          : active
            ? t("Active v{0}", revision)
            : t("Unpublished");
    surface.append(editor.root, diff);
    clear(
      sheet,
      h("div", { class: "config-row" }, h("span", { class: "config-state" }, state), versions, compare),
      path.startsWith("skills/") && h("label", { class: "config-row" }, t("Skill summary"), summary),
      surface,
    );
    clear(actions);
    if (selected) {
      if (selected.revision !== revision || active?.state === "disabled") {
        const restore = button(
          t("Restore version"),
          async () => {
            if (
              await confirmDialog({
                title: t("Restore v{0} as a new version?", selected.revision),
                confirm: t("Restore version"),
              })
            )
              await run({ ...observed, op: "restore", version: selected.revision });
          },
          true,
        );
        restore.disabled = !!pending || selected.state === "invalid";
        actions.append(restore);
        if (pending) status.textContent = t("Apply or discard the draft before restoring.");
      }
      actions.append(button(t("Back to editor"), () => void run({ op: "read", path })));
    } else {
      if (pending) actions.append(discard);
      else if (path.startsWith("skills/") && active?.state === "enabled") actions.append(disable);
      actions.append(ai, save, apply);
    }
    update();
  }
  void run({ op: "list" });
  return dialog;
}
