import { createRoot } from "react-dom/client";
import type { ReactFrontend } from "../frontend.ts";
import { Connect } from "../react/connect.tsx";
import { PaperDeskApp } from "./desk-app.tsx";

export const mountWorkbench: ReactFrontend["mountWorkbench"] = (element, session, humans, signOut, setInterface) => {
  const root = createRoot(element);
  const dirty = new Set<string>();
  root.render(
    <PaperDeskApp session={session} humans={humans} signOut={signOut} setInterface={setInterface} dirty={dirty} />,
  );
  return { get dirty() { return dirty.size > 0; }, dispose: () => root.unmount() };
};

export const mountConnect: ReactFrontend["mountConnect"] = (element, signIn, setInterface, notice, retry) => {
  const root = createRoot(element);
  root.render(<Connect signIn={signIn} setInterface={setInterface} initialNotice={notice} retry={retry} />);
  return () => root.unmount();
};
