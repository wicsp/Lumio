# 独立 Lumio · 阶段 C · Codex 执行与传输

基线 acb414ac，参见 [A3 传输对照](https://github.com/wicsp/Lumio/blob/cc9bc301/docs/tasks/experiments/independent-a/rpc/report.md) 和 [A4 官方进程对照](https://github.com/wicsp/Lumio/blob/cc9bc301/docs/tasks/experiments/independent-a/codex/report.md)。现行边界见[执行](../design/execution.md)与[助手](../design/assistant.md)。本次调整只在 Runtime 内部，继续使用官方 app-server 与既有 Hub 契约。

## 代码边界

- [rpc.ts](../../apps/runtime/src/native/rpc.ts) 统一处理字节流、待回执请求与连接收尾。借鉴 [Orca 的退出排空思路](https://github.com/stablyai/orca/blob/8f436573163765ba71687359a1c8d9bcdd8f01b7/src/main/provider-process/provider-exit-output-drain.ts)，按 Lumio 的管道与请求生命周期独立实现。未复制上游代码，未引入 Electron 或额外依赖。
- [codex.ts](../../apps/runtime/src/native/codex.ts) 为前台、研究阅读和交互 Job 提供线程开启与恢复、轮次启动、正文、追加和中断的共用实现。恢复时核对原线程。按线程号与轮次号丢弃不相干的事件。交互进程仍使用独立授权、沙箱、工作目录和工具策略。常规非交互 Job 保留现有执行方式。
- 前台保留流式正文，最终回复优先选择已完成的正式答复。前台按每轮开始前的线程 token 累计量做差，含同轮多次推理，重复快照不会叠加。恢复时缺前值、计数倒退或快照缺失则不展示推算值。账号配额仍由官方连接查询。

## 故障处理

1. 收到子进程退出后立即封住写入。最迟 1 秒后关闭读端，正常 EOF 先处理有效尾帧。读取中分段检查 4 × 1024 × 1024 个 UTF-16 单元的旧上限，兼容跨片 UTF-8、CRLF 和不带最后换行的完整 JSON。
2. stdin 发出背压后，等 drain 再按序送出。待写区最多 1024 条、总计 8 MiB。超时计入排队时间，实际写入前复查截止时间。排队超时和容量拒绝都不向子进程写入。对已交给 stdin 的请求，即使发生超时，仍保留结果未知的可能性。
3. 追加必须收到目标轮的回执才算送达。未发送或上游明确拒绝与结果未知区分处理。中断回执只表示命令已受理。回到可用状态仍要核对同轮终态、未确认副作用及相关进程停止情况。
4. 连接断开后不重发执行动作。Runtime 原有持久命令表先于就绪检查拦截重复交付，避免重复请求影响在跑的原轮。重连仅按原协议补交已有事件和结果。

## 复跑

使用 Bun 1.4.4 和隔离临时目录运行 `bun test --timeout 30000 apps/runtime/test/native-rpc.test.ts scripts/native-assistant.test.ts`。真实管道测试的进程只运行合成脚本。另以空目录作为 HOME 和 CODEX_HOME 验证 Mac 官方 CLI 0.177.1 的 initialize、model/list 和停止，模型目录返回 11 项。握手不验证登录和模型回答。

故障注入覆盖延迟末帧、继承管道未释放、中文拆包、大帧超限、32 × 128 KiB 背压、容量拒绝、排队超时、迟到回执、写后断线、线程恢复目标错误、工具运行中追加、过期中断终态、累计用量和重启去重。模拟中断只验证轮次和工具事件顺序，不能推断外部工具的修改已撤销。
