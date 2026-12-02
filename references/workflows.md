# 典型场景作业流程

每个场景都给出**判断点**——出问题时先看哪一步，比盲试快得多。

## 场景 0：首次接入（一次性，约 15 分钟）

```
1. open.feishu.cn/app → 创建企业自建应用
2. 凭证与基础信息 → 记下 App ID / App Secret
3. 安全设置 → 重定向 URL 加 http://localhost:3010/callback（仅 user 身份需要）
   ⚠️ IP 白名单不要开，开了会把自己锁在外面
4. 权限管理 → 按需勾选（见下）
5. 版本管理与发布 → 创建版本 → 申请发布（改任何配置都要重新发版才生效）
6. 文档 → 右上角「…」→「…更多」→「添加文档应用」→ 搜应用名 → 可编辑
   ⚠️ 不是「添加协作者」，那个入口只能加人和群，永远搜不到应用
7. 把 config.example.json 复制成 ~/.feishu-mcp/config.json，填 App ID / Secret
8. .\feishu.cmd probe    # 验证凭证
   .\feishu.cmd status   # 验证令牌与身份模式
```

权限最小集：

| 目的 | scope |
|---|---|
| 改文字、建块、删块 | `docx:document` |
| 插图片 | `docs:document.media:upload` |
| 列文件夹 | `drive:drive:readonly` |
| 用户身份（可选） | `docx:document:readonly` + `offline_access` |

**判断点**：`probe` 通过但 `status` 失败 → 是权限或身份模式问题，不是凭证问题。

## 场景 1：改几个块的文字

```powershell
# 1) 只读定位：拿到 blockId
.\feishu.cmd blocks "https://xxx.feishu.cn/docx/XXXX" --out out\blocks.json

# 2) 改一个块
.\feishu.cmd set-block "https://xxx.feishu.cn/docx/XXXX" <blockId> "1.1 VehStopFlg（停止标记）"

# 3) 复核
.\feishu.cmd blocks "https://xxx.feishu.cn/docx/XXXX" --out out\blocks-after.json
```

**判断点**：命令回显"已更新"不算数，必须回读确认文字变了。

**注意**：行内格式会往返。读出来是 `` `signal` `` 或 `**粗体**`，写回时转换器会重新解析成 `inline_code` / `bold` 元素——**不要手工转义**，直接原样传。

## 场景 2：批量规范化（标题、标点、拼写）

```
1. blocks 导出结构
2. 脚本生成 plan.json：  [{"blockId":"...","from":"原文字","text":"新文字","note":"说明"}]
   —— 必须带 from，它是回退依据
3. apply-plan --dry      ← 强制人工过一遍
4. apply-plan            ← 自动按 200/批，批间 400ms 限流
5. blocks 复核
```

生成 plan 时**先用真实数据统计再动手**，别凭文件表面数字下判断。示例（统计标题编号是否缺空格）：

```js
// 正确写法：点后面紧跟的不是空格也不是数字
/^\d+(?:\.\d+)*\.([^\s\d])/.test(text)
```

**判断点**：这次实测中，用错的正则会把"1.1 标题"也算成"缺空格"，得出 141 个的虚高数字，实际只有 14 个。

## 场景 3：整篇 Markdown 导入（含表格与图片）

```powershell
# 1) 用飞书自带转换（比自写映射保真）
.\feishu.cmd convert --from "路径\文档.md"
#    输出在 ~/.feishu-mcp/converted-blocks.json
#    规模参考：2822 行 md → 3209 个块（表格单元格会膨胀数量）

# 2) 看分批方案
.\feishu.cmd push-blocks "<文档URL>" --from "$env:USERPROFILE\.feishu-mcp\converted-blocks.json" --dry

# 3) 写入
.\feishu.cmd push-blocks "<文档URL>" --from "$env:USERPROFILE\.feishu-mcp\converted-blocks.json"
#    自动剥 merge_info / column_width，并输出 out\relations-<id>.json

# 4) 补图片（两步：上传 + 绑定）
.\feishu.cmd upload-images --from "out\relations-<id>.json" --base "<md 所在目录>"

# 5) 复核
.\feishu.cmd blocks "<文档URL>" --out out\final.json
```

**判断点**：

| 症状 | 看哪 |
|---|---|
| `1770001 invalid param` | 表格的 `merge_info` / `column_width` 没剥 |
| 图片块 token 仍为空 | 只做了 upload，漏了 `replace_image` |
| 部分块缺失 | 某批失败；先删空重来比补更稳 |
| 表格显示为段落 | 没用 `blocks/convert`，而是用了自写映射 |

**分批策略**：按**一级块的子树**分组，每组总和 ≤900（留 100 余量），保证表格的 cells 不会跨批拆散。

## 回退

任何一批都能还原：plan 文件里每项都有 `from`，反向生成一个 plan 再 `apply-plan` 即可。整篇导入失败则清空重建：

```powershell
# 删除页面全部子块（start_index=0, end_index=当前子块数）
```

**判断点**：回退前先确认目标文档当前子块数，别用旧数字去删。
