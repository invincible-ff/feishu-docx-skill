---
name: feishu-docx
description: 读写飞书新版文档（docx）：按块读取结构、批量改写文字、把 Markdown 连同表格与图片导入为飞书文档。当用户给出飞书 /docx/ 或 /wiki/ 链接，要求读取、修改、导入、批量规范内容时使用。
whenToUse: 用户提到飞书文档、云文档、docx、wiki 链接，并要求查看结构、改文字、导入 Markdown、批量修标题或标点时。
---

# 飞书文档读写

**先看三条铁律，再看流程。** 踩过坑的人写在这里，不看会重踩。

## 三条铁律

1. **飞书没有"整篇覆盖"接口，只能按块（block）改。** 一个段落、一个表格单元格各算一块。
2. **表格块里的 `merge_info` 和 `column_width` 是只读字段。** 把读出来的表格原样插回会报 `1770001 invalid param`，必须先剥掉这两个键。
3. **插图是两步。** `upload_all` 只负责把文件传到飞书，还要 `PATCH replace_image` 把 token 绑到块上。只做第一步接口**同样返回成功**，但块里仍是空图——必须回读 `image.token` 确认。

## 开工前先定位三件事

| 问题 | 怎么答 | 影响 |
|---|---|---|
| **身份** | `tenant`（应用身份）或 `user`（用户身份） | tenant 最省事，不需要 OAuth；但只能访问"加了应用为协作者"的文档 |
| **权限** | 读 `docx:document:readonly`／写 `docx:document`／传图 `docs:document.media:upload` | 缺哪项报 `99991672`，错误信息里有直达申请链接 |
| **文档类型** | URL 是 `/docx/` 还是 `/wiki/` | `/wiki/` 的节点 token **可直接当 document_id 用**（实测可行）；不行再走 `wiki:wiki:readonly` 解析 |

## 能力上限（写死在接口里）

| 操作 | 接口 | 单次上限 |
|---|---|---|
| 改块文字 | `PATCH .../blocks/{id}` | 1 个块 |
| 批量改文字 | `PATCH .../blocks/batch_update` | **200 个块**（首选） |
| 建平铺块 | `POST .../blocks/{id}/children` | **50 个块**，不支持嵌套 |
| 建嵌套块 | `POST .../blocks/{id}/descendant` | **1000 个块**，支持层级（导入用这个） |
| Markdown 转块 | `POST /docx/v1/documents/blocks/convert` | 让飞书自己解析，表格/嵌套都保真 |

限流：应用级 3 次/秒（`99991400`），文档级并发 3 次/秒（`429`）。批间留 350~400ms。

## 标准流程

修改现有文档：

```
1. blocks <文档>            # 只读，拿到 序号 + blockId + 类型 + 摘要
2. 生成 plan.json           # [{blockId, from, text}]，from 用于回退
3. apply-plan --dry         # 必做，让人确认清单
4. apply-plan               # 分批 ≤200，自动限流
5. blocks <文档> 再读一遍    # 复核服务器端结果，不信接口返回码
```

导入 Markdown：

```
1. convert --from a.md      # 飞书转换 → 临时块 ID
2. push-blocks --dry        # 按子树分批（≤900/批），看方案
3. push-blocks              # 写入，自动剥只读字段、记录 temp→real 映射
4. upload-images            # 上传素材 + replace_image 绑定（两步都做）
5. 回读确认 image.token 非空
```

## 工具

`scripts/feishu-docx/` 是配套命令行（零依赖，Node ≥18）：

```powershell
.\feishu.cmd diag                    # 自检：App ID / 重定向 URL / scope（不开浏览器）
.\feishu.cmd probe                   # 只验证凭证有效性
.\feishu.cmd status                  # 身份模式 + 令牌状态
.\feishu.cmd blocks <URL> --out x.json   # 读结构（只读）
.\feishu.cmd set-block <URL> <blockId> "新文字"
.\feishu.cmd apply-plan <URL> --from plan.json [--dry]
.\feishu.cmd convert --from a.md
.\feishu.cmd push-blocks <URL> --from converted.json [--dry]
.\feishu.cmd upload-images --from relations.json --base <源码目录>
```

首次使用：把 `config.example.json` 复制到 `~/.feishu-mcp/config.json`，填 App ID / Secret。

## 细节去哪儿看

| 需要 | 文件 |
|---|---|
| 每个接口的精确参数、请求体、响应字段 | `references/api-notes.md` |
| 三个典型场景的完整命令序列与判断点 | `references/workflows.md` |
| 错误码对照与处置 | `references/troubleshooting.md` |

## 安全

- App Secret 放本地配置文件，**不要贴进对话、不要提交仓库**。
- 改动前留 `from` 原文，任何一批都能原样回退。
- 用完后建议把应用从文档协作者里移除，下次要用再加。
- 应用身份操作时，文档的修改人显示为应用名，不是操作者本人。
