# 请求脱敏增强版（request-redact-plus）

基于 New API 官方「请求脱敏」（request-redact 1.0.0，QuantumNous）修改的请求处理插件。规则、发送前检查、遮盖回复都和官方一致，新增：

- **稳定占位符**（默认）：同一个值每次都换成同一个占位符，如 `[EMAIL_5ebe0fd6]`，跨轮一致。模型能区分不同的邮箱/密钥，提示缓存的前缀也不会被打乱。占位符是 HMAC-SHA256 的前 8 位，盐值可在配置里设（留空用实例 ID），无法反推原值。可切回「固定文本」，行为与官方相同。
- **工具调用参数脱敏**（默认开）：OpenAI `tool_calls[].function.arguments`、`function_call`，Responses `function_call` / `mcp_call` 的 arguments、`custom_tool_call` 的 input、`local_shell_call` 的 action，Claude `tool_use` / `server_tool_use` 的 input，Gemini `functionCall.args` / `functionResponse.response`。发送前检查也会检查这些字段。
- 已经是占位符的文本不会被再次替换（幂等）。

## 安装

Root 账号 → 插件管理 → 上传插件 → 从 URL 导入：

```
https://raw.githubusercontent.com/565431hzhang/newapi-image-to-url/main/request-redact-plus/plugin.js
```

然后在「请求处理」里添加实例。若已有官方「请求脱敏」实例，先停用它，避免两个插件重复处理。

## 限制

- 插件 API 的回复阶段只能把内容遮成 `***`，不能改写，所以**模型回复里的占位符无法还原成原值**。工具调用回复插件读不到，也无法还原。
- 不处理图片（官方同样不处理）。图片 OCR 和本地 NER 模型需要额外算力，本插件不包含。

MIT License。
