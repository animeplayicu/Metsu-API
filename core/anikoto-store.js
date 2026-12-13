import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const file = path.resolve("data/anikoto_database.json");
let cached, stamp;

export function readCatalog() {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return { by_anilist: {}, by_mal: {}, by_slug: {}, by_show_id: {} };
  const version = [stat.ino, stat.mtimeMs, stat.size].join(":");
  if (!cached || stamp !== version) {
    cached = JSON.parse(fs.readFileSync(file, "utf8"));
    stamp = version;
  }
  return cached;
}

// The server and standalone sync scripts may update different entries concurrently.
// Always merge into the latest snapshot, then replace the file in one rename.
export async function updateCatalog(merge) {
  const lock = file + ".lock";
  const temp = file + "." + process.pid + ".tmp";
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  for (let i = 0; ; i++) {
    try {
      await fs.promises.mkdir(lock);
      break;
    } catch (err) {
      if (err.code !== "EEXIST" || i >= 100) throw err;
      await delay(50);
    }
  }
  try {
    const next = merge(readCatalog());
    if (!next) return;
    await fs.promises.writeFile(temp, JSON.stringify(next, null, 2));
    await fs.promises.rename(temp, file);
    cached = next;
    const stat = fs.statSync(file);
    stamp = [stat.ino, stat.mtimeMs, stat.size].join(":");
  } finally {
    await fs.promises.unlink(temp).catch(() => {});
    await fs.promises.rmdir(lock);
  }
}
