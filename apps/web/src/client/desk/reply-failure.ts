import { genericHubError } from "../api.ts";
import { lang } from "../i18n.ts";

// Map protocol errors only. Never infer intent from a message or model output.
export function replyFailure(code?: string, unknown = false, zh = lang() === "zh") {
  if (code === "native.interrupted" || code === "native.write_uncertain") return {
    review: false, resumable: true,
    text: code === "native.interrupted"
      ? (zh ? "这次回复中断了。继续发言会接上历史，之前的操作不会重试。"
        : "Reply interrupted. Send a new message to continue with your history. No actions will be replayed.")
      : (zh ? "有一项写入尚未确认，已暂停重复提交。你可以继续聊天，或让我查看操作结果。"
        : "A write is unconfirmed. Duplicate submissions are paused. You can still chat or ask me to check the result."),
  };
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
