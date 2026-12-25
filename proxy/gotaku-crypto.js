/**
 * GoTaku Cryptography Helpers (Web Crypto + Compression Streams)
 * - ?k=10 API unsealing (HKDF-SHA256 + AES-256-GCM + zlib)
 * - gotakuplay.nl manifest request sealing & response decryption
 * - Encrypted HLS playlist (pl|v1 AES-256-GCM) & partial segment (8192-byte AES-256-CTR) decryption
 */

const API_SEED = new Uint8Array([
  30, 99, 206, 236, 176, 26, 228, 147, 55, 35, 152, 123, 6, 17, 126, 179,
  40, 181, 197, 210, 194, 90, 232, 35, 247, 20, 130, 43, 71, 117, 123, 82,
]);
const MANIFEST_SEED = hexToBytes(
  "458e5403c40a73332706df406193dd6b040a2ea97a6bb59b52b294a61006e6ef"
);

const te = new TextEncoder();
const td = new TextDecoder();

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function b64uEncode(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uDecode(str) {
  const norm = str.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm + "=".repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hkdfSha256(ikm, salt, info, length = 32) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: salt?.length ? salt : new Uint8Array(32), info },
    key,
    length * 8
  );
  return new Uint8Array(bits);
}

async function aesGcmDecrypt(keyBytes, iv, ct) {
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct));
}

async function aesGcmEncrypt(keyBytes, iv, plain) {
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
}

async function inflateZlib(bytes) {
  const ds = new DecompressionStream("deflate");
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(buf);
}

export async function unsealGotakuApi(rawBytes) {
  const apiKey = await hkdfSha256(API_SEED, new Uint8Array(0), te.encode("api-seal|v1"));
  const compressed = await aesGcmDecrypt(apiKey, rawBytes.slice(1, 13), rawBytes.slice(13));
  return JSON.parse(td.decode(await inflateZlib(compressed)));
}

export async function buildGotakuManifestPath(stamp) {
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = te.encode(JSON.stringify({ nonce: b64uEncode(nonce), stamp }));
  const ct = await aesGcmEncrypt(MANIFEST_SEED, iv, payload);
  const pathBytes = new Uint8Array(iv.length + ct.length);
  pathBytes.set(iv, 0);
  pathBytes.set(ct, iv.length);
  return { nonce, path: b64uEncode(pathBytes) };
}

export async function openGotakuManifestResponse(nonce, bodyText) {
  const blob = b64uDecode(bodyText);
  const key = await hkdfSha256(MANIFEST_SEED, nonce, te.encode("manifest-resp|v1"));
  const plain = await aesGcmDecrypt(key, blob.slice(0, 12), blob.slice(12));
  return JSON.parse(td.decode(plain));
}

export async function decryptGotakuPlaylist(keySeedB64, token, blobBytes) {
  const keySeedBytes = b64uDecode(keySeedB64);
  const plKey = await hkdfSha256(keySeedBytes, te.encode(token), te.encode("pl|v1"));
  return td.decode(await aesGcmDecrypt(plKey, blobBytes.slice(0, 12), blobBytes.slice(12)));
}

export async function decryptGotakuSegmentPrefix(keySeedB64, segUrl, segBytes, encryptedPrefixLen = 8192) {
  if (!encryptedPrefixLen || !segBytes.length) return segBytes;
  const keySeedBytes = b64uDecode(keySeedB64);
  const parts = new URL(segUrl).pathname.split("/").filter(Boolean);
  const urlId = parts.slice(2).join("/").replace(/\.[^.]+$/, "");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(urlId)));
  const counter = new Uint8Array(16);
  counter.set(digest.slice(0, 8), 0);
  const n = Math.min(segBytes.length, encryptedPrefixLen);
  const key = await crypto.subtle.importKey("raw", keySeedBytes, "AES-CTR", false, ["decrypt"]);
  const head = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-CTR", counter, length: 64 }, key, segBytes.slice(0, n))
  );
  const out = new Uint8Array(segBytes);
  out.set(head, 0);
  return out;
}
