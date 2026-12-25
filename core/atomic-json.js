import fs from "node:fs";
import { randomUUID } from "node:crypto";

export function replaceJson(file, text) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, text, { flag: "wx", encoding: "utf8" });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

let queue = Promise.resolve();
export function queueJson(file, text) {
  queue = queue.catch(() => {}).then(async () => {
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      await fs.promises.writeFile(tmp, text, { flag: "wx", encoding: "utf8" });
      await fs.promises.rename(tmp, file);
    } finally {
      await fs.promises.unlink(tmp).catch(() => {});
    }
  });
  return queue;
}