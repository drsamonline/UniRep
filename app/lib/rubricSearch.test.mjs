/**
 * Checks for lib/rubricSearch.ts — the query side of the inverted index.
 *
 *   node --experimental-strip-types app/lib/rubricSearch.test.mjs      # Node 22+
 *   RUBRIC_SEARCH_MODULE=/path/to/compiled/rubricSearch.js \
 *     node app/lib/rubricSearch.test.mjs                              # Node 20 + tsc
 *
 * Dependency-free on purpose: it runs without the app's toolchain, like
 * vaultCrypto.test.mjs. The second form exists because type stripping needs
 * Node 22, and the fleet's sandboxes are on 20.
 */
import assert from "node:assert/strict";

const spec = process.env.RUBRIC_SEARCH_MODULE || "./rubricSearch.ts";
const {
  MAX_TERMS,
  RUBRIC_SQL,
  TERM_SQL,
  inRankOrder,
  placeholders,
  queryTerms,
  rangeFor,
  rankPostings,
  tokenize,
} = await import(new URL(spec, import.meta.url).href);

// 1. The tokeniser must be the builder's, or the app will search for tokens the
//    index does not contain. The expected values are what
//    scripts/build_core_db.py's TOKEN_RE produces for the same strings — the
//    Python test (scripts/test_search_index.py) asserts the other direction.
assert.deepEqual(tokenize("Mind > Anxiety, night!"), ["mind", "anxiety", "night"]);
assert.deepEqual(tokenize("  "), []);
assert.deepEqual(tokenize("Worse 2–4 AM"), ["worse", "2", "4", "am"]);
assert.deepEqual(tokenize("आग से बेचैनी"), ["आग", "से", "बेचैनी"], "Devanagari survives the split");
assert.deepEqual(tokenize("ગભરાટ"), ["ગભરાટ"], "Gujarati survives the split");

// 2. A query keeps its order, drops repeats, drops one-letter words (a single
//    letter matches a third of the vocabulary) and stops at MAX_TERMS.
assert.deepEqual(queryTerms("anxiety night anxiety"), ["anxiety", "night"]);
assert.deepEqual(queryTerms("a anxiety"), ["anxiety"]);
assert.equal(queryTerms("one two three four five six seven eight").length, MAX_TERMS);
assert.deepEqual(queryTerms("!!!"), []);

// 3. A prefix is one range: "anx" must cover anxious/anxiety without a second query.
const [lo, hi] = rangeFor("anx");
assert.equal(lo, "anx");
assert.ok("anxiety" >= lo && "anxiety" < hi, "a prefix range must contain longer words");
assert.ok(!("anxiolytic" < hi) === false, "and the whole prefix family");
assert.ok(!("any" < hi), "but not the next word after the prefix");

// 4. Ranking. The corpus has three rubrics; "anxiety" is in all three, "nausea"
//    in one. A rubric matching only the rare term must outrank one matching only
//    the common term, which is exactly what the old `ORDER BY length()` could not
//    express.
const rows = [
  { rubric_id: 1, token: "anxiety", tf: 1, token_count: 10 },
  { rubric_id: 2, token: "anxiety", tf: 1, token_count: 10 },
  { rubric_id: 3, token: "anxiety", tf: 1, token_count: 10 },
  { rubric_id: 3, token: "nausea", tf: 1, token_count: 10 },
];
const ranked = rankPostings(rows, 3);
assert.equal(ranked[0].rubricId, 3, "the rubric with the rare term ranks first");
assert.deepEqual(ranked.map((r) => r.rubricId), [3, 1, 2], "ties break on rubric id, so the order is stable");

// 4b. tf matters, and a long path dilutes: two hits in a short rubric beat one hit
//     in a long one.
const tfRows = [
  { rubric_id: 10, token: "burning", tf: 2, token_count: 4 },
  { rubric_id: 11, token: "burning", tf: 1, token_count: 40 },
];
assert.equal(rankPostings(tfRows, 2)[0].rubricId, 10);

// 4b2. A prefix hit is worth 0.6 of the word itself (search-kit's weight), so a
//      query for "thirst" ranks the rubric that says thirst above the one that
//      only says thirstless — both are reachable, in the right order.
const prefixRows = [
  { rubric_id: 20, token: "thirstless", tf: 1, token_count: 4 },
  { rubric_id: 21, token: "thirst", tf: 1, token_count: 4 },
];
assert.equal(rankPostings(prefixRows, 2, 25, ["thirst"])[0].rubricId, 21);
assert.equal(rankPostings(prefixRows, 2, 25)[0].rubricId, 20, "without the query terms there is nothing to discount");

// 4c. Empty input is an empty answer, not a crash.
assert.deepEqual(rankPostings([], 100), []);
assert.deepEqual(rankPostings(rows, 0).length, 3, "a zero corpus size must not divide by zero");

// 5. The result rows come back in score order even though `IN (…)` does not promise it.
const found = [
  { rubric_id: 2, path_text: "b" },
  { rubric_id: 3, path_text: "c" },
  { rubric_id: 1, path_text: "a" },
];
assert.deepEqual(inRankOrder(found, ranked).map((r) => r.rubric_id), [3, 1, 2]);
assert.deepEqual(inRankOrder(found, [{ rubricId: 9, score: 1 }]), [], "a missing row is dropped, not faked");

// 6. The SQL the two platforms run. Both are executed against a real database by
//    scripts/test_search_index.py; here we only pin their shape, because a silent
//    change of column names is the failure this test can catch cheaply.
assert.match(TERM_SQL, /FROM postings p/);
assert.match(TERM_SQL, /t\.token >= \? AND t\.token < \?/);
assert.match(TERM_SQL, /r\.token_count/);
assert.equal(placeholders(3), "?,?,?");
assert.match(RUBRIC_SQL(2), /r\.rubric_id IN \(\?,\?\)/);

console.log("rubricSearch: tokeniser, query terms, prefix range, tf-idf ranking, result order — ok");
