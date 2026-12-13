import assert from 'node:assert/strict';import fs from 'node:fs';import {createRequire}from'node:module';import{createReader,resolveLink}from'../web/reader.mjs';
const require=createRequire(import.meta.url),md=require('../web/vendor/markdown-it/markdown-it.min.js'),katex=require('../web/vendor/katex/katex.min.js');
const r=createReader(md,katex);const input='# 章节\n\n## 章节\n\n$x^2$ 与 \\(y\\)\n\n$$\nx^2+y^2\n$$\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n![图片](<../assets/图 像.png>)\n\n<script>alert(1)</script>\n\n<img src="../assets/图像.png" onerror="alert(1)">\n\n[危险](javascript:alert(1))\n\n$\\href{javascript:alert(1)}{x}$';
const{html,headings}=r.render(input,'library/中文 空格/笔记.md');assert.match(html,/class="katex"/);assert.match(html,/table-scroll/);assert.match(html,/api\/resource/);assert.ok(!/<script|onerror=\"|href=\"javascript:/i.test(html));assert.deepEqual(headings.map(h=>h.id),['章节','章节-1']);
for(const value of ['javascript:alert(1)','data:text/html,x','file:///etc/passwd','//example.org/x','../../README.md','%6Aavascript:alert(1)'])assert.equal(resolveLink(value,'library/x/n.md'),null,value);
assert.equal(resolveLink('../中文%20目录/笔记.md#章节','library/x/a.md').kind,'note');assert.equal(resolveLink('../../claims/claim-test-one.md','library/x/a.md').kind,'claim');assert.equal(resolveLink('../assets/a.pdf','library/x/n.md').kind,'resource');
const figureSource = 'claims/claim-test-one.md';
const figureHtml = r.render('![plot](../experiments/example/profile/figures/plot.png)', figureSource).html;
assert.match(figureHtml, /<img src="\/api\/resource\?path=experiments%2Fexample%2Fprofile%2Ffigures%2Fplot\.png"/);
assert.equal(resolveLink('../experiments/example/results/plot.png', figureSource), null);
assert.equal(resolveLink('../experiments/example/figures/results.json', figureSource), null);
const resultLink = resolveLink('experiments/复算%20示例/results/metrics.json');
assert.equal(resultLink.kind, 'resource');
assert.equal(new URL(resultLink.href, 'http://localhost').searchParams.get('path'), 'experiments/复算 示例/results/metrics.json');
const punctuationLink = resolveLink('experiments/run%231/results/50%25.csv');
assert.equal(punctuationLink.path, 'experiments/run#1/results/50%.csv');
assert.equal(new URL(punctuationLink.href, 'http://localhost').searchParams.get('path'), 'experiments/run%231/results/50%25.csv');
assert.equal(resolveLink('experiments/example/checkpoints/run/results/metrics.json'), null);
// Old GitHub raw asset URLs of this project resolve to their checked-in local
// counterparts (offline reading); tables survive rendering. Synthetic note, no
// dependency on any personal library content.
const note = ['# 测试论文笔记','','| A | B |','| - | - |','| 1 | 2 |','','| A | B |','| - | - |','| 3 | 4 |','','| A | B |','| - | - |','| 5 | 6 |','','![图](https://raw.githubusercontent.com/Yulong-Cauli/KnowledgeAnchor/main/library/assets/SelfTestNote/Figure2.png)'].join('\n');
const rendered=r.render(note,'library/SelfTestNote.md').html;
assert.match(rendered,/library%2Fassets%2FSelfTestNote%2FFigure2\.png/);assert.equal((rendered.match(/<table>/g)||[]).length,3);
console.log('PASS safe Markdown, tables, formulas, HTML image subset, local assets and relative links');
