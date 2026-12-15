import { isRecall, localDay } from "./recall.ts";

// A calendar date, a question mark or a short message alone is not enough to
// discard the desk. Keep references, user actions and ambiguous follow-ups.
const reference = /\[\[|https?:\/\/|[这那][个篇段里些份张页本次种条句话]|它|上述|上面|前面|刚才|当前页|页面|上文|下文|刚刚|对话|这边|那里|该[文页项]|前一|基于|根据|文档|文件|书签|批注|选区|段落|双链|桌面|书桌|选中|划线|右侧|左侧|附件|资料|文中|原文|论文|文章|笔记|项目|任务|计划|日程|日历|提醒|待办|通知|会议|我们|我的/iu;
const action = /记录|保存|导入|打开|写入|新建|创建|修改|删除|接着|部署|发送|添加|收藏|对比|展示|改写|写到|放到|记下|导出|委派|日记|日志|历史/iu;
const englishContext = /\b(?:here|this|these|that|those|it|its|them|above|selected|selection|right|left|following|document|history|desk|page|papers?|articles?|notes?|tasks?|projects?|calendar|remind|schedule|my|our|we|file|save|open|create|import|write|delete|update|find in|show|display|send)\b/iu;
const publicSubject = /天气|气温|降雨|下雨|空气质量|台风|汇率|股价|新闻|热搜|路况|比分|日出|日落|几号|星期几|周几|几点|\b(?:weather|forecast|temperature|rain|news|exchange rate|stock price|score|what time|what day|today['’]s date)\b/iu;
const factual = /^(?:请问|请|帮我查一下|帮我查查)?(?:什么是|为什么|如何|怎样).{3,}|^.{2,80}(?:是什么|怎么用|是多少|在哪里|的定义|的原理)|^(?:what (?:is|are)|where is|who is|when did|how (?:does|do)|why (?:does|is))\s+.{3,}/iu;
const followUp = /^(?:那|再|还有|换成|改成|接下来|明天呢|后天呢)|呢[？?。!！]*$|^(?:and|also|how about|what about)\b/iu;

function needsContext(text: string) {
  return reference.test(text) || action.test(text) || englishContext.test(text) || isRecall(text);
}

export function questionMode(message: string, previous?: string) {
  const text = message.trim();
  if (needsContext(text)) return;
  if (followUp.test(text) && previous && !needsContext(previous) &&
      (publicSubject.test(previous) || factual.test(previous))) return "followup";
  if (/^(?:你好|嗨|hello|hi)[！!。.]?$/iu.test(text)) return "standalone";
  if (publicSubject.test(text) || (!followUp.test(text) && factual.test(text))) return "standalone";
}

const live = /几点|现在.{0,6}时间|当前时间|精确时间|实时时间|时间戳|当地时间|时差|\b(?:what time|current time|time now|time is it|timestamp|local time)\b/iu;
const relative = /(?:半|一刻|[\d一二两三四五六七八九十百]+)\s*(?:个?小时|分钟?|刻钟|秒钟?)\s*(?:之?[后内]|以后)|倒计时|(?:过|再等)\s*[\d半一二两三四五六七八九十百]+\s*(?:个?小时|分钟?|秒)|\b(?:in|after)\s+(?:\d+|an?|half|one|two|five|ten|twenty)\s+(?:hours?|minutes?|seconds?)\b/iu;

export function turnClock(message: string, sentAt: string, zone?: string) {
  const timezone = zone ?? "UTC";
  const date = localDay(sentAt, timezone);
  return {
    data: { current_date: date, clock_timezone: timezone, ...(!zone && { timezone_fallback: true }),
      ...(relative.test(message) && { sent_at_utc: sentAt }) },
    live: live.test(message),
  };
}

export function clockTool(now: () => Date) {
  return {
    spec: { name: "time__now", description: "Read the current UTC time.",
      input_schema: { type: "object", properties: {}, additionalProperties: false } },
    effect: "read" as const,
    async execute() { return { now_utc: now().toISOString() }; },
  };
}
