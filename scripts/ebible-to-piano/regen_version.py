#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Regenera o membro alvo (id de versão v2) do USFM cru do cache com o _clean
atualizado e substitui no tarball do idioma. Idempotente.
Uso: regen_version.py <version_id> <lang>   (ex.: 201 en)"""
import io
import json
import sys
import tarfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from ebible_to_piano import process_translation  # noqa: E402
from translations import V2_TRANSLATIONS  # noqa: E402

import hashlib  # noqa: E402

VID = int(sys.argv[1])
LANG = sys.argv[2]
T = next(t for t in V2_TRANSLATIONS if t.id_bible_version == VID)
rep = process_translation(T, HERE / "out", HERE / "cache")
assert not rep["problems"], rep["problems"]
print(f"regenerado v{VID}: {rep['books']} livros, {rep['chapters']} caps, {rep['verses']} versos")

OUT = HERE / "out" / "bible_cache"
fresh = {p.name: json.loads(p.read_text(encoding="utf-8")) for p in OUT.glob(f"bible_{VID}_*.json")}

DIR = HERE.parents[1] / "data" / "json_db" / "bible_multilingue"
DST = DIR / f"{LANG}_bible_chapters.tar.gz"
members = []
replaced = 0
with tarfile.open(DST, "r:gz") as tf:
    for m in tf.getmembers():
        if m.isfile() and m.name.startswith(f"bible_{VID}_") and m.name in fresh:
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
SHA = DIR / f"{LANG}_bible_catalog.sha256"
lines = [l for l in SHA.read_text(encoding="utf-8").splitlines() if f"{LANG}_bible_chapters" not in l]
lines.append(f"{h}  {LANG}_bible_chapters.tar.gz")
SHA.write_text("\n".join(sorted(lines)) + "\n", encoding="utf-8")
print(f"substituídos: {replaced} membros; sha256 atualizado")
