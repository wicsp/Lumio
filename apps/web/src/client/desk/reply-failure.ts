import { genericHubError } from "../api.ts";
import { lang } from "../i18n.ts";

// Map protocol errors only. Never infer intent from a message or model output.
export function replyFailure(code?: string, unknown = false, zh = lang() === "zh") {
  const review = unknown || code === "native.unknown" ||
    code === "执行结果未知，请先核查再继续。" || code === "The execution outcome is unknown. Review results before continuing.";
  if (review) return {
    review, resumable: false,
    text: zh ? "上一次操作的结果待核实。请在主助手设置里检查，避免重复执行。"
      : "Review the previous operation in assistant settings before repeating it.",
  };
  if (code === "native.model_failed") return {
    review: false, resumable: true,
    text: zh ? "Codex 未能回复，没有执行操作。下次发送会自动重建会话。"
      : "Codex failed before taking any action. Your next message starts a fresh session.",
  };
  const generic = !code || genericHubError(code);
  return { review: false, resumable: false,
    text: generic ? (zh ? "这次回复未完成，请在讨论中查看发送记录。" : "Reply incomplete. Check the discussion for the saved request.") : code };
}
