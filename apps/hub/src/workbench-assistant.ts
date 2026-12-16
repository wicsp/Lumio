import { AsyncLocalStorage } from "node:async_hooks";
import { AssistantService, type AssistantContext, type AssistantModel, type AssistantTool } from "@lumio/assistant";
import { AssistantChatRequest } from "@lumio/schema";
import type { SqliteAssistantStore } from "@lumio/storage";
import type { AssistantMainConversations } from "./assistant-main.ts";
import { webSearchTool, type SearchWeb } from "./assistant-web-search.ts";
import { HubError } from "./errors.ts";
import { workbenchToolSpecs, type WorkbenchTools } from "./workbench-tools.ts";

type ChatOptions = NonNullable<Parameters<AssistantService["chat"]>[2]>;
type NativeContext = NonNullable<AssistantContext["native"]>;
type Context = AssistantContext & { native?: {
  run(input: Parameters<NativeContext["run"]>[0], event?: ChatOptions["event"]): ReturnType<NativeContext["run"]>;
} };
interface WorkbenchChat {
  passages?: boolean;
  receipts?: boolean;
  conversation: string;
  request: string;
  owner: string;
  event?: ChatOptions["event"];
  returnedTools: ReadonlyMap<string, string>;
}
interface ChatScope {
  searchWeb?: SearchWeb;
  workbench?: WorkbenchChat;
}

type SearchableModel = AssistantModel & {
  searchWeb?(query: string, signal?: AbortSignal, model?: string): ReturnType<SearchWeb>;
};

function scopedModel(model: SearchableModel, scope: AsyncLocalStorage<ChatScope>): AssistantModel {
  return {
    supportsImages: name => model.supportsImages?.(name) ?? false,
    complete: (input, options) => {
      const chat = scope.getStore();
      const searchWeb = model.searchWeb?.bind(model);
      if (chat) chat.searchWeb = searchWeb && ((query, signal) => searchWeb(query, signal, input.model));
      if (chat?.workbench) {
        const returned = new Map<string, string>();
        for (const message of input.messages) {
          if (message.role === "tool" && message.tool_call_id) returned.set(message.tool_call_id, message.content);
        }
        chat.workbench.returnedTools = returned;
      }
      return model.complete(input, options);
    },
  };
}

/** Shares foreground chat tools and adds workbench actions to the main conversation. */
export class WorkbenchAssistant extends AssistantService {
  private readonly mainChat: AssistantService;
  private readonly mainStops = new Map<string, AbortController>();

  stopMainChat(owner: string, request: string) {
    this.mainStops.get(`${owner}:${request}`)?.abort();
  }

  private readonly scope: AsyncLocalStorage<ChatScope>;

  constructor(store: SqliteAssistantStore, model: AssistantModel, tools: AssistantTool[], context: Context,
    private readonly main: AssistantMainConversations, workbench: WorkbenchTools) {
    const { native, resolveModel } = context;
    const scope = new AsyncLocalStorage<ChatScope>();
    const chatContext = {
      ...context,
      resolveModel: resolveModel && ((profile: string, owner: string) => {
        const selection = resolveModel(profile, owner);
        return { ...selection, model: scopedModel(selection.model, scope) };
      }),
    };
    const chatModel = scopedModel(model, scope);
    const chatTools = [...tools, webSearchTool(() => scope.getStore()?.searchWeb)];
    super(store, chatModel, chatTools, chatContext);
    this.scope = scope;
    const workbenchTools = workbenchToolSpecs.map(({ name, description, input_schema }): AssistantTool => ({
      spec: { name, description, input_schema },
      effect: "read",
      execute: (args, tool) => {
        const scope = this.scope.getStore()?.workbench;
        const actor = context.toolActor;
        const turn = scope && store.receipt(scope.owner, scope.request)?.turn;
        if (!scope || scope.owner !== tool.owner || !actor || actor.id !== tool.actor || !turn) {
          throw new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
        }
        return workbench.execute(name, args, {
          receipts: scope.receipts, passages: scope.passages, owner: scope.owner, conversation: scope.conversation, turn, tool: tool.request,
          identity: { actor, label: "assistant-tools" }, returnedTools: scope.returnedTools,
          active: () => !tool.signal?.aborted, emit: scope.event,
        });
      },
    }));
    this.mainChat = new AssistantService(store, chatModel, [...chatTools, ...workbenchTools], {
      ...chatContext,
      // The shared native adapter is cancelled by the regular service.
      native: native && {
        ...native,
        cancel: undefined,
        run: input => {
          // MCP calls arrive on different HTTP requests. Restore only this turn's
          // validated scope, including UI receipts and returned search cards.
          const chat = scope.getStore();
          const work = chat?.workbench;
          if (input.foreground && chat && work) {
            const returned = new Map<string, string>();
            work.returnedTools = returned;
            input.foreground.tools = input.foreground.tools.map(tool => ({
              ...tool,
              execute: (args, ctx) => scope.run(chat, async () => {
                const result = await tool.execute(args, ctx);
                returned.set(ctx.request, JSON.stringify(result ?? null));
                return result;
              }),
            }));
          }
          return native.run(input, work?.event);
        },
      },
    });
  }

  override chat(input: unknown, owner: string, options: ChatOptions = {}) {
    const parsed = AssistantChatRequest.safeParse(input);
    if (!parsed.success) return super.chat(input, owner, options);
    const { conversation, request_id } = parsed.data;
    if (!conversation || !this.main.isMain(owner, conversation)) {
      return this.scope.run({}, () => super.chat(input, owner, options));
    }
    const key = `${owner}:${request_id}`;
    // Idempotent callers join the original run. They never replace its stop controller.
    const stop = !this.mainStops.has(key) ? new AbortController() : undefined;
    if (stop) {
      this.mainStops.set(key, stop);
      options = { ...options, signal: options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal };
    }
    return this.scope.run({ workbench: { receipts: parsed.data.workbench_receipts, passages: parsed.data.workbench_passages, conversation, owner, request: request_id, event: options.event, returnedTools: new Map() } },
      () => this.mainChat.chat(parsed.data, owner, options)).finally(() => {
        if (stop) this.mainStops.delete(key);
      });
  }

  override setModel(model: AssistantModel): void {
    const chatModel = scopedModel(model, this.scope);
    super.setModel(chatModel);
    this.mainChat.setModel(chatModel);
  }

  override abortTrashed(id: string): void {
    super.abortTrashed(id);
    this.mainChat.abortTrashed(id);
  }
}
