import { expect, test } from "bun:test";
import { TypstDelivery, TypstFilePair } from "../src/typst.ts";

test("an exported delivery has exact sibling names and two required hashes, never a native build attestation", () => {
  const item = {edition:"Deck-2",pdf:"Deck-2.pdf",source_zip:"Deck-2.zip",pdf_sha256:"d".repeat(64),zip_sha256:"e".repeat(64)};
  expect(TypstDelivery.safeParse(item).success).toBe(false);
  expect(TypstFilePair.parse({...item,notes:"ignored"})).toEqual({edition:item.edition,pdf:item.pdf_sha256,zip:item.zip_sha256});
  for (const patch of [{format:"lumio-typst-1"},{format:"v2"},{pdf:"../Deck-2.pdf"},{source_zip:"other.zip"},
    {pdf_sha256:"abc"},{zip_sha256:undefined},{edition:"."}])
    expect(TypstFilePair.safeParse({...item,...patch}).success).toBe(false);
});
