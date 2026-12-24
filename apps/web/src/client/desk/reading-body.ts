// Only the reading view already prints the title. Keep the source intact for editing and export.
export function readingBody(body: string, title?: string): string {
  if (!title?.trim()) return body;
  const first = /^(?:[ \t]*\r?\n)*#[ \t]+([^\r\n]*)(?:\r?\n|$)/u.exec(body);
  return first && first[1]!.trim() === title.trim() ? body.slice(first[0].length) : body;
}
