// 把飞书文档块压成"可读大纲"：索引 + block_id + 类型 + 文本摘要。
// 用途：定位要修改的块，以及给模型一份不至于爆上下文的结构视图。

import { contentKeyOf, elementsToMarkdown } from './md.mjs'

const TYPE_NAME = {
  page: 'page',
  text: 'text',
  heading1: 'h1', heading2: 'h2', heading3: 'h3', heading4: 'h4',
  heading5: 'h5', heading6: 'h6', heading7: 'h7', heading8: 'h8', heading9: 'h9',
  bullet: 'bullet', ordered: 'ordered', code: 'code', quote: 'quote',
  todo: 'todo', callout: 'callout', divider: 'divider',
  image: 'image', file: 'file', table: 'table', table_cell: 'cell',
  quote_container: 'quote_box', grid: 'grid', grid_column: 'grid_col',
}

function plainText(s, max = 90) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max) + '…' : t
}

/**
 * @returns {Array<{index:number, blockId:string, type:string, level:number, text:string, children:number}>}
 */
export function blocksToOutline(blocks, { includeEmpty = true } = {}) {
  const byId = new Map(blocks.map((b) => [b.block_id, b]))
  const outline = []
  let index = 0

  const walk = (block, depth) => {
    if (!block) return
    const key = contentKeyOf(block)
    const type = (block.block_type === 1 || key === 'page') ? 'page' : (TYPE_NAME[key] || (key ? key : `type${block.block_type}`))
    const content = key ? block[key] : null
    let text = ''
    if (content?.elements) text = elementsToMarkdown(content)
    else if (key === 'image') text = `[图片 token=${content?.token || ''}]`
    else if (key === 'table') text = `[表格 ${content?.property?.row_size || '?'}×${content?.property?.column_size || '?'}]`
    else if (key === 'divider') text = '---'

    const isPage = type === 'page'
    if (!isPage) {
      index += 1
      outline.push({
        index,
        blockId: block.block_id,
        type,
        level: depth,
        text: plainText(text),
        children: (block.children || []).length,
      })
    }
    for (const cid of block.children || []) walk(byId.get(cid), isPage ? depth : depth + 1)
  }

  const root = blocks.find((b) => b.block_type === 1 || b.page)
  if (root) walk(root, 0)
  else for (const b of blocks) walk(b, 0)

  return includeEmpty ? outline : outline.filter((r) => r.text)
}
