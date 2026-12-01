#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Regenera a Segond (207) do USFM cru do cache com o _clean corrigido e
substitui os membros bible_207_* do tarball fr. Idempotente."""
import io
import json
import re
import sys
import tarfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from ebible_to_piano import process_translation  # noqa: E402
from translations import V2_TRANSLATIONS  # noqa: E402

import hashlib  # noqa: E402

DIR = HERE.parents[1] / "data" / "json_db" / "bible_multilingue"
T = next(t for t in V2_TRANSLATIONS if t.id_bible_version == 207)
rep = process_translation(T, HERE / "out", HERE / "cache")
assert not rep["problems"], rep["problems"]
print(f"regenerado: {rep['books']} livros, {rep['chapters']} caps, {rep['verses']} versos")

# out/bible_cache/bible_207_{book}_{ch}.json → índice
OUT = HERE / "out" / "bible_cache"
fresh = {}
for p in OUT.glob("bible_207_*.json"):
    fresh[p.name] = json.loads(p.read_text(encoding="utf-8"))
print(f"membros novos: {len(fresh)}")

DST = DIR / "fr_bible_chapters.tar.gz"
members = []
replaced = 0
with tarfile.open(DST, "r:gz") as tf:
    for m in tf.getmembers():
        if m.name.startswith("bible_207_") and m.name in fresh:
            raw = json.dumps(fresh[m.name], ensure_ascii=False, separators=(",", ":")).encode()
            replaced += 1
        elif m.isfile():
            raw = tf.extractfile(m).read()
        else:
            raw = None
        members.append((m.name, raw))

with tarfile.open(DST, "w:gz") as tf:
    for name, raw in members:
        info = tarfile.TarInfo(name)
        info.mtime = 0
        info.mode = 0o644
        if raw is not None:
            info.size = len(raw)
            tf.addfile(info, io.BytesIO(raw))

h = hashlib.sha256(DST.read_bytes()).hexdigest()
SHA = DIR / "fr_bible_catalog.sha256"
lines = [l for l in SHA.read_text(encoding="utf-8").splitlines() if "fr_bible_chapters" not in l]
lines.append(f"{h}  fr_bible_chapters.tar.gz")
SHA.write_text("\n".join(sorted(lines)) + "\n", encoding="utf-8")
print(f"substituídos: {replaced} membros; sha256 atualizado")
