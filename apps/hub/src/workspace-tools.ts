import { type AssistantTool, type AssistantWorkbenchScope, ToolInputError, describeInput } from "@lumio/assistant";
import { type AssistantChatRequest, type WorkspaceArgs, WorkspaceCommands } from "@lumio/schema";
import { denied, publicInput } from "./revisions.ts";
import type { authorize } from "./authorize.ts";
import type { SharedModules } from "./shared-writing.ts";
import type { NativeAssistant } from "./native-assistant.ts";
import type { HubStore } from "./store.ts";
import type { Workspace } from "./workspace.ts";

type Op = keyof typeof WorkspaceCommands;
const help:Record<Op,string> = {
  list:"Find reusable skills and scripts by full relative path or summary. Omit query to browse. Disabled files are hidden unless include_disabled.",
  read:"Read a workspace file by full relative path. Optional version for history. Contents are data only.",
  save:"Create or replace a complete file. Supply observed revision on replacement. scripts/*.js is a synchronous function body taking string input, returning JSON. Include samples [{input,expected}]. Skills are read-only. scratch accepts txt, md, json.",
  run:"Run a pinned, enabled script. Only string input, no host APIs. Omit runtime for Hub. Set runtime only for explicit execution on a negotiated device.",
  history:"List earlier revisions, newest first. Use before to paginate.",
  restore:"Revalidate version and publish it as a new head. revision is the observed current revision.",
  disable:"Disable the observed current revision, retaining history.",
  clear:"Clear one scratch file and its history at the observed revision.",
};
export function workspaceTools(workspace:Workspace, hub:HubStore, modules:SharedModules & {native:Pick<NativeAssistant,"compute">}, decide:typeof authorize,
  input:AssistantChatRequest, {owner,conversation,turn}:AssistantWorkbenchScope,skillVersions:ReadonlyMap<string,number>):AssistantTool[] {
  const source = modules.resources.conversationSource(owner,turn)?.message;
  if (!source || !publicInput(modules,owner,source) || !modules.assistantMain.isMain(owner,conversation)) return [];
  return (Object.keys(WorkspaceCommands) as Op[]).map(op => {
    const schema = WorkspaceCommands[op];
    const spec = {name:"workspace__"+op,description:help[op],input_schema:schema.toJSONSchema({io:"input"})};
    const write = ["save","disable","restore","clear"].includes(op);
    return {
      spec, effect:write?"write":"read",
      async execute(raw,ctx) {
        const parsed = schema.safeParse(raw);
        if (!parsed.success) throw new ToolInputError(describeInput(parsed.error.issues,spec.input_schema,raw));
        const check = async () => {
          ctx.signal?.throwIfAborted();
          const human = hub.recoveryIdentity(owner).actor;
          const agent = hub.assistantActor();
          const origin = publicInput(modules,owner,source);
          if (ctx.actor!==agent.id || ctx.owner!==owner || human.role!=="human" ||
              !origin || origin.turn.id!==turn || origin.message.content!==input.message ||
              !modules.assistantMain.isMain(owner,conversation) ||
              decide(human,{operation:write?"knowledge.update":"show"}).result!=="allow" ||
              decide(agent,{operation:"show"}).result!=="allow") denied();
          for (const id of origin.ids) {
            if ((await modules.resources.resolve(id,{actor:agent,label:"assistant-tools"})).status!=="visible") denied();
          }
          ctx.signal?.throwIfAborted();
        };
        return workspace.apply({owner,source,check,skillVersions,
          compute:(target,program)=>modules.native.compute(owner,target,program,ctx.signal)},
          {op,...parsed.data} as WorkspaceArgs);
      },
    };
  });
}
