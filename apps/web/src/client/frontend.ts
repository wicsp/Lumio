import type { Session } from "./api.ts";
import type { WebInterface } from "./browser-preferences.ts";

export type SetInterface = (value: WebInterface) => Promise<boolean>;

export interface MountedWorkbench {
  readonly dirty: boolean;
  dispose(): void;
}

export interface ReactFrontend {
  mountWorkbench(root: HTMLElement, session: Session, humans: readonly string[], signOut: () => void,
    setInterface: SetInterface): MountedWorkbench;
  mountConnect(root: HTMLElement, signIn: (token: string, remember: boolean) => Promise<void>,
    setInterface: SetInterface, notice?: string, retry?: () => void): () => void;
}
