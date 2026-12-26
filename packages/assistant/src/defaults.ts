import type { BuiltinPath } from "@lumio/schema";
import report from "./defaults/report.md" with { type: "text" };
import coordination from "./defaults/coordination.md" with { type: "text" };
import knowledge from "./defaults/knowledge.md" with { type: "text" };
import desk from "./defaults/desk.md" with { type: "text" };
import read from "./defaults/read.md" with { type: "text" };
import write from "./defaults/write.md" with { type: "text" };
import background from "./defaults/background.md" with { type: "text" };
import dispatch from "./defaults/dispatch.md" with { type: "text" };
import recall from "./defaults/recall.md" with { type: "text" };

export type BehaviorReader = (path: BuiltinPath) => string;
export const assistantDefaults: Record<BuiltinPath, string> = {
  "prompts/report.md": report.trim(),
  "prompts/coordination.md": coordination.trim(),
  "prompts/knowledge.md": knowledge.trim(),
  "methods/desk.md": desk.trim(),
  "methods/read.md": background.trim() + " " + read.trim(),
  "methods/write.md": write.trim(),
  "methods/dispatch.md": background.trim() + " " + dispatch.trim(),
  "methods/recall.md": recall.trim(),
};
