import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { boundedResponse, fetchWithRetry, sameOriginUrl } from "../src/core.mjs";
import { fetchService } from "../src/service-http.mjs";

let retries = 0;
const server = createServer((request, response) => {
  if (request.url === "/retry" && ++retries < 3) {
    response.writeHead(503).end("retry");
    return;
  }
  if (request.url === "/auth") {
    const accepted = request.headers.authorization === "Bearer fixture-token" && request.headers["x-kujo-audience"] === "fixture-audience";
    response.writeHead(accepted ? 200 : 401, { "content-type": "application/json" }).end(accepted ? '{"ok":true}' : '{"error":"unauthorized"}');
    return;
  }
  if (request.url === "/redirect") {
    response.writeHead(302, { location: "http://example.com/" }).end();
    return;
  }
  if (request.url === "/large") {
    response.writeHead(200).end("x".repeat(100_000));
    return;
  }
  if (request.url === "/malformed") {
    response.writeHead(200, { "content-type": "application/json" }).end("{not-json");
    return;
  }
  if (request.url === "/slow") {
    setTimeout(() => response.writeHead(200).end("slow"), 500);
    return;
  }
  response.writeHead(200).end("ok");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const base = `http://127.0.0.1:${address.port}`;
const direct = (path, options = {}) => fetchService(sameOriginUrl(base, path), { redirect: "error", ...options });
try {
  const retried = await fetchWithRetry((signal) => fetch(sameOriginUrl(base, "/retry"), { signal }), undefined, 3, 1_000);
  assert.equal(retried.status, 200);
  assert.equal(retries, 3);

  const denied = await fetch(sameOriginUrl(base, "/auth"));
  assert.equal(denied.status, 401);
  const accepted = await fetch(sameOriginUrl(base, "/auth"), { headers: { authorization: "Bearer fixture-token", "x-kujo-audience": "fixture-audience" } });
  assert.equal(accepted.status, 200);

  await assert.rejects(direct("/redirect"), /redirects are forbidden/);
  const large = await direct("/large");
  assert.match(await boundedResponse(large, 1_000), /output truncated at 1000 characters/);
  const malformed = await fetch(sameOriginUrl(base, "/malformed"));
  assert.equal(await boundedResponse(malformed), "{not-json");
  await assert.rejects(fetchWithRetry((signal) => fetch(sameOriginUrl(base, "/slow"), { signal }), undefined, 1, 25), /abort|timeout/i);
  assert.equal(sameOriginUrl("https://watchdog.example.test", "/health").protocol, "https:");
  assert.throws(() => sameOriginUrl("http://watchdog.example.test", "/health"), /HTTPS/);

  let proxyRequests = 0;
  const proxy = createServer((_request, response) => { proxyRequests++; response.writeHead(502).end(); });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    const module = new URL("../src/service-http.mjs", import.meta.url).href;
    const script = `
      import { fetchService } from ${JSON.stringify(module)};
      const response = await fetchService(new URL(process.argv[1]), {
        redirect: "error", headers: { authorization: "Bearer fixture-token", "x-kujo-audience": "fixture-audience" },
      });
      console.log(response.status, await response.text());
    `;
    const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, base + "/auth"], {
      env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NO_PROXY: "", no_proxy: "" },
      timeout: 5000,
    });
    assert.equal(result.stdout.trim(), '200 {"ok":true}');
    assert.equal(proxyRequests, 0);
  } finally {
    await new Promise(resolve => proxy.close(resolve));
  }
} finally {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

console.log("service policy and failure fixture validation passed");
