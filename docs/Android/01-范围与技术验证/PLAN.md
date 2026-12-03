# 范围与技术验证

## 任务要求

- 首版面向个人安装，构建计划以 Android 17 SDK（API 37）、`compileSdk = 37` 和 `targetSdk = 37` 为基线。以 Android 17 为主要目标，REDMI K100 为主验收真机。为覆盖 2025–2026 年主流安卓机型，最低支持版本为 Android 14（`minSdk = 34`）。 [Android 17 SDK 官方说明](https://developer.android.com/about/versions/17/setup-sdk) · [最低版本与目标版本](https://developer.android.com/guide/topics/manifest/uses-sdk-element)
- 用桌面导出流程从示例库生成 `.ka` 测试包，涵盖笔记、Claim、行内及块级公式、包内图片和证据链接。测试包中的 Claim 保留已有状态与签署信息。 [使用指南](../../usage.md) · [示例库](../../../examples/demo/README.md)
- 用安卓系统文件选择器打开测试包。优先复用现有 Markdown/KaTeX 阅读器，将脚本、样式和字体随应用打包，试通本地数据、资源链接及笔记和 Claim 跳转。现有网页通过 Node API 读取内容，原型需验证本地读取路径。 [现有阅读器](../../../web/reader.mjs)
- 确定导入、搜索、笔记、Claim 和附件之间的数据接口，并验证随包 PDF 的打开方式。

## 验收标准

- 在 Android 17 上用原型选中实际导出的示例包，在断网时打开一篇带公式的笔记，显示至少一张包内图片并访问一个库内链接。另用含 PDF 的测试包检查随包 PDF 的打开方式，记录原型表现和适配需求。
- 记录构建环境、实际使用的 `compileSdk`、`targetSdk`、`minSdk` 及其选择依据，以及 Android 17 测试环境、阅读器复用范围和本地数据接口。样例存在的限制及待解决问题记录在本子任务的执行结果中。
