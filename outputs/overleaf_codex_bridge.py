"""Authenticated loopback bridge from Tampermonkey to native Codex."""

import argparse
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock, Thread

from overleaf_codex_desktop import PROJECT_ID, THREAD_ID, NativeError, desktop_conversation_id
from overleaf_codex_native import VERSION, CodexProjectMemory, NativeCodex
from overleaf_codex_transfer import TransferError, read_attachments


ADDRESS = ("127.0.0.1", 18765)
MAX_BODY = 32 * 1024 * 1024
PROJECT = re.compile(r"(?:cn\.overleaf\.com|www\.overleaf\.com|overleaf\.com)/[a-zA-Z0-9_-]{1,128}")
CONVERSATION = re.compile(r"[a-zA-Z0-9_-]{1,64}")
MEMORY_ID = re.compile(r"(?:[a-f0-9]{24})?")
REQUEST_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
SKILL_ID = re.compile(r"[a-f0-9]{64}")
KEPT_RESULTS = 16
ROUTES = (
    "/native/settings", "/native/turn", "/native/turn/start", "/native/turn/status",
    "/native/memory/note", "/native/account-memory", "/native/account-memory/save",
    "/native/skills", "/native/file/download",
    "/native/desktop/projects", "/native/desktop/project", "/native/desktop/history",
)


def valid(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def desktop_selection(payload, required=False):
    project = payload.get("desktop_project_id", "")
    thread = payload.get("desktop_thread_id", "")
    if ((required or project != "") and not valid(PROJECT_ID, project)
            or thread != "" and (not project or not valid(THREAD_ID, thread))):
        raise NativeError("桌面项目或对话标识无效。", 400)
    return project, thread


def read_turn(payload):
    project, conversation, message = (payload.get(field) for field in ("project", "conversation", "message"))
    if not valid(PROJECT, project) or not valid(CONVERSATION, conversation):
        raise NativeError("Overleaf 项目或对话信息无效。", 400)
    if not isinstance(message, str) or not message.strip():
        raise NativeError("请填写消息。", 400)
    model, effort, memory = (payload.get(field, "") for field in ("model", "effort", "memory"))
    memory_id = payload.get("codex_memory_id", "")
    if not all(isinstance(value, str) for value in (model, effort, memory)) or not valid(MEMORY_ID, memory_id):
        raise NativeError("模型设置或项目记忆格式无效。", 400)
    desktop, desktop_thread = desktop_selection(payload)
    if desktop and memory_id or desktop_thread and conversation != desktop_conversation_id(desktop, desktop_thread):
        raise NativeError("桌面项目与当前对话的关联无效。", 400)
    document = payload.get("document")
    if document is not None:
        if not isinstance(document, dict) or not (
            isinstance(document.get("name"), str)
            and isinstance(document.get("text"), str)
            and isinstance(document.get("writable"), bool)
        ):
            raise NativeError("Overleaf 文件格式无效。", 400)
        document = {key: document[key] for key in ("name", "text", "writable")}
    carry_over = payload.get("carry_over", [])
    keys = ("message", "reply", "outcome")
    if not isinstance(carry_over, list) or any(
        not isinstance(turn, dict) or any(not isinstance(turn.get(key), str) for key in keys)
        for turn in carry_over
    ):
        raise NativeError("原对话记录格式无效。", 400)
    result = {
        "project": project, "conversation": conversation, "message": message,
        "model": model, "effort": effort, "memory": memory, "codex_memory_id": memory_id,
        "document": document, "carry_over": [{key: turn[key] for key in keys} for turn in carry_over],
    }
    if desktop:
        result.update(desktop_project_id=desktop, desktop_thread_id=desktop_thread)
    attachments = read_attachments(payload.get("attachments", []))
    if attachments:
        result["attachments"] = attachments
    skills = payload.get("skill_ids", [])
    if not isinstance(skills, list) or len(skills) > 8 or any(not valid(SKILL_ID, skill) for skill in skills):
        raise NativeError("技能选择无效。请重新选择本机技能。", 400)
    if skills:
        result["skill_ids"] = skills
    if "request_id" in payload:
        result["request_id"] = turn_key(payload)[2]
    return result


def turn_key(payload):
    key = (payload.get("project"), payload.get("conversation"), payload.get("request_id"))
    if not all(valid(pattern, value) for pattern, value in zip((PROJECT, CONVERSATION, REQUEST_ID), key)):
        raise NativeError("请求标识无效。", 400)
    return key


@dataclass
class TurnJob:
    fingerprint: bytes
    response: dict


class BridgeServer(ThreadingHTTPServer):
    def __init__(self, address, native):
        self.native = native
        self.token = secrets.token_hex(24)
        self.request_slot = Lock()
        self.jobs_lock = Lock()
        self.jobs = {}
        super().__init__(address, BridgeRequest)

    def server_close(self):
        super().server_close()
        self.native.close()

    def run_native(self, operation, *args):
        try:
            return operation(*args)
        except NativeError as error:
            if error.status == 504:
                self.native.close()
            raise

    def start_turn(self, payload):
        key = turn_key(payload)
        turn = read_turn(payload)
        fingerprint = sha256(json.dumps(turn, sort_keys=True).encode("ascii")).digest()
        with self.jobs_lock:
            existing = self.jobs.get(key)
            if existing is not None:
                if existing.fingerprint != fingerprint:
                    raise NativeError("请求标识已经用于另一条消息。", 409)
                return {"state": existing.response["state"]}
            if not self.request_slot.acquire(blocking=False):
                raise NativeError("Codex 正在处理另一条请求，请稍后重试。", 409)
            job = TurnJob(fingerprint, {"state": "running"})
            self.jobs[key] = job
            try:
                Thread(target=self.run_turn_job, args=(job, turn), daemon=True).start()
            except RuntimeError:
                del self.jobs[key]
                self.request_slot.release()
                raise NativeError("本地桥接无法启动 Codex 请求。") from None
            # Keep completed replies available for reconnects without retaining
            # old document snapshots or discarding any native conversation items.
            for expired in tuple(self.jobs)[:-(KEPT_RESULTS + 1)]:
                del self.jobs[expired]
            return {"state": "running"}

    def run_turn_job(self, job, turn):
        def publish_activity(activity):
            with self.jobs_lock:
                job.response = {"state": "running", **activity}

        reply = {"state": "failed", "error": "原生 Codex 桥接无法读取当前工作状态。"}
        try:
            result = self.run_native(self.native.turn, turn, publish_activity)
            reply = {"state": "completed", "result": result}
        except (NativeError, TransferError) as error:
            reply["error"] = str(error)
        except (OSError, ValueError, KeyError):
            pass
        finally:
            with self.jobs_lock:
                if reply["state"] == "failed":
                    reply = {**job.response, **reply}
                job.response = reply
                self.request_slot.release()

    def turn_status(self, payload):
        key = turn_key(payload)
        with self.jobs_lock:
            job = self.jobs.get(key)
            return job.response if job is not None else {"state": "missing"}


class BridgeRequest(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def log_message(self, *_args):
        pass

    def read_payload(self):
        host = f"{self.server.server_address[0]}:{self.server.server_port}"
        if self.headers.get("Host") != host or self.path not in ROUTES:
            raise NativeError("请更新篡改猴脚本并重启原生 Codex 桥接。", 404)
        token = self.headers.get("X-Overleaf-Codex-Token", "")
        if not token.isascii() or not secrets.compare_digest(token, self.server.token):
            # Windows can reset the socket on close if a small request body
            # is still unread, hiding the pairing error from the browser.
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if 0 < length <= 16 * 1024:
                    self.rfile.read(length)
            except (ValueError, OSError):
                pass
            raise NativeError("请使用本次启动的配对码重新配对。", 403)
        if self.headers.get_content_type() != "application/json":
            raise NativeError("请求必须是 JSON。", 415)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_BODY:
                raise NativeError("请求超出桥接传输上限，完整内容仍在编辑器中。", 413)
            body = self.rfile.read(length)
            if len(body) != length:
                raise ValueError("Incomplete request")
            payload = json.loads(body.decode("utf-8"))
        except (ValueError, TimeoutError) as error:
            raise NativeError("无法读取请求。", 400) from error
        if not isinstance(payload, dict):
            raise NativeError("请求格式无效。", 400)
        return payload

    def run_request(self):
        payload = self.read_payload()
        if self.path == "/native/turn/start":
            return self.server.start_turn(payload)
        if self.path == "/native/turn/status":
            return self.server.turn_status(payload)
        if self.path == "/native/file/download":
            return self.server.native.download_file(*turn_key(payload), payload.get("file_id"))
        if not self.server.request_slot.acquire(blocking=False):
            raise NativeError("Codex 正在处理另一条请求，请稍后重试。", 409)
        try:
            if self.path == "/native/settings":
                return self.server.run_native(self.server.native.settings)
            if self.path == "/native/desktop/projects":
                return self.server.run_native(self.server.native.desktop_projects)
            if self.path == "/native/desktop/project":
                project, _ = desktop_selection(payload, required=True)
                return self.server.run_native(self.server.native.desktop_project, project)
            if self.path == "/native/desktop/history":
                project, thread = desktop_selection(payload, required=True)
                cursor = payload.get("cursor")
                if not thread or cursor is not None and (not isinstance(cursor, str) or len(cursor) > 4096):
                    raise NativeError("桌面对话的分页请求无效。", 400)
                return self.server.run_native(self.server.native.desktop_history, project, thread, cursor)
            if self.path == "/native/skills":
                source = payload.get("codex_memory_id", "")
                desktop, _ = desktop_selection(payload)
                if not valid(MEMORY_ID, source):
                    raise NativeError("项目技能来源无效。", 400)
                return self.server.run_native(self.server.native.skills, source, desktop)
            if self.path == "/native/account-memory":
                return {"account": self.server.run_native(self.server.native.account_memory)}
            if self.path == "/native/account-memory/save":
                return {"account": self.server.run_native(self.server.native.save_account_memory, payload)}
            if self.path == "/native/memory/note":
                if not valid(PROJECT, payload.get("project")):
                    raise NativeError("Overleaf 项目信息无效。", 400)
                return self.server.native.save_project_memory(payload)
            return self.server.run_native(self.server.native.turn, read_turn(payload))
        finally:
            self.server.request_slot.release()

    def do_POST(self):
        status = 200
        try:
            result = self.run_request()
        except (NativeError, TransferError) as error:
            status, result = error.status, {"error": str(error)}
        except (OSError, ValueError, KeyError):
            status, result = 500, {"error": "原生 Codex 桥接无法读取当前工作状态。"}
        body = json.dumps(result).encode("ascii")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (ConnectionError, TimeoutError):
            # The browser may refresh or its extension may abandon this socket.
            # A completed asynchronous turn is still available via turn/status.
            pass


def main():
    parser = argparse.ArgumentParser(description="Native Codex bridge for Overleaf")
    parser.add_argument("--codex", help="Path to the Codex executable")
    parser.add_argument("--codex-project", help="Absolute workspace path for Codex project memory")
    parser.add_argument("--codex-project-name", help="Display name of the chosen memory source")
    parser.add_argument("--data-dir", type=Path, help="Local storage for Overleaf project-to-thread links")
    options = parser.parse_args()
    binary_name = "codex.exe" if os.name == "nt" else "codex"
    executable = shutil.which(options.codex or binary_name)
    if not executable or (os.name == "nt" and Path(executable).suffix.lower() != ".exe"):
        parser.exit(1, "找不到 Codex 可执行文件，请使用 --codex 指定 codex.exe 的完整路径。\n")
    source = None
    if options.codex_project:
        workspace = Path(options.codex_project).expanduser()
        if not workspace.is_absolute():
            parser.error("--codex-project must be an absolute workspace path")
        codex_home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser()
        source = CodexProjectMemory(
            str(workspace), options.codex_project_name or workspace.name,
            codex_home / "memories" / "MEMORY.md",
        )
    default_root = Path(os.environ.get("LOCALAPPDATA") or Path.home() / ".local" / "share")
    native = NativeCodex(str(Path(executable).resolve()),
                         (options.data_dir or default_root / "OverleafCodex" / "native").resolve(), source)
    try:
        with BridgeServer(ADDRESS, native) as server:
            print(f"Overleaf 原生 Codex {VERSION} 已启动。地址 http://{ADDRESS[0]}:{ADDRESS[1]}", flush=True)
            print(f"配对码 {server.token}", flush=True)
            if source:
                print(f"Codex 记忆来源 {source.name}", flush=True)
            print("在 Overleaf 的 Codex 面板配对。按 Ctrl+C 停止。", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        print("\nOverleaf Codex 已停止。")
    except OSError as error:
        parser.exit(1, f"无法监听本机 {ADDRESS[1]} 端口。{error}\n")


if __name__ == "__main__":
    main()
