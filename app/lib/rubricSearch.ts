/**
 * Rubric search: the query side of the inverted index that
 * `scripts/build_core_db.py` writes into unirep_core.db.
 *
 * Why this file exists
 * --------------------
 * The database has no FTS5 table — the WASM SQLite build the web app uses cannot
 * open one ("no such module: fts5"). Until v1.1 search compensated with
 *
 *     WHERE r.path_text LIKE '%term%' ORDER BY length(r.path_text)
 *
 * which cannot use an index at all: a leading wildcard means every keystroke
 * scanned all 74,480 rubric paths and then sorted the matches. This module reads
 * the prebuilt index instead — `terms(token)` and `postings(term_id, rubric_id,
 * tf)` — so a prefix search is one range scan on `terms.token`, and the ranking
 * is tf-idf, which the old length sort could not express.
 *
 * The tokeniser and the weights are search-kit's (search-kit is in-memory only,
 * so its *rules* travel here; its index object cannot). Anything that changes
 * below must change in `scripts/build_core_db.py` too, or the app will build
 * query tokens the index never contains — `rubricSearch.test.mjs` pins that.
 */

/** One row of the postings join, as both SQLite drivers hand it back. */
export interface PostingRow {
  rubric_id: number;
  token: string;
  tf: number;
  token_count: number;
}

export interface RankedRubric {
  rubricId: number;
  score: number;
}

/** Same rule as search-kit's tokenise() and the builder's TOKEN_RE. */
export function tokenize(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097F\u0A80-\u0AFF]+/g, " ")
    .split(" ")
    .filter(Boolean);
}

/** A query is capped so one stray one-letter word cannot pull the whole index. */
export const MAX_TERMS = 6;
/** Per-term row cap: a term matching more rubrics than this is not a useful term. */
export const MAX_POSTINGS_PER_TERM = 4000;

/** The terms a query actually searches, in the order the user typed them. */
export function queryTerms(query: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of tokenize(query)) {
    if (term.length < 2) continue; // a single letter matches a third of the vocabulary
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
    if (out.length === MAX_TERMS) break;
  }
  return out;
}

/**
 * Exact and prefix matches in one range scan: `token >= 'anx' and token < 'anx\uffff'`
 * covers "anx", "anxiety", "anxious" without a second query per word.
 */
export function rangeFor(term: string): [string, string] {
  return [term, `${term}\uffff`];
}

export const TERM_SQL = `SELECT p.rubric_id AS rubric_id, t.token AS token, p.tf AS tf,
       r.token_count AS token_count
  FROM postings p
  JOIN terms t ON t.term_id = p.term_id
  JOIN rubrics r ON r.rubric_id = p.rubric_id
 WHERE t.token >= ? AND t.token < ?
 LIMIT ?`;

/**
 * tf-idf over the postings, exactly as search-kit scores an in-memory index:
 * a term that appears in few rubrics is worth more, and a hit inside a long
 * rubric path is worth less. `totalRubrics` is the corpus size, used for idf.
 */
export function rankPostings(
  rows: PostingRow[],
  totalRubrics: number,
  limit = 25,
  terms: string[] = [],
): RankedRubric[] {
  if (!rows.length) return [];
  const docsByToken = new Map<string, Set<number>>();
  for (const row of rows) {
    let set = docsByToken.get(row.token);
    if (!set) docsByToken.set(row.token, (set = new Set()));
    set.add(row.rubric_id);
  }
  const n = Math.max(1, totalRubrics);
  const idf = (token: string) => {
    const df = docsByToken.get(token)?.size ?? 0;
    return Math.log((1 + n) / (1 + df)) + 1;
  };
  // search-kit's prefix weight: a word that merely starts with what was typed is
  // worth 0.6 of the word itself, so "thirst" ranks "thirst" above "thirstless".
  const prefixWeight = (token: string) =>
    terms.length && !terms.includes(token) && terms.some((term) => token.startsWith(term)) ? 0.6 : 1;
  const scores = new Map<number, number>();
  for (const row of rows) {
    const length = row.token_count > 0 ? row.token_count : 1;
    const add = (row.tf / length) * idf(row.token) * prefixWeight(row.token);
    scores.set(row.rubric_id, (scores.get(row.rubric_id) ?? 0) + add);
  }
  return [...scores.entries()]
    .map(([rubricId, score]) => ({ rubricId, score }))
    .sort((a, b) => b.score - a.score || a.rubricId - b.rubricId)
    .slice(0, limit);
}

/** Keeps the SQL result in score order, which `IN (…)` does not promise. */
export function inRankOrder<T extends { rubric_id: number }>(rows: T[], ranked: RankedRubric[]): T[] {
  const byId = new Map(rows.map((row) => [row.rubric_id, row]));
  return ranked.map((r) => byId.get(r.rubricId)).filter((row): row is T => Boolean(row));
}

/** `IN (?,?,?)` for a set of ids, in the order given. */
export function placeholders(count: number): string {
  return new Array(count).fill("?").join(",");
}

export const RUBRIC_SQL = (count: number) => `SELECT c.title AS chapter, r.rubric_id AS rubric_id,
       r.path_text AS path_text
  FROM rubrics r
  JOIN chapters c ON c.chapter_id = r.chapter_id
 WHERE r.rubric_id IN (${placeholders(count)})`;

/** True when the database was built before the inverted index existed. */
export const HAS_INDEX_SQL =
  "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'terms'";
