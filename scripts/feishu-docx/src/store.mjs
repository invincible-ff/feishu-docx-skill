// 配置与令牌的本地持久化。
// 设计原则：令牌只存在本机，不写日志、不进仓库、不经过对话。

import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = join(HERE, '..')

/** 令牌目录：优先 FEISHU_MCP_HOME，否则 ~/.feishu-mcp。create=true 时才创建目录。 */
export function homeDir({ create = false } = {}) {
  const custom = process.env.FEISHU_MCP_HOME
  const dir = custom && custom.trim() ? custom.trim() : join(homedir(), '.feishu-mcp')
  if (create && !existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (err) {
      throw new Error(
        `无法创建令牌目录 ${dir}：${err.message}\n` +
        `可以设置环境变量 FEISHU_MCP_HOME 指向一个可写目录后重试。`,
      )
    }
  }
  return dir
}

export const paths = {
  get config() { return join(homeDir(), 'config.json') },
  get tokens() { return join(homeDir(), 'tokens.json') },
  get index() { return join(homeDir(), 'index.json') },
  get pkgRoot() { return PKG_ROOT },
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`读取 ${file} 失败：${err.message}`)
  }
}

function writeJsonPrivate(file, value) {
  const dir = join(file, '..')
  if (!existsSync(dir)) homeDir({ create: true })
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(file, 0o600) } catch { /* Windows 上可能不支持，忽略 */ }
}

/**
 * 读取应用配置。查找顺序：
 *   1. FEISHU_MCP_HOME/config.json
 *   2. 包目录/config.json（便于就地开发）
 */
export function loadConfig() {
  const candidates = [paths.config, join(PKG_ROOT, 'config.json')]
  for (const file of candidates) {
    if (existsSync(file)) {
      const cfg = readJson(file, null)
      const missing = ['appId', 'appSecret'].filter((k) => !cfg?.[k] || String(cfg[k]).startsWith('cli_xxx') || String(cfg[k]).includes('填你的'))
      if (missing.length) {
        throw new Error(`配置文件 ${file} 里 ${missing.join('、')} 还没填。请参照 config.example.json 填好。`)
      }
      return { tokenMode: 'user', callbackPort: 3010, redirectUri: 'http://localhost:3010/callback', ...cfg, _file: file }
    }
  }
  throw new Error(
    `没找到配置文件。请把 config.example.json 复制到 ${paths.config} 并填入 appId / appSecret。`,
  )
}

export function hasConfig() {
  try { loadConfig(); return true } catch { return false }
}

export function loadTokens() {
  return readJson(paths.tokens, null)
}

export function saveTokens(tokens) {
  writeJsonPrivate(paths.tokens, tokens)
}

export function clearTokens() {
  writeJsonPrivate(paths.tokens, {})
}

export function loadIndex() {
  return readJson(paths.index, null)
}

export function saveIndex(index) {
  writeJsonPrivate(paths.index, index)
}

export { readJson, writeJsonPrivate }
