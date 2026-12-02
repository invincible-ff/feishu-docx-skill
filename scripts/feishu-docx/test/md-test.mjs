// 离线自测：用合成的块数据验证 Markdown 转换，不访问网络。
// 结构尽量贴近飞书真实返回：表格是 table → table_cell → text 三层。

import { blocksToMarkdown } from '../src/md.mjs'

const run = (text, style = {}) => ({ text_run: { content: text, text_element_style: style } })
const text = (blockId, children, elements, style = {}) => ({
  block_id: blockId, block_type: 2, children, text: { style, elements },
})
const cell = (blockId, childId) => ({ block_id: blockId, block_type: 32, children: [childId], table_cell: {} })

const blocks = [
  { block_id: 'page', block_type: 1, children: ['h1', 't1', 'b1', 'o1', 'o2', 'img', 'tbl', 'cd', 'dv'] },
  { block_id: 'pgh2', block_type: 1, page: { elements: [run('')] } },

  { block_id: 'h1', block_type: 3, heading1: { elements: [run('1. 总体概览')] } },

  text('t1', [], [
    run('输入：'),
    run('sVehSpd_Kmph', { inline_code: true }),
    run('，单位 '),
    run('km/h', { italic: true }),
    run('。详见'),
    run('官方文档', { link: { url: 'https://example.com' } }),
  ]),

  { block_id: 'b1', block_type: 12, bullet: { elements: [run('负滞环：车速<0.5 → true')] }, children: ['b1c'] },
  { block_id: 'b1c', block_type: 12, bullet: { elements: [run('嵌套无序项')] } },

  { block_id: 'o1', block_type: 13, ordered: { style: { sequence: 'auto' }, elements: [run('第一步')] } },
  { block_id: 'o2', block_type: 13, ordered: { style: { sequence: 'auto' }, elements: [run('第二步')] } },

  { block_id: 'img', block_type: 27, image: { token: 'boxcnABCDEF', width: 1200, height: 600 } },

  {
    block_id: 'tbl', block_type: 31,
    table: { property: { row_size: 3, column_size: 2, header_row: true }, cells: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'] },
  },
  cell('c0', 'c0t'), text('c0t', [], [run('信号名')]),
  cell('c1', 'c1t'), text('c1t', [], [run('含义')]),
  cell('c2', 'c2t'), text('c2t', [], [run('VePP_bPTOEn', { inline_code: true })]),
  cell('c3', 'c3t'), text('c3t', [], [run('PTO 总使能')]),
  cell('c4', 'c4t'), text('c4t', [], [run('VePP_u8PTOSt')]),
  cell('c5', 'c5t'), text('c5t', [], [run('状态字 0~7')]),

  { block_id: 'cd', block_type: 14, code: { style: { language: 22 }, elements: [run('PTO_stt = 0;\nEXV_En = false;')] } },

  { block_id: 'dv', block_type: 22, divider: {} },
]

const { markdown, images, unknown } = blocksToMarkdown(blocks)

console.log('----- 渲染结果 -----')
console.log(markdown)
console.log('----- 检查项 -----')
const checks = [
  ['标题渲染', markdown.includes('# 1. 总体概览')],
  ['行内代码', markdown.includes('`sVehSpd_Kmph`')],
  ['斜体', markdown.includes('*km/h*')],
  ['链接', markdown.includes('[官方文档](https://example.com)')],
  ['无序列表', markdown.includes('- 负滞环')],
  ['嵌套无序项', /- 负滞环[^\n]*\n\s{2,}- 嵌套无序项/.test(markdown)],
  ['有序列表重新编号', markdown.includes('1. 第一步') && markdown.includes('2. 第二步')],
  ['图片占位', images.length === 1 && markdown.includes('{{IMAGE:img}}')],
  ['表格表头', markdown.includes('| 信号名 | 含义 |')],
  ['表格单元格', markdown.includes('| `VePP_bPTOEn` | PTO 总使能 |')],
  ['代码块无非法语言标记', markdown.includes('```\nPTO_stt = 0;') && !markdown.includes('```22')],
  ['分割线', markdown.includes('---')],
  ['无未识别块', unknown.length === 0],
]
let failed = 0
for (const [name, pass] of checks) {
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}`)
  if (!pass) failed++
}
console.log('')
console.log(failed === 0 ? `全部 ${checks.length} 项通过` : `${failed} 项未通过`)
process.exit(failed === 0 ? 0 : 1)
