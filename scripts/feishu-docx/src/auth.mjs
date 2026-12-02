// 用户身份 OAuth：起一个本地小服务器接回调，换令牌并落盘。
//
// 为什么必须走这一步：
//   user_access_token 代表"你本人"，才能访问你名下所有云文档。
//   access_token 约 2 小时过期；refresh_token 约 30 天（最多 365 天），
//   本工具会自动续期，但 refresh_token 到期后必须重新授权。
//
// 关键前提：
//   ① 授权 scope 必须含 offline_access，否则拿不到 refresh_token（每 2 小时就要重来）
//   ② offline_access 以及各业务 scope 必须先在「权限管理」里开通，否则授权页会报 20027

import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { exchangeCode, DEFAULT_SCOPE, ENDPOINTS, FeishuError } from './api.mjs'
import { saveTokens, loadConfig, paths } from './store.mjs'

export function buildAuthorizeUrl(cfg, state) {
  const u = new URL(ENDPOINTS.oauthAuthorize.url)
  u.searchParams.set('client_id', cfg.appId)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('redirect_uri', cfg.redirectUri)
  u.searchParams.set('state', state)
  const scope = (cfg.scope && String(cfg.scope).trim()) ? String(cfg.scope).trim() : DEFAULT_SCOPE
  if (scope) u.searchParams.set('scope', scope)
  return { url: u.toString(), scope }
}

function openBrowser(url) {
  try {
    const [cmd, args] = process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref()
    return true
  } catch { return false }
}

/**
 * 跑一次完整授权。成功后令牌已落盘。
 * @returns {Promise<object>} 保存下来的 tokens
 */
export async function runAuth({ cfg = loadConfig(), openAutomatically = true, onPrompt } = {}) {
  const state = randomBytes(16).toString('hex')
  const { url, scope } = buildAuthorizeUrl(cfg, state)
  const port = Number(cfg.callbackPort || 3010)
  const expectedPath = (() => {
    try { return new URL(cfg.redirectUri).pathname } catch { return '/callback' }
  })()
  const prompt = onPrompt || ((m) => console.log(m))

  if (!scope.split(/\s+/).includes('offline_access')) {
    prompt('[注意] 当前 scope 里没有 offline_access，将拿不到 refresh_token（每次都要重新授权）。')
    prompt('   如果这是有意为之，忽略此提示。')
  }

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      setTimeout(() => { try { server.close() } catch {} }, 50)
      if (err) reject(err); else resolve(value)
    }

    const server = createServer(async (req, res) => {
      let u
      try { u = new URL(req.url, `http://localhost:${port}`) } catch { res.writeHead(400).end(); return }
      if (u.pathname !== expectedPath) { res.writeHead(404).end('not found'); return }

      const reply = (status, html) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><meta charset="utf-8"><title>飞书授权</title><body style="font-family:system-ui;padding:48px;line-height:1.8;max-width:640px">${html}</body>`)
      }

      const errCode = u.searchParams.get('error')
      const code = u.searchParams.get('code')
      const gotState = u.searchParams.get('state')

      if (errCode) {
        reply(400, `<h2>授权没有完成</h2><p>飞书返回：${errCode}</p><p>可以关闭本页，回终端看提示。</p>`)
        finish(new FeishuError(`授权未完成：${errCode}`)); return
      }
      if (!code) { reply(400, '<h2>没有收到授权码</h2>'); finish(new FeishuError('回调里没有 code')); return }
      if (gotState !== state) {
        reply(400, '<h2>state 校验不通过</h2><p>可能是链接过期了，请重新运行授权命令。</p>')
        finish(new FeishuError('state 不匹配，已中止')); return
      }

      try {
        const tokens = await exchangeCode(cfg, code)
        const withRefresh = Boolean(tokens.refreshToken)
        saveTokens(tokens)

        if (withRefresh) {
          reply(200, `<h2>授权成功</h2>
            <p>已拿到访问令牌和 refresh_token，之后会自动续期。</p>
            <p style="color:#666">refresh_token 到期时间：${tokens.refreshExpiresAt ? new Date(tokens.refreshExpiresAt).toLocaleString('zh-CN') : '未知'}</p>
            <p>可以关闭本页，回终端继续。</p>`)
        } else {
          reply(200, `<h2>拿到访问令牌，但没有 refresh_token</h2>
            <p>2 小时后需要重新授权。请检查：</p>
            <ol><li>「权限管理」里是否开通了 <code>offline_access</code></li>
            <li>授权时 scope 是否包含 <code>offline_access</code></li></ol>`)
        }
        finish(null, tokens)
      } catch (e) {
        reply(500, `<h2>换令牌失败</h2><pre style="white-space:pre-wrap">${String(e.message).replace(/</g, '&lt;')}</pre>`)
        finish(e)
      }
    })

    server.on('error', (e) => finish(new FeishuError(`本地回调服务启动失败（端口 ${port}）：${e.message}`)))
    server.listen(port, '127.0.0.1', () => {
      prompt('')
      prompt('  ┌─ 开始授权 ────────────────────────────────────────────')
      prompt('  │ 本程序会向飞书提交这个回调地址（必须与后台登记的一字不差）：')
      prompt('  │   ' + cfg.redirectUri)
      prompt('  │ 应用 App ID：' + cfg.appId)
      prompt('  │ 授权 scope：' + scope)
      prompt('  └───────────────────────────────────────────────────────')
      prompt('')
      prompt('  若浏览器报 20029「重定向 URL 有误」，说明上面这行与')
      prompt('  开发者后台 → 安全设置 → 重定向 URL 里的值不一致（含末尾斜杠、')
      prompt('  http/https、localhost/127.0.0.1、端口号），改完还要重新发布版本。')
      prompt('')
      prompt('  在浏览器里完成授权。若没有自动打开，请复制下面这行：')
      prompt('')
      prompt('  ' + url)
      prompt('')
      prompt(`  授权后跳回：http://localhost:${port}${expectedPath}`)
      prompt(`  令牌保存到：${paths.tokens}`)
      prompt('')
      if (openAutomatically && !openBrowser(url)) prompt('  （没能自动打开浏览器，请手动复制上面的链接）')
      prompt('  等待授权中…（Ctrl+C 取消）')
    })
  })
}
