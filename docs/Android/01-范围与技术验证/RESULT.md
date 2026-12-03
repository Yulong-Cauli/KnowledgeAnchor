# 执行结果

原型已实现为安卓 Activity 与本地 WebView。应用通过系统文件选择器读取分享包，复用桌面端的 Claim 解析、搜索规则，以及 Markdown/KaTeX 阅读器。页面资源和公式字体随 APK 提供，文本、图片与快照清单通过 WebView 的本地请求接口读取。PDF 使用 Android 的 PDF 阅读组件。

构建使用 JDK 17.0.21.1、Gradle 9.6.0、Android Gradle Plugin 9.5.0 和 Android SDK 37。实际 APK 配置为 `compileSdk = 37`、`targetSdk = 37`、`minSdk = 34`。

Android 17 模拟器以桌面导出代码生成的示例包验证了断网选包后的阅读、图片、公式、库内跳转和 PDF。REDMI K100 的首版真机验收已由用户确认通过。

[Android 17 实测日志](../../../logs/android-smoke-37.log) · [离线 PDF 截图](../../../logs/android-offline-pdf-emulator-5580.png)
