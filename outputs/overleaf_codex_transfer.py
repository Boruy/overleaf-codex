"""Per-turn file exchange through the authenticated local Overleaf bridge."""

from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from hashlib import sha256
import json
import os
import re
import stat
from uuid import UUID, uuid4


MAX_ATTACHMENTS = 8
MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024
MAX_EXPORTS = 12
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
FILE_ID = re.compile(r"[a-f0-9]{32}")
INVALID_NAME = re.compile(r'[\x00-\x1f<>:"/\\|?*]')


class TransferError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def read_attachments(value):
    if not isinstance(value, list) or len(value) > MAX_ATTACHMENTS:
        raise TransferError("一次最多添加 8 个附件。", 413)
    files = []
    for item in value:
        if not isinstance(item, dict):
            raise TransferError("附件格式无效。")
        name, data = item.get("name"), item.get("data")
        if not isinstance(name, str) or not 0 < len(name) <= 160 or not isinstance(data, str):
            raise TransferError("附件名称或内容无效。")
        files.append({"name": INVALID_NAME.sub("_", name).strip(" .") or "attachment", "data": data})
    if sum(len(item["data"]) for item in files) > 4 * ((MAX_ATTACHMENT_BYTES + 2) // 3 + MAX_ATTACHMENTS):
        raise TransferError("单轮附件总大小最多为 8 MiB。", 413)
    return files


def plain_file_stat(path):
    info = path.lstat()
    attributes = getattr(info, "st_file_attributes", 0)
    if not stat.S_ISREG(info.st_mode) or attributes & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0):
        return None
    return info


def read_plain_file(path, info):
    with path.open("rb") as source:
        if not os.path.samestat(info, os.fstat(source.fileno())):
            return None
        return source.read(MAX_DOWNLOAD_BYTES + 1)


class TurnFiles:
    def __init__(self, data_dir, project, conversation, request_id):
        request_id = str(UUID(request_id))
        scope = sha256((project + "\n" + conversation).encode("utf-8")).hexdigest()
        self.workspace = data_dir / "transfers" / scope / request_id
        self.output = self.workspace / "outputs"
        self.exports = data_dir / "downloads" / scope / request_id

    def stage(self, attachments):
        try:
            self.workspace.mkdir(parents=True)
        except FileExistsError as error:
            raise TransferError("这个请求已有文件工作区。请核对旧回复后再发新请求。", 409) from error
        self.output.mkdir()
        folder = self.workspace / "attachments"
        folder.mkdir()
        total = 0
        paths = []
        for index, item in enumerate(attachments, 1):
            try:
                content = b64decode(item["data"], validate=True)
            except (Base64Error, ValueError) as error:
                raise TransferError("附件内容无法解码。") from error
            total += len(content)
            if total > MAX_ATTACHMENT_BYTES:
                raise TransferError("单轮附件总大小最多为 8 MiB。", 413)
            path = folder / f"{index:02d}-{item['name']}"
            path.write_bytes(content)
            paths.append(path)
        return paths

    def publish(self):
        if self.output.resolve() != self.output or not self.output.is_dir():
            return [], ""
        items = []
        skipped = False
        for path in sorted(self.output.iterdir()):
            info = plain_file_stat(path)
            if info is None:
                continue
            if len(items) >= MAX_EXPORTS or info.st_size > MAX_DOWNLOAD_BYTES:
                skipped = True
                continue
            content = read_plain_file(path, info)
            if content is None:
                continue
            if len(content) > MAX_DOWNLOAD_BYTES:
                skipped = True
                continue
            self.exports.mkdir(parents=True, exist_ok=True)
            file_id = uuid4().hex
            (self.exports / file_id).write_bytes(content)
            items.append({"id": file_id, "name": path.name, "size": len(content)})
        if items:
            (self.exports / "manifest.json").write_text(json.dumps(items), encoding="utf-8")
        note = "有生成文件超过下载数量或单文件 16 MiB 的限制。" if skipped else ""
        return items, note

    def download(self, file_id):
        if not isinstance(file_id, str) or not FILE_ID.fullmatch(file_id):
            raise TransferError("下载文件标识无效。")
        try:
            manifest = json.loads((self.exports / "manifest.json").read_text(encoding="utf-8"))
            entry = next((item for item in manifest if item["id"] == file_id), None)
            if entry is not None:
                path = self.exports / file_id
                info = plain_file_stat(path)
                if info is not None and info.st_size == entry["size"] and info.st_size <= MAX_DOWNLOAD_BYTES:
                    content = read_plain_file(path, info)
                    if content is not None and len(content) == entry["size"]:
                        return {**entry, "data": b64encode(content).decode("ascii")}
        except FileNotFoundError:
            pass
        raise TransferError("这条对话的下载文件已不可用。", 404)
