# 范围与技术验证

## 任务要求

- 写 `tools/build-mobile.mjs`，把共用页面、阅读器模块与随包依赖组装成可静态托管的站点：文件原样拷贝到一个扁平目录，页面全部使用相对地址，以便发布在 GitHub Pages 的 `/KnowledgeAnchor/` 子路径下；校验页面与模块引用的每个地址都在站点内；生成带内容版本的 Service Worker，只缓存应用外壳。`.github/workflows/pages.yml` 在推送到 main 后构建并发布。
- 入库 pdf.js 6.5.438 的 legacy 构建与图像解码器，只进 PWA 构建；Android 仍用系统 PDF 组件。
- 发布探针页 `probe.html`，在真实 iPad 与 iPhone 上检查：OPFS 写入、随机读取、改名、覆盖与删除目录；`deflate-raw` 与 `gzip` 解压流；WebCrypto SHA-256 与单个 96 MiB 缓冲区；Service Worker 断网冷启动；带后缀过滤的文件选择器能否选中 `.ka`；外链的打开方式；边缘右滑返回；安全区与全屏对话框；持久化存储申请；Markdown、公式与 pdf.js 渲染。结果由使用者复制报告带回，不上传。
- 记录设备机型、系统版本与各项结果。不通过的项在本阶段的执行结果中确定替代方案。

## 验收标准

- 本机：`node --test tests/mobiletest.mjs` 通过；`node tools/build-mobile.mjs --probe` 产出闭合的文件集合；无头 Chrome 中探针的自动检查全部通过，断开网络后重新加载，页面由 Service Worker 提供。
- 真机：iPad 与 iPhone 各有一份自检报告。OPFS、解压流、SHA-256、Service Worker、文件选择器、渲染这些阻塞项全部通过，或者已有确定的替代方案。
