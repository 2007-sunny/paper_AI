# 最後修改：Claude Opus 5.5（PaperAI 維護），20261218
"""程式更新後自動換成新版本，不必手動重開。

前端（templates/）每次請求都重新讀檔，所以只要頁面重新載入：page_version 包含模板的修改時間，
前端每 2 秒查 /api/version，變了就等使用者停手再重新載入。
後端（paperai/*.py、server.py）要換程序：watch 發現檔案變了，先確認都能編譯，
再請 Worker 做完手上的工作並存檔（pause_for_restart），啟動新程序（server.py --replace <舊 pid>）。
新程序匯入 paperai 成功後寫 output/restart_<舊 pid>.ready，舊程序看到才結束，新程序等 port 空出來再接手；
新程序匯入失敗就自己結束，舊程序繼續服務（不會因為改壞程式就整個停掉）。
"""
import os
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path

from . import config

ROOT = config.PROJECT_ROOT
BOOT = str(int(time.time() * 1000))  # 這個程序的啟動時間；新程序接手後前端看到它變了就重新載入
POLL = 2.0          # 幾秒檢查一次檔案
SETTLE = 2.0        # 發現變動後再等幾秒（一次存好幾個檔時不要換兩次）
WORK_TIMEOUT = 15 * 60  # 等手上的工作（一段解析最久約數分鐘）做完的上限
READY_TIMEOUT = 120     # 等新程序匯入完成的上限


def _signature(paths) -> tuple:
    result = []
    for path in paths:
        try:
            result.append((str(path), path.stat().st_mtime_ns))
        except OSError:
            pass
    return tuple(sorted(result))


def code_files() -> list:
    return sorted((ROOT / "paperai").glob("*.py")) + [ROOT / "server.py"]


def template_files() -> list:
    return sorted((ROOT / "paperai" / "templates").glob("*"))


def page_version() -> str:
    return f"{BOOT}:{hash(_signature(template_files()))}"


def ready_path(pid: int) -> Path:
    return ROOT / "output" / f"restart_{pid}.ready"


def _compiles(paths) -> bool:
    for path in paths:
        try:
            compile(path.read_text(encoding="utf-8"), str(path), "exec")
        except (SyntaxError, ValueError, OSError) as exc:
            print(f"[自動更新] {path.name} 無法編譯，先不換版本：{exc}")
            return False
    return True


def _restart(port: int, worker) -> bool:
    print("[自動更新] 程式已更新，等手上的工作做完後換成新版本…")
    if not worker.pause_for_restart(WORK_TIMEOUT):
        print("[自動更新] 手上的工作太久沒做完，這次先不換")
        worker.resume()
        return False
    ready = ready_path(os.getpid())
    ready.unlink(missing_ok=True)
    child = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--no-browser", "--port", str(port),
                              "--replace", str(os.getpid())], cwd=str(ROOT))
    deadline = time.time() + READY_TIMEOUT
    while time.time() < deadline and child.poll() is None and not ready.exists():
        time.sleep(0.2)
    if ready.exists():
        ready.unlink(missing_ok=True)
        print("[自動更新] 新版本已載入，交給新程序")
        os._exit(0)  # 立刻放掉 port；工作已存檔
    print("[自動更新] 新版本啟動失敗，繼續用目前的版本（修好程式後會再試）")
    if child.poll() is None:
        child.kill()
    worker.resume()
    return False


def watch(port: int, worker):
    """在背景執行緒監看程式檔；只在 server.py 直接啟動時使用（uvicorn server:app 不會）。"""
    def loop():
        base = _signature(code_files())
        while True:
            time.sleep(POLL)
            try:
                sig = _signature(code_files())
                if sig == base:
                    continue
                time.sleep(SETTLE)
                sig = _signature(code_files())
                base = sig  # 失敗時等下一次修改再試，不要一直重試
                if _compiles(code_files()):
                    _restart(port, worker)
            except Exception:
                traceback.print_exc()
    threading.Thread(target=loop, daemon=True, name="paperai-autoreload").start()
