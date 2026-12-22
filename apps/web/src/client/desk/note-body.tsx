import { useEffect, useRef } from "react";
import type { NoteLinkContext } from "../utils/markdown.ts";
import type { Client } from "../api.ts";
import { NoteImageQueue } from "../note-image-queue.ts";
import { NoteEditor } from "../note-editor.ts";
import { writingContext } from "../note-text.ts";

export function NoteBody({ client, id, title, value, imageOrigins, onChange, linkContext, open, save, imagePending }: {
  client: Client;
  id: string;
  title: string;
  value: string;
  imageOrigins: ReadonlySet<string>;
  onChange(value: string, composing: boolean): void;
  linkContext: NoteLinkContext;
  open(reference: string): void;
  save(): void;
  imagePending?(pending: boolean): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<NoteEditor | null>(null);
  const latest = useRef({ title, value, imageOrigins, onChange, linkContext, open, save, imagePending });
  latest.current = { title, value, imageOrigins, onChange, linkContext, open, save, imagePending };

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const context = (position: number) => writingContext(latest.current.title, editor.current?.value ?? latest.current.value, position);
    const queue = new NoteImageQueue(
      (file, signal) => client.uploadNoteImage(id, file, signal),
      () => editor.current?.value ?? latest.current.value,
      value => latest.current.onChange(value, false),
      () => {},
      () => latest.current.imagePending?.(queue.hasPending),
    );
    const view = new NoteEditor({
      value: latest.current.value, imageOrigins: latest.current.imageOrigins,
      imageUpload: { settings: () => client.imageHostingSettings(), queue },
      change: (text, _position, composing) => latest.current.onChange(text, composing),
      linkContext: () => latest.current.linkContext,
      open: reference => latest.current.open(reference),
      save: () => latest.current.save(),
      context: () => {},
      referenceContext: context,
      references: (query, position) => client.noteReferences({ source_id: id, query, context: context(position) }),
    });
    editor.current = view;
    element.append(view.root);
    view.view.contentDOM.setAttribute("aria-label", "Markdown");
    return () => { editor.current = null; view.destroy(); queue.dispose(); view.root.remove(); };
  }, [client, id]);
  useEffect(() => { editor.current?.setValue(value); }, [value]);

  return <div className="rx-note-body" ref={host} />;
}
