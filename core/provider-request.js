// Retry one transient transport failure within the original GET deadline.
// HTTP responses, explicit cancellations and expired deadlines are never retried here.
export async function providerGet(url, options) {
  const { signal } = options;
  signal.throwIfAborted();
  try {
    return await fetch(url, options);
  } catch (error) {
    signal.throwIfAborted();
    const code = error.cause?.code || error.code;
    if ((options.method || "GET") !== "GET" ||
        !["ECONNRESET", "EAI_AGAIN", "UND_ERR_SOCKET"].includes(code)) throw error;
    return fetch(url, options);
  }
}

// AggregateError may contain signed media URLs. Keep only stage and HTTP code.
export function failureSummary(error) {
  if (error instanceof AggregateError) {
    return [...new Set(error.errors.slice(0, 8).map(failureSummary))].join(", ") || "no sources";
  }
  const text = String(error?.message || "");
  if (/timeout|abort/i.test(error?.name)) return "timeout";
  if (error?.code === "HLS_EXPIRED") return "expired media";
  const segment = text.match(/^Segment HTTP (\d{3})\b/);
  if (segment) return "segment HTTP " + segment[1];
  if (/segment/i.test(text)) return "segment";
  const match = text.match(/^(MegaPlay|HLS) HTTP (\d{3})\b/);
  if (match) return (match[1] === "HLS" ? "playlist" : "embed") + " HTTP " + match[2];
  if (/playlist|manifest|HLS/i.test(text)) return "playlist";
  if (/mapping/i.test(text)) return "mapping";
  if (/fetch failed/i.test(text)) return "network";
  return "extraction";
}
