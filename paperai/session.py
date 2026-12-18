# 最後修改：Claude Opus 5.5（PaperAI 維護），20261103
"""本機服務的背景工作：文件工作階段、分段轉檔、細翻排程與事件推送。

單一 Worker 執行緒處理所有 GPU 工作，而且只處理有人正在閱讀的文件：
細翻模式 auto 依序處理目前頁與後面幾頁，缺少分段就先轉檔，再細翻這一頁，離開後不再排隊；
ctrl 只處理按過 Ctrl 的段落；off 完全不用 GPU；ahead（背景預先處理）前景同 auto，
空閒時從閱讀位置往後解析整份文件（不在背景細翻），另有一條 OCR 執行緒（只用 CPU）替掃描頁做 OCR。
粗翻由 API 執行緒即時處理，不經過這裡。細翻完成後以事件通知閱讀器（SSE），並定期寫回 knowledge JSON。
"""
import copy
import json
import re
import threading
import time
import traceback
import unicodedata
from pathlib import Path

from . import config, library
from .blocks import TRANSLATABLE_TYPES, parse_blocks
from .convert import CHUNK_PAGES, OVERLAP_PAGES, ChunkCancelled, ChunkTimeout, chunk_start, make_parser
from .llm import save_json_atomic, unload_model
from .pages import _block_text, _words, assign_pages, word_list
from .pipeline import build_knowledge, prepare, restore_translations
from .rough import ensure_ocr, fix_font, needs_ocr
from .translator import TranslationCache, translate_block, untranslated

SAVE_INTERVAL = 5.0     # 翻譯中最多每幾秒寫回一次 knowledge JSON
ERROR_BACKOFF = 30.0    # 模型呼叫失敗後暫停幾秒再試（例如 Ollama 沒開）
MATCH_PARAGRAPH = 0.7   # PDF 段落的單字出現在 Marker 區塊的比例
EDGE_WORDS = 8          # 擷取內容時，用選取開頭與結尾各幾個單字定位區塊
_MD_MATH_RE = re.compile(r"\$\$.+?\$\$|\$[^$\n]+\$", re.S)
_MD_CHUNK_RE = re.compile(r"\$\$.+?\$\$|\$[^$\n]+\$|\S+", re.S)  # 以空白分開的片段，公式算一段
_LETTERS_RE = re.compile(r"[^\W\d_]+")
_CHUNK_ID_RE = re.compile(r"c(\d+)b(\d+)$")


def _md_words(md: str) -> list:
    """Markdown 裡公式以外的單字與位置 [(單字, 開始, 結束)]；單字規則同 word_list。"""
    masked = _MD_MATH_RE.sub(lambda m: " " * len(m.group()), md)
    return [(w, m.start(), m.end()) for m in _LETTERS_RE.finditer(masked) for w in word_list(m.group())]


def _trim_to_selection(md: str, text: str):
    """把擷取到的整段 Markdown 裁到選取範圍；找不到選取的開頭或結尾時回傳 None（交回整段）。

    PDF 文字和 Markdown 只有一般單字對得上（公式在 Markdown 是 LaTeX），所以先用前後幾個單字定位，
    再依選取開頭／結尾在第一個與最後一個單字外面還有幾個片段（|Im|、τm、句點），往外多包幾個 Markdown 片段。
    """
    sel, spans = word_list(text), _md_words(md)
    if not sel or not spans:
        return None
    words = [w for w, _, _ in spans]

    def find(seq, near=None):
        hits = [i for i in range(len(words) - len(seq) + 1) if words[i:i + len(seq)] == seq]
        if not hits:
            return None
        return hits[0] if near is None else min(hits, key=lambda i: abs(i - near))

    start = first = None
    for skip in range(min(3, len(sel))):  # 開頭幾個字可能是換行斷字（volt-age），往後試
        for k in [k for k in ((3, 2) if len(sel) - skip >= 2 else (1,)) if k <= len(sel) - skip]:
            i = find(sel[skip:skip + k])
            if i is not None:
                start, first = i, sel[skip]
                break
        if start is not None:
            break
    end = last = None
    for skip in range(min(3, len(sel))):
        for k in [k for k in ((3, 2) if len(sel) - skip >= 2 else (1,)) if k <= len(sel) - skip]:
            seq = sel[len(sel) - skip - k:len(sel) - skip]
            i = find(seq, near=(start or 0) + len(sel) - skip - k)
            if i is not None and (start is None or i + k - 1 >= start):
                end, last = i + k - 1, seq[-1]
                break
        if end is not None:
            break
    if start is None or end is None or end < start:
        return None
    begin, finish = spans[start][1], spans[end][2]

    flat = unicodedata.normalize("NFKC", text).lower()
    hits_first = [m.start() for m in re.finditer(rf"(?<![a-z]){re.escape(first)}(?![a-z])", flat)]
    hits_last = [m.end() for m in re.finditer(rf"(?<![a-z]){re.escape(last)}(?![a-z])", flat)]
    head = flat[:hits_first[0]] if hits_first else ""
    tail = flat[hits_last[-1]:] if hits_last else ""
    if head.split():  # 選取從公式或短字開始（|Im| is the …）：往前多包同樣多個片段
        before = list(_MD_CHUNK_RE.finditer(md[:begin]))
        if before:
            begin = before[-min(len(head.split()), len(before))].start()
    if tail.strip():  # 選取以公式或標點結束（… and τm、used.）：往後多包
        after = list(_MD_CHUNK_RE.finditer(md, finish))
        n = len(tail.split()) or 1
        if after:
            finish = after[min(n, len(after)) - 1].end()
    return md[begin:finish].strip()
MATCH_BLOCK = 0.4       # Marker 區塊的單字出現在 PDF 段落的比例（跨欄段落只佔一部分）
MATCH_RUN_BLOCK = 0.6   # 一段跨好幾個區塊時，每個區塊至少這麼多單字在段落裡，才算這段的一部分
RUN_TRIM = 0.05         # 頭尾的區塊拿掉後涵蓋率下降不到這麼多，就不算這段的一部分
EDGE_ANCHOR = 3         # 頭尾區塊的前（後）幾個單字和 PDF 段落相同，就是段落的開頭（結尾），不修剪


class DocSession:
    def __init__(self, name: str, worker: "Worker"):
        self.name = name
        self.worker = worker
        self.doc = config.Doc(name)
        self.pdf_path = library.source_pdf(name)
        self.chunk_dir = self.doc.output_dir / "chunks"
        self.whole = library.doc_converted(name)  # 分段轉檔之前的文件有完整的 Markdown
        self.chunks = set()
        self.skipped = set()  # 解析逾時的分段，這次服務不再重試，維持粗翻
        self.retried = set()  # 細翻沒翻成中文、已重翻過一次的區塊
        self.blocks, self.by_id, self.order, self.originals, self.pending = [], {}, [], {}, set()
        self.focus = []
        self.converting = None  # 正在解析的分段起始頁；重新解析時不能丟掉它
        self.requests = []  # ctrl 模式等待處理的 (頁碼, 段落文字)；文字為空表示只需要解析這一頁
        self.ocr_dir = str(self.doc.output_dir / "ocr")
        self.ocr_missing = {}  # 分段起始頁 → 分配頁碼時沒有文字層也沒有 OCR 的頁；補齊後重新分配
        self.reassign = set()  # OCR 補齊、等著重新分配頁碼的分段
        self.last_page = 0  # 最後回報的閱讀位置，背景預先處理從這裡往後
        self.textless = None  # 沒有文字層的頁（背景 OCR 第一次需要時才計算）
        self.ocr_tried = set()
        self.page_count = _page_count(self.pdf_path)
        self.complete_path = self.doc.output_dir / "complete.json"
        self.revision = 0  # 分段、譯文或 OCR 有變動就加一；完成檢查只在變動後重做
        self.checked = None  # 上次完成檢查時的 revision
        self.issues = []  # 上次完成檢查沒通過的原因
        if self.whole:
            self.markdown = self.doc.load_markdown()
            self.blocks = parse_blocks(self.markdown)
            # 必須在複製 originals 之前指定頁碼，翻譯完的區塊才會保留
            assign_pages(self.blocks, self.doc.path("_meta.json"), self.pdf_path, ocr_dir=self.ocr_dir)
            self._index(self.blocks)
        else:
            self.markdown = self._full_text()  # 摘要與術語表用，不必等 Marker
            for path in sorted(self.chunk_dir.glob("*.md"), key=lambda p: int(p.stem) if p.stem.isdigit() else -1):
                self._load_chunk(int(path.stem), path.read_text(encoding="utf-8"))
        self.cache = TranslationCache(self.doc.path("_translation_cache_v2.json"))
        self.lock = threading.RLock()
        self.subscribers = []
        self.last_active = time.time()
        self.paused_until = 0.0
        self.last_save = time.time()
        self.dirty = False
        self.status = ""
        self.closed = False  # 文件已刪除，不再寫檔
        self.paper_map, self.glossary = None, []
        # 摘要與術語表都已存在時不需呼叫模型，直接載入
        if self.doc.path("_paper_map.json").exists() and self.doc.path("_glossary.json").exists():
            self.paper_map, self.glossary = prepare(self.doc, self.markdown)

    # ---------- 狀態 ----------

    def progress(self) -> dict:
        with self.lock:
            done = sum(1 for bid in self.order if "units" in self.by_id[bid])
            return {"type": "progress", "done": done, "total": len(self.order), "pending": len(self.pending),
                    "stages": self.stages()}

    def _full_text(self) -> str:
        """摘要與術語表用的全文，存在 fulltext.json。掃描書逐頁 get_text 很慢（Griffiths 623 頁約 40 秒），
        PDF 沒換、OCR 快取頁數沒有多出兩成以上就直接讀存檔（背景 OCR 進行中時不要每次開啟都重算）。"""
        path = self.doc.output_dir / "fulltext.json"
        key = [_mtime(self.pdf_path), len(self._ocr_cached())]
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            mtime, ocr = data["key"]
            if mtime == key[0] and ocr >= key[1] * 0.8:
                return data["text"]
        except (OSError, ValueError, KeyError):
            pass
        text = _pdf_text(self.pdf_path, self.ocr_dir)
        self.doc.output_dir.mkdir(parents=True, exist_ok=True)
        save_json_atomic(path, {"key": key, "text": text})
        return text

    # ---------- 完成檢查 ----------

    def _textless_pages(self) -> list:
        """沒有文字層的頁；第一次算完存在 ocr/textless.json（PDF 換掉就重算），大文件不必每次開啟都掃一遍。"""
        if self.textless is None:
            path = Path(self.ocr_dir) / "textless.json"
            mtime = _mtime(self.pdf_path)
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if data.get("pdf_mtime") == mtime:
                    self.textless = data["pages"]
            except (OSError, ValueError, KeyError):
                pass
            if self.textless is None:
                self.textless = _textless_pages(self.pdf_path)
                path.parent.mkdir(parents=True, exist_ok=True)
                save_json_atomic(path, {"pdf_mtime": mtime, "pages": self.textless})
        return self.textless

    def _ocr_cached(self) -> set:
        return {int(p.stem) for p in Path(self.ocr_dir).glob("*.json") if p.stem.isdigit()}

    @property
    def complete(self) -> bool:
        """整本已通過完成檢查；PDF 之後被換掉（例如重新製作 OCR）就失效。"""
        try:
            data = json.loads(self.complete_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        return data.get("pdf_mtime") == _mtime(self.pdf_path)

    def _invalidate_complete(self):
        self.revision += 1
        self.complete_path.unlink(missing_ok=True)

    def stages(self) -> dict:
        """工具列狀態格的資料：本頁 OCR、本頁精掃（解析）由前端依目前頁判斷；整本是解析與 OCR 都完成並通過檢查。"""
        textless = self._textless_pages()
        cached = self._ocr_cached() if textless else set()
        starts = range(0, self.page_count, CHUNK_PAGES)
        return {"textless": textless, "ocr": sorted(p for p in textless if p in cached),
                "whole": self.whole, "chunk_pages": CHUNK_PAGES, "chunks": sorted(self.chunks),
                "skipped": sorted(self.skipped), "parse": [len(starts) if self.whole else len(self.chunks), len(starts)],
                "fine": [sum(1 for bid in self.order if "units" in self.by_id[bid]), len(self.order)],
                "complete": self.complete, "issues": self.issues}

    def check_complete(self):
        """沒有工作時由 Worker 呼叫：整本都解析、OCR 完了就檢查一次（不要求細翻完），通過後記在 complete.json，
        之後背景預先處理與背景 OCR 都略過這份文件。只在上次檢查後有變動時重做。"""
        with self.lock:
            if self.checked == self.revision or self.closed:
                return
            self.checked = self.revision
            if self.complete:
                return
            issues = []
            if not self.whole:
                missing = [s for s in range(0, self.page_count, CHUNK_PAGES) if s not in self.chunks]
                timeout = [s for s in missing if s in self.skipped]
                if timeout:
                    issues.append("解析逾時：第 " + "、".join(f"{s + 1}–{min(s + CHUNK_PAGES, self.page_count)}" for s in timeout[:5])
                                  + (" 等" if len(timeout) > 5 else "") + " 頁（Shift+\\ 可重試）")
                if len(missing) > len(timeout):
                    issues.append(f"還有 {len(missing) - len(timeout)} 段沒有解析")
            textless = self._textless_pages()
            if textless:
                cached = self._ocr_cached()
                lack = sum(1 for p in textless if p not in cached)
                if lack:
                    issues.append(f"還有 {lack} 頁掃描頁沒有 OCR")
            if self.ocr_missing or self.reassign:
                issues.append("有分段還沒依 OCR 重新分配頁碼")
            if not self.order:
                issues.append("沒有任何解析出的段落")
            fresh = issues != self.issues
            self.issues = issues
            if not issues:
                kept = sum(1 for bid in self.order
                           if untranslated(" ".join(u.get("zh", "") for unit in self.by_id[bid].get("units", []) for u in unit)))
                save_json_atomic(self.complete_path, {
                    "pdf_mtime": _mtime(self.pdf_path), "checked": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "pages": self.page_count, "blocks": len(self.order), "rough_only": kept})
        if not issues:
            self.set_status("整本處理完成，已通過檢查；之後不再背景解析與 OCR")
        if fresh or not issues:
            self.broadcast(self.progress())

    def _index(self, blocks: list):
        ids = [b["id"] for b in blocks if b["type"] in TRANSLATABLE_TYPES]
        self.by_id.update((b["id"], b) for b in blocks)
        self.order.extend(ids)
        # 保留未翻譯的原始區塊，翻譯時使用
        self.originals.update((bid, copy.deepcopy(self.by_id[bid])) for bid in ids)
        restore_translations(blocks, self.doc.path("_translation_knowledge.json"))
        self.pending.update(bid for bid in ids if "items" in self.by_id[bid])

    def _load_chunk(self, start: int, markdown: str):
        pages = list(range(start, start + CHUNK_PAGES + OVERLAP_PAGES))
        blocks = parse_blocks(markdown)
        missing = []
        assign_pages(blocks, None, self.pdf_path, pages, ocr_dir=self.ocr_dir, missing=missing)
        # 有少量文字層的頁（不到 5 個字，例如幾乎空白的頁）不會做 OCR，等它也沒用
        missing = [p for p in missing if p in set(self._textless_pages())]
        if missing:
            self.ocr_missing[start] = set(missing)
        else:
            self.ocr_missing.pop(start, None)
        kept = [b for b in blocks if b["page"] < start + CHUNK_PAGES]
        for block in kept:
            block["id"] = f"c{start}{block['id']}"
        self.blocks.extend(kept)
        self._index(kept)
        self.chunks.add(start)
        self.revision += 1

    def _match_blocks(self, page: int, text: str, translated: bool = True) -> list:
        """PDF 段落對應的區塊（依文件順序）；Marker／MinerU 的區塊和 PDF 段落切法不同，依單字重疊比對。

        先找單一區塊；找不到時，PDF 段落可能跨好幾個區塊（中間夾公式、參考文獻在 PDF 合成一塊），
        改找連續的區塊：每個區塊大部分單字都在段落裡，合起來涵蓋段落的大部分。中間的公式等不翻譯的區塊也一起回傳。
        translated=True 時只回傳已全部細翻的結果。
        """
        words = _words(text)
        if len(words) < 3:
            return []
        near = [b for b in self.blocks if abs(b.get("page", -9) - page) <= 1]
        best, best_score = None, 0
        for block in near:
            if block["id"] not in self.originals or (translated and "units" not in block):
                continue
            other = _words(_block_text(block))
            shared = len(words & other)
            coverage, precision = shared / len(words), shared / max(len(other), 1)
            if coverage >= MATCH_PARAGRAPH and precision >= MATCH_BLOCK and coverage + precision > best_score:
                best, best_score = block, coverage + precision
        if best:
            return [best]

        runs, run = [], []
        for block in near:
            if block["id"] not in self.originals:  # 公式、圖等：夾在中間不打斷
                if run:
                    run.append(block)
                continue
            other = _words(_block_text(block))
            shared = len(words & other)
            # 標題不併進段落（Arfken 5.2 節的標題字都出現在下一段裡）
            if block["type"] != "heading" and shared >= 3 and shared / max(len(other), 1) >= MATCH_RUN_BLOCK:
                run.append(block)
            elif run:
                runs.append(run)
                run = []
        if run:
            runs.append(run)

        def coverage(blocks):
            members = [b for b in blocks if b["id"] in self.originals]
            return len(words & set().union(*(_words(_block_text(b)) for b in members))) / len(words) if members else 0

        # PDF 段落開頭與結尾的幾個字：頭尾區塊若正好是段落的開頭／結尾，就算單字都被別的區塊涵蓋也不能去掉
        # （規格書的條列：「0.1Hz ~ 25 MHz Resolution」幾乎全是數字）
        order = word_list(text)
        head, tail = order[:EDGE_ANCHOR], order[-EDGE_ANCHOR:]

        def anchored(part, at_start):
            if at_start:
                return word_list(_block_text(part[0]))[:EDGE_ANCHOR] == head
            return word_list(_block_text(part[-1]))[-EDGE_ANCHOR:] == tail

        best, best_coverage = [], 0
        for run in runs:
            # 頭尾的區塊拿掉後涵蓋率幾乎不變，就是相鄰段落的一句（只因常用字重疊而被併進來），去掉
            while True:
                while run and run[-1]["id"] not in self.originals:  # 頭尾的公式不屬於這段
                    run.pop()
                while run and run[0]["id"] not in self.originals:
                    run.pop(0)
                full = coverage(run)
                trimmed = next((part for part, at_start in ((run[1:], True), (run[:-1], False))
                                if len(part) > 1 and not anchored(run, at_start)
                                and coverage(part) >= full - RUN_TRIM), None)
                if trimmed is None:
                    break
                run = trimmed
            if sum(b["id"] in self.originals for b in run) < 2:
                continue
            full = coverage(run)
            if full >= MATCH_PARAGRAPH and full > best_coverage:
                best, best_coverage = run, full
        if translated and any("units" not in b for b in best if b["id"] in self.originals):
            return []
        return best

    def fine_translation(self, page: int, text: str):
        """有細翻就回傳（跨好幾個區塊時依序接起來，公式保留原文）；
        模型原樣交回英文時當作沒有，改顯示粗翻，並重新細翻一次。"""
        with self.lock:
            blocks = self._match_blocks(page, text)
            parts, redo = [], False
            for block in blocks:
                if block["id"] not in self.originals:
                    if block.get("type") == "math":
                        parts.append(block.get("source", ""))
                    continue
                zh = "\n\n".join(" ".join(s["zh"] for s in unit) for unit in block["units"])
                if untranslated(zh):
                    redo = True
                    self._retry(block, page, text)
                parts.append(zh)
            return "\n\n".join(parts) if parts and not redo else None

    def _retry(self, block: dict, page: int, text: str) -> None:
        bid = block["id"]
        if bid in self.retried:  # 每段只重試一次，避免模型一直交回英文時反覆佔用 GPU
            return
        self.retried.add(bid)
        block.clear()
        block.update(copy.deepcopy(self.originals[bid]))
        self.pending.add(bid)
        if self.mode == "ctrl" and (page, text) not in self.requests:
            self.requests.append((page, text))

    def _source_text(self, block: dict) -> str:
        """區塊的原文 Markdown，公式保留 LaTeX；已翻譯的區塊要從 originals 取。"""
        original = self.originals.get(block["id"], block)
        if original["type"] == "heading":
            return "#" * original.get("level", 1) + " " + original["items"][0]
        if original["type"] == "list":
            return "\n".join(f"- {item}" for item in original["items"])
        if "source" in original:
            return original["source"]
        return "\n".join(original["items"])

    def extract(self, pages: list, text: str, context: str = "", whole: bool = False) -> dict:
        """選取範圍對應的原文（公式是 LaTeX），包含夾在中間的獨立公式。waiting 表示這些頁還在解析。

        先用選取的開頭與結尾各幾個單字找出區塊（只選幾個字時改用滑鼠所在段落 context 找，避免對到別段的同一個字），
        再把區塊裁到選取的範圍（_trim_to_selection）；whole=True 或裁不出來時交回整段，trimmed 表示有沒有裁。
        """
        locate = context if context and len(word_list(text)) < 4 else text
        result = self._extract_blocks(pages, locate)
        if whole or not result["markdown"]:
            return {**result, "trimmed": False}
        trimmed = _trim_to_selection(result["markdown"], text)
        return {**result, "markdown": trimmed or result["markdown"], "trimmed": bool(trimmed)}

    def _extract_blocks(self, pages: list, text: str) -> dict:
        """選取範圍涉及的整個區塊。用開頭與結尾各幾個單字定位，才不會把單字相近的標題或前段一起帶進來。"""
        words = word_list(text)
        head, tail = set(words[:EDGE_WORDS]), set(words[-EDGE_WORDS:])
        with self.lock:
            missing = [p for p in pages if self._missing_chunk(p) is not None]
            waiting = bool(missing) and self.mode != "off"
            if self.mode in ("ctrl", "parse", "ahead"):
                self.requests.extend((p, "") for p in missing if (p, "") not in self.requests)
            blocks = sorted((b for b in self.blocks if b.get("page") in pages), key=lambda b: b["page"])
            scored = [(i, _words(self._source_text(b))) for i, b in enumerate(blocks) if b["type"] in TRANSLATABLE_TYPES]
            if not scored or not head:
                return {"waiting": waiting, "markdown": ""}
            start_score, start = max((len(head & w), -i) for i, w in scored)
            end_score, end = max((len(tail & w), i) for i, w in scored)
            start = -start
            if start_score * 2 < len(head) or end_score * 2 < len(tail) or end < start:
                return {"waiting": waiting, "markdown": ""}
            chosen = [b for b in blocks[start:end + 1] if b["type"] != "image"]
            return {"waiting": waiting, "markdown": "\n\n".join(fix_font(self._source_text(b)) for b in chosen)}

    def set_status(self, text: str):
        self.status = text
        self.broadcast({"type": "status", "text": text})

    # ---------- 事件推送 ----------

    def subscribe(self, loop, queue):
        with self.lock:
            self.subscribers.append((loop, queue))
            self.last_active = time.time()

    def unsubscribe(self, queue):
        with self.lock:
            self.subscribers = [(lp, q) for lp, q in self.subscribers if q is not queue]
            self.last_active = time.time()  # 背景翻譯時間從離開閱讀頁起算

    def broadcast(self, msg: dict):
        with self.lock:
            targets = list(self.subscribers)
        for loop, queue in targets:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, msg)
            except RuntimeError:  # 連線的事件迴圈已關閉
                self.unsubscribe(queue)

    @property
    def has_viewers(self) -> bool:
        return bool(self.subscribers)

    # ---------- 排程 ----------

    def set_focus(self, pages: list):
        """閱讀器回報目前頁：只處理這些頁，離開後不再排隊。"""
        with self.lock:
            self.focus = pages
            if pages:
                self.last_page = pages[0]
            self.last_active = time.time()

    @property
    def mode(self) -> str:
        return library.fine_mode(self.name)

    def request_fine(self, page: int, text: str):
        """ctrl 模式：使用者按 Ctrl 的段落排入細翻。"""
        with self.lock:
            if self.mode == "ctrl" and (page, text) not in self.requests:
                self.requests.append((page, text))

    def reparse(self, page: int) -> dict:
        """使用者要求重新解析這一頁所在的分段（Shift+\\）：丟掉這段的區塊與 chunks/<起始頁>.md，交給排程重做。
        也清掉「解析逾時」的標記。譯文不會白費：knowledge 依原文雜湊、翻譯快取依句子，原文沒變的區塊直接沿用。"""
        if self.whole:
            raise ValueError("這份文件是整份轉檔的舊格式，沒有分段，不能單頁重新解析")
        mode = self.mode
        if mode == "off":
            raise ValueError("細翻已關閉；請先在「設置」開啟細翻或只解析")
        start = chunk_start(page)
        with self.lock:
            if self.converting == start:
                raise RuntimeError(f"第 {start + 1}–{start + CHUNK_PAGES} 頁正在解析中")
            drop = self._drop_chunk(start)
            self.skipped.discard(start)
            (self.chunk_dir / f"{start}.md").unlink(missing_ok=True)
            # auto 跟著 focus 會自己補；ctrl／parse／ahead 要排一個「只解析」的請求
            if mode in ("ctrl", "parse", "ahead") and (page, "") not in self.requests:
                self.requests.insert(0, (page, ""))
            self.last_active = time.time()
        self.broadcast(self.progress())
        return {"start": start, "end": start + CHUNK_PAGES - 1, "dropped": len(drop), "mode": mode}

    def _drop_chunk(self, start: int) -> set:
        """丟掉一個分段的區塊（呼叫端持有鎖），回傳丟掉的區塊 id。"""
        prefix = f"c{start}b"
        drop = {b["id"] for b in self.blocks if b["id"].startswith(prefix)}
        self.blocks = [b for b in self.blocks if b["id"] not in drop]
        self.order = [bid for bid in self.order if bid not in drop]
        for bid in drop:
            self.by_id.pop(bid, None)
            self.originals.pop(bid, None)
            self.pending.discard(bid)
            self.retried.discard(bid)
        self.chunks.discard(start)
        self.ocr_missing.pop(start, None)
        self.reassign.discard(start)
        self._invalidate_complete()
        return drop

    def _reassign_chunk(self, start: int):
        """OCR 補齊後重新分配這個分段的頁碼：從 chunks/<起始頁>.md 重新載入，不重新解析。
        區塊 id 不變；已完成的譯文先寫回 knowledge，重新載入時依原文雜湊套回。由 Worker 執行緒呼叫。"""
        path = self.chunk_dir / f"{start}.md"
        if self.dirty:
            self.save()
        with self.lock:
            self.reassign.discard(start)
            if self.closed or start not in self.chunks or not path.is_file():
                return
            self._drop_chunk(start)
            self._load_chunk(start, path.read_text(encoding="utf-8"))
            # _load_chunk 接在最後面；排回文件順序，連續區塊的比對（_match_blocks）與細翻順序才對
            key = lambda bid: tuple(int(x) for x in _CHUNK_ID_RE.match(bid).groups()) if _CHUNK_ID_RE.match(bid) else (0, 0)
            self.blocks.sort(key=lambda b: key(b["id"]))
            self.order.sort(key=key)
        self.broadcast({"type": "fine", "page": start + 1})  # 讓畫面上這段的細翻重新對應
        self.broadcast(self.progress())

    def ocr_done(self, page: int):
        """這一頁有了 OCR 快取（背景 OCR、解析前 OCR 或閱讀時取頁面）：等著它的分段排入重新分配頁碼。"""
        with self.lock:
            self.ocr_tried.add(page)
            self.revision += 1
            for start, missing in list(self.ocr_missing.items()):
                missing.discard(page)
                if not missing:
                    del self.ocr_missing[start]
                    self.reassign.add(start)
        if self.reassign:
            self.worker.notify()
        self.broadcast(self.progress())

    def next_ocr_page(self):
        """背景 OCR 的下一頁：沒有文字層、還沒有快取的頁，從閱讀位置往後，到底再從頭。由 OCR 執行緒呼叫。"""
        if self.complete:
            return None
        self._textless_pages()
        cached = self._ocr_cached()
        todo = [p for p in self.textless if p not in cached and p not in self.ocr_tried]
        if not todo:
            return None
        return min(todo, key=lambda p: (p < self.last_page, p))

    def background_summary(self) -> str:
        parsed = min(len(self.chunks) * CHUNK_PAGES, self.page_count) if not self.whole else self.page_count
        done = sum(1 for bid in self.order if "units" in self.by_id[bid])
        parts = [f"已解析 {parsed}/{self.page_count} 頁"]
        if self._textless_pages():
            cached = len(set(self.textless) & self._ocr_cached())
            parts.append(f"OCR {cached}/{len(self.textless)} 頁")
        parts.append(f"已細翻 {done}/{len(self.order)} 段")
        return "背景預先處理：" + "・".join(parts)

    def _missing_chunk(self, page: int):
        start = chunk_start(page)
        return None if self.whole or start in self.chunks or start in self.skipped else start

    def _focus_step(self):
        """依頁序找下一件事：這一頁缺分段就轉檔，有分段就細翻。"""
        for page in self.focus:
            start = self._missing_chunk(page)
            if start is not None:
                return ("chunk", start)
            bid = next((b for b in self.order if b in self.pending and self.by_id[b].get("page") == page), None)
            if bid:
                return ("block", bid)
        return None

    def _request_step(self):
        """逐一處理按過 Ctrl 的段落；找不到對應區塊就維持粗翻。"""
        while self.requests:
            page, text = self.requests[0]
            start = self._missing_chunk(page)
            if start is not None:
                return ("chunk", start)
            # 一段可能對到好幾個區塊：逐一翻完才移除這個請求
            blocks = self._match_blocks(page, text, translated=False) if text else []
            bid = next((b["id"] for b in blocks if b["id"] in self.pending), None)
            if bid:
                return ("block", bid)
            self.requests.pop(0)
        return None

    def _parse_step(self):
        """parse 模式：跟著閱讀位置解析，再補擷取內容缺的分段；只回傳 chunk，不細翻。"""
        for page in self.focus:
            start = self._missing_chunk(page)
            if start is not None:
                return ("chunk", start)
        while self.requests:
            page, text = self.requests[0]
            start = self._missing_chunk(page) if not text else None
            if start is not None:
                return ("chunk", start)
            self.requests.pop(0)
        return None

    def _ahead_step(self):
        """ahead 模式的前景：同 auto 跟著閱讀位置，再補擷取內容缺的分段。"""
        step = self._focus_step()
        if step:
            return step
        while self.requests:
            page, text = self.requests[0]
            start = self._missing_chunk(page)
            if start is not None:
                return ("chunk", start)
            self.requests.pop(0)
        return None

    def _background_step(self):
        """ahead 模式空閒時：從閱讀位置往後解析還沒解析的分段（到底再從頭）。只解析、不在背景細翻
        （使用者不要整本都細翻）；細翻只跟著閱讀位置，在前景做。"""
        if self.mode != "ahead" or not self.focus:  # 閱讀器還沒回報目前頁：先等，才知道從哪裡往後
            return None
        if self.complete:  # 已通過完成檢查
            return None
        if not self.whole:
            starts = sorted(range(0, self.page_count, CHUNK_PAGES), key=lambda s: (s < chunk_start(self.last_page), s))
            start = next((s for s in starts if self._missing_chunk(s) is not None), None)
            if start is not None:
                return ("chunk", start)
        return None

    def _next_step(self):
        steps = {"auto": self._focus_step, "ctrl": self._request_step, "parse": self._parse_step, "ahead": self._ahead_step}
        step = steps.get(self.mode)
        return step() if step else None

    def next_task(self, background: bool = False):
        """下一件工作。background=True 時是背景預先處理（所有文件的前景工作都做完才輪到）。"""
        with self.lock:
            if time.time() < self.paused_until:
                return None
            if self.reassign:  # 重新分配頁碼只要讀檔，很快；先做，前景的比對才準
                start = min(self.reassign)
                return lambda: self._reassign_chunk(start)
            step = self._background_step() if background else self._next_step()
            if step is None:
                return self.save if self.dirty and not background else None
            kind, value = step
            if kind == "chunk":
                return lambda: self._convert_chunk(value, background)
            if self.paper_map is None:
                return self._prepare
            return lambda: self._translate(value, background)

    # ---------- 工作 ----------

    def _prepare(self):
        self.set_status("第一次開啟：正在生成文件摘要與術語表…")
        paper_map, glossary = prepare(self.doc, self.markdown)
        with self.lock:
            self.paper_map, self.glossary = paper_map, glossary
        self.set_status("")

    def _ocr_pages(self, pages: list):
        """解析時同時替沒有文字層的頁做 OCR（CPU，和 GPU 上的解析並行），分配頁碼時才比得出來。"""
        for page in pages:
            try:
                if ensure_ocr(str(self.pdf_path), page, self.ocr_dir):
                    self.ocr_done(page)
            except Exception:
                traceback.print_exc()

    def _convert_chunk(self, start: int, background: bool = False):
        parser = self.worker.parser
        pages = list(range(start, start + CHUNK_PAGES + OVERLAP_PAGES))
        load_note = "" if parser.running else "（第一次要載入解析模型，約 1 分鐘）"
        if background:
            self.set_status(f"{self.background_summary()}｜正在解析第 {start + 1}–{start + CHUNK_PAGES} 頁{load_note}")
        else:
            self.set_status(f"正在解析第 {start + 1}–{start + CHUNK_PAGES} 頁{load_note}")
        unload_model()  # 兩邊同時佔著 VRAM 時解析會慢好幾倍，重新載入本機模型只要約 15 秒
        self.converting = start
        ocr = threading.Thread(target=self._ocr_pages, args=([p for p in pages if p < self.page_count],),
                               daemon=True, name="paperai-chunk-ocr")
        ocr.start()
        try:
            markdown = parser.convert(self.pdf_path, pages)
        except ChunkTimeout:
            self.skipped.add(start)
            self.set_status(f"第 {start + 1}–{start + CHUNK_PAGES} 頁解析太久，先維持粗翻（Shift+\\ 可重試）")
            return
        except ChunkCancelled:
            self.set_status("")
            return
        finally:
            self.converting = None
            ocr.join()
        with self.lock:
            if self.closed or start in self.chunks:  # 解析期間又被載入過（理論上不會），不重複加入
                return
            self.chunk_dir.mkdir(exist_ok=True)
            (self.chunk_dir / f"{start}.md").write_text(markdown, encoding="utf-8")
            self._load_chunk(start, markdown)
        self.set_status("")
        self.broadcast(self.progress())  # 狀態格的「精掃完成」

    def _translate(self, bid: str, background: bool = False):
        with self.lock:
            block = copy.deepcopy(self.originals[bid])
            paper_map, glossary = self.paper_map, self.glossary
        if background:
            self.set_status(f"{self.background_summary()}｜正在細翻第 {block.get('page', 0) + 1} 頁")
        elif self.status:  # 例如上一段的解析逾時提示
            self.set_status("")
        translate_block(block, paper_map, glossary, self.cache)
        with self.lock:
            target = self.by_id[bid]
            target.clear()
            target.update(block)
            self.pending.discard(bid)
            self.dirty = True
            self.revision += 1
        self.broadcast({"type": "fine", "page": block.get("page")})
        self.broadcast(self.progress())
        if time.time() - self.last_save > SAVE_INTERVAL or not self.pending:
            self.save()

    def save(self):
        with self.lock:
            if self.closed:
                return
            knowledge = build_knowledge(self.doc, self.paper_map or {}, self.glossary, self.blocks)
            data = json.loads(json.dumps(knowledge, ensure_ascii=False))  # 取得快照後即可釋放鎖
            self.dirty = False
            self.last_save = time.time()
        save_json_atomic(self.doc.path("_translation_knowledge.json"), data)

    def on_error(self, exc: Exception):
        self.paused_until = time.time() + ERROR_BACKOFF
        self.set_status(f"細翻暫停：{exc}（{int(ERROR_BACKOFF)} 秒後重試）")


class Worker(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True, name="paperai-worker")
        self.cv = threading.Condition()
        self.sessions = {}
        self.parser = make_parser()
        self.running = ""  # 正在處理的文件；刪除時用
        self.release_gpu = False  # 切到關閉後，等手上的工作結束就卸載本機模型
        self.hold = False  # 程式更新、準備換成新版本：手上的工作做完就不再接新的（autoreload）

    # ---------- 對外介面（由 API 執行緒呼叫） ----------

    def session(self, name: str) -> DocSession:
        with self.cv:
            if name not in self.sessions:
                self.sessions[name] = DocSession(name, self)
                self.cv.notify()
            return self.sessions[name]

    def loaded_session(self, name: str):
        with self.cv:
            return self.sessions.get(name)

    def notify(self):
        with self.cv:
            self.cv.notify()

    def pause_for_restart(self, timeout: float) -> bool:
        """不再接新工作，等手上的做完並存檔；timeout 秒內做完回傳 True。"""
        deadline = time.time() + timeout
        with self.cv:
            self.hold = True
            self.cv.notify()
            while self.running and time.time() < deadline:
                self.cv.wait(timeout=1)
            if self.running:
                return False
            sessions = list(self.sessions.values())
        for s in sessions:
            if s.dirty:
                s.save()
        return True

    def resume(self):
        with self.cv:
            self.hold = False
            self.cv.notify()

    def _gpu_wanted(self) -> bool:
        return any(s.has_viewers and s.mode != "off" for s in self.sessions.values())

    def settings_changed(self):
        """翻譯設定改變：正在閱讀的文件都不需要 GPU 時，立刻停掉 Marker 並卸載模型。"""
        with self.cv:
            wanted = self._gpu_wanted()
            self.release_gpu = not wanted
            self.cv.notify()
        if not wanted:
            self.parser.cancel()

    def close_document(self, name: str):
        """刪除文件前呼叫：關閉工作階段。Marker 正在處理它時無法中斷，回傳 False。"""
        with self.cv:
            if self.running == name:
                return False
            session = self.sessions.pop(name, None)
        if session:
            with session.lock:
                session.closed = True
                session.pending.clear()
                session.focus = []
        return True

    # ---------- 排程 ----------

    def _next(self):
        if self.hold:
            return None, None
        sessions = sorted(self.sessions.values(), key=lambda s: s.last_active, reverse=True)
        for s in sessions:
            task = s.next_task() if s.has_viewers else (s.save if s.dirty else None)
            if task:
                return task, s
        # 所有文件的前景都沒事了，才做背景預先處理（最近讀的文件優先）
        for s in sessions:
            task = s.next_task(background=True) if s.has_viewers else None
            if task:
                return task, s
        for s in sessions:
            if not s.has_viewers:
                continue
            try:
                s.check_complete()
            except Exception:
                traceback.print_exc()
            # 背景全部做完：狀態列不要停在「正在解析」；沒通過檢查就說還缺什麼
            if s.mode == "ahead" and s.status.startswith("背景預先處理："):
                text = s.background_summary().replace("背景預先處理：", "背景預先處理完成：", 1)
                s.set_status(text + ("｜" + "；".join(s.issues) if s.issues else ""))
        return None, None

    def _ocr_loop(self):
        """背景 OCR：ahead 模式、開著的文件，逐頁替沒有文字層的頁做 OCR（只用 CPU；閱讀中要的頁共用同一把鎖，最多等一頁）。"""
        while True:
            with self.cv:
                sessions = [s for s in sorted(self.sessions.values(), key=lambda s: s.last_active, reverse=True)
                            if s.has_viewers and not s.closed and s.mode == "ahead" and not s.whole]
            page, session = None, None
            for s in sessions:
                try:
                    page = s.next_ocr_page()
                except Exception:
                    traceback.print_exc()
                    page = None
                if page is not None:
                    session = s
                    break
            if session is None or self.hold:
                time.sleep(5)
                continue
            try:
                ensure_ocr(str(session.pdf_path), page, session.ocr_dir)
            except Exception:
                traceback.print_exc()
            session.ocr_done(page)

    def run(self):
        self.parser.reset()
        threading.Thread(target=self._ocr_loop, daemon=True, name="paperai-ocr").start()
        while True:
            with self.cv:
                task, session = self._next()
                while task is None:
                    self.running = ""
                    self.parser.stop_if_idle()
                    if self.release_gpu:
                        self.release_gpu = False
                        if not self._gpu_wanted():
                            self.parser.cancel()
                            unload_model()
                    self.cv.wait(timeout=5)
                    task, session = self._next()
                self.running = session.name
            try:
                task()
            except Exception as exc:  # 單一工作失敗不能讓整個服務停擺
                traceback.print_exc()
                session.on_error(exc)


def _page_count(pdf_path) -> int:
    import fitz
    pdf = fitz.open(pdf_path)
    try:
        return len(pdf)
    finally:
        pdf.close()


def _mtime(path) -> float:
    try:
        return Path(path).stat().st_mtime
    except OSError:
        return 0.0


def _textless_pages(pdf_path) -> list:
    import fitz
    pdf = fitz.open(pdf_path)
    try:
        return [i for i, page in enumerate(pdf) if needs_ocr(page)]
    finally:
        pdf.close()


def _pdf_text(pdf_path, ocr_dir=None) -> str:
    """摘要與術語表用的全文。掃描書的文字層常只有空白（Griffiths 每頁幾百個空白與換行，全本 24 萬字元），
    直接送給模型會超過 num_ctx、內容也沒用：空白壓成一個，沒有文字的頁改用已有的 OCR 快取。"""
    import fitz
    from .pages import ocr_cache_lines
    pdf = fitz.open(pdf_path)
    try:
        texts = []
        for i, page in enumerate(pdf):
            text = re.sub(r"[ \t\u00a0]+", " ", page.get_text())
            text = re.sub(r"\s*\n\s*", "\n", text).strip()
            if not text and ocr_dir:
                text = "\n".join(ocr_cache_lines(ocr_dir, i))
            if text:
                texts.append(text)
        return "\n\n".join(texts)
    finally:
        pdf.close()
