#!/usr/bin/env node
import path from 'node:path';
import process from 'node:process';

import { Vault } from './vault.ts';
import { formatBytes } from './paths.ts';
import { CliError, RebaseConflictError } from './types.ts';

interface GlobalArgs {
  home: string;
  json: boolean;
  args: string[];
}

function parseGlobal(argv: string[]): GlobalArgs {
  let home = process.env.SV_HOME ? path.resolve(process.env.SV_HOME) : path.resolve('.snapvault');
  let json = false;
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--home') {
      home = path.resolve(argv[++i]);
    } else if (a.startsWith('--home=')) {
      home = path.resolve(a.slice('--home='.length));
    } else if (a === '--json') {
      json = true;
    } else {
      args.push(a);
    }
  }
  return { home, json, args };
}

interface FlagSpec {
  string?: Set<string>;
  boolean?: Set<string>;
  aliases?: Record<string, string>;
}

function parseFlags(argv: string[], spec: FlagSpec = {}) {
  const string = spec.string ?? new Set<string>();
  const boolean = spec.boolean ?? new Set<string>();
  const aliases = spec.aliases ?? {};
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      let key = eq >= 0 ? body.slice(0, eq) : body;
      const value = eq >= 0 ? body.slice(eq + 1) : undefined;
      key = aliases[key] ?? key;
      if (boolean.has(key)) {
        flags[key] = true;
      } else if (string.has(key)) {
        flags[key] = value ?? argv[++i];
        if (flags[key] === undefined) throw new CliError(`选项 --${key} 需要参数`, 'bad_args', 4);
      } else {
        throw new CliError(`未知选项: --${key}`, 'bad_args', 4);
      }
    } else if (token.startsWith('-') && token.length > 1 && token !== '-') {
      const rawKey = token.slice(1);
      const key = aliases[rawKey] ?? rawKey;
      if (boolean.has(key)) {
        flags[key] = true;
      } else if (string.has(key)) {
        flags[key] = argv[++i];
        if (flags[key] === undefined) throw new CliError(`选项 -${rawKey} 需要参数`, 'bad_args', 4);
      } else {
        throw new CliError(`未知选项: -${rawKey}`, 'bad_args', 4);
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function mustPositional(positional: string[], index: number, label: string): string {
  const value = positional[index];
  if (value === undefined) throw new CliError(`缺少参数: ${label}`, 'bad_args', 4);
  return value;
}

function printResult(result: unknown, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result && typeof result === 'object') {
    for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
      if (value === undefined || value === null || typeof value === 'object') continue;
      console.log(`${key}=${String(value)}`);
    }
  }
}

function printMeter(prefix: string, meter: any): void {
  const checked = Number(meter.editRecords ?? 0) + Number(meter.probes ?? 0);
  console.log(`${prefix}edit_path_records=${meter.editRecords}`);
  console.log(`${prefix}version_entry_records=${meter.entryRecords}`);
  console.log(`${prefix}metadata_probes=${meter.probes}`);
  console.log(`${prefix}descendant_probes=${meter.descendantProbes}`);
  console.log(`${prefix}checked_path_records=${checked}`);
}

function help(): string {
  return `SnapVault — 离线内容寻址快照库

用法:
  snapvault [--home DIR] [--json] <命令> [参数]

基础命令:
  init
  import <本地目录> [-m, --message TEXT]
  versions [--all]
  cat <version> <相对路径>        # 别名: read
  restore <version> <新目录>
  locate <version> <相对路径>
  delete-version <version>       # 别名: rm-version / delete
  stats
  doctor
  gc [--quiet]

工作区:
  workspace create <name> --base <version>
  workspace open <name>
  workspace list
  workspace cat <name> <相对路径>
  workspace write <name> <相对路径> <源普通文件>
  workspace write <name> <相对路径> --text <内容>
  workspace rm <name> <相对路径>
  workspace export <name> <新目录>
  save-as <name> [-m, --message TEXT]
  rebase <name> <new-base> [--check]
  rebase-check <name> <new-base>

简写: ws=workspace, ls=list, rm=delete

环境变量:
  SV_HOME   默认仓库目录（默认: ./.snapvault）
  SV_FAULT  测试用崩溃点: save-before-commit | rebase-before-commit | gc-mid-delete
`;
}

async function runWorkspaceCommand(vault: Vault, rest: string[], globalJson: boolean): Promise<unknown> {
  const sub = rest[0] ?? 'help';
  const subArgs = rest.slice(1);

  if (sub === 'create') {
    const { positional, flags } = parseFlags(subArgs, { string: new Set(['base']), aliases: { b: 'base' } });
    const name = mustPositional(positional, 0, 'workspace-name');
    if (!flags.base) throw new CliError('缺少 --base <version>', 'bad_args', 4);
    const result = await vault.createWorkspace(name, String(flags.base));
    printResult(result, globalJson);
    return result;
  }

  if (sub === 'open' || sub === 'info') {
    const { positional } = parseFlags(subArgs);
    const name = mustPositional(positional, 0, 'workspace-name');
    const info = await vault.withWorkspace(name, ({ ws, base, edits, meter }) => ({
      workspace: ws.name,
      id: ws.id,
      base: `v${base.id}`,
      base_status: base.status,
      edits: edits.length,
      created_at: ws.created_at,
      updated_at: ws.updated_at,
      meter,
    }));
    if (globalJson) {
      console.log(JSON.stringify(info, null, 2));
    } else {
      console.log(`workspace=${info.workspace}`);
      console.log(`base=${info.base}`);
      console.log(`base_status=${info.base_status}`);
      console.log(`edits=${info.edits}`);
      console.log(`open_version_path_records=0`);
      console.log(`open_edit_path_records=${info.meter.editRecords}`);
      console.log(`open_checked_path_records=${info.meter.editRecords}`);
    }
    return info;
  }

  if (sub === 'list' || sub === 'ls') {
    const rows = await vault.listWorkspaces();
    if (globalJson) console.log(JSON.stringify(rows, null, 2));
    else {
      console.log('NAME\tBASE\tBASE_STATUS\tEDITS\tUPDATED');
      for (const w of rows) {
        console.log(`${w.name}\tv${w.base_version_id}\t${w.base_status}\t${w.edit_count}\t${w.updated_at}`);
      }
    }
    return rows;
  }

  if (sub === 'cat' || sub === 'read') {
    const { positional } = parseFlags(subArgs);
    const name = mustPositional(positional, 0, 'workspace-name');
    const rel = mustPositional(positional, 1, 'relative-path');
    return await vault.catWorkspace(name, rel, process.stdout);
  }

  if (sub === 'write' || sub === 'replace') {
    const { positional, flags } = parseFlags(subArgs, { string: new Set(['text']) });
    const name = mustPositional(positional, 0, 'workspace-name');
    const rel = mustPositional(positional, 1, 'relative-path');
    if (flags.text !== undefined) {
      const result = await vault.writeWorkspaceFile(name, rel, { buffer: String(flags.text) });
      printResult(result, globalJson);
      return result;
    }
    const source = mustPositional(positional, 2, 'source-file');
    const result = await vault.writeWorkspaceFile(name, rel, { filePath: source });
    printResult(result, globalJson);
    return result;
  }

  if (sub === 'rm' || sub === 'delete') {
    const { positional } = parseFlags(subArgs);
    const name = mustPositional(positional, 0, 'workspace-name');
    const rel = mustPositional(positional, 1, 'relative-path');
    const result = await vault.deleteWorkspaceFile(name, rel);
    printResult(result, globalJson);
    return result;
  }

  if (sub === 'export') {
    const { positional } = parseFlags(subArgs);
    const name = mustPositional(positional, 0, 'workspace-name');
    const dest = mustPositional(positional, 1, 'destination-directory');
    const result = await vault.exportWorkspace(name, dest);
    printResult(result, globalJson);
    return result;
  }

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(help());
    return;
  }

  throw new CliError(`未知 workspace 子命令: ${sub}`, 'bad_args', 4);
}

async function main(): Promise<void> {
  const globals = parseGlobal(process.argv.slice(2));
  const [command, ...rest] = globals.args;

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(help());
    return;
  }

  const vault = Vault.open(globals.home);
  try {
    if (command === 'init') {
      const result = { initialized: globals.home };
      printResult(result, globals.json);
    } else if (command === 'import') {
      const { positional, flags } = parseFlags(rest, {
        string: new Set(['message']),
        aliases: { m: 'message' },
      });
      const dir = mustPositional(positional, 0, 'local-directory');
      const result = await vault.importDirectory(dir, String(flags.message ?? ''));
      if (globals.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`version=${result.ref}`);
        console.log(`version_id=${result.id}`);
        console.log(`files=${result.fileCount}`);
        console.log(`directories=${result.dirCount}`);
        console.log(`bytes=${result.bytes}`);
        for (const s of result.skipped) console.error(`skipped ${s.path}: ${s.reason}`);
      }
    } else if (
      command === 'versions' ||
      command === 'version-list' ||
      command === 'list-versions' ||
      command === 'list' ||
      command === 'ls'
    ) {
      const { flags } = parseFlags(rest, { boolean: new Set(['all']) });
      const rows = vault.listVersions(Boolean(flags.all));
      if (globals.json) console.log(JSON.stringify(rows, null, 2));
      else {
        console.log('VERSION\tSTATUS\tFILES\tDIRS\tWORKSPACES\tMESSAGE');
        for (const v of rows) {
          console.log(
            `v${v.id}\t${v.status}\t${v.file_count}\t${v.dir_count}\t${v.workspace_count}\t${v.message ?? ''}`,
          );
        }
      }
    } else if (command === 'cat' || command === 'read' || command === 'read-version') {
      const { positional } = parseFlags(rest);
      const version = mustPositional(positional, 0, 'version');
      const rel = mustPositional(positional, 1, 'relative-path');
      await vault.catVersion(version, rel, process.stdout);
    } else if (command === 'restore') {
      const { positional } = parseFlags(rest);
      const version = mustPositional(positional, 0, 'version');
      const dest = mustPositional(positional, 1, 'new-directory');
      const result = await vault.restoreVersion(version, dest);
      printResult(result, globals.json);
    } else if (command === 'locate') {
      const { positional } = parseFlags(rest);
      const version = mustPositional(positional, 0, 'version');
      const rel = mustPositional(positional, 1, 'relative-path');
      const result = await vault.locateVersion(version, rel);
      printResult(result, globals.json);
    } else if (
      command === 'delete-version' ||
      command === 'rm-version' ||
      command === 'remove-version' ||
      command === 'version-delete' ||
      command === 'version-rm' ||
      command === 'delete'
    ) {
      const { positional } = parseFlags(rest);
      const version = mustPositional(positional, 0, 'version');
      const result = await vault.deleteVersion(version);
      if (globals.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`version=${result.ref}`);
        console.log(`deleted=${!result.alreadyDeleted}`);
        if (result.pinnedBy.length) console.log(`pinned_by_workspaces=${result.pinnedBy.join(',')}`);
      }
    } else if (command === 'workspace' || command === 'ws') {
      await runWorkspaceCommand(vault, rest, globals.json);
    } else if (command === 'save-as' || command === 'save') {
      const { positional, flags } = parseFlags(rest, {
        string: new Set(['message']),
        aliases: { m: 'message' },
      });
      const name = mustPositional(positional, 0, 'workspace-name');
      const result = await vault.saveWorkspace(name, String(flags.message ?? ''));
      if (globals.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`version=${result.ref}`);
        console.log(`version_id=${result.id}`);
        console.log(`edit_count=${result.editCount}`);
        console.log('independent=true');
      }
    } else if (command === 'rebase' || command === 'rebase-check') {
      const { positional, flags } = parseFlags(rest, {
        boolean: new Set(['check', 'dry-run']),
      });
      const name = mustPositional(positional, 0, 'workspace-name');
      const target = mustPositional(positional, 1, 'new-base-version');
      const dryRun = command === 'rebase-check' || Boolean(flags.check) || Boolean(flags['dry-run']);
      try {
        const result = await vault.rebaseWorkspace(name, target, { dryRun });
        if (globals.json) console.log(JSON.stringify(result, null, 2));
        else {
          console.log(`workspace=${name}`);
          console.log(`from=${result.from}`);
          console.log(`to=${result.to}`);
          console.log(`dry_run=${Boolean(result.dryRun)}`);
          console.log(`total_edits=${result.totalEdits}`);
          console.log(`kept_edits=${result.kept}`);
          console.log(`dropped_edits=${result.dropped}`);
          for (const d of result.decisions ?? []) {
            console.log(`decision=${d.action}\t${d.path}\t${d.reason}`);
          }
          printMeter('rebase_', result.meter);
          // Stable short key used by the bundled verification command.
          console.log(`REBASE_CHECKED_PATH_RECORDS=${result.meter.editRecords + result.meter.probes}`);
        }
      } catch (err) {
        if (err instanceof RebaseConflictError) {
          if (globals.json) {
            console.log(
              JSON.stringify(
                { error: err.code, message: err.message, conflicts: err.conflicts, meter: err.meter },
                null,
                2,
              ),
            );
          } else {
            console.error(`错误[${err.code}]: ${err.message}`);
            console.error('冲突/非法目录涉及的本地路径:');
            for (const c of err.conflicts) {
              console.error(`- [${c.code}] ${c.paths.join(' -> ')}`);
              console.error(`  ${c.message}`);
            }
            printMeter('rebase_', err.meter);
            console.error(
              `REBASE_CHECKED_PATH_RECORDS=${err.meter.editRecords + err.meter.probes}`,
            );
            console.error('workspace_unchanged=true');
          }
          process.exitCode = err.exitCode;
          return;
        }
        throw err;
      }
    } else if (command === 'gc') {
      const { flags } = parseFlags(rest, { boolean: new Set(['quiet']) });
      const result = await vault.gc();
      if (globals.json) console.log(JSON.stringify(result, null, 2));
      else if (!flags.quiet) {
        console.log(`reachable_blobs=${result.reachableBlobs}`);
        console.log(`physical_files_before=${result.physicalFiles}`);
        console.log(`deleted_files=${result.deletedFiles}`);
        console.log(`deleted_blob_rows=${result.deletedBlobRows}`);
        console.log(`reclaimed_bytes=${result.reclaimedBytes}`);
        console.log(`reclaimed_human=${formatBytes(result.reclaimedBytes)}`);
        console.log(`temp_removed=${result.tempRemoved}`);
      }
    } else if (command === 'stats') {
      const result = await vault.stats();
      if (globals.json) console.log(JSON.stringify(result, null, 2));
      else {
        for (const [k, v] of Object.entries(result)) {
          if (k === 'physicalBytes') console.log(`${k}=${v} (${formatBytes(Number(v))})`);
          else console.log(`${k}=${v}`);
        }
        console.log(`dedup_unique_physical_files=${result.physicalFiles}`);
        console.log(`dedup_blob_metadata_rows=${result.blobRows}`);
      }
    } else if (command === 'doctor') {
      const result = await vault.doctor();
      if (globals.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`checked=${result.checked}`);
        if (result.problems.length === 0) console.log('healthy=true');
        else {
          console.error(`corrupt_records=${result.problems.length}`);
          for (const p of result.problems) {
            console.error(`受损路径: ${p.scope}:${p.path} reason=${p.reason} hash=${p.hash}`);
          }
        }
        if (result.problems.length) {
          throw new CliError(`发现 ${result.problems.length} 个受损路径`, 'corruption', 3, result.problems);
        }
      }
    } else {
      throw new CliError(`未知命令: ${command}\n\n${help()}`, 'bad_command', 4);
    }
  } finally {
    vault.close();
  }
}

main().catch((err) => {
  if (err instanceof CliError) {
    if (!process.argv.includes('--json')) {
      console.error(`错误[${err.code}]: ${err.message}`);
      const details = err.details as any;
      if (err.code === 'corruption' && details?.path) {
        console.error(`受损路径: ${details.path}`);
      }
      if (details?.failures) {
        for (const f of details.failures) {
          console.error(`受损路径: ${f.path} reason=${f.reason} hash=${f.hash}`);
        }
      }
    } else {
      console.error(JSON.stringify({ error: err.code, message: err.message, details: err.details }, null, 2));
    }
    process.exit(err.exitCode ?? 1);
  }
  console.error('致命错误:', err);
  process.exit(1);
});
