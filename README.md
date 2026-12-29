# newapi-plugins

自用的 [New API](https://github.com/QuantumNous/new-api) 请求处理插件。导入方式：Root → 插件管理 → 上传插件 → 从 URL 导入，填对应的 raw 链接。

| 插件 | 作用 | 导入链接 |
| --- | --- | --- |
| [对话记录](conversation-log/) | 日志里显示问答预览，完整对话存 Cloudflare D1，网页查看，自动清理 | `https://raw.githubusercontent.com/565431hzhang/newapi-plugins/main/conversation-log/plugin.js` |
| [请求脱敏增强版](request-redact-plus/) | 官方请求脱敏 + 稳定占位符 + 工具调用参数脱敏 | `https://raw.githubusercontent.com/565431hzhang/newapi-plugins/main/request-redact-plus/plugin.js` |
| [图片转 URL](image-to-url/) | 把 base64 图片上传到 Cloudflare R2，换成 URL 再发给上游 | `https://raw.githubusercontent.com/565431hzhang/newapi-plugins/main/image-to-url/plugin.js` |

需要 Worker 的插件，Worker 代码在各自文件夹里。

MIT License。
