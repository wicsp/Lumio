// Compare complete lines. Cap memory for pathological documents with thousands
// of tiny lines and display the changed middle as one replacement in that case.
export function markdownDiff(before: string, after: string) {
  const a = before.split("\n"),
    b = after.split("\n");
  const out: { op: "+" | "-" | " "; text: string }[] = [];
  let i = 0,
    j = 0,
    endA = a.length,
    endB = b.length;
  while (i < endA && j < endB && a[i] === b[j]) {
    out.push({ op: " ", text: a[i++]! });
    j++;
  }
  while (endA > i && endB > j && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const width = endB - j + 1,
    start = i * width + j,
    size = (endA - i + 1) * width;
  const lengths = new Uint16Array(size <= 1_000_000 ? size : 0);
  if (lengths.length) {
    for (let x = endA - 1; x >= i; x--)
      for (let y = endB - 1; y >= j; y--) {
        const k = x * width + y - start;
        lengths[k] = a[x] === b[y] ? 1 + lengths[k + width + 1]! : Math.max(lengths[k + width]!, lengths[k + 1]!);
      }
  }
  while (i < endA || j < endB) {
    const k = i * width + j - start;
    if (i < endA && j < endB && a[i] === b[j]) {
      out.push({ op: " ", text: a[i++]! });
      j++;
    } else if (i < endA && (!lengths.length || j === endB || lengths[k + width]! >= lengths[k + 1]!))
      out.push({ op: "-", text: a[i++]! });
    else out.push({ op: "+", text: b[j++]! });
  }
  while (i < a.length) out.push({ op: " ", text: a[i++]! });
  return out;
}
