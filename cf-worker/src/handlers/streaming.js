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

