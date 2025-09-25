export class KeyManager {
  constructor(env) {
    this.env = env;
    this.maxFailures = parseInt(env.MAX_FAILURES) || 3;
    this.keyRotationIndex = 0;

    // 时间衰减配置（使用分钟）
    this.decayConfig = {
      intervalMinutes: 15,      // 衰减间隔：每15分钟减少一次失败计数
      minWaitMinutes: 5,        // 最小等待时间：5分钟后才开始衰减
      maxResetMinutes: 60,      // 完全重置时间：1小时后完全清零
    };

    // 可扩展的密钥池配置
    this.keyPoolsConfig = {
      'DEFAULT': 'API_KEYS',
      'IMAGE': 'IMAGE_API_KEYS',
      // 未来可添加:
      // 'AUDIO': 'AUDIO_API_KEYS',
      // 'VIDEO': 'VIDEO_API_KEYS',
      // 'PREMIUM': 'PREMIUM_API_KEYS',
    };
  }

  /**
   * Parse API keys from environment variable
   */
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

    if (!apiKeysStr) {
      console.warn(`No ${envKey} found in environment`);
      return [];
    }

    // Split by comma and clean up
    return apiKeysStr
      .split(',')
      .map(key => key.trim())
      .filter(key => key.length > 0);
  }

  /**
   * Calculate decayed failure count based on time passed
   */
  calculateDecayedFailureCount(originalCount, lastFailureTime) {
    if (!lastFailureTime || originalCount === 0) {
      return 0;
    }

    const now = Date.now();
    const minutesPassed = (now - lastFailureTime) / (1000 * 60);

    // 1. 时间太短，不衰减
    if (minutesPassed < this.decayConfig.minWaitMinutes) {
      return originalCount;
    }

    // 2. 超过完全重置时间，直接归零
    if (minutesPassed >= this.decayConfig.maxResetMinutes) {
      console.log(`Key failure record expired (${minutesPassed.toFixed(1)} minutes), fully reset`);
      return 0;
    }

    // 3. 计算衰减量
    const decayAmount = Math.floor(minutesPassed / this.decayConfig.intervalMinutes);
    const adjustedCount = Math.max(0, originalCount - decayAmount);

    // 详细日志
    if (decayAmount > 0) {
      console.log(`Failure count decay: ${originalCount} -> ${adjustedCount} (after ${minutesPassed.toFixed(1)} minutes, decayed by ${decayAmount})`);
    }

    return adjustedCount;
  }

  /**
   * Calculate estimated recovery time in minutes
   */
  calculateRecoveryTime(currentFailureCount) {
    if (currentFailureCount === 0) return 0;
    if (currentFailureCount >= this.maxFailures) {
      // 需要衰减到低于阈值
      const neededDecay = currentFailureCount - this.maxFailures + 1;
      return neededDecay * this.decayConfig.intervalMinutes;
    }
    return 0; // 已经是有效状态
  }

  /**
   * Get key info from KV storage with time decay support
   */
  async getKeyInfo(apiKey, poolType = 'DEFAULT') {
    try {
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
          // 删除旧数据
          await this.env.GEMINI_API_KEYS.delete(oldKey);

          data = JSON.stringify(newFormat);
          console.log(`Migrated key data to unified format: ...${keyHash.slice(-8)}`);
        }
      }

      if (data) {
        const unified = JSON.parse(data);
        const parsed = unified[poolType] || this.getDefaultKeyInfo();

        // 应用时间衰减
        const effectiveFailureCount = this.calculateDecayedFailureCount(
          parsed.failureCount,
          parsed.lastFailureTime
        );

        // 如果衰减后失败次数变为0，可以清理失败时间
        if (effectiveFailureCount === 0 && parsed.failureCount > 0) {
          // 异步更新，清理失败记录
          this.cleanupRecoveredKey(apiKey, parsed, poolType).catch(console.error);
        }

        return {
          key: apiKey,
          poolType: poolType,
          originalFailureCount: parsed.failureCount,  // 保留原始值用于分析
          failureCount: effectiveFailureCount,         // 实际使用的值
          lastFailureTime: parsed.lastFailureTime,
          isValid: effectiveFailureCount < this.maxFailures,
          callCount: parsed.callCount || 0,
          successCount: parsed.successCount || 0,
          lastCallTime: parsed.lastCallTime,
          // 添加恢复预测
          minutesUntilRecovery: this.calculateRecoveryTime(effectiveFailureCount)
        };
      }

      // Default for new keys
      return this.getDefaultKeyInfo(apiKey, poolType);
    } catch (error) {
      console.error('Error getting key info:', error);
      // 错误时返回默认可用状态，避免阻塞服务
      return this.getDefaultKeyInfo(apiKey, poolType);
    }
  }

  /**
   * Get default key info
   */
  getDefaultKeyInfo(apiKey = '', poolType = 'DEFAULT') {
    return {
      key: apiKey,
      poolType: poolType,
      failureCount: 0,
      isValid: true,
      callCount: 0,
      successCount: 0,
      lastCallTime: undefined,
      minutesUntilRecovery: 0
    };
  }

  /**
   * Update key info in KV storage
   */
  async updateKeyInfo(keyInfo) {
    try {
      const keyHash = await this.hashKey(keyInfo.key);
      const newKey = `key_unified_${keyHash}`;

      // 获取现有数据
      const existing = await this.env.GEMINI_API_KEYS.get(newKey);
      const unified = existing ? JSON.parse(existing) : {};

      // 更新特定池的数据
      unified[keyInfo.poolType || 'DEFAULT'] = {
        failureCount: keyInfo.failureCount,
        lastFailureTime: keyInfo.lastFailureTime,
        callCount: keyInfo.callCount || 0,
        successCount: keyInfo.successCount || 0,
        lastCallTime: keyInfo.lastCallTime,
        updatedAt: Date.now(),
      };

      await this.env.GEMINI_API_KEYS.put(newKey, JSON.stringify(unified));
    } catch (error) {
      console.error('Error updating key info:', error);
    }
  }

  /**
   * Hash API key for storage (to avoid storing raw keys)
   */
  async hashKey(apiKey) {
    const encoder = new TextEncoder();
    const data = encoder.encode(apiKey);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Clean up recovered key records
   */
  async cleanupRecoveredKey(apiKey, oldData, poolType = 'DEFAULT') {
    const keyHash = await this.hashKey(apiKey);
    const newKey = `key_unified_${keyHash}`;

    // 获取现有数据
    const existing = await this.env.GEMINI_API_KEYS.get(newKey);
    const unified = existing ? JSON.parse(existing) : {};

    // 更新特定池的数据
    unified[poolType] = {
      ...oldData,
      failureCount: 0,
      lastFailureTime: undefined,
      // 保留统计数据
      callCount: oldData.callCount || 0,
      successCount: oldData.successCount || 0,
      lastCallTime: oldData.lastCallTime,
      updatedAt: Date.now()
    };

    await this.env.GEMINI_API_KEYS.put(newKey, JSON.stringify(unified));

    const shortHash = keyHash.slice(-8);
    console.log(`Key ...${shortHash} fully recovered in ${poolType} pool, failure record cleared`);
  }

  /**
   * Get all available API keys with their status
   */
  async getAllKeyInfos(poolType = 'DEFAULT') {
    const apiKeys = this.parseApiKeys(poolType);
    const keyInfos = [];

    for (const apiKey of apiKeys) {
      const keyInfo = await this.getKeyInfo(apiKey, poolType);
      keyInfos.push(keyInfo);
    }

    return keyInfos;
  }

  /**
   * Get valid API keys only
   */
  async getValidKeys(poolType = 'DEFAULT') {
    const keyInfos = await this.getAllKeyInfos(poolType);
    return keyInfos.filter(info => info.isValid).map(info => info.key);
  }

  /**
   * Record API call for statistics tracking
   */
  async recordApiCall(apiKey, isSuccess = true, poolType = 'DEFAULT') {
    try {
      const keyInfo = await this.getKeyInfo(apiKey, poolType);

      // Update call statistics
      keyInfo.callCount = (keyInfo.callCount || 0) + 1;
      if (isSuccess) {
        keyInfo.successCount = (keyInfo.successCount || 0) + 1;
      }
      keyInfo.lastCallTime = Date.now();

      // Save to KV storage
      await this.updateKeyInfo(keyInfo);

      const successRate =
        keyInfo.callCount > 0
          ? Math.round((keyInfo.successCount / keyInfo.callCount) * 100)
          : 0;
      console.log(
        `API call recorded for ${apiKey} - Total: ${keyInfo.callCount}, Success: ${keyInfo.successCount}, Rate: ${successRate}%`
      );

      return keyInfo;
    } catch (error) {
      console.error('Error recording API call:', error);
    }
  }

  /**
   * Get next working API key using round-robin
   */
  async getNextWorkingKey(poolType = 'DEFAULT') {
    const poolName = poolType === 'IMAGE' ? 'IMAGE' : 'DEFAULT';
    console.log(`Getting next key from ${poolName} pool`);

    const validKeys = await this.getValidKeys(poolType);

    if (validKeys.length === 0 && poolType === 'IMAGE') {
      // 图文池无可用密钥时降级到默认池
      console.log('IMAGE pool exhausted, falling back to DEFAULT pool');
      return this.getNextWorkingKey('DEFAULT');
    }

    if (validKeys.length === 0) {
      console.error(`No valid API keys available in ${poolName} pool`);
      return null;
    }

    // 从 KV 获取当前索引
    let rotationIndex = await this.getRotationIndex(poolType);

    // 选择密钥
    const selectedKey = validKeys[rotationIndex % validKeys.length];

    // 更新并保存索引
    const nextIndex = (rotationIndex + 1) % validKeys.length;
    await this.updateRotationIndex(poolType, nextIndex);

    // 改进的日志输出
    const keyHash = await this.hashKey(selectedKey);
    console.log(
      `Selected API key from ${poolName} pool [${rotationIndex + 1}/${validKeys.length}]: ...${keyHash.slice(-8)}`
    );

    return selectedKey;
  }

  /**
   * Get rotation index for a specific pool
   */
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

  /**
   * Update rotation index for a specific pool
   */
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

  /**
   * Get random valid API key
   */
  async getRandomValidKey() {
    const validKeys = await this.getValidKeys();

    if (validKeys.length === 0) {
      console.error('No valid API keys available');
      return null;
    }

    const randomIndex = Math.floor(Math.random() * validKeys.length);
    const selectedKey = validKeys[randomIndex];

    console.log(`Selected random API key: ${selectedKey}`);
    return selectedKey;
  }

  /**
   * Handle API failure with time decay support
   */
  async handleApiFailure(failedKey, poolType = 'DEFAULT') {
    const shortKey = failedKey.slice(-8);
    console.log(`Handling API failure for key: ...${shortKey} in ${poolType} pool`);

    // Record this as a failed API call
    await this.recordApiCall(failedKey, false, poolType);

    // 获取当前状态（已应用衰减）
    const keyInfo = await this.getKeyInfo(failedKey, poolType);

    // 基于衰减后的值增加失败次数
    const newFailureCount = keyInfo.failureCount + 1;

    // 更新密钥信息
    const updateData = {
      ...keyInfo,
      failureCount: newFailureCount,
      lastFailureTime: Date.now()
    };

    await this.updateKeyInfo(updateData);

    // 优化的日志输出
    if (newFailureCount >= this.maxFailures) {
      const recoveryMinutes = this.calculateRecoveryTime(newFailureCount);
      console.warn(
        `Key ...${shortKey} temporarily disabled (${newFailureCount} failures), ` +
        `will auto-recover in ${recoveryMinutes} minutes`
      );
    } else {
      console.log(
        `Key ...${shortKey} failed ${newFailureCount} times, ` +
        `${this.maxFailures - newFailureCount} attempts remaining`
      );
    }

    // Get next working key from the same pool
    return await this.getNextWorkingKey(poolType);
  }

  /**
   * Reset failure count for a specific key
   */
  async resetKeyFailureCount(apiKey, poolType = 'DEFAULT') {
    try {
      const keyInfo = await this.getKeyInfo(apiKey, poolType);
      keyInfo.failureCount = 0;
      keyInfo.lastFailureTime = undefined;
      keyInfo.isValid = true;

      await this.updateKeyInfo(keyInfo);

      console.log(`Reset failure count for key in ${poolType} pool: ${apiKey}`);
      return true;
    } catch (error) {
      console.error('Error resetting key failure count:', error);
      return false;
    }
  }

  /**
   * Reset failure counts for all keys
   */
  async resetAllFailureCounts(poolType = 'DEFAULT') {
    try {
      const apiKeys = this.parseApiKeys(poolType);

      for (const apiKey of apiKeys) {
        await this.resetKeyFailureCount(apiKey, poolType);
      }

      console.log(`Reset failure counts for all keys in ${poolType} pool`);
    } catch (error) {
      console.error('Error resetting all failure counts:', error);
    }
  }

  /**
   * Get keys categorized by status
   */
  async getKeysByStatus(poolType = 'DEFAULT') {
    const keyInfos = await this.getAllKeyInfos(poolType);
    const validKeys = {};
    const invalidKeys = {};

    for (const keyInfo of keyInfos) {
      const keyId = keyInfo.key;
      if (keyInfo.isValid) {
        validKeys[keyId] = keyInfo;
      } else {
        invalidKeys[keyId] = keyInfo;
      }
    }

    return { validKeys, invalidKeys };
  }

  /**
   * Verify a specific API key by making a test request
   */
  async verifyKey(apiKey) {
    try {
      // Import GeminiApiClient here to avoid circular dependency
      const { GeminiApiClient } = await import('./api-client.js');
      const apiClient = new GeminiApiClient(this.env);

      // Make a simple test request
      const testRequest = {
        contents: [
          {
            role: 'user',
            parts: [{ text: 'hi' }],
          },
        ],
        generationConfig: {
          temperature: 0.7,
          topP: 1.0,
          maxOutputTokens: 10,
        },
      };

      await apiClient.generateContent(testRequest, this.env.TEST_MODEL, apiKey);

      // If successful, reset failure count (in DEFAULT pool for testing)
      await this.resetKeyFailureCount(apiKey, 'DEFAULT');

      return { isValid: true };
    } catch (error) {
      const keyHash = await this.hashKey(apiKey);
      console.error(`Key verification failed for ...${keyHash.slice(-8)}:`, error);

      // Increment failure count (in DEFAULT pool for testing)
      const keyInfo = await this.getKeyInfo(apiKey, 'DEFAULT');
      keyInfo.failureCount += 1;
      keyInfo.lastFailureTime = Date.now();
      keyInfo.isValid = keyInfo.failureCount < this.maxFailures;
      keyInfo.poolType = 'DEFAULT';

      await this.updateKeyInfo(keyInfo);

      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      return { isValid: false, error: errorMessage };
    }
  }

  /**
   * Get statistics about key usage
   */
  async getKeyStatistics(poolType = 'DEFAULT') {
    const keyInfos = await this.getAllKeyInfos(poolType);

    const totalKeys = keyInfos.length;
    const validKeys = keyInfos.filter(info => info.isValid).length;
    const invalidKeys = totalKeys - validKeys;
    const averageFailureCount =
      keyInfos.length > 0
        ? keyInfos.reduce((sum, info) => sum + info.failureCount, 0) /
          keyInfos.length
        : 0;

    // Calculate call statistics
    const totalCalls = keyInfos.reduce(
      (sum, info) => sum + (info.callCount || 0),
      0
    );
    const totalSuccessCalls = keyInfos.reduce(
      (sum, info) => sum + (info.successCount || 0),
      0
    );
    const overallSuccessRate =
      totalCalls > 0 ? Math.round((totalSuccessCalls / totalCalls) * 100) : 0;

    return {
      totalKeys,
      validKeys,
      invalidKeys,
      averageFailureCount: Math.round(averageFailureCount * 100) / 100,
      totalCalls,
      totalSuccessCalls,
      overallSuccessRate,
    };
  }
}
