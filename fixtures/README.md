# 自带夹具

- `v1/`：旧版产物。包含普通源码、待双方修改的 `src/same.txt`、修改/删除冲突文件，以及损坏隔离用的两个数据文件。
- `v2/`：新版产物。包含上游修改、相同结果修改，以及把 `dup` 变成文件的目录冲突夹具。
- `workspace/`：工作区替换文件，其中 `same-result.txt` 与 `v2/src/same.txt` 内容完全相同。
- `garbage/`：GC 专用唯一内容。

`../scripts/verify.sh` 还会调用 `../scripts/make-scale.mjs` 生成 200/2000 个路径的临时规模夹具，不需要手工准备。
