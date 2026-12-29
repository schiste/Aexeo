import { cancelUnusedBody } from "./response-body.js";

export async function fetchAndCompileWasm(url: URL): Promise<WebAssembly.Module> {
  const response = await fetch(url);
  try {
    return await WebAssembly.compileStreaming(response);
  } catch (error) {
    // The compiler can reject the status or MIME type before reading any bytes.
    void cancelUnusedBody(response);
    throw error;
  }
}
