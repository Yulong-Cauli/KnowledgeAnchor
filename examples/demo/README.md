# 示例知识库（demo）

这是 KnowledgeAnchor 的自带示例库：几条合成笔记与 Claim 卡，用于在不动个人资料的情况下试用网页、CLI 与导入导出。

## 打开方式

在程序目录中运行下列命令。打开 [http://127.0.0.1:4780/](http://127.0.0.1:4780/) 查看示例。

```bash
# 网页（只读浏览）
node tools/serve.mjs --data examples/demo --readonly

# 校验与索引
node tools/ka.mjs validate --data examples/demo
node tools/ka.mjs index --data examples/demo
```

要试编辑、签署或导入，可以按[可写试用步骤](../../docs/usage.md#可写试用)把示例复制到独立目录。

## 内容

| 文件 | 说明 |
|---|---|
| `library/入门示例/示例笔记-知识库用法.md` | 展示通用笔记的「类型」头与两层结构约定。 |
| `library/入门示例/示例笔记-稀疏注意力.md` | 展示论文笔记的三行头、插图、表格与公式。 |
| `claims/claim-demo-sparse-attention-token-complexity.md` | asserted 卡：已记录主张，等待用户签署。 |
| `claims/claim-demo-demo-library-renders-offline.md` | verified 卡：演示用户已签署的完整 `signoff` 结构。 |

全部内容为示例而写，不代表真实论文结论；图片为自绘 SVG。删除或改写都不影响主程序。
