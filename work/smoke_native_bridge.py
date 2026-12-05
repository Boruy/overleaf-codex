import argparse
from base64 import b64decode, b64encode
from collections import deque
import json
import os
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import monotonic, sleep
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "outputs"))
from overleaf_codex_bridge import BridgeRequest, BridgeServer
from overleaf_codex_native import (
    BrowserDocument, CodexProjectMemory, NativeCodex, compaction_flags, connect_native, session_guard,
)


class StubNative:
    def __init__(self):
        self.requests = []

    def settings(self):
        return {"models": [{"id": "sample"}], "project": None, "memory_error": ""}

    def turn(self, request, on_activity=None):
        self.requests.append(request)
        return {"reply": "done", "updated": request["document"]["text"], "note": ""}

    def close(self):
        pass


def with_server(native, action):
    with BridgeServer(("127.0.0.1", 0), native) as server:
        worker = Thread(target=server.serve_forever)
        worker.start()
        opener = build_opener(ProxyHandler({}))

        def send(path, payload, pair=True):
            headers = {"Content-Type": "application/json"}
            if pair:
                headers["X-Overleaf-Codex-Token"] = server.token
            request = Request(
                f"http://127.0.0.1:{server.server_port}/native/{path}",
                data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers=headers,
            )
            try:
                response = opener.open(request, timeout=190)
            except HTTPError as error:
                response = error
            with response:
                assert "Access-Control-Allow-Origin" not in response.headers
                return response.status, json.load(response)

        try:
            return action(send)
        finally:
            server.shutdown()
            worker.join()


def fake_memory(root):
    index = root / "MEMORY.md"
    index.write_text(
        '# Task Group: synthetic ExamplePaper\n'
        'applies_to: cwd=p:\\EXAMPLE_PAPER; reuse_rule=Use scoped notes\n'
        '- The approved test name is Demo.\n'
        '# Task Group: referencing the same name from an unrelated project\n'
        'applies_to: cwd=P:\\Other; reuse_rule=Unrelated\n'
        '- This text must never be attached to the chosen project.\n',
        encoding="utf-8",
    )
    return CodexProjectMemory(r"P:\example_paper", "ExamplePaper (synthetic)", index)


def payload():
    return {
        "project": "cn.overleaf.com/testing", "conversation": "initial",
        "message": "Change Test to Demo", "model": "", "effort": "", "memory": "",
        "codex_memory_id": "", "carry_over": [],
        "document": {"name": "main.tex", "text": r"\emph{Test café} \cite{demo}", "writable": True},
    }


def transport():
    began = Event()
    release = Event()

    class DelayedNative(StubNative):
        def turn(self, request, on_activity=None):
            self.requests.append(request)
            on_activity({"progress": ["已读取当前文件。"], "reasoning_summary": "已核对引用。"})
            began.set()
            if not release.wait(8):
                raise RuntimeError("The bridge did not acknowledge the request before the turn finished.")
            return {"reply": "The result survived.", "updated": "updated document", "note": "",
                    "reasoning_summary": "已核对引用。"}

    native = DelayedNative()

    def check(send):
        original = {**payload(), "request_id": str(uuid4())}
        ticket = {field: original[field] for field in ("project", "conversation", "request_id")}
        assert send("turn/start", original, pair=False)[0] == 403
        assert send("turn/start", original) == (200, {"state": "running"})
        assert began.wait(2)
        assert send("turn/status", ticket) == (200, {
            "state": "running", "progress": ["已读取当前文件。"], "reasoning_summary": "已核对引用。",
        })
        assert send("turn/start", original) == (200, {"state": "running"})
        assert send("turn/start", {**original, "message": "different"})[0] == 409
        assert send("turn/start", {**original, "request_id": str(uuid4())})[0] == 409
        assert send("turn/status", {**ticket, "project": "cn.overleaf.com/another"}) == (200, {"state": "missing"})

        # Inject the Windows error at the same write point as the reported traceback.
        class AbortedSocket:
            def write(self, _body):
                raise ConnectionAbortedError(10053, "Software caused connection abort")

        sink = object.__new__(BridgeRequest)
        sink.run_request = lambda: {"state": "running"}
        sink.send_response = lambda _status: None
        sink.send_header = lambda *_args: None
        sink.end_headers = lambda: None
        sink.wfile = AbortedSocket()
        sink.do_POST()

        release.set()
        deadline = monotonic() + 3
        while monotonic() < deadline:
            status, state = send("turn/status", ticket)
            assert status == 200
            if state["state"] == "completed":
                break
            sleep(0.02)
        assert state == {"state": "completed", "result": {
            "reply": "The result survived.", "updated": "updated document", "note": "",
            "reasoning_summary": "已核对引用。",
        }}
        assert send("turn/start", original) == (200, {"state": "completed"})
        assert send("turn/status", ticket) == (200, state)
        assert len(native.requests) == 1

    try:
        with_server(native, check)
    finally:
        release.set()
    print("Verified Windows socket abort, nonblocking polling, duplicate retry, and result recovery.")


def verify_reasoning(root):
    def event(method, **params):
        return {"method": method, "params": {"threadId": "thread", "turnId": "turn", **params}}

    connection = SimpleNamespace(pending_events=deque([
        event("item/reasoning/textDelta", itemId="rs1", delta="Internal reasoning"),
        event("item/reasoning/summaryTextDelta", itemId="rs1", summaryIndex=0, delta="检查"),
        event("item/reasoning/summaryTextDelta", itemId="rs1", summaryIndex=0, delta="引用。"),
        event("item/reasoning/summaryTextDelta", itemId="rs1", summaryIndex=1, turnId="old",
              delta="Unrelated turn"),
        event("item/completed", item={"id": "rs1", "type": "reasoning",
                                      "summary": ["已检查引用。"], "content": ["Internal reasoning"]}),
        event("item/completed", item={"id": "rs1", "type": "reasoning",
                                      "summary": [], "content": ["Internal reasoning"]}),
        event("item/started", item={"id": "plan", "type": "agentMessage", "phase": "commentary", "text": ""}),
        event("item/agentMessage/delta", itemId="plan", delta="我会核对引用。"),
        event("item/completed", item={"id": "plan", "type": "agentMessage", "phase": "commentary",
                                      "text": "我先核对引用。"}),
        event("item/started", item={"id": "read", "type": "dynamicToolCall", "tool": "read_overleaf_file"}),
        event("item/completed", item={"id": "read", "type": "dynamicToolCall",
                                      "tool": "read_overleaf_file", "success": True}),
        event("item/completed", item={"id": "reply", "type": "agentMessage", "phase": "final_answer",
                                      "text": "已完成。"}),
        event("turn/completed", turn={"id": "turn", "status": "completed"}),
    ]))
    published = []
    native = NativeCodex("unused", root)
    reply, activity = native.wait_for_turn(connection, "thread", "turn", root / "thread.json", published.append)
    assert reply == "已完成。"
    assert activity["reasoning_summary"] == "已检查引用。"
    assert activity["commentary"] == "我先核对引用。"
    assert "已读取当前 Overleaf 源文件。" in activity["progress"]
    assert published[0]["progress"] and published[0]["reasoning_summary"] == ""
    assert any(update["commentary"] == "我会核对引用。" for update in published)
    assert "Internal reasoning" not in json.dumps(published, ensure_ascii=False)
    assert "Unrelated turn" not in json.dumps(published, ensure_ascii=False)

    connection.pending_events.extend([
        event("error", willRetry=True),
        event("item/completed", item={"id": "reply", "type": "agentMessage", "text": "只有答复。"}),
        event("turn/completed", turn={"id": "turn", "status": "completed"}),
    ])
    reply, activity = native.wait_for_turn(connection, "thread", "turn", root / "thread.json")
    assert reply == "只有答复。" and activity["reasoning_summary"] == ""
    assert "模型请求遇到错误，Codex 正在重试。" in activity["progress"]
    assert activity["progress"][-1] == "Codex 已返回答复。"


def verify_memory_submission(root, sample):
    native = NativeCodex("unused", root, sample)
    note = "本项目的稿件只使用已核对的实验结果。"
    request = {"project": "cn.overleaf.com/testing", "codex_memory_id": sample.id, "text": note}
    original = sample.index_path.read_bytes()

    def check(send):
        assert send("memory/note", request, pair=False)[0] == 403
        assert send("memory/note", {**request, "project": "example.com/other"})[0] == 400
        assert send("memory/note", {**request, "codex_memory_id": "fe" * 12})[0] == 422
        assert send("memory/note", {**request, "text": " "})[0] == 400
        assert send("memory/note", {**request, "text": "x" * 2001})[0] == 400
        assert send("memory/note", request) == (200, {"saved": True})
        assert send("memory/note", request) == (200, {"saved": True})

    with_server(native, check)
    notes = list((root / "extensions" / "ad_hoc" / "notes").iterdir())
    assert len(notes) == 1 and notes[0].suffix == ".md"
    assert note in notes[0].read_text(encoding="utf-8")
    assert sample.workspace in notes[0].read_text(encoding="utf-8")
    assert sample.index_path.read_bytes() == original


def verify_account_import(root):
    class FakeSession:
        def __init__(self):
            self.email = "first@example.test"
            self.pending_events = deque()
            self.submitted = []

        def call(self, method, params):
            if method == "account/read":
                assert params == {"refreshToken": False}
                return {
                    "account": {"type": "chatgpt", "email": self.email},
                    "requiresOpenaiAuth": True,
                }
            if method == "thread/start":
                return {"thread": {"id": str(uuid4())}}
            if method == "thread/resume":
                return {}
            if method == "hooks/list":
                return {"data": [{"hooks": [{
                    "source": "sessionFlags", "eventName": "preCompact", "command": "test guard",
                    "enabled": True, "async": False, "trustStatus": "trusted",
                }]}]}
            if method == "turn/start":
                self.submitted.append(params)
                turn = {"id": str(uuid4()), "status": "completed"}
                self.pending_events.append({
                    "method": "turn/completed", "params": {"threadId": params["threadId"], "turn": turn},
                })
                return {"turn": turn}
            raise AssertionError(f"Unexpected method {method}")

    class ImportedNative(NativeCodex):
        command = "test guard"

        def connect(self):
            return session

        def choose_model(self, _model, _effort):
            return "test-model", "low"

    session = FakeSession()
    native = ImportedNative("unused", root / "account-import")
    note = "导入的 ChatGPT 帐号偏好。"

    def check(send):
        assert send("account-memory", {}, pair=False)[0] == 403
        status, state = send("account-memory", {})
        assert status == 200 and state["account"]["text"] == ""
        first = state["account"]
        body = {"account_id": first["id"], "revision": first["revision"], "text": note}
        status, imported = send("account-memory/save", body)
        assert status == 200 and imported["account"]["text"] == note
        assert send("account-memory/save", body) == (200, imported)
        assert send("account-memory/save", {**body, "text": "stale update"})[0] == 409
        for project in ("cn.overleaf.com/one", "cn.overleaf.com/two"):
            original = {**payload(), "project": project}
            assert send("turn", original)[0] == 200
            context = session.submitted[-1]["additionalContext"]
            assert note in json.dumps(context["importedChatGPTMemory"], ensure_ascii=False)

        session.email = "second@example.test"
        status, state = send("account-memory", {})
        assert status == 200 and state["account"]["text"] == ""
        assert state["account"]["id"] != first["id"]
        assert send("account-memory/save", body)[0] == 409
        assert send("turn", {**payload(), "project": "cn.overleaf.com/one"})[0] == 409
        assert send("turn", {**payload(), "project": "cn.overleaf.com/three"})[0] == 200
        assert "importedChatGPTMemory" not in session.submitted[-1]["additionalContext"]
        session.email = "FIRST@example.test"
        assert send("account-memory", {}) == (200, imported)
        status, cleared = send("account-memory/save", {
            **body, "text": "", "revision": imported["account"]["revision"],
        })
        assert status == 200 and cleared["account"]["text"] == ""
        assert send("turn", {**payload(), "project": "cn.overleaf.com/one"})[0] == 200
        current_context = session.submitted[-1]["additionalContext"]["importedChatGPTMemory"]
        assert "cleared" in json.dumps(current_context) and note not in json.dumps(current_context)

    with_server(native, check)


def verify_transfer_and_skills(root):
    skill_path = root / "SKILL.md"
    skill_path.write_text("---\nname: test-editor\ndescription: Synthetic skill\n---\nVerify input.\n", encoding="utf-8")
    result_text = b"generated inside the turn workspace"
    attachment_text = b"local attachment bytes"

    class FileSession:
        def __init__(self):
            self.pending_events = deque()
            self.turns = []

        def call(self, method, params):
            if method == "skills/list":
                return {"data": [{"skills": [
                    {"name": "test-editor", "enabled": True, "path": str(skill_path), "description": "Synthetic"},
                    {"name": "disabled", "enabled": False, "path": str(skill_path)},
                ]}]}
            if method == "thread/start":
                return {"thread": {"id": str(uuid4())}}
            if method == "hooks/list":
                return {"data": [{"hooks": [{
                    "source": "sessionFlags", "eventName": "preCompact", "command": "test guard",
                    "enabled": True, "async": False, "trustStatus": "trusted",
                }]}]}
            if method == "turn/start":
                self.turns.append(params)
                workspace = Path(params["cwd"])
                assert params["sandboxPolicy"] == {
                    "type": "workspaceWrite", "writableRoots": [str(workspace)], "networkAccess": False,
                    "excludeTmpdirEnvVar": True, "excludeSlashTmp": True,
                }
                assert (workspace / "attachments" / "01-_sample.txt").read_bytes() == attachment_text
                assert params["input"][1] == {"type": "skill", "name": "test-editor", "path": str(skill_path)}
                assert params["input"][2]["type"] == "localImage"
                assert Path(params["input"][2]["path"]).parent == workspace / "attachments"
                (workspace / "outputs" / "result.txt").write_bytes(result_text)
                turn = {"id": str(uuid4()), "status": "completed"}
                self.pending_events.append({
                    "method": "turn/completed", "params": {"threadId": params["threadId"], "turn": turn},
                })
                return {"turn": turn}
            raise AssertionError(f"Unexpected method {method}")

    class FileNative(NativeCodex):
        command = "test guard"

        def connect(self):
            return session

        def choose_model(self, _model, _effort):
            return "synthetic", "low"

    session = FileSession()
    native = FileNative("unused", root / "file-transfer")
    _, flags = compaction_flags()
    disabled = {flag for option, flag in zip(flags, flags[1:]) if option == "--disable"}
    assert "memories" not in disabled and "plugins" not in disabled

    def check(send):
        assert send("skills", {}, pair=False)[0] == 403
        code, result = send("skills", {})
        assert code == 200
        skill, = result["skills"]
        assert skill["name"] == "test-editor" and "path" not in skill
        assert native.selected_skills(session, {"message": "$test-editor please edit"})[0]["path"] == str(skill_path)
        request = {
            **payload(), "request_id": str(uuid4()), "skill_ids": [skill["id"]],
            "attachments": [
                {"name": "../sample.txt", "data": b64encode(attachment_text).decode("ascii")},
                {"name": "figure.png", "data": b64encode(b"image fixture").decode("ascii")},
            ],
        }
        assert send("turn/start", {**request, "attachments": request["attachments"] * 5})[0] == 413
        assert send("turn/start", request) == (200, {"state": "running"})
        ticket = {key: request[key] for key in ("project", "conversation", "request_id")}
        deadline = monotonic() + 3
        while monotonic() < deadline:
            _, status = send("turn/status", ticket)
            if status["state"] != "running":
                break
            sleep(0.02)
        assert status["state"] == "completed", status
        artifact, = status["result"]["files"]
        assert artifact["name"] == "result.txt" and "data" not in artifact
        file_request = {**ticket, "file_id": artifact["id"]}
        assert send("file/download", file_request, pair=False)[0] == 403
        assert send("file/download", {**file_request, "conversation": "other"})[0] == 404
        assert send("file/download", {**file_request, "file_id": "../result.txt"})[0] == 400
        code, download = send("file/download", file_request)
        assert code == 200 and b64decode(download["data"]) == result_text
        assert send("turn/start", request) == (200, {"state": "completed"})
        assert len(session.turns) == 1

    with_server(native, check)


def simulated(root):
    sample = fake_memory(root)
    verify_reasoning(root)
    verify_memory_submission(root, sample)
    verify_account_import(root)
    verify_transfer_and_skills(root)
    notes = sample.read()
    assert "The approved test name" in notes and "never be attached" not in notes
    document = BrowserDocument({"name": "paper.tex", "text": "introduction\nTest Test\nsummary\n", "writable": True})
    assert document.handle("read_overleaf_file", {"start_line": 2, "end_line": 2}) == "Test Test\n"
    try:
        document.handle("edit_overleaf_file", {"edits": [{"before": "Test", "after": "Demo"}]})
    except ValueError:
        pass
    else:
        raise AssertionError("Ambiguous edit was accepted.")
    assert document.text == document.original
    document.handle("edit_overleaf_file", {"edits": [{"before": "Test Test", "after": "Demo Demo"}]})
    assert document.text == "introduction\nDemo Demo\nsummary\n"
    native = StubNative()

    def check(send):
        assert send("settings", {}, pair=False)[0] == 403
        assert send("settings", {})[0] == 200
        original = payload()
        assert send("turn", {**original, "conversation": "../unsafe"})[0] == 400
        assert send("turn", {**original, "project": "arbitrary.test/unknown"})[0] == 400
        long_text = "段落🧪\n" * 40000
        original["document"]["text"] = long_text
        original["carry_over"] = [
            {"message": "legacy " + str(i), "reply": "原回复 " + str(i), "outcome": ""}
            for i in range(65)
        ]
        status, result = send("turn", original)
        assert status == 200 and result["updated"] == long_text
        assert native.requests == [original]

    with_server(native, check)
    print("Verified skill invocation, isolated attachment/export transport, memory and conversation recovery.")


def guard_test(root, executable):
    codex_home = root / "isolated-home"
    codex_home.mkdir()
    workspace = root / "workspace"
    workspace.mkdir()
    connection, command = connect_native(
        executable, workspace, environment={**os.environ, "CODEX_HOME": str(codex_home)},
    )
    try:
        native = NativeCodex(executable, root)
        native.connection, native.command = connection, command
        model = native.model_list()[0]["id"]
        assert model and native.settings()["models"]
        thread = connection.call("thread/start", {
            "cwd": str(workspace), "ephemeral": True, "sandbox": "read-only",
            "approvalPolicy": "never", "model": model,
        })["thread"]["id"]
        assert session_guard(connection, command, threadId=thread)["trustStatus"] == "trusted"
        connection.call("thread/inject_items", {"threadId": thread, "items": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Preserve intact."}]},
        ]})
        connection.call("thread/compact/start", {"threadId": thread})
        from time import monotonic
        events = []
        deadline = monotonic() + 30
        while True:
            event = connection.receive(deadline)
            events.append(event)
            if event.get("method") == "turn/completed":
                break
        assert "OVERLEAF_CONTEXT_PRESERVED" in json.dumps(events)
        assert not any(
            event.get("method") == "item/completed"
            and event.get("params", {}).get("item", {}).get("type") == "contextCompaction"
            for event in events
        )
        print("Native model picker and in-thread pre-compaction stop verified.", flush=True)
    finally:
        connection.close()


def live(root, executable):
    sample = fake_memory(root)

    def start(send):
        status, settings = send("settings", {})
        assert status == 200, (status, settings)
        selected = next((entry for entry in settings["models"] if entry["default"]), settings["models"][0])
        model = selected["id"]
        effort = "low" if "low" in selected["efforts"] else selected["effort"]
        request = {
            **payload(), "model": model, "effort": effort, "codex_memory_id": sample.id,
            "message": "In the open Overleaf file, change Test to the approved test name from the Codex project memory. Preserve accents and the citation. Apply the edit now.",
        }
        status, result = send("turn", request)
        assert status == 200, (status, result)
        assert result["updated"] == r"\emph{Demo café} \cite{demo}", result

    with_server(NativeCodex(executable, root / "native", sample), start)
    print("Live native Codex used the chosen model, effort, and scoped synthetic memory to edit the browser document.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--guard", action="store_true")
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--transport", action="store_true")
    args = parser.parse_args()
    executable = shutil.which("codex.exe")
    with TemporaryDirectory(prefix="native-smoke-", dir=Path(__file__).resolve().parent) as directory:
        root = Path(directory)
        if args.transport:
            transport()
        elif args.live:
            live(root, executable)
        elif args.guard:
            guard_test(root, executable)
        else:
            simulated(root)
