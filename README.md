# KnowledgeAnchor

KnowledgeAnchor 是一个本地的个人研究知识库。它帮你记录一条研究结论来自哪里、在什么条件下成立，以及你已经核查到哪一步。

论文和通用笔记保存在 `library/`，实验结果归档在 `experiments/`。可核查的判断和统计结论写成 Claim，保存在 `claims/`，附上证据、适用范围和你的立场。笔记和 Claim 都用 Markdown 保存，可以在本地网页浏览、检索和复核。

**只有用户本人能签署 Claim，将其标记为 `verified`。**

## 目录布局

这个仓库包含 KnowledgeAnchor 的程序、文档和示例库。你自己的笔记、Claim 和实验结果存放在本地知识库。程序默认读取与程序目录并排的 `data/`，也可以用 `KA_DATA` 指定其他位置。

下图以本机把程序放在 `app/` 的布局为例。`app/` 是 Git 工作区，`data/` 由你单独管理和备份。

```text
KnowledgeAnchor\
├─ AGENTS.md          本机项目操作规则
├─ app\               程序与文档（Git 工作区）
│  ├─ web\            网页、样式、阅读器和前端依赖
│  ├─ tools\          CLI、网页服务和 MCP 入口；lib\ 为共享实现
│  ├─ tests\          程序测试与测试用例数据
│  ├─ resources\      Claim 结构定义、Claim 模板和静态视图模板
│  ├─ docs\           使用、接入、程序设计文档；docs\local\ 由 Git 忽略
│  ├─ examples\       可单独打开的公开示例库
│  └─ logs\           本机程序运行日志，由 Git 忽略
└─ data\              本地知识库
   ├─ library\        正式笔记（含 assets\ 图片素材）
   ├─ claims\         Claim 卡片
   ├─ experiments\    实验设计、代码与结果
   ├─ nightshift\     研究复核队列、草稿、核查材料与报告
   ├─ TODO.md         个人待办
   ├─ index\          可重建的索引与静态浏览页
   └─ exports\        `.ka` 分享包输出目录
```

## 使用文档

- [使用指南](docs/usage.md)覆盖打开示例、建立自己的知识库和网页操作。
- [示例库](examples/demo/README.md)列出自带的笔记和 Claim。
- [MCP 接入说明](docs/mcp.md)说明如何让 Agent 读取知识库。

## 两层

- `library/` — **L1 来源层**：从论文、教材、博客等来源整理的知识，记录来源说了什么、怎么推导。论文笔记和数学基础都在这一层。
- `claims/` — **L2/L3 判决层**。每张卡记录一个可核查的判断或统计结论，附证据、适用范围和立场。

`library/` 是“来源与知识”，`claims/` 是“敢不敢用”。一条笔记可以提炼出多条 claim；一条 claim 也可以引用多篇笔记。两个目录都在知识库根（默认 `data/`）下，下文路径均相对知识库根。

## 信任等级

| 等级 | 位置 | 含义 |
|---|---|---|
| L1 | `library/` | 来源材料，可用于定义和背景查询 |
| L2 asserted | `claims/`，`status: asserted` | 已记录主张，用户尚未签署 |
| L3 verified | `claims/`，`status: verified` | 用户已签署，签署人和日期见 `signoff`，依据见 `evidence` |
| refuted / stale | `claims/` | 被推翻或过期，保留可追溯 |

“好不好用”是独立的一轴：`stance: adopt | trial | watch | avoid`。一条 claim 可以是真的，同时被你标成 `avoid`。

教材里的经典定义、定理和公式通常停在 L1：它们是查询和推导的工具，不是需要复现的实证 claim。只有当某条知识变成你愿意据此做选型、部署或写方案的判断时，才把它提炼成 claim，并写清 `scope`；若有明确待检验预测，再填写 `falsifiers`。统计记录可省略后者。

## 来源头

`library/` 的论文笔记沿用三行头（出处会议 / 是否开源 / 关键词）。教材、数学与通用笔记在标题下加一行：

**类型：** 通用基础 / 特定来源 / 综述

- **通用基础**：定义、标准定理、常见公式，不要求指定单一书目，不写 `来源`。
- **特定来源**：某个方法、实验结论或非标准约定，必须写 `来源`（书名 + 版次 + 章节，或论文/URL）；混合笔记把来源放到对应小节。
- **综述**：综合多份来源，参考文献列在文末。

这类笔记默认停留在 L1：可用于定义、背景和公式查询；涉及选型或部署的结论仍需落到 `verified` claim。

## 一条 claim 的生命周期

1. 读论文或教材，写/更新 `library/` 笔记（L1）。
2. 从笔记里提炼 claim，`status: asserted`，写清 `scope`、`evidence`、`stance`；有明确待检验预测时再填写 `falsifiers`，统计记录不强制设置。
3. 用户核阅证据后，在本机可写网页本人确认签署，或手工编辑 claim 文件。签署记录包含 `status: verified`、`signoff.by` 和 `signoff.at`。
4. `node tools/ka.mjs review` 列出 `asserted` 和 `stale` 卡片。`node tools/ka.mjs index` 生成 Agent 可读索引。

## Claim 命名

`id` 采用 `claim-<slug>`，slug 是描述内容的小写英文 kebab-case，例如 `claim-qwt-r2-gate-nonregression`。

- 用论文/方法 + 具体结论或机制命名，不用流水号；`tags` 负责分类，`id` 负责可读和可检索。
- 只用小写 ASCII 字母、数字和连字符；`claim-` 后以字母开头，总长不超过 80 字符；文件名必须与 id 相同（`claims/<id>.md`）。
- id 是永久句柄：一旦提交或被 `related` 引用，即使标题、scope 调整也不要改名。主张被替换时新建一条 claim 并在 `related` 中关联旧条目，由用户处理旧条目的 `refuted`/`stale` 状态。
- 撞名时不要加 `-2`，用限定词区分范围，例如 `claim-qwt-r2-gate-calibration` 与 `claim-qwt-r2-gate-testset`；若无法区分，说明两条应合并。

## Agent 怎么用

Agent 可以检索 `library/` 与 `claims/`，但引用时必须携带 claim id / 来源、`status` 和 `stance`：

- `asserted` 表示用户尚未签署。按实际证据注明作者报告、本库实测、复算或理论推导。
- `verified` 表示用户已签署。签署人和日期见 `signoff`。
- 高风险决策只允许使用 `verified`。

Agent 只能起草/修改 `asserted` 条目；不得修改 `verified / refuted / stale` 卡或任何 `signoff`，不得代为升级状态。`library/` 的改动须有用户授权；本机的完整操作规则见项目根目录的 AGENTS.md（不随程序仓库发布）。

## 目录与文件

| 路径 | 用途 |
|---|---|
| [`web/`](web/) | 本地网页的页面、样式、交互与图标资源。 |
| [`tools/`](tools/) | CLI、网页服务、MCP 入口；[`tools/lib/`](tools/lib/) 为共享解析/校验/搜索逻辑。 |
| [`tests/`](tests/) | 程序测试与测试用例数据。 |
| [`resources/claim.md`](resources/claim.md) / [`resources/claim.schema.json`](resources/claim.schema.json) | 卡片模板与结构定义。 |
| [`resources/view-template.html`](resources/view-template.html) | `viz` 静态视图模板。 |
| [`examples/`](examples/) | 可单独打开的公开示例库（`node tools/serve.mjs --data examples/demo`）。 |
| [`docs/mcp.md`](docs/mcp.md) | MCP 接入说明。 |
| `logs/`、`docs/local/` | 本机运行日志与内部记录；由 Git 忽略，不随程序发布。 |

知识库侧（默认 `data/`）的 `library/`、`claims/`、`experiments/`、`nightshift/`、`TODO.md`、`index/`、`exports/` 由使用者自己维护；`index/` 为派生物，可随时重建。

## 工具

```bash
node tools/ka.mjs validate   # 校验 claim 结构与链接
node tools/ka.mjs index      # 生成 index/claims.jsonl
node tools/ka.mjs review     # 列出 asserted 和 stale 卡片
node tools/ka.mjs viz        # 生成静态 index/view.html
node tools/serve.mjs         # 启动可读写的本地网页
node tools/serve.mjs --readonly  # 启动只读网页
node tools/mcp.mjs           # 启动供 Agent 客户端连接的只读 MCP（stdio）
node --test tests/mcptest.mjs  # MCP 协议与知识读取回归
node tests/selftest.mjs      # 检查 claim 解析/序列化往返及字段保留
node tests/webtest.mjs       # 隔离目录中检查真实创建/保存/调度/资源接口
node tests/readertest.mjs    # 检查 Markdown、公式、图片与链接过滤
node tools/check-materials.mjs   # 检查笔记与素材目录、图片引用的一致性
```

指定其他知识库时，网页服务、CLI 和素材检查工具使用 `--data <目录>`。MCP 使用 `--root <目录>`，详见 [MCP 接入说明](docs/mcp.md)。

`viz` 生成的是可直接打开的静态浏览快照；文件变更后需重新生成，不提供在线编辑。`serve.mjs` 提供实时读取文件的网页服务，启动前无需先运行 `index` 或 `viz`。

`validate` 检查必填字段、id/文件名、状态与立场、证据路径、关联 id、日期及 verified 的签署字段；它不判断原文引文是否准确，也不证明主张成立。`check-materials` 在素材目录无法匹配笔记或预期素材目录缺失/为空时返回失败，单独的未引用图片只作报告；加 `--verbose` 查看明细。

## Agent 通过 MCP 接入

只读 MCP 提供全文搜索、完整卡片读取、笔记读取和关联查询四个工具。由支持 stdio 的 Agent 客户端启动 `tools/mcp.mjs`，无需先运行网页；启动配置、参数与信任边界见 [MCP 接入说明](docs/mcp.md)。

返回结果携带状态、立场、适用范围与来源。`decision` 检索仅纳入已签署的 verified 候选，没有匹配时明确返回缺口。MCP 不提供写入或签署能力。

## 说明

知识库的 `library/` 最初来自 `D:\Research\Notes`，迁移时保留了原 Git 历史且未修改原仓库。当前论文与通用笔记索引见 `data/library/README.md`。
