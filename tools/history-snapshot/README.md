# History Snapshot 数据提供器

独立的本地数据提供器，与 Runtime 解耦，可单独打包分发。复用 `tools/WeChatDbProbe/decrypt_db.py` 的离线逐页解密实现和一份既有、已授权的 `keys.json`，把已授权微信数据目录中的 `contact/contact.db` 与 `message/message_N.db` 复制到临时区、解密、执行全页 HMAC 校验与 SQLite 完整性校验，产出一份可直接读取的明文快照版本。

- 不提取密钥、不读取微信进程内存、不注入、不重启微信、不修改生产库。
- 密钥只在本工具进程内从本地 `keys.json` 读取；Runtime 只负责调用本工具并接收进度/结果 JSON。
- 只在 `<根>/versions/<版本标识>/` 下创建一份新版本，**从不**修改、覆盖或删除任何已有版本，也**从不**写 `current.json`。是否启用新版本由调用方决定，因此任何失败、超时或进程被终止都不会影响现有快照。

## 命令

```
# 只检查外部依赖与已授权配置，不读取任何数据库内容
python history_snapshot.py --config <config.json> check

# 生成一份新的、已校验的快照版本（不切换当前引用）
python history_snapshot.py --config <config.json> generate --output <snapshot-root> --job-id <id>
```

`check` 逐项报告：Python 版本、`cryptography` 依赖、离线解密模块、配置文件、授权数据源目录、密钥映射与分片数量。缺任何一项都会给出具体原因并以非零退出码结束。

`generate` 的 stdout 每行是一个 JSON 事件：

```json
{"event":"progress","stage":"DECRYPT","percent":22,"message":"..."}
{"event":"result","ok":true,"versionId":"...","root":"...","output":"...","coverageTo":"...","groupMessages":123}
```

失败时输出 `{"event":"result","ok":false,"stage":"...","error":"..."}` 且退出码非零。

## 目录布局

```
<snapshot-root>/
  current.json                     # 由 Runtime 原子写入，指向当前生效版本
  versions/
    <version-id>/
      contact.dec.db
      message_<N>.dec.db
      snapshot-manifest.json
```

源分片命名（`message_<N>.db`）与输出分片命名（`message_<N>.dec.db`）使用各自独立的规则，输出目录中不会残留上一代的分片。

## 配置

`exporter.config.json` 只含路径，不含密钥值；建议放在被 gitignore 的 `.local/` 下：

```json
{
  "version": 1,
  "source": "D:/xwechat_files/<account>/db_storage",
  "keys": ".../keys.json"
}
```

默认配置路径为 `<repo>/.local/history-snapshot/exporter.config.json`，也可用 `--config` 或环境变量 `WECHAT_HISTORY_EXPORT_CONFIG` 指定。

## 外部依赖

- Python >= 3.9（本机验证版本 3.11.9）
- `cryptography` 包
- 一份已授权的微信 `db_storage` 目录与对应的 `keys.json`（由使用者自行提供，不随包分发）

## 独立打包

```
node scripts/release/build-history-provider.mjs --out <dir> --tag <tag>
```

产物 `yeye-history-provider-<tag>/` 只包含 `history-snapshot/` 与 `WeChatDbProbe/decrypt_db.py`，并附 `PROVIDER-MANIFEST.json`（文件哈希、入口、命令与外部依赖清单）。打包脚本会逐文件复核：密钥获取工具、密钥材料、明文快照与聊天记录一律不得进入包内。

## Runtime 接入

Runtime 历史页通过适配器调用本提供器。适配器描述文件 `%LOCALAPPDATA%/WeChatAgent/history/exporter.json` 只需记录调用命令与脚本/配置路径，不包含密钥内容：

```json
{
  "version": 1,
  "command": "C:/Program Files/Python311/python.exe",
  "arguments": [
    "<安装目录>/history-snapshot/history_snapshot.py",
    "--config", "<安装目录>/exporter.config.json"
  ],
  "timeoutSeconds": 180
}
```

配置可通过环境变量 `WECHAT_HISTORY_EXPORTER_CONFIG` 指向另一个描述文件。Runtime 不读取 `exporter.config.json` 或 `keys.json`，只读取提供器输出的进度与结果 JSON。

Runtime 侧流程：`check` 判定生成器可用性 → `generate` 产出新版本 → 加载并对账 → 持久化数据源配置 → 原子改写 `current.json` 启用新版本 → 清理更早的历史版本。任一步失败都保留现有快照与当前引用。首次在历史页导入一次已生成的快照目录以持久化数据源配置，之后点击「更新数据」即可自动生成新版本并增量对账：分片替换/删除按当前分片清单重算，与全量加载一致。

## 快照校验

- 每个加密分页 HMAC-SHA512 全量校验（`verify_pages=pages`）；
- 解密后的 SQLite `PRAGMA integrity_check = ok`；
- 群消息表 schema、关键字段类型、时间范围校验；
- 分片清单、明文文件大小/SHA-256、群表数量、群消息总数、实际覆盖起止时间写入 `snapshot-manifest.json`；
- 仅复制主库文件（`walIncluded: false`），实际覆盖截止时间以主库内容为准，不虚报未合并 WAL 尾部。
