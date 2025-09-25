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
 * Handle POST /gemini/v1beta/models/{model}:generateContent
 * Generate content using Gemini API (non-streaming)
 */
export async function handleGeminiGenerateContent(request, env, ctx) {
  const modelName = getModelName(request);
  console.log(
    `Handling Gemini content generation request for model: ${modelName}`
  );

  let keyManager;
  let apiKey;
  let poolType;

  try {
    const requestBody = await parseRequestBody(request);
    console.log('Request body parsed successfully');

    // 根据模型名称选择密钥池
    const analyzer = new RequestAnalyzer(env);
    poolType = analyzer.getKeyPoolType(modelName);
    console.log(`Model: ${modelName}, Key Pool: ${poolType}`);

    keyManager = new KeyManager(env);
    apiKey = await keyManager.getNextWorkingKey(poolType);

    if (!apiKey) {
      return new Response(
        JSON.stringify({
          error: {
            code: 503,
            message: 'Service temporarily unavailable',
            details: 'No valid API keys available for content generation.',
          },
        }),
        {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }

    console.log(`Using API key from ${poolType} pool: ${apiKey}`);

    const apiClient = new GeminiApiClient(env);
    const response = await apiClient.generateContent(
      requestBody,
      modelName,
      apiKey
    );

    // Record successful API call
    await keyManager.recordApiCall(apiKey, true, poolType);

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

    // Record failed API call if we have the key
    if (keyManager && apiKey && poolType) {
      await keyManager.recordApiCall(apiKey, false, poolType);
    }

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
  console.log(
    `Handling Gemini streaming content generation for model: ${modelName}`
  );

  let keyManager;
  let apiKey;
  let poolType;

  try {
    const requestBody = await parseRequestBody(request);
    console.log('Request body parsed successfully');

    // 根据模型名称选择密钥池
    const analyzer = new RequestAnalyzer(env);
    poolType = analyzer.getKeyPoolType(modelName);
    console.log(`Model: ${modelName}, Key Pool: ${poolType}`);

    keyManager = new KeyManager(env);
    apiKey = await keyManager.getNextWorkingKey(poolType);

    if (!apiKey) {
      return new Response(
        JSON.stringify({
          error: {
            code: 503,
            message: 'Service temporarily unavailable',
            details: 'No valid API keys available for streaming generation.',
          },
        }),
        {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }

    console.log(`Using API key from ${poolType} pool: ${apiKey}`);

    const apiClient = new GeminiApiClient(env);

    // Create streaming response
    return createStreamingResponse(async writer => {
      try {
        await apiClient.streamGenerateContent(
          requestBody,
          modelName,
          apiKey,
          writer
        );

        // Record successful API call after streaming completes
        await keyManager.recordApiCall(apiKey, true);

        console.log('Streaming generation completed successfully');
        console.log('Stream has been closed and response sent to client');
      } catch (error) {
        console.error('Error in streaming generation:', error);

        // Record failed API call
        await keyManager.recordApiCall(apiKey, false);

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

    // Record failed API call if we have the key
    if (keyManager && apiKey && poolType) {
      await keyManager.recordApiCall(apiKey, false, poolType);
    }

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
