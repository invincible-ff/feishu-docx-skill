// 离线自测：Markdown → 飞书块 payload。不访问网络。
//   node test/md2blocks-test.mjs

import { parseMarkdown, markdownToBlocks, inlineToElements } from '../src/md2blocks.mjs'

const md = `# 1. 总体概览

数据预处理：一些状态的标志位集合。

## 1.1 VehStopFlg

输入：\`sVehSpd_Kmph\`，输出 \`bVehStopFlg\`。注意 **强约束** 与 *斜体*，见 [文档](https://example.com)。

- 车速 < 0.5 → true
  - 嵌套项
- 车速 > 1 → false

1. 第一步
2. 第二步

> 这是一段引用。

\`\`\`
PTO_stt = 0;
EXV_En = false;
\`\`\`

---

| 信号名 | 含义 |
|---|---|
| VePP_bPTOEn | PTO 总使能 |
`

const nodes = parseMarkdown(md)
const blocks = markdownToBlocks(md)

console.log('----- 节点类型序列 -----')
console.log(nodes.map((n) => n.kind + (n.level ? n.level : '')).join(' → '))

console.log('')
console.log('----- 生成的块（前 8 个）-----')
console.log(JSON.stringify(blocks.slice(0, 8), null, 2))

const checks = [
  ['标题层级', blocks[0].block_type === 3 && blocks[0].heading1],
  ['二级标题', blocks.some((b) => b.block_type === 4 && b.heading2)],
  ['段落', blocks.some((b) => b.block_type === 2 && b.text)],
  ['行内代码元素', blocks.some((b) => b.text?.elements?.some((e) => e.text_run?.text_element_style?.inline_code))],
  ['粗体元素', blocks.some((b) => b.text?.elements?.some((e) => e.text_run?.text_element_style?.bold))],
  ['斜体元素', blocks.some((b) => b.text?.elements?.some((e) => e.text_run?.text_element_style?.italic))],
  ['链接元素', blocks.some((b) => b.text?.elements?.some((e) => e.text_run?.text_element_style?.link))],
  ['无序列表', blocks.some((b) => b.block_type === 12 && b.bullet)],
  ['有序列表带 sequence', blocks.some((b) => b.block_type === 13 && b.ordered?.style?.sequence === 'auto')],
  ['引用', blocks.some((b) => b.block_type === 15 && b.quote)],
  ['代码块', blocks.some((b) => b.block_type === 14 && b.code)],
  ['分割线', blocks.some((b) => b.block_type === 22 && b.divider)],
  ['表格降级为段落', nodes.some((n) => n.kind === 'table')],
  ['无空内容运行', inlineToElements('abc').every((e) => e.text_run.content !== undefined)],
]

let failed = 0
console.log('')
console.log('----- 检查项 -----')
for (const [name, pass] of checks) {
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}`)
  if (!pass) failed++
}
console.log('')
console.log(failed === 0 ? `全部 ${checks.length} 项通过` : `${failed} 项未通过`)
console.log(`块总数：${blocks.length}`)
process.exit(failed === 0 ? 0 : 1)
