# 最後修改：Claude Opus 5.5（PaperAI 維護），20261101
"""Ollama 呼叫與 LLM JSON 解析。"""
import json
import os
import re
from dataclasses import dataclass


from . import config, library


@dataclass
class ChatResult:
    content: str
    tokens: int = 0
    eval_seconds: float = 0.0


def active_model() -> str:
    return library.translation_settings()["model"]


def unload_model() -> None:
    """立刻釋放 VRAM；Ollama 沒開時本來就沒有佔用。"""
    try:
        import ollama  # 延後匯入：模組本身要 1.6 秒，放在最上面會拖慢服務啟動
        ollama.generate(model=active_model(), keep_alive=0)
    except Exception as e:
        print(f"    [WARNING] 無法卸載模型：{e}")


def chat(prompt: str, model: str = None, fmt=None, temperature: float = None,
         num_predict: int = None) -> ChatResult:
    """呼叫 Ollama。fmt 可為 None、"json" 或 JSON schema（結構化輸出）。"""
    options = {"num_ctx": config.NUM_CTX, "num_predict": num_predict or config.NUM_PREDICT}
    if temperature is not None:
        options["temperature"] = temperature
    import ollama
    resp = ollama.chat(
        model=model or active_model(),
        messages=[{"role": "user", "content": prompt}],
        think=config.THINK,
        format=fmt,
        options=options,
    )
    # 部分模型即使關閉 thinking 仍可能在內文輸出 <think> 區塊
    content = re.sub(r"<think>[\s\S]*?</think>", "", resp["message"]["content"]).strip()
    return ChatResult(
        content=content,
        tokens=resp.get("eval_count") or 0,
        eval_seconds=(resp.get("eval_duration") or 0) / 1e9,
    )


def call_ai(prompt: str, model: str = None) -> str:
    return chat(prompt, model).content


# JSON 只允許 \" \\ \/ \b \f \n \r \t \uXXXX；其他反斜線（多半是 LaTeX，如 \lambda、\,）補成 \\
_INVALID_ESCAPE_RE = re.compile(r'(?<!\\)((?:\\\\)*)\\(?!["\\/bfnrtu])')


def safe_json_parse(raw_text: str, fallback: dict) -> dict:
    """Safely extracts and parses JSON from raw LLM output."""
    text = raw_text.strip()
    text = re.sub(r"^```json", "", text.strip(), flags=re.IGNORECASE).strip()
    text = re.sub(r"^```", "", text.strip()).strip()
    text = re.sub(r"```$", "", text.strip()).strip()

    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end < start:
        try:
            return json.loads(text)
        except Exception:
            print("    [WARNING] Could not locate valid JSON bounds. Using fallback.")
            return fallback

    text = text[start:end + 1]
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    try:
        return json.loads(_INVALID_ESCAPE_RE.sub(r"\1\\\\", text))
    except json.JSONDecodeError:
        print("    [WARNING] JSON decoding failed. Using fallback.")
        return fallback


def save_json_atomic(path, data) -> None:
    """先寫入暫存檔再取代，避免中斷時留下損毀的 JSON。"""
    path = str(path)
    tmp_path = path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, path)
