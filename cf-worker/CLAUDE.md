# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

### Local Development
```bash
npm run dev       # 启动本地开发服务器
wrangler tail     # 查看实时日志
```

### Build and Deploy
```bash
npm run build     # 构建检查（dry-run）
npm run deploy    # 部署到生产环境
npm run test      # 运行测试
./deploy.sh       # 交互式部署脚本
```

### Debug and Monitoring
```bash
wrangler tail --format pretty    # 格式化日志输出
node -c src/index.js             # 语法检查
```

## Architecture Overview

这是一个基于 Cloudflare Worker 的 Gemini API 代理服务，提供负载均衡和密钥管理功能。

### Core Components

1. **Router System** (`src/index.js`)
   - 基于正则表达式的路由匹配
   - 支持路径参数提取
   - 统一错误处理和 CORS 支持

2. **Key Management** (`src/services/key-manager.js`)
   - 多密钥负载均衡（轮询和随机选择）
   - 自动故障检测和密钥失效标记
   - 使用 KV 存储持久化密钥状态
   - SHA-256 哈希保护原始密钥

3. **API Client** (`src/services/api-client.js`)
   - Gemini API 请求封装
   - 自动重试机制
   - 流式和非流式响应支持

4. **Streaming Handler** (`src/handlers/streaming.js`)
   - Server-Sent Events (SSE) 流式响应
   - TransformStream 处理
   - 数据块解析和格式化

### API Endpoints

```
GET /gemini/v1beta/models                                    # 获取模型列表
POST /gemini/v1beta/models/{model}:generateContent           # 生成内容（非流式）
POST /gemini/v1beta/models/{model}:streamGenerateContent     # 生成内容（流式）
```

## Configuration

### Environment Variables (wrangler.toml vars)
- `BASE_URL`: Gemini API 基础 URL
- `TEST_MODEL`: 用于密钥验证的测试模型
- `MAX_FAILURES`: 密钥最大失败次数
- `TIMEOUT`: 请求超时时间（毫秒）

### Secrets (wrangler secret put)
- `API_KEYS`: 逗号分隔的多个 Gemini API 密钥

### KV Namespace
- `GEMINI_API_KEYS`: 存储密钥状态和失败计数

## Authentication

使用 `x-goog-api-key` 请求头进行身份验证，目前硬编码为 `fy@981023_`（需要从环境变量迁移）。

## Code Style

- 使用 ES6 模块语法
- 遵循异步/等待模式
- 详细的控制台日志记录
- 错误处理使用标准 HTTP 状态码

## Key Manager Usage

```javascript
const keyManager = new KeyManager(env);
const apiKey = await keyManager.getNextWorkingKey();        // 轮询选择
const randomKey = await keyManager.getRandomValidKey();     // 随机选择
await keyManager.handleApiFailure(failedKey, retryCount);   // 处理失败
```

## Deployment Considerations

- 确保 KV 命名空间已创建并配置正确的 ID
- 使用 `wrangler secret put API_KEYS` 设置密钥
- 生产环境建议使用环境分离配置
- 监控密钥使用状况和失败率