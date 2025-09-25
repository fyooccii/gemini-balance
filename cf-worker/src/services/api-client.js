import { MediaStorageService } from './media-storage.js';

export class GeminiApiClient {
  constructor(env) {
    this.baseUrl =
      env.BASE_URL || 'https://generativelanguage.googleapis.com/v1beta';
    this.timeout = parseInt(env.TIMEOUT) || 120000;
    this.mediaStorage = new MediaStorageService(env);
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

    console.log(`Fetching models from: ${url.replace(apiKey, '***')}`);

    return await this.makeRequest(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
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

    const response = await this.makeRequest(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    // 处理响应中的媒体内容
    const processedResponse = await this.mediaStorage.processMediaInResponse(
      response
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

    console.log(`Streaming content generation with model: ${realModel}`);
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
      const encoder = new TextEncoder();

      try {
        while (true) {
          const { done, value } = await reader.read();

          if (done) {
            console.log('Streaming completed');
            break;
          }

          // Convert Uint8Array to string
          const chunk = new TextDecoder().decode(value);
          const lines = chunk.split('\n');

          for (const line of lines) {
            if (line.trim() === '') continue;

            // Process SSE data lines
            if (line.startsWith('data: ')) {
              const data = line.slice(6); // Remove 'data: ' prefix

              try {
                // Parse JSON to validate and potentially transform
                const parsedData = JSON.parse(data);

                // Log the streaming response data
                console.log(
                  `Streaming response chunk:`,
                  JSON.stringify(parsedData, null, 2)
                );

                // 处理流式响应中的媒体内容
                const processedData =
                  await this.mediaStorage.processMediaInResponse(parsedData);

                // Write the processed data back as SSE format
                await writer.write(
                  encoder.encode(`data: ${JSON.stringify(processedData)}\n\n`)
                );
              } catch (parseError) {
                console.warn('Failed to parse SSE data:', data);
                // Write the original line if parsing fails
                await writer.write(encoder.encode(`${line}\n`));
              }
            } else {
              // Write non-data lines as-is
              await writer.write(encoder.encode(`${line}\n`));
            }
          }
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
        if (error.message.startsWith('API_ERROR:')) {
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

  /**
   * Count tokens using Gemini API
   */
  async countTokens(request, model, apiKey) {
    const realModel = this.getRealModel(model);
    const payload = {
      contents: request.contents || [],
    };
    const url = `${this.baseUrl}/models/${realModel}:countTokens?key=${apiKey}`;

    console.log(`Counting tokens with model: ${realModel}`);

    return await this.makeRequest(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  }

  /**
   * Embed content using Gemini API
   */
  async embedContent(request, model, apiKey) {
    const realModel = this.getRealModel(model);
    const url = `${this.baseUrl}/models/${realModel}:embedContent?key=${apiKey}`;

    console.log(`Embedding content with model: ${realModel}`);

    return await this.makeRequest(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
    });
  }

  /**
   * Batch embed contents using Gemini API
   */
  async batchEmbedContents(request, model, apiKey) {
    const realModel = this.getRealModel(model);
    const url = `${this.baseUrl}/models/${realModel}:batchEmbedContents?key=${apiKey}`;

    console.log(`Batch embedding contents with model: ${realModel}`);

    return await this.makeRequest(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
    });
  }
}
