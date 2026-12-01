#!/usr/bin/env python3
"""Substitui name/abbreviation dos catálogos {lang}_bible_book.json da v1
pelos nomes curtos do USFM (\\toc2 = nome curto, \\toc3 = sigla).

Repro 29/11/2026: WEB en mostrava "The First Book of Moses, Commonly
Called Genesis" no seletor de livros; RV1909 es em caps ("LIBRO PRIMERO
DE MOISÉS..."). Os \\toc1 das fontes são títulos longos de rodapé.

Uso: python3 shorten_book_names.py            (en WEB + es RV1909)
"""
import json
import re
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
DIR = HERE.parents[1] / "data" / "json_db" / "bible_multilingue"

# order dos livros por \\toc: usamos book_number (1..66) como chave
BOOK_RE = re.compile(r"^\\toc2\s+(.+?)\s*$", re.M)
ABBR_RE = re.compile(r"^\\toc3\s+(.+?)\s*$", re.M)

# arquivo USFM dentro do zip: 02-GENxxx.usfm → mapear para book_number via
# ordem canônica dos 66 (o nome do arquivo carrega o ordinal do livro? não:
# o prefixo 01- é ordem alfabética). Usamos \\toc3 Gen/Ex para validar via
# tabela canônica de 3 letras.
# USFM book codes padrão (eBible): siglas toc3 canônicas na ordem 1..66
CANON = ["Gen","Exo","Lev","Num","Deu","Jos","Jdg","Rut","1Sa","2Sa","1Ki","2Ki",
         "1Ch","2Ch","Ezr","Neh","Est","Job","Psa","Pro","Ecc","Sng","Isa","Jer",
         "Lam","Eze","Dan","Hos","Jol","Amo","Oba","Jon","Mic","Nah","Hab","Zep",
         "Hag","Zec","Mal","Mat","Mrk","Luk","Jhn","Act","Rom","1Co","2Co","Gal",
         "Eph","Php","Col","1Th","2Th","1Ti","2Ti","Tit","Phm","Heb","Jas","1Pe",
         "2Pe","1Jn","2Jn","3Jn","Jud","Rev"]

# mapas alternativos (fontes variam a sigla)
ALT = {"Gen":["Gn"],"Mrk":["Mar","Mr","Mc"],"Jhn":["Joh","Jn"],
       "Psa":["Ps","Psm","Sal","Salmo"],"Sng":["Son","Cnt"],"Jud":["Jde","Jd"],
       "Nah":["Nam"],"Exo":["Ex"],"Lev":["Lv"],"Num":["Nm"],"Deu":["Dt"],
       "Jos":["Js"],"Jdg":["Jc"],"Rut":["Rt"],"1Ki":["1R"],"2Ki":["2R"],
       "1Sa":["1S"],"2Sa":["2S"],"1Ch":["1Cr"],"2Ch":["2Cr"],
       "1Co":["1Cor"],"2Co":["2Cor"],"Eph":["Ef"],"Php":["Flp","Fil"],
       "Tit":["Tt"],"Jas":["Tg","Snt"],"1Pe":["1P"],"2Pe":["2P"],
       "Rev":["Ap","Rev"],"Isa":["Is"],"Jer":["Jr"],"Eze":["Ez","Ezk"],
       "Dan":["Dn"],"Hos":["Os"],"Amo":["Am"],"Oba":["Ob"],"Jon":["Jn"],
       "Mic":["Mi"],"Zep":["So"],"Zec":["Zc"],"Mal":["Ml"],
       "Mat":["Mt"],"Luk":["Lc","Luc"],"Rom":["Ro","Rm"],"Gal":["Gá","Gal"],
       "Col":["Cl"],"Heb":["Hb","Hebr"],"Jhn2":["Jua"]}


def short_names(zip_path: Path) -> dict[int, tuple[str, str | None]]:
    """{(book_number): (name=toc2, abbr=toc3|None)} — casa por sigla canônica.
    Fontes sem toc3 (spaRV1909) devolvem abbr=None; a sigla existente é mantida."""
    out: dict[int, tuple[str, str | None]] = {}
    with zipfile.ZipFile(zip_path) as zf:
        for name in zf.namelist():
            if not name.lower().endswith(".usfm"):
                continue
            text = zf.read(name).decode("utf-8", errors="replace")
            m_abbr = ABBR_RE.search(text)
            m_name = BOOK_RE.search(text)
            if not m_name:
                continue
            abbr = m_abbr.group(1).strip() if m_abbr else None
            # casa pelo código do filename (NN-CODExxx.usfm) quando toc3 falta
            stem = name.split("/")[-1]
            code = stem[stem.find("-") + 1 : stem.find("-") + 4]
            key = None
            for i, canon in enumerate(CANON, start=1):
                cands = [canon] + ALT.get(canon, [])
                if abbr in cands or code.upper() in [c.upper() for c in cands]:
                    key = i
                    break
            if key is None:
                continue
            out[key] = (m_name.group(1).strip(), abbr)
    return out


def apply(lang: str, names: dict[int, tuple[str, str | None]]) -> None:
    path = DIR / f"{lang}_bible_book.json"
    books = json.loads(path.read_text(encoding="utf-8"))
    changed = 0
    for b in books:
        short = names.get(b["book_number"])
        if short and b["name"] != short[0]:
            b["name"] = short[0]
            if short[1]:
                b["abbreviation"] = short[1]
            changed += 1
    missing = [b["book_number"] for b in books if b["book_number"] not in names]
    if missing:
        raise SystemExit(f"{lang}: {len(missing)} livros sem toc2/toc3: {missing[:8]}")
    path.write_text(json.dumps(books, ensure_ascii=False, separators=(",", ":")), "utf-8")
    print(f"{lang}: {changed} livros com nome/abbr atualizados ({len(books)} total)")


if __name__ == "__main__":
    apply("en", short_names(HERE / "cache" / "engwebp_usfm.zip"))
    apply("es", short_names(HERE / "cache" / "spaRV1909_usfm.zip"))
