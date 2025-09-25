# Gemini Balance Worker

这是一个基于 Cloudflare Worker 的 Gemini API 代理服务，从原 Python FastAPI 项目迁移而来。提供负载均衡、密钥管理和流式响应等核心功能。

## 功能特性

- ✅ **负载均衡**：支持多个 API 密钥的轮询和随机选择
- ✅ **密钥管理**：自动失效检测和故障转移
- ✅ **流式响应**：支持 Server-Sent Events (SSE) 流式内容生成
- ✅ **错误处理**：完善的错误处理和重试机制
- ✅ **CORS 支持**：支持跨域请求
- ✅ **JavaScript**：纯 JavaScript 实现，简洁高效

## 项目结构

```
cf-worker/
├── src/
│   ├── index.js              # 主入口和路由器
│   ├── routes/
│   │   ├── models.js         # 模型列表路由
│   │   └── gemini.js         # Gemini API 路由
│   ├── services/
│   │   ├── api-client.js     # Gemini API 客户端
│   │   └── key-manager.js    # 密钥管理服务
│   └── handlers/
│       └── streaming.js      # 流式响应处理
├── wrangler.toml             # Wrangler 配置
├── package.json              # 项目依赖
├── .env.example              # 环境变量示例
├── .gitignore                # Git 忽略文件
├── deploy.sh                 # 一键部署脚本
└── README.md                 # 项目说明
```

## 支持的 API 端点

### 1. 获取模型列表
```
GET /gemini/v1beta/models
```

### 2. 生成内容（非流式）
```
POST /gemini/v1beta/models/{model}:generateContent
```

### 3. 生成内容（流式）
```
POST /gemini/v1beta/models/{model}:streamGenerateContent
```

## 部署步骤

### 1. 安装依赖

```bash
cd cf-worker
npm install
```

### 2. 配置环境变量

在 Cloudflare Dashboard 中设置以下环境变量和密钥：

#### 环境变量 (vars)
- `BASE_URL`: Gemini API 基础 URL (默认: https://generativelanguage.googleapis.com/v1beta)
- `TEST_MODEL`: 测试模型名称 (默认: gemini-1.5-flash)
- `MAX_FAILURES`: 最大失败次数 (默认: 3)
- `TIMEOUT`: 请求超时时间毫秒 (默认: 60000)

#### 密钥 (secrets)
```bash
# 设置 API 密钥（逗号分隔的多个密钥）
wrangler secret put API_KEYS
# 输入: key1,key2,key3
```

### 3. 创建 KV 命名空间

```bash
# 创建 KV 命名空间用于存储密钥状态
wrangler kv:namespace create "KEY_STORAGE"
wrangler kv:namespace create "KEY_STORAGE" --preview

# 更新 wrangler.toml 中的 KV namespace ID
```

### 4. 本地开发

```bash
# 启动本地开发服务器
npm run dev
```

### 5. 部署到 Cloudflare

```bash
# 部署到生产环境
npm run deploy

# 部署到指定环境
npm run deploy -- --env staging
```

## 配置示例

### wrangler.toml 配置

```toml
name = "gemini-balance-worker"
main = "src/index.ts"
compatibility_date = "2024-11-15"

[vars]
BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
TEST_MODEL = "gemini-1.5-flash"
MAX_FAILURES = 3
TIMEOUT = 60000

[[kv_namespaces]]
binding = "KEY_STORAGE"
id = "your-kv-namespace-id"
```

### 环境配置

```toml
# 开发环境
[env.dev]
name = "gemini-balance-worker-dev"
vars = { ENVIRONMENT = "development", MAX_FAILURES = 1 }

# 生产环境
[env.production]
name = "gemini-balance-worker"
vars = { ENVIRONMENT = "production", MAX_FAILURES = 3 }
```

## 使用示例

### 1. 获取可用模型

```bash
curl https://your-worker.your-subdomain.workers.dev/gemini/v1beta/models
```

### 2. 生成内容

```bash
curl -X POST https://your-worker.your-subdomain.workers.dev/gemini/v1beta/models/gemini-1.5-flash:generateContent \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [
      {
        "role": "user",
        "parts": [{"text": "Hello, how are you?"}]
      }
    ],
    "generationConfig": {
      "temperature": 0.7,
      "maxOutputTokens": 1000
    }
  }'
```

### 3. 流式生成内容

```bash
curl -X POST https://your-worker.your-subdomain.workers.dev/gemini/v1beta/models/gemini-1.5-flash:streamGenerateContent \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [
      {
        "role": "user",
        "parts": [{"text": "Write a short story"}]
      }
    ]
  }'
```

## 密钥管理

Worker 自动管理多个 API 密钥：

- **负载均衡**：轮询选择可用密钥
- **故障检测**：自动检测失效密钥并标记
- **自动恢复**：定期重置密钥状态
- **状态持久化**：使用 KV 存储密钥状态

### 密钥状态

- `failureCount`: 失败次数
- `lastFailureTime`: 最后失败时间
- `isValid`: 是否有效（失败次数 < MAX_FAILURES）

## 监控和日志

Worker 提供详细的控制台日志：

```javascript
// 查看 Worker 日志
wrangler tail

// 查看实时日志
wrangler tail --format pretty
```

## 性能优化

- **流式响应**：使用 TransformStream 实现高效流式传输
- **缓存机制**：利用 Cloudflare 全球 CDN 缓存
- **边缘计算**：在全球边缘节点运行，降低延迟
- **自动扩容**：无需管理服务器，自动处理流量高峰

## 故障排除

### 常见问题

1. **API 密钥无效**
   - 检查密钥格式是否正确
   - 确认密钥在 Google AI Studio 中有效

2. **KV 存储错误**
   - 确认 KV 命名空间已创建
   - 检查 wrangler.toml 中的 KV 配置

3. **CORS 错误**
   - Worker 已配置 CORS，检查请求头设置

4. **超时错误**
   - 调整 TIMEOUT 环境变量
   - 检查网络连接

### 调试步骤

1. 检查 Worker 日志：`wrangler tail`
2. 验证环境变量配置
3. 测试单个 API 密钥
4. 检查 KV 存储权限

## 原项目对比

### 已迁移功能
- ✅ Gemini API 代理
- ✅ 多密钥负载均衡
- ✅ 流式响应
- ✅ 错误处理和重试
- ✅ 模型列表获取

### 暂未迁移功能
- ❌ 数据库集成（MySQL/SQLite）
- ❌ Web 管理界面
- ❌ OpenAI 兼容接口
- ❌ 文件上传功能
- ❌ 定时任务
- ❌ 复杂统计分析

## 开发指南

### 添加新端点

1. 在 `src/routes/` 中创建路由处理器
2. 在 `src/index.js` 中注册路由

### 自定义中间件

可以在 `src/index.js` 的 `fetch` 处理器中添加自定义中间件逻辑。

### 测试

```bash
# 构建检查
npm run build
```

## 许可证

MIT License

## 支持

如有问题请提交 Issue 或查看 Cloudflare Workers 文档。