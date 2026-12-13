import { catalog } from "../core/aniyan-catalog.js";
const ids = new Set(process.argv.slice(2));
if (!ids.size) throw Error("Usage: node scripts/aniyan-sync.js 16498 21");
for (const id of ids) {
  try {
    const row = await catalog(id, { force: true });
    console.log(row.anilist_id, row.mal_id, row.slug, Object.keys(row.episodes).length);
  } catch (error) {
    console.error(id, error.message);
    process.exitCode = 1;
  }
}
