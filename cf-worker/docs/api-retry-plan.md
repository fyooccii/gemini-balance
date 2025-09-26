# API 请求重试机制解决方案设计文档

<!-- cSpell:ignore retryable -->

## 🔍 问题分析

### 当前状况
- **无重试机制**：API 客户端在遇到任何错误时直接返回失败，没有重试逻辑
- **临时故障敏感**：网络抖动、服务器临时不可用等可恢复错误导致请求立即失败
- **密钥误标记**：临时性错误被误认为密钥失效，导致可用密钥减少
- **用户体验差**：客户端需要手动重试，增加了使用复杂度

### 代码层面分析
通过代码审查发现：

1. **`GeminiApiClient.makeRequest()`**：只进行单次 fetch 请求，异常直接抛出
2. **路由层**：`handleGeminiGenerateContent()` 和流式处理函数直接处理异常，无重试
3. **密钥管理**：`KeyManager.handleApiFailure()` 会立即标记密钥失效
4. **错误处理**：所有错误统一处理，未区分可重试和不可重试错误

## 🎯 解决方案设计

### 核心思路

实现**两层重试机制**：
1. **请求层重试**：同一密钥下的网络重试（处理临时网络问题）
2. **密钥层重试**：切换到不同密钥重试（处理密钥相关问题）

### 重试策略架构

```
┌─────────────────┐    失败    ┌──────────────────┐
│   发起API请求    │ ──────→   │   错误类型判断    │
└─────────────────┘           └──────────────────┘
                                       │
                        ┌──────────────┼──────────────┐
                        │              │              │
                   可重试错误        配额限制       不可重试错误
                        │              │              │
                        ▼              ▼              ▼
               ┌─────────────────┐ ┌─────────────┐ ┌─────────────┐
               │同一密钥重试(3次)│ │  切换密钥   │ │  直接失败    │
               │指数退避+抖动   │ │  重新请求   │ │             │
               └─────────────────┘ └─────────────┘ └─────────────┘
                        │              │
                   重试失败             │
                        │              │
                        ▼              │
               ┌─────────────────┐     │
               │   切换密钥重试   │◄────┘
               │ (最多2个密钥)    │
               └─────────────────┘
```

### 错误分类策略

#### 🔄 可重试错误（同密钥重试）
- **网络超时**：408 Request Timeout
- **服务器错误**：500, 502, 503, 504
- **连接错误**：网络不可达、DNS解析失败
- **临时服务中断**：Cloudflare Worker 内部错误

#### 🔑 需要切换密钥的错误
- **配额限制**：429 Too Many Requests
- **密钥暂时限制**：某些 5xx 错误可能是密钥相关

#### ❌ 不可重试错误（直接失败）
- **认证错误**：401 Unauthorized, 403 Forbidden
- **请求格式错误**：400 Bad Request, 422 Unprocessable Entity
- **资源不存在**：404 Not Found
- **请求过大**：413 Request Entity Too Large

### 重试算法设计

#### 指数退避 + 随机抖动
```javascript
delay = baseDelay * (2 ** attemptNumber) + randomJitter(0, 1000)
```

- **基础延迟**：1000ms
- **重试序列**：1s → 2s → 4s
- **随机抖动**：0-1秒，避免雷群效应

## 🔧 技术实现方案

### 1. 配置参数扩展

**wrangler.toml 新增变量**：
```toml
# 重试配置
RETRY_ATTEMPTS = 3          # 同一密钥重试次数
RETRY_DELAY_MS = 1000       # 基础重试延迟
KEY_SWITCH_ATTEMPTS = 2     # 密钥切换重试次数
ENABLE_RETRY_JITTER = true  # 启用随机抖动
```

### 2. API 客户端重构

**新增方法**：
- `withRetry(operation, options)`：重试装饰器
- `isRetryableError(error)`：错误类型判断
- `shouldSwitchKey(error)`：是否需要切换密钥
- `calculateRetryDelay(attempt, baseDelay)`：延迟计算

**实现示例**：
```javascript
async withRetry(operation, options = {}) {
  const { maxAttempts = 3, baseDelay = 1000 } = options;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!this.isRetryableError(error) || attempt === maxAttempts) {
        throw error;
      }

      const delay = this.calculateRetryDelay(attempt, baseDelay);
      console.log(`Retry ${attempt}/${maxAttempts} after ${delay}ms: ${error.message}`);
      await this.sleep(delay);
    }
  }
}

isRetryableError(error) {
  if (!error || !error.message) return false;

  // 解析 API_ERROR:status:message 格式
  if (error.message.startsWith('API_ERROR:')) {
    const statusCode = parseInt(error.message.split(':')[1]);

    // 可重试的状态码
    const retryableStatus = [408, 500, 502, 503, 504];
    return retryableStatus.includes(statusCode);
  }

  // 网络错误通常可重试
  if (error.name === 'AbortError' || error.message.includes('timeout')) {
    return true;
  }

  return false;
}

shouldSwitchKey(error) {
  if (!error || !error.message) return false;

  if (error.message.startsWith('API_ERROR:')) {
    const statusCode = parseInt(error.message.split(':')[1]);

    // 需要切换密钥的状态码
    const keySwitchStatus = [401, 403, 429];
    return keySwitchStatus.includes(statusCode);
  }

  return false;
}

calculateRetryDelay(attempt, baseDelay) {
  const exponentialDelay = baseDelay * Math.pow(2, attempt - 1);
  const jitter = Math.random() * 1000; // 0-1秒随机抖动
  return Math.min(exponentialDelay + jitter, 10000); // 最大10秒
}

sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
```

### 3. 密钥管理器增强

**新增功能**：
- 区分"重试失败"和"最终失败"的统计
- 支持获取备用密钥而不影响轮询顺序
- 重试过程中的密钥状态管理

```javascript
/**
 * 获取备用密钥（不影响主轮询）
 */
async getAlternativeKey(excludeKeys = [], poolType = 'DEFAULT') {
  const allKeys = await this.getValidKeys(poolType);
  const availableKeys = allKeys.filter(key => !excludeKeys.includes(key));

  if (availableKeys.length === 0) {
    return null;
  }

  // 随机选择一个备用密钥
  const randomIndex = Math.floor(Math.random() * availableKeys.length);
  return availableKeys[randomIndex];
}

/**
 * 记录重试失败（不立即标记密钥失效）
 */
async recordRetryFailure(apiKey, attempt, maxAttempts, poolType = 'DEFAULT') {
  console.log(`Retry ${attempt}/${maxAttempts} failed for key ...${apiKey.slice(-8)}`);

  // 只有在所有重试都失败时才调用 handleApiFailure
  if (attempt >= maxAttempts) {
    return await this.handleApiFailure(apiKey, poolType);
  }

  return apiKey; // 重试过程中不切换密钥
}
```

### 4. 路由层集成

**双层重试实现**：
```javascript
async function handleWithRetry(requestBody, modelName, poolType, env) {
  const keyManager = new KeyManager(env);
  const apiClient = new GeminiApiClient(env);

  const maxKeyAttempts = parseInt(env.KEY_SWITCH_ATTEMPTS) || 2;
  const usedKeys = [];

  // 最多尝试 KEY_SWITCH_ATTEMPTS 个不同密钥
  for (let keyAttempt = 0; keyAttempt < maxKeyAttempts; keyAttempt++) {
    let apiKey;

    if (keyAttempt === 0) {
      // 第一次使用正常轮询密钥
      apiKey = await keyManager.getNextWorkingKey(poolType);
    } else {
      // 后续使用备用密钥
      apiKey = await keyManager.getAlternativeKey(usedKeys, poolType);
    }

    if (!apiKey) {
      throw new Error('No valid API keys available');
    }

    usedKeys.push(apiKey);

    try {
      // 在同一密钥下进行重试
      const result = await apiClient.withRetry(async () => {
        return await apiClient.generateContent(requestBody, modelName, apiKey);
      }, {
        maxAttempts: parseInt(env.RETRY_ATTEMPTS) || 3,
        baseDelay: parseInt(env.RETRY_DELAY_MS) || 1000
      });

      // 成功时记录成功调用
      await keyManager.recordApiCall(apiKey, true, poolType);
      return result;

    } catch (error) {
      console.log(`Key ${apiKey.slice(-8)} failed after all retries:`, error.message);

      if (apiClient.shouldSwitchKey(error)) {
        await keyManager.handleApiFailure(apiKey, poolType);
        console.log(`Switching to alternative key (attempt ${keyAttempt + 2}/${maxKeyAttempts})`);
        continue; // 尝试下一个密钥
      }

      // 不可重试错误，直接抛出
      throw error;
    }
  }

  throw new Error(`All ${maxKeyAttempts} keys failed after retries`);
}
```

### 5. 流式处理重试支持

```javascript
async function streamWithRetry(requestBody, modelName, apiKey, writer, env) {
  const apiClient = new GeminiApiClient(env);

  return await apiClient.withRetry(async () => {
    return await apiClient.streamGenerateContent(requestBody, modelName, apiKey, writer);
  }, {
    maxAttempts: parseInt(env.RETRY_ATTEMPTS) || 3,
    baseDelay: parseInt(env.RETRY_DELAY_MS) || 1000
  });
}
```

## 📊 监控与日志

### 重试指标统计
- 总重试次数
- 重试成功率
- 平均重试延迟
- 密钥切换频率

### 详细日志设计
```
[INFO] API request started: model=gemini-1.5-pro, pool=DEFAULT, key=...abc123
[WARN] Request failed (attempt 1/3): 504 Gateway Timeout, retrying in 1200ms
[WARN] Request failed (attempt 2/3): 504 Gateway Timeout, retrying in 2300ms
[INFO] Request succeeded on attempt 3/3, total time: 4.5s
[WARN] Key ...abc123 failed after all retries, switching to ...def456
[INFO] Request succeeded with alternative key, total attempts: 2 keys, 1+3 requests
```

### KV 存储扩展
在密钥信息中添加重试统计：
```javascript
{
  failureCount: 2,
  lastFailureTime: 1703123456789,
  callCount: 150,
  successCount: 145,
  // 新增重试统计
  retryStats: {
    totalRetries: 8,
    successfulRetries: 6,
    avgRetryDelay: 1850,
    lastRetryTime: 1703123456789
  }
}
```

## 🎁 预期收益

### 可靠性提升
- **请求成功率**：预计从当前 ~95% 提升到 ~99%+
- **服务可用性**：减少因临时故障导致的服务中断
- **密钥利用率**：避免因临时错误误标记密钥失效

### 用户体验改善
- **透明重试**：客户端无需感知重试过程
- **响应时间**：大部分重试在秒级完成
- **错误减少**：显著降低需要客户端处理的错误数量

### 系统健壮性
- **故障隔离**：单个密钥问题不影响整体服务
- **自动恢复**：临时故障自动恢复，减少人工干预
- **负载均衡**：重试机制配合密钥轮询，更好地分散负载

## 🚀 实施优先级

### 高优先级（第一阶段）
1. **基础重试机制**：在 `GeminiApiClient` 中实现同密钥重试
2. **错误分类**：实现智能错误判断逻辑
3. **配置支持**：添加环境变量配置

### 中优先级（第二阶段）
1. **密钥切换重试**：实现跨密钥的重试机制
2. **流式处理支持**：为流式 API 添加重试
3. **监控日志**：完善重试过程的观测性

### 低优先级（优化阶段）
1. **高级策略**：断路器模式、自适应退避
2. **性能优化**：并发重试、预热备用密钥
3. **分析报告**：重试模式分析和优化建议

## 📋 实施检查清单

### 配置文件
- [ ] wrangler.toml 添加重试相关环境变量
- [ ] 确认现有密钥配置兼容性

### 代码修改
- [ ] `GeminiApiClient` 添加重试相关方法
- [ ] `KeyManager` 添加备用密钥获取功能
- [ ] 路由层集成双层重试逻辑
- [ ] 流式处理添加重试支持

### 测试验证
- [ ] 单元测试：错误分类逻辑
- [ ] 集成测试：端到端重试流程
- [ ] 压力测试：高并发下的重试表现
- [ ] 故障注入测试：各种错误场景

### 监控部署
- [ ] 重试相关日志格式统一
- [ ] KV 存储结构升级
- [ ] 监控指标采集
- [ ] 告警规则配置

## 🔍 风险评估与缓解

### 潜在风险
1. **重试风暴**：大量请求同时重试可能加重服务负载
2. **延迟增加**：重试机制会增加平均响应时间
3. **资源消耗**：重试会消耗更多 CPU 和内存
4. **配额影响**：重试可能加速 API 配额消耗

### 缓解措施
1. **抖动算法**：随机化重试时间避免雷群
2. **最大延迟限制**：设置重试延迟上限
3. **熔断机制**：连续失败时暂停重试
4. **智能退避**：根据错误类型调整策略

---

这个设计在保持系统简洁性的同时，显著提升了服务的可靠性和用户体验。通过分层重试和智能错误处理，可以有效应对各种临时故障场景。