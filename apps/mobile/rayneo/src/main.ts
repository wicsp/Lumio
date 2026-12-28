import {
  appContext, phoneShell, UIScene, Stack, Text, Button, TextField, Column, Scroll, Space,
  Dimension, state, fetch, AbortController, timers, type UI, type State,
} from "rapp"

const endpoint = "https://hub.example.com/v2/lens/receive"
const code = state(""), status = state("等待投送码"), title = state("")
const rows = [state(""), state(""), state(""), state("")]
let ticket = "", applied = 0, epoch = 0, visible = true, disposed = false
let pending: AbortController | undefined
let wake: unknown, expiry: unknown
function blank() {
  timers.clearTimeout(expiry)
  title.set("")
  rows.forEach(row => row.set(""))
}
function pause() {
  epoch++
  timers.clearTimeout(wake)
  pending?.abort()
  pending = undefined
  blank()
}
function forget(text: string) {
  pause()
  ticket = ""
  code.set("")
  applied = 0
  status.set(text)
}
function resume(delay = 0) {
  timers.clearTimeout(wake)
  if (visible && !disposed && ticket) wake = timers.setTimeout(() => void receive(), delay)
}
function validText(s: unknown): s is string {
  return typeof s === "string" && !!s.trim() && s.length <= 22 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s)
}
function apply(data: any, elapsed: number) {
  const card = data.card
  if (card.id !== "lumio" || !Number.isSafeInteger(data.seq) || data.seq < applied ||
    !/^[A-Za-z0-9_-]{6}$/.test(data.mark) || !Number.isSafeInteger(data.remaining) ||
    data.remaining < 0 || data.remaining > 90000) throw Error("FRAME")
  if (card.type === "ui.unmount" || data.remaining <= elapsed) {
    blank()
  } else {
    if (card.type !== "ui.mount" || card.rev !== data.seq || !validText(card.title) ||
      !Array.isArray(card.blocks) || !card.blocks.length || card.blocks.length > 4) throw Error("CARD")
    const lines = card.blocks.map((b: any, i: number) => {
      if (b.kind !== "text" || b.bind !== "abcd"[i] || !validText(card.data[b.bind])) throw Error("ROW")
      return card.data[b.bind]
    })
    title.set(card.title)
    rows.forEach((row, i) => row.set(lines[i] ?? ""))
    timers.clearTimeout(expiry)
    expiry = timers.setTimeout(blank, data.remaining - elapsed)
  }
  applied = data.seq
  status.set("接收端 " + data.mark + (title.get() ? " · 已更新" : " · 等待投送"))
}
async function receive(invite = "") {
  if (pending || disposed || !visible || (!invite && !ticket)) return
  const round = epoch, start = Date.now(), controller = new AbortController()
  pending = controller
  const timeout = timers.setTimeout(() => controller.abort(), 5000)
  let delay = 1400
  try {
    const response = await fetch(endpoint, {
      method: "POST", signal: controller.signal, credentials: "omit", redirect: "error", cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(invite ? { code: invite } : { ticket, applied }),
    })
    if (round !== epoch) return
    if ([401, 403, 404].includes(response.status)) {
      await response.body?.cancel().catch(() => {})
      if (round === epoch) forget("投送码或连接失效，请在 Lumio 重新生成")
      return
    }
    if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "application/json") throw Error("HTTP")
    const data = JSON.parse(await response.text())
    if (round !== epoch || controller.signal.aborted) return
    if (invite && !/^[A-Za-z0-9_-]{43}$/.test(data.ticket)) throw Error("PAIR")
    if (data.seq !== applied) delay = 100
    apply(data, Math.max(0, Date.now() - start))
    if (invite) ticket = data.ticket
  } catch {
    if (round !== epoch) return
    blank()
    delay = 3000
    status.set(ticket ? "连接中断，已清屏，正在重试" : "未确认配对，请检查网络或重新生成投送码")
  } finally {
    timers.clearTimeout(timeout)
    if (round === epoch) { pending = undefined; resume(delay) }
  }
}
function pair() {
  if (pending || ticket) return
  const input = code.get().trim()
  code.set("")
  if (!/^[A-Za-z0-9_-]{22}$/.test(input)) { status.set("需要 Lumio 生成的镜片投送码"); return }
  status.set("正在配对")
  void receive(input)
}
function exit() { disposed = true; forget("已退出") }

function row(str: State<string>, y: number, fontSize: number) {
  return Text({ str, maxLines: 1, gravity: "centerStart" }).style({
    translateX: 20, translateY: y, width: 500, height: 36, fontSize, textColor: 0x69ff87,
  })
}
class Lens extends UIScene {
  protected override buildContent(): UI {
    const off = appContext.onSceneVisibilityChanged(change => {
      if (change.target !== "glasses") return
      visible = change.visible
      if (visible) resume()
      else { pause(); status.set("镜片已隐藏，暂停接收") }
    })
    return Stack({ gravity: "topStart" }, [
      row(title, 5, 18), row(rows[0], 43, 22), row(rows[1], 84, 22), row(rows[2], 125, 22), row(rows[3], 166, 22),
    ]).style({ width: 540, height: 220, background: 0 }).onDispose(() => { off(); exit() })
  }
}
class Phone extends UIScene {
  protected override buildContent(): UI {
    const full = Dimension.percent(1)
    return Scroll({ axis: "vertical" }, [
      Column({}, [
        Text({ str: "Lumio 镜片  ·  0.1" }).style({ fontSize: 24, textColor: 0xffffff }),
        Space(18),
        Text({ str: status }).style({ width: full, fontSize: 17, textColor: 0x72e6a1 }),
        Space(16),
        Text({ str: "在 Lumio 的回答下点「投送到眼镜」，生成并粘贴投送码。核对接收端标识后，回 Lumio 确认投送。" }).style({ width: full, fontSize: 16, textColor: 0xccdcd8 }),
        Space(12),
        TextField({ bind: code, placeholder: "一次性镜片投送码", obscureText: true, autoCorrect: false }).style({ width: full }),
        Button({ label: "连接" }).design({ kind: "primary" }).style({ width: full }).onClick(pair),
        Space(10),
        Button({ label: "清屏并忘记连接" }).style({ width: full }).onClick(() => forget("已清除本机连接，请重新配对")),
        Space(14),
        Text({ str: "仅读取主动投送的页面。连接最长 30 分钟，退出后需重新配对。若切换应用后未更新，请回到此页。" }).style({ width: full, fontSize: 15, textColor: 0xccdcd8 }),
      ]).style({ width: full, padding: 20 }),
    ]).style({ width: full, height: full, background: 0x0b1918 }).onDispose(exit)
  }
}
export async function main() {
  await appContext.runScene(Lens, { on: "glasses" })
  await phoneShell.setPage("Lumio 镜片")
  await appContext.runScene(Phone, { on: "phone" })
}
