# 作者：Claude Opus 5.5（PaperAI 維護），20261128
"""解說檔（docs/explanations.md，explanation/1）：掃描 notes/ 資料夾、解析 front matter、轉成側邊欄用的 HTML。

PaperAI 對這個資料夾只讀不寫；寫入由引用 MCP 負責。解說的身分是 front matter 的 id，檔名與資料夾只是給人看的。
"""
import html
import re
import threading
from pathlib import Path

import yaml

from . import config, library
from .render import render_markdown

FORMAT = "explanation/1"
ID_RE = re.compile(r"exp_[0-9a-f]{8}")
_FOOTNOTE_DEF = re.compile(r"^\[\^(\d+)\]:.*$", re.MULTILINE)  # 註腳定義給 Obsidian 看，PaperAI 用 front matter 的 citations
_FOOTNOTE_REF = re.compile(r"\[\^(\d+)\]")
_CITE_TOKEN = "QQQNOTECITE{}ZZZ"
_CITE_TOKEN_RE = re.compile(r"QQQNOTECITE(\d+)ZZZ")
# Obsidian callout：> [!note] 標題，渲染後是 blockquote 的第一段
_CALLOUT_RE = re.compile(r"<blockquote>\n<p>\[!(\w+)\]\s*([^\n<]*)(\n|</p>)")

_cache = {}  # path → (mtime_ns, size, entry)
_lock = threading.Lock()


def notes_root() -> Path:
    return config.NOTES_ROOT


def _split(text: str):
    """回傳 (front matter dict, 本文)；沒有 front matter 或 YAML 錯誤時丟 ValueError。"""
    text = text.lstrip("﻿")
    if not text.startswith("---"):
        raise ValueError("沒有 front matter")
    end = re.search(r"^---[ \t]*$", text[3:], re.MULTILINE)
    if not end:
        raise ValueError("front matter 沒有結尾的 ---")
    try:
        meta = yaml.safe_load(text[3:3 + end.start()]) or {}
    except yaml.YAMLError as e:
        raise ValueError(f"YAML 格式錯誤：{getattr(e, 'problem', e)}")
    if not isinstance(meta, dict):
        raise ValueError("front matter 不是欄位表")
    return meta, text[3 + end.end():].lstrip("\n")


def _bbox(value):
    if isinstance(value, (list, tuple)) and len(value) == 4:
        try:
            box = [float(v) for v in value]
        except (TypeError, ValueError):
            return None
        if box[2] > box[0] and box[3] > box[1]:
            return box
    return None


def _citations(raw) -> dict:
    out = {}
    if not isinstance(raw, dict):
        return out
    for key, c in raw.items():
        if not isinstance(c, dict):
            continue
        try:
            n, page = int(key), int(c.get("page"))
        except (TypeError, ValueError):
            continue
        if page < 1:
            continue
        # doc／pdf 只在引用到主文件以外的文件時才有
        doc = c.get("doc") if isinstance(c.get("doc"), str) else None
        pdf = str(c.get("pdf")) if c.get("pdf") else None
        out[n] = {"page": page, "bbox": _bbox(c.get("bbox")), "quote": str(c.get("quote") or "")[:500],
                  "verified": "exact" if c.get("verified") == "exact" else "page_only", "doc": doc, "pdf": pdf}
    return out


def _external(c) -> bool:
    return bool(c["doc"] or c["pdf"])


def _parse(path: Path) -> dict:
    entry = {"file": path.relative_to(notes_root()).as_posix(), "error": None}
    try:
        meta, body = _split(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as e:
        return {**entry, "error": str(e)}
    if meta.get("paperai") != FORMAT:
        return {**entry, "error": f"不認得的格式版本：{meta.get('paperai')!r}（應為 {FORMAT}）"}
    nid = str(meta.get("id") or "")
    if not ID_RE.fullmatch(nid):
        return {**entry, "error": "id 格式應為 exp_ 加 8 個十六進位字元"}
    pages = meta.get("pages") if isinstance(meta.get("pages"), list) else []
    citations = _citations(meta.get("citations"))
    # pages 是主文件的頁；引用到其他文件的頁在 for_doc 依文件另外算
    pages = sorted({int(p) for p in pages if isinstance(p, int) and p >= 1}
                   | {c["page"] for c in citations.values() if not _external(c)})
    return {**entry, "id": nid, "title": str(meta.get("title") or path.stem), "question": str(meta.get("question") or ""),
            "doc": meta.get("doc") if isinstance(meta.get("doc"), str) else None,
            "pdf": str(meta.get("pdf") or ""), "pages": pages, "updated": str(meta.get("updated") or meta.get("created") or ""),
            "citations": citations, "body": body}


def scan() -> list:
    """讀取 notes/ 底下所有 .md；只重讀修改時間或大小變了的檔案。不跟隨符號連結到資料夾外。"""
    root = notes_root()
    if not root.is_dir():
        return []
    real_root = root.resolve()
    entries, seen = [], set()
    with _lock:
        for path in sorted(root.rglob("*.md")):
            if path.name.startswith(".") or not path.is_file():
                continue  # .<檔名>.tmp 等暫存檔
            try:
                if not path.resolve().is_relative_to(real_root):
                    continue
                st = path.stat()
            except OSError:
                continue
            seen.add(path)
            hit = _cache.get(path)
            if not hit or hit[0] != st.st_mtime_ns or hit[1] != st.st_size:
                hit = (st.st_mtime_ns, st.st_size, _parse(path))
                _cache[path] = hit
            entries.append({**hit[2], "mtime": hit[0]})
        for gone in set(_cache) - seen:
            del _cache[gone]
    return entries


def _same_pdf(a: str, b) -> bool:
    if not a or not b:
        return False
    try:
        return Path(a).resolve() == Path(b).resolve()
    except OSError:
        return False


def for_doc(name: str) -> list:
    """跟這份文件有關的解說：主文件是它，或有引用到它。比對 doc 名稱或 PDF 路徑
    （頁碼範圍文件 `_p374-423` 也看得到整本的解說，頁碼都是絕對頁碼）。回傳的 pages 換成這份文件的頁。
    格式錯誤的檔案只在資料夾名稱相同時列出。"""
    pdf = library.source_pdf(name)
    is_this = lambda doc, path: doc == name or _same_pdf(path, pdf)
    out = []
    for e in scan():
        if e["error"]:
            if e["file"].split("/")[0] == name:
                out.append(e)
            continue
        main = is_this(e["doc"], e["pdf"])
        here = {n: c for n, c in e["citations"].items()
                if (is_this(c["doc"], c["pdf"]) if _external(c) else main)}
        cited = {c["page"] for c in here.values()}
        if main or cited:
            # marks：這份文件上被引用的位置，前端在 PDF 上畫標記，點了打開解說並捲到這個引用
            marks = [{"n": n, "page": c["page"], "bbox": c["bbox"]} for n, c in here.items() if c["bbox"]]
            out.append({**e, "pages": sorted(set(e["pages"] if main else []) | cited), "main": main, "marks": marks})
    return out


def jump_targets(e: dict) -> dict:
    """每個引用要跳去的文件：書庫名稱（有的話）和 PDF 路徑。書庫裡沒有時前端改走 ?pdf= 的確認加入流程。"""
    by_path = {}
    for n, s in library.list_sources().items():
        if s.get("pages"):
            continue  # 頁碼範圍文件對應到整本，跳到整本那份
        try:
            by_path.setdefault(Path(s["pdf_path"]).resolve(), n)
        except OSError:
            pass

    def lookup(doc, pdf):
        if doc:
            return doc
        try:
            return by_path.get(Path(pdf).resolve()) if pdf else None
        except OSError:
            return None

    main = lookup(e["doc"], e["pdf"])
    return {n: ({"doc": lookup(c["doc"], c["pdf"]), "pdf": c["pdf"]} if _external(c) else {"doc": main, "pdf": e["pdf"]})
            for n, c in e["citations"].items()}


def summary(e: dict) -> dict:
    keys = ("id", "file", "error", "title", "question", "pages", "updated", "mtime", "main", "marks")
    return {k: e.get(k) for k in keys}


def find(nid: str):
    if not ID_RE.fullmatch(nid):
        return None
    return next((e for e in scan() if e.get("id") == nid), None)


def render(e: dict) -> str:
    """本文轉 HTML：HTML 標籤只當文字；[^n] 換成引用按鈕（citations 沒有的編號保留原文）；callout 加上樣式。"""
    body = _FOOTNOTE_DEF.sub("", e["body"])
    body = _FOOTNOTE_REF.sub(lambda m: _CITE_TOKEN.format(m.group(1)), body)
    out = render_markdown(body, safe=True)

    def cite(m):
        n = int(m.group(1))
        c = e["citations"].get(n)
        if not c:
            return f"[^{n}]"
        cls = "note-cite" + ("" if c["verified"] == "exact" else " page-only")
        return f'<button type="button" class="{cls}" data-cite="{n}">{n}</button>'

    out = _CITE_TOKEN_RE.sub(cite, out)

    def callout(m):
        kind, title, tail = m.group(1).lower(), m.group(2).strip(), m.group(3)
        head = f'<blockquote class="callout callout-{html.escape(kind)}"><p class="callout-title">{title or html.escape(kind)}</p>'
        return head + ("<p>" if tail == "\n" else "")

    return _CALLOUT_RE.sub(callout, out)
