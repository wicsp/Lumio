import type { SecurityFinding } from "@lumio/schema";

const CARD_LAYOUTS = [
  /(?<![\d-])\d{13,19}(?![\d-])/g,
  /(?<![\d-])\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{1,3})?(?![\d-])/g,
  /(?<![\d-])\d{4}([ -])\d{6}\1\d{5}(?![\d-])/g,
];
const API_KEY = /\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}\b|xox[abprs]-[A-Za-z0-9-]{10,}|lumio_[A-Za-z0-9_-]{43}\b)/g;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/g;

function luhnValid(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

type Location = Pick<SecurityFinding, "field" | "comment">;
export type SensitiveSection = Location & { text: string };

export function* scanSensitive({ text, ...location }: SensitiveSection): Generator<SecurityFinding> {
  const lines = text.split(/\r\n|[\r\n]/);
  for (const [index, line] of lines.entries()) {
    const findings: SecurityFinding[] = [];
    const add = (reason: SecurityFinding["reason"], match: RegExpMatchArray) =>
      findings.push({ ...location, reason, line: index + 1, column: match.index! + 1 });
    for (const layout of CARD_LAYOUTS) {
      for (const match of line.matchAll(layout)) {
        if (luhnValid(match[0].replace(/[ -]/g, ""))) add("possible-card-number", match);
      }
    }
    for (const match of line.matchAll(API_KEY)) add("possible-api-key", match);
    for (const match of line.matchAll(PRIVATE_KEY)) add("possible-private-key", match);
    yield* findings.sort((a, b) => a.column - b.column);
  }
}

/** Reuse local pattern checks before forwarding command text to a model. */
export function containsSensitiveText(text: string): boolean {
  return !scanSensitive({ field: "file", text }).next().done;
}
