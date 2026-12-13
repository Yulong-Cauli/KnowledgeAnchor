# KnowledgeAnchor iOS 离线版

进行中。目标是在 iPad 与 iPhone 上离线浏览桌面导出的 `.ka`，功能与 Android 离线版对等：只读，签署仍在桌面完成。

采用离线 PWA 而不是原生 App。开发机是 Windows，没有 Mac，只有免费 Apple ID：原生 App 的免费签名 7 天过期，且无法在 Mac 之外完成。PWA 由 Safari「添加到主屏幕」安装，免费且不过期，站点发布在 GitHub Pages。

离线页面位于 `web/mobile/`，与 Android 共用，平台差异经构建时二选一的 `platform.mjs` 隔离。

| 阶段 | 状态 | 内容 |
| --- | --- | --- |
| 0 共用层 | 完成 | 离线页面从 `android/` 抽到 `web/mobile/`；Android 构建改为从该目录同步，桌面测试与模拟器冒烟回归通过 |
| 1 范围与技术验证 | 进行中 | 构建、Pages 发布、探针页真机自检 |
| 2 知识包与本地存储 | 未开始 | `.ka` 校验、OPFS 快照存储、导入 |
| 3 浏览与检索 | 未开始 | iPad / iPhone 适配、pdf.js、外链与返回 |
| 4 发布与真机验收 | 未开始 | 工作流定稿、文档、验收记录 |
