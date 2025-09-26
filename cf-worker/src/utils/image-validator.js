/**
 * ImageGenerationValidator - 验证 Gemini API 响应中的图片生成内容
 */
export class ImageGenerationValidator {
  constructor(env = {}) {
    // 支持的图片 MIME 类型
    this.supportedImageTypes = [
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/webp',
    ];

    // 最小有效图片数据长度（base64）
    this.minImageDataLength = 100;

    // 最大合理图片数据长度（base64，约10MB）
    this.maxImageDataLength = (10 * 1024 * 1024 * 4) / 3;

    // 阶梯式重试延迟配置
    this.retryDelayConfig = {
      // 基础延迟时间（毫秒）
      baseDelayMs: parseInt(env.IMAGE_RETRY_BASE_DELAY_MS) || 2000,
      // 最大延迟时间（毫秒）
      maxDelayMs: parseInt(env.IMAGE_RETRY_MAX_DELAY_MS) || 15000,
      // 切换密钥延迟（毫秒）
      keySwitchDelayMs: parseInt(env.IMAGE_KEY_SWITCH_DELAY_MS) || 3000,
      // 延迟倍率
      delayMultiplier: parseFloat(env.IMAGE_RETRY_DELAY_MULTIPLIER) || 2.5,
      // 是否启用随机抖动
      enableJitter: env.IMAGE_RETRY_ENABLE_JITTER !== 'false',
    };
  }

  /**
   * 检查响应是否包含有效的图片内容
   * @param {Object} response - Gemini API 响应
   * @param {string} modelName - 使用的模型名称
   * @returns {Object} 验证结果 { hasValidImage: boolean, details: Object }
   */
  validateImageGeneration(response, modelName) {
    const result = {
      hasValidImage: false,
      imageCount: 0,
      validImageCount: 0,
      details: {
        foundInlineData: 0,
        validMimeTypes: 0,
        validDataLength: 0,
        issues: [],
      },
    };

    try {
      // 检查响应格式
      if (
        !response ||
        !response.candidates ||
        !Array.isArray(response.candidates)
      ) {
        result.details.issues.push(
          'Invalid response format: missing candidates array'
        );
        return result;
      }

      // 遍历所有候选响应
      for (let i = 0; i < response.candidates.length; i++) {
        const candidate = response.candidates[i];

        if (
          !candidate.content ||
          !candidate.content.parts ||
          !Array.isArray(candidate.content.parts)
        ) {
          continue;
        }

        // 检查每个部分
        for (let j = 0; j < candidate.content.parts.length; j++) {
          const part = candidate.content.parts[j];

          if (part.inlineData) {
            result.details.foundInlineData++;
            result.imageCount++;

            const validation = this.validateInlineData(part.inlineData);

            if (validation.isValid) {
              result.validImageCount++;
            } else {
              result.details.issues.push(
                `Image ${result.imageCount}: ${validation.reason}`
              );
            }

            if (validation.hasValidMimeType) result.details.validMimeTypes++;
            if (validation.hasValidDataLength) result.details.validDataLength++;
          }
        }
      }

      // 判断是否有有效图片
      result.hasValidImage = result.validImageCount > 0;

      console.log(
        `[ImageValidator] Model: ${modelName}, Found: ${result.imageCount} images, Valid: ${result.validImageCount}`
      );

      if (result.details.issues.length > 0) {
        console.log(`[ImageValidator] Issues found:`, result.details.issues);
      }
    } catch (error) {
      result.details.issues.push(`Validation error: ${error.message}`);
      console.error('[ImageValidator] Validation failed:', error);
    }

    return result;
  }

  /**
   * 验证单个 inlineData 对象
   * @param {Object} inlineData - 包含 mimeType 和 data 的对象
   * @returns {Object} 验证结果
   */
  validateInlineData(inlineData) {
    const result = {
      isValid: false,
      hasValidMimeType: false,
      hasValidDataLength: false,
      reason: '',
    };

    // 检查基本格式
    if (!inlineData || typeof inlineData !== 'object') {
      result.reason = 'Missing or invalid inlineData object';
      return result;
    }

    if (!inlineData.mimeType || !inlineData.data) {
      result.reason = 'Missing mimeType or data field';
      return result;
    }

    // 检查 MIME 类型
    if (!this.supportedImageTypes.includes(inlineData.mimeType)) {
      result.reason = `Unsupported MIME type: ${inlineData.mimeType}`;
      return result;
    }
    result.hasValidMimeType = true;

    // 检查数据长度
    const dataLength = inlineData.data.length;
    if (dataLength < this.minImageDataLength) {
      result.reason = `Image data too short: ${dataLength} bytes`;
      return result;
    }

    if (dataLength > this.maxImageDataLength) {
      result.reason = `Image data too large: ${dataLength} bytes`;
      return result;
    }
    result.hasValidDataLength = true;

    // 检查 base64 格式
    if (!this.isValidBase64(inlineData.data)) {
      result.reason = 'Invalid base64 data format';
      return result;
    }

    // 检查图片文件头
    if (!this.hasValidImageHeader(inlineData.data, inlineData.mimeType)) {
      result.reason = 'Invalid image file header';
      return result;
    }

    result.isValid = true;
    return result;
  }

  /**
   * 检查是否为有效的 base64 字符串
   * @param {string} str - 待检查的字符串
   * @returns {boolean} 是否为有效 base64
   */
  isValidBase64(str) {
    try {
      // Base64 正则表达式
      const base64Regex = /^[A-Za-z0-9+/]*={0,2}$/;

      if (!base64Regex.test(str)) {
        return false;
      }

      // 尝试解码前几个字节
      const sample = str.substring(0, Math.min(100, str.length));
      atob(sample);
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * 检查图片文件头是否匹配 MIME 类型
   * @param {string} base64Data - base64 编码的图片数据
   * @param {string} mimeType - 声明的 MIME 类型
   * @returns {boolean} 文件头是否匹配
   */
  hasValidImageHeader(base64Data, mimeType) {
    try {
      // 解码前几个字节来检查文件头
      const binaryString = atob(base64Data.substring(0, 20));
      const bytes = [];
      for (let i = 0; i < Math.min(8, binaryString.length); i++) {
        bytes.push(binaryString.charCodeAt(i));
      }

      // 检查不同图片格式的文件头
      switch (mimeType) {
        case 'image/jpeg':
          return bytes[0] === 0xff && bytes[1] === 0xd8;

        case 'image/png':
          return (
            bytes[0] === 0x89 &&
            bytes[1] === 0x50 &&
            bytes[2] === 0x4e &&
            bytes[3] === 0x47
          );

        case 'image/gif':
          return (
            bytes[0] === 0x47 &&
            bytes[1] === 0x49 &&
            bytes[2] === 0x46 &&
            bytes[3] === 0x38
          );

        case 'image/webp':
          return (
            bytes[0] === 0x52 &&
            bytes[1] === 0x49 &&
            bytes[2] === 0x46 &&
            bytes[3] === 0x46 &&
            bytes[8] === 0x57 &&
            bytes[9] === 0x45
          );

        default:
          return true; // 未知类型，跳过文件头检查
      }
    } catch (error) {
      console.warn('[ImageValidator] Failed to validate image header:', error);
      return true; // 解码失败时跳过检查
    }
  }

  /**
   * 检查模型是否应该生成图片
   * @param {string} modelName - 模型名称
   * @param {Object} requestPayload - 请求载荷
   * @returns {boolean} 是否期望生成图片
   */
  shouldGenerateImage(modelName, requestPayload) {
    // 基于模型名称判断
    if (modelName && modelName.includes('imagen')) {
      return true;
    }

    // 基于请求内容判断
    if (requestPayload && requestPayload.contents) {
      const requestText = this.extractTextFromContents(requestPayload.contents);

      // 检查是否包含图片生成相关的关键词
      const imageKeywords = [
        '生成图片',
        '创建图片',
        '画一张',
        '绘制',
        'generate image',
        'create image',
        'draw',
        'paint',
        'sketch',
        'illustration',
        'picture',
      ];

      return imageKeywords.some(keyword =>
        requestText.toLowerCase().includes(keyword.toLowerCase())
      );
    }

    return false;
  }

  /**
   * 从请求内容中提取文本
   * @param {Array} contents - 请求内容数组
   * @returns {string} 提取的文本
   */
  extractTextFromContents(contents) {
    let text = '';

    for (const content of contents) {
      if (content.parts && Array.isArray(content.parts)) {
        for (const part of content.parts) {
          if (part.text) {
            text += part.text + ' ';
          }
        }
      }
    }

    return text.trim();
  }


  /**
   * 计算图片生成重试延迟时间
   * @param {number} attemptNumber - 重试次数（从1开始）
   * @param {string} failureType - 失败类型
   * @param {string} retryType - 重试类型 ('same_key' | 'key_switch')
   * @returns {number} 延迟时间（毫秒）
   */
  calculateRetryDelay(attemptNumber, failureType = 'UNKNOWN', retryType = 'same_key') {
    const config = this.retryDelayConfig;
    let baseDelay;

    // 根据重试类型确定基础延迟
    if (retryType === 'key_switch') {
      baseDelay = config.keySwitchDelayMs;
    } else {
      baseDelay = config.baseDelayMs;
    }

    // 根据失败类型调整延迟
    let typeMultiplier = 1.0;
    switch (failureType) {
      case 'NO_IMAGE_GENERATED':
        typeMultiplier = 1.0; // 标准延迟，可能需要更强的提示词
        break;
      case 'INVALID_IMAGE_DATA':
        typeMultiplier = 0.7; // 较短延迟，可能是临时网络问题
        break;
      default:
        typeMultiplier = 1.0;
    }

    // 计算阶梯式延迟
    const exponentialDelay = baseDelay * Math.pow(config.delayMultiplier, attemptNumber - 1) * typeMultiplier;

    // 应用最大延迟限制
    let finalDelay = Math.min(exponentialDelay, config.maxDelayMs);

    // 添加随机抖动避免雷群效应
    if (config.enableJitter) {
      const jitterRange = finalDelay * 0.2; // 20% 的抖动范围
      const jitter = (Math.random() - 0.5) * 2 * jitterRange;
      finalDelay = Math.max(500, finalDelay + jitter); // 最小500ms
    }

    return Math.round(finalDelay);
  }


  /**
   * 异步延迟函数
   * @param {number} ms - 延迟时间（毫秒）
   * @returns {Promise<void>}
   */
  async delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

}
