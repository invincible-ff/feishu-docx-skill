// 飞书开放平台 HTTP 封装。
//
// 设计要点：
//   - 全部接口集中在 ENDPOINTS，方便对照官方文档核对
//   - 统一处理 code != 0、限流重试、令牌过期自动刷新
//   - 不在任何地方打印令牌内容

import { loadTokens, saveTokens } from './store.mjs'

const BASE = 'https://open.feishu.cn'

/**
 * 接口清单（已按官方文档核准 2026-11-30）。
 * OAuth 有三个版本：v3 推荐、v2 历史、v1 更老；参数相近但端点与响应结构不同。
 */
export const ENDPOINTS = {
  appAccessToken: { method: 'POST', path: '/open-apis/auth/v3/app_access_token/internal' },
  tenantAccessToken: { method: 'POST', path: '/open-apis/auth/v3/tenant_access_token/internal' },

  // 授权页（唯一现行版本，注意域名是 accounts.feishu.cn）
  oauthAuthorize: { url: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize' },

  // 换/刷用户令牌：v3（推荐，form 表单）、v2（JSON）、v1（历史，需 app_access_token）
  tokenV3: { url: 'https://accounts.feishu.cn/oauth/v3/token' },
  tokenV2: { url: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token' },
  tokenV1: { url: 'https://open.feishu.cn/open-apis/authen/v1/oidc/access_token' },
  refreshV1: { url: 'https://open.feishu.cn/open-apis/authen/v1/oidc/refresh_access_token' },

  // --- 云空间 ---
  rootFolderMeta: { method: 'GET', path: '/open-apis/drive/explorer/v2/root_folder/meta' },
  fileList: { method: 'GET', path: '/open-apis/drive/v1/files' },
  mediaDownload: { method: 'GET', path: '/open-apis/drive/v1/medias' },

  // --- 文档 docx ---
  docxBlocks: { method: 'GET', path: '/open-apis/docx/v1/documents' },
  docxMeta: { method: 'GET', path: '/open-apis/docx/v1/documents' },
}

/** 本工具默认依赖的最小权限集合。offline_access 是拿到 refresh_token 的前提。
 *  注意：不包含 docs:document.media:download —— 导出图片默认关闭，
 *  确需图片时再在后台加这项权限并把 export 的 withImages 打开。 */
export const DEFAULT_SCOPE = [
  'offline_access',
  'docx:document:readonly',
  'drive:drive:readonly',
].join(' ')

export class FeishuError extends Error {
  constructor(message, { code, status, path } = {}) {
    super(message)
    this.name = 'FeishuError'
    this.code = code
    this.status = status
    this.path = path
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function buildUrl(path, query) {
  const url = new URL(BASE + path)
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
    }
  }
  return url.toString()
}

/**
 * 底层请求。返回解析后的 JSON，或原始 Response（raw: true）。
 */
async function rawRequest(method, path, { query, body, token, headers = {}, raw = false, timeoutMs = 60000 } = {}) {
  const url = buildUrl(path, query)
  const init = {
    method,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  }
  if (token) init.headers.Authorization = `Bearer ${token}`
  if (body !== undefined) init.body = JSON.stringify(body)

  let res
  try {
    res = await fetch(url, init)
  } catch (err) {
    throw new FeishuError(`网络请求失败（${method} ${path}）：${err.message}`, { path })
  }

  if (raw) {
    if (!res.ok) throw new FeishuError(`HTTP ${res.status}（${path}）`, { status: res.status, path })
    return res
  }

  const text = await res.text()
  let json
  try { json = text ? JSON.parse(text) : {} } catch { throw new FeishuError(`响应不是合法 JSON（${path}）：${text.slice(0, 200)}`, { status: res.status, path }) }

  if (json.code !== undefined && json.code !== 0) {
    throw new FeishuError(`飞书返回错误 ${json.code}：${json.msg || ''}（${method} ${path}）`, { code: json.code, status: res.status, path })
  }
  return json
}

/** 带限流重试的请求 */
async function request(method, path, opts = {}, { retries = 4 } = {}) {
  let lastErr
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await rawRequest(method, path, opts)
    } catch (err) {
      lastErr = err
      const rateLimited = err.code === 99991400 || err.status === 429
      const serverError = err.status >= 500
      if ((rateLimited || serverError) && attempt < retries) {
        await sleep(500 * Math.pow(2, attempt))
        continue
      }
      throw err
    }
  }
  throw lastErr
}

// ---------------------------------------------------------------- app token

export async function getAppAccessToken(cfg) {
  const e = ENDPOINTS.appAccessToken
  const json = await request(e.method, e.path, { body: { app_id: cfg.appId, app_secret: cfg.appSecret } })
  if (!json.app_access_token) throw new FeishuError('没有拿到 app_access_token，请检查 App ID / Secret 是否正确、应用是否已发布')
  return json.app_access_token
}

// ---------------------------------------------------------------- user token

/**
 * 取一个可用的 user_access_token；快过期时自动刷新。
 * 返回 { token, tokens } —— tokens 是最新落盘的那份。
 */
export async function getValidUserToken(cfg) {
  const tokens = loadTokens()
  if (!tokens?.accessToken) {
    throw new FeishuError('还没有授权。请先运行 `node src/cli.mjs auth` 在浏览器里完成一次授权。')
  }
  const now = Date.now()
  const expiresAt = Number(tokens.expiresAt || 0)
  if (expiresAt - now > 60_000) return { token: tokens.accessToken, tokens }

  if (!tokens.refreshToken) {
    throw new FeishuError('access_token 已过期且没有 refresh_token。\n多半是授权时 scope 里少了 offline_access，请重新运行 `node src/cli.mjs auth`。')
  }
  if (Number(tokens.refreshExpiresAt || 0) > 0 && Number(tokens.refreshExpiresAt) < now) {
    throw new FeishuError('refresh_token 也已过期，请重新运行 `node src/cli.mjs auth` 授权一次。')
  }

  const fresh = await refreshUserToken(cfg, tokens.refreshToken)
  const merged = { ...tokens, ...fresh }
  saveTokens(merged)
  return { token: merged.accessToken, tokens: merged }
}

/** 把各版本响应统一成内部结构（v1 包在 data 里且字段名不同） */
export function normalizeTokenResponse(json) {
  const flat = json.data ?? json
  if (!flat.access_token) {
    const detail = json.error_description || json.msg || json.error || JSON.stringify(json).slice(0, 300)
    throw new FeishuError(`没有拿到 access_token：${detail}`)
  }
  const expiresIn = flat.expires_in ?? flat.expire
  const refreshExpiresIn = flat.refresh_token_expires_in ?? flat.refresh_expires_in
  const now = Date.now()
  return {
    accessToken: flat.access_token,
    refreshToken: flat.refresh_token || '',
    expiresAt: now + Number(expiresIn || 7200) * 1000,
    refreshExpiresAt: refreshExpiresIn ? now + Number(refreshExpiresIn) * 1000 : 0,
    scope: flat.scope || '',
    tokenType: flat.token_type || 'Bearer',
    updatedAt: new Date(now).toISOString(),
  }
}

/** 统一发送 OAuth 请求：v3 用 form 表单，v2 用 JSON，v1 需 app_access_token 头 */
async function postOAuth(cfg, body, { legacyV1 = false, refresh = false } = {}) {
  const version = legacyV1 ? 'v1' : (cfg.oauthVersion || 'v3')
  const url = legacyV1
    ? (refresh ? ENDPOINTS.refreshV1.url : ENDPOINTS.tokenV1.url)
    : (version === 'v2' ? ENDPOINTS.tokenV2.url : ENDPOINTS.tokenV3.url)

  const init = { method: 'POST', signal: AbortSignal.timeout(30000), headers: {} }

  if (legacyV1) {
    const appToken = await getAppAccessToken(cfg)
    init.headers['Content-Type'] = 'application/json; charset=utf-8'
    init.headers.Authorization = `Bearer ${appToken}`
    init.body = JSON.stringify(body)
  } else if (version === 'v2') {
    init.headers['Content-Type'] = 'application/json; charset=utf-8'
    init.body = JSON.stringify({ client_id: cfg.appId, client_secret: cfg.appSecret, ...body })
  } else {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded'
    init.body = new URLSearchParams({ client_id: cfg.appId, client_secret: cfg.appSecret, ...body }).toString()
  }

  let res
  try {
    res = await fetch(url, init)
  } catch (err) {
    throw new FeishuError(`OAuth 请求失败（${url}）：${err.message}`)
  }
  const text = await res.text()
  let json
  try { json = text ? JSON.parse(text) : {} } catch { throw new FeishuError(`OAuth 响应不是 JSON：${text.slice(0, 200)}`) }
  if (json.code !== undefined && json.code !== 0) {
    throw new FeishuError(`OAuth 失败 code=${json.code}：${json.msg || json.error_description || ''}`)
  }
  if (json.error) {
    throw new FeishuError(`OAuth 失败：${json.error_description || json.error}`)
  }
  return json
}

/** 授权码 → 令牌 */
export async function exchangeCode(cfg, code) {
  const body = { grant_type: 'authorization_code', code, redirect_uri: cfg.redirectUri }
  const legacy = (cfg.oauthVersion || 'v3') === 'v1'
  const json = await postOAuth(cfg, body, { legacyV1: legacy, refresh: false })
  return normalizeTokenResponse(json)
}

/** refresh_token → 新令牌。注意 refresh_token 是一次性的，刷新后旧值立即失效。 */
export async function refreshUserToken(cfg, refreshToken) {
  const body = { grant_type: 'refresh_token', refresh_token: refreshToken }
  const legacy = (cfg.oauthVersion || 'v3') === 'v1'
  const json = await postOAuth(cfg, body, { legacyV1: legacy, refresh: true })
  const next = normalizeTokenResponse(json)
  if (!next.refreshToken) next.refreshToken = refreshToken
  return next
}

// ---------------------------------------------------------------- tenant token

let tenantCache = null

/** 应用身份令牌（tenant_access_token）。有效期约 2 小时，进程内缓存。 */
export async function getTenantToken(cfg, { force = false } = {}) {
  if (!force && tenantCache && tenantCache.expiresAt - Date.now() > 5 * 60 * 1000) return tenantCache
  const e = ENDPOINTS.tenantAccessToken
  const json = await request(e.method, e.path, { body: { app_id: cfg.appId, app_secret: cfg.appSecret } })
  const token = json.tenant_access_token
  if (!token) throw new FeishuError('没有拿到 tenant_access_token，请检查 App ID / Secret 与应用发布状态')
  const now = Date.now()
  tenantCache = { token, expiresAt: now + Number(json.expire || 7200) * 1000 }
  return tenantCache
}

/**
 * 统一取凭证。config.tokenMode:
 *   user   —— 用户身份（能访问你名下所有文档，需要先浏览器授权）
 *   tenant —— 应用身份（无需授权，但只能访问"加过应用为协作者"的文档）
 */
export async function getAuth(cfg) {
  const mode = String(cfg.tokenMode || 'user').toLowerCase()
  if (mode === 'tenant') {
    const t = await getTenantToken(cfg)
    return { token: t.token, mode: 'tenant' }
  }
  const { token } = await getValidUserToken(cfg)
  return { token, mode: 'user' }
}

// ---------------------------------------------------------------- drive

/** 我的空间根目录 token */
export async function getRootFolderToken(auth) {
  const e = ENDPOINTS.rootFolderMeta
  const json = await request(e.method, e.path, { token: auth.token })
  const d = json.data ?? json
  const folderToken = d.token || d.folder_token
  if (!folderToken) throw new FeishuError('没有拿到根目录 token：' + JSON.stringify(json).slice(0, 200))
  return folderToken
}

/** 列出某个文件夹下的直接子项（不递归） */
export async function listFolder(auth, folderToken, { pageSize = 200 } = {}) {
  const e = ENDPOINTS.fileList
  const collected = []
  let pageToken = ''
  for (let guard = 0; guard < 100; guard++) {
    const json = await request(e.method, e.path, {
      token: auth.token,
      query: { folder_token: folderToken, page_size: pageSize, page_token: pageToken },
    })
    const d = json.data ?? json
    collected.push(...(d.files || []))
    if (!d.has_more || !d.next_page_token) break
    pageToken = d.next_page_token
  }
  return collected
}

/** 递归遍历，返回带 path 的扁平列表 */
export async function walkFolder(auth, folderToken, { depth = 0, maxDepth = 6, pathPrefix = '', onProgress, seen = new Set() } = {}) {
  if (depth > maxDepth) return []
  if (seen.has(folderToken)) return []
  seen.add(folderToken)

  const files = await listFolder(auth, folderToken)
  const out = []
  for (const f of files) {
    const item = {
      name: f.name,
      token: f.token,
      type: f.type,
      parentToken: folderToken,
      path: pathPrefix ? `${pathPrefix}/${f.name}` : f.name,
      createdTime: f.created_time,
      modifiedTime: f.modified_time,
      ownerId: f.owner_id,
      url: f.url,
    }
    out.push(item)
    if (f.type === 'folder') {
      if (onProgress) onProgress(`进入 ${item.path}`)
      const sub = await walkFolder(auth, f.token, { depth: depth + 1, maxDepth, pathPrefix: item.path, onProgress, seen })
      out.push(...sub)
    }
  }
  return out
}

/** 下载素材（图片等）为 Buffer */
export async function downloadMedia(auth, fileToken, { timeoutMs = 120000 } = {}) {
  const e = ENDPOINTS.mediaDownload
  const res = await rawRequest(e.method, `${e.path}/${encodeURIComponent(fileToken)}/download`, {
    token: auth.token,
    raw: true,
    timeoutMs,
  })
  const buf = Buffer.from(await res.arrayBuffer())
  return { buffer: buf, contentType: res.headers.get('content-type') || '' }
}

// ---------------------------------------------------------------- docx

/** 拉取一篇文档的全部块 */
export async function getAllBlocks(auth, documentId, { pageSize = 500 } = {}) {
  const e = ENDPOINTS.docxBlocks
  const base = `${e.path}/${encodeURIComponent(documentId)}/blocks`
  const items = []
  let pageToken = ''
  for (let guard = 0; guard < 200; guard++) {
    const json = await request(e.method, base, {
      token: auth.token,
      query: { page_size: pageSize, page_token: pageToken, document_revision_id: -1 },
    })
    const d = json.data ?? json
    items.push(...(d.items || []))
    if (!d.has_more || !d.page_token) break
    pageToken = d.page_token
  }
  return items
}

/** 文档元信息（标题等）。失败不影响导出，返回 null。 */
export async function getDocumentMeta(auth, documentId) {
  const e = ENDPOINTS.docxMeta
  try {
    const json = await request(e.method, `${e.path}/${encodeURIComponent(documentId)}`, { token: auth.token })
    const d = json.data ?? json
    return d.document || d
  } catch {
    return null
  }
}

/** 从 URL 或裸串里取出文档标识。
 *  https://xxx.feishu.cn/docx/ABC123        → { kind:'docx', token:'ABC123' }
 *  https://xxx.feishu.cn/wiki/XYZ789        → { kind:'wiki', token:'XYZ789' }  （知识库节点，需再解析）
 *  https://xxx.feishu.cn/docs/OLD123        → { kind:'docs', token:'OLD123' }  （旧版文档，本工具不支持）
 *  ABC123                                    → { kind:'token', token:'ABC123' }
 */
export function parseDocRef(input) {
  const s = String(input || '').trim()
  const m = s.match(/\/(docx|wiki|docs)\/([A-Za-z0-9_-]+)/)
  if (m) return { kind: m[1], token: m[2], raw: s }
  return { kind: 'token', token: s, raw: s }
}

/** 把用户给的 URL/裸 token 解析成真正的 docx document_id。
 *  知识库（wiki）链接里的 token 是节点 token，必须先换成 obj_token，
 *  否则当 document_id 用会 404。需要 scope: wiki:wiki:readonly */
export async function resolveDocumentId(auth, ref) {
  const parsed = typeof ref === 'string' ? parseDocRef(ref) : ref
  if (parsed.kind === 'wiki') {
    const json = await request('GET', '/open-apis/wiki/v2/spaces/get_node', {
      token: auth.token,
      query: { token: parsed.token, obj_type: 'wiki' },
    })
    const node = (json.data ?? json).node || {}
    if (!node.obj_token) {
      throw new FeishuError(
        `这是知识库节点（${parsed.token}），但没能解析出底层文档 token。` +
        `请在应用后台补开 wiki:wiki:readonly 权限后重试。`,
      )
    }
    if (node.obj_type && node.obj_type !== 'docx') {
      throw new FeishuError(`该知识库节点指向 ${node.obj_type} 类型，不是新版文档，本工具暂不支持。`)
    }
    return node.obj_token
  }
  if (parsed.kind === 'docs') {
    throw new FeishuError('这是旧版文档（/docs/），本工具只支持新版文档（/docx/）。')
  }
  return parsed.token
}

// ---------------------------------------------------------------- 写入

/** 更新单个块的内容（改文字）。
 *  payload 形如 { update_text_elements: { elements: [...] } }
 *  注意：块级 PATCH 一次只能改一个块。 */
export async function updateBlock(auth, documentId, blockId, payload) {
  const path = `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(blockId)}`
  const json = await request('PATCH', path, { token: auth.token, body: payload })
  return json.data ?? json
}

/** 在指定父块下批量创建子块。children 为块数组，单次条数有上限（以官方为准）。 */
export async function createChildren(auth, documentId, parentBlockId, children, { index } = {}) {
  const path = `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(parentBlockId)}/children`
  const body = { children }
  if (typeof index === 'number') body.index = index
  const json = await request('POST', path, { token: auth.token, body })
  return json.data ?? json
}

/** 批量更新块内容，单次最多 200 个块（官方上限）。 */
export async function batchUpdateBlocks(auth, documentId, requests) {
  const path = `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/batch_update`
  const json = await request('PATCH', path, { token: auth.token, body: { requests } })
  return json.data ?? json
}

/** 用飞书自带的转换把 Markdown 转成文档块（保真度高于自写映射）。
 *  需要额外 scope：docx:document.block:convert */
export async function convertMarkdown(auth, content, { contentType = 'markdown' } = {}) {
  const json = await request('POST', '/open-apis/docx/v1/documents/blocks/convert', {
    token: auth.token,
    body: { content_type: contentType, content },
  })
  return json.data ?? json
}

/** 批量创建嵌套块：一次最多 1000 块，支持层级。 */
export async function createDescendants(auth, documentId, parentBlockId, { childrenId, descendants, index = -1 }) {
  const path = `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(parentBlockId)}/descendant`
  const json = await request('POST', path, {
    token: auth.token,
    body: { index, children_id: childrenId, descendants },
  })
  return json.data ?? json
}

/** 删除父块下 [startIndex, endIndex) 区间的子块。 */
export async function deleteChildren(auth, documentId, parentBlockId, startIndex, endIndex) {
  const path = `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(parentBlockId)}/children/batch_delete`
  const json = await request('DELETE', path, { token: auth.token, body: { start_index: startIndex, end_index: endIndex } })
  return json.data ?? json
}

/** 新建空白 docx 文档。 */
export async function createDocument(auth, { title = '未命名文档', folderToken } = {}) {
  const body = { title }
  if (folderToken) body.folder_token = folderToken
  const json = await request('POST', '/open-apis/docx/v1/documents', { token: auth.token, body })
  const d = json.data ?? json
  return d.document || d
}
