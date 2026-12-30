#set page(width: 400pt, height: 520pt, margin: (x: 36pt, y: 36pt), numbering: "1 / 1")
#set text(font: ("New Computer Modern", "PingFang SC"), size: 11pt, lang: "zh", fill: rgb("#233233"))
#set par(leading: 0.95em)
#let label(t) = text(size: 9pt, weight: "bold", fill: rgb("#207666"), t)
#label[LAB   /   01       ·       合成样本]
#v(16pt)
#text(size: 23pt, weight: "bold")[间隔练习的记录]
#v(8pt)
分数反映当下的提取表现。比较两次分数之前，先把材料难度和测试条件放到同一张表里。
#v(8pt)
#set table(stroke: none, inset: 8pt, align: (left, center, center), fill: (_, y) => if y == 0 {rgb("#deeee9")} else { rgb("#f6f8f7") })
#table(columns: (1fr, 1fr, 1fr), [条件], [即时], [七天后], [反复阅读], [90], [54], [主动提取], [85], [68])
#v(8pt)
#label[保持率]
$ R = S_7 / S_0 $
可以把这个比值作为下一步的线索。以上数字仅为演示，不代表真实研究结论。
#pagebreak()
#label[LAB   /   02       ·       讨论]
#v(16pt)
#text(size: 23pt, weight: "bold")[第二页观察]
#v(8pt)
如果两组学习者在第一次测验就出现差异，仅看保持率还会遗漏什么？
$ Delta S = S_7 - S_0 $
#pagebreak()
#label[LAB   /   03       ·       附录]
#v(16pt)
#text(size: 23pt, weight: "bold")[第三页回读]
#v(8pt)
保留原始记录和复述文本。下一轮加入对照条件，检查提示词对结果的影响。
