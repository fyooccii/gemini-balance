import { GeminiApiClient } from '../services/api-client.js';
import { KeyManager } from '../services/key-manager.js';
import { RequestAnalyzer } from '../utils/request-analyzer.js';
import { createStreamingResponse } from '../handlers/streaming.js';

/**
 * Extract model name from path parameters
 */
function getModelName(request) {
  const pathParams = request.pathParams;
  return pathParams && pathParams[0] ? pathParams[0] : '';
}

/**
 * Parse and validate request body
 */
async function parseRequestBody(request) {
  try {
    const body = await request.json();
    return body;
  } catch (error) {
    throw new Error('Invalid JSON in request body');
  }
}

/**
 * Handle API request with retry logic (both same-key retries and key-switching)
 */
async function handleWithRetry(requestBody, modelName, poolType, env, isStreaming = false, writer = null) {
  const keyManager = new KeyManager(env);
  const apiClient = new GeminiApiClient(env);

  const maxKeyAttempts = parseInt(env.KEY_SWITCH_ATTEMPTS) || 2;
  const maxImageRetries = parseInt(env.IMAGE_RETRY_ATTEMPTS) || 2;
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
      throw new Error(`No valid API keys available in ${poolType} pool after ${keyAttempt + 1} attempts`);
    }

    usedKeys.push(apiKey);

    try {
      // 在同一密钥下进行重试
      let result;
      if (isStreaming) {
        result = await handleStreamingImageGenerationWithRetry(
          requestBody,
          modelName,
          apiKey,
          apiClient,
          writer,
          maxImageRetries
        );
      } else {
        result = await handleImageGenerationWithRetry(
          requestBody,
          modelName,
          apiKey,
          apiClient,
          maxImageRetries
        );
      }

      // 成功时记录成功调用
      await keyManager.recordApiCall(apiKey, true, poolType);
      return result;

    } catch (error) {
      const keyHash = await keyManager.hashKey(apiKey);
      console.log(`Key ...${keyHash.slice(-8)} failed:`, error.message);

      // 记录失败调用
      await keyManager.recordApiCall(apiKey, false, poolType);

      // 检查是否应该切换密钥
      if (apiClient.shouldSwitchKey(error)) {
        await keyManager.handleApiFailure(apiKey, poolType);
        console.log(`Switching to next key (${keyAttempt + 2}/${maxKeyAttempts})`);
        continue; // 尝试下一个密钥
      }

      // 图片生成失败时，也尝试下一个密钥（带延迟）
      if (apiClient.isImageGenerationFailure(error) && keyAttempt < maxKeyAttempts - 1) {
        const failureType = apiClient.extractImageFailureType(error);
        const nextKeyAttempt = keyAttempt + 2;

        console.log(`Image generation failed (${failureType}), switching to next key (${nextKeyAttempt}/${maxKeyAttempts})`);

        // 为密钥切换添加延迟
        const delayMs = apiClient.imageValidator.calculateRetryDelay(nextKeyAttempt, failureType, 'key_switch');
        console.log(`Waiting ${(delayMs/1000).toFixed(1)}s before key switch...`);
        await apiClient.imageValidator.delay(delayMs);

        continue;
      }

      // 不可重试错误，直接抛出
      throw error;
    }
  }

  throw new Error(`All ${maxKeyAttempts} keys failed after retries in ${poolType} pool`);
}

/**
 * 处理图片生成的专用重试逻辑（带阶梯式延迟）
 */
async function handleImageGenerationWithRetry(requestBody, modelName, apiKey, apiClient, maxImageRetries) {
  let enhancedPayload = JSON.parse(JSON.stringify(requestBody));
  const imageValidator = apiClient.imageValidator;

  for (let imageAttempt = 0; imageAttempt < maxImageRetries; imageAttempt++) {
    try {
      // 根据重试次数调整请求参数
      if (imageAttempt > 0) {
        enhancedPayload = enhanceRequestForImageGeneration(enhancedPayload, imageAttempt);
        console.log(`Image retry ${imageAttempt + 1}/${maxImageRetries} with enhanced prompt`);
      }

      const result = await apiClient.withRetry(async () => {
        return await apiClient.generateContent(enhancedPayload, modelName, apiKey);
      });

      // 如果成功，返回结果
      if (imageAttempt > 0) {
        console.log(`Image generation succeeded after ${imageAttempt + 1} attempts`);
      }
      return result;

    } catch (error) {
      // 如果是图片生成失败且还有重试机会，进行延迟重试
      if (apiClient.isImageGenerationFailure(error) && imageAttempt < maxImageRetries - 1) {
        const failureType = apiClient.extractImageFailureType(error);
        const nextAttempt = imageAttempt + 2;

        console.log(`Image generation failed (${failureType}), retrying in ${((imageValidator.calculateRetryDelay(nextAttempt, failureType, 'same_key'))/1000).toFixed(1)}s...`);

        // 计算延迟时间
        const delayMs = imageValidator.calculateRetryDelay(nextAttempt, failureType, 'same_key');

        // 执行延迟
        await imageValidator.delay(delayMs);

        continue;
      }

      // 其他错误或已达到最大重试次数，抛出错误
      throw error;
    }
  }
}

/**
 * 为图片生成增强请求参数
 */
function enhanceRequestForImageGeneration(payload, attemptNumber) {
  const enhanced = JSON.parse(JSON.stringify(payload));

  // 增强提示词以明确要求生成图片
  if (enhanced.contents && enhanced.contents.length > 0) {
    const firstContent = enhanced.contents[0];

    if (firstContent.parts && firstContent.parts.length > 0) {
      const firstPart = firstContent.parts[0];

      if (firstPart.text) {
        // 根据尝试次数添加不同的增强策略
        switch (attemptNumber) {
          case 1:
            // 第一次重试：明确要求生成图片
            firstPart.text += "\n\nPlease make sure to generate and return an actual image. This is very important.";
            break;
          case 2:
            // 第二次重试：更强烈的要求
            firstPart.text += "\n\n[IMPORTANT] You MUST generate a visual image. Please create and return an image file, not just text description.";
            break;
          default:
            // 更多重试：最强烈的要求
            firstPart.text += "\n\n[CRITICAL] Generate actual image content. Return image data, not text. This request requires visual output.";
            break;
        }
      }
    }
  }

  // 调整生成配置以提高图片生成成功率
  if (!enhanced.generationConfig) {
    enhanced.generationConfig = {};
  }

  // 可能的配置调整（根据实际 API 支持情况调整）
  enhanced.generationConfig.temperature = Math.max(0.1, (enhanced.generationConfig.temperature || 0.7) - attemptNumber * 0.1);

  return enhanced;
}

/**
 * 处理流式图片生成的专用重试逻辑（带阶梯式延迟）
 */
async function handleStreamingImageGenerationWithRetry(requestBody, modelName, apiKey, apiClient, writer, maxImageRetries) {
  let enhancedPayload = JSON.parse(JSON.stringify(requestBody));
  const imageValidator = apiClient.imageValidator;
  const encoder = new TextEncoder();

  for (let imageAttempt = 0; imageAttempt < maxImageRetries; imageAttempt++) {
    try {
      // 根据重试次数调整请求参数
      if (imageAttempt > 0) {
        enhancedPayload = enhanceRequestForImageGeneration(enhancedPayload, imageAttempt);
        console.log(`Stream image retry ${imageAttempt + 1}/${maxImageRetries} with enhanced prompt`);
      }

      const result = await apiClient.withRetry(async () => {
        return await apiClient.streamGenerateContent(enhancedPayload, modelName, apiKey, writer);
      });

      // 如果成功，返回结果
      if (imageAttempt > 0) {
        console.log(`Stream image generation succeeded after ${imageAttempt + 1} attempts`);
      }
      return result;

    } catch (error) {
      // 如果是图片生成失败且还有重试机会，进行延迟重试
      if (apiClient.isImageGenerationFailure(error) && imageAttempt < maxImageRetries - 1) {
        const failureType = apiClient.extractImageFailureType(error);
        const nextAttempt = imageAttempt + 2;
        const delayMs = imageValidator.calculateRetryDelay(nextAttempt, failureType, 'same_key');

        console.log(`Stream image generation failed (${failureType}), retrying in ${(delayMs/1000).toFixed(1)}s...`);

        // 向流中写入重试信息（简化版）
        try {
          const retryInfo = {
            type: 'image_retry',
            message: `图片生成失败，${(delayMs/1000).toFixed(1)}秒后重试...`,
            attempt: nextAttempt,
            maxAttempts: maxImageRetries
          };

          await writer.write(
            encoder.encode(`data: ${JSON.stringify(retryInfo)}\n\n`)
          );
        } catch (writeError) {
          console.warn('Failed to write retry info to stream:', writeError);
        }

        // 执行延迟
        await imageValidator.delay(delayMs);

        continue;
      }

      // 其他错误或已达到最大重试次数，抛出错误
      throw error;
    }
  }
}

/**
 * Handle POST /gemini/v1beta/models/{model}:generateContent
 * Generate content using Gemini API (non-streaming)
 */
export async function handleGeminiGenerateContent(request, env, ctx) {
  const modelName = getModelName(request);

  try {
    const requestBody = await parseRequestBody(request);

    // 根据模型名称选择密钥池
    const analyzer = new RequestAnalyzer(env);
    const poolType = analyzer.getKeyPoolType(modelName);
    console.log(`Model: ${modelName}, Key Pool: ${poolType}`);

    // 使用带重试的处理函数
    const response = await handleWithRetry(requestBody, modelName, poolType, env, false);

    console.log('Content generation request successful');
    console.log(
      `Returning response to client: ${
        JSON.stringify(response).length
      } characters`
    );

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Error in content generation:', error);

    // Handle API errors
    if (error instanceof Error && error.message.includes('API_ERROR:')) {
      const [, statusCode, errorMessage] = error.message.split(':');
      return new Response(
        JSON.stringify({
          error: {
            code: parseInt(statusCode) || 500,
            message: errorMessage || 'API request failed',
            details: 'Gemini API returned an error',
          },
        }),
        {
          status: parseInt(statusCode) || 500,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }

    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';

    return new Response(
      JSON.stringify({
        error: {
          code: 500,
          message: 'Content generation failed',
          details: errorMessage,
        },
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }
}

/**
 * Handle POST /gemini/v1beta/models/{model}:streamGenerateContent
 * Generate content using Gemini API (streaming)
 */
export async function handleGeminiStreamGenerateContent(request, env, ctx) {
  const modelName = getModelName(request);

  // 检测图片生成模型，返回不支持流式接口的错误
  const analyzer = new RequestAnalyzer(env);
  if (analyzer.isImageModel(modelName)) {
    console.log(`Image model ${modelName} detected, streaming interface not supported`);

    return new Response(
      JSON.stringify({
        error: {
          code: 400,
          message: 'Image generation models do not support streaming interface',
          details: `Model '${modelName}' requires non-streaming endpoint. Please use /v1beta/models/${modelName}:generateContent instead.`,
        },
      }),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  try {
    const requestBody = await parseRequestBody(request);

    // 根据模型名称选择密钥池
    const poolType = analyzer.getKeyPoolType(modelName);
    console.log(`Model: ${modelName}, Key Pool: ${poolType}`);

    // Create streaming response
    return createStreamingResponse(async writer => {
      try {
        // 使用带重试的处理函数进行流式处理
        await handleWithRetry(requestBody, modelName, poolType, env, true, writer);

        console.log('Streaming generation completed successfully');
        console.log('Stream has been closed and response sent to client');
      } catch (error) {
        console.error('Error in streaming generation:', error);

        // Write error to stream
        const errorData = {
          error: {
            code: 500,
            message: 'Streaming failed',
            details: error instanceof Error ? error.message : 'Unknown error',
          },
        };

        await writer.write(
          new TextEncoder().encode(`data: ${JSON.stringify(errorData)}\n\n`)
        );
        throw error;
      }
    });
  } catch (error) {
    console.error('Error in streaming content generation:', error);

    // For streaming errors during initialization, return regular JSON error
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';

    return new Response(
      JSON.stringify({
        error: {
          code: 500,
          message: 'Streaming request initiation failed',
          details: errorMessage,
        },
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }
}
