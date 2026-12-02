// Markdown → 飞书 docx 块。
//
// 用途：把规范化后的 Markdown 写回飞书文档（新建或追加）。
// 设计：先解析成中间节点（与飞书 API 解耦），再映射成块 payload，
//       这样接口字段变化时只改 nodesToBlocks 一处。

export const BLOCK_TYPE = {
  page: 1, text: 2,
  heading1: 3, heading2: 4, heading3: 5, heading4: 6, heading5: 7,
  heading6: 8, heading7: 9, heading8: 10, heading9: 11,
  bullet: 12, ordered: 13, code: 14, quote: 15, todo: 17,
  divider: 22, image: 27,
}

const MAX_RUN = 1800 // 单个 text_run 内容过长时切分，避免超限

/** 解析 Markdown 为中间节点数组 */
export function parseMarkdown(md) {
  const lines = String(md).replace(/\r\n/g, '\n').split('\n')
  const nodes = []
  let i = 0
  let inFence = false
  let fenceLang = ''
  let fenceBuf = []

  while (i < lines.length) {
    const line = lines[i]

    // 代码围栏
    const fence = line.match(/^```(\w*)\s*$/)
    if (fence) {
      if (!inFence) {
        inFence = true; fenceLang = fence[1] || ''; fenceBuf = []
      } else {
        inFence = false
        nodes.push({ kind: 'code', lang: fenceLang, text: fenceBuf.join('\n') })
      }
      i++; continue
    }
    if (inFence) { fenceBuf.push(line); i++; continue }

    if (!line.trim()) { i++; continue }

    // 分割线
    if (/^\s*---+\s*$/.test(line)) { nodes.push({ kind: 'divider' }); i++; continue }

    // 标题
    const h = line.match(/^(#{1,9})\s+(.*)$/)
    if (h) {
      nodes.push({ kind: 'heading', level: h[1].length, text: h[2].trim() })
      i++; continue
    }

    // 引用
    const q = line.match(/^\s*>\s?(.*)$/)
    if (q) {
      nodes.push({ kind: 'quote', text: q[1].trim() })
      i++; continue
    }

    // 任务列表
    const td = line.match(/^\s*[-*+]\s+\[( |x|X)\]\s+(.*)$/)
    if (td) {
      nodes.push({ kind: 'todo', done: td[1].toLowerCase() === 'x', text: td[2].trim() })
      i++; continue
    }

    // 无序列表（含缩进层级）
    const ul = line.match(/^(\s*)[-*+]\s+(.*)$/)
    if (ul) {
      nodes.push({ kind: 'bullet', indent: Math.floor(ul[1].replace(/\t/g, '  ').length / 2), text: ul[2].trim() })
      i++; continue
    }

    // 有序列表
    const ol = line.match(/^(\s*)\d+\.\s+(.*)$/)
    if (ol) {
      nodes.push({ kind: 'ordered', indent: Math.floor(ol[1].replace(/\t/g, '  ').length / 2), text: ol[2].trim() })
      i++; continue
    }

    // 表格：整块收集
    if (/^\s*\|/.test(line)) {
      const buf = []
      while (i < lines.length && /^\s*\|/.test(lines[i])) { buf.push(lines[i]); i++ }
      nodes.push({ kind: 'table', rows: parseTableRows(buf) })
      continue
    }

    // 普通段落
    nodes.push({ kind: 'paragraph', text: line.trim() })
    i++
  }

  return nodes
}

function parseTableRows(buf) {
  const rows = []
  for (const raw of buf) {
    if (/^\s*\|[\s\-:|]+\|\s*$/.test(raw)) continue // 对齐行
    const cells = raw.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
    rows.push(cells)
  }
  return rows
}

/** 行内 Markdown → text_run 元素数组（保留粗体/斜体/行内代码/链接） */
export function inlineToElements(text) {
  const out = []
  const src = String(text ?? '')
  // 依次切出 `code` / **bold** / *italic* / [text](url)，其余为普通文字
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(\[[^\]]+\]\([^)]+\))/g
  let last = 0
  let m
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) pushPlain(out, src.slice(last, m.index))
    const token = m[0]
    if (token.startsWith('`')) {
      pushRun(out, token.slice(1, -1), { inline_code: true })
    } else if (token.startsWith('**')) {
      pushRun(out, token.slice(2, -2), { bold: true })
    } else if (token.startsWith('*')) {
      pushRun(out, token.slice(1, -1), { italic: true })
    } else {
      const lm = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
      if (lm) pushRun(out, lm[1], { link: { url: lm[2] } })
      else pushPlain(out, token)
    }
    last = m.index + token.length
  }
  if (last < src.length) pushPlain(out, src.slice(last))
  return out.length ? out : [{ text_run: { content: '' } }]
}

function pushPlain(out, s) {
  if (!s) return
  pushRun(out, s, null)
}

function pushRun(out, content, style) {
  let rest = String(content ?? '')
  while (rest.length > MAX_RUN) {
    out.push(makeRun(rest.slice(0, MAX_RUN), style))
    rest = rest.slice(MAX_RUN)
  }
  out.push(makeRun(rest, style))
}

function makeRun(content, style) {
  const run = { content }
  if (style && Object.keys(style).length) run.text_element_style = style
  return { text_run: run }
}

function textBlock(key, text) {
  return {
    block_type: BLOCK_TYPE[key],
    [key]: { elements: inlineToElements(text), style: {} },
  }
}

/**
 * 中间节点 → 飞书块 payload 数组。
 * 表格暂按段落降级（docx 表格需要先建 cell 块再填内容，后续单独处理）。
 */
export function nodesToBlocks(nodes) {
  const blocks = []
  for (const n of nodes) {
    switch (n.kind) {
      case 'heading': {
        const key = `heading${Math.min(Math.max(n.level, 1), 9)}`
        blocks.push(textBlock(key, n.text))
        break
      }
      case 'paragraph':
        blocks.push(textBlock('text', n.text))
        break
      case 'bullet':
        blocks.push(textBlock('bullet', n.text))
        break
      case 'ordered':
        blocks.push({ block_type: BLOCK_TYPE.ordered, ordered: { elements: inlineToElements(n.text), style: { sequence: 'auto' } } })
        break
      case 'todo':
        blocks.push({ block_type: BLOCK_TYPE.todo, todo: { elements: inlineToElements(n.text), style: { done: Boolean(n.done) } } })
        break
      case 'quote':
        blocks.push(textBlock('quote', n.text))
        break
      case 'code':
        blocks.push({ block_type: BLOCK_TYPE.code, code: { elements: inlineToElements(n.text), style: {} } })
        break
      case 'divider':
        blocks.push({ block_type: BLOCK_TYPE.divider, divider: {} })
        break
      case 'table':
        // 降级：每行拼成一段文本，保证内容不丢
        for (const row of n.rows) blocks.push(textBlock('text', row.join(' | ')))
        break
      default:
        break
    }
  }
  return blocks
}

/** 便捷入口：Markdown → 块数组 */
export function markdownToBlocks(md) {
  return nodesToBlocks(parseMarkdown(md))
}
