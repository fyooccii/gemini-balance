/**
 * Create a streaming response using TransformStream
 * This allows us to stream data to the client as it becomes available
 */
export function createStreamingResponse(streamHandler) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();

  // Start the streaming process in the background
  (async () => {
    try {
      await streamHandler(writer);
    } catch (error) {
      console.error('Error in streaming handler:', error);

      // Try to write error to stream if writer is still available
      try {
        const encoder = new TextEncoder();
        const errorData = {
          error: {
            code: 500,
            message: 'Streaming error',
            details: error instanceof Error ? error.message : 'Unknown error'
          }
        };
        await writer.write(encoder.encode(`data: ${JSON.stringify(errorData)}\n\n`));
      } catch (writeError) {
        console.error('Failed to write error to stream:', writeError);
      }
    } finally {
      try {
        await writer.close();
      } catch (closeError) {
        console.error('Failed to close writer:', closeError);
      }
    }
  })();

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Content-Encoding': 'identity', // Important for Cloudflare Workers streaming
    },
  });
}

/**
 * Write an SSE (Server-Sent Events) formatted message to the stream
 */
export async function writeSSE(writer, data, event, id) {
  const encoder = new TextEncoder();
  let message = '';

  if (id) {
    message += `id: ${id}\n`;
  }

  if (event) {
    message += `event: ${event}\n`;
  }

  message += `data: ${JSON.stringify(data)}\n\n`;

  await writer.write(encoder.encode(message));
}

/**
 * Transform a stream of text chunks into optimized streaming output
 * This is similar to the stream optimizer in the original Python code
 */
export class StreamOptimizer {
  constructor() {
    this.buffer = '';
    this.shortTextThreshold = 10;
    this.longTextThreshold = 50;
    this.minDelay = 50;
    this.maxDelay = 300;
    this.chunkSize = 2;
  }

  async optimizeStreamOutput(text, writer, createResponse) {
    this.buffer += text;

    if (this.buffer.length < this.shortTextThreshold) {
      // For short text, send immediately
      await this.flushBuffer(writer, createResponse);
    } else if (this.buffer.length >= this.longTextThreshold) {
      // For long text, send in chunks with delays
      await this.sendChunked(writer, createResponse);
    } else {
      // For medium text, send with minimal delay
      await this.delay(this.minDelay);
      await this.flushBuffer(writer, createResponse);
    }
  }

  async sendChunked(writer, createResponse) {
    while (this.buffer.length >= this.chunkSize) {
      const chunk = this.buffer.slice(0, this.chunkSize);
      this.buffer = this.buffer.slice(this.chunkSize);

      const response = createResponse(chunk);
      const encoder = new TextEncoder();
      await writer.write(encoder.encode(`data: ${JSON.stringify(response)}\n\n`));

      // Add delay between chunks
      const delay = Math.min(
        this.maxDelay,
        this.minDelay + (this.buffer.length / this.longTextThreshold) * this.maxDelay
      );
      await this.delay(delay);
    }

    // Send remaining buffer if any
    if (this.buffer.length > 0) {
      await this.flushBuffer(writer, createResponse);
    }
  }

  async flushBuffer(writer, createResponse) {
    if (this.buffer.length > 0) {
      const response = createResponse(this.buffer);
      const encoder = new TextEncoder();
      await writer.write(encoder.encode(`data: ${JSON.stringify(response)}\n\n`));
      this.buffer = '';
    }
  }

  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

/**
 * Create a character-by-character streaming response for improved user experience
 */
export function createCharResponse(originalResponse, text) {
  const response = JSON.parse(JSON.stringify(originalResponse));

  if (response.candidates?.[0]?.content?.parts?.[0]) {
    response.candidates[0].content.parts[0].text = text;
  }

  return response;
}
