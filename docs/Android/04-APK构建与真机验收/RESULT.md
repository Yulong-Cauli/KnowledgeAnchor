# 执行结果

已生成 Android v0.1.0 试装 APK。包名为 `org.knowledgeanchor.mobile`，构建目标为 API 37，最低版本为 API 34。Android Lint 报告无问题，APK 签名校验通过。

- [试装 APK](../../../android/build/outputs/apk/debug/KnowledgeAnchorAndroid-debug.apk)
- [桌面导出的示例包](../../../android/build/outputs/demo/KnowledgeAnchor-demo.ka)
- APK 的 SHA-256 为 `7f471ad78dc462414bc3258ed43d0aaf0bbb6106ab1dd287c5652d6f3707255c`。

Android 17（`CE2A.260420.051.A3`）与 Android 14（`UE1A.230829.050`）x86_64 模拟器均通过安装、系统选包、断网冷启动、中英文搜索、公式、表格、图片、PDF、Claim 证据与原签署展示、坏包保留旧快照、更新包替换与覆盖安装保留快照。桌面端 25 项回归和 Claim 读写往返自检通过。

从 `app/android/` 运行 `.\gradlew.bat assembleDebug lintDebug` 可使用相同项目配置重建。构建需 JDK 17、Android SDK Platform 37.0 和 Build-Tools 37.0.0。

用户确认 REDMI K100 真机验收通过。Android 17 模拟器的异常导入补测也已通过。 [异常导入结果](../02-知识包与本地存储/RESULT.md)

[Android 17 日志](../../../logs/android-smoke-37.log) · [Android 14 日志](../../../logs/android-smoke-34.log) · [桌面端回归日志](../../../logs/android-desktop-regressions.log) · [Lint 报告](../../../android/build/reports/lint-results-debug.html)
