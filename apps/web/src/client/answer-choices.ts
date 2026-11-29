import { clear, h } from "./dom.ts";
import { t } from "./i18n.ts";

interface Choice { label: string; description?: string }

function binaryQuestion(line: string): boolean {
  if (/[?？].+[?？]/.test(line) || /还是|或是|或者|\bor\b/i.test(line)) return false;
  return /^.{1,239}吗[?？]$/.test(line)
    || /^(?:请问)?(?:你|您)?(?:是否|要不要|能不能|可不可以|同不同意|愿不愿意).{1,220}[?？]$/.test(line)
    || /^(?:do|does|did|is|are|was|were|have|has|had|can|could|would|will|should|shall|may)\b.{1,233}\?$/i.test(line);
}

/** Read a closing yes/no question or its explicit lettered options. */
export function questionChoices(source = ""): Choice[] {
  const lines = source.trimEnd().split(/\r\n?|\n/);
  const choices: Choice[] = [];
  const option = /^ {0,3}(?:[-*+] +)?(\*\*)?([A-E])[.、:：)）](\*\*)?\s*(\S.*)$/;
  let line = lines.pop();
  while (line !== undefined) {
    const match = option.exec(line);
    if (!match) break;
    const sourceLabel = match[1] && !match[3] ? match[4]!.replace(/\*\*$/, "") : match[4]!;
    const label = sourceLabel.replace(/\*\*([^*]+)\*\*/g, "$1").trim();
    if (!label || label.length > 240 || choices.length === 5) return [];
    choices.unshift({ label: `${match[2]}. ${label}` });
    do { line = lines.pop(); } while (line !== undefined && !line.trim());
  }
  if (!line || /^(?: {4}|\t| *>)/.test(line) || !/[^\s?？][?？](?:\*\*)?\s*$/.test(line)) return [];
  if (choices.length && (choices.length < 2 || !choices.every((choice, index) => choice.label[0] === "ABCDE"[index]))) return [];
  let fence = "";
  for (const prefix of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(prefix);
    if (!marker) continue;
    if (!fence) fence = marker[1]!;
    else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = "";
  }
  if (fence) return [];
  if (choices.length) return choices;
  const question = line.trim().replace(/^\*\*(.*)\*\*$/, "$1");
  return binaryQuestion(question) ? [{ label: t("Yes") }, { label: t("No") }] : [];
}

/** Selecting a choice only edits the existing answer. Any notes in a multiline draft are kept. */
export class AnswerChoices {
  readonly element = h("div", { class: "answer-choices", role: "group", "aria-label": t("Answer options"), hidden: true });
  private choices: readonly Choice[] = [];
  private buttons: HTMLButtonElement[] = [];

  constructor(private input: HTMLInputElement | HTMLTextAreaElement, private multiline = false) {
    input.addEventListener("input", () => this.updateSelection());
  }

  show(choices: readonly Choice[]): void {
    if (JSON.stringify(choices) === JSON.stringify(this.choices)) return;
    this.choices = choices;
    this.buttons = choices.map(({ label, description }) => h("button", {
      type: "button", class: "btn btn-small answer-choice",
      onclick: () => {
        const first = this.answer();
        const notes = this.multiline
          ? (choices.some(choice => choice.label === first) ? this.input.value.slice(first.length + 1) : this.input.value)
          : "";
        this.input.value = notes.trim() ? `${label}\n${notes}` : label;
        this.input.dispatchEvent(new Event("input", { bubbles: true }));
      },
    }, h("span", {}, label), description ? h("span", { class: "answer-choice-description" }, description) : null));
    clear(this.element, ...this.buttons);
    this.element.hidden = !choices.length;
    this.updateSelection();
  }

  private answer(): string {
    return this.multiline ? this.input.value.split("\n", 1)[0]! : this.input.value;
  }

  private updateSelection(): void {
    const answer = this.answer();
    this.buttons.forEach((button, index) => button.setAttribute("aria-pressed", String(this.choices[index]!.label === answer)));
  }
}
