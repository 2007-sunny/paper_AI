# 解說檔格式（explanation/1）

解說檔是 Claude Code 透過引用 MCP 寫成的 Markdown 檔，PaperAI 在側邊欄顯示，Obsidian 也能直接開。分工見 進度.md 的「解說側邊欄」。

- **寫入**：只有引用 MCP 會寫，工具是 `save_explanation`（引用MCP原型 v0.12.0 起，實作在 `explain.py` 與 `POST /explanations`）。使用者也可以自己用編輯器修改。
- **讀取**：PaperAI 只讀不寫，也不呼叫 AI。

## 1. 資料夾與檔名

```text
PaperAI/notes/                          ← config 預設位置，設置可改；不提交 Git
  Pain_The_Physics_of_Vibrations/       ← 一份文件一個資料夾
    20261128_頻寬定理.md
    20261128_頻寬定理_2.md              ← 同名時加 _2、_3
  Linsay_PRL_1981/
    ...
```

- **資料夾名稱**：用 PaperAI 書庫的名稱（`library.doc_name`）。文件不在書庫時，用 PDF 檔名去掉副檔名。
- **檔名**：`<建立日期>_<標題>.md`。標題裡不能用在檔名的字元（`\ / : * ? " < > |`）改成 `_`。
- **檔名只是方便人看**：解說的身分是 front matter 裡的 `id`，屬於哪份文件看 `doc` 和 `pdf`，跟檔名和資料夾都無關。使用者改檔名、搬到別的資料夾，PaperAI 照樣認得（figc 用 ID 引用圖片也是同樣的原則）。
- **不放在 `output/<名稱>/`**：刪除翻譯資料時會整個刪掉那個資料夾。

## 2. 檔案結構

檔案分三部分：front matter、本文、引用註腳。

```markdown
---
paperai: explanation/1
id: exp_3f9a2c1d
...（見第 3 節）
---

# 標題

本文……頻寬與脈衝持續時間成反比[^1]。

> [!note] 補充（不是出自文件）
> Claude 自己的教學說明……

[^1]: [Pain 第 151 頁](http://127.0.0.1:8000/?doc=…&page=151&bbox=…)「Δν Δt ≈ 1 …」
```

## 3. Front matter

用 YAML，Obsidian 會當成「內容屬性」顯示。

| 欄位 | 必填 | 內容 |
|---|---|---|
| `paperai` | ✓ | 固定寫 `explanation/1`。格式改版時遞增，PaperAI 遇到不認得的版本只顯示原始文字 |
| `id` | ✓ | `exp_` 加 8 個十六進位字元，建立時產生，之後不再改 |
| `title` | ✓ | 標題，側邊欄列表顯示用 |
| `question` | | 使用者原本的問題，側邊欄顯示在標題下面 |
| `doc` | ✓ | PaperAI 書庫名稱；不在書庫時填 `null` |
| `pdf` | ✓ | PDF 完整路徑。`doc` 對不到時，PaperAI 改用路徑比對 |
| `sha256` | ✓ | 寫入時 PDF 的雜湊。之後 PDF 改了（例如重做 OCR），PaperAI 就知道要重新定位（見第 6 節） |
| `pages` | ✓ | 這份解說相關的頁碼，**從 1 開始**，跟跳轉網址的 `page=` 一樣。包含所有引用的頁，也可以加上沒有引用、但解說在講的頁（例如使用者發問時在看的那一頁） |
| `created` / `updated` | ✓ | `2026-11-28 18:30`，本機時間 |
| `citations` | | 引用表，key 是註腳編號（見下表） |

`citations` 每一項的欄位：

| 欄位 | 內容 |
|---|---|
| `doc` / `pdf` | **只在引用到主文件以外的文件時才寫**：那份文件的書庫名稱（不在書庫時填 `null`）和 PDF 路徑 |
| `page` | 從 1 開始的頁碼 |
| `bbox` | `[x0, y0, x1, y1]`，單位是 point，相對 PyMuPDF 的 `page.rect`，跟跳轉網址和標記用的座標相同。只確認到頁（`page_only`）時，填引用 MCP 判定的大概區域，沒有就填 `null` |
| `quote` | 引用段落的原文，最多 500 個字元。用途是重新定位，也是滑鼠移上去時顯示的內容 |
| `verified` | `exact`（位置已核對）或 `page_only`（只確認到頁），直接沿用引用 MCP 的判定 |
| `citation_id` | 引用 MCP 的 ID（例如 `cit_doc_5279a74d_p0151_b0003_v1`），之後要回頭查可以用 |

範例：

```yaml
---
paperai: explanation/1
id: exp_3f9a2c1d
title: 頻寬定理
question: 為什麼脈衝越短，頻帶越寬？
doc: Pain_The_Physics_of_Vibrations
pdf: D:\books\Pain - The Physics of Vibrations and Waves.pdf
sha256: 9c1e…（64 字元）
pages: [151, 152]
created: 2026-11-28 18:30
updated: 2026-11-28 18:30
citations:
  1:
    page: 151
    bbox: [72.1, 300.5, 520.0, 380.2]
    quote: "The bandwidth theorem states that …"
    verified: exact
    citation_id: cit_doc_5279a74d_p0151_b0003_v1
---
```

### 引用好幾份文件

一份解說可以引用好幾份文件，例如比較兩本書的說法。

- **主文件**：top-level 的 `doc`、`pdf`，通常是使用者發問時在看的文件；沒有指定時，用第一個被引用的文件。檔案放在主文件的資料夾。`pages` 只列主文件的頁。
- **其他文件的引用**：在該引用多寫 `doc`、`pdf`。

PaperAI 打開任何一份被引用到的文件時，解說面板都會列出這份解說，「本頁」只看跟那份文件有關的頁：主文件看 `pages`，其他文件看引用到它的頁。點到其他文件的引用時，PaperAI 會切過去開那份文件。文件不在書庫時，走 `?pdf=` 的確認加入流程。

## 4. 本文

- **一般 Markdown**，公式寫法跟閱讀器一樣：行內 `$...$`、區塊 `$$...$$`。
- **引用用 Markdown 註腳 `[^n]`**，`n` 對應 `citations` 的編號。在 Obsidian 會顯示成普通註腳；在 PaperAI，滑鼠移上去看 `quote`，點下去跳到原位並畫框（任務 T4）。
- **教學內容可以不附引用**，但要跟出自文件的說法分開：用 Obsidian 的 callout `> [!note] 補充（不是出自文件）` 包起來。引用 MCP 的規則「不要用自己的知識補答案再掛上不相干的引用」照舊，差別是解說檔允許、也鼓勵這種明確標示過的補充。PaperAI 會把 callout 顯示成不同底色的方塊。
- **第一版不支援圖片**：PDF 的裁切圖只能從 PaperAI 跳過去看原文。之後要加圖時，圖只能放在同一個資料夾內。

## 5. 註腳定義

寫在檔案最後，每個引用一行：

```markdown
[^1]: [Pain 第 151 頁](http://127.0.0.1:8000/?doc=Pain_The_Physics_of_Vibrations&page=151&bbox=72.1,300.5,520.0,380.2)「The bandwidth theorem states that …」
```

這一行是給 Obsidian 和其他編輯器看的，PaperAI 只認 front matter 的 `citations`。兩者對不上時，以 `citations` 為準。

- 連結格式跟引用 MCP 的 `open_url` 相同；文件不在書庫時用 `?pdf=<路徑>`。
- 短引文最多 80 個字元，跟引用 MCP 匯出 Markdown 時的作法一樣。

## 6. 重新定位（任務 T10）

PDF 換過或重做過 OCR，`sha256` 就會對不上，這時 bbox 不一定還準。PaperAI 的處理方式：

1. **在原頁重找**：在 `page` 這一頁的段落裡，用 `quote` 比對單字重疊（作法同 `_match_blocks`），找到就改用新的 bbox。
2. **找不到**：把這個引用標成「位置失效」，仍然可以跳到那一頁，但不畫框。

PaperAI 不會把新的 bbox 寫回檔案。要寫回由引用 MCP 或命令列工具負責，類似 `figc fix`。

## 7. 寫入規則（給引用 MCP）

- **先寫暫存檔再取代**：寫進同資料夾的 `.<檔名>.tmp`，再用 `os.replace` 取代正式檔案，PaperAI 才不會讀到寫一半的檔案。
- **修改舊解說**：用 `id` 找到檔案。
  - 檔案修改時間比上次寫入時還新，表示使用者手動改過。這時不要覆蓋，改成另存新檔，並告訴 Claude。
  - 沒被改過才取代，並更新 `updated`。
- **不刪檔**：刪除由使用者自己來。

## 8. PaperAI 的讀取與安全

- **掃描**：每隔幾秒比對解說資料夾裡 `.md` 的修改時間，只重讀有變的檔案。依 `doc`（對不到時用 `pdf`）建立「文件 → 解說」對照，再依 `pages` 建立「頁 → 解說」對照。
- **雙向**：
  - 解說 → PDF：點引用跳到原文。
  - PDF → 解說：有 bbox 的引用，會在 PDF 段落右側畫「解」標記，點了打開那份解說並捲到該引用。`bbox` 是 `null` 的引用只出現在面板，PDF 上沒有標記。
- **只讀解說資料夾內的檔案**：API 以 `id` 指定解說，不接受路徑，也不跟隨捷徑或符號連結到資料夾外面。
- **渲染**：用 `render.py`（markdown-it，`html` 關閉），檔案裡的 HTML 只會顯示成文字。連結只有 `/?doc=`、`/?pdf=` 會在閱讀器裡跳轉，其他 http(s) 連結開新分頁，其他協定一律不放行。
- **格式錯誤**：front matter 解析失敗的檔案，在側邊欄列為「格式錯誤」並顯示檔名，不影響其他檔案。
