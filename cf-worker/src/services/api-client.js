import { MediaStorageService } from './media-storage.js';
import { ImageGenerationValidator } from '../utils/image-validator.js';
import { RequestAnalyzer } from '../utils/request-analyzer.js';

export class GeminiApiClient {
  constructor(env) {
    this.baseUrl =
      env.BASE_URL || 'https://generativelanguage.googleapis.com/v1beta';
    this.timeout = parseInt(env.TIMEOUT) || 120000;
    this.mediaStorage = new MediaStorageService(env);
    this.imageValidator = new ImageGenerationValidator(env);
    this.requestAnalyzer = new RequestAnalyzer(env);

    // 重试配置
    this.retryAttempts = parseInt(env.RETRY_ATTEMPTS) || 3;
    this.retryDelayMs = parseInt(env.RETRY_DELAY_MS) || 1000;
    this.enableJitter = env.ENABLE_RETRY_JITTER === 'true';

    // 图片生成相关配置
    this.enableImageValidation = env.ENABLE_IMAGE_VALIDATION !== 'false';
    this.imageRetryAttempts = parseInt(env.IMAGE_RETRY_ATTEMPTS) || 2;
  }

  /**
   * Get unified display ID for API key (for consistent logging)
   * Returns format: "...{hash后8位}"
   */
  async getKeyDisplayId(apiKey) {
    const encoder = new TextEncoder();
    const data = encoder.encode(apiKey);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const keyHash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    return `...${keyHash.slice(-8)}`;
  }

  /**
   * Sleep for the specified number of milliseconds
   */
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Calculate retry delay with exponential backoff and optional jitter
   */
  calculateRetryDelay(attempt, baseDelay) {
    const exponentialDelay = baseDelay * Math.pow(2, attempt - 1);
    const jitter = this.enableJitter ? Math.random() * 1000 : 0; // 0-1秒随机抖动
    return Math.min(exponentialDelay + jitter, 10000); // 最大10秒
  }

  /**
   * Check if an error is retryable (network/server errors)
   */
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

  /**
   * Check if error requires switching API key (auth/quota errors)
   */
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

  /**
   * 检查是否为图片生成失败错误
   * @param {Error} error - 错误对象
   * @returns {boolean} 是否为图片生成失败错误
   */
  isImageGenerationFailure(error) {
    if (!error || !error.message) return false;

    return error.message.includes('IMAGE_GENERATION_FAILED') ||
           error.message.includes('NO_IMAGE_GENERATED') ||
           error.message.includes('INVALID_IMAGE_DATA');
  }

  /**
   * 验证响应是否包含预期的图片内容
   * @param {Object} response - API 响应
   * @param {string} model - 模型名称
   * @param {Object} requestPayload - 原始请求载荷
   * @param {string} apiKey - 使用的 API 密钥（未使用但保持接口兼容）
   * @returns {Promise<Object>} 验证后的响应
   */
  async validateImageGenerationResponse(response, model, requestPayload, apiKey = null) {
    if (!this.enableImageValidation) {
      return response;
    }

    // 检查是否应该生成图片
    const shouldGenerateImage = this.requestAnalyzer.isImageModel(model) ||
                               this.imageValidator.shouldGenerateImage(model, requestPayload);

    if (!shouldGenerateImage) {
      // 不需要验证图片生成
      return response;
    }

    // 执行验证
    const validationResult = this.imageValidator.validateImageGeneration(response, model);

    // 如果没有生成有效图片，抛出错误触发重试机制
    if (!validationResult.hasValidImage) {
      const failureType = validationResult.imageCount === 0 ? 'NO_IMAGE_GENERATED' : 'INVALID_IMAGE_DATA';
      const errorMessage = `Expected image generation but received ${validationResult.validImageCount}/${validationResult.imageCount} valid images`;

      // 创建包含失败类型的错误对象
      const error = new Error(`IMAGE_GENERATION_FAILED:${failureType}:${errorMessage}`);
      error.failureType = failureType;
      error.validationResult = validationResult;

      // 抛出特殊错误以触发重试机制
      throw error;
    }

    return response;
  }

  /**
   * 从图片生成错误中提取失败类型
   * @param {Error} error - 错误对象
   * @returns {string} 失败类型
   */
  extractImageFailureType(error) {
    if (error.failureType) {
      return error.failureType;
    }

    if (error.message && error.message.includes('IMAGE_GENERATION_FAILED:')) {
      const parts = error.message.split(':');
      return parts[1] || 'UNKNOWN';
    }

    return 'UNKNOWN';
  }

  /**
   * Retry wrapper for API operations
   */
  async withRetry(operation, options = {}) {
    const { maxAttempts = this.retryAttempts, baseDelay = this.retryDelayMs } = options;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await operation();
      } catch (error) {
        // 不可重试或已达最大重试次数，直接抛出错误
        if (!this.isRetryableError(error) || attempt === maxAttempts) {
          throw error;
        }

        const delay = this.calculateRetryDelay(attempt, baseDelay);
        console.log(`Retry ${attempt}/${maxAttempts} after ${delay}ms: ${error.message}`);
        await this.sleep(delay);
      }
    }
  }

  /**
   * Get the real model name by removing suffixes
   */
  getRealModel(model) {
    if (model.endsWith('-search')) {
      model = model.slice(0, -7);
    }
    if (model.endsWith('-image')) {
      model = model.slice(0, -6);
    }
    if (model.endsWith('-non-thinking')) {
      model = model.slice(0, -13);
    }
    return model;
  }

  /**
   * Build request payload for Gemini API
   */
  buildPayload(request, model) {
    const payload = {
      contents: request.contents || [],
      generationConfig: request.generationConfig || {},
    };

    // Add system instruction if provided
    if (request.systemInstruction) {
      payload.systemInstruction = request.systemInstruction;
    }

    // Add safety settings if provided
    if (request.safetySettings) {
      payload.safetySettings = request.safetySettings;
    }

    // Add tools if provided (simplified for now)
    if (
      request.tools &&
      Array.isArray(request.tools) &&
      request.tools.length > 0
    ) {
      payload.tools = request.tools;
    }

    return payload;
  }

  /**
   * Make HTTP request with error handling
   */
  async makeRequest(url, options) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeout);

      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`API request failed: ${response.status} - ${errorText}`);
        throw new Error(`API_ERROR:${response.status}:${errorText}`);
      }

      return await response.json();
    } catch (error) {
      if (error instanceof Error) {
        if (error.name === 'AbortError') {
          throw new Error('API_ERROR:408:Request timeout');
        }
        if (error.message.startsWith('API_ERROR:')) {
          throw error;
        }
      }
      throw new Error(
        `API_ERROR:500:${
          error instanceof Error ? error.message : 'Unknown error'
        }`
      );
    }
  }

  /**
   * Get available models from Gemini API
   */
  async getModels(apiKey) {
    const url = `${this.baseUrl}/models?key=${apiKey}&pageSize=1000`;

    const keyDisplayId = await this.getKeyDisplayId(apiKey);
    console.log(`Fetching models from: ${url.replace(apiKey, keyDisplayId)}`);

    return await this.withRetry(async () => {
      return await this.makeRequest(url, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });
    });
  }

  /**
   * Generate content using Gemini API (non-streaming)
   */
  async generateContent(request, model, apiKey) {
    const realModel = this.getRealModel(model);
    const payload = this.buildPayload(request, model);
    const url = `${this.baseUrl}/models/${realModel}:generateContent?key=${apiKey}`;

    console.log(`Generating content with model: ${realModel}`);
    console.log(`Request payload:`, JSON.stringify(payload, null, 2));

    const response = await this.withRetry(async () => {
      return await this.makeRequest(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    });

    // 验证图片生成（如果需要）
    const validatedResponse = await this.validateImageGenerationResponse(
      response,
      model,
      payload,
      apiKey
    );

    // 处理响应中的媒体内容
    const processedResponse = await this.mediaStorage.processMediaInResponse(
      validatedResponse
    );
    console.log(
      `Response received:`,
      JSON.stringify(processedResponse, null, 2)
    );
    return processedResponse;
  }

  /**
   * Stream generate content using Gemini API
   */
  async streamGenerateContent(request, model, apiKey, writer) {
    const realModel = this.getRealModel(model);
    const payload = this.buildPayload(request, model);
    const url = `${this.baseUrl}/models/${realModel}:streamGenerateContent?alt=sse&key=${apiKey}`;

    console.log(`Streaming content generation with model: ${realModel} (pure passthrough mode)`);
    console.log(`Request payload:`, JSON.stringify(payload, null, 2));

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeout);

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        console.error(
          `Streaming API request failed: ${response.status} - ${errorText}`
        );
        throw new Error(`API_ERROR:${response.status}:${errorText}`);
      }

      if (!response.body) {
        throw new Error('API_ERROR:500:No response body received');
      }

      const reader = response.body.getReader();

      try {
        console.log('Starting pure passthrough streaming');
        let chunkCount = 0;

        while (true) {
          const { done, value } = await reader.read();

          if (done) {
            console.log(`Streaming completed - pure passthrough mode (${chunkCount} chunks processed)`);
            break;
          }

          chunkCount++;

          // 可选的调试日志：仅记录前几个块或在开发环境启用
          if (chunkCount <= 3) {
            try {
              const chunk = new TextDecoder().decode(value);
              console.log(`Streaming response chunk ${chunkCount}:`, chunk.substring(0, 200) + (chunk.length > 200 ? '...' : ''));
            } catch (e) {
              console.log(`Streaming response chunk ${chunkCount}: [Binary data, ${value.length} bytes]`);
            }
          }

          // 纯透传：直接转发原始数据，保持完美的实时流式传输
          await writer.write(value);
        }
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      console.error('Error in stream generation:', error);

      if (error instanceof Error) {
        if (error.name === 'AbortError') {
          throw new Error('API_ERROR:408:Stream timeout');
        }
        if (error.message.startsWith('API_ERROR:') ||
            error.message.startsWith('IMAGE_GENERATION_FAILED:')) {
          throw error;
        }
      }
      throw new Error(
        `API_ERROR:500:${
          error instanceof Error ? error.message : 'Unknown streaming error'
        }`
      );
    }
  }




}
