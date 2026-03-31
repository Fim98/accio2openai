# Accio OpenAI Gateway

在 **Cloudflare Workers** 上运行的网关：对外提供 **OpenAI 兼容**（`/v1/chat/completions`、`/v1/models`）与 **Anthropic Messages**（`/v1/messages`）接口，请求在服务端转发到 Accio / Phoenix 的 `generateContent` 网关，便于用标准 SDK 或工具接入。

## 架构

```mermaid
flowchart LR
  Client[客户端 / OpenAI SDK / Claude 工具]
  CF[Cloudflare Worker\nHono]
  Upstream[Phoenix 网关\ngenerateContent]
  Client -->|HTTPS| CF
  CF -->|fetch + SSE| Upstream
```

- **入口**：`src/index.ts`（Hono 路由、CORS、可选 API Key 校验）。
- **协议转换**：
  - `accio.ts`：OpenAI Chat ↔ Accio ADK 请求体、SSE → 非流式/流式 OpenAI chunk。
  - `anthropic.ts`：Anthropic Messages ↔ Accio；流式时经 OpenAI 中间格式再转为 Anthropic SSE。
- **转发**：`accio-forward.ts` 调用上游 URL（默认见下），处理流式 `TransformStream`。

默认上游地址（可用环境变量覆盖）：

`https://phoenix-gw.alibaba.com/api/adk/llm/generateContent`

## 目录结构

| 路径 | 说明 |
|------|------|
| `src/index.ts` | Worker 入口、路由 |
| `src/env.ts` | `Bindings` 类型（环境变量名） |
| `src/accio.ts` | OpenAI ↔ Accio |
| `src/anthropic.ts` | Anthropic ↔ Accio |
| `src/accio-forward.ts` | 上游 `fetch`、流式管道 |
| `src/accio-token.ts` | 凭证解析（cookie / JSON / 裸 token） |
| `src/shared.ts` | 通用工具 |
| `wrangler.toml` | Worker 名称、入口、`compatibility_date` |

## 环境变量（Bindings）

Worker 通过 `c.env` 读取，**不会**打进代码仓库。

| 变量 | 是否必需 | 说明 |
|------|----------|------|
| `ACCIO_SECRET` | **推荐** | Accio 凭证：纯 `accessToken`、`phoenix_cookie` 整段、或含 `accessToken` 的 JSON。也可用 `ACCIO_ACCESS_TOKEN` / `ACCIO_PHOENIX_COOKIE`（三选一有值即可）。 |
| `OPENAI_API_KEY` | 可选 | 若设置，则所有请求须带 `Authorization: Bearer <值>` 或 `x-api-key`，用于给网关加一层你自己的鉴权。 |
| `ACCIO_GATEWAY_URL` | 可选 | 覆盖默认 Phoenix `generateContent` URL。 |

敏感项请用 Secret，不要用明文写进 `wrangler.toml` 并提交。

## 本地开发

1. 安装依赖：`npm install`
2. 复制 `.env.example` 为 **`.dev.vars`**（Wrangler 本地专用，勿提交），至少填写 `ACCIO_SECRET=`。
3. 启动：`npm run dev`（即 `wrangler dev`）
4. 类型检查：`npm run typecheck`

本地默认会给出 `localhost` 地址，按终端提示访问即可。

## 部署到 Cloudflare

1. 登录（一次性）：`npx wrangler login`
2. 部署：`npm run deploy`
3. **在 Cloudflare 配置凭证**（部署不会自动带上本地 `.dev.vars`）：

   ```bash
   npx wrangler secret put ACCIO_SECRET
   ```

   按需：

   ```bash
   npx wrangler secret put OPENAI_API_KEY
   ```

   也可以在 **Workers & Pages → 对应 Worker → Settings → Variables and Secrets** 里添加同名 Secret / 普通 Variable（如 `ACCIO_GATEWAY_URL`）。

4. 在 **Triggers / Domains** 中可看到 `*.workers.dev` 或已绑定的自定义域名。

> 修改 Secret 后一般**无需重新 deploy** 即可生效。

## 调用方如何集成（重要）

- **Base URL 必须带协议**，例如：

  `https://<你的-worker>.workers.dev`

  错误示例：只写域名、缺少 `https://`，部分客户端会报 `unsupported protocol scheme ""`。

- OpenAI 兼容客户端通常设置：

  - `baseURL` = `https://<你的-worker>.workers.dev/v1`  
  或环境变量 `OPENAI_BASE_URL` / `OPENAI_API_BASE`（依具体工具文档为准）。

- 若在 Worker 上配置了 `OPENAI_API_KEY`，请求头需携带与之一致的 `Authorization: Bearer ...` 或 `x-api-key`。

## HTTP 接口一览

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/health` | 健康检查 |
| `GET` | `/v1/models` | OpenAI 风格的模型列表（Accio 模型 id） |
| `POST` | `/v1/chat/completions` | OpenAI Chat Completions（支持 `stream`） |
| `POST` | `/v1/messages` | Anthropic Messages API（与 Claude 工具兼容） |

## 注意事项

- **上游网络**：默认上游为阿里云侧网关；若对方对出口 IP / 地域有限制，需在对方侧放行或使用可访问的 `ACCIO_GATEWAY_URL`。
- **Worker 限制**：长连接 SSE 会占用 CPU 时间，请结合 Cloudflare 套餐与文档中的超时、请求体大小等限制评估用量。

## 许可证

私有项目时请自行补充许可证说明。
