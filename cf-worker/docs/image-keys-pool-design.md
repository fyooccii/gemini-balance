# 图文接口专用密钥池方案设计文档

## 一、背景与需求

### 现状问题

- 当前系统只有一个 `API_KEYS` 密钥池，所有接口共用
- 图文生成接口（如包含图片的请求）消耗配额较大
- 图文接口与普通文本接口共用密钥池，可能导致相互影响

### 需求目标

- 为图文接口配置独立的密钥池
- 保持系统向后兼容性
- 维持现有的负载均衡和故障转移机制

## 二、技术方案

### 2.1 整体架构

```
请求流入 → 路由判断 → 密钥池选择 → API调用
                ↓
         判断请求类型
         - 普通文本 → API_KEYS池
         - 图文请求 → IMAGE_API_KEYS池
```

### 2.2 密钥池分类

| 密钥池类型 | 环境变量       | 适用场景         | 优先级 |
| ---------- | -------------- | ---------------- | ------ |
| DEFAULT    | API_KEYS       | 普通文本生成请求 | 基础   |
| IMAGE      | IMAGE_API_KEYS | 包含图片的请求   | 高配额 |

### 2.3 请求类型识别规则

系统**仅通过模型名称**判断使用哪个密钥池：

1. **模型名称判断**

   - 配置在 `IMAGE_MODELS` 环境变量中的模型使用 IMAGE 密钥池
   - 其他所有模型使用 DEFAULT 密钥池

2. **判断逻辑（简化版）**

   ```javascript
   if (IMAGE_MODELS.includes(modelName)) {
     return 'IMAGE';
   }
   return 'DEFAULT';
   ```

3. **配置示例**
   ```
   IMAGE_MODELS = "gemini-pro-vision,gemini-1.5-flash-vision,gemini-1.5-pro-vision"
   ```

## 三、实施细节

### 3.1 环境变量配置 (wrangler.toml)

```toml
[vars]
# 现有配置
BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
TEST_MODEL = "gemini-1.5-flash"
MAX_FAILURES = 3

# 新增配置
IMAGE_MODELS = "gemini-pro-vision,gemini-1.5-flash-vision,gemini-1.5-pro-vision"  # 图文模型列表

# 密钥通过 wrangler secret 配置
# wrangler secret put API_KEYS        # 通用密钥池
# wrangler secret put IMAGE_API_KEYS  # 图文专用密钥池
```

### 3.2 KeyManager 扩展 - 通用多池设计

#### 核心设计思路

为了避免 KV 键冲突并支持未来扩展，采用**统一元数据存储**方案：

1. **单一 KV 键存储所有池的信息** - 每个密钥只有一个 KV 记录，包含所有池的使用数据
2. **向后兼容** - 自动迁移现有数据到新格式
3. **易于扩展** - 添加新池只需配置环境变量

#### 实现代码

```javascript
class KeyManager {
  constructor(env) {
    this.env = env;

    // 可扩展的密钥池配置
    this.keyPoolsConfig = {
      DEFAULT: 'API_KEYS',
      IMAGE: 'IMAGE_API_KEYS',
      // 未来可添加:
      // 'AUDIO': 'AUDIO_API_KEYS',
      // 'VIDEO': 'VIDEO_API_KEYS',
      // 'PREMIUM': 'PREMIUM_API_KEYS',
    };
  }

  // 通用：解析任意类型的密钥池
  parseApiKeys(poolType = 'DEFAULT') {
    const envKey = this.keyPoolsConfig[poolType];
    if (!envKey) {
      console.warn(`Unknown pool type: ${poolType}, using DEFAULT`);
      return this.parseApiKeys('DEFAULT');
    }

    const apiKeysStr = this.env[envKey];
    if (!apiKeysStr && poolType !== 'DEFAULT') {
      // 非默认池为空时降级
      console.log(`${poolType} pool empty, falling back to DEFAULT`);
      return this.parseApiKeys('DEFAULT');
    }

    return (
      apiKeysStr
        ?.split(',')
        .map(key => key.trim())
        .filter(Boolean) || []
    );
  }

  // 统一的密钥信息管理（兼容旧数据）
  async getKeyInfo(apiKey, poolType = 'DEFAULT') {
    const keyHash = await this.hashKey(apiKey);

    // 尝试读取新格式数据
    const newKey = `key_unified_${keyHash}`;
    let data = await this.env.GEMINI_API_KEYS.get(newKey);

    if (!data && poolType === 'DEFAULT') {
      // 兼容性：尝试读取旧格式数据
      const oldKey = `key_info_${keyHash}`;
      const oldData = await this.env.GEMINI_API_KEYS.get(oldKey);

      if (oldData) {
        // 迁移到新格式
        const parsed = JSON.parse(oldData);
        const newFormat = {
          DEFAULT: parsed,
          _migrated: true,
          _migratedAt: Date.now(),
        };

        await this.env.GEMINI_API_KEYS.put(newKey, JSON.stringify(newFormat));
        // 可选：删除旧数据
        await this.env.GEMINI_API_KEYS.delete(oldKey);

        data = JSON.stringify(newFormat);
        console.log(
          `Migrated key data to unified format: ...${keyHash.slice(-8)}`
        );
      }
    }

    if (data) {
      const unified = JSON.parse(data);
      const poolData = unified[poolType] || this.getDefaultKeyInfo();

      // 应用时间衰减
      const effectiveFailureCount = this.calculateDecayedFailureCount(
        poolData.failureCount,
        poolData.lastFailureTime
      );

      return {
        key: apiKey,
        poolType: poolType,
        failureCount: effectiveFailureCount,
        isValid: effectiveFailureCount < this.maxFailures,
        ...poolData,
      };
    }

    // 返回默认值
    return this.getDefaultKeyInfo(apiKey, poolType);
  }

  // 更新密钥信息
  async updateKeyInfo(keyInfo) {
    const keyHash = await this.hashKey(keyInfo.key);
    const newKey = `key_unified_${keyHash}`;

    // 获取现有数据
    const existing = await this.env.GEMINI_API_KEYS.get(newKey);
    const unified = existing ? JSON.parse(existing) : {};

    // 更新特定池的数据
    unified[keyInfo.poolType] = {
      failureCount: keyInfo.failureCount,
      lastFailureTime: keyInfo.lastFailureTime,
      callCount: keyInfo.callCount || 0,
      successCount: keyInfo.successCount || 0,
      lastCallTime: keyInfo.lastCallTime,
      updatedAt: Date.now(),
    };

    await this.env.GEMINI_API_KEYS.put(newKey, JSON.stringify(unified));
  }

  // 轮询索引管理（统一存储）
  async getRotationIndex(poolType = 'DEFAULT') {
    // 先尝试读取新格式
    const indices = await this.env.GEMINI_API_KEYS.get('rotation_indices_unified');

    if (indices) {
      const parsed = JSON.parse(indices);
      return parsed[poolType] || 0;
    }

    // 只有新格式不存在时，才尝试迁移旧数据
    if (poolType === 'DEFAULT') {
      const oldIndex = await this.env.GEMINI_API_KEYS.get('rotation_index');
      if (oldIndex !== null) {
        // 一次性迁移
        const newIndices = { DEFAULT: parseInt(oldIndex) || 0 };
        await this.env.GEMINI_API_KEYS.put(
          'rotation_indices_unified',
          JSON.stringify(newIndices)
        );
        // 删除旧数据，防止重复迁移
        await this.env.GEMINI_API_KEYS.delete('rotation_index');

        console.log(`Migrated rotation index: DEFAULT=${newIndices.DEFAULT}`);
        return newIndices.DEFAULT;
      }
    }

    return 0;
  }

  // 更新轮询索引（保留其他池的数据）
  async updateRotationIndex(poolType, newIndex) {
    // 获取现有所有池的索引
    const existing = await this.env.GEMINI_API_KEYS.get('rotation_indices_unified');
    const indices = existing ? JSON.parse(existing) : {};

    // 更新特定池的索引
    indices[poolType] = newIndex;

    // 保存合并后的数据
    await this.env.GEMINI_API_KEYS.put(
      'rotation_indices_unified',
      JSON.stringify(indices)
    );
  }

  // 辅助方法
  getDefaultKeyInfo(apiKey = '', poolType = 'DEFAULT') {
    return {
      key: apiKey,
      poolType: poolType,
      failureCount: 0,
      isValid: true,
      callCount: 0,
      successCount: 0,
      lastCallTime: undefined,
    };
  }
}
```

### 3.3 路由层改造

#### 请求类型检测（简化版）

```javascript
// src/utils/request-analyzer.js
export class RequestAnalyzer {
  constructor(env) {
    // 从环境变量解析图文模型列表
    this.imageModels = env.IMAGE_MODELS?.split(',').map(m => m.trim()) || [];
  }

  // 根据模型名称判断密钥池类型
  getKeyPoolType(modelName) {
    // 仅根据模型名称判断
    if (this.imageModels.includes(modelName)) {
      return 'IMAGE';
    }
    return 'DEFAULT';
  }

  // 检查是否为配置的图文模型
  isImageModel(modelName) {
    return this.imageModels.includes(modelName);
  }
}
```

#### 路由处理修改

```javascript
// src/routes/gemini.js
export async function handleGeminiGenerateContent(request, env, ctx) {
  const modelName = getModelName(request);
  const requestBody = await parseRequestBody(request);

  // 新增：根据模型名称选择密钥池
  const analyzer = new RequestAnalyzer(env);
  const poolType = analyzer.getKeyPoolType(modelName);

  console.log(`Model: ${modelName}, Key Pool: ${poolType}`);

  const keyManager = new KeyManager(env);
  const apiKey = await keyManager.getNextWorkingKey(poolType);

  // ... 后续处理
}
```

## 四、监控与统计

### 4.1 密钥池状态监控

新增统计接口返回各密钥池状态：

```json
{
  "pools": {
    "DEFAULT": {
      "total": 5,
      "valid": 4,
      "invalid": 1,
      "usage": "45%"
    },
    "IMAGE": {
      "total": 3,
      "valid": 3,
      "invalid": 0,
      "usage": "78%"
    }
  }
}
```

### 4.2 日志增强

```
[Request] POST /gemini/v1beta/models/gemini-pro-vision:generateContent
[Pool] Selected IMAGE pool for image request
[Key] Using key ...abc123 from IMAGE pool [1/3]
[Response] Success - 200 OK (1234ms)
```

## 五、降级策略

### 5.1 密钥池降级

- IMAGE 池无可用密钥 → 自动降级到 DEFAULT 池
- 记录降级日志便于监控

### 5.2 配置降级

- IMAGE_API_KEYS 未配置 → 所有请求使用 DEFAULT 池
- 保证系统始终可用

### 5.3 错误处理

- 密钥池切换失败不影响请求处理
- 优雅降级，保证服务稳定性

## 六、部署步骤

### 第一阶段：代码部署

- 部署包含新功能的代码
- 此时 IMAGE_API_KEYS 为空，所有请求仍使用默认池

### 第二阶段：配置密钥

```bash
# 配置图文专用密钥
wrangler secret put IMAGE_API_KEYS
```

- 系统自动识别并启用双池模式

### 第三阶段：监控验证

- 观察图文请求是否正确路由到 IMAGE 池
- 监控两个池的使用率和成功率

## 七、优势与风险

### 优势

- ✅ 图文接口独立配额，不影响普通请求
- ✅ 完全向后兼容，可平滑升级
- ✅ 灵活的降级策略，保证高可用
- ✅ 统一的密钥管理机制

### 潜在风险

- ⚠️ 需要维护两套密钥配置
- ⚠️ 增加了请求分析的开销（可忽略）
- ⚠️ KV 存储的 key 会增加（添加池类型前缀）

## 八、未来扩展

此方案可轻松扩展到更多场景：

- 添加 `AUDIO_API_KEYS` 支持音频处理
- 添加 `VIDEO_API_KEYS` 支持视频处理
- 添加 `PREMIUM_API_KEYS` 支持高优先级请求
- 支持基于用户等级的密钥池选择

## 九、新方案优势

### 数据结构对比

#### 旧方案（会产生冲突）

```
KV 存储结构:
key_info_{hash}              → DEFAULT 池数据
key_info_IMAGE_{hash}        → IMAGE 池数据
rotation_index               → DEFAULT 池索引
rotation_index_IMAGE         → IMAGE 池索引
```

#### 新方案（统一存储）

```
KV 存储结构:
key_unified_{hash}           → 所有池的数据 (JSON)
  {
    "DEFAULT": { ... },
    "IMAGE": { ... },
    "_migrated": true
  }
rotation_indices_unified     → 所有池的索引 (JSON)
  {
    "DEFAULT": 0,
    "IMAGE": 0
  }
```

### 关键优势

1. **完全向后兼容**

   - 自动检测并迁移旧数据格式
   - 不会丢失现有的密钥状态和统计信息
   - 迁移过程透明，用户无感知

2. **避免键冲突**

   - 同一个密钥在不同池中使用不会产生冲突
   - 每个密钥只有一个 KV 记录，包含所有池的信息
   - 减少 KV 存储的键数量

3. **无限扩展性**

   - 添加新池只需在 `keyPoolsConfig` 中配置
   - 无需修改核心逻辑代码
   - 支持任意数量的密钥池类型

4. **数据完整性**
   - 密钥在不同池中的使用记录独立管理
   - 支持同一密钥在多个池中复用
   - 保留迁移标记便于审计

## 十、实现清单

- [ ] 创建 RequestAnalyzer 类
- [ ] 扩展 KeyManager 支持多池
- [ ] 修改路由层添加池类型判断
- [ ] 更新 wrangler.toml 配置
- [ ] 添加密钥池统计接口
- [ ] 编写测试用例
- [ ] 更新部署文档
