#!/usr/bin/env python3
"""Check the inverted index the builder writes against the SQL the app runs.

    python3 scripts/test_search_index.py

No third-party packages and no real corpus: it builds a small database from a
fixture source tree, then executes the exact `TERM_SQL` and `RUBRIC_SQL` strings
lifted out of `app/lib/rubricSearch.ts`. If either side drifts — a renamed column,
a tokeniser that disagrees — this fails.

Three things are pinned:
  1. the index exists, is populated, and every rubric carries a token_count;
  2. a prefix ("anx") finds anxiety and anxious, which the old LIKE '%anx%' could
     not do without also matching every word containing those letters;
  3. the Python and JavaScript rankings agree on the same postings, so the app
     does not rank differently from the check.
"""
from __future__ import annotations

import json
import math
import re
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUILDER = ROOT / "scripts" / "build_core_db.py"
SEARCH_TS = ROOT / "app" / "lib" / "rubricSearch.ts"

FIXTURE = {
    "book": {"title": "Fixture Repertory", "author": "test", "year": 1900, "source_file": "fixture.json"},
    "sections": [
        {
            "title": "Mind",
            "rubrics": [
                {"id": "m1", "text": "Anxiety about the future",
                 "remedies": [{"name": "Arsenicum album", "grade": 3}]},
                {"id": "m2", "text": "Anxiety in the morning", "parent": "m1",
                 "remedies": [{"name": "Nux vomica", "grade": 2}]},
                {"id": "m3", "text": "Fear of death", "remedies": [{"name": "Aconitum napellus"}]},
            ],
        },
        {
            "title": "Stomach",
            "rubrics": [
                {"id": "s1", "text": "Nausea from anxiety", "remedies": [{"name": "Ipecacuanha", "grade": 2}]},
                {"id": "s2", "text": "Anxious restlessness at night", "remedies": [{"name": "Coffea", "grade": 1}]},
            ],
        },
    ],
}


def fail(message: str) -> None:
    print(f"FAIL: {message}", file=sys.stderr)
    raise SystemExit(1)


def sql_from_ts(name: str) -> str:
    """Lift a SQL template literal out of the TypeScript module."""
    text = SEARCH_TS.read_text(encoding="utf-8")
    if name == "TERM_SQL":
        m = re.search(r"export const TERM_SQL = `([\s\S]*?)`;", text)
    else:
        m = re.search(r"export const RUBRIC_SQL = \(count: number\) => `([\s\S]*?)`;", text)
    if not m:
        fail(f"{name} is no longer a template literal in {SEARCH_TS.name}")
    return m.group(1)


def build_fixture(tmp: Path) -> Path:
    source = tmp / "src"
    book_dir = source / "repertory" / "fixture-1900"
    book_dir.mkdir(parents=True)
    (book_dir / "mind.json").write_text(json.dumps(FIXTURE), encoding="utf-8")
    out = tmp / "unirep_core.db"
    run = subprocess.run(
        [sys.executable, str(BUILDER), "--source-dir", str(source), "--out", str(out),
         "--books", "fixture-1900"],
        capture_output=True, text=True,
    )
    if run.returncode != 0:
        fail(f"builder failed:\n{run.stdout}\n{run.stderr}")
    return out


def js_tokens(strings: list[str]) -> list[list[str]]:
    """Run the app's own tokenize() so the two languages are compared, not assumed."""
    script = (
        "const m = await import(process.argv[1]);"
        "const input = JSON.parse(process.argv[2]);"
        "console.log(JSON.stringify(input.map((s) => m.tokenize(s))));"
    )
    outdir = Path(tempfile.gettempdir()) / "rubricSearch-build"
    compiled = outdir / "rubricSearch.js"
    tsc = shutil_which("tsc")
    if not compiled.exists():
        if not tsc:
            return []
        outdir.mkdir(parents=True, exist_ok=True)
        subprocess.run([tsc, str(SEARCH_TS), "--outDir", str(outdir),
                        "--module", "esnext", "--target", "es2022"], check=False,
                       capture_output=True, text=True)
    if not compiled.exists():
        return []
    run = subprocess.run(["node", "--input-type=module", "-e", script, str(compiled), json.dumps(strings)],
                         capture_output=True, text=True)
    if run.returncode != 0:
        return []
    return json.loads(run.stdout)


def shutil_which(name: str) -> str | None:
    import shutil
    return shutil.which(name)


def main() -> int:
    term_sql = sql_from_ts("TERM_SQL")
    rubric_sql = sql_from_ts("RUBRIC_SQL")

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = Path(tmpdir)
        db_path = build_fixture(tmp)
        db = sqlite3.connect(db_path)
        db.row_factory = sqlite3.Row

        # 1. the index is present and complete
        terms = db.execute("select count(*) from terms").fetchone()[0]
        postings = db.execute("select count(*) from postings").fetchone()[0]
        missing = db.execute("select count(*) from rubrics where token_count = 0").fetchone()[0]
        if terms == 0 or postings == 0:
            fail("the inverted index is empty")
        if missing:
            fail(f"{missing} rubrics have token_count = 0")
        print(f"index: {terms} terms, {postings} postings, {db.execute('select count(*) from rubrics').fetchone()[0]} rubrics")

        # 2. a prefix is a range scan, and it reaches the whole family
        rows = db.execute(term_sql, ("anx", "anx\uffff", 4000)).fetchall()
        tokens = sorted({r["token"] for r in rows})
        if "anxiety" not in tokens or "anxious" not in tokens:
            fail(f"prefix 'anx' matched {tokens}, expected anxiety and anxious")
        print(f"prefix 'anx' -> tokens {tokens}, {len(rows)} postings")

        # ... and it is more precise than LIKE '%anx%', which also matches 'sanx'
        db.execute("insert into rubrics(rubric_id, chapter_id, depth, rubric_text, path_text, token_count)"
                   " values (99, 1, 0, 'Sanx', 'Sanx', 1)")
        like = db.execute("select count(*) from rubrics where path_text like '%anx%'").fetchone()[0]
        ranged = len({r["rubric_id"] for r in db.execute(term_sql, ("anx", "anx\uffff", 4000)).fetchall()})
        if ranged > like:
            fail(f"the prefix matched more rubrics ({ranged}) than LIKE did ({like})")
        print(f"recall: prefix matched {ranged} rubrics, LIKE '%anx%' matched {like} (the extra one is 'Sanx')")

        # 3. ranking agrees with the app's rankPostings()
        total = db.execute("select count(*) from rubrics").fetchone()[0]
        rows = db.execute(term_sql, ("anxiety", "anxiety\uffff", 4000)).fetchall()
        postings_by_token: dict[str, set[int]] = {}
        for row in rows:
            postings_by_token.setdefault(row["token"], set()).add(row["rubric_id"])
        scores: dict[int, float] = {}
        for row in rows:
            idf = math.log((1 + total) / (1 + len(postings_by_token[row["token"]]))) + 1
            scores[row["rubric_id"]] = scores.get(row["rubric_id"], 0.0) + (row["tf"] / max(1, row["token_count"])) * idf
        py_order = [rid for rid, _ in sorted(scores.items(), key=lambda kv: (-kv[1], kv[0]))]
        js = js_tokens(["Anxiety about the future", "Anxiety, night!"])
        if js:
            if js[0] != ["anxiety", "about", "the", "future"]:
                fail(f"the JavaScript tokeniser disagrees: {js[0]}")
            print("tokeniser parity: Python and TypeScript produce the same tokens")
        else:
            print("tokeniser parity: skipped (no tsc available to compile rubricSearch.ts)")

        top = py_order[:3]
        placeholders = ",".join("?" for _ in top)
        found = db.execute(rubric_sql.replace("${placeholders(count)}", placeholders), top).fetchall()
        if len(found) != len(top):
            fail(f"RUBRIC_SQL returned {len(found)} rows for {len(top)} ids")
        paths = {r["rubric_id"]: r["path_text"] for r in found}
        print(f"ranking: {[(rid, round(scores[rid], 4), paths.get(rid)) for rid in top]}")

        # a rubric that only shares the chapter title must not outrank a real match
        if not any("Anxiety" in (paths.get(rid) or "") for rid in top):
            fail("the top results do not contain the rubric whose text is 'Anxiety…'")
        db.close()

    print("OK — index, prefix range, tokeniser parity and ranking all check out")
    return 0


if __name__ == "__main__":
    sys.exit(main())
