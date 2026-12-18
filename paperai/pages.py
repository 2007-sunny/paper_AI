"""把區塊對應到原始 PDF 的頁碼（從 0 起算，與 Marker 的 page_id 相同）。

Marker 的 Markdown 沒有頁碼，依序使用三種線索：
1. 圖片檔名（_page_376_Figure_0.jpeg）
2. meta.json 目錄中標題所在的頁
3. 段落文字與 PDF 各頁文字的單字重疊率
並限制頁碼只能往後（閱讀順序），找不到線索的區塊沿用前一個區塊的頁碼。
"""
import json
import re
import unicodedata
from pathlib import Path

_IMAGE_PAGE_RE = re.compile(r"_page_(\d+)_")
_WORD_RE = re.compile(r"[a-z]{3,}")
MATCH_THRESHOLD = 0.5   # 區塊單字出現在該頁的比例
LOOKAHEAD = 4           # 從目前頁往後找幾頁


def word_list(text: str) -> list:
    # 去掉 LaTeX 與 HTML，只比對一般英文單字；ﬁ 等連字在 PDF 文字層和 Marker 的寫法不同
    text = unicodedata.normalize("NFKC", text.lower())
    return _WORD_RE.findall(re.sub(r"\$[^$]*\$|<[^>]+>|\\[a-zA-Z]+", " ", text))


def _words(text: str) -> set:
    return set(word_list(text))


def _block_text(block: dict) -> str:
    if "items" in block:
        return " ".join(block["items"])
    if "units" in block:
        return " ".join(s["en"] for unit in block["units"] for s in unit)
    return block.get("source", "")


def _toc_entries(meta_path) -> list:
    """目錄依出現順序的 (標題單字, 頁碼)；同名標題（如每節的 Exercises）會出現多次，必須依序使用。"""
    try:
        with open(meta_path, "r", encoding="utf-8") as f:
            toc = json.load(f).get("table_of_contents", [])
    except Exception:
        return []
    return [(_title_key(t["title"]), t["page_id"]) for t in toc if t.get("title") and "page_id" in t]


def _title_key(title: str) -> str:
    """標題比對用：去掉 Markdown 與標點，保留數字（區分 EXAMPLE 10.1.1 與 10.3.2）。"""
    return re.sub(r"[^a-z0-9]", "", re.sub(r"<[^>]+>|\*", "", title.lower()))


def _take_toc_page(toc: list, key: str, current: int):
    """取出第一個標題相符、且頁碼不早於目前頁的目錄項目。"""
    for i, (title, page) in enumerate(toc):
        if title == key and page >= current:
            del toc[:i + 1]
            return page
    return None


def _page_range(meta_path, blocks) -> list:
    """文件涵蓋的 PDF 頁碼（meta 的 page_stats 最準確）。"""
    try:
        with open(meta_path, "r", encoding="utf-8") as f:
            pages = sorted(p["page_id"] for p in json.load(f).get("page_stats", []))
        if pages:
            return pages
    except Exception:
        pass
    found = [int(m) for b in blocks for m in _IMAGE_PAGE_RE.findall(b.get("source", ""))]
    return list(range(min(found), max(found) + 1)) if found else [0]


TEXTLESS_WORDS = 5  # 文字層少於這麼多個單字就當作沒有文字層（掃描檔），改用 OCR 快取的文字


def ocr_cache_lines(ocr_dir, page: int) -> list:
    """OCR 快取裡這一頁的文字行；沒有快取時回傳空清單。"""
    try:
        saved = json.loads((Path(ocr_dir) / f"{page}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    lines = saved["lines"] if isinstance(saved, dict) else saved
    return [line[4] for line in lines if line[4].strip()]


def ocr_cache_words(ocr_dir, page: int):
    """OCR 快取（output/<名稱>/ocr/<頁>.json）裡這一頁的單字；沒有快取時回傳 None。"""
    if not ocr_dir:
        return None
    try:
        saved = json.loads((Path(ocr_dir) / f"{page}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    lines = saved["lines"] if isinstance(saved, dict) else saved
    return _words(" ".join(line[4] for line in lines))


def _pdf_page_words(pdf_path, pages: list, ocr_dir=None, missing: list = None) -> dict:
    """每頁的單字。沒有文字層的頁改用 OCR 快取；兩者都沒有的頁記進 missing（OCR 補上後要重新分配頁碼）。"""
    import pypdfium2 as pdfium  # Marker 的依賴
    pdf = pdfium.PdfDocument(str(pdf_path))
    try:
        result = {}
        for p in pages:
            if p >= len(pdf):
                continue
            words = _words(pdf[p].get_textpage().get_text_bounded())
            if len(words) < TEXTLESS_WORDS:
                ocr = ocr_cache_words(ocr_dir, p)
                if ocr is not None:
                    words = ocr
                elif missing is not None:
                    missing.append(p)
            result[p] = words
        return result
    finally:
        pdf.close()


def assign_pages(blocks: list, meta_path, pdf_path=None, pages: list = None, ocr_dir=None, missing: list = None) -> list:
    """回傳文件涵蓋的頁碼清單，並在每個區塊寫入 block["page"]；分段轉檔時由 pages 指定範圍。

    掃描檔沒有文字層，比不出頁碼時所有區塊都會留在第一頁；ocr_dir 有該頁的 OCR 快取就改用 OCR 文字比對。
    missing 收集沒有文字也沒有 OCR 的頁。
    """
    pages = pages or _page_range(meta_path, blocks)
    toc = _toc_entries(meta_path)
    page_words = {}
    if pdf_path:
        try:
            page_words = _pdf_page_words(pdf_path, pages, ocr_dir, missing)
        except Exception as e:
            print(f"    [WARNING] 無法讀取 PDF 文字（{e}），頁碼只依圖片與標題判斷")

    current = pages[0]
    for block in blocks:
        text = _block_text(block)
        page = None
        m = _IMAGE_PAGE_RE.search(block.get("source", ""))
        if block["type"] == "image" and m:
            page = int(m.group(1))
        elif block["type"] == "heading" and _title_key(text):
            page = _take_toc_page(toc, _title_key(text), current)
        if page is None and page_words:
            words = _words(text)
            if len(words) >= 3:
                def score(p):
                    return len(words & page_words.get(p, set())) / len(words)
                stay = score(current)
                candidates = [p for p in pages if current < p <= current + LOOKAHEAD]
                # 分數相同時取較近的頁；只有明顯比目前頁更符合才換頁（常見單字到處都有）
                best_score, best_page = max(((score(p), -p) for p in candidates), default=(0, -current))
                # 書眉（PHYSICAL REVIEW LETTERS）在後面每一頁都有，不能拿來換頁：current 只會往後走，
                # 被推到後面之後的區塊再也回不來（Linsay 第 1 頁的內文全被推到重疊頁而丟掉）
                # 書眉很短、而且在好幾頁幾乎完全符合；一般段落只是常用字重疊，不算
                running_header = len(words) <= 8 and sum(score(p) >= 0.9 for p in candidates) >= 3
                if best_score >= MATCH_THRESHOLD and best_score > stay + 0.1 and not running_header:
                    page = -best_page
        if page is not None and page >= current:
            current = page
        block["page"] = current
    return pages
