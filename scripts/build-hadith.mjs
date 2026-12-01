/* ---------------------------------------------
   Build data/hadith-graded.json

   Matches the six canonical collections in data/hadith/*.json against
   the sunnah.com HadithTable SQL dump to pick up each hadith's grade and
   sunnah.com number, then keeps only Sahih and Hasan narrations.

   The source JSON files are left untouched.

   Usage: node scripts/build-hadith.mjs [path/to/HadithTable.sql]
--------------------------------------------- */
import fs from "fs";
import path from "path";

const ROOT = process.cwd();
const SQL_PATH =
  process.argv[2] || path.join(ROOT, "data", "HadithTable-sunnah.com.sql");
const DATA_DIR = path.join(ROOT, "data", "hadith");
const OUT_PATH = path.join(ROOT, "data", "hadith-graded.json");

const COLLECTIONS = [
  "bukhari",
  "muslim",
  "tirmidhi",
  "nasai",
  "ibnmajah",
  "abudawud",
];
const MIN_SCORE = 0.8;

/* ---------------------------------------------
   SQL dump → rows
--------------------------------------------- */
const COLS = [
  "collection",
  "bookNumber",
  "babID",
  "englishBabNumber",
  "arabicBabNumber",
  "hadithNumber",
  "ourHadithNumber",
  "arabicURN",
  "arabicBabName",
  "arabicText",
  "arabicgrade1",
  "englishURN",
  "englishBabName",
  "englishText",
  "englishgrade1",
  "last_updated",
  "xrefs",
];
const ESC = { n: "\n", r: "\r", t: "\t", 0: "\0", Z: "\x1a", b: "\b" };
const INSERT = "INSERT INTO `HadithTable` VALUES";

function parseDump(sql) {
  const rows = [];
  let i = 0;
  while ((i = sql.indexOf(INSERT, i)) !== -1) {
    i += INSERT.length;
    for (;;) {
      while (/[\s,]/.test(sql[i])) i++;
      if (sql[i] === ";") break;
      if (sql[i] !== "(") throw new Error(`Unexpected "${sql[i]}" at ${i}`);
      i++;
      const vals = [];
      for (;;) {
        while (sql[i] === " ") i++;
        if (sql[i] === "'") {
          i++;
          let s = "";
          for (;;) {
            const c = sql[i];
            if (c === "\\") {
              s += ESC[sql[i + 1]] ?? sql[i + 1];
              i += 2;
            } else if (c === "'" && sql[i + 1] === "'") {
              s += "'";
              i += 2;
            } else if (c === "'") {
              i++;
              break;
            } else {
              s += c;
              i++;
            }
          }
          vals.push(s);
        } else {
          let j = i;
          while (sql[j] !== "," && sql[j] !== ")") j++;
          const t = sql.slice(i, j).trim();
          vals.push(t === "NULL" ? null : t);
          i = j;
        }
        if (sql[i++] === ")") break;
      }
      const row = {};
      COLS.forEach((k, n) => (row[k] = vals[n]));
      rows.push(row);
    }
  }
  return rows;
}

/* ---------------------------------------------
   Grades: keep Sahih / Hasan prophetic hadith only
   (drops Da'if, Maudu', Munkar, Shadh, ungraded,
   chain-only gradings and Mauquf / Maqtu' reports)
--------------------------------------------- */
function gradeOf(raw) {
  let g = (raw || "").replace(/<[^>]+>/g, " ");
  if (g.trim().startsWith("[")) {
    try {
      g = JSON.parse(g)[0]?.grade || "";
    } catch {
      return null;
    }
  }
  g = g.toLowerCase().replace(/[’'`]/g, "").replace(/\s+/g, " ").trim();
  if (!/^(sahih|hasan|sah,)/.test(g)) return null;
  if (/daif|da if|maudu|mawdu|munkar|shadh|in chain|mauquf|maqtu|except/.test(g))
    return null;
  if (g.includes("hasan sahih")) return "Hasan Sahih";
  if (g.startsWith("hasan")) return "Hasan";
  return "Sahih";
}

/* ---------------------------------------------
   Text matching (English or Arabic word overlap)
--------------------------------------------- */
const enNorm = (t) =>
  (t || "")
    .toLowerCase()
    .replace(/\[[^\]]*\]|<[^>]+>/g, " ")
    .replace(/[^a-z ]/g, " ");
const arNorm = (t) =>
  (t || "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/[ً-ٰٟۖ-ۭ]/g, "")
    .replace(/[^ء-ي ]/g, " ");
const tokens = (s) => [...new Set(s.split(/\s+/).filter((w) => w.length > 2))];

function overlap(a, b) {
  if (!a.length || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / Math.min(a.length, b.size);
}

function matchCollection(collection, rows, local) {
  const docs = rows.map((r) => ({
    row: r,
    en: new Set(tokens(enNorm(r.englishText))),
    ar: new Set(tokens(arNorm(r.arabicText))),
  }));

  const index = new Map();
  const add = (k, i) => {
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(i);
  };
  docs.forEach((d, i) => {
    for (const w of d.en) add(`e:${w}`, i);
    for (const w of d.ar) add(`a:${w}`, i);
  });

  // Score candidate pairs, then assign one-to-one, best scores first, so a
  // short "similar narration" can't borrow a neighbouring hadith's grade.
  const pairs = [];
  local.forEach((h, li) => {
    const en = tokens(enNorm(h?.english?.text));
    const ar = tokens(arNorm(h?.arabic));
    const keys = [...en.map((w) => `e:${w}`), ...ar.map((w) => `a:${w}`)]
      .filter((k) => index.has(k))
      .sort((x, y) => index.get(x).length - index.get(y).length)
      .slice(0, 12);
    const cand = new Set(keys.flatMap((k) => index.get(k)));
    const scored = [...cand]
      .map((di) => ({
        li,
        di,
        s: Math.max(overlap(en, docs[di].en), overlap(ar, docs[di].ar)),
      }))
      .filter((p) => p.s >= MIN_SCORE)
      .sort((x, y) => y.s - x.s)
      .slice(0, 5);
    pairs.push(...scored);
  });
  pairs.sort((x, y) => y.s - x.s);

  const usedLocal = new Set();
  const usedDoc = new Set();
  const matches = new Map();
  for (const p of pairs) {
    if (usedLocal.has(p.li) || usedDoc.has(p.di)) continue;
    usedLocal.add(p.li);
    usedDoc.add(p.di);
    matches.set(p.li, docs[p.di].row);
  }
  return matches;
}

/* ---------------------------------------------
   Build
--------------------------------------------- */
const rows = parseDump(fs.readFileSync(SQL_PATH, "utf8"));
const out = { collections: {}, hadiths: [] };
const report = {};

for (const collection of COLLECTIONS) {
  const raw = JSON.parse(
    fs.readFileSync(path.join(DATA_DIR, `${collection}.json`), "utf8"),
  );
  const local = Array.isArray(raw) ? raw : raw.hadiths || [];
  out.collections[collection] = {
    en: raw?.metadata?.english?.title || collection,
    ar: raw?.metadata?.arabic?.title || null,
  };

  const matches = matchCollection(
    collection,
    rows.filter((r) => r.collection === collection),
    local,
  );

  const stats = { total: local.length, matched: matches.size, kept: 0 };
  local.forEach((h, li) => {
    const row = matches.get(li);
    const text = h?.english?.text;
    if (!row || !text) return;
    const grade = gradeOf(row.englishgrade1);
    if (!grade) return;
    out.hadiths.push({
      text,
      arabic: typeof h.arabic === "string" ? h.arabic : null,
      narrator: h?.english?.narrator || "",
      collection,
      number: row.hadithNumber,
      grade,
    });
    stats.kept++;
  });
  report[collection] = stats;
}

fs.writeFileSync(OUT_PATH, JSON.stringify(out));
console.table(report);
console.log(
  `Wrote ${out.hadiths.length} hadith to ${path.relative(ROOT, OUT_PATH)}`,
);
