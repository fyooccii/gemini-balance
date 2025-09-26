import { GeminiApiClient } from '../services/api-client.js';
import { KeyManager } from '../services/key-manager.js';

/**
 * Handle GET /gemini/v1beta/models
 * Returns the list of available Gemini models
 */
export async function handleGeminiModels(request, env, ctx) {
  console.log('Handling Gemini models list request');

  let keyManager;
  let apiKey;

  try {
    keyManager = new KeyManager(env);
    apiKey = await keyManager.getRandomValidKey();

    if (!apiKey) {
      return new Response(
        JSON.stringify({
          error: {
            code: 503,
            message: 'Service temporarily unavailable',
            details: 'No valid API keys available to fetch models.',
          },
        }),
        {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }

    const keyDisplayId = await keyManager.getKeyDisplayId(apiKey);
    console.log(`Using API key: ${keyDisplayId}`);

    const apiClient = new GeminiApiClient(env);
    const modelsData = await apiClient.getModels(apiKey);

    if (!modelsData || !modelsData.models) {
      return new Response(
        JSON.stringify({
          error: {
            code: 500,
            message: 'Failed to fetch models',
            details: 'Empty or invalid response from Gemini API',
          },
        }),
        {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }

    // Record successful API call
    await keyManager.recordApiCall(apiKey, true);

    // Transform the models data to match expected format
    const transformedData = {
      ...modelsData,
      models: modelsData.models.map(model => ({
        ...model,
        name: model.name || '',
        displayName: model.displayName || model.name || '',
        description: model.description || model.displayName || model.name || '',
      })),
    };

    console.log('Gemini models list request successful');
    return new Response(JSON.stringify(transformedData), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Error getting Gemini models list:', error);

    // Record failed API call if we have the key
    if (keyManager && apiKey) {
      await keyManager.recordApiCall(apiKey, false);
    }

    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';

    return new Response(
      JSON.stringify({
        error: {
          code: 500,
          message: 'Internal server error while fetching Gemini models list',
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
