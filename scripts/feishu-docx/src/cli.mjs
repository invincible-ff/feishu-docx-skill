#!/usr/bin/env node
// 命令行入口。用于：首次授权、手动排查、以及在 MCP 不可用时的降级方案。
//
//   node src/cli.mjs auth                 # 浏览器授权（只需一次，之后自动续期）
//   node src/cli.mjs status               # 看令牌状态（不显示令牌内容）
//   node src/cli.mjs list                 # 列出我的空间全部文件
//   node src/cli.mjs export <docToken>    # 导出某篇文档为 md（默认不含图片）
//   node src/cli.mjs index                # 建本地索引
//   node src/cli.mjs debug-blocks <token> # 把原始块结构 dump 成文件（用于适配新块类型）

import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, loadTokens, paths, saveIndex, homeDir } from './store.mjs'
import { getAuth, walkFolder, getRootFolderToken, getAllBlocks, resolveDocumentId } from './api.mjs'
import { runAuth, buildAuthorizeUrl } from './auth.mjs'
import { exportDocument } from './export.mjs'

const argv = process.argv.slice(2)
const cmd = argv[0]
const rest = argv.slice(1)
const flag = (name) => rest.includes(`--${name}`)
const value = (name, dflt) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 && rest[i + 1] ? rest[i + 1] : dflt
}
const positional = rest.filter((a) => !a.startsWith('--'))

const log = (...a) => console.error(...a)

function fmtTime(ms) {
  if (!ms) return '—'
  const d = new Date(Number(ms))
  return isNaN(d) ? '—' : d.toLocaleString()
}

function typeLabel(t) {
  return ({
    docx: '文档', doc: '旧文档', sheet: '表格', bitable: '多维表格',
    folder: '文件夹', file: '文件', mindnote: '思维笔记', shortcut: '快捷方式',
  })[t] || t || '未知'
}

async function main() {
  switch (cmd) {
    case 'auth': {
      const cfg = loadConfig()
      console.error(`应用：${cfg.appId}（配置：${cfg._file}）`)
      const tokens = await runAuth({ cfg })
      console.error('')
      console.error(`授权完成。令牌有效期至 ${fmtTime(tokens.expiresAt)}，refresh_token 有效至 ${fmtTime(tokens.refreshExpiresAt)}`)
      console.error('之后会在后台自动续期，无需重复授权。')
      return
    }

    case 'diag': {
      const cfg = loadConfig()
      const { url, scope } = buildAuthorizeUrl(cfg, '<自检占位state>')
      console.log('配置来源：', cfg._file)
      console.log('身份模式：', (cfg.tokenMode || 'user') === 'tenant' ? 'tenant（应用身份，无需授权，只能访问加过协作者的文档）' : 'user（用户身份，需一次浏览器授权）')
      console.log('App ID：  ', cfg.appId)
      console.log('App Secret：', cfg.appSecret && !String(cfg.appSecret).includes('填你的') ? `已填写（${String(cfg.appSecret).length} 字符）` : '未填写')
      console.log('重定向 URL：', cfg.redirectUri)
      console.log('回调端口：', cfg.callbackPort)
      console.log('scopes：  ', scope)
      console.log('')
      console.log('实际会访问的授权页（拿去和后台逐字核对）：')
      console.log(url)
      console.log('')
      console.log('自检要点：')
      console.log('  1) App ID 必须与「凭证与基础信息」页显示的一致——不一致说明你配置的不是那个应用')
      console.log('  2) 重定向 URL 必须与该应用「安全设置 → 重定向 URL」列表中的某一项完全相同')
      console.log('  3) 该应用必须在「添加应用能力」里开启过「网页」能力，否则 OAuth 跳转会被拒绝（报 20029）')
      console.log('  4) 上面任何一项改动后，都要重新「创建版本并发布」才生效')
      return
    }

    case 'probe': {
      const cfg = loadConfig()
      console.log('配置来源：', cfg._file)
      console.log('App ID：  ', cfg.appId)
      console.log('App Secret：', cfg.appSecret ? `已填写（${String(cfg.appSecret).length} 字符）` : '未填写')
      console.log('')
      const { getAppAccessToken } = await import('./api.mjs')
      try {
        await getAppAccessToken(cfg)
        console.log('[OK]   凭证有效：App ID 与 Secret 属于同一个真实应用。')
        console.log('   既然凭证没问题，20029 就只能是「重定向 URL / 应用能力 / 发布状态」三者与这个应用不匹配。')
        console.log('   下一步请核对：开发者后台「凭证与基础信息」页显示的 App ID 是否为上面这个。')
      } catch (err) {
        console.log('[FAIL] 凭证无效：' + err.message)
        console.log('   说明 App ID 或 Secret 填错，或应用未发布。先用正确的凭证再谈 URL 问题。')
      }
      return
    }

    case 'status': {
      const cfg = loadConfig()
      const mode = String(cfg.tokenMode || 'user').toLowerCase()
      console.log('配置：', cfg._file)
      console.log('身份模式：', mode === 'tenant' ? 'tenant（应用身份）' : 'user（用户身份）')

      if (mode === 'tenant') {
        const { getTenantToken } = await import('./api.mjs')
        try {
          const t = await getTenantToken(cfg)
          console.log('应用令牌：获取成功，到期', fmtTime(t.expiresAt))
          console.log('')
          console.log('提醒：应用身份只能访问「已把本应用加为文档协作者」的文档。')
          console.log('      加协作者：文档右上角「…」→ 添加文档协作者 → 搜应用名 → 可编辑')
        } catch (err) {
          console.log('应用令牌：获取失败 —', err.message)
        }
        return
      }

      console.log('App ID：', cfg.appId)
      console.log('令牌文件：', paths.tokens)
      const t = loadTokens()
      if (!t?.accessToken) { console.log('状态：尚未授权（跑 .\\feishu.cmd auth）'); return }
      const now = Date.now()
      console.log('access_token 到期：', fmtTime(t.expiresAt), Number(t.expiresAt) > now ? '（有效）' : '（已过期，下次调用自动刷新）')
      console.log('refresh_token 到期：', fmtTime(t.refreshExpiresAt), Number(t.refreshExpiresAt) > now ? '（有效）' : '（已过期，需重新 auth）')
      return
    }

    case 'list': {
      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      log('定位我的空间…')
      const root = await getRootFolderToken(auth)
      log(`根目录 token=${root}，开始遍历…`)
      const files = await walkFolder(auth, root, {
        maxDepth: Number(value('max-depth', 6)),
        onProgress: (m) => log('  ' + m),
      })
      if (flag('json')) {
        console.log(JSON.stringify(files, null, 2))
      } else {
        console.log(`共 ${files.length} 项\n`)
        for (const f of files) {
          console.log(`${typeLabel(f.type).padEnd(6)} ${f.path}`)
        }
      }
      return
    }

    case 'index': {
      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      log('遍历我的空间…')
      const root = await getRootFolderToken(auth)
      const files = await walkFolder(auth, root, { maxDepth: Number(value('max-depth', 6)) })
      const index = {
        generatedAt: new Date().toISOString(),
        count: files.length,
        files: files.map((f) => ({
          name: f.name, token: f.token, type: f.type, path: f.path,
          modifiedTime: f.modifiedTime, url: f.url,
        })),
      }
      saveIndex(index)
      console.log(`索引已写入 ${paths.index}，共 ${files.length} 项`)
      return
    }

    case 'export': {
      let documentId = positional[0] || value('token')
      if (!documentId) { console.error('用法：node src/cli.mjs export <docToken> [--out 目录] [--with-images]'); process.exit(1) }
      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      documentId = await resolveDocumentId(auth, documentId)
      const outDir = value('out', join(homeDir(), 'export'))
      const report = await exportDocument(auth, {
        documentId,
        outDir,
        withImages: flag('with-images'),
        onProgress: (m) => log(m),
      })
      console.log(JSON.stringify({
        title: report.title,
        md: report.mdPath,
        blocks: report.blocks,
        images: report.images,
        imagesFailed: report.imagesFailed.length,
        unknownBlocks: report.unknownBlocks,
      }, null, 2))
      return
    }

    case 'set-block': {
      let [documentId, blockId, ...rest] = positional
      const text = rest.join(' ')
      if (!documentId || !blockId || !text) {
        console.error('用法：node src/cli.mjs set-block <文档token> <块ID> <新文字>')
        process.exit(1)
      }
      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      documentId = await resolveDocumentId(auth, documentId)
      const { inlineToElements } = await import('./md2blocks.mjs')
      const { updateBlock } = await import('./api.mjs')
      await updateBlock(auth, documentId, blockId, {
        update_text_elements: { elements: inlineToElements(text) },
      })
      console.log('已更新块 ' + blockId)
      return
    }

    case 'append-md': {
      let documentId = positional[0]
      const file = value('from') || positional[1]
      if (!documentId || !file) {
        console.error('用法：node src/cli.mjs append-md <文档token> --from <文件.md>')
        process.exit(1)
      }
      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      documentId = await resolveDocumentId(auth, documentId)
      const { markdownToBlocks } = await import('./md2blocks.mjs')
      const { createChildren } = await import('./api.mjs')
      const md = readFileSync(file, 'utf8')
      const blocks = markdownToBlocks(md)
      log(`解析出 ${blocks.length} 个块，按每批 50 个写入…`)
      let done = 0
      for (let i = 0; i < blocks.length; i += 50) {
        const batch = blocks.slice(i, i + 50)
        await createChildren(auth, documentId, documentId, batch)
        done += batch.length
        log(`  已写入 ${done}/${blocks.length}`)
        if (i + 50 < blocks.length) await new Promise((r) => setTimeout(r, 400))
      }
      console.log(`完成：${done} 个块已追加到文档 ${documentId}`)
      return
    }

    case 'convert': {
      const file = value('from') || positional[0]
      if (!file) { console.error('用法：node src/cli.mjs convert --from <文件.md>'); process.exit(1) }
      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      const { convertMarkdown } = await import('./api.mjs')
      const md = readFileSync(file, 'utf8')
      const data = await convertMarkdown(auth, md)
      const blocks = data.blocks || []
      console.log(`飞书转换成功：一级块 ${(data.first_level_block_ids || []).length} 个，总块 ${blocks.length} 个`)
      const out = join(homeDir({ create: true }), 'converted-blocks.json')
      writeFileSync(out, JSON.stringify(data, null, 2), 'utf8')
      console.log('原始结果：' + out)
      return
    }

    case 'blocks': {
      let documentId = positional[0]
      if (!documentId) { console.error('用法：node src/cli.mjs blocks <文档URL或token> [--out 文件]'); process.exit(1) }
      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      documentId = await resolveDocumentId(auth, documentId)
      const blocks = await getAllBlocks(auth, documentId)
      const { blocksToOutline } = await import('./outline.mjs')
      const outline = blocksToOutline(blocks)

      // 文本清单打到终端（前 200 条）
      for (const row of outline.slice(0, 200)) {
        console.log(`${String(row.index).padStart(4)}  ${row.blockId}  ${row.type.padEnd(10)}  ${row.text}`)
      }
      if (outline.length > 200) console.log(`…共 ${outline.length} 个块，仅显示前 200 条`)

      // 完整结构写文件，方便后续精确定位
      const out = value('out', join('out', `blocks-${documentId.slice(0, 8)}.json`))
      try {
        const { mkdirSync } = await import('node:fs')
        mkdirSync(join(out, '..'), { recursive: true })
      } catch {}
      writeFileSync(out, JSON.stringify({ documentId, outline }, null, 2), 'utf8')
      console.log('')
      console.log(`共 ${outline.length} 个块；完整清单已写入 ${out}`)
      return
    }

    case 'upload-images': {
      // 把本地图片灌进文档里已存在的空图片块
      // 用法：upload-images --from relations.json --base <源码目录> [--limit N] [--delay 320]
      const relFile = value('from') || positional[0]
      const baseDir = value('base')
      if (!relFile || !baseDir) {
        console.error('用法：node src/cli.mjs upload-images --from relations.json --base <源码目录> [--limit N]')
        process.exit(1)
      }
      const rel = JSON.parse(readFileSync(relFile, 'utf8'))
      const relations = rel.relations || {}
      const entries = Object.values(rel.imageUrls || {})
      const limit = Number(value('limit', 0)) || entries.length
      const delay = Number(value('delay', 320)) || 320

      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      const { join: pjoin, basename } = await import('node:path')
      const { existsSync } = await import('node:fs')

      console.log(`待上传 ${limit} 张（共 ${entries.length}），延时 ${delay}ms`)
      let ok = 0, skipped = 0
      const failed = []
      const tokens = {}

      for (let i = 0; i < Math.min(limit, entries.length); i++) {
        const e = entries[i]
        const realId = relations[e.block_id]
        const file = pjoin(baseDir, e.image_url)
        if (!realId) { failed.push({ file: e.image_url, why: '找不到对应的块 ID' }); continue }
        if (!existsSync(file)) { skipped++; continue }
        try {
          const buf = readFileSync(file)
          const fd = new FormData()
          fd.append('file_name', basename(file))
          fd.append('parent_type', 'docx_image')
          fd.append('parent_node', realId)
          fd.append('size', String(buf.length))
          fd.append('file', new Blob([buf]), basename(file))
          const res = await fetch('https://open.feishu.cn/open-apis/drive/v1/medias/upload_all', {
            method: 'POST',
            headers: { Authorization: `Bearer ${auth.token}` },
            body: fd,
            signal: AbortSignal.timeout(120000),
          })
          const j = await res.json().catch(() => ({}))
          if (j.code === 0) {
            const fileToken = j.data?.file_token || j.file_token
            if (!fileToken) {
              failed.push({ file: e.image_url, why: '上传成功但没返回 file_token' })
            } else {
              // 第二步：把素材 token 绑到图片块上（缺这步块里仍是空图）
              try {
                const { updateBlock } = await import('./api.mjs')
                await updateBlock(auth, rel.documentId || value('doc'), realId, {
                  replace_image: { token: fileToken },
                })
                ok++
                tokens[e.image_url] = fileToken
              } catch (err) {
                failed.push({ file: e.image_url, why: '绑定失败: ' + err.message })
              }
            }
          } else {
            failed.push({ file: e.image_url, why: `${j.code} ${j.msg}` })
          }
        } catch (err) {
          failed.push({ file: e.image_url, why: err.message })
        }
        if ((i + 1) % 20 === 0 || i + 1 === Math.min(limit, entries.length)) {
          log(`  ${i + 1}/${Math.min(limit, entries.length)}  成功 ${ok}  失败 ${failed.length}`)
        }
        await new Promise((r) => setTimeout(r, delay))
      }

      console.log(`完成：成功 ${ok}，跳过(文件缺失) ${skipped}，失败 ${failed.length}`)
      if (failed.length) {
        const out = join('out', 'upload-failures.json')
        writeFileSync(out, JSON.stringify(failed, null, 2), 'utf8')
        console.log(`失败明细：${out}`)
        for (const f of failed.slice(0, 5)) console.log(`  ${f.file} -> ${f.why}`)
      }
      return
    }

    case 'push-blocks': {
      // 把 blocks/convert 的结果（含表格/嵌套列表）整体写入文档，按子树分批
      let docRef = positional[0]
      const file = value('from') || positional[1]
      if (!docRef || !file) {
        console.error('用法：node src/cli.mjs push-blocks <文档URL或token> --from converted.json [--batch 900] [--dry]')
        process.exit(1)
      }
      const conv = JSON.parse(readFileSync(file, 'utf8'))
      const blocks = conv.blocks || []
      const topIds = conv.first_level_block_ids || []
      if (!blocks.length || !topIds.length) { console.error('转换结果里没有块'); process.exit(1) }

      const byId = new Map(blocks.map((b) => [b.block_id, b]))
      const sizeCache = new Map()
      const sizeOf = (id) => {
        if (sizeCache.has(id)) return sizeCache.get(id)
        const b = byId.get(id)
        if (!b) return 0
        let n = 1
        for (const c of b.children || []) n += sizeOf(c)
        sizeCache.set(id, n)
        return n
      }
      const subtreeIds = (id, acc = []) => {
        const b = byId.get(id)
        if (!b) return acc
        acc.push(b)
        for (const c of b.children || []) subtreeIds(c, acc)
        return acc
      }

      const limit = Math.max(50, Math.min(Number(value('batch', 900)) || 900, 1000))
      const batches = []
      let cur = [], curSize = 0
      for (const id of topIds) {
        const s = sizeOf(id)
        if (s > limit) { console.error(`一级块 ${id} 子树 ${s} 个，超过单批上限 ${limit}，无法写入`); process.exit(1) }
        if (curSize + s > limit && cur.length) {
          batches.push({ ids: cur, size: curSize }); cur = []; curSize = 0
        }
        cur.push(id); curSize += s
      }
      if (cur.length) batches.push({ ids: cur, size: curSize })

      console.log(`总块 ${blocks.length}，一级块 ${topIds.length}，分 ${batches.length} 批：`)
      batches.forEach((b, i) => console.log(`  批 ${i + 1}: ${b.ids.length} 个一级块 / ${b.size} 个块`))

      if (flag('dry')) { console.log('[DRY-RUN] 未写入'); return }

      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      docRef = await resolveDocumentId(auth, docRef)
      const { createDescendants } = await import('./api.mjs')

      const relations = {}
      let done = 0
      for (let i = 0; i < batches.length; i++) {
        const b = batches[i]
        const desc = []
        for (const id of b.ids) {
          for (const blk of subtreeIds(id)) {
            const copy = { ...blk }
            delete copy.parent_id
            if (!Array.isArray(copy.children)) copy.children = []
            // 表格的 merge_info / column_width 是只读字段，插回去会报 1770001
            if (copy.table) {
              const t = { ...copy.table }
              const p = { ...(t.property || {}) }
              delete p.merge_info
              delete p.column_width
              t.property = p
              copy.table = t
            }
            desc.push(copy)
          }
        }
        let resp
        try {
          resp = await createDescendants(auth, docRef, docRef, { childrenId: b.ids, descendants: desc, index: -1 })
        } catch (err) {
          log(`  批 ${i + 1} 用 index=-1 失败（${err.message}），改用不带 index 重试`)
          resp = await createDescendants(auth, docRef, docRef, { childrenId: b.ids, descendants: desc, index: undefined })
        }
        for (const r of resp?.block_id_relations || []) {
          relations[r.client_block_id || r.temporary_block_id] = r.block_id
        }
        done += desc.length
        log(`  批 ${i + 1}/${batches.length} 完成：已写入 ${done}/${blocks.length} 个块`)
        if (i + 1 < batches.length) await new Promise((r) => setTimeout(r, 400))
      }

      const relPath = join('out', `relations-${String(docRef).slice(0, 8)}.json`)
      writeFileSync(relPath, JSON.stringify({ documentId: docRef, relations, imageUrls: conv.block_id_to_image_urls || {} }, null, 2), 'utf8')
      console.log(`完成：${done} 个块已写入文档 ${docRef}`)
      console.log(`临时块→真实块 映射已存：${relPath}`)
      return
    }

    case 'apply-plan': {
      // 用法：apply-plan <文档> --from plan.json [--dry]
      // plan.json 形如 [{"blockId":"xxx","text":"新文字","note":"说明"}]
      let docRef = positional[0]
      const file = value('from') || positional[1]
      if (!docRef || !file) {
        console.error('用法：node src/cli.mjs apply-plan <文档URL或token> --from plan.json [--dry]')
        process.exit(1)
      }
      const plan = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(plan) || !plan.length) { console.error('计划文件必须是非空数组'); process.exit(1) }

      const dry = flag('dry')
      if (dry) {
        console.log(`[DRY-RUN] 共 ${plan.length} 项，不会修改文档：`)
        for (const p of plan.slice(0, 30)) console.log(`  ${p.blockId}  ${p.note || ''}  →  "${p.text}"`)
        if (plan.length > 30) console.log(`  …其余 ${plan.length - 30} 项`)
        return
      }

      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      docRef = await resolveDocumentId(auth, docRef)
      const { inlineToElements } = await import('./md2blocks.mjs')
      const { batchUpdateBlocks } = await import('./api.mjs')

      let done = 0
      for (let i = 0; i < plan.length; i += 200) {
        const chunk = plan.slice(i, i + 200)
        const requests = chunk.map((p) => ({
          block_id: p.blockId,
          update_text_elements: { elements: inlineToElements(p.text) },
        }))
        await batchUpdateBlocks(auth, docRef, requests)
        done += chunk.length
        log(`  已提交 ${done}/${plan.length}`)
        if (i + 200 < plan.length) await new Promise((r) => setTimeout(r, 400)) // 限流 3 次/秒
      }
      console.log(`完成：${done} 个块已更新（文档 ${docRef}）`)
      return
    }

    case 'debug-blocks': {
      let documentId = positional[0]
      if (!documentId) { console.error('用法：node src/cli.mjs debug-blocks <docToken>'); process.exit(1) }
      const cfg = loadConfig()
      const auth = await getAuth(cfg)
      documentId = await resolveDocumentId(auth, documentId)
      const blocks = await getAllBlocks(auth, documentId)
      const file = join(homeDir({ create: true }), `blocks-${documentId.slice(0, 12)}.json`)
      writeFileSync(file, JSON.stringify(blocks, null, 2), 'utf8')
      console.log(`已写出 ${blocks.length} 个块：${file}`)
      return
    }

    default:
      console.log(`飞书云文档只读工具（用户身份）

  node src/cli.mjs auth                 浏览器授权（一次即可）
  node src/cli.mjs diag                 自检：打印 App ID / 重定向 URL / 授权链接（不打开浏览器）
  node src/cli.mjs probe                验证 App ID/Secret 是否有效（不涉及重定向 URL）
  node src/cli.mjs status               查看令牌状态
  node src/cli.mjs list [--json]        列出我的空间
  node src/cli.mjs index                建本地索引
  node src/cli.mjs export <docToken>    导出文档为 md（默认不含图片）
  node src/cli.mjs set-block <token> <块ID> <新文字>   改一个块的文字
  node src/cli.mjs append-md <token> --from a.md  把 Markdown 追加写入文档
  node src/cli.mjs convert --from a.md            用飞书自带转换把 md 转成块
  node src/cli.mjs debug-blocks <token> dump 原始块结构

令牌目录：${homeDir()}`)
  }
}

main().catch((err) => {
  console.error('')
  console.error('出错了：' + err.message)
  if (process.env.FEISHU_DEBUG) console.error(err.stack)
  process.exit(1)
})
