/**
 * 浏览器会话（ADR 0026）：请求会话持有令牌；保存与恢复由 App 负责。登出或 401 时中止所有未完成请求。
 */
import { forgetLens } from "./lens-session.ts";
import { ApiClientError, createClient } from "@lumio/api-client";
import { ApiError, PersonalPromotionRequest, PersonalWorkLink, PersonalAssistantReceipts, PersonalCommandResult, PersonalJournalCommand, PersonalJournalEntry, PersonalProposal, PersonalSettings, PersonalView } from "@lumio/schema";
import type { AssistantConfigUpdate, AssistantConfigView, AssistantToolCall, SpeechBinding, SpeechBindingUpdate, SpeechVocabulary, SpeechVocabularyUpdate, WorkAttention, PersonalProposalDecision, PersonalTodoStatusCommand } from "@lumio/schema";
import { acceptLanguage, t } from "./i18n.ts";

/**
 * API 前缀由页面告诉浏览器（ADR 0027）：Hub 直接提供页面时为空（同源根路径），旧的独立 Web 服务为 "/hub"。
 * 没有这个 meta 时按旧页面处理。
 */
export function apiBase(): string {
  const value = typeof document === "undefined" ? undefined : document.querySelector<HTMLMetaElement>('meta[name="lumio-api-base"]')?.content;
  return value === undefined ? "/hub" : value;
}
export type Client = ReturnType<typeof createClient>;

export interface Session {
  client: Client;
  /** 中止本会话全部未完成请求（包括助手流）。 */
  close(): void;
  readonly signal: AbortSignal;
  /** Hub 的 /health：设置页用来显示版本。 */
  health(): Promise<{ ok: boolean; version?: string }>;
  /** ADR 0029/0030 的接口，处理旧 Hub 没有接口的情况。 */
  hub: HubExtras;
  /** 语音 WebSocket 的第一条消息需要令牌（ADR 0055 第 2 节：浏览器 WebSocket 不能带 Authorization 头）。 */
  readonly token?: string;
}

export interface HubExtras {
  ai?: Client;
  health?: Session["health"];
  /** 需要你处理（ADR 0030）。旧 Hub 没有这个接口时返回 undefined，界面退回按 Job 显示。 */
  attention(): Promise<WorkAttention[] | undefined>;
  assistantConfig(): Promise<AssistantConfigView>;
  /** 对话里的工具调用记录；旧 Hub 返回 []。 */
  assistantTools(conversation: string): Promise<AssistantToolCall[]>;
  saveAssistantConfig(update: AssistantConfigUpdate): Promise<AssistantConfigView>;
  clearAssistantConfig(): Promise<AssistantConfigView>;
  personalView?(): Promise<ReturnType<typeof PersonalView.parse> | undefined>;
  personalSettings?(): Promise<PersonalSettings | undefined>;
  setPersonalSettings?(settings: PersonalSettings): Promise<PersonalSettings>;
  personalReceipts?(): Promise<ReturnType<typeof PersonalAssistantReceipts.parse>>;
  personalDecide?(request: ReturnType<typeof PersonalProposalDecision.parse>): Promise<PersonalProposal>;
  personalJournal?(request: ReturnType<typeof PersonalJournalCommand.parse>): Promise<PersonalJournalEntry>;
  personalPromote?(request: ReturnType<typeof PersonalPromotionRequest.parse>): Promise<ReturnType<typeof PersonalWorkLink.parse>>;
  personalTodoStatus?(request: ReturnType<typeof PersonalTodoStatusCommand.parse>): Promise<ReturnType<typeof PersonalCommandResult.parse>>;
  /** 语音（ADR 0055）：旧 Hub 没有这些接口时 speechBindings 返回 []，界面不显示麦克风。 */
  speechBindings(): Promise<SpeechBinding[]>;
  saveSpeechBinding(update: SpeechBindingUpdate): Promise<SpeechBinding | null>;
  speechVocabulary(): Promise<SpeechVocabulary>;
  saveSpeechVocabulary(update: SpeechVocabularyUpdate): Promise<SpeechVocabulary>;
}

/** 返回绑定当前页面 API 地址（见 apiBase）的会话；任何 401 都调用 onUnauthorized。 */
export function createSession(token: string | undefined, onUnauthorized: () => void): Session {
  const controller = new AbortController();
  let closed=false;
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    // A best-effort display revoke on logout outlives cancellation of the signed-in session.
    const closingLens = closed && new URL(String(input), window.location.origin).pathname === apiBase() + "/v2/lens/control" &&
      typeof init.body === "string" && JSON.parse(init.body).action === "stop";
    const signal = closingLens ? AbortSignal.timeout(4000) : init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    const target = typeof input === "string" && input.startsWith("/") ? new URL(input, window.location.origin) : input;
    const headers = new Headers(init.headers);
    const hub = typeof document === "undefined" ? undefined : document.querySelector<HTMLMetaElement>('meta[name="lumio-hub"]')?.content;
    if (hub) headers.set("X-Lumio-Hub", hub);
    headers.set("Accept-Language", acceptLanguage());
    const response = await window.fetch(target, { ...init, headers, signal, credentials: "omit", cache: "no-store" });
    if (response.status === 401 && token&&!closed) queueMicrotask(()=>{if(!closed)onUnauthorized();});
    return response;
  }) as typeof fetch;
  // api-client 用 new URL(base + path) 组装地址，需要绝对地址。
  const client = createClient({ url: `${window.location.origin}${apiBase()}`, ...(token ? { token } : {}), fetch: fetcher });
  const health = async () => {
    const response = await fetcher(`${apiBase()}/health`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json() as { ok?: unknown; version?: unknown };
    return { ok: body.ok === true, ...(typeof body.version === "string" ? { version: body.version } : {}) };
  };
  // 语音配置接口不在 api-client 的路由表里（ADR 0055）：直接用同一个 fetcher，错误按 ApiError 转成 ApiClientError。
  const jsonRequest = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetcher(`${apiBase()}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const parsed = ApiError.safeParse(data);
      throw new ApiClientError(parsed.success ? parsed.data.error : { code: "INTERNAL", message: `HTTP ${response.status}` }, response.status);
    }
    return data as T;
  };
  // 旧 Hub（R3-2 之前）没有这些接口：需要你处理退回按 Job 显示，工具记录为空。
  const missing = (cause: unknown) => cause instanceof ApiClientError && cause.code === "NOT_FOUND";
  const hub: HubExtras = {
    ai:client,
    health,
    personalView: () => jsonRequest("/v2/personal?work_links=1").then(PersonalView.parse).catch(cause => {
      if (missing(cause)) return undefined;
      throw cause;
    }),
    personalSettings: () => jsonRequest("/v2/personal/settings").then(PersonalSettings.parse).catch(cause => {
      if (missing(cause)) return undefined;
      throw cause;
    }),
    setPersonalSettings: settings => jsonRequest("/v2/personal/settings", "PUT", settings).then(PersonalSettings.parse),
    personalReceipts: () => jsonRequest("/v2/personal/receipts").then(PersonalAssistantReceipts.parse).catch(cause => {
      if (missing(cause)) return [];
      throw cause;
    }),
    personalDecide: request => jsonRequest("/v2/personal/decisions", "POST", request).then(PersonalProposal.parse),
    personalJournal: request => jsonRequest("/v2/personal/journal", "POST", request).then(PersonalJournalEntry.parse),
    personalPromote: request => jsonRequest("/v2/personal/work", "POST", request).then(PersonalWorkLink.parse),
    personalTodoStatus: request => jsonRequest("/v2/personal/todo-status", "POST", request).then(PersonalCommandResult.parse),
    attention: () => client.workAttention().catch((cause: unknown) => { if (missing(cause)) return undefined; throw cause; }),
    assistantConfig: () => client.assistantConfig(),
    saveAssistantConfig: (update) => client.updateAssistantConfig(update),
    clearAssistantConfig: () => client.clearAssistantConfig(),
    assistantTools: (conversation) => client.assistantTools(conversation).catch((cause: unknown) => { if (missing(cause)) return []; throw cause; }),
    speechBindings: () => jsonRequest<SpeechBinding[]>("/v2/speech/bindings").catch((cause: unknown) => { if (missing(cause)) return []; throw cause; }),
    saveSpeechBinding: (update) => jsonRequest<SpeechBinding | null>("/v2/speech/bindings", "PUT", update),
    speechVocabulary: () => jsonRequest<SpeechVocabulary>("/v2/speech/vocabulary"),
    saveSpeechVocabulary: (update) => jsonRequest<SpeechVocabulary>("/v2/speech/vocabulary", "PUT", update),
  };
  return { client, health, hub, ...(token ? { token } : {}), signal: controller.signal, close: () => {closed=true;forgetLens(client);controller.abort();} };
}

const CODE_TEXT: Record<string, string> = {
  UNAUTHENTICATED: t("Your session has expired. Connect again."),
  FORBIDDEN: t("You don't have permission to do this."),
  NOT_FOUND: t("This item wasn't found. It may have been deleted."),
  CONFLICT: t("This was changed somewhere else."),
};

/** 给人看的错误说明；只用 Hub 返回的说明或通用提示，不显示内部异常。 */
export function genericHubError(text: string) {
  // Exact legacy server messages only, never a substring of user content.
  return text === "Hub 无法处理请求" || text === "Hub could not process the request";
}

export function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.code === "INTERNAL" || error.code === "INVALID") return error.message;
    return error.message || CODE_TEXT[error.code] || t("Something went wrong.");
  }
  if (error instanceof DOMException && error.name === "AbortError") return t("Request cancelled.");
  return t("Couldn't complete this. Check the connection to the Hub.");
}

export const isConflict = (error: unknown) => error instanceof ApiClientError && error.code === "CONFLICT";
export const isAborted = (error: unknown) => error instanceof DOMException && error.name === "AbortError";

/** A failed verification may be retried in memory, never persisted before success. */
export class LoginError extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); }
}
