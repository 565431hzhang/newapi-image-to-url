# 对话记录（conversation-log）

New API 请求处理插件 + Cloudflare Worker，免费保存每次请求和回复的完整内容。

- **网关几乎不出力**：不处理图片和密钥，请求结束后在 report 阶段（不在请求路径上）把原始记录分块（每块 ≤1 MiB，最多 4 块）POST 给 Worker。
- **日志预览**：使用日志详情里显示「记录号｜问：…」和「答：…」（各约 200 字，插件接口上限）。
- **存储**：Cloudflare D1，自动分库（免费版每库 500MB，每库用到 470MB；Worker 绑定 DB0…DB4 共 5 个库，满足 2GB 上限）。写满一个库换下一个。
- **设置同步**：插件里改的天数和大小在下一次请求时同步到 Worker。
- **自动清理**：Worker 每 30 分钟按插件里选的天数（7/14/21/28/不限，默认 14）和最大占用（256MB/512MB/1GB/2GB，默认 1GB）删除最旧记录。
- **按对话归类**：请求的历史（不含 system/developer）以之前某条记录的完整历史开头，就算同一个对话的下一轮；重试、客户端换缓存 key 都不影响。
- **客户端识别**：从系统提示词识别 Claude Code、Codex、Antigravity、Gemini CLI、Cherry Studio 等，列表里显示在令牌名前（Worker 端识别，网关不出力）。
- **图片和文件**（1.2.0 起）：发送请求时上传本轮新发的图片和文件（PDF、音频等，每次最多 4 个，单个上限可设 1–30MB，默认 30MB，小的先传；由网关直接流式转发，插件不复制数据）。Worker 边收边分块写进 D1（每行 <2MB），查看页显示图片、给文件下载链接。大文件会让请求多等它的上传时间（30MB 约 5 秒），也更快占满容量。可在插件里关闭。
- **查看**：打开 Worker 地址，输入查看密码。列表按对话显示，顶部环形图显示已用容量；对话页可切换每一轮，各段（system/user/工具等）可折叠；支持导出单条 JSON/Markdown、整个对话和当前列表。

## 安装插件

Root → 插件管理 → 上传插件 → 从 URL 导入：

```
https://raw.githubusercontent.com/565431hzhang/newapi-plugins/main/conversation-log/plugin.js
```

然后在「请求处理」添加实例（范围选全部请求），填 Worker 地址和上传令牌。

## 部署 Worker

1. 创建 5 个 D1 库，绑定为 DB0…DB4（容量上限 = min(设置, 库数 × 470MB)）。
2. 上传 `worker.js`（ES module），设置 Secret：`INGEST_TOKEN`（插件上传令牌）、`VIEW_TOKEN`（查看密码）。
3. 加 Cron：`*/30 * * * *`。
4. `POST /setup`（Header `Authorization: Bearer <INGEST_TOKEN>`）建表。

## 限制

- 单条记录超过约 1.36M 字符会被截断（显示原文）；New API 的 report 只保留回复前 1 MiB。
- 记录包含原始图片、文件和密钥，请妥善保管查看密码。

MIT License。
