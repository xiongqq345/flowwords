#!/usr/bin/env python3
"""Compile enriched batches + master list into compact data/vocab.json and data/placement.json,
or verify existing compiled files with --verify."""

import argparse
import glob
import hashlib
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MASTER_PATH = os.path.join(ROOT, "data", "master_list.json")
BATCH_OUT_DIR = os.path.join(ROOT, "data", "batches")
PLACEMENT_IN = os.path.join(ROOT, "data", "lists", "placement.json")
VOCAB_OUT = os.path.join(ROOT, "data", "vocab.json")
PLACEMENT_OUT = os.path.join(ROOT, "data", "placement.json")
REPAIR_OUT = os.path.join(ROOT, "data", "repair_needed.json")


def check_item(item: dict) -> list[str]:
    errs = []
    for k in ("id", "w", "clean", "t", "pos", "cn", "ex", "ex_ans", "ex_cn", "tip"):
        if not str(item.get(k, "")).strip():
            errs.append(f"empty:{k}")
    if item.get("lv") not in (1, 2, 3):
        errs.append("bad:lv")
    if not isinstance(item.get("ord"), int):
        errs.append("bad:ord")
    if item.get("t") == "w" and not str(item.get("ipa", "")).strip():
        errs.append("empty:ipa")
    col = item.get("col")
    if not isinstance(col, list) or len([c for c in col if str(c).strip()]) < 2:
        errs.append("bad:col")
    ex = str(item.get("ex", ""))
    ex_ans = str(item.get("ex_ans", "")).strip()
    if ex and ex_ans and ex_ans.lower() not in ex.lower():
        errs.append("ex_ans_not_in_ex")
    clean = str(item.get("clean", ""))
    if re.search(r"\b(sb|sth)\b", clean, re.I):
        errs.append("clean_placeholder_leak")
    return errs


def build_placement():
    pl = json.load(open(PLACEMENT_IN, encoding="utf-8"))
    all_cns = [w["cn"] for b in pl["bands"] for w in b["words"] if w.get("cn")]
    for bi, b in enumerate(pl["bands"]):
        # Prefer distractors from nearby bands so options are plausible
        pool = []
        for offset in (0, 1, -1, 2, -2, 3, -3):
            idx = bi + offset
            if 0 <= idx < len(pl["bands"]):
                pool.extend(w["cn"] for w in pl["bands"][idx]["words"])
        pool.extend(all_cns)
        for item in b["words"]:
            seed = hashlib.sha256(item["w"].encode("utf-8")).hexdigest()
            seen = {item["cn"]}
            distractors = []
            # Deterministic offset selection
            start = int(seed[:8], 16) % len(pool)
            for step in range(len(pool)):
                cand = pool[(start + step * 7) % len(pool)]
                if cand not in seen and len(cand) <= 14:
                    seen.add(cand)
                    distractors.append(cand)
                if len(distractors) == 3:
                    break
            item["d"] = distractors
    with open(PLACEMENT_OUT, "w", encoding="utf-8") as f:
        json.dump(pl, f, ensure_ascii=False, separators=(",", ":"))
    return pl


def build():
    master = json.load(open(MASTER_PATH, encoding="utf-8"))
    enriched_by_id = {}
    for path in sorted(glob.glob(os.path.join(BATCH_OUT_DIR, "batch_*.json"))):
        for item in json.load(open(path, encoding="utf-8")):
            if isinstance(item, dict) and item.get("id"):
                enriched_by_id[item["id"]] = item

    compiled = []
    bad_items = []
    seen_ids = set()
    for src in master:
        eid = src["id"]
        if eid in seen_ids:
            bad_items.append({"src": src, "errs": ["duplicate_id"]})
            continue
        seen_ids.add(eid)
        enr = enriched_by_id.get(eid)
        if not enr:
            bad_items.append({"src": src, "errs": ["missing_enrichment"]})
            continue
        merged = {
            "id": src["id"],
            "w": src["w"],
            "clean": src["clean"],
            "ascii": src.get("ascii", src["clean"]),
            "t": src["t"],
            "lv": src["lv"],
            "ord": src["ord"],
            "pos": src["pos"],
            "ipa": str(enr.get("ipa", "")).strip(),
            "cn": str(enr.get("cn", "")).strip(),
            "col": [str(c).strip() for c in (enr.get("col") or []) if str(c).strip()][:3],
            "ex": str(enr.get("ex", "")).strip(),
            "ex_ans": str(enr.get("ex_ans", "")).strip(),
            "ex_cn": str(enr.get("ex_cn", "")).strip(),
            "tip": str(enr.get("tip", "")).strip(),
        }
        errs = check_item(merged)
        if errs:
            bad_items.append({"src": src, "item": merged, "errs": errs})
        else:
            compiled.append(merged)

    if bad_items:
        with open(REPAIR_OUT, "w", encoding="utf-8") as f:
            json.dump(bad_items, f, ensure_ascii=False, indent=1)
        print(
            f"INCOMPLETE: {len(compiled)} valid, {len(bad_items)} bad/missing (saved to {REPAIR_OUT})",
            file=sys.stderr,
        )
        sys.exit(2)

    if os.path.exists(REPAIR_OUT):
        os.remove(REPAIR_OUT)

    with open(VOCAB_OUT, "w", encoding="utf-8") as f:
        json.dump(compiled, f, ensure_ascii=False, separators=(",", ":"))

    build_placement()
    words = sum(1 for x in compiled if x["t"] == "w")
    phrases = sum(1 for x in compiled if x["t"] == "p")
    sz_kb = os.path.getsize(VOCAB_OUT) / 1024
    print(f"Built data/vocab.json: {words} words + {phrases} phrases = {len(compiled)} entries ({sz_kb:.1f} KB)")


def verify():
    if not os.path.exists(VOCAB_OUT) or not os.path.exists(PLACEMENT_OUT):
        print("Missing data/vocab.json or data/placement.json", file=sys.stderr)
        sys.exit(1)
    vocab = json.load(open(VOCAB_OUT, encoding="utf-8"))
    pl = json.load(open(PLACEMENT_OUT, encoding="utf-8"))

    seen_ids = set()
    failures = []
    words = 0
    phrases = 0
    for item in vocab:
        if item["id"] in seen_ids:
            failures.append((item["id"], ["duplicate_id"]))
        seen_ids.add(item["id"])
        errs = check_item(item)
        if errs:
            failures.append((item["id"], errs))
        if item.get("t") == "w":
            words += 1
        elif item.get("t") == "p":
            phrases += 1

    pl_total = sum(len(b["words"]) for b in pl.get("bands", []))
    pl_bad = [
        w["w"]
        for b in pl.get("bands", [])
        for w in b["words"]
        if not w.get("cn") or len(w.get("d", [])) < 3
    ]

    print(
        f"Verify summary: words={words}, phrases={phrases}, total={len(vocab)}, "
        f"failures={len(failures)}, placement_words={pl_total}, pseudo={len(pl.get('pseudo', []))}, "
        f"placement_bad={len(pl_bad)}"
    )
    if failures:
        print("Sample failures:", failures[:10], file=sys.stderr)
        sys.exit(1)
    if words < 3400 or phrases < 500 or pl_bad:
        print("Threshold check failed!", file=sys.stderr)
        sys.exit(1)
    print("ALL DATA CHECKS PASSED 100%")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    if args.verify:
        verify()
    else:
        build()
        verify()
