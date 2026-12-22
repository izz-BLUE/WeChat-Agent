"""Independent local data provider that generates a validated plaintext history snapshot.

Reuses the previously verified offline decrypt module (tools/WeChatDbProbe/decrypt_db.py)
and an already-authorized local keys.json. It never reads process memory, never extracts
keys, never injects into or restarts WeChat, and never modifies the WeChat database files.

Configuration (JSON, no key values):
  {
    "version": 1,
    "source": "D:\\xwechat_files\\<account>\\db_storage",
    "keys": "...\\keys.json"
  }

Usage:
  python history_snapshot.py --config <config.json> check
  python history_snapshot.py --config <config.json> generate --output <root> [--job-id ID]

Layout:
  <root>/versions/<version-id>/contact.dec.db
  <root>/versions/<version-id>/message_<N>.dec.db
  <root>/versions/<version-id>/snapshot-manifest.json

This provider never writes <root>/current.json and never modifies or deletes any other
version directory. It only creates one new, fully validated version directory and reports
its path. The caller (Runtime) decides when the new version becomes the current one, so a
failure, timeout or process kill at any point leaves every existing snapshot untouched and
still usable. There is no in-place replacement, no backup directory and no restore path.

Output: JSON lines on stdout. Progress events:
  {"event":"progress","stage":"COPY","percent":8,"message":"..."}
Final event:
  {"event":"result","ok":true,"jobId":"...","versionId":"...","root":"...","output":"...","coverageFrom":"...","coverageTo":"...", ...}
  {"event":"result","ok":false,"error":"..."}   (exit code non-zero)
"""

import argparse
import datetime
import hashlib
import importlib.util
import json
import os
import re
import shutil
import sqlite3
import sys
import time
import uuid

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, "..", ".."))
DEFAULT_CONFIG = os.path.join(REPO_ROOT, ".local", "history-snapshot", "exporter.config.json")
DECRYPT_MODULE = os.path.abspath(os.path.join(SCRIPT_DIR, "..", "WeChatDbProbe", "decrypt_db.py"))
PAGE_SIZE = 4096
RESERVE = 80
SHANGHAI = datetime.timezone(datetime.timedelta(hours=8))
VERSIONS_DIRNAME = "versions"
STAGING_PREFIX = ".staging-"
# Source shards are the encrypted WeChat files; output shards are the decrypted copies.
# The two naming rules are deliberately separate so an output file is never matched by the
# source pattern (and vice versa).
SOURCE_SHARD_RE = re.compile(r"^message_[0-9]+\.db$")
OUTPUT_SHARD_RE = re.compile(r"^message_[0-9]+\.dec\.db$")
VERSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
MIN_PYTHON = (3, 9)
EPOCH_MAX = 253402214399
REQUIRED_MESSAGE_COLUMNS = {
    "local_id", "server_id", "local_type", "real_sender_id", "create_time",
    "message_content", "WCDB_CT_message_content",
}


class SnapshotError(Exception):
    def __init__(self, message, stage="GENERAL"):
        super().__init__(message)
        self.stage = stage


def configure_stdio_utf8():
    """Ensure redirected pipes on Windows always emit UTF-8 JSON lines regardless of ACP."""
    for stream_name, error_mode in (("stdout", "strict"), ("stderr", "backslashreplace")):
        stream = getattr(sys, stream_name, None)
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors=error_mode)


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def progress(stage, percent, message):
    emit({"event": "progress", "stage": stage, "percent": max(0, min(100, int(percent))), "message": message})


def load_decrypt_module():
    if not os.path.isfile(DECRYPT_MODULE):
        raise SnapshotError("未找到既有离线解密模块 decrypt_db.py。", "PREPARE")
    spec = importlib.util.spec_from_file_location("wechat_decrypt_db", DECRYPT_MODULE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_config(path, source_override=None, keys_override=None):
    config_path = path or os.environ.get("WECHAT_HISTORY_EXPORT_CONFIG") or DEFAULT_CONFIG
    if not os.path.isfile(config_path):
        raise SnapshotError(f"未找到快照生成配置文件：{config_path}", "PREPARE")
    try:
        with open(config_path, "r", encoding="utf-8") as handle:
            document = json.load(handle)
    except (OSError, json.JSONDecodeError) as error:
        raise SnapshotError(f"快照生成配置无法读取：{error}", "PREPARE")
    if not isinstance(document, dict) or document.get("version") != 1:
        raise SnapshotError("快照生成配置版本不受支持。", "PREPARE")
    source = source_override or document.get("source")
    keys = keys_override or document.get("keys")
    if not isinstance(source, str) or not os.path.isdir(source):
        raise SnapshotError("授权数据源目录不存在或不可访问。", "PREPARE")
    if not isinstance(keys, str) or not os.path.isfile(keys):
        raise SnapshotError("已授权密钥材料文件不存在；本工具不会提取密钥。", "PREPARE")
    return source, keys, config_path


def load_key_map(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            keys = json.load(handle)
    except (OSError, json.JSONDecodeError) as error:
        raise SnapshotError(f"密钥映射文件无法读取：{error}", "PREPARE")
    if not isinstance(keys, dict):
        raise SnapshotError("密钥映射文件格式不受支持。", "PREPARE")
    return keys


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            block = handle.read(1024 * 1024)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def iso_shanghai(epoch):
    if epoch is None:
        return None
    return datetime.datetime.fromtimestamp(epoch, SHANGHAI).isoformat(timespec="seconds")


def copy_encrypted_source(source_path, destination):
    try:
        with open(source_path, "rb") as source, open(destination, "wb") as target:
            shutil.copyfileobj(source, target, 1024 * 1024)
    except OSError as error:
        raise SnapshotError(f"无法读取加密数据库副本：{os.path.basename(source_path)}：{error}", "COPY")
    return os.path.getsize(destination)


def decrypt_and_verify(decrypt_module, encrypted_path, plaintext_path, rawkey, label):
    pages = os.path.getsize(encrypted_path) // PAGE_SIZE
    if pages <= 0:
        raise SnapshotError(f"{label} 文件为空。", "DECRYPT")
    try:
        page_count, bad = decrypt_module.decrypt_file(
            encrypted_path, plaintext_path, bytes.fromhex(rawkey), verify_pages=pages)
    except Exception as error:  # noqa: BLE001 - report any decrypt failure as snapshot failure
        raise SnapshotError(f"{label} 解密失败：{error}", "DECRYPT")
    if page_count != pages or bad != 0:
        raise SnapshotError(f"{label} 页面 HMAC 校验失败（{bad}/{pages}）。", "DECRYPT")
    return pages, page_count, bad


def open_plaintext(path):
    return sqlite3.connect(f"file:{path}?mode=ro&immutable=1", uri=True)


def validate_contact(path, label):
    connection = open_plaintext(path)
    try:
        integrity = connection.execute("PRAGMA integrity_check").fetchone()
        if not integrity or integrity[0] != "ok":
            raise SnapshotError(f"{label} 完整性校验失败。", "VALIDATE")
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "contact" not in tables or "chat_room" not in tables:
            raise SnapshotError(f"{label} 缺少 contact 或 chat_room 表。", "VALIDATE")
        contact_cols = {row[1] for row in connection.execute("PRAGMA table_info(contact)")}
        room_cols = {row[1] for row in connection.execute("PRAGMA table_info(chat_room)")}
        if not {"username", "nick_name", "remark"}.issubset(contact_cols) or \
                not {"username", "ext_buffer"}.issubset(room_cols):
            raise SnapshotError(f"{label} 表结构不受支持。", "VALIDATE")
        contacts = connection.execute("SELECT count(*) FROM contact").fetchone()[0]
        return {"contacts": int(contacts)}
    except sqlite3.DatabaseError as error:
        raise SnapshotError(f"{label} 无法读取：{error}", "VALIDATE")
    finally:
        connection.close()


def validate_message(path, label):
    connection = open_plaintext(path)
    try:
        integrity = connection.execute("PRAGMA integrity_check").fetchone()
        if not integrity or integrity[0] != "ok":
            raise SnapshotError(f"{label} 完整性校验失败。", "VALIDATE")
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "Name2Id" not in tables:
            raise SnapshotError(f"{label} 缺少 Name2Id 表。", "VALIDATE")
        rooms = [row[0] for row in connection.execute(
            "SELECT user_name FROM Name2Id WHERE user_name LIKE '%@chatroom' AND user_name IS NOT NULL")]
        group_tables = []
        for room in rooms:
            table = "Msg_" + hashlib.md5(room.encode("utf-8")).hexdigest()
            if table in tables:
                group_tables.append((table, room))
        if not group_tables:
            raise SnapshotError(f"{label} 中没有可读取的群聊消息表。", "VALIDATE")

        group_rows = 0
        min_epoch = None
        max_epoch = None
        total_msg_tables = 0
        total_msg_rows = 0
        for (table,) in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'Msg_*'"):
            columns = {row[1] for row in connection.execute(f'PRAGMA table_info("{table}")')}
            total_msg_tables += 1
            if columns:
                total_msg_rows += connection.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0]

        for table, room in sorted(group_tables, key=lambda item: item[1]):
            columns = {row[1] for row in connection.execute(f'PRAGMA table_info("{table}")')}
            if not REQUIRED_MESSAGE_COLUMNS.issubset(columns):
                raise SnapshotError(f"{label} 的群消息表结构不受支持：{table[:12]}。", "VALIDATE")
            count, low, high, invalid = connection.execute(
                f'SELECT count(*), min(create_time), max(create_time), '
                f'SUM(CASE WHEN create_time IS NULL OR typeof(create_time) != \'integer\' OR '
                f'create_time < 0 OR create_time > {EPOCH_MAX} OR '
                f'local_type IS NULL OR typeof(local_type) != \'integer\' OR '
                f'local_id IS NULL OR typeof(local_id) != \'integer\' OR '
                f'(server_id IS NOT NULL AND typeof(server_id) != \'integer\') OR '
                f'(real_sender_id IS NOT NULL AND typeof(real_sender_id) != \'integer\') OR '
                f'(WCDB_CT_message_content IS NOT NULL AND typeof(WCDB_CT_message_content) != \'integer\') '
                f'THEN 1 ELSE 0 END) FROM "{table}"').fetchone()
            if invalid:
                raise SnapshotError(f"{label} 的群消息表包含无法解析的字段类型：{table[:12]}。", "VALIDATE")
            if count:
                group_rows += count
                min_epoch = low if min_epoch is None else min(min_epoch, low)
                max_epoch = high if max_epoch is None else max(max_epoch, high)

        if group_rows == 0 or min_epoch is None or max_epoch is None:
            raise SnapshotError(f"{label} 中没有可读取的群聊消息。", "VALIDATE")
        return {
            "groupTables": len(group_tables),
            "groupMessages": int(group_rows),
            "totalMessageTables": total_msg_tables,
            "totalMessageRows": int(total_msg_rows),
            "coverageFromEpoch": int(min_epoch),
            "coverageToEpoch": int(max_epoch),
        }
    except sqlite3.DatabaseError as error:
        raise SnapshotError(f"{label} 无法读取：{error}", "VALIDATE")
    finally:
        connection.close()


def plan_sources(source, keys):
    """Resolve the authorized source shards and their already-authorized key entries."""
    message_dir = os.path.join(source, "message")
    contact_dir = os.path.join(source, "contact")
    contact_encrypted = os.path.join(contact_dir, "contact.db")
    if not os.path.isfile(contact_encrypted):
        raise SnapshotError("授权数据源中缺少 contact/contact.db。", "PREPARE")
    if not os.path.isdir(message_dir):
        raise SnapshotError("授权数据源中缺少 message 目录。", "PREPARE")
    shard_names = sorted(name for name in os.listdir(message_dir) if SOURCE_SHARD_RE.match(name))
    if not shard_names:
        raise SnapshotError("授权数据源中没有可读取的 message_N.db 分片。", "PREPARE")
    key_contact = keys.get("contact\\contact.db") or keys.get("contact/contact.db")
    if not key_contact:
        raise SnapshotError("密钥映射中缺少 contact/contact.db 的匹配密钥；本工具不会提取密钥。", "PREPARE")
    planned = []
    for shard in shard_names:
        key_name = "message\\" + shard
        rawkey = keys.get(key_name) or keys.get(key_name.replace("\\", "/"))
        if not rawkey:
            raise SnapshotError(f"密钥映射中缺少 {shard} 的匹配密钥；本工具不会提取密钥。", "PREPARE")
        planned.append((shard, os.path.join(message_dir, shard), rawkey))
    return contact_encrypted, key_contact, planned


def output_name_for(source_shard):
    """Encrypted source shard name -> decrypted output file name (validated)."""
    if not SOURCE_SHARD_RE.match(source_shard):
        raise SnapshotError(f"源分片命名不受支持：{source_shard}", "PREPARE")
    name = source_shard[:-len(".db")] + ".dec.db"
    if not OUTPUT_SHARD_RE.match(name):
        raise SnapshotError(f"输出分片命名不受支持：{name}", "PREPARE")
    return name


def resolve_version_id(job_id):
    if not isinstance(job_id, str) or not VERSION_ID_RE.match(job_id):
        raise SnapshotError("版本标识只能包含字母、数字、点、下划线和连字符，且不超过 64 个字符。", "PREPARE")
    return job_id


def generate(config_path, root_directory, job_id, source_override=None, keys_override=None):
    started = time.time()
    root_directory = os.path.abspath(root_directory)
    if not os.path.isabs(root_directory):
        raise SnapshotError("快照根目录必须是绝对路径。", "PREPARE")
    if not os.path.isdir(root_directory):
        raise SnapshotError(f"快照根目录不存在：{root_directory}", "PREPARE")
    version_id = resolve_version_id(job_id)
    versions_directory = os.path.join(root_directory, VERSIONS_DIRNAME)
    final_directory = os.path.join(versions_directory, version_id)
    staging_directory = os.path.join(versions_directory, STAGING_PREFIX + version_id)
    if os.path.exists(final_directory):
        raise SnapshotError(f"目标版本已存在，未覆盖任何现有快照：{version_id}", "PREPARE")

    progress("PREPARE", 3, "正在检查已授权数据源与密钥映射")
    source, keys_path, _ = load_config(config_path, source_override, keys_override)
    keys = load_key_map(keys_path)
    decrypt_module = load_decrypt_module()
    contact_encrypted, contact_key, planned = plan_sources(source, keys)

    os.makedirs(versions_directory, exist_ok=True)
    if os.path.exists(staging_directory):
        raise SnapshotError(f"同名暂存目录已存在，未覆盖任何现有快照：{version_id}", "PREPARE")
    os.makedirs(staging_directory)
    cleanup_note = None
    published = False
    try:
        progress("COPY", 8, "正在复制加密数据库副本")
        copied_contact = os.path.join(staging_directory, "contact.enc.db")
        copy_encrypted_source(contact_encrypted, copied_contact)
        copied_shards = []
        for shard, path, rawkey in planned:
            copied = os.path.join(staging_directory, shard + ".enc")
            size = copy_encrypted_source(path, copied)
            copied_shards.append((shard, copied, rawkey, size))
        progress("COPY", 15, f"已复制 {len(copied_shards)} 个消息分片与通讯录")

        manifest_files = []
        progress("DECRYPT", 18, "正在离线解密数据库并校验全部页面 HMAC")
        contact_plaintext = os.path.join(staging_directory, "contact.dec.db")
        contact_pages, _, _ = decrypt_and_verify(decrypt_module, copied_contact, contact_plaintext,
                                                 contact_key, "contact.db")
        for index, (shard, copied, rawkey, _) in enumerate(copied_shards):
            percent = 22 + int(38.0 * index / max(1, len(copied_shards)))
            progress("DECRYPT", percent, f"正在解密 {shard}（{index + 1}/{len(copied_shards)}）")
            plaintext = os.path.join(staging_directory, output_name_for(shard))
            pages, _, _ = decrypt_and_verify(decrypt_module, copied, plaintext, rawkey, shard)
            manifest_files.append((os.path.basename(plaintext), plaintext, pages, shard))
        manifest_files.insert(0, ("contact.dec.db", contact_plaintext, contact_pages, "contact.db"))

        progress("VALIDATE", 62, "正在校验明文 SQLite 完整性与表结构")
        contact_stats = validate_contact(contact_plaintext, "contact.dec.db")
        group_tables = 0
        group_messages = 0
        total_message_tables = 0
        total_message_rows = 0
        coverage_from = None
        coverage_to = None
        file_entries = []
        for output_name, plaintext, pages, source_name in manifest_files:
            if not OUTPUT_SHARD_RE.match(output_name) and output_name != "contact.dec.db":
                raise SnapshotError(f"输出文件命名不受支持：{output_name}", "VALIDATE")
            stats = None
            if output_name.startswith("message_"):
                stats = validate_message(plaintext, output_name)
                group_tables += stats["groupTables"]
                group_messages += stats["groupMessages"]
                total_message_tables += stats["totalMessageTables"]
                total_message_rows += stats["totalMessageRows"]
                low = stats["coverageFromEpoch"]
                high = stats["coverageToEpoch"]
                coverage_from = low if coverage_from is None else min(coverage_from, low)
                coverage_to = high if coverage_to is None else max(coverage_to, high)
            digest = sha256_file(plaintext)
            size = os.path.getsize(plaintext)
            file_entries.append({
                "name": output_name,
                "source": source_name,
                "bytes": size,
                "sha256": digest,
                "pages": pages,
                "hmacVerified": True,
            })
            progress("VALIDATE", 66 + int(12.0 * len(file_entries) / len(manifest_files)),
                     f"已校验 {output_name}")

        if coverage_from is None or coverage_to is None or group_messages == 0:
            raise SnapshotError("新快照中没有可读取的群聊消息。", "VALIDATE")

        generated_at = datetime.datetime.now(SHANGHAI)
        manifest = {
            "schemaVersion": 1,
            "jobId": job_id,
            "versionId": version_id,
            "generatedAt": generated_at.isoformat(timespec="seconds"),
            "complete": True,
            "sourcePolicy": "OFFLINE_AUTHORIZED_KEYS_READ_ONLY_COPY",
            "walIncluded": False,
            "files": file_entries,
            "groupTables": group_tables,
            "groupMessages": group_messages,
            "totalMessageTables": total_message_tables,
            "totalMessageRows": total_message_rows,
            "coverageFromEpoch": int(coverage_from),
            "coverageToEpoch": int(coverage_to),
            "coverageFrom": iso_shanghai(coverage_from),
            "coverageTo": iso_shanghai(coverage_to),
            "contacts": contact_stats["contacts"],
            "integrity": "OK",
            "pagesHmacVerified": sum(item["pages"] for item in file_entries),
        }
        manifest_path = os.path.join(staging_directory, "snapshot-manifest.json")
        with open(manifest_path, "w", encoding="utf-8") as handle:
            json.dump(manifest, handle, ensure_ascii=False, indent=2)

        keep = {item["name"] for item in file_entries} | {"snapshot-manifest.json"}
        for leftover in os.listdir(staging_directory):
            if leftover not in keep:
                os.remove(os.path.join(staging_directory, leftover))

        progress("PUBLISH", 88, "正在发布为新的快照版本")
        try:
            os.rename(staging_directory, final_directory)
            published = True
        except OSError as error:
            raise SnapshotError(f"新版本发布失败，现有快照未受影响：{error}", "PUBLISH")

        progress("DONE", 100, "新快照版本已生成，等待调用方启用")
        emit({
            "event": "result",
            "ok": True,
            "jobId": job_id,
            "versionId": version_id,
            "root": root_directory,
            "output": final_directory,
            "generatedAt": manifest["generatedAt"],
            "elapsedMs": int((time.time() - started) * 1000),
            "files": [item["name"] for item in file_entries],
            "shards": len(copied_shards),
            "groupTables": group_tables,
            "groupMessages": group_messages,
            "coverageFrom": manifest["coverageFrom"],
            "coverageTo": manifest["coverageTo"],
            "integrity": "OK",
        })
        return 0
    except BaseException:
        # Only the staging directory this run created is ever removed, and never after the
        # version has been published. Existing versions and the current pointer are never
        # touched. A cleanup failure is reported, never hidden.
        if not published:
            try:
                shutil.rmtree(staging_directory)
            except OSError as error:
                cleanup_note = f"暂存目录清理失败：{error}"
        raise
    finally:
        if cleanup_note:
            print(cleanup_note, file=sys.stderr, flush=True)


def run_check(config_path, source_override=None, keys_override=None):
    """Verify every external dependency without reading any WeChat database content."""
    problems = []
    stage = "CHECK"
    python_version = "%d.%d.%d" % sys.version_info[:3]
    if sys.version_info < MIN_PYTHON:
        problems.append(f"Python 版本过低：{python_version}，需要 >= {MIN_PYTHON[0]}.{MIN_PYTHON[1]}")
    cryptography_version = None
    try:
        import cryptography  # noqa: PLC0415 - dependency probe
        cryptography_version = getattr(cryptography, "__version__", "unknown")
    except Exception as error:  # noqa: BLE001
        problems.append(f"缺少 cryptography 依赖：{error}")
    if not os.path.isfile(DECRYPT_MODULE):
        problems.append("未找到既有离线解密模块 decrypt_db.py。")
    shard_count = 0
    source_name = None
    try:
        source, keys_path, resolved_config = load_config(config_path, source_override, keys_override)
        source_name = os.path.basename(os.path.normpath(source))
        keys = load_key_map(keys_path)
        _, _, planned = plan_sources(source, keys)
        shard_count = len(planned)
        config_path = resolved_config
    except SnapshotError as error:
        stage = error.stage
        problems.append(str(error))
    if problems:
        emit({"event": "result", "ok": False, "stage": stage, "check": "FAIL",
              "python": python_version, "cryptography": cryptography_version,
              "shards": shard_count, "problems": problems,
              "error": "数据提供器依赖检查未通过：" + "；".join(problems)})
        return 1
    emit({"event": "result", "ok": True, "stage": "CHECK", "check": "PASS",
          "python": python_version, "cryptography": cryptography_version,
          "shards": shard_count, "source": source_name,
          "config": config_path})
    return 0


def main():
    configure_stdio_utf8()
    parser = argparse.ArgumentParser(description="生成并校验微信历史消息明文快照版本")
    parser.add_argument("--config", default=None, help="快照生成配置 JSON 路径")
    subparsers = parser.add_subparsers(dest="command")
    subparsers.add_parser("check", help="只检查外部依赖与已授权配置，不读取任何数据库内容")
    generate_parser = subparsers.add_parser("generate", help="生成一份新的、已校验的快照版本")
    generate_parser.add_argument("--output", required=True, help="快照根目录")
    generate_parser.add_argument("--job-id", default=None)
    generate_parser.add_argument("--source", default=None)
    generate_parser.add_argument("--keys", default=None)

    args = parser.parse_args()
    if args.command == "check":
        try:
            return run_check(args.config)
        except Exception as error:  # noqa: BLE001
            emit({"event": "result", "ok": False, "stage": "INTERNAL",
                  "error": f"依赖检查内部错误：{type(error).__name__}: {error}"})
            return 1
    if args.command != "generate":
        parser.print_usage(sys.stderr)
        return 2
    job_id = args.job_id or ("snap-" + datetime.datetime.now().strftime("%Y%m%d-%H%M%S") +
                             "-" + uuid.uuid4().hex[:6])
    try:
        return generate(args.config, args.output, job_id, args.source, args.keys)
    except SnapshotError as error:
        emit({"event": "result", "ok": False, "jobId": job_id, "stage": error.stage,
              "error": str(error)})
        return 1
    except Exception as error:  # noqa: BLE001
        emit({"event": "result", "ok": False, "jobId": job_id, "stage": "INTERNAL",
              "error": f"快照生成内部错误：{type(error).__name__}: {error}"})
        return 1


if __name__ == "__main__":
    sys.exit(main())
