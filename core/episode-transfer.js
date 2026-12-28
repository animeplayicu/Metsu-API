import { gzip } from "node:zlib";
import { promisify } from "node:util";

const compress = promisify(gzip);

export async function episodeTransfer(request, response) {
  if (request.method !== "GET" || response.status !== 200 ||
      !/^\/(?:v2\/)?(?:api\/(?:anime\/)?)?(?:eps\/[^/]+|info\/[^/]+|home|trending|season|popular|top-rated|upcoming|search|browse|recent|schedule)\/?$/.test(new URL(request.url).pathname) ||
      response.headers.has("content-encoding") || !response.headers.get("content-type")?.includes("application/json")) return response;
  const headers = new Headers(response.headers);
  headers.append("Vary", "Accept-Encoding");
  const accepts = request.headers.get("accept-encoding") || "";
  const gzipAllowed = accepts.split(",").some(value => {
    const match = /^gzip(?:\s*;\s*q=([\d.]+))?$/i.exec(value.trim());
    return match && Number(match[1] ?? 1) > 0;
  });
  if (!gzipAllowed) {
    return new Response(response.body, { headers });
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length < 16384) return new Response(bytes, { headers });
  const compressed = await compress(bytes, { level: 1 });
  headers.set("Content-Encoding", "gzip");
  headers.set("Content-Length", String(compressed.length));
  return new Response(compressed, { headers });
}
