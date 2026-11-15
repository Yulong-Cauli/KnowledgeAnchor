---
id: claim-demo-demo-library-renders-offline
title: "示例：本示例库的笔记插图在本机网页可离线打开"
type: claim
status: verified
scope: "示例库 demo；本地网页 serve.mjs 默认端口；不涉及其他部署方式"
tags: [demo, reader]
note: library/入门示例/示例笔记-知识库用法.md#阅读器支持什么
paper: null
stance: adopt
evidence:
  - source: library/入门示例/示例笔记-稀疏注意力.md
    locator: "§1 插图"
    quote: "![DoorDoor 的合并流程示意（自绘示例图）](../../assets/示例笔记-稀疏注意力/Figure1.svg)"
    relation: supports
related: [claim-demo-sparse-attention-token-complexity]
signoff:
  by: 示例用户
  at: 2026-11-15
---

## 这条主张是什么意思

示例演示卡（已签署状态的样子）：打开示例库的本地网页，论文笔记 §1 的 SVG 插图无需网络即可显示。

## 证据支持到哪里

插图使用相对链接指向 `library/assets/` 内的本地文件，资源接口按白名单读取；这是本库阅读器的既定行为，示例图已实际打开核对。

## 适用范围与迁移限制

只对本地网页成立；把笔记导出为静态 HTML 或发布到其他渲染器时，相对链接是否可解析取决于对方环境。
