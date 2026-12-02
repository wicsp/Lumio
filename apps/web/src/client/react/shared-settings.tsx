import { useEffect, useRef } from "react";
import type { Client } from "../api.ts";
import { AISettings } from "../ai-settings.ts";
import { captureProxySettings } from "../capture-proxy-settings.ts";
import { h } from "../dom.ts";
import { githubSettings } from "../github-settings.ts";
import { imageHostingSettings } from "../image-hosting-settings.ts";
import { t } from "../i18n.ts";
import { KnowledgeAISettings } from "../knowledge-ai-settings.ts";
import { NotificationSettings } from "../notification-settings.ts";
import { useWorkspace } from "./context.ts";
import { Group } from "./ui.tsx";

type SettingsPanel = {
  element: HTMLElement;
  refresh?(): void;
  dispose(): void;
};
type CreatePanel = (client: Client) => SettingsPanel;

/** Both interfaces use the same credential editors, including secret retention and OAuth callbacks. */
function SharedPanel({ create }: { create: CreatePanel }) {
  const mount = useRef<HTMLDivElement>(null);
  const { session } = useWorkspace();

  useEffect(() => {
    const host = mount.current;
    if (!host) return;
    const panel = create(session.client);
    host.append(panel.element);
    panel.refresh?.();
    return () => {
      panel.dispose();
      panel.element.remove();
    };
  }, [create, session]);

  return <div className="rx-shared-settings" ref={mount} />;
}

const createModels: CreatePanel = client => new AISettings(client, (title, body, action) =>
  h("section", { class: "rx-group" },
    h("header", {}, h("h2", {}, title), action), body));
const createNotifications: CreatePanel = client => new NotificationSettings(client);
const createInboxCards: CreatePanel = client => {
  const panel = new KnowledgeAISettings(client);
  void client.aiConfiguration().then(config => panel.update(config), () => panel.update({ connections: [], profiles: [] }));
  return panel;
};

export function Models() {
  return <SharedPanel create={createModels} />;
}

export function Notifications() {
  return <Group title={t("Notifications")}><SharedPanel create={createNotifications} /></Group>;
}

export function GitHub() {
  return <Group title={t("GitHub")}><SharedPanel create={githubSettings} /></Group>;
}

export function HostingSettings() {
  return <Group title={t("Image hosting")}><SharedPanel create={imageHostingSettings} /></Group>;
}

export function CaptureProxy() {
  return <Group title={t("Capture proxy")}><SharedPanel create={captureProxySettings} /></Group>;
}

export function InboxCardSettings() {
  return <Group title={t("Inbox cards")}><SharedPanel create={createInboxCards} /></Group>;
}
