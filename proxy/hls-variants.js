// Keep audio, subtitles and other master tags when selecting a video rendition.
export function masterVariants(text) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  let tag = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-STREAM-INF:")) tag = i;
    else if (tag >= 0 && line && !line.startsWith("#")) {
      const height = lines[tag].match(/\bRESOLUTION=\d+x(\d+)/i)?.[1];
      variants.push({ tag, uri: i, path: line, quality: height ? height + "p" : "Auto" });
      tag = -1;
    }
  }
  return {
    variants,
    select(index) {
      if (!variants[index]) return null;
      const omit = new Set();
      for (const variant of variants) {
        if (variant === variants[index]) continue;
        omit.add(variant.tag);
        omit.add(variant.uri);
      }
      return lines.filter((_, i) => !omit.has(i)).join("\n");
    }
  };
}
