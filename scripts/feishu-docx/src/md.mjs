// 飞书 docx 块 → Markdown。
//
// 设计要点：
//   - 按"字段名"识别块类型（飞书把内容放在以类型命名的字段里，如 heading1/text/image），
//     比硬编码 block_type 数字更抗版本变化
//   - 图片先打占位标记，下载完再把文件名填回去，避免先猜扩展名
//   - 未知块类型不丢，输出可见的 HTML 注释，方便事后补支持

const META_KEYS = new Set([
  'block_id', 'block_type', 'parent_id', 'children', 'comments', 'revision_id',
  'comment_ids', 'created_time', 'updated_time', 'page_token',
])

const TEXT_LIKE = new Set([
  'text', 'heading1', 'heading2', 'heading3', 'heading4', 'heading5',
  'heading6', 'heading7', 'heading8', 'heading9', 'bullet', 'ordered',
  'code', 'quote', 'todo', 'callout', 'quote_container', 'task',
])

const HEADING_PREFIX = {
  heading1: '#', heading2: '##', heading3: '###', heading4: '####',
  heading5: '#####', heading6: '######', heading7: '#######',
  heading8: '########', heading9: '#########',
}

function contentKeyOf(block) {
  for (const key of Object.keys(block)) {
    if (META_KEYS.has(key)) continue
    if (typeof block[key] === 'object' && block[key] !== null) return key
  }
  return null
}

function styleOf(content) {
  return content?.style || {}
}

function escapeLinkAsText(s) {
  return String(s ?? '')
}

function elementToMarkdown(el) {
  if (!el || typeof el !== 'object') return ''
  if (el.text_run) {
    const raw = escapeLinkAsText(el.text_run.content)
    const st = el.text_run.text_element_style || {}
    let out = raw
    if (st.inline_code) out = '`' + out + '`'
    if (st.bold) out = '**' + out + '**'
    if (st.italic) out = '*' + out + '*'
    if (st.strikethrough) out = '~~' + out + '~~'
    if (st.link?.url) out = `[${out}](${st.link.url})`
    return out
  }
  if (el.equation) {
    const c = el.equation.content ?? el.equation.text ?? ''
    return c ? `$${c}$` : ''
  }
  if (el.mention_doc) return `[[文档:${el.mention_doc.title || el.mention_doc.token || ''}]]`
  if (el.mention_user) return `@${el.mention_user.user_id || '用户'}`
  if (el.reminder) return '[提醒]'
  if (el.inline_block) return `[内嵌块:${el.inline_block.block_id || ''}]`
  if (el.file) return `[附件:${el.file.token || ''}]`
  return ''
}

function elementsToMarkdown(content) {
  const els = content?.elements || []
  return els.map(elementToMarkdown).join('')
}

/**
 * 把块数组渲染成 Markdown。
 * @returns {{ markdown: string, images: Array<{blockId:string, token:string, marker:string}>, unknown: Array<{blockId:string, type:any}> }}
 */
export function blocksToMarkdown(blocks) {
  const byId = new Map(blocks.map((b) => [b.block_id, b]))
  const images = []
  const unknown = []
  const lines = []
  let imageSeq = 0
  let orderedCounter = 0
  let orderedIndent = -1
  let listIndentPrev = -1

  const root = blocks.find((b) => b.block_type === 1 || b.page) || blocks[0]
  const childrenOf = (b) => (b?.children || []).map((id) => byId.get(id)).filter(Boolean)

  const LIST_LINE = /^\s*([-*+]|\d+\.)\s/
  /** 列表紧跟正文时补一个空行，否则部分渲染器会把列表并进上一段 */
  function ensureListStart() {
    if (!lines.length) return
    const prev = lines[lines.length - 1]
    if (prev === '') return
    if (LIST_LINE.test(prev)) return
    lines.push('')
  }

  function renderBlock(block, depth) {
    const key = contentKeyOf(block)
    const content = key ? block[key] : null
    const indent = '  '.repeat(Math.max(0, depth))

    // 页面块（根块）可能不带 page 内容字段，只有 children
    if (block.block_type === 1 || key === 'page') {
      orderedCounter = 0
      for (const c of childrenOf(block)) renderBlock(c, depth)
      return
    }

    if (!key) {
      unknown.push({ blockId: block.block_id, type: block.block_type })
      lines.push(`${indent}<!-- 未识别块 ${block.block_id} (block_type=${block.block_type}) -->`)
      for (const c of childrenOf(block)) renderBlock(c, depth + 1)
      return
    }

    switch (key) {
      case 'page': { orderedCounter = 0; for (const c of childrenOf(block)) renderBlock(c, depth); return }

      case 'heading1': case 'heading2': case 'heading3': case 'heading4':
      case 'heading5': case 'heading6': case 'heading7': case 'heading8': case 'heading9': {
        const text = elementsToMarkdown(content).trim()
        lines.push(''); lines.push(`${HEADING_PREFIX[key]} ${text}`.trimEnd()); lines.push('')
        orderedCounter = 0
        return
      }

      case 'text': {
        const text = elementsToMarkdown(content).trim()
        if (text) lines.push(indent + text)
        for (const c of childrenOf(block)) renderBlock(c, depth + 1)
        orderedCounter = 0
        return
      }

      case 'bullet': {
        ensureListStart()
        const text = elementsToMarkdown(content).trim()
        lines.push(`${indent}- ${text}`.trimEnd())
        for (const c of childrenOf(block)) renderBlock(c, depth + 1)
        orderedCounter = 0
        return
      }

      case 'ordered': {
        ensureListStart()
        const st = styleOf(content)
        if (orderedIndent !== depth) { orderedCounter = 0; orderedIndent = depth }
        orderedCounter += 1
        const seq = st.sequence && st.sequence !== 'auto' ? st.sequence : orderedCounter
        const text = elementsToMarkdown(content).trim()
        lines.push(`${indent}${seq}. ${text}`.trimEnd())
        for (const c of childrenOf(block)) renderBlock(c, depth + 1)
        return
      }

      case 'todo': {
        ensureListStart()
        const st = styleOf(content)
        const text = elementsToMarkdown(content).trim()
        lines.push(`${indent}- [${st.done ? 'x' : ' '}] ${text}`.trimEnd())
        orderedCounter = 0
        return
      }

      case 'quote': {
        const text = elementsToMarkdown(content).trim()
        lines.push(`${indent}> ${text}`.trimEnd())
        orderedCounter = 0
        return
      }

      case 'quote_container': {
        for (const c of childrenOf(block)) renderBlock(c, depth + 1)
        orderedCounter = 0
        return
      }

      case 'callout': {
        const text = elementsToMarkdown(content).trim()
        if (text) lines.push(`${indent}> ${text}`.trimEnd())
        for (const c of childrenOf(block)) renderBlock(c, depth + 1)
        orderedCounter = 0
        return
      }

      case 'code': {
        const st = styleOf(content)
        // Feishu 的 language 是数字枚举，未经核实的编号一律不输出，
        // 免得生成 ```22 这种非法围栏
        const lang = typeof st.language === 'string' ? st.language.trim() : ''
        const body = elementsToMarkdown(content)
        lines.push('```' + lang)
        lines.push(body.replace(/\n$/, ''))
        lines.push('```')
        orderedCounter = 0
        return
      }

      case 'divider': {
        lines.push(''); lines.push('---'); lines.push('')
        orderedCounter = 0
        return
      }

      case 'image': {
        imageSeq += 1
        const token = content?.token || ''
        const marker = `{{IMAGE:${block.block_id}}}`
        if (token) images.push({ blockId: block.block_id, token, marker, seq: imageSeq })
        lines.push(''); lines.push(marker); lines.push('')
        orderedCounter = 0
        return
      }

      case 'file': {
        const token = content?.token || ''
        const name = content?.name || '附件'
        lines.push(`[附件 ${name}](${token})`)
        orderedCounter = 0
        return
      }

      case 'table': {
        const info = renderTable(block, content, byId, childrenOf)
        if (info) { lines.push(''); lines.push(...info); lines.push('') }
        orderedCounter = 0
        return
      }

      case 'table_cell': {
        // 由 table 统一渲染，单独出现时按文本处理
        for (const c of childrenOf(block)) renderBlock(c, depth)
        return
      }

      default: {
        const text = content && content.elements ? elementsToMarkdown(content).trim() : ''
        if (text) lines.push(indent + text)
        for (const c of childrenOf(block)) renderBlock(c, depth + 1)
        orderedCounter = 0
        return
      }
    }
  }

  function renderTable(tableBlock, tableContent, byIdFn, childrenFn) {
    const cells = tableContent?.cells
    const prop = tableContent?.property || {}
    const rowSize = prop.row_size
    const colSize = prop.column_size
    if (!Array.isArray(cells) || !rowSize || !colSize) return null

    const cellText = (cellId) => {
      const cellBlock = byIdFn.get(cellId)
      if (!cellBlock) return ''
      const parts = []
      // 单元格自身可能直接带文本内容
      const ownKey = contentKeyOf(cellBlock)
      if (ownKey && cellBlock[ownKey]?.elements) {
        const t = elementsToMarkdown(cellBlock[ownKey]).trim()
        if (t) parts.push(t)
      }
      // 常规结构：table_cell 的 children 里才是文本块
      for (const c of childrenFn(cellBlock)) {
        const k = contentKeyOf(c)
        const cc = k ? c[k] : null
        const t = cc?.elements ? elementsToMarkdown(cc).trim() : ''
        if (t) parts.push(t)
        for (const gc of childrenFn(c)) {
          const gk = contentKeyOf(gc)
          const gcc = gk ? gc[gk] : null
          const gt = gcc?.elements ? elementsToMarkdown(gcc).trim() : ''
          if (gt) parts.push(gt)
        }
      }
      return parts.join(' ').replace(/\|/g, '\\|').replace(/\n/g, ' ')
    }

    const out = []
    const headerCells = []
    for (let c = 0; c < colSize; c++) headerCells.push(cellText(cells[c]))
    out.push('| ' + headerCells.join(' | ') + ' |')
    out.push('|' + Array.from({ length: colSize }, () => '---').join('|') + '|')
    for (let r = 1; r < rowSize; r++) {
      const row = []
      for (let c = 0; c < colSize; c++) row.push(cellText(cells[r * colSize + c]))
      out.push('| ' + row.join(' | ') + ' |')
    }
    return out
  }

  if (root) renderBlock(root, 0)
  else for (const b of blocks) renderBlock(b, 0)

  // 收尾：压缩连续空行
  const markdown = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
  return { markdown, images, unknown }
}

export { contentKeyOf, elementsToMarkdown }
