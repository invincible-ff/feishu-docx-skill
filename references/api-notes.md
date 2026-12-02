# 飞书 docx 接口笔记

> 所有条目均在 2026-11 ~ 2026-12 期间**实测通过**（除非标注"未验证"）。
> 域名：`https://open.feishu.cn`，OAuth 令牌端点在 `https://accounts.feishu.cn`。

## 1. 令牌

| 用途 | 方法 / URL | 请求 | 响应 |
|---|---|---|---|
| 应用级令牌 | `POST /open-apis/auth/v3/app_access_token/internal` | `{app_id, app_secret}` | 平铺，`app_access_token`、`expire`（秒） |
| 租户令牌 | `POST /open-apis/auth/v3/tenant_access_token/internal` | `{app_id, app_secret}` | 平铺，`tenant_access_token`、`expire` |
| 用户令牌授权页 | `GET https://accounts.feishu.cn/open-apis/authen/v1/authorize` | query：`client_id`、`response_type=code`、`redirect_uri`、`scope`、`state` | 浏览器跳转 |
| 换/刷用户令牌 | `POST https://accounts.feishu.cn/oauth/v3/token` | **form-urlencoded**：`grant_type`、`client_id`、`client_secret`、`code` / `refresh_token` | 平铺 `access_token`、`expires_in`、`refresh_token`、`refresh_token_expires_in` |

- `refresh_token` 需要 scope **`offline_access`**，否则不返回 → 每 2 小时重新授权。
- `refresh_token` 是**一次性**的：刷新后必须落库新值，旧值立即失效。
- v2 端点 `POST /open-apis/authen/v2/oauth/token`（JSON 体）参数与 v3 相同，可作回退。

## 2. 读

```yaml
获取全部块:
  method: GET
  url: /open-apis/docx/v1/documents/{document_id}/blocks
  query: { page_size: 500, page_token, document_revision_id: -1 }
  response: data.items[] / data.has_more / data.page_token
  限流: 5 次/秒

我的空间根目录:
  method: GET
  url: /open-apis/drive/explorer/v2/root_folder/meta
  response: data.token   ← 根 folder token（不是 data.id）

列文件夹:
  method: GET
  url: /open-apis/drive/v1/files
  query: { folder_token, page_size: 200, page_token }
  response: data.files[] / data.has_more / data.next_page_token  ← 注意是 next_page_token
  限制: 只返回当前层级，不递归；folder_token 为空表示根且不分页

下载素材:
  method: GET
  url: /open-apis/drive/v1/medias/{file_token}/download
  response: 二进制流
```

## 3. 写

```yaml
改单个块:
  method: PATCH
  url: /open-apis/docx/v1/documents/{document_id}/blocks/{block_id}
  body: |
    {"update_text_elements":{"elements":[
      {"text_run":{"content":"新文字","text_element_style":{"bold":true}}}]}}
  要点: 标题块与正文块**同字段**，请求体里没有 heading1 之类的类型键
  限制: 一次一个块

批量改（首选）:
  method: PATCH
  url: /open-apis/docx/v1/documents/{document_id}/blocks/batch_update
  body: |
    {"requests":[
      {"block_id":"blk1","update_text_elements":{"elements":[{"text_run":{"content":"A"}}]}},
      {"block_id":"blk2","update_text_elements":{"elements":[{"text_run":{"content":"B"}}]}}]}
  限制: 最多 200 条；同一请求内 block_id 不可重复

建平铺子块:
  method: POST
  url: /open-apis/docx/v1/documents/{document_id}/blocks/{block_id}/children
  body: |
    {"index":0,"children":[
      {"block_type":2,"text":{"elements":[{"text_run":{"content":"正文"}}]}},
      {"block_type":3,"heading1":{"elements":[{"text_run":{"content":"标题"}}]}}]}
  限制: 1~50 个；**不支持 children 套 children**

建嵌套块（导入用）:
  method: POST
  url: /open-apis/docx/v1/documents/{document_id}/blocks/{block_id}/descendant
  body: |
    {"index":-1,
     "children_id":["t1","t2"],
     "descendants":[
       {"block_id":"t1","block_type":31,"table":{"cells":["c1"],"property":{"row_size":1,"column_size":1}},"children":["c1"]},
       {"block_id":"c1","block_type":32,"table_cell":{},"children":["t3"]},
       {"block_id":"t3","block_type":2,"text":{"elements":[{"text_run":{"content":"单元格"}}]},"children":[]}]}
  限制: children_id 与 descendants 各 1~1000；descendants[].block_id 用自定义临时 ID
  响应: data.block_id_relations[] 给出 临时ID → 真实ID 的映射

删除子块:
  method: DELETE
  url: /open-apis/docx/v1/documents/{document_id}/blocks/{block_id}/children/batch_delete
  body: {"start_index":0,"end_index":3}     # 左闭右开
  scope: 仅 docx:document（write_only 不够）

新建空文档:
  method: POST
  url: /open-apis/docx/v1/documents
  body: {"title":"标题","folder_token":"fldcnxxx"}
  response: data.document.document_id
```

## 4. Markdown 转换（保真度最高）

```yaml
method: POST
url: /open-apis/docx/v1/documents/blocks/convert
body: {"content_type":"markdown","content":"# 标题\n\n| a | b |\n| - | - |\n| 1 | 2 |"}
response: data.first_level_block_ids[] / data.blocks[] / data.block_id_to_image_urls{}
```

实测行为：

- 标题、段落、有序/无序列表（**含嵌套**）、引用、代码块、分割线、表格 → 全部正确还原，表格是真表格不是段落。
- 图片会生成**空的 image 块**（`token: ""`），并把 `相对路径 → 临时块ID` 记在 `block_id_to_image_urls` 里。
- Markdown 里的锚点链接 `[x](#section-001)` 会被**丢弃**（变成普通文字）。
- `block_type` 可能是 7（heading5）等较深的标题层级。

## 5. 图片（两步，缺一不可）

```yaml
第 1 步 上传素材:
  method: POST
  url: /open-apis/drive/v1/medias/upload_all
  headers: { Authorization: "Bearer <token>" }   # multipart，不要手动设 Content-Type
  form: file_name, parent_type=docx_image, parent_node=<图片块 block_id>, size, file
  response: data.file_token

第 2 步 绑定:
  method: PATCH
  url: /open-apis/docx/v1/documents/{document_id}/blocks/{block_id}
  body: {"replace_image":{"token":"<file_token>"}}

验证: 回读该块，image.token 非空且 width/height 变成真实像素值
```

> ⚠️ 只做第 1 步时接口返回 `code: 0`，但块里 `token` 仍为空——不回报错，极易漏。

## 6. block_type 对照（实测）

| 值 | 含义 | 内容键 |
|---|---|---|
| 1 | 页面（根块） | `page` |
| 2 | 文本 | `text` |
| 3–11 | 标题 1–9 | `heading1`…`heading9` |
| 12 | 无序列表 | `bullet` |
| 13 | 有序列表 | `ordered` |
| 14 | 代码块 | `code` |
| 15 | 引用 | `quote` |
| 17 | 待办 | `todo` |
| 22 | 分割线 | `divider`（必须传 `{}`） |
| 27 | 图片 | `image` |
| 31 | 表格 | `table`（`cells[]` + `property`） |
| 32 | 表格单元格 | `table_cell` |

## 7. scope 对照

| scope | 覆盖 |
|---|---|
| `docx:document` | 读块、改块、批量改、建块、建嵌套块、删块、建文档 —— **一个够用** |
| `docx:document:readonly` | 只读 |
| `docx:document:write_only` | 写，但**不含删除**和建文档 |
| `docs:document.media:upload` | 上传图片/附件到文档（插图必需，无可替代） |
| `drive:drive` / `drive:drive:readonly` | 列文件夹、下载素材 |
| `wiki:wiki:readonly` | 解析知识库节点（若 wiki token 不能直接用时的回退） |
| `offline_access` | 拿 refresh_token 的前提 |

> 实测：`blocks/convert` 在只开 `docx:document` 的情况下也能调通（官方文档标注需 `docx:document.block:convert`，可能按应用类型放宽，未深究）。

## 8. 未验证 / 待确认

- `batch_delete` 单次可删条数上限（文档只给区间规则）。
- `update_text_elements` 与 `update_text` 何者为官方推荐（两者并存，均无弃用标注）。
- `docx:document.block:convert` 是否在所有应用类型下都可省略。
