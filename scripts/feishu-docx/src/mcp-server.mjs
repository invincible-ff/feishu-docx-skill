#!/usr/bin/env node
// 最小 MCP stdio server（零依赖）。
//
// 协议：JSON-RPC 2.0，按行分隔（stdio transport）。stdout 只能有协议消息，
// 所有日志一律走 stderr，否则会把客户端解析搞崩。
//
// 注意：DSH 在正式连接前会先起一个"探测进程"，因此本进程必须能在
// 没有配置、没有令牌的情况下正常启动并回应 initialize / tools/list。

import { loadConfig, loadTokens, loadIndex, paths, homeDir } from './store.mjs'
import { getAuth, walkFolder, getRootFolderToken, resolveDocumentId } from './api.mjs'
import { exportDocument } from './export.mjs'

const SERVER_INFO = { name: 'feishu-docs', version: '0.1.0' }
const SUPPORTED_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']
const FALLBACK_VERSION = '2024-11-05'
// 联调时可强制声明某个协议版本：FEISHU_MCP_PROTOCOL=2026-07-28
const FORCED_VERSION = process.env.FEISHU_MCP_PROTOCOL || ''

const INSTRUCTIONS = [
  '飞书云文档只读工具（用户身份）。',
  '首次使用前用户需在终端运行 `node src/cli.mjs auth` 完成浏览器授权。',
  '所有工具返回纯文本；导出会把 Markdown 与图片写到本地目录。',
].join('')

const TOOLS = [
  {
    name: 'auth_status',
    description: '查看飞书授权状态（是否已授权、令牌何时过期）。不需要参数。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_files',
    description: '递归列出此用户"我的空间"里的文件与文件夹（名称、类型、token、路径）。',
    inputSchema: {
      type: 'object',
      properties: {
        maxDepth: { type: 'number', description: '递归深度上限，默认 6' },
        keyword: { type: 'string', description: '只返回路径或名称包含该关键字的项' },
        type: { type: 'string', description: '只返回指定类型：docx / sheet / bitable / folder / file 等' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'export_doc',
    description: '把一篇飞书文档导出成本地 Markdown 文件。默认不下载图片（需要时传 withImages=true，并先在应用后台开通素材下载权限）。',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', description: '文档 token（docx 类型，可从文档 URL 或 list_files 结果中获得）' },
        outDir: { type: 'string', description: '输出根目录，默认 ~/.feishu-mcp/export' },
        withImages: { type: 'boolean', description: '是否同时下载图片，默认 false' },
      },
      required: ['documentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_index',
    description: '遍历"我的空间"并生成本地索引文件，之后可用 search 快速查找。',
    inputSchema: {
      type: 'object',
      properties: { maxDepth: { type: 'number', description: '递归深度上限，默认 6' } },
      additionalProperties: false,
    },
  },
  {
    name: 'search',
    description: '在本地索引里按名称/路径关键字查找文件，返回 token 和路径。需先运行 build_index。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: '关键字（不区分大小写）' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_block_text',
    description: '修改飞书文档里某一个块的文字（可含行内格式）。需要写权限 docx:document，且该文档已把本应用加为可编辑协作者。',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', description: '文档 token' },
        blockId: { type: 'string', description: '要修改的块 ID（可用 debug-blocks 查看）' },
        text: { type: 'string', description: '新的文字内容，支持 `代码` **粗体** *斜体* 与 [链接](url)' },
      },
      required: ['documentId', 'blockId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'append_markdown',
    description: '把一段 Markdown 追加到飞书文档末尾，按每批 50 块写入。需要写权限 docx:document。',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', description: '文档 token' },
        markdown: { type: 'string', description: '要追加的 Markdown 文本' },
      },
      required: ['documentId', 'markdown'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_blocks',
    description: '读取一篇飞书文档的块结构（只读），返回序号 + blockId + 类型 + 文字摘要。改文档前先用它定位目标块。支持直接传文档 URL，wiki 链接会自动解析。',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', description: '文档 URL 或 token' },
        limit: { type: 'number', description: '最多返回多少条，默认 200' },
      },
      required: ['documentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'convert_markdown',
    description: '调用飞书自带的 Markdown→文档块转换（保真度最高，支持表格/嵌套列表），返回一级块数量与总块数。需要 scope docx:document.block:convert。',
    inputSchema: {
      type: 'object',
      properties: { markdown: { type: 'string', description: 'Markdown 文本' } },
      required: ['markdown'],
      additionalProperties: false,
    },
  },
]

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function ok(id, result) { send({ jsonrpc: '2.0', id, result }) }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }) }

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

const typeLabel = (t) => ({
  docx: '文档', doc: '旧文档', sheet: '表格', bitable: '多维表格',
  folder: '文件夹', file: '文件', mindnote: '思维笔记', shortcut: '快捷方式',
}[t] || t || '未知')

function fmtTime(ms) {
  if (!ms) return '—'
  const d = new Date(Number(ms))
  return isNaN(d) ? '—' : d.toLocaleString('zh-CN')
}

const handlers = {
  async auth_status() {
    const t = loadTokens()
    const lines = [`令牌目录：${paths.tokens}`]
    if (!t?.accessToken) return textResult('尚未授权。请在终端运行：node src/cli.mjs auth')
    const now = Date.now()
    lines.push(`access_token 到期：${fmtTime(t.expiresAt)}${Number(t.expiresAt) > now ? '（有效）' : '（已过期，下次调用自动刷新）'}`)
    lines.push(`refresh_token 到期：${fmtTime(t.refreshExpiresAt)}${Number(t.refreshExpiresAt) > now ? '（有效）' : '（已过期，需重新授权）'}`)
    return textResult(lines.join('\n'))
  },

  async list_files(args) {
    const cfg = loadConfig()
    const auth = await getAuth(cfg)
    const root = await getRootFolderToken(auth)
    let files = await walkFolder(auth, root, { maxDepth: Number(args?.maxDepth ?? 6) })
    if (args?.type) files = files.filter((f) => f.type === args.type)
    if (args?.keyword) {
      const k = String(args.keyword).toLowerCase()
      files = files.filter((f) => f.path.toLowerCase().includes(k) || String(f.name).toLowerCase().includes(k))
    }
    if (!files.length) return textResult('没有找到符合条件的文件。')
    const lines = [`共 ${files.length} 项：`]
    for (const f of files) lines.push(`${typeLabel(f.type)}\t${f.path}\t${f.token}`)
    return textResult(lines.join('\n'))
  },

  async export_doc(args) {
    if (!args?.documentId) return textResult('缺少 documentId 参数。', true)
    const cfg = loadConfig()
    const auth = await getAuth(cfg)
    const documentId = await resolveDocumentId(auth, args.documentId)
    const report = await exportDocument(auth, {
      documentId,
      outDir: args.outDir || `${homeDir()}/export`,
      withImages: args.withImages === true,
    })
    const lines = [
      `导出完成：${report.title}`,
      `Markdown：${report.mdPath}`,
      `块数：${report.blocks}，图片成功：${report.images}，失败：${report.imagesFailed.length}`,
    ]
    if (report.unknownBlocks) lines.push(`未识别块：${report.unknownBlocks}（已在 Markdown 里留注释，原始结构见 _blocks.json）`)
    if (report.imagesFailed.length) {
      lines.push('失败的图片（token → 错误）：')
      for (const f of report.imagesFailed.slice(0, 10)) lines.push(`  ${f.token} → ${f.error}`)
    }
    return textResult(lines.join('\n'))
  },

  async build_index(args) {
    const cfg = loadConfig()
    const auth = await getAuth(cfg)
    const root = await getRootFolderToken(auth)
    const files = await walkFolder(auth, root, { maxDepth: Number(args?.maxDepth ?? 6) })
    const index = {
      generatedAt: new Date().toISOString(),
      count: files.length,
      files: files.map((f) => ({
        name: f.name, token: f.token, type: f.type, path: f.path,
        modifiedTime: f.modifiedTime, url: f.url,
      })),
    }
    const { saveIndex } = await import('./store.mjs')
    saveIndex(index)
    return textResult(`索引已写入 ${paths.index}，共 ${files.length} 项。`)
  },

  async search(args) {
    const q = String(args?.query || '').trim().toLowerCase()
    if (!q) return textResult('缺少 query 参数。', true)
    const index = loadIndex()
    if (!index?.files?.length) return textResult('还没有索引。请先调用 build_index。', true)
    const hits = index.files.filter((f) =>
      String(f.name).toLowerCase().includes(q) || String(f.path).toLowerCase().includes(q))
    if (!hits.length) return textResult(`索引里没有匹配"${args.query}"的文件（索引共 ${index.count} 项，生成于 ${index.generatedAt}）。`)
    const lines = [`匹配 ${hits.length} 项：`]
    for (const f of hits.slice(0, 50)) lines.push(`${typeLabel(f.type)}\t${f.path}\t${f.token}`)
    if (hits.length > 50) lines.push(`（仅显示前 50 项）`)
    return textResult(lines.join('\n'))
  },

  async update_block_text(args) {
    const { documentId, blockId, text } = args || {}
    if (!documentId || !blockId || typeof text !== 'string') {
      return textResult('需要 documentId、blockId、text 三个参数。', true)
    }
    const cfg = loadConfig()
    const auth = await getAuth(cfg)
    const { inlineToElements } = await import('./md2blocks.mjs')
    const { updateBlock } = await import('./api.mjs')
    const docId = await resolveDocumentId(auth, documentId)
    await updateBlock(auth, docId, blockId, {
      update_text_elements: { elements: inlineToElements(text) },
    })
    return textResult(`已更新块 ${blockId}。`)
  },

  async append_markdown(args) {
    const { documentId, markdown } = args || {}
    if (!documentId || typeof markdown !== 'string') {
      return textResult('需要 documentId 和 markdown 两个参数。', true)
    }
    const cfg = loadConfig()
    const auth = await getAuth(cfg)
    const { markdownToBlocks } = await import('./md2blocks.mjs')
    const { createChildren } = await import('./api.mjs')
    const blocks = markdownToBlocks(markdown)
    if (!blocks.length) return textResult('这段 Markdown 解析不出任何块。', true)
    const docId = await resolveDocumentId(auth, documentId)
    let done = 0
    for (let i = 0; i < blocks.length; i += 50) {
      const batch = blocks.slice(i, i + 50)
      await createChildren(auth, docId, docId, batch)
      done += batch.length
      if (i + 50 < blocks.length) await new Promise((r) => setTimeout(r, 400))
    }
    return textResult(`已追加 ${done} 个块到文档 ${documentId}。`)
  },

  async list_blocks(args) {
    const documentId = args?.documentId
    if (!documentId) return textResult('需要 documentId 参数（文档 URL 或 token）。', true)
    const cfg = loadConfig()
    const auth = await getAuth(cfg)
    const { getAllBlocks } = await import('./api.mjs')
    const { blocksToOutline } = await import('./outline.mjs')
    const docId = await resolveDocumentId(auth, documentId)
    const blocks = await getAllBlocks(auth, docId)
    const outline = blocksToOutline(blocks)
    const limit = Math.max(1, Math.min(Number(args?.limit) || 200, 800))
    const lines = [`文档 ${docId}：共 ${outline.length} 个块`]
    for (const row of outline.slice(0, limit)) {
      lines.push(`${String(row.index).padStart(4)}  ${row.blockId}  ${row.type.padEnd(9)}  ${row.text}`)
    }
    if (outline.length > limit) lines.push(`…仅显示前 ${limit} 条，可用 limit 参数调大`)
    return textResult(lines.join('\n'))
  },

  async convert_markdown(args) {
    const markdown = args?.markdown
    if (typeof markdown !== 'string' || !markdown.trim()) return textResult('需要 markdown 参数。', true)
    const cfg = loadConfig()
    const auth = await getAuth(cfg)
    const { convertMarkdown } = await import('./api.mjs')
    const data = await convertMarkdown(auth, markdown)
    const first = (data.first_level_block_ids || []).length
    const total = (data.blocks || []).length
    return textResult(`转换成功：一级块 ${first} 个，总块 ${total} 个。换行分隔的块类型依次为：\n` +
      (data.blocks || []).slice(0, 40).map((b) => b.block_type).join(', ') + (total > 40 ? ' …' : ''))
  },
}

async function handle(msg) {
  const { id, method, params } = msg
  const isRequest = id !== undefined && id !== null

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion
      const version = FORCED_VERSION
        ? FORCED_VERSION
        : (SUPPORTED_VERSIONS.includes(requested) ? requested : FALLBACK_VERSION)
      if (requested && requested !== version) {
        process.stderr.write(`[feishu-docs] 客户端请求协议 ${requested}，回退到 ${version}\n`)
      }
      ok(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      })
      return
    }

    case 'notifications/initialized':
    case 'initialized':
      return

    case 'ping':
      if (isRequest) ok(id, {})
      return

    case 'tools/list':
      ok(id, { tools: TOOLS })
      return

    case 'tools/call': {
      const name = params?.name
      const args = params?.arguments || {}
      const fn = handlers[name]
      if (!fn) { ok(id, textResult(`未知工具：${name}`, true)); return }
      try {
        const result = await fn(args)
        ok(id, result)
      } catch (err) {
        process.stderr.write(`[feishu-docs] ${name} 失败：${err.message}\n`)
        ok(id, textResult(`调用 ${name} 失败：${err.message}`, true))
      }
      return
    }

    case 'resources/list':
      ok(id, { resources: [] })
      return
    case 'resources/templates/list':
      ok(id, { resourceTemplates: [] })
      return
    case 'prompts/list':
      ok(id, { prompts: [] })
      return

    default:
      if (isRequest) fail(id, -32601, `Method not found: ${method}`)
      return
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch (err) {
      process.stderr.write(`[feishu-docs] 无法解析的输入：${line.slice(0, 200)}\n`)
      continue
    }
    Promise.resolve(handle(msg)).catch((err) => {
      process.stderr.write(`[feishu-docs] 处理异常：${err.stack || err.message}\n`)
      if (msg && msg.id !== undefined) fail(msg.id, -32603, String(err.message))
    })
  }
})

process.stdin.on('end', () => process.exit(0))
process.on('uncaughtException', (err) => {
  process.stderr.write(`[feishu-docs] 未捕获异常：${err.stack || err.message}\n`)
})
process.stderr.write('[feishu-docs] MCP server 已启动\n')
