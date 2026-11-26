# SnapVault — 离线快照与可换底工作区

SnapVault 是一个零运行时外部依赖的本地 TypeScript/Node.js 快照库。元数据保存在 SQLite（Node 内置 `node:sqlite`），文件内容按 SHA-256 内容寻址保存，版本与工作区引用同一份物理 Blob。

适用场景：值班工程师从旧版产物建立持久工作区、修改少量文件，再把这些改动三元合并到新版产物上；也可以把工作区另存为可独立恢复的新版本。

## 1. 环境与安装

- Node.js v22.23.4 已验证；需要较新的 Node 22（内置 `node:sqlite` 与 TypeScript 类型擦除）。
- **不需要 `npm install`**：运行时只使用 Node 内置模块。
- 整个功能和验证脚本均可离线运行，不访问网络。

命令行入口：

```bash
./bin/sv --help
# 或
npm run sv -- --help
```

也可以把 `bin/sv` 加入 `PATH`，或使用 `npm link` 后执行 `snapvault` / `sv`。

默认仓库是当前目录下的 `./.snapvault`。建议显式指定：

```bash
export SV_HOME=/tmp/duty-vault
# 或每条命令加 --home /tmp/duty-vault
```

## 2. 一条本地验证命令（80 秒内）

```bash
npm run verify
# 或 npm test
# 或 ./scripts/verify.sh
```

本仓库实测约 **10 秒**完成。脚本使用临时目录，结束后自动清理；它会：

1. 导入 `fixtures/v1`、`fixtures/v2` 并完整恢复一次；
2. 演示相同改动自动归并、另存为独立版本、后续编辑不影响该版本；
3. 演示内容冲突、修改/删除冲突、文件/目录命名空间冲突，并确认整个工作区不变；
4. 分别构造 201 和 2001 条版本路径记录，输出打开与换底访问的路径记录数；
5. 删除基准版本，确认工作区仍可读取；
6. 16 个并发工作区写入与 6 个并发 GC 交错执行；
7. 用真实 `SIGKILL` 中断“另存为”“换底”和 GC，再重开确认前态/后态完整且 GC 可重跑；
8. 篡改一个 Blob，展示单路径报错、健康路径可读、整版恢复在校验全部通过前不交付目录。

关键输出形如：

```text
SCALE_RESULT small_paths=201 open_records=2 rebase_checked=8
SCALE_RESULT large_paths=2001 open_records=2 rebase_checked=8
sublinear_path_record_growth=ok constant_checked=8
...
gc_interleave=ok parallel_writes=16 parallel_gc=6 garbage_released=yes
save_sigkill_atomic=ok rc=137
rebase_sigkill_atomic=ok rc=137
gc_sigkill_rerunnable=ok rc=137
受损路径: v11:data/corrupt-me.txt
healthy_path_still_readable=ok
full_restore_waits_for_verification=ok
VERIFY_OK elapsed_seconds=10
```

`REBASE_CHECKED_PATH_RECORDS` 的计算是“工作区编辑路径记录数 + 换底元数据点查/前缀探测次数”。固定 2 个编辑时，即使版本路径从 201 增长到 2001，该值仍固定为 8。

## 3. 快速使用

```bash
SV=./bin/sv
H=/tmp/duty-vault

# 导入本地目录，得到 v1、v2...
$SV --home "$H" import ./fixtures/v1 -m old-baseline
$SV --home "$H" import ./fixtures/v2 -m new-baseline

# 列出版本
$SV --home "$H" versions

# 按相对路径读取指定版本中的普通文件（原始字节输出到 stdout）
$SV --home "$H" cat v1 src/app.ts

# 整版恢复到一个尚不存在的新目录
$SV --home "$H" restore v1 /tmp/restored-v1

# 从旧基准开持久工作区
$SV --home "$H" workspace create hotfix --base v1
$SV --home "$H" workspace write hotfix src/app.ts ./fixtures/workspace/app.work.ts
$SV --home "$H" workspace write hotfix src/note.txt --text 'manual hotfix'
$SV --home "$H" workspace rm hotfix delete-me.txt
$SV --home "$H" workspace open hotfix

# 读取工作区文件（优先工作区编辑，否则读基准）
$SV --home "$H" workspace cat hotfix src/app.ts

# 把改动带到新基准
$SV --home "$H" rebase hotfix v2

# 导出成真实目录，供构建/测试使用
$SV --home "$H" workspace export hotfix /tmp/hotfix-tree

# 另存为可独立恢复的新版本
$SV --home "$H" save-as hotfix -m 'duty hotfix snapshot'
```

关闭进程或重启机器后，只要 `--home` / `SV_HOME` 指向同一个仓库目录，工作区和版本都还在。

## 4. 命令参考

| 命令 | 说明 |
| --- | --- |
| `init` | 初始化仓库（大多数命令也会自动初始化） |
| `import <dir> [-m text]` | 导入本地目录中的普通文件和目录 |
| `versions [--all]` | 列出版本；`--all` 包含已删除但被工作区固定的基准 |
| `cat <v> <relpath>` | 校验并输出指定版本的普通文件 |
| `restore <v> <new-dir>` | 校验全部 Blob 后，原子重命名交付整版目录 |
| `locate <v> <relpath>` | 输出元数据哈希和物理 Blob 路径 |
| `delete-version <v>` | 删除/隐藏版本；若被工作区引用，其基准元数据由工作区固定 |
| `workspace create <name> --base <v>` | 从版本创建工作区 |
| `workspace open/info <name>` | 打开工作区并输出基准、编辑数和路径记录计数 |
| `workspace list/ls` | 列出工作区 |
| `workspace cat <name> <relpath>` | 读取工作区文件并校验内容 |
| `workspace write/replace <name> <relpath> <source-file>` | 用本地普通文件替换/新增工作区文件 |
| `workspace write <name> <relpath> --text <text>` | 直接以文本内容替换/新增 |
| `workspace rm/delete <name> <relpath>` | 删除工作区中的普通文件 |
| `workspace export <name> <new-dir>` | 校验后导出完整工作区目录 |
| `save-as/save <name> [-m text]` | 另存为完整、独立、可恢复的新版本 |
| `rebase <name> <new-base> [--check]` | 三元合并到新基准并输出检查计数；`--check` 只检查不落库 |
| `rebase-check <name> <new-base>` | `rebase --check` 的别名 |
| `gc` | 回收所有 live 版本和所有工作区都不可达的 Blob |
| `stats` | 输出元数据/物理 Blob 数量 |
| `doctor` | 校验所有保留版本和工作区引用的内容并报告受损路径 |

全局选项 `--home DIR` 和 `--json` 可放在命令前。退出码：`0` 成功，`2` 换底冲突，`3` 内容损坏，`4` 参数/路径/版本状态错误，`1` 其他错误。

## 5. 换底规则与路径记录复杂度

工作区在 SQLite 中只保存：

- 当前基准版本 ID；
- 相对基准的少量 `upsert` / `delete` 编辑记录。

换底是旧基准 `B`、工作区当前结果 `W`、新基准 `N` 的三元合并：

- `W` 相对 `B` 未变化：结果跟随 `N`；
- `N` 相对 `B` 未变化：保留 `W`；
- 双方都改且结果相同（文件按 SHA-256 比较，删除按“均不存在”比较）：自动归并，并删除该工作区编辑；此后该路径就是新基准的一部分，继续跟随后续基准；
- 双方都改但结果不同：报告 `content-conflict`、`modify-delete-conflict` 或 `type-conflict`；
- 文件/目录命名空间不合法，例如新基准把祖先路径变成文件，而工作区在其下放文件：报告 `directory-conflict` 和相关本地路径。

发现任意冲突时，命令在同一个 SQLite 事务中回滚，不更新基准、不增删编辑，整个工作区保持原样。

为避免扫描整个版本目录，换底只对固定编辑集合做：

- 每个编辑路径在 `B`、`N` 上的主键点查；
- 编辑路径的祖先路径点查；
- 每个编辑路径至多一次 `LIMIT 1` 前缀后代探测。

复杂度为 `O(E · D)` 次元数据访问，其中 `E` 是编辑数、`D` 是这些编辑路径的深度；不随无关路径总数线性增长。`workspace open` 只读取工作区行和编辑记录，不读取版本路径表或 Blob。

## 6. 去重、删除基准与 GC

所有文件内容都写入：

```text
<home>/blobs/<sha256前两位>/<完整sha256>
```

相同内容只有一个物理 Blob；版本 `entries` 和工作区 `edits` 只保存哈希。`save-as` 会复制一份完整路径元数据到新版本，但不复制文件内容。

`delete-version v1` 后：

- `v1` 不再出现在普通版本列表，也不能直接 `cat` / `restore`；
- 如果仍有工作区以它为基准，其版本元数据继续被固定；
- 这些工作区仍可 `cat`、`rebase` 和 `save-as`；
- 工作区成功换底到其他基准后，旧基准不再被该工作区固定。

GC 的可达集合是：

1. 所有 `live` 版本的文件哈希；
2. 所有工作区当前基准版本（包括已删除但被固定的版本）的文件哈希；
3. 所有工作区 `upsert` 编辑的哈希。

不在该集合中的物理 Blob、Blob 元数据行和临时文件都会被回收。

## 7. 并发与强制终止

每条 CLI 命令都通过 `BEGIN IMMEDIATE` 持有同一个 SQLite 写事务临界区，包括 Blob 安装、GC 删除和恢复交付过程。因此并发命令等价于某个串行顺序；进程被 `SIGKILL` 后，SQLite 自动回滚未提交事务并释放锁。

- `save-as`：版本和完整 entries 在一个事务中提交，只会出现完整前态或完整后态；
- `rebase`：基准 ID 和编辑归并/删除在一个事务中提交，只会出现完整前态或完整后态；
- GC：先删除不可达物理文件，再在事务中删除 Blob 行；中途被杀死后可直接重新执行，残留文件/行会在下一次 GC 清理；
- 未提交产生的孤儿 Blob 会被后续 GC 回收。

验证脚本使用 `SV_FAULT=save-before-commit|rebase-before-commit|gc-mid-delete` 在真实提交边界前发送 `SIGKILL`。这些故障点仅用于自带验证。

## 8. 损坏隔离与整版恢复

每次 `cat` / `workspace cat` 都会重新流式计算 SHA-256。若 Blob 丢失、哈希不匹配或不是普通文件，命令退出码为 `3`，并报告受损的逻辑路径；其他健康路径仍可单独读取。

`restore` / `workspace export` 会：

1. 在目标目录的同级创建隐藏临时暂存目录；
2. 校验整版所有文件 Blob，收集全部受损路径；
3. 只要有一个损坏就不复制交付、不创建最终目标目录；
4. 全部通过后才复制到暂存目录，并原子 `rename` 到用户指定的新目录。

`doctor` 可批量检查所有保留版本和工作区引用的内容。

## 9. 目录结构

```text
bin/sv                 # 命令行启动器
src/cli.ts             # CLI 参数解析与输出
src/vault.ts           # SQLite 元数据、工作区、换底、GC、恢复
src/blobs.ts           # 内容寻址存储与哈希校验
src/paths.ts           # 相对路径规范化/命名空间辅助
src/types.ts           # 类型、计量与错误
scripts/verify.sh      # 80 秒内的端到端验证
scripts/make-scale.mjs # 可复现规模夹具生成器
fixtures/              # 静态旧版/新版/工作区/GC 夹具
```

当前导入策略只快照普通文件和普通目录；符号链接与特殊文件会跳过并报告，避免链接逃逸。
