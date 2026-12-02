import type { ResourceRef } from "@lumio/schema";
import { createContext, useContext, useEffect } from "react";
import type { LiveSnapshot, LiveSource } from "../live-data.ts";
import type { SpeechService } from "../speech-input.ts";
import type { GamepadInput } from "../gamepad-input.ts";
import type { Session } from "../api.ts";
import type { SetInterface } from "../frontend.ts";
import type { Navigate } from "../navigation.ts";
import type { Route } from "./route.ts";

export interface Workspace {
  route: Route;
  active: boolean;
  revision: number;
  session: Session;
  speech?: SpeechService;
  gamepad?: GamepadInput;
  name: string;
  snapshot?: LiveSnapshot;
  navigate: Navigate;
  refresh(sources?: readonly LiveSource[]): void;
  readNotices(ids: string[]): Promise<number>;
  setDirty(key: string, dirty: boolean): void;
  setFocus(route: Route, resource?: ResourceRef): void;
  setInterface: SetInterface;
  signOut(): void;
}

export const WorkspaceContext = createContext<Workspace | undefined>(undefined);

export function useWorkspace(): Workspace {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error("Workspace context is missing");
  return workspace;
}

export function useDirty(key: string, dirty: boolean): void {
  const { setDirty } = useWorkspace();
  useEffect(() => {
    setDirty(key, dirty);
    return () => setDirty(key, false);
  }, [key, dirty, setDirty]);
}

export function useFocus(resource?: ResourceRef): void {
  const { route, setFocus } = useWorkspace();
  useEffect(() => {
    setFocus(route, resource);
    return () => setFocus(route);
  }, [route.section, route.id, resource?.id, resource?.label, resource?.revision, setFocus]);
}
