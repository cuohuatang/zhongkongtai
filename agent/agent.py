"""设备端 Agent 守护进程 V0.02 —— 每台电脑上运行。

职责：
  1. 定时向中控台报心跳（CPU/内存/在线状态）
  2. 轮询待执行任务 → 执行命令 → 回传结果
  3. 【V0.02 零配置真画面】主动采集真实屏幕帧上报中控台，并执行下发的键鼠事件

启动：
    python agent/agent.py --server http://中控机IP:8000 --id pc2 --screen
    python agent/agent.py --server http://中控机IP:8000 --id pc2 --screen --fps 3

零配置：中控台「设置 → 远程桌面画面」会自动生成带好 server 与 id 的一键脚本，
目标机双击即运行，无需手工填写 IP / 端口 / 远控地址。
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import os
import platform
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from datetime import datetime

try:
    import psutil
except ImportError:
    psutil = None

try:
    from PIL import Image, ImageGrab
except ImportError:
    Image = None
    ImageGrab = None

try:
    import pyautogui
    pyautogui.FAILSAFE = False
except ImportError:
    pyautogui = None


class Agent:
    def __init__(self, server: str, device_id: str, interval: int | float = 8,
                 screen: bool = True, fps: float = 3.0):
        self.server = server.rstrip("/")
        self.device_id = device_id
        self.screen = screen
        self.fps = max(0.5, min(fps, 12))
        # 开启真画面时高频轮询任务，保证键鼠直控低延迟
        self.interval = 0.35 if screen and interval == 8 else max(0.2, interval)
        self.running = True
        self._stop = threading.Event()
        self.hardware = self.collect_hardware()

    # ---------- HTTP ----------
    def _post(self, path: str, data: dict, timeout: int = 10) -> dict:
        body = json.dumps(data).encode()
        req = urllib.request.Request(
            self.server + path, data=body,
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read())

    def _get(self, path: str) -> dict:
        with urllib.request.urlopen(self.server + path, timeout=10) as r:
            return json.loads(r.read())

    # ---------- 硬件配置与实时资源 ----------
    def collect_hardware(self) -> dict:
        """采集一次硬件静态配置（CPU 型号/核心/内存容量/磁盘/系统/GPU/IP）。"""
        out: dict = {
            "os": platform.platform(), "arch": platform.machine(),
            "machine": platform.node(), "cpu": "", "cores": None, "threads": None,
            "mem_total_gb": None, "disk_total_gb": None, "gpu": "", "ip": "",
            "agent_version": "V0.1.0",
        }
        if psutil is not None:
            try:
                out["cores"] = psutil.cpu_count(logical=False)
                out["threads"] = psutil.cpu_count(logical=True)
                out["mem_total_gb"] = round(psutil.virtual_memory().total / (1024 ** 3), 1)
                out["disk_total_gb"] = round(psutil.disk_usage("/").total / (1024 ** 3), 1)
            except Exception:
                pass
        try:
            if "win" in platform.system().lower():
                out["cpu"] = subprocess.check_output(
                    ["wmic", "cpu", "get", "Name"], timeout=3).decode(errors="ignore").strip().splitlines()[-1]
            elif "darwin" in platform.system().lower():
                out["cpu"] = subprocess.check_output(
                    ["sysctl", "-n", "machdep.cpu.brand_string"], timeout=3).decode().strip()
            else:
                txt = open("/proc/cpuinfo", encoding="utf-8", errors="ignore").read()
                for line in txt.splitlines():
                    if line.startswith("model name"):
                        out["cpu"] = line.split(":", 1)[1].strip()
                        break
        except Exception:
            out["cpu"] = platform.processor() or platform.machine()
        # GPU：nvidia-smi 优先，Windows 用 wmic
        try:
            if shutil.which("nvidia-smi"):
                g = subprocess.check_output(
                    ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], timeout=3).decode().strip()
                out["gpu"] = g.splitlines()[0] if g else ""
            elif "win" in platform.system().lower():
                g = subprocess.check_output(
                    ["wmic", "path", "win32_VideoController", "get", "Name"],
                    timeout=3).decode(errors="ignore").strip().splitlines()
                out["gpu"] = g[1].strip() if len(g) > 1 else ""
        except Exception:
            pass
        # 本机内网 IP
        try:
            import socket
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect(("8.8.8.8", 80))
            out["ip"] = s.getsockname()[0]
            s.close()
        except Exception:
            pass
        return out

    def stats(self) -> tuple[float | None, float | None, float | None, float | None, float | None]:
        """返回 cpu%, mem%, mem_used_mb, mem_total_mb, disk%。"""
        if psutil is None:
            return None, None, None, None, None
        try:
            cpu = psutil.cpu_percent(interval=None)
            vm = psutil.virtual_memory()
            du = psutil.disk_usage("/")
            return (round(cpu, 1), round(vm.percent, 1),
                    round(vm.used / (1024 ** 2), 1), round(vm.total / (1024 ** 2), 1),
                    round(du.percent, 1))
        except Exception:
            return None, None, None, None, None

    def heartbeat(self, task_id: str | None = None) -> None:
        cpu, mem, used, total, disk = self.stats()
        self._post("/api/agent/heartbeat", {
            "device_id": self.device_id,
            "cpu_percent": cpu, "mem_percent": mem,
            "mem_used_mb": used, "mem_total_mb": total, "disk_percent": disk,
            "hardware": self.hardware,
            "task_id": task_id,
            "capabilities": ["screen", "input"] if self.screen else [],
            "ts": datetime.now().isoformat(),
        })

    # ---------- 真画面采集 ----------
    def grab_frame(self) -> tuple[str, int, int] | None:
        """返回 (base64 JPEG, 宽, 高)，失败返回 None。"""
        sysname = platform.system().lower()
        img = None
        if ImageGrab is not None:
            try:
                img = ImageGrab.grab(all_screens=False)
            except Exception:
                img = None
        if img is None:
            try:
                if "win" in sysname:
                    ps = ("Add-Type -AssemblyName System.Windows.Forms,System.Drawing; "
                          "$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; "
                          "$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; "
                          "$g=[System.Drawing.Graphics]::FromImage($bmp); "
                          "$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); "
                          "$ms=New-Object System.IO.MemoryStream; "
                          "$bmp.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png); "
                          "[Convert]::ToBase64String($ms.ToArray())")
                    out = subprocess.check_output(
                        ["powershell", "-NoProfile", "-Command", ps], timeout=6)
                    raw = base64.b64decode(out.strip())
                    buf = io.BytesIO(raw)
                    if Image is not None:
                        img = Image.open(buf).convert("RGB")
                    else:
                        return base64.b64encode(raw).decode(), 0, 0
                elif "darwin" in sysname:
                    raw = subprocess.check_output(["screencapture", "-x", "-"], timeout=6)
                    if Image is not None:
                        img = Image.open(io.BytesIO(raw)).convert("RGB")
                else:
                    for cmd in (["import", "-window", "root", "png:-"],
                                ["scrot", "-o", "-"]):
                        if shutil.which(cmd[0]):
                            raw = subprocess.check_output(cmd, timeout=6)
                            if Image is not None:
                                img = Image.open(io.BytesIO(raw)).convert("RGB")
                            break
            except Exception:
                return None
        if img is None:
            return None
        try:
            w, h = img.size
            if Image is not None:
                if w > 1280:
                    nh = int(h * 1280 / w)
                    img = img.resize((1280, nh), Image.BILINEAR)
                    w, h = img.size
                if img.mode != "RGB":
                    img = img.convert("RGB")
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=62, optimize=False)
                return base64.b64encode(buf.getvalue()).decode(), w, h
        except Exception:
            return None
        return None

    def screen_loop(self) -> None:
        gap = 1.0 / self.fps
        print(f"[Agent {self.device_id}] 真画面采集已启动 {self.fps}fps")
        while not self._stop.is_set():
            t0 = time.time()
            try:
                frame = self.grab_frame()
                if frame:
                    b64, w, h = frame
                    self._post("/api/agent/screen", {
                        "device_id": self.device_id,
                        "frame": b64, "w": w, "h": h,
                        "ts": time.time(),
                    }, timeout=4)
            except Exception:
                pass
            remain = gap - (time.time() - t0)
            if remain > 0:
                self._stop.wait(remain)

    # ---------- 键鼠直控 ----------
    def screen_size(self) -> tuple[int, int]:
        if pyautogui is not None:
            try:
                return pyautogui.size()
            except Exception:
                pass
        sysname = platform.system().lower()
        try:
            if "win" in sysname:
                import ctypes
                u = ctypes.windll.user32
                return u.GetSystemMetrics(0), u.GetSystemMetrics(1)
            if "linux" in sysname:
                out = subprocess.check_output(["xdotool", "getdisplaygeometry"], timeout=3)
                a, b = out.decode().split()[:2]
                return int(a), int(b)
        except Exception:
            pass
        return 1920, 1080

    def exec_input(self, ev: dict) -> tuple[bool, str]:
        sw, sh = self.screen_size()
        # 前端归一化坐标优先，兼容绝对坐标
        rx = ev.get("rx")
        ry = ev.get("ry")
        if rx is None or ry is None:
            vw = max(1, float(ev.get("vw") or sw))
            vh = max(1, float(ev.get("vh") or sh))
            rx = float(ev.get("x", 0)) / vw
            ry = float(ev.get("y", 0)) / vh
        x = max(0, min(sw, int(float(rx) * sw)))
        y = max(0, min(sh, int(float(ry) * sh)))
        kind = str(ev.get("type", "click"))
        try:
            if pyautogui is not None:
                if kind in ("click", "move", "dblclick", "rclick"):
                    pyautogui.moveTo(x, y, duration=0)
                    if kind == "click":
                        pyautogui.click(button=str(ev.get("button", "left")))
                    elif kind == "rclick":
                        pyautogui.click(button="right")
                    elif kind == "dblclick":
                        pyautogui.doubleClick()
                elif kind == "scroll":
                    pyautogui.scroll(int(ev.get("delta", 0)))
                elif kind == "key":
                    pyautogui.press(str(ev.get("key", "")))
                elif kind == "text":
                    pyautogui.write(str(ev.get("text", ""))[:500], interval=0.01)
                elif kind == "clipboard":
                    self._set_clipboard(str(ev.get("text", ""))[:4000])
                return True, "pyautogui"
            return self._exec_input_fallback(kind, x, y, ev)
        except Exception as e:
            return False, str(e)

    def _set_clipboard(self, text: str) -> None:
        sysname = platform.system().lower()
        if "win" in sysname:
            subprocess.run(["powershell", "-NoProfile", "-Command",
                            f"Set-Clipboard -Value '{text.replace(chr(39), chr(39)*2)}'"], timeout=5)
        elif "darwin" in sysname:
            subprocess.run(["pbcopy"], input=text.encode(), timeout=5)
        else:
            for cmd in (["xclip", "-selection", "clipboard"], ["xsel", "-ib"]):
                if shutil.which(cmd[0]):
                    subprocess.run(cmd, input=text.encode(), timeout=5)
                    break

    def _exec_input_fallback(self, kind: str, x: int, y: int, ev: dict) -> tuple[bool, str]:
        """零依赖回退：Windows ctypes / Linux xdotool / macOS osascript。"""
        sysname = platform.system().lower()
        if "win" in sysname:
            import ctypes
            u = ctypes.windll.user32
            u.SetCursorPos(x, y)
            if kind in ("click", "dblclick", "rclick"):
                right = kind == "rclick" or ev.get("button") == "right"
                flag = 0x0008 if right else 0x0002
                u.mouse_event(flag, 0, 0, 0, 0)
                u.mouse_event(0x0010 if right else 0x0004, 0, 0, 0, 0)
                if kind == "dblclick":
                    u.mouse_event(flag, 0, 0, 0, 0)
                    u.mouse_event(0x0010 if right else 0x0004, 0, 0, 0, 0)
            elif kind == "scroll":
                u.mouse_event(0x0800, 0, 0, int(ev.get("delta", 0)) * 120, 0)
            elif kind == "key":
                vk = ord(str(ev.get("key", "")).upper()[:1])
                u.keybd_event(vk, 0, 0, 0)
                u.keybd_event(vk, 0, 0x0002, 0)
            elif kind == "clipboard":
                self._set_clipboard(str(ev.get("text", ""))[:4000])
            return True, "ctypes"
        if "linux" in sysname and shutil.which("xdotool"):
            if kind in ("click", "dblclick", "rclick"):
                btn = "3" if kind == "rclick" or ev.get("button") == "right" else "1"
                cmd = ["xdotool", "mousemove", str(x), str(y), "click",
                       "--repeat", "2" if kind == "dblclick" else "1", btn]
            elif kind == "scroll":
                cmd = ["xdotool", "mousemove", str(x), str(y), "click",
                       "4" if int(ev.get("delta", 0)) > 0 else "5"]
            elif kind == "key":
                cmd = ["xdotool", "key", str(ev.get("key", ""))]
            elif kind == "text":
                cmd = ["xdotool", "type", "--", str(ev.get("text", ""))[:500]]
            elif kind == "clipboard":
                self._set_clipboard(str(ev.get("text", ""))[:4000])
                return True, "xclip"
            else:
                return True, "noop"
            subprocess.run(cmd, timeout=5)
            return True, "xdotool"
        if "darwin" in sysname:
            script = f'tell application "System Events" to click at {{{x}, {y}}}'
            subprocess.run(["osascript", "-e", script], timeout=5)
            return True, "osascript"
        return False, "当前系统无可用输入后端，请安装 pyautogui 或 xdotool"

    # ---------- 任务执行 ----------
    def run_command(self, command: str) -> tuple[bool, str]:
        if not command:
            return True, "空命令（预期由 DSH/CrossDesk MCP 处理）"
        if command.startswith("REMOTE_INPUT "):
            try:
                ev = json.loads(command[len("REMOTE_INPUT "):])
                return self.exec_input(ev)
            except Exception as e:
                return False, "REMOTE_INPUT 解析失败: " + str(e)
        try:
            out = subprocess.run(
                command, shell=True, capture_output=True, text=True,
                timeout=600,
            )
            text = (out.stdout or "") + ("\n" + out.stderr if out.stderr else "")
            return out.returncode == 0, text[-2000:]
        except Exception as e:
            return False, str(e)

    def loop(self) -> None:
        print(f"[Agent {self.device_id}] 连接 {self.server}，系统 {platform.system()}，"
              f"真画面={'开' if self.screen else '关'}，轮询={self.interval}s")
        if self.screen:
            t = threading.Thread(target=self.screen_loop, daemon=True)
            t.start()
        while not self._stop.is_set():
            try:
                self.heartbeat()
                pending = self._get(f"/api/task/pending/{self.device_id}").get("tasks", [])
                for t in pending:
                    print(f"  执行任务 {t['id']}: {t['title']}")
                    self.heartbeat(task_id=t["id"])
                    ok, result = self.run_command(t.get("command", ""))
                    self._post(f"/api/task/{t['id']}/result?ok={'true' if ok else 'false'}",
                               {"result": str(result)})
            except Exception as e:
                print(f"  [warn] {e}")
            self._stop.wait(self.interval)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--server", default=os.environ.get("ZK_SERVER", ""),
                    help="中控台地址，如 http://192.168.1.11:8000")
    ap.add_argument("--id", required=True, help="设备 id，对应 devices.yaml")
    ap.add_argument("--interval", type=float, default=8)
    ap.add_argument("--screen", dest="screen", action="store_true", default=True,
                    help="开启真画面采集与键鼠直控（默认开启）")
    ap.add_argument("--no-screen", dest="screen", action="store_false",
                    help="关闭真画面采集")
    ap.add_argument("--fps", type=float, default=3.0, help="真画面帧率")
    args = ap.parse_args()
    if not args.server:
        ap.error("请用 --server 指定中控台地址，或设置 ZK_SERVER 环境变量")
    try:
        Agent(args.server, args.id, args.interval, args.screen, args.fps).loop()
    except KeyboardInterrupt:
        print("\nAgent 已停止")
