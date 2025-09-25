# KeyManager 架构设计文档

## 1. 概述

KeyManager 是 Gemini API 代理服务中的核心组件，负责管理多个 API 密钥的生命周期、负载均衡和健康状态监控。它设计用于在 Cloudflare Workers 无状态环境中提供可靠的密钥轮换和故障处理机制。

### 1.1 设计目标

- **高可用性**: 通过多密钥冗余确保服务持续可用
- **负载均衡**: 均匀分配请求到不同的 API 密钥，避免单点限流
- **自动故障转移**: 自动检测失效密钥并从轮换池中移除
- **状态持久化**: 在无状态环境中保持密钥状态和轮换索引
- **安全性**: 避免在日志和存储中暴露原始密钥

### 1.2 系统架构位置

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│   Client     │────▶│   Router     │────▶│ Gemini Route │
└──────────────┘     └──────────────┘     └──────┬───────┘
                                                  │
                                           ┌──────▼───────┐
                                           │  KeyManager  │
                                           └──────┬───────┘
                                                  │
                                    ┌─────────────▼─────────────┐
                                    │                           │
                            ┌───────▼────────┐       ┌──────────▼──────┐
                            │  API Client    │       │   KV Storage    │
                            └───────┬────────┘       └─────────────────┘
                                    │
                            ┌───────▼────────┐
                            │  Gemini API    │
                            └────────────────┘
```

## 2. 核心功能

### 2.1 密钥管理机制

KeyManager 从环境变量中读取逗号分隔的 API 密钥列表，并为每个密钥维护独立的状态信息：

- **密钥标识**: 使用 SHA-256 哈希生成唯一标识
- **失败计数**: 记录连续失败次数
- **有效性状态**: 基于失败阈值判断密钥是否可用
- **调用统计**: 追踪总调用次数和成功次数
- **时间戳**: 记录最后调用时间和失败时间

### 2.2 负载均衡策略

系统支持两种负载均衡策略：

#### 2.2.1 轮询调度 (Round-Robin)

- **实现方式**: 使用持久化的轮换索引，按顺序选择密钥
- **索引存储**: 存储在 KV 中，键名为 `rotation_index`
- **优点**: 请求分布均匀，可预测
- **使用场景**: 默认推荐策略

#### 2.2.2 随机选择 (Random)

- **实现方式**: 使用 Math.random() 随机选择有效密钥
- **优点**: 简单，无需维护状态
- **使用场景**: 备选策略，适合密钥数量较少的情况

### 2.3 失败处理机制

```
失败检测流程:
1. API 调用失败
2. 增加失败计数（基于衰减后的值）
3. 检查是否超过阈值 (MAX_FAILURES)
4. 超过阈值则标记为暂时无效
5. 从轮换池中临时排除
6. 选择下一个可用密钥
7. 随时间自动衰减恢复
```

### 2.4 时间衰减恢复机制

系统实现了自动恢复机制，让失败的密钥能够随时间自动恢复：

#### 核心参数

- **衰减间隔**: 15 分钟
- **最小等待时间**: 5 分钟后开始衰减
- **完全重置时间**: 60 分钟

#### 工作原理

```
示例时间线：
10:00 - 密钥失败第3次 → 标记为失效
10:15 - 自动衰减到2次 → 恢复为有效
10:30 - 衰减到1次 → 继续可用
10:45 - 衰减到0次 → 完全恢复
11:00 - 强制重置 → 历史记录清零
```

这种设计让系统具有"自愈能力"，能够自动处理临时故障（如 API 限流、网络抖动等），而无需人工干预。

### 2.5 统计追踪

为每个密钥维护详细的使用统计：

- **调用计数** (callCount): 总调用次数
- **成功计数** (successCount): 成功调用次数
- **成功率**: successCount / callCount \* 100%
- **最后调用时间**: 用于分析使用模式

## 3. 技术实现细节

### 3.1 KV 存储结构

```javascript
// 密钥信息存储（永久存储，无 TTL）
key: `key_info_${SHA256(apiKey)}`
value: {
  failureCount: number,      // 原始失败次数
  lastFailureTime: number,   // 最后失败时间戳
  callCount: number,         // 总调用次数
  successCount: number,      // 成功次数
  lastCallTime: number,      // 最后调用时间
  updatedAt: number          // 更新时间戳
}
// 注意：不再设置 TTL，数据永久保存

// 轮换索引存储（永久存储）
key: `rotation_index`
value: string(number)       // 当前轮换索引
```

### 3.2 密钥哈希机制

```javascript
async hashKey(apiKey) {
  const encoder = new TextEncoder();
  const data = encoder.encode(apiKey);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}
```

### 3.3 轮询调度实现

```javascript
async getNextWorkingKey() {
  const validKeys = await this.getValidKeys();

  if (validKeys.length === 0) {
    console.error('No valid API keys available');
    return null;
  }

  // 从 KV 获取持久化索引
  let rotationIndex = 0;
  try {
    const stored = await this.env.GEMINI_API_KEYS.get('rotation_index');
    if (stored) {
      rotationIndex = parseInt(stored) || 0;
    }
  } catch (error) {
    console.error('Error getting rotation index:', error);
  }

  // 选择密钥
  const selectedKey = validKeys[rotationIndex % validKeys.length];

  // 更新并保存索引
  const nextIndex = (rotationIndex + 1) % validKeys.length;
  try {
    await this.env.GEMINI_API_KEYS.put('rotation_index', String(nextIndex));
  } catch (error) {
    console.error('Error saving rotation index:', error);
  }

  // 改进的日志输出（保护密钥隐私）
  const keyHash = await this.hashKey(selectedKey);
  console.log(
    `Selected API key [${rotationIndex + 1}/${validKeys.length}]: ...${keyHash.slice(-8)}`
  );

  return selectedKey;
}
```

### 3.4 时间衰减实现

```javascript
// 时间衰减配置
constructor(env) {
  this.env = env;
  this.maxFailures = parseInt(env.MAX_FAILURES) || 3;

  // 时间衰减配置（使用分钟）
  this.decayConfig = {
    intervalMinutes: 15,      // 衰减间隔：每15分钟减少一次失败计数
    minWaitMinutes: 5,        // 最小等待时间：5分钟后才开始衰减
    maxResetMinutes: 60,      // 完全重置时间：1小时后完全清零
  };
}

// 计算衰减后的失败次数
calculateDecayedFailureCount(originalCount, lastFailureTime) {
  if (!lastFailureTime || originalCount === 0) {
    return 0;
  }

  const now = Date.now();
  const minutesPassed = (now - lastFailureTime) / (1000 * 60);

  // 时间太短，不衰减
  if (minutesPassed < this.decayConfig.minWaitMinutes) {
    return originalCount;
  }

  // 超过完全重置时间，直接归零
  if (minutesPassed >= this.decayConfig.maxResetMinutes) {
    return 0;
  }

  // 计算衰减量
  const decayAmount = Math.floor(minutesPassed / this.decayConfig.intervalMinutes);
  return Math.max(0, originalCount - decayAmount);
}
```

## 4. API 接口说明

### 4.1 构造函数

```javascript
constructor(env);
```

- **参数**:
  - `env`: Cloudflare Workers 环境对象
- **功能**: 初始化 KeyManager 实例，配置时间衰减参数

### 4.2 密钥解析

```javascript
parseApiKeys();
```

- **返回**: `string[]` 密钥数组
- **功能**: 从环境变量 API_KEYS 解析密钥列表

### 4.3 获取密钥信息

```javascript
async getKeyInfo(apiKey)
```

- **参数**: `apiKey` - API 密钥
- **返回**: 密钥信息对象，包含：
  - `originalFailureCount`: 原始失败次数
  - `failureCount`: 衰减后的有效失败次数
  - `minutesUntilRecovery`: 预计恢复时间（分钟）
  - 其他统计信息
- **功能**: 获取指定密钥的详细状态信息，自动应用时间衰减

### 4.4 更新密钥信息

```javascript
async updateKeyInfo(keyInfo)
```

- **参数**: `keyInfo` - 密钥信息对象
- **功能**: 将密钥状态保存到 KV 存储

### 4.5 获取所有密钥信息

```javascript
async getAllKeyInfos()
```

- **返回**: 所有密钥的信息数组
- **功能**: 批量获取所有配置密钥的状态

### 4.6 获取有效密钥

```javascript
async getValidKeys()
```

- **返回**: 有效密钥数组
- **功能**: 筛选出所有可用的密钥

### 4.7 轮询选择密钥

```javascript
async getNextWorkingKey()
```

- **返回**: 选中的 API 密钥
- **功能**: 使用轮询策略选择下一个可用密钥

### 4.8 随机选择密钥

```javascript
async getRandomValidKey()
```

- **返回**: 随机选中的 API 密钥
- **功能**: 随机选择一个有效密钥

### 4.9 记录 API 调用

```javascript
async recordApiCall(apiKey, isSuccess = true)
```

- **参数**:
  - `apiKey`: 使用的密钥
  - `isSuccess`: 调用是否成功
- **功能**: 更新密钥的调用统计

### 4.10 处理 API 失败

```javascript
async handleApiFailure(failedKey)
```

- **参数**:
  - `failedKey`: 失败的密钥
- **返回**: 下一个可用密钥
- **功能**: 基于衰减后的失败次数处理失败，自动选择替代密钥

### 4.11 计算衰减后的失败次数

```javascript
calculateDecayedFailureCount(originalCount, lastFailureTime);
```

- **参数**:
  - `originalCount`: 原始失败次数
  - `lastFailureTime`: 最后失败时间戳
- **返回**: 衰减后的失败次数
- **功能**: 根据时间流逝计算当前有效的失败次数

### 4.12 计算恢复时间

```javascript
calculateRecoveryTime(currentFailureCount);
```

- **参数**: `currentFailureCount` - 当前失败次数
- **返回**: 预计恢复所需分钟数
- **功能**: 预测密钥恢复到可用状态的时间

### 4.13 清理已恢复的密钥

```javascript
async cleanupRecoveredKey(apiKey, oldData)
```

- **参数**:
  - `apiKey`: API 密钥
  - `oldData`: 旧的密钥数据
- **功能**: 清理已完全恢复的密钥的失败记录

### 4.14 重置失败计数

```javascript
async resetKeyFailureCount(apiKey)
```

- **参数**: `apiKey` - 要重置的密钥
- **功能**: 清零指定密钥的失败计数

### 4.15 重置所有失败计数

```javascript
async resetAllFailureCounts()
```

- **功能**: 重置所有密钥的失败计数

### 4.16 验证密钥

```javascript
async verifyKey(apiKey)
```

- **参数**: `apiKey` - 要验证的密钥
- **返回**: `{isValid: boolean, error?: string}`
- **功能**: 通过测试请求验证密钥有效性

### 4.17 获取统计信息

```javascript
async getKeyStatistics()
```

- **返回**: 统计信息对象
- **功能**: 获取所有密钥的汇总统计

## 5. 数据流程

### 5.1 密钥选择流程

```mermaid
graph TD
    A[开始请求] --> B[创建 KeyManager 实例]
    B --> C[调用 getNextWorkingKey]
    C --> D[获取所有有效密钥]
    D --> E{有效密钥数 > 0?}
    E -->|否| F[返回 null]
    E -->|是| G[从 KV 读取 rotation_index]
    G --> H[计算: index % validKeys.length]
    H --> I[选择对应密钥]
    I --> J[更新 rotation_index]
    J --> K[保存到 KV]
    K --> L[返回选中密钥]
```

### 5.2 失败处理流程

```mermaid
graph TD
    A[API 调用失败] --> B[调用 handleApiFailure]
    B --> C[记录失败调用]
    C --> D[增加 failureCount]
    D --> E{failureCount >= MAX_FAILURES?}
    E -->|是| F[标记密钥为无效]
    E -->|否| G[保持密钥有效]
    F --> H[更新 KV 存储]
    G --> H
    H --> I[调用 getNextWorkingKey]
    I --> J[返回新密钥]
```

### 5.3 状态更新流程

```mermaid
graph TD
    A[状态变更] --> B[生成密钥哈希]
    B --> C[构造存储数据]
    C --> D[添加时间戳]
    D --> E[序列化为 JSON]
    E --> F[写入 KV 存储]
    F --> G{设置 TTL}
    G --> H[完成]
```

## 6. 配置说明

### 6.1 环境变量

```toml
# wrangler.toml
[vars]
API_KEYS = ""           # 逗号分隔的 API 密钥列表（应使用 secrets）
MAX_FAILURES = "3"      # 最大失败次数阈值
TEST_MODEL = "gemini-1.5-flash-latest"  # 验证测试用模型
```

### 6.2 Secrets 配置

```bash
# 设置 API 密钥（推荐方式）
wrangler secret put API_KEYS
# 输入格式: key1,key2,key3
```

### 6.3 KV 命名空间

```toml
[[kv_namespaces]]
binding = "GEMINI_API_KEYS"
id = "your_kv_namespace_id"
```

## 7. 最佳实践

### 7.1 密钥安全

- **永不记录原始密钥**: 日志中仅显示哈希后缀
- **使用 Secrets**: 生产环境应使用 wrangler secret 而非明文配置
- **定期轮换**: 建议定期更新 API 密钥
- **最小权限**: 每个密钥应仅具有必要的权限

### 7.2 性能优化

- **合理的 TTL**: KV 存储 TTL 设置为 24 小时，平衡持久性和清理
- **批量操作**: 使用 `getAllKeyInfos()` 批量获取状态
- **缓存有效密钥**: 在单次请求中复用有效密钥列表

### 7.3 监控建议

```javascript
// 监控指标示例
const stats = await keyManager.getKeyStatistics();
console.log(`
  总密钥数: ${stats.totalKeys}
  有效密钥: ${stats.validKeys}
  无效密钥: ${stats.invalidKeys}
  总调用数: ${stats.totalCalls}
  成功率: ${stats.overallSuccessRate}%
`);
```

### 7.4 故障恢复

- **自动恢复**: 密钥验证成功后自动重置失败计数
- **手动干预**: 使用 `resetAllFailureCounts()` 强制恢复所有密钥
- **健康检查**: 定期调用 `verifyKey()` 主动检测密钥状态

## 8. 常见问题

### 8.1 为什么使用 KV 存储而不是内存？

Cloudflare Workers 是无状态环境，每个请求可能在不同的实例上执行。KV 存储提供了跨请求的持久化能力。

### 8.2 如何处理所有密钥失效的情况？

当所有密钥失效时，`getNextWorkingKey()` 返回 null，上层服务应返回 503 Service Unavailable 错误。

### 8.3 轮询索引会无限增长吗？

不会。索引使用模运算 `(rotationIndex + 1) % validKeys.length`，始终在有效范围内循环。

### 8.4 如何手动测试特定密钥？

```javascript
const keyManager = new KeyManager(env);
const result = await keyManager.verifyKey('specific-api-key');
console.log(result); // {isValid: true/false, error?: string}
```

### 8.5 失败阈值和衰减间隔如何设置？

- **失败阈值**: 默认 3 次，平衡容错性和响应速度
- **衰减间隔**: 默认 15 分钟，适合 API 限流常见恢复时间
- **最小等待**: 默认 5 分钟，避免过于频繁的状态变化
- **完全重置**: 默认 60 分钟，确保久期故障后能完全恢复

### 8.6 时间衰减参数如何调优？

根据你的 API 场景调整：

- 高频服务：缩短衰减间隔至 5-10 分钟
- 低频服务：延长至 30-60 分钟
- 稳定 API：增加失败阈值至 5-10 次
- 不稳定 API：保持较低阈值 2-3 次

## 9. 未来改进方向

1. **智能调度**: 基于响应时间和成功率的加权轮询
2. **预测性健康检查**: 主动检测即将失效的密钥
3. **分级限流**: 根据密钥配额动态调整请求分配
4. **可视化监控**: 提供密钥使用状态的实时仪表板
5. **自动补充**: 与密钥管理服务集成，自动获取新密钥

## 10. 总结

KeyManager 是一个健壮的密钥管理解决方案，专门针对 Cloudflare Workers 的无状态特性设计。通过 KV 存储实现状态持久化，结合轮询调度和自动故障处理，确保了 API 服务的高可用性和负载均衡。系统设计充分考虑了安全性、性能和可维护性，为 Gemini API 代理服务提供了可靠的基础设施支持。
