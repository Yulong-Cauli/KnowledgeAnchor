---
id: claim-demo-sparse-attention-token-complexity
title: "示例：DoorDoor 合并一半 token 时注意力相对耗时约 0.31×（作者报告）"
type: claim
status: asserted
scope: "示例库虚构论文 DoorDoor；NeurIPS 2099 作者报告的数字；仅限其自建长文本基准；未独立复现"
tags: [demo, attention, efficiency]
note: library/入门示例/示例笔记-稀疏注意力.md#2-作者报告的关键数字
paper: "DoorDoor (NeurIPS 2099, 虚构示例)"
stance: watch
evidence:
  - source: library/入门示例/示例笔记-稀疏注意力.md
    locator: "§2 表格 / 第 2 节"
    quote: "DoorDoor（合并一半） | 2048 | 0.31× | 82.0"
    relation: supports
falsifiers:
  - "在示例库复现中，合并一半 token 的相对耗时高于 0.5×"
review_due: 2027-03-15
related: [claim-demo-demo-library-renders-offline]
signoff: null
---

## 这条主张是什么意思

示例演示卡：只重复作者在论文表格中报告的一个数字（合并一半 token 时相对耗时 0.31×），不主张方法有效或普适。

## 证据支持到哪里

仅有论文 §2 表格的一行数字（作者报告）。示例库没有复现，也没有第三方对照。

## 可能的解释与未排除的因素

0.31× 可能包含实现层面的额外加速（例如降精度），论文未拆分；这是示例中故意留下的缺口。

## 适用范围与迁移限制

仅限虚构论文的基准设置。真实项目中序列长度、任务类型和硬件都不同，不能直接迁移。

## 当前立场与下一步

示例流程演示：核对原文 → 独立复现 → 由用户在网页签署 verified。下一步是在真实使用中替换本示例卡。
