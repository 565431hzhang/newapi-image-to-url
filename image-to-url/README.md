# 图片转 URL（image-to-url）

New API「请求处理」插件：把请求里的 base64 内联图片上传到你自己的 Cloudflare R2，再把图片换成链接发给上游。
适合上游拒收 base64 图片（例如 Cloudflare 1010），但接受图片链接的渠道。只挂到需要的渠道上，其他渠道不受影响。

支持的格式：

| 格式 | 改写方式 |
| --- | --- |
| OpenAI Chat（`/v1/chat/completions`） | `image_url.url` 换成链接 |
| OpenAI Responses（`/v1/responses`） | `input_image.image_url` 换成链接 |
| Claude Messages（`/v1/messages`） | `source: {type: "base64"}` 换成 `{type: "url"}` |
| Gemini | `inlineData` 换成 `fileData`（默认关闭，仅上游会下载链接时打开） |

已经是链接的图片、非图片文件（PDF、音频等）原样不动。同一张图重复发送（含重试）只存一份。

## 组成

- `plugin.js`：New API 插件（请求处理插件，`ingress` 阶段）。
- `worker/`：Cloudflare Worker，接收上传、存进 R2、按链接提供图片。R2 生命周期规则建议 1 天自动删除。

## 1. 部署 Worker

```bash
cd worker
npx wrangler r2 bucket create img2url
npx wrangler r2 bucket lifecycle add img2url expire-1d --expire-days 1
npx wrangler secret put UPLOAD_TOKEN      # 填一个足够长的随机字符串
npx wrangler deploy
```

检查：`curl https://img2url.<你的子域>.workers.dev/health` 返回 `ok`。

接口：

- `POST /upload`，`Authorization: Bearer <UPLOAD_TOKEN>`，请求体 `{"images": ["data:image/png;base64,..."]}`（每次最多 32 张），返回 `{"urls": [...]}`
- `GET /i/<hash>.<ext>`：公开读取，给上游下载用

免费额度（Cloudflare 官方文档，2026-12）：Workers 每天 10 万次请求、每次 10 ms CPU；R2 每月 10 GB 存储、100 万次写、1000 万次读，流量免费。实测 2.3 MB 图片上传约 0.6 秒。

## 2. 在 New API 安装插件

1. Root 账号打开「插件管理」→「上传插件」→「从 URL 导入」，填：
   `https://raw.githubusercontent.com/565431hzhang/newapi-plugins/main/image-to-url/plugin.js`
2. 打开「请求处理」→「添加」→ 选「Base64 图片转链接」：
   - 上传服务地址：你的 Worker 地址
   - 上传令牌：`UPLOAD_TOKEN`
   - 作用范围：选「仅在添加到渠道时生效」
3. 编辑需要的渠道 →「请求与响应」→「请求处理插件」→ 添加这个实例 → 更新渠道。

可选设置：最小图片大小（更小的保持内联）、每个请求最多转换的图片数（最多 32）、是否转换 Gemini 内联图片。

## 说明

- 插件声明了 `optional: true`：上传失败时请求照常发出（保持 base64），不会让请求报 500。
- 开启了渠道「透传请求体」时，New API 不运行渠道绑定的插件。
- 图片会以不可猜的哈希链接公开 1 天左右（R2 生命周期）。敏感截图请注意。
- 和内置「图片压缩」插件同时使用时，把本插件放在后面；压缩插件只处理 base64 图片。

## License

MIT
