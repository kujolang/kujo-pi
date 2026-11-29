// @ts-check
import { request } from "node:http";
import { Readable } from "node:stream";

/** @param {URL} url @param {{method?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal, redirect: "error"}} options */
export async function fetchService(url, options) {
  if (url.protocol === "https:") return fetch(url, options);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error("Cleartext service requests require a loopback origin");
  }
  /** @type {import("node:http").IncomingMessage} */
  const response = await new Promise((resolve, reject) => {
    const outgoing = request(url, {
      agent: false, method: options.method, signal: options.signal,
      headers: {
        ...options.headers,
        ...(options.body === undefined ? {} : { "Content-Length": Buffer.byteLength(options.body) }),
      },
    }, resolve);
    outgoing.once("error", reject);
    outgoing.end(options.body);
  });
  const status = response.statusCode ?? 500;
  if (status >= 300 && status < 400) {
    response.destroy();
    throw new Error("Service redirects are forbidden");
  }
  if (status === 204 || status === 205) {
    response.destroy();
    return new Response(null, { status });
  }
  const body = /** @type {ReadableStream<Uint8Array>} */ (Readable.toWeb(response, {
    strategy: { highWaterMark: 64 * 1024, size: (/** @type {Uint8Array} */ chunk) => chunk.byteLength },
  }));
  return new Response(body, { status });
}
