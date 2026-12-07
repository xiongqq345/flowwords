#!/usr/bin/env python3
"""Deduplicate raw word/phrase lists, assign deterministic anti-interference order,
and split into enrichment batches of 75 items."""

import glob
import hashlib
import json
import os
import re
import unicodedata

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LISTS_DIR = os.path.join(ROOT, "data", "lists")
OUT_MASTER = os.path.join(ROOT, "data", "master_list.json")
BATCH_IN_DIR = os.path.join(ROOT, "data", "batches_in")
BATCH_SIZE = 75


def to_ascii(s: str) -> str:
    return unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode("ascii")


def norm_phrase_key(w: str) -> str:
    low = w.lower().strip()
    if low in ("be up to sb", "be up to sth"):
        return low
    s = re.sub(r"\(doing\)", "", low)
    s = re.sub(r"[()]", "", s)
    s = re.sub(
        r"\b(?:doing sth|(?<=to )do sth|(?<=better )do sth|(?<=rather )do sth)\b",
        "",
        s,
    )
    s = re.sub(r"\b(sb/sth|sth/sb|oneself|one's|sb|sth)\b", "", s)
    s = re.sub(r"\s+", " ", s).strip(" ,;.")
    return s


def make_clean_phrase(w: str) -> str:
    s = w.strip()
    s = re.sub(r"\(doing\)", "", s, flags=re.I)
    s = re.sub(r"\([^)]*\b(sb|sth|doing)\b[^)]*\)", "", s, flags=re.I)
    s = re.sub(
        r"\b(one|sb|sth)'s\b",
        lambda m: "someone's" if m.group(1).lower() in ("sb", "sth") else "your",
        s,
        flags=re.I,
    )
    s = re.sub(r"\boneself\b", "yourself", s, flags=re.I)
    s = re.sub(
        r"\b(?:doing sth|(?<=to )do sth|(?<=better )do sth|(?<=rather )do sth)\b",
        "",
        s,
        flags=re.I,
    )
    s = re.sub(r"\b(sb/sth|sth/sb|sb|sth)\b", "", s, flags=re.I)
    s = re.sub(r"\s+", " ", s).strip(" ,;.")
    return s


def pick_better_phrase(cur: dict, cand: dict) -> dict:
    lv = min(int(cur["lv"]), int(cand["lv"]))
    cur_w, cand_w = cur["w"], cand["w"]
    # Prefer forms without redundant parentheses when equivalent, or slightly more informative form
    cur_score = (0 if "(" in cur_w else 1, len(cur_w))
    cand_score = (0 if "(" in cand_w else 1, len(cand_w))
    best = cand if cand_score > cur_score else cur
    out = dict(best)
    out["lv"] = lv
    return out


def main():
    words_by_id = {}
    for path in sorted(glob.glob(os.path.join(LISTS_DIR, "w_*.json"))):
        for item in json.load(open(path, encoding="utf-8")):
            w = item["w"].strip()
            if not w:
                continue
            key = w.lower()
            entry = {
                "id": f"w:{key}",
                "w": w,
                "clean": w,
                "ascii": to_ascii(w),
                "t": "w",
                "lv": int(item["lv"]),
                "pos": item["pos"].strip(),
            }
            if key in words_by_id:
                words_by_id[key]["lv"] = min(words_by_id[key]["lv"], entry["lv"])
            else:
                words_by_id[key] = entry

    phrases_by_id = {}
    for path in sorted(glob.glob(os.path.join(LISTS_DIR, "p_*.json"))):
        for item in json.load(open(path, encoding="utf-8")):
            w = item["w"].strip()
            if not w:
                continue
            nkey = norm_phrase_key(w)
            clean = make_clean_phrase(w)
            entry = {
                "id": f"p:{nkey}",
                "w": w,
                "clean": clean,
                "ascii": to_ascii(clean),
                "t": "p",
                "lv": int(item["lv"]),
                "pos": item["pos"].strip(),
            }
            if nkey in phrases_by_id:
                phrases_by_id[nkey] = pick_better_phrase(phrases_by_id[nkey], entry)
                phrases_by_id[nkey]["clean"] = make_clean_phrase(phrases_by_id[nkey]["w"])
                phrases_by_id[nkey]["ascii"] = to_ascii(phrases_by_id[nkey]["clean"])
            else:
                phrases_by_id[nkey] = entry

    # Deterministic anti-interference ordering within (lv, t):
    # We keep lv 1 -> lv 2 -> lv 3 progression, mixing words and phrases naturally later,
    # and hash each id so neighboring A-Z words never clump on Day 1.
    def sort_bucket(items):
        return sorted(items, key=lambda x: hashlib.sha256(x["id"].encode("utf-8")).hexdigest())

    ordered_words = []
    ordered_phrases = []
    for lv in (1, 2, 3):
        ordered_words.extend(sort_bucket([x for x in words_by_id.values() if x["lv"] == lv]))
        ordered_phrases.extend(sort_bucket([x for x in phrases_by_id.values() if x["lv"] == lv]))

    # Assign unified `ord` per item within its own sequence, or interleaved?
    # Let's assign sequential `ord` so session engine can pick unseen words/phrases independently by ord!
    for i, item in enumerate(ordered_words):
        item["ord"] = i
    for i, item in enumerate(ordered_phrases):
        item["ord"] = i

    master = ordered_words + ordered_phrases
    os.makedirs(os.path.dirname(OUT_MASTER), exist_ok=True)
    with open(OUT_MASTER, "w", encoding="utf-8") as f:
        json.dump(master, f, ensure_ascii=False, indent=1)

    os.makedirs(BATCH_IN_DIR, exist_ok=True)
    for old in glob.glob(os.path.join(BATCH_IN_DIR, "batch_*.json")):
        os.remove(old)

    batches = []
    for i in range(0, len(ordered_words), BATCH_SIZE):
        batches.append(ordered_words[i : i + BATCH_SIZE])
    for i in range(0, len(ordered_phrases), BATCH_SIZE):
        batches.append(ordered_phrases[i : i + BATCH_SIZE])

    for idx, b in enumerate(batches):
        bpath = os.path.join(BATCH_IN_DIR, f"batch_{idx:03d}.json")
        with open(bpath, "w", encoding="utf-8") as f:
            json.dump(b, f, ensure_ascii=False, indent=1)

    print(
        f"Master prepared: {len(ordered_words)} words, {len(ordered_phrases)} phrases, "
        f"total={len(master)}, batches={len(batches)}"
    )


if __name__ == "__main__":
    main()
