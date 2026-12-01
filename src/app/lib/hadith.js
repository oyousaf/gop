import fs from "fs";
import path from "path";

let HADITH_DATA = null;
let MONTH_CACHE = {};

/* ---------------------------------------------
   Safe string
--------------------------------------------- */
const safe = (v) => (typeof v === "string" ? v : v ? String(v) : "");

/* ---------------------------------------------
   Hijri Month Keywords
   Matched as whole words against normalised text
   (see searchable()), so "Dhul-Hijja", "Dhu'l-Hijjah"
   and "Dhu al-Hijjah" all count. The first keyword
   with any matches is used for the month.
--------------------------------------------- */
const hijriMonthKeywords = {
  1: ["Muharram", "Ashura", "fasting", "repentance", "charity"],
  2: ["Safar", "travel", "hardship"],
  // The six books never name Rabi' al-Awwal, so lead with the
  // Prophet's character and mercy rather than the month's name.
  3: ["character", "mercy"],
  4: ["knowledge", "sunnah"],
  5: ["justice", "family"],
  6: ["patience", "truthfulness"],
  7: ["Rajab", "forgiveness", "fasting"],
  8: [/\bsha ?ban\b/, "preparation", "barakah"],
  9: ["Ramadan", "fasting", "Quran"],
  10: ["Shawwal", "charity", "community"],
  11: [/\bdh[iu](?:l|i| l| al)? ?qa ?dah?\b/, "peace", "travel"],
  12: [/\bdh[iu](?:l|i| l| al)? ?hijj?ah?\b/, "Hajj", "sacrifice"],
};

const GLOBAL_FALLBACK = ["mercy", "charity", "faith"];

const GRADE_RANK = { Sahih: 3, "Hasan Sahih": 2, Hasan: 1 };

/* ---------------------------------------------
   Normalize
   Lowercase, drop apostrophes/ayn marks, turn other
   punctuation (hyphens etc.) into spaces.
--------------------------------------------- */
function searchable(text) {
  return safe(text)
    .toLowerCase()
    .replace(/['’‘`ʿʾ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function toPattern(keyword) {
  if (keyword instanceof RegExp) return keyword;
  return new RegExp(`\\b${searchable(keyword).replace(/ /g, " ?")}\\b`);
}

/* ---------------------------------------------
   Load Hadith Corpus
   data/hadith-graded.json holds only Sahih and Hasan
   hadith from the six books, built from the sunnah.com
   grades by scripts/build-hadith.mjs.
--------------------------------------------- */
function loadHadithData() {
  if (HADITH_DATA) return;

  const fp = path.join(process.cwd(), "data", "hadith-graded.json");
  const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
  const map = new Map();

  for (const h of raw.hadiths) {
    const key = searchable(h.text);
    const ref = { collection: h.collection, number: h.number };
    const existing = map.get(key);

    if (!existing) {
      map.set(key, {
        text: key,
        original: h.text,
        arabic: h.arabic || null,
        narrator: safe(h.narrator),
        grade: h.grade,
        sources: [h.collection],
        refs: [ref],
        collectionTitles: raw.collections[h.collection],
      });
      continue;
    }

    if (!existing.sources.includes(h.collection)) {
      existing.sources.push(h.collection);
    }
    existing.refs.push(ref);
    if (GRADE_RANK[h.grade] > GRADE_RANK[existing.grade]) {
      existing.grade = h.grade;
    }
  }

  HADITH_DATA = Array.from(map.values());
}

/* ---------------------------------------------
   Build Month Results (cached)
--------------------------------------------- */
function buildMonthResults(month) {
  const cacheKey = `month-${month}`;

  if (MONTH_CACHE[cacheKey] && Date.now() < MONTH_CACHE[cacheKey].expiry) {
    return MONTH_CACHE[cacheKey].data;
  }

  const keywords = hijriMonthKeywords[month] || ["faith"];

  let matched = [];

  const search = (keyword) => {
    const pattern = toPattern(keyword);
    return HADITH_DATA.filter((h) => pattern.test(h.text));
  };

  for (const k of keywords) {
    matched = search(k);
    if (matched.length) break;
  }

  if (!matched.length) {
    for (const k of GLOBAL_FALLBACK) {
      matched = search(k);
      if (matched.length) break;
    }
  }

  const formatted = matched.map((h) => ({
    content: h.original,
    arabic: h.arabic,
    narrator: h.narrator,
    grade: h.grade,
    sources: h.sources,
    refs: h.refs,
    collectionTitles: h.collectionTitles,
  }));

  MONTH_CACHE[cacheKey] = {
    data: formatted,
    expiry: Date.now() + 6 * 60 * 60 * 1000,
  };

  return formatted;
}

/* ---------------------------------------------
   Page of hadith for the current Hijri month
   (shared by the API route and the server-rendered page)
--------------------------------------------- */
export function getHadithPage({ limit = 10, offset = 0 } = {}) {
  loadHadithData();

  const month = Number(
    new Intl.DateTimeFormat("en-u-ca-islamic-umalqura", { month: "numeric" })
      .formatToParts(new Date())
      .find((part) => part.type === "month")?.value || 1,
  );

  const monthResults = buildMonthResults(month);

  return {
    month,
    total: monthResults.length,
    offset,
    limit,
    results: monthResults.slice(offset, offset + limit),
  };
}
