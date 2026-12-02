// 导出：文档 → 本地 Markdown + 图片
//
// 流程：拉全部块 → 渲染 Markdown（图片先打占位）→ 下载图片 → 回填文件名 → 写盘

import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { getAllBlocks, getDocumentMeta, downloadMedia } from './api.mjs'
import { blocksToMarkdown } from './md.mjs'

function safeName(name, fallback = 'untitled') {
  const s = String(name || '').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/\s+/g, ' ').trim()
  return (s || fallback).slice(0, 80)
}

function extFromContentType(ct) {
  const t = String(ct || '').toLowerCase()
  if (t.includes('jpeg') || t.includes('jpg')) return '.jpg'
  if (t.includes('png')) return '.png'
  if (t.includes('webp')) return '.webp'
  if (t.includes('gif')) return '.gif'
  if (t.includes('svg')) return '.svg'
  return '.png'
}

/**
 * @param {object} opts
 * @param {string} opts.documentId  文档 token（docx 类型）
 * @param {string} opts.outDir      输出目录
 * @param {boolean} [opts.withImages=true]
 * @param {(msg:string)=>void} [opts.onProgress]
 */
export async function exportDocument(auth, { documentId, outDir, withImages = false, onProgress = () => {} }) {
  if (!documentId) throw new Error('缺少 documentId')

  onProgress(`读取文档元信息…`)
  const meta = await getDocumentMeta(auth, documentId)
  const title = meta?.title || documentId

  onProgress(`拉取文档块…`)
  const blocks = await getAllBlocks(auth, documentId)
  onProgress(`共 ${blocks.length} 个块，渲染 Markdown…`)

  const { markdown, images, unknown } = blocksToMarkdown(blocks)

  const dir = join(outDir, safeName(title))
  const imgDir = join(dir, 'images')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

  // 下载图片
  const report = { title, documentId, blocks: blocks.length, images: 0, imagesFailed: [], unknownBlocks: unknown.length, dir }
  let md = markdown

  if (withImages && images.length) {
    if (!existsSync(imgDir)) mkdirSync(imgDir, { recursive: true })
    let i = 0
    for (const img of images) {
      i += 1
      onProgress(`下载图片 ${i}/${images.length}`)
      try {
        const { buffer, contentType } = await downloadMedia(auth, img.token)
        const ext = extFromContentType(contentType)
        const file = `img-${String(img.seq).padStart(3, '0')}${ext}`
        writeFileSync(join(imgDir, file), buffer)
        md = md.split(img.marker).join(`![](images/${file})`)
        report.images += 1
      } catch (err) {
        md = md.split(img.marker).join(`<!-- 图片下载失败 token=${img.token} -->`)
        report.imagesFailed.push({ token: img.token, error: err.message })
      }
      // 素材下载限频 5 QPS，留一点间隔避免被限流
      if (i < images.length) await new Promise((r) => setTimeout(r, 220))
    }
  } else if (images.length) {
    for (const img of images) md = md.split(img.marker).join(`<!-- 图片未下载 token=${img.token} -->`)
  }

  // 写文件
  const base = safeName(title)
  const mdPath = join(dir, `${base}.md`)
  writeFileSync(mdPath, md, 'utf8')
  report.mdPath = mdPath

  // 附带原始块，便于事后补齐渲染逻辑
  writeFileSync(join(dir, '_blocks.json'), JSON.stringify(blocks, null, 2), 'utf8')
  writeFileSync(join(dir, '_export-report.json'), JSON.stringify(report, null, 2), 'utf8')

  onProgress(`完成：${mdPath}`)
  return report
}
