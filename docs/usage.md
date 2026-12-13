# 使用指南

[返回项目首页](../README.md)

## 准备

需要 Node.js 18 或以上。服务端使用 Node.js 内置模块，网页依赖随仓库提供。克隆仓库后，在程序目录中运行下文的命令。本机按 README 的布局放置时，这个目录是 `app/`。

```bash
git clone https://github.com/Yulong-Cauli/KnowledgeAnchor.git
cd KnowledgeAnchor
```

## 试用示例库

自带的 [示例库](../examples/demo/README.md)可以直接以只读方式打开。

```bash
node tools/ka.mjs validate --data examples/demo
node tools/serve.mjs --data examples/demo --readonly
```

浏览器打开 [http://127.0.0.1:4780/](http://127.0.0.1:4780/)。切换知识库时，在运行服务的终端按 `Ctrl+C` 停止，再用新命令启动。

### 可写试用

要试编辑、签署或分享包导入，可以把示例库复制到单独的目录。下面使用尚不存在的 `../ka-demo`。

macOS 或 Linux

```bash
cp -R examples/demo ../ka-demo
node tools/serve.mjs --data ../ka-demo
```

Windows PowerShell

```powershell
Copy-Item -LiteralPath 'examples/demo' -Destination '../ka-demo' -Recurse -ErrorAction Stop
node tools/serve.mjs --data ../ka-demo
```

## 打开自己的知识库

程序默认读取与程序目录并排的 `data/`。已有知识库可以直接启动。新建空库时，在 `data/` 中创建 `library/` 和 `claims/` 两个目录。

macOS 或 Linux

```bash
mkdir -p ../data/library ../data/claims
```

Windows PowerShell

```powershell
New-Item -ItemType Directory -Path '../data/library', '../data/claims' -Force
```

校验并启动默认知识库。

```bash
node tools/ka.mjs validate
node tools/serve.mjs
```

如果知识库在别处，给命令加上 `--data <目录>`，或设置 `KA_DATA`。下文的 `library/`、`claims/` 和 `exports/` 均相对知识库根目录。

## 只读与手机访问

网页默认只监听本机的 `127.0.0.1:4780`。加 `--readonly` 可以在浏览时隐藏编辑入口，并让服务端拒绝写入。

```bash
node tools/serve.mjs --readonly
```

可以用 `--port` 更换端口，用 `--host` 指定监听地址。在受信任的局域网或私有网络中，可以另开只读实例供手机访问。

```bash
node tools/serve.mjs --host 0.0.0.0 --port 4781 --readonly
```

手机访问 `http://<电脑在该网络中的 IP>:4781/`，网络和防火墙需允许连接该端口。服务没有登录认证，请把可写实例留在本机。

## 网页端怎么用

### 资料、搜索与阅读

默认入口 [资料](http://127.0.0.1:4780/#/materials) 从知识库的 `library/` 目录生成笔记清单，按分类浏览，不需要另外维护目录。`library/README.md` 标为目录入口；默认排除 `library/assets/` 内的论文转换全文。

- 搜索覆盖笔记的标题、路径、正文，以及 claim 的 id、title、tags、scope、证据与正文。多个关键词以空白分隔，要求全部命中，不区分英文大小写；关键词可以分布在不同字段。
- 结果区分“来源笔记 L1”和“Claim”，显示路径与命中片段。Claim 显示状态与立场。笔记分类只筛笔记，侧栏状态/tag 只筛 claim。
- 点击笔记进入只读阅读页，尽可能定位命中章节。支持六级标题、段落、嵌套列表、引用、代码块、标准 Markdown 表格、行内/块级 LaTeX 数学、图片、章节目录和锚点。
- 表格和长公式在局部横向滚动；图片保持比例，点击或按 Enter 放大。相对链接按笔记目录解析，区分笔记、claim、图片/PDF、外部链接。含空格的 Markdown 链接需使用标准的尖括号语法或 URL 编码。
- 笔记旁按 `note` 与 `evidence.source` 显示引用该笔记的 claim，去锚点、规范路径并去重，标明“主要来源 / 证据引用”；不按标题相似或 tag 自动关联。每项保留状态、立场和限定条件。引用关系不表示结论已被证实。
- 笔记与 claim 都提供源文件入口。未提供的原论文/PDF 链接不会猜测补齐；原笔记已有的 PDF 链接可直接打开。返回上一页或使用浏览器返回可找回当前页面会话中的关键词、筛选和阅读位置；整页刷新后不恢复搜索会话。

每次资料检索、阅读请求都重新读取文件；顶部“刷新”同时刷新 claim 列表和计数。Markdown 文件仍是唯一持久知识源，网页不编辑 `library/`。

渲染不执行嵌入脚本，不加载危险协议；资源接口只读 `library/` 内允许类型、`claims/` 与 `nightshift/` 中的 Markdown 真实文件，以及符合下文证据路径规则的实验文件，拒绝越界路径与指向目录外的符号链接。任意 HTML 排版不执行，仅兼容笔记常见的安全图片/居中容器；知识库自有 GitHub 插图链接使用已有本地素材。其他远程图片仍需要网络。Markdown 与公式库的固定版本、来源、许可证及校验值见 [阅读组件与许可证](../web/vendor/README.md)。

### 浏览 Claim

| 入口 / 分类 | 纳入规则 |
|---|---|
| 未签署 `/#/queue` | 全部 asserted，可随时打开查阅、编辑或签署。 |
| 待用户处理 | 全部 stale，只读。 |
| 全部 Claim `/#/claims` | 全部状态，含 refuted。 |
| 新建 `/#/new` | 顶部“新建 claim”入口；只读实例隐藏入口并拒绝写入。 |

列表支持状态多选、单 tag 和全文关键词筛选，可按 id、标题或状态排序。排序偏好保存在浏览器里。需要在终端查看 `asserted` 和 `stale` 卡片时，运行 `node tools/ka.mjs review`。

### 详情、编辑与起草

详情默认阅读，展示状态、立场、限定条件、证据引文与定位、关联 claim 和正文；可推翻条件只在有内容时显示。统计记录可以省略这一栏，有明确待检验预测的主张再填写。来源笔记及可解析的证据源可点击；“展开笔记”保留快速阅读能力。显式点击“编辑这张卡”后才显示表单。

本库实测或复算结果先归档到 `experiments/`，再在 `evidence.source` 填知识库根相对路径，例如 `experiments/<实验>/results/metrics.json`。运行平台的版本与链接记在实验运行记录中。`locator` 写运行版本和指标键、表格行或报告小节，`quote` 写对应的原始数值或报告摘录。支持实验或子运行中的 `RESULTS.md`、`RESULTS-*.md` 和 `RESULTS_*.md`，`results/` 中的 Markdown、JSON、JSONL、CSV、TSV、TXT、日志和 gzip 压缩的 JSONL/CSV/TSV，以及 `figures/` 中的图表。`data/`、`dataset(s)/` 和 `checkpoint(s)/` 子目录排除在证据路径之外。

可写实例中的 asserted 卡可编辑标题、立场、tags、scope、paper、note、related、证据、falsifiers 和正文。通用编辑只提交实际修改的字段。新卡初始为 asserted，默认立场 watch。

在本机可写网页打开 asserted 卡片，点击「签署」，填写签署名并确认。签署日期默认当天。确认时一次保存 `status: verified` 和 `signoff`。签署后卡片在网页中只读。

创建时校验“已有集合 + 新候选”，保存时校验“替换目标后的完整集合”，包括 id/文件名、必填非空白文本、完整证据、有效日期、来源文件和关联 id。可推翻条件允许省略或空列表；提供时须为非空白文本列表，系统不自动推断主张是否含预测。已有库非法时也会拒绝写入。校验失败不写卡片或索引，表单保留输入并显示错误；成功后原子写入卡片并重建索引。若卡片写入后索引重建失败，明确提示部分保存及重建方法，不报告完整成功。

切换页面或取消编辑时，页内对话框保护未保存输入；关闭/刷新浏览器使用原生离开提示。不提供完整草稿恢复。保存附带文件版本检查：若在表单打开后被外部编辑，返回冲突并保留输入，请重新读取后手动合并。该检查不能代替跨进程文件锁；检查与落盘间仍有很小的外部写入竞态，不支持多客户端协作。

### 图谱

桌面端的“图谱”入口（`/#/graph`）提供两种视图：

- **论文归属图**：根据 claim 的 `note` 字段连接来源笔记与 claim，同时显示 `related` 连边；只包含被 claim 引用的笔记，不是整个 `library/` 的目录图。
- **关联网络**：显示参与 `related` 关系的 claim 及其连边。

节点按 claim 状态着色，笔记用方形标识。支持状态/tag 筛选和标题/id 搜索、拖动节点、拖拽空白处平移、滚轮缩放及重新布局。悬停查看信息，点击 claim 打开详情，点击笔记节点切换关联高亮。

图谱中的边表示笔记归属或手工填写的关联，不代表主张已被验证或相互支持。

### 分享包导出与导入（.ka）

桌面端的“分享”入口（`/#/share`）把当前库的部分内容打包成一个可直接发送的 `.ka` 文件，或把别人发来的 `.ka` 合入当前库。

**导出**：勾选要分享的笔记、Claim 或两者。预览列出已选条目和自动附带的本地图片/附件；笔记连到未选笔记、引用所选笔记的 Claim 会作为建议列出，可勾选随包；选中 Claim 的 `note`、`evidence.source` 指向的本地文件与 `related` 关联卡单独列出，由发送方确认随包范围（核查材料类证据默认不随包）。缺失或未获准随包的必需依赖会标明，相关 Claim 先留在待处理列表，不会打包成缺证据的卡。外部证据网址保留原样。确认后先在内存打包，用导入端的校验规则重新打开核对文件、SHA-256 与必需依赖，通过后才写入当前库的 `exports/`（即 `data/exports/`），页面显示文件名与完整路径，重名自动生成新文件名。程序源码、Git 历史、索引、已有分享包排除在包外；研究草稿、工作日志默认不随包。

Claim 引用的实验文件在「核查材料与实验结果」里逐项勾选。包含实验结果的新包由支持这些证据路径的版本导入。

**导入**：从本地选取 `.ka` 或同格式的 `.zip`。先检查格式、版本（`manifest.json` 中 `format: knowledgeanchor-share`、`version: 1`）与清单，逐项核对归档条目、字节数与 SHA-256；拒绝越界路径、符号链接、重复路径、Windows 会落到同一文件名的条目，并限制文件数与解压后大小，包损坏或不支持时整包拒绝并说明原因。通过校验后预览能合入的内容：相同文件跳过；同路径或同 Claim id 内容不同，保留接收方原件并列出受影响条目；必需附件、证据或关联卡缺失或与接收方同名文件冲突时，依赖它的条目留在待处理列表。确认后写入当前库并重建索引，结果列出成功、跳过与待处理项；成功导入的笔记和 Claim 可直接搜索和阅读。重复导入同一分享包会得到相同的库内容。

导出保留 Claim 的完整正文与原有 id、`status`、`stance`、`scope`、`evidence`、`related` 和 `signoff`。收到外部 `verified` 卡时，可以查看原签署人和日期。用于高风险判断前，请核对签署人、证据和适用范围。包内路径与知识库根一致，把 `.ka` 改名为 `.zip` 后可用任意 ZIP 工具解压直接阅读 Markdown；旧 GitHub 插图地址在导出副本中已改写为包内相对链接，离线可读。

### 手机与主题

手机窄屏下，顶部“搜索”按钮展开搜索框，“筛选”按钮打开侧栏抽屉；详情页采用单列布局。图谱暂未适配移动端，请在桌面查看。

页面提供亮/暗主题，初次访问跟随系统，手工选择保存在当前浏览器中。仓库包含 Web App manifest 与主屏幕图标，可通过浏览器的“添加到主屏幕”等入口使用；当前没有离线缓存，访问时仍需服务运行且网络可达。
