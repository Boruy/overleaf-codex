"""Read local Codex projects and their user-visible conversation history."""

from contextlib import closing
from hashlib import sha256
import json
import ntpath
import os
from pathlib import Path, PureWindowsPath
import re
import sqlite3


PROJECT_ID = re.compile(r"[a-zA-Z0-9_-]{1,56}")
THREAD_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
CHAT_LIST_FILTERS = {"currentAccountOnly": True, "modelProviders": []}
ITEM_PAGE_SIZE = 48
DESKTOP_STATE_KEYS = (
    "electron-renderer-content-owner",
    "local-projects",
    "app-server-project-id-by-legacy-project-id-by-host",
    "thread-project-assignments",
    "projectless-thread-ids",
)


class NativeError(Exception):
    def __init__(self, message, status=502, *, rpc_code=None):
        super().__init__(message)
        self.status = status
        self.rpc_code = rpc_code


def workspace_key(path):
    if PureWindowsPath(path).is_absolute():
        path = ntpath.normcase(ntpath.normpath(path))
        if path.startswith("\\\\?\\unc\\"):
            return "\\\\" + path[8:]
        return path.removeprefix("\\\\?\\")
    return os.path.normpath(path)


def workspace_contains(root, path):
    if not isinstance(path, str) or not path:
        return False
    paths = ntpath if PureWindowsPath(root).is_absolute() else os.path
    try:
        return paths.commonpath([root, workspace_key(path)]) == root
    except ValueError:
        return False


def desktop_conversation_id(project_id, thread_id):
    return "desktop-" + sha256(f"{project_id}/{thread_id}".encode("utf-8")).hexdigest()[:48]


def pages(connection, method, params):
    cursor = None
    seen = set()
    while True:
        result = connection.call(method, {**params, "cursor": cursor})
        yield result["data"]
        next_cursor = result.get("nextCursor")
        if not next_cursor:
            return
        if next_cursor in seen:
            raise NativeError("本机 Codex 返回了重复的分页位置。")
        seen.add(next_cursor)
        cursor = next_cursor


def public_message(item):
    kind = item["type"]
    if kind == "userMessage":
        labels = {"image": "[图片]", "localImage": "[图片]", "audio": "[音频]", "localAudio": "[音频]"}
        text = "\n".join(part["text"] if part["type"] == "text" else labels[part["type"]]
                         for part in item["content"] if part["type"] == "text" or part["type"] in labels)
        role = "user"
        view = "message"
    elif kind in ("agentMessage", "plan", "reasoning"):
        role = "assistant"
        if kind == "reasoning":
            text = "\n\n".join(item["summary"])
            view = "summary"
        else:
            text = item["text"]
            view = "message"
            if kind == "plan":
                view = "plan"
            elif item.get("phase") == "commentary":
                view = "commentary"
    else:
        return None
    return {"role": role, "text": text, "kind": view} if text.strip() else None


def desktop_state(home):
    # Current Desktop writes to SQLite. Older versions retain the JSON
    # snapshot, which may lag behind the live assignments.
    try:
        state = json.loads((home / ".codex-global-state.json").read_bytes())
    except (OSError, ValueError):
        state = {}
    if not isinstance(state, dict):
        state = {}
    database = home / ".codex-global-state.sqlite"
    if not database.is_file():
        return state
    try:
        with closing(sqlite3.connect(database.absolute().as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
            marks = ", ".join("?" for _ in DESKTOP_STATE_KEYS)
            rows = db.execute(
                f"SELECT key, value FROM settings WHERE scope = 'global' AND key IN ({marks})",
                DESKTOP_STATE_KEYS,
            )
            state.update({key: json.loads(value) for key, value in rows})
            owner = state.get("electron-renderer-content-owner", "")
            key = f"electron-owner-value:thread-workspace-root-hints:{owner}"
            hint = db.execute("SELECT value FROM settings WHERE scope = 'global' AND key = ?", (key,)).fetchone()
            if hint:
                state[key] = json.loads(hint[0])
    except (OSError, ValueError, sqlite3.Error):
        pass
    return state


class DesktopProjects:
    def __init__(self, connection, home):
        self.connection = connection
        self.home = home
        try:
            self.projects = {
                entry["id"]: entry
                for page in pages(connection, "project/list", {"limit": 100})
                for entry in page if PROJECT_ID.fullmatch(entry["id"])
            }
        except NativeError as error:
            if error.rpc_code == -32601:
                raise NativeError("当前本机 Codex 版本不支持读取桌面项目，请更新桌面版 Codex。", 422) from error
            raise

        state = desktop_state(home)
        self.assignments = state.get("thread-project-assignments") or {}
        self.projectless = set(state.get("projectless-thread-ids") or [])
        owner = state.get("electron-renderer-content-owner", "")
        self.root_hints = state.get(f"electron-owner-value:thread-workspace-root-hints:{owner}") or {}
        self.canonical_ids = {identifier: identifier for identifier in self.projects}
        for entry in self.projects.values():
            legacy = entry.get("metadata", {}).get("codex.localProjectId")
            if legacy:
                self.canonical_ids[legacy] = entry["id"]
        for host, remapped in (state.get("app-server-project-id-by-legacy-project-id-by-host") or {}).items():
            if host == "local" or (host.startswith("local:") and workspace_key(host[6:]) == workspace_key(str(home))):
                self.canonical_ids.update(
                    (legacy, current) for legacy, current in remapped.items() if current in self.projects
                )
        self.roots = sorted(
            ((workspace_key(root["path"]), entry["id"]) for entry in self.projects.values()
             for root in entry["roots"]),
            key=lambda entry: len(entry[0]), reverse=True,
        )
        for legacy, entry in (state.get("local-projects") or {}).items():
            if legacy not in self.canonical_ids:
                by_roots = {self.root_project(path) for path in entry.get("rootPaths", [])} - {None}
                if len(by_roots) == 1:
                    self.canonical_ids[legacy] = by_roots.pop()

    def list(self):
        return [{"id": entry["id"], "name": entry["name"]} for entry in self.projects.values()]

    def project(self, project_id):
        entry = self.projects.get(project_id)
        if entry is None:
            raise NativeError("桌面项目已移除或不可用，请重新选择。", 422)
        return entry

    def root_project(self, path):
        matches = [(root, project_id) for root, project_id in self.roots if workspace_contains(root, path)]
        if matches:
            root, project_id = matches[0]
            if all(other_root != root or other_id == project_id for other_root, other_id in matches[1:]):
                return project_id
        return None

    def recorded_workspace_project(self, thread):
        # Some older desktop threads only recorded their selected workspace
        # roots in the session header. The thread cwd alone is not membership.
        path = thread.get("path")
        if not path or not self.root_project(thread.get("cwd")):
            return None
        try:
            session = Path(path).resolve()
            if session.suffix != ".jsonl" or not session.is_relative_to(self.home.resolve()):
                return None
            with session.open("rb") as file:
                event = json.loads(file.readline(1024 * 1024))
            if not isinstance(event, dict) or event.get("type") != "session_meta":
                return None
            payload = event.get("payload")
            if isinstance(payload, dict) and payload.get("id") == thread["id"]:
                candidates = {self.root_project(root) for root in (payload.get("runtime_workspace_roots") or [])}
                candidates.discard(None)
                if len(candidates) == 1:
                    return candidates.pop()
        except (OSError, ValueError):
            pass
        return None

    def membership(self, thread):
        if thread.get("projectId"):
            return self.canonical_ids.get(thread["projectId"])
        identifier = thread["id"]
        if identifier in self.projectless:
            return None
        assignment = self.assignments.get(identifier)
        if assignment:
            return self.canonical_ids.get(assignment.get("projectId")) if assignment.get("projectKind") == "local" else None
        return self.root_project(self.root_hints.get(identifier)) or self.recorded_workspace_project(thread)

    def chats(self, project_id):
        self.project(project_id)
        chats = {}
        for archived in (False, True):
            for native_project_id in (project_id, None):
                filters = {**CHAT_LIST_FILTERS, "projectId": native_project_id, "archived": archived,
                           "limit": 100, "sortKey": "updated_at"}
                for page in pages(self.connection, "thread/list", filters):
                    for thread in page:
                        identifier = thread["id"]
                        if (identifier not in chats and THREAD_ID.fullmatch(identifier)
                                and self.membership(thread) == project_id):
                            chats[identifier] = {
                                "id": identifier,
                                "conversation": desktop_conversation_id(project_id, identifier),
                                "title": thread.get("name") or thread.get("preview") or "未命名对话",
                                "archived": archived,
                                "updatedAt": thread.get("updatedAt") or 0,
                            }
        return sorted(chats.values(), key=lambda chat: (chat["archived"], -chat["updatedAt"]))

    def chat(self, project_id, thread_id):
        self.project(project_id)
        for archived in (False, True):
            result = self.connection.call("thread/list", {
                **CHAT_LIST_FILTERS, "includedThreadIds": [thread_id], "archived": archived, "limit": 1,
            })
            for thread in result["data"]:
                if thread["id"] == thread_id and self.membership(thread) == project_id:
                    return thread
        raise NativeError("桌面对话已移出这个项目，或当前账号无法读取。请重新载入项目。", 422)

    def legacy_messages(self, thread_id):
        turns = self.connection.call("thread/read", {"threadId": thread_id, "includeTurns": True})["thread"]["turns"]
        return [message for turn in turns for item in turn["items"] if (message := public_message(item))]

    def history(self, thread, cursor):
        thread_id = thread["id"]
        if thread.get("historyMode") == "paginated":
            result = self.connection.call("thread/items/list", {
                "threadId": thread_id, "sortDirection": "desc", "limit": ITEM_PAGE_SIZE, "cursor": cursor,
            })
            messages = [message for entry in reversed(result["data"]) if (message := public_message(entry["item"]))]
            return {"messages": messages, "nextCursor": result.get("nextCursor")}
        if cursor is not None and not re.fullmatch(r"[0-9]{1,10}", cursor):
            raise NativeError("旧版对话的分页位置无效。", 400)
        messages = self.legacy_messages(thread_id)
        end = min(int(cursor), len(messages)) if cursor is not None else len(messages)
        start = max(0, end - ITEM_PAGE_SIZE)
        return {"messages": messages[start:end], "nextCursor": str(start) if start else None}

    def messages_for_continuation(self, thread):
        thread_id = thread["id"]
        if thread.get("historyMode") != "paginated":
            yield self.legacy_messages(thread_id)
            return
        for page in pages(self.connection, "thread/items/list", {
            "threadId": thread_id, "sortDirection": "asc", "limit": ITEM_PAGE_SIZE,
        }):
            yield [message for entry in page if (message := public_message(entry["item"]))]
