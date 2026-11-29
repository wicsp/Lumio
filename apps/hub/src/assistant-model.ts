import { AssistantError, type AssistantModel } from "@lumio/assistant";
import { AssistantModelRequest, AssistantModelResponse } from "@lumio/schema";

export interface ModelConfiguration {
  baseUrl: string;
  model: string;
  /** Runtime-only credential lookup; serializing configuration cannot expose the key. */
  credential(): string | undefined;
}
export function modelConfiguration(env: NodeJS.ProcessEnv): ModelConfiguration | undefined {
  const base = env.LUMIO_ASSISTANT_BASE_URL, model = env.LUMIO_ASSISTANT_MODEL;
  if (base === undefined && model === undefined && !env.LUMIO_ASSISTANT_API_KEY) return;
  if (!base || !model?.trim()) throw new AssistantError("INVALID", { key: "assistant-model.configure_both_lumio_assistant_base_url_and_lumio_assistant_model_fo", args: [] });
  let url: URL;
  try {
    url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
  } catch { throw new AssistantError("INVALID", { key: "assistant-model.assistant_model_url_must_be_http_s_without_credentials_query_or_frag", args: [] }); }
  const key = env.LUMIO_ASSISTANT_API_KEY;
  return { baseUrl: url.href.replace(/\/+$/, ""), model, credential: () => key || undefined };
}

const invalid = () => new AssistantError("INVALID", { key: "assistant-model.model_returned_an_incomplete_or_unsupported_response_check_api_compa", args: [] });
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
};
interface Call { id: string; name: string; arguments: string }
const MAX_BYTES = 4 * 1024 * 1024;
const DEEPSEEK_IMAGE_MODELS = new Set(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]);
const DEEPSEEK_ORIGIN = "https://api.deepseek.com";

/** Legacy requests keep their prior non-thinking default; Profiles explicitly opt in. */
export function modelRequestOptions(baseUrl:string,input?:Pick<AssistantModelRequest,"thinking"|"reasoning_effort">):Record<string,unknown>{
 const thinking=input?.thinking;const known=new URL(baseUrl).hostname==="api.deepseek.com";if(!known&&((thinking&&thinking!=="default")||input?.reasoning_effort))throw invalid();if(input?.reasoning_effort&&!["low","high","max"].includes(input.reasoning_effort))throw invalid();return {...(thinking&&thinking!=="default"?{thinking:{type:thinking==="on"?"enabled":"disabled"}}:new URL(baseUrl).hostname==="api.deepseek.com"?{thinking:{type:"disabled"}}:{}),...(input?.reasoning_effort?{reasoning_effort:input.reasoning_effort}:{})};
}

function rejected(status: number): AssistantError {
  const reason = status === 401 || status === 403 ? "auth"
    : status === 402 ? "balance"
    : status === 404 ? "endpoint"
    : status === 429 ? "rate_limit"
    : status === 408 || status === 504 ? "timeout"
    : status === 413 ? "size"
    : status === 400 || status === 422 ? "request"
    : status >= 500 ? "unavailable" : "rejected";
  // Only a numeric status and local guidance cross the boundary. Provider error
  // bodies/status text can contain credentials or echoed private request content.
  return new AssistantError("INVALID", { key: `assistant-model.http.${reason}`, args: [status] });
}

/** HTTP stays in the Hub adapter. Requests use the configured provider without automatic retries. */
export class ChatCompletionsModel implements AssistantModel {
  constructor(private readonly config: ModelConfiguration, private readonly fetcher: typeof fetch = fetch) {}
  supportsImages(model = this.config.model): boolean {
    return new URL(this.config.baseUrl).origin === DEEPSEEK_ORIGIN && DEEPSEEK_IMAGE_MODELS.has(model);
  }
  async searchWeb(query: string, turnSignal?: AbortSignal) {
    if (new URL(this.config.baseUrl).origin !== DEEPSEEK_ORIGIN) {
      throw new AssistantError("INVALID", { key: "assistant.web-search.unavailable", args: [] });
    }
    const key = this.config.credential();
    if (!key) throw new AssistantError("INVALID", { key: "assistant.web-search.unavailable", args: [] });
    const count = 5;
    const timeout = AbortSignal.timeout(15_000);
    const signal = turnSignal ? AbortSignal.any([turnSignal, timeout]) : timeout;
    let response: Response | undefined;
    try {
      response = await this.fetcher(`${DEEPSEEK_ORIGIN}/v1/tools/search`, {
        method: "POST", redirect: "error", signal,
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query, count }),
      });
      if (!response.ok) throw new AssistantError("INVALID", { key: "assistant.web-search.rejected", args: [response.status] });
      if (!response.body) throw invalid();
      // Enforce a size limit even if the provider omits Content-Length.
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > 256 * 1024) throw invalid();
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
      const result = object(JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")));
      if (!Array.isArray(result.results)) throw invalid();
      return { results: result.results.slice(0, count).flatMap((value: unknown) => {
        const item = object(value);
        if (typeof item.url !== "string" || typeof item.title !== "string" || typeof item.snippet !== "string") throw invalid();
        const url = URL.parse(item.url);
        if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.length > 2048) return [];
        const excerpt = typeof item.summary === "string" && item.summary.trim() ? item.summary : item.snippet;
        return [{ url: url.href, title: item.title.slice(0, 240), excerpt: excerpt.slice(0, 1000),
          ...(typeof item.date === "string" ? { published_at: item.date.slice(0, 40) } : {}) }];
      }) };
    } catch (cause) {
      turnSignal?.throwIfAborted();
      if (cause instanceof AssistantError && cause.params.key === "assistant.web-search.rejected") throw cause;
      throw new AssistantError("INVALID", { key: "assistant.web-search.failed", args: [] });
    } finally { await response?.body?.cancel().catch(() => {}); }
  }
  async complete(raw: AssistantModelRequest, options: Parameters<AssistantModel["complete"]>[1]): Promise<AssistantModelResponse> {
    const input = AssistantModelRequest.parse(raw);
    const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(120_000)]);
    const url = new URL(this.config.baseUrl);
    const showReasoning = url.origin === "https://api.deepseek.com" && input.thinking === "on";
    const images = options.screenImages ?? [];
    const screenMessage = images.length && this.supportsImages(input.model)
      ? input.messages.findLastIndex(message => message.role === "user") : -1;
    let response: Response | undefined;
    try {
      const key = this.config.credential();
      response = await this.fetcher(`${this.config.baseUrl}/chat/completions`, { method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: input.model ?? this.config.model, stream: true, ...modelRequestOptions(this.config.baseUrl,input),
          messages: input.messages.map((message, index) => ({
            role: message.role,
            content: index === screenMessage ? [
              { type: "text", text: message.content },
              ...images.map(url => ({ type: "image_url", image_url: { url } })),
            ] : message.content,
            ...message.continuation,
            ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
            ...(message.tool_calls?.length ? { tool_calls: message.tool_calls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) } : {}),
          })),
          ...(input.tools.length ? { tools: input.tools.map(tool => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.input_schema } })) } : {}),
        }),
      });
      if (!response.ok) throw rejected(response.status);
      if (!response.body) throw invalid();
      const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
      let bytes = 0;
      try {
        const read = async (): Promise<string | undefined> => {
          const part = await reader.read(); bytes += part.value?.byteLength ?? 0;
          if (bytes > MAX_BYTES) throw invalid();
          if (part.done) { const last = decoder.decode(); return last || undefined; }
          return decoder.decode(part.value, { stream: true });
        };
        if (!response.headers.get("content-type")?.includes("text/event-stream")) {
          let text = "", part: string | undefined;
          while ((part = await read()) !== undefined) text += part;
          return this.json(JSON.parse(text), input, options.token);
        }
        let buffer = "", data: string[] = [], content = "", finish: string | undefined, done = false;
        const calls = new Map<number, Call>();
        const continuation:NonNullable<AssistantModelResponse["continuation"]>={};
        const event = () => {
          if (!data.length) return;
          const payload = data.join("\n"); data = [];
          if (done) throw invalid();
          if (payload === "[DONE]") { if (!finish) throw invalid(); done = true; return; }
          const chunk = object(JSON.parse(payload));
          if (!Array.isArray(chunk.choices)) throw invalid();
          if (!chunk.choices.length) return;
          if (chunk.choices.length !== 1) throw invalid();
          const choice = object(chunk.choices[0]);
          if (choice.index !== 0 || finish) throw invalid();
          const delta = object(choice.delta);
          if (delta.refusal) throw invalid();
          for (const key of ["reasoning_content", "encrypted_content"] as const) {
            const fragment = delta[key];
            if (fragment === undefined || fragment === null) continue;
            if (typeof fragment !== "string") throw invalid();
            continuation[key] = (continuation[key] ?? "") + fragment;
            if (key === "reasoning_content" && fragment && showReasoning) options.reasoning?.(fragment);
          }
          if (delta.content !== undefined && delta.content !== null) {
            if (typeof delta.content !== "string") throw invalid();
            content += delta.content; options.token(delta.content);
          }
          if (delta.tool_calls !== undefined) {
            if (!Array.isArray(delta.tool_calls)) throw invalid();
            for (const raw of delta.tool_calls) {
              const item = object(raw), index = item.index;
              if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= 16 || (item.type !== undefined && item.type !== "function")) throw invalid();
              const call = calls.get(index as number) ?? { id: "", name: "", arguments: "" };
              if (item.id !== undefined) { if (typeof item.id !== "string") throw invalid(); call.id += item.id; }
              if (item.function !== undefined) {
                const fn = object(item.function);
                if (fn.name !== undefined) { if (typeof fn.name !== "string") throw invalid(); call.name += fn.name; }
                if (fn.arguments !== undefined) { if (typeof fn.arguments !== "string") throw invalid(); call.arguments += fn.arguments; }
              }
              calls.set(index as number, call);
            }
          }
          if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            if (typeof choice.finish_reason !== "string") throw invalid(); finish = choice.finish_reason;
          }
        };
        let part: string | undefined;
        while (!done && (part = await read()) !== undefined) {
          buffer += part;
          // Accept LF and CRLF, preserving UTF-8 and JSON fragments across arbitrary reads.
          let end: number;
          while ((end = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, end).replace(/\r$/, ""); buffer = buffer.slice(end + 1);
            if (!line) event(); else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          }
        }
        if (buffer.trim() || data.length || !done) throw invalid();
        return {...this.result(content, [...calls.entries()].sort(([a], [b]) => a - b).map(([, value]) => value), finish, input),...(Object.keys(continuation).length?{continuation}:{})};
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    } catch (cause) {
      if (cause instanceof AssistantError) throw cause;
      if (signal.aborted) throw new AssistantError("INTERNAL", { key: "assistant-model.model_request_cancelled_or_timed_out", args: [] });
      throw new AssistantError("INTERNAL", { key: "assistant-model.could_not_connect_to_the_model_service_or_parse_its_response_check_c", args: [] });
    } finally { if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {}); }
  }
  private json(raw: unknown, input: AssistantModelRequest, token: (text: string) => void): AssistantModelResponse {
    const body = object(raw);
    if (!Array.isArray(body.choices) || body.choices.length !== 1) throw invalid();
    const choice = object(body.choices[0]), message = object(choice.message);
    if (message.role !== "assistant" || message.refusal) throw invalid();
    const content = message.content ?? "";
    if (typeof content !== "string") throw invalid();
    const rawCalls = message.tool_calls ?? [];
    if (!Array.isArray(rawCalls)) throw invalid();
    const result = this.result(content, rawCalls.map(raw => {
      const call = object(raw), fn = object(call.function);
      if (call.type !== "function" || typeof call.id !== "string" || typeof fn.name !== "string" || typeof fn.arguments !== "string") throw invalid();
      return { id: call.id, name: fn.name, arguments: fn.arguments };
    }), choice.finish_reason, input);
    if (content) token(content);
    const continuation:NonNullable<AssistantModelResponse["continuation"]>={};for(const key of ["reasoning_content","encrypted_content"] as const){if(message[key]!==undefined){if(message[key]!==null&&typeof message[key]!=="string")throw invalid();continuation[key]=message[key] as string|null;}}
    return {...result,...(Object.keys(continuation).length?{continuation}:{})};
  }
  private result(content: string, calls: Call[], finish: unknown, input: AssistantModelRequest): AssistantModelResponse {
    if ((calls.length ? finish !== "tool_calls" : finish !== "stop") || calls.length > 16) throw invalid();
    const ids = new Set<string>();
    return AssistantModelResponse.parse({ content, tool_calls: calls.map(call => {
      if (!call.id || ids.has(call.id) || !input.tools.some(tool => tool.name === call.name)) throw invalid();
      ids.add(call.id); const args = object(JSON.parse(call.arguments));
      return { id: call.id, name: call.name, args };
    }) });
  }
}

export function configuredModel(config?: ModelConfiguration): AssistantModel {
  return config ? new ChatCompletionsModel(config) : { async complete() { throw new AssistantError("INVALID", { key: "assistant-model.assistant_model_url_and_name_are_not_configured", args: [] }); } };
}
