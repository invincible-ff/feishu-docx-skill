# feishu-docx-skill

让 AI 代理**读写飞书新版文档（docx）**的技能包：按块读取结构、批量改写文字、把 Markdown 连同表格与图片导入成飞书文档。

> 不是"导出工具"。飞书自带的导出已经够用了，这个包解决的是**程序化修改**——飞书没有整篇覆盖接口，只能按块改，而块模型有一堆反直觉的坑。这份技能把坑挖出来了。

## 它解决什么

飞书文档由「块」组成：一个段落、一个表格单元格、一张图各算一块，每块有唯一 `block_id`。想改内容就得按块操作，而过程中有几个**不报错但结果错**的陷阱：

| 坑 | 表现 | 代价 |
|---|---|---|
| 表格的 `merge_info` / `column_width` 是只读 | 插回去报 `1770001 invalid param` | 逐类型排查半天 |
| 插图是两步（上传 + 绑定） | 只做第一步**返回成功**，块里仍是空图 | 以为成功了，实际 230 张全空 |
| 标题块改字不能用 `heading1` 键 | 静默无效或报错 | 以为改了 |
| `wiki` 节点 token 与 `docx` token 的关系 | 用错会 404 | 卡在"到底哪个是 token" |
| 应用加协作者有两个入口 | 「添加协作者」永远搜不到应用 | 反复怀疑名字打错 |

这个包里每一条都有对应的处理代码和判断方法。

## 内容

```
SKILL.md                      技能主文件（代理读这个）
references/
  api-notes.md                12 个接口的实测规格、请求体、block_type 对照、scope 对照
  workflows.md                4 个场景的完整命令序列与判断点
  troubleshooting.md          错误码处置 + 排查顺序
scripts/feishu-docx/          配套命令行（零依赖，Node ≥ 18）
```

## 能力

| 命令 | 作用 |
|---|---|
| `diag` / `probe` / `status` | 自检凭证、令牌、身份模式 |
| `blocks <URL>` | 读文档结构（序号 + blockId + 类型 + 摘要） |
| `set-block` / `apply-plan` | 改单块 / 批量改（≤200/批，自动限流） |
| `convert` | 用飞书自带转换把 Markdown 转成块（表格与嵌套列表保真） |
| `push-blocks` | 分批写入文档（自动剥只读字段、记录临时块映射） |
| `upload-images` | 上传本地图片并绑定到对应图片块 |
| `export` / `list` / `index` | 反向：导出文档、列文件、建索引 |

同时提供 MCP server（`src/mcp-server.mjs`），可接进支持 MCP 的客户端。

## 快速开始

```powershell
cd scripts/feishu-docx
copy config.example.json %USERPROFILE%\.feishu-mcp\config.json
# 填入 App ID / App Secret

.\feishu.cmd probe      # 验证凭证
.\feishu.cmd status     # 验证令牌
.\feishu.cmd blocks "https://xxx.feishu.cn/docx/XXXX" --out out\blocks.json
```

首次接入的完整步骤（建应用、开权限、发版、加协作者）见 `references/workflows.md` 场景 0。

## 作为技能安装

放进任意被扫描的技能根目录即可（自动热加载，无需重启）：

```
~/.dsh/skills/feishu-docx/SKILL.md        # 用户级
<项目根>/.dsh/skills/feishu-docx/SKILL.md  # 项目级
```

## 安全

- App Secret 只放本地 `~/.feishu-mcp/config.json`，仓库里**不含任何凭据**。
- 技能默认建议用「应用身份」，只能访问明确加了应用为协作者的文档，权限面最小。
- 每次批量修改都要求先生成带原文的计划文件，可原样回退。

## 来源

本包从一次真实工程整理而来：把一个 2822 行、161 个标题、72 个表格、230 张图片的 Markdown 文档完整导入飞书，并批量修正既有文档的标题格式。

## License

MIT
