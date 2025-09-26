import { handleGeminiModels } from './routes/models.js';
import {
  handleGeminiGenerateContent,
  handleGeminiStreamGenerateContent,
} from './routes/gemini.js';

/**
 * Router class for handling different API endpoints
 */
class Router {
  constructor() {
    this.routes = [];
    this.setupRoutes();
  }

  setupRoutes() {
    // Models endpoint
    this.routes.push({
      path: '/gemini/v1beta/models',
      method: 'GET',
      handler: handleGeminiModels,
    });

    // Generate content endpoint
    this.routes.push({
      path: '/gemini/v1beta/models/([^/]+):generateContent',
      method: 'POST',
      handler: handleGeminiGenerateContent,
    });

    // Stream generate content endpoint
    this.routes.push({
      path: '/gemini/v1beta/models/([^/]+):streamGenerateContent',
      method: 'POST',
      handler: handleGeminiStreamGenerateContent,
    });
  }

  async route(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    console.log(`Routing request: ${method} ${path}`);

    // Find matching route
    for (const route of this.routes) {
      const pathRegex = new RegExp(`^${route.path}$`);
      const match = path.match(pathRegex);

      if (match && method === route.method) {
        try {
          // Add matched parameters to request
          if (match.length > 1) {
            // Store matched parameters for use in handlers
            request.pathParams = match.slice(1);
          }

          return await route.handler(request, env, ctx);
        } catch (error) {
          console.error(`Error handling route ${path}:`, error);
          return new Response(
            JSON.stringify({
              error: {
                code: 500,
                message: 'Internal server error',
                details:
                  error instanceof Error ? error.message : 'Unknown error',
              },
            }),
            {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
      }
    }

    // No route found
    return new Response(
      JSON.stringify({
        error: {
          code: 404,
          message: 'Not found',
          details: `No route found for ${method} ${path}`,
        },
      }),
      {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }
}

/**
 * Check if a response is a streaming response
 */
function isStreamingResponse(response) {
  const contentType = response.headers.get('content-type');
  return contentType && contentType.includes('text/event-stream');
}

/**
 * Create a wrapper for streaming response to log when stream completes
 */
function createStreamingResponseWrapper(response, logRequestEnd) {
  if (!response.body) {
    // No body, log immediately
    logRequestEnd(response);
    return response;
  }

  // Create a transform stream to monitor when the stream ends
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const reader = response.body.getReader();

  // Pipe the original stream through our wrapper
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) {
          console.log('Stream completed, logging request end');
          logRequestEnd(response);
          await writer.close();
          break;
        }

        await writer.write(value);
      }
    } catch (error) {
      console.error('Error in streaming wrapper:', error);
      logRequestEnd(response);
      try {
        await writer.close();
      } catch (closeError) {
        console.error('Failed to close writer:', closeError);
      }
    }
  })();

  // Return new response with wrapped stream
  return new Response(readable, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * CORS headers for cross-origin requests
 */
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Requested-With, x-goog-api-key',
  'Access-Control-Max-Age': '86400',
};

/**
 * Handle CORS preflight requests
 */
function handleCORS(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: corsHeaders,
    });
  }
  return null;
}

/**
 * Main fetch handler for the Cloudflare Worker
 */
/**
 * Authentication middleware
 * 临时方案: 检查 x-goog-api-key 请求头是否匹配硬编码的值
 */
function authenticateRequest(request) {
  // Skip authentication for CORS preflight requests
  if (request.method === 'OPTIONS') {
    return null;
  }

  const apiKey = request.headers.get('x-goog-api-key');
  const expectedKey = 'fy@981023_'; // TODO: 临时硬编码，后续应从环境变量获取

  if (!apiKey || apiKey !== expectedKey) {
    return new Response(
      JSON.stringify({
        error: {
          code: 401,
          message: 'Unauthorized',
          details: 'Invalid or missing API key in x-goog-api-key header',
        },
      }),
      {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          ...corsHeaders,
        },
      }
    );
  }

  return null; // Authentication successful
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method;
    const path = url.pathname;
    const requestId =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;

    const logRequestEnd = response => {
      console.log(
        `===== Request End ===== [${requestId}] ${method} ${path} -> ${response.status}`
      );
      return response;
    };

    console.log(
      `===== Request Start ===== [${requestId}] ${method} ${path}`
    );

    // Handle CORS preflight
    try {
      const corsResponse = handleCORS(request);
      if (corsResponse) {
        return logRequestEnd(corsResponse);
      }

      // Authenticate request
      const authResponse = authenticateRequest(request);
      if (authResponse) {
        return logRequestEnd(authResponse);
      }

      const router = new Router();
      const response = await router.route(request, env, ctx);

      // Add CORS headers to all responses
      const headers = new Headers(response.headers);
      Object.entries(corsHeaders).forEach(([key, value]) => {
        headers.set(key, value);
      });

      const finalResponse = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });

      // Check if this is a streaming response
      if (isStreamingResponse(finalResponse)) {
        // For streaming responses, wrap the stream to log when it completes
        return createStreamingResponseWrapper(finalResponse, logRequestEnd);
      } else {
        // For non-streaming responses, log immediately
        return logRequestEnd(finalResponse);
      }
    } catch (error) {
      console.error(
        `Unhandled fetch error [${requestId}] ${method} ${path}:`,
        error
      );

      const errorResponse = new Response(
        JSON.stringify({
          error: {
            code: 500,
            message: 'Internal server error',
            details: error instanceof Error ? error.message : 'Unknown error',
          },
        }),
        {
          status: 500,
          headers: {
            'Content-Type': 'application/json',
            ...corsHeaders,
          },
        }
      );

      return logRequestEnd(errorResponse);
    }
  },
};
