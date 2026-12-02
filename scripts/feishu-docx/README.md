# feishu-docs — 飞书云文档只读管理工具

用**用户身份**访问你自己在飞书的全部云文档：列文件、导出（含图片）、建索引。
提供两种使用方式：命令行（可独立运行）和 MCP server（接进 DSH 后由我直接调用）。

## 能力范围（v1 只读）

| 能力 | 说明 |
|---|---|
| 授权 | 浏览器 OAuth 一次，之后自动续期 |
| 列文件 | 递归遍历「我的空间」，输出名称/类型/token/路径 |
| 导出文档 | docx → 本地 Markdown，内嵌图片下载到 `images/` |
| 建索引 | 生成 `~/.feishu-mcp/index.json`，支持按关键字查找 |

**只读**：本版本不含任何写接口，物理上改不了你的飞书文档。

## 一、准备：创建自建应用

1. 打开 <https://open.feishu.cn/app> → 创建**企业自建应用**
2. 「凭证与基础信息」记下 **App ID**、**App Secret**
3. 「安全设置 → 重定向 URL」添加：`http://localhost:3010/callback`
   - IP 白名单**不要开**（开了会把自己锁在门外）
4. 「权限管理」添加以下权限：

   | scope | 用途 | 是否必须 |
   |---|---|---|
   | `offline_access` | 拿到 refresh_token（长期免重复授权） | ✅ 必须 |
   | `docx:document:readonly` | 读文档块 | ✅ 必须 |
   | `drive:drive:readonly` | 列文件夹 | ✅ 必须 |
   | `docs:document.media:download` | 下载文档里的图片 | ⬜ 可选（只在需要导出图片时才加） |

   > 默认只申请前 3 项。导出图片默认关闭，确需图片时再补第 4 项，并在 `export` 时加 `--with-images`。

5. 「版本管理与发布」创建版本并发布；**可用范围要包含你自己**，否则授权时找不到应用

## 二、配置

把 `config.example.json` 复制到 `~/.feishu-mcp/config.json`（或本目录 `config.json`），填入：

```json
{
  "appId": "cli_xxxxxxxx",
  "appSecret": "你的 Secret",
  "redirectUri": "http://localhost:3010/callback",
  "callbackPort": 3010,
  "oauthVersion": "v3"
}
```

> **Secret 只放本地文件**，不要提交、不要发聊天。`tokens.json` 同理。

## 三、授权（只需一次）

```powershell
cd tools/feishu
.\feishu.cmd auth
```

浏览器里点同意 → 自动跳回本地 → 令牌写入 `~/.feishu-mcp/tokens.json`。

**判断是否真的"长期"可用**：看终端有没有打印 refresh_token 的到期时间。
- 有 → 之后自动续期，30 天内基本不用管
- 没有 → 授权 scope 里少了 `offline_access`，或后台没开通该权限，**2 小时后就要重新授权**

### 两种身份模式

`config.json` 里的 `tokenMode` 决定用哪种凭证：

| 模式 | 需要什么 | 能访问什么 | 适合 |
|---|---|---|---|
| `user`（默认） | 浏览器授权一次 + 重定向 URL + 网页应用能力 | 你名下**全部**云文档 | 长期管理、需要列文件 |
| `tenant` | **只要 App ID/Secret**，无需授权、无需重定向 URL | 只有**加过应用为协作者**的文档 | 就管固定的几篇、不想折腾 OAuth |

切到 `tenant` 只需在 `config.json` 加一行：

```json
"tokenMode": "tenant"
```

然后到文档右上角「…」→ 添加文档协作者 → 搜应用名 → 选「可编辑」。

> `tenant` 模式下 `list_files` 列的是**应用自己的空间**（通常是空的），不会列出你的文件——
> 这是飞书的权限模型决定的，不是 bug。该模式请直接用文档 token 调 `export_doc`。

## 四、日常使用

```powershell
node src/cli.mjs status              # 看令牌状态
node src/cli.mjs list                # 列出我的空间
node src/cli.mjs index               # 建索引
node src/cli.mjs export <docToken>   # 导出文档 + 图片
node src/cli.mjs export <docToken> --out "D:\导出" --no-images
node src/cli.mjs debug-blocks <token>   # 遇到没见过的块类型时，dump 原始结构
```

文档 token 从 URL 里取：`https://xxx.feishu.cn/docx/`**`这个就是token`**

## 五、接进 DSH（让我直接调用）

`dsh-bundle/` 是一个"仅配置型" bundle，把本仓库的 MCP server 挂到 `dsh-mcp-client` 上。
安装后工具会以 `mcp__feishu__list_files`、`mcp__feishu__export_doc` 等名字出现。

> 注意：`cordis.patch.yml` 里的 node 路径和脚本路径是**本机绝对路径**，
> 换机器或换目录后要同步修改。

## 六、排错

| 现象 | 原因与处理 |
|---|---|
| `无法将"node"项识别为…` | 系统没装 Node，只有 DSH 自带运行时。用 `.\feishu.cmd auth`，或写全路径：`& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" src\cli.mjs auth` |
| `没找到配置文件` | 先填 `config.json`（本目录或 `~/.feishu-mcp/config.json`），改 appId 和 appSecret 两行 |
| `没有拿到 access_token` | App Secret 错、应用未发布、或用错了应用 |
| 授权页报 `20027` | scope 里有后台未开通的权限，去「权限管理」逐条加齐 |
| 拿到 token 但调接口 `99991679` | token 缺业务权限，重新授权并确认 scope |
| 拿不到 `refresh_token` | scope 未含 `offline_access` |
| `EPERM ... mkdir` | `~/.feishu-mcp` 不可写，设环境变量 `FEISHU_MCP_HOME` 指向可写目录 |
| 导出里出现 `<!-- 未识别块 -->` | 遇到新的块类型，用 `debug-blocks` 导出结构后补 `src/md.mjs` |
| 图片下载失败 | 缺 `docs:document.media:download` 或 `drive:drive:readonly`；限频 5 QPS 已内置间隔 |
| `refresh_token` 失效 | 有效期约 30 天（最长 365 天），到期重新 `auth` 一次 |

## 七、已知限制

- 只读，没有写入能力
- `drive/v1/files` 不递归，本工具自己递归（深度上限默认 6 层）
- docx 代码块的语言在 API 里是数字枚举，未核实前不输出语言标记（避免生成非法围栏）
- 表格按 `row_size × column_size` 网格渲染；合并单元格会被摊平
- 每次导出会在目标目录留 `_blocks.json`（原始块）和 `_export-report.json`（统计），便于核查

## 目录结构

```
src/store.mjs       配置/令牌持久化（~/.feishu-mcp）
src/api.mjs         飞书 HTTP 封装（令牌、文件、文档块、素材下载）
src/auth.mjs        OAuth：本地回调 + 换令牌
src/md.mjs          文档块 → Markdown
src/export.mjs      导出编排（md + 图片 + 报告）
src/cli.mjs         命令行
src/mcp-server.mjs  零依赖 MCP stdio server
test/md-test.mjs    离线渲染自测（13 项）
dsh-bundle/         接入 DSH 的仅配置型 bundle
```
