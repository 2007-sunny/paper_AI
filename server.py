# 最後修改：Claude Opus 5.5（PaperAI 維護），20261103
"""PaperAI 本機服務入口。

python server.py            # 啟動並自動開啟瀏覽器；服務已在執行時只開啟瀏覽器
pythonw server.py           # 同上，但不開主控台視窗（桌面捷徑用這個）
python server.py --no-browser
pythonw server.py --no-browser   # 沒有主控台（例如由引用 MCP 背景啟動）時，輸出寫到 output/server.log
uvicorn server:app --host 127.0.0.1 --port 8000   # 也可以這樣啟動（不會自動更新）
python server.py --no-reload     # 改了程式也不自動換成新版本

直接用 server.py 啟動時，paperai/*.py 或 server.py 改了會自動換成新版本（paperai/autoreload.py），
前端改了頁面會自己重新載入。--replace <pid> 是自動更新內部用的：接手舊程序的 port。
"""
import argparse
import socket
import sys
import time
import threading
import webbrowser
from pathlib import Path

# pythonw 或背景程序沒有主控台時 sys.stdout／stderr 是 None，print 與 reconfigure 會直接讓服務結束。
# 必須在匯入 paperai 之前處理，載入模型與 uvicorn 的紀錄也會寫到這裡。
if sys.stdout is None or sys.stderr is None:
    _log_dir = Path(__file__).resolve().parent / "output"
    _log_dir.mkdir(exist_ok=True)
    _log = open(_log_dir / "server.log", "a", encoding="utf-8", buffering=1)
    sys.stdout = sys.stdout or _log
    sys.stderr = sys.stderr or _log



def _port_open(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.3):
            return True
    except OSError:
        return False


def _open_when_ready(url: str, port: int) -> None:
    """服務真的能連線才開瀏覽器（取代固定等 1.5 秒：太早開會看到連線失敗，太晚白等）。"""
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and not _port_open(port):
        time.sleep(0.1)
    webbrowser.open(url)


def _already_running(argv) -> bool:
    """服務已在執行時只開啟瀏覽器就結束，不必先花時間匯入 paperai。"""
    if "--help" in argv or "-h" in argv or "--replace" in argv:
        return False
    port = 8000
    if "--port" in argv:
        try:
            port = int(argv[argv.index("--port") + 1])
        except (IndexError, ValueError):
            return False
    if not _port_open(port):
        return False
    if "--no-browser" not in argv:
        webbrowser.open(f"http://127.0.0.1:{port}/")
    print(f"PaperAI 已經在 http://127.0.0.1:{port}/ 執行")
    return True


if __name__ == "__main__" and _already_running(sys.argv[1:]):
    sys.exit(0)

from paperai.app import app  # noqa: E402,F401  uvicorn server:app 需要

sys.stdout.reconfigure(encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description="PaperAI 本機服務")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--no-browser", action="store_true", help="不要自動開啟瀏覽器")
    parser.add_argument("--no-reload", action="store_true", help="改了程式也不自動換成新版本")
    parser.add_argument("--replace", type=int, metavar="PID", help=argparse.SUPPRESS)
    args = parser.parse_args()

    from paperai import autoreload
    from paperai.app import worker
    if args.replace:
        # 自動更新：匯入成功才通知舊程序結束，再等它放掉 port
        autoreload.ready_path(args.replace).touch()
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and _port_open(args.port):
            time.sleep(0.1)
    if not args.no_reload:
        autoreload.watch(args.port, worker)

    import uvicorn
    url = f"http://127.0.0.1:{args.port}/"
    if not args.no_browser:
        threading.Thread(target=_open_when_ready, args=(url, args.port), daemon=True).start()
    print(f"PaperAI 已啟動：{url}（Ctrl+C 結束）")
    # 只綁定本機
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
