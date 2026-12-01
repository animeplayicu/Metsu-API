/**
 * Deterministic & Reversible 24-Char OG Animetsu Hex ID Codec
 * Format: 6989 (4 hex) + XOR-obfuscated uint32 anilistId (8 hex) + 48-bit FNV-1a checksum (12 hex)
 * Pure JS (zero dependencies, 0ms, works identically in Node, Workers, and Browsers).
 */

const OG_PREFIX = "6989";
const XOR_KEY = 0x5a7c3e91;

function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function computeChecksumHex(anilistId) {
  const h1 = fnv1a32(`metsu:${anilistId}:v1`).toString(16).padStart(8, "0");
  const h2 = (fnv1a32(`og:${anilistId}:chk`) & 0xffff).toString(16).padStart(4, "0");
  return `${h1}${h2}`;
}

export function isOgHexId(raw) {
  return typeof raw === "string" && /^[0-9a-f]{24}$/i.test(raw.trim());
}

export function encodeOgId(anilistId) {
  const id = Number(anilistId);
  if (!Number.isInteger(id) || id <= 0 || id > 0xffffffff) return String(anilistId || "");
  const payload = ((id ^ XOR_KEY) >>> 0).toString(16).padStart(8, "0");
  return `${OG_PREFIX}${payload}${computeChecksumHex(id)}`;
}

export function decodeOgId(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{24}$/.test(s) || !s.startsWith(OG_PREFIX)) return null;
  const xored = parseInt(s.slice(4, 12), 16) >>> 0;
  const id = (xored ^ XOR_KEY) >>> 0;
  if (!Number.isInteger(id) || id <= 0) return null;
  if (s.slice(12, 24) !== computeChecksumHex(id)) return null;
  return id;
}

/**
 * Resolves either a numeric AniList ID ("16498") or a 24-char OG Hex ID ("6989...")
 * to a positive numeric AniList ID, or returns null if invalid.
 */
export function resolveAnilistId(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return decodeOgId(s);
}
