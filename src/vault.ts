import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  copyFileSync,
  chmodSync,
  renameSync,
  lstatSync,
} from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Writable } from 'node:stream';

import {
  installBlobBuffer,
  installBlobFromFile,
  blobPath,
  verifyBlob,
  removeTempBlobs,
} from './blobs.ts';
import {
  ancestorsOf,
  escapeLike,
  nameOf,
  normalizeRelPath,
  parentOf,
  resolveInside,
} from './paths.ts';
import {
  CliError,
  CorruptionError,
  RebaseConflictError,
  newMeter,
  type Conflict,
  type EditRow,
  type EntryRow,
  type PathMeter,
} from './types.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: any };

export interface OpenedWorkspace {
  ws: any;
  base: any;
  edits: EditRow[];
  meter: PathMeter;
}

function sameNode(
  a: { kind: string; hash?: string | null } | null,
  b: { kind: string; hash?: string | null } | null,
): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'dir') return true;
  return (a.hash ?? null) === (b.hash ?? null);
}

function nodeFromEntry(e: EntryRow | null | undefined) {
  if (!e) return null;
  return { kind: e.kind, hash: e.hash };
}

export class Vault {
  home: string;
  db: any;
  private inExclusive = false;

  private constructor(home: string, db: any) {
    this.home = home;
    this.db = db;
  }

  static open(home: string): Vault {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(path.join(home, 'blobs', 'tmp'), { recursive: true });
    const db = new DatabaseSync(path.join(home, 'vault.sqlite'));
    db.exec(`
      PRAGMA busy_timeout = 120000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
    `);
    const vault = new Vault(home, db);
    vault.initSchema();
    return vault;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message TEXT NOT NULL DEFAULT '',
        source TEXT,
        status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','deleted')),
        created_at TEXT NOT NULL,
        deleted_at TEXT
      );

      CREATE TABLE IF NOT EXISTS blobs (
        hash TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS entries (
        version_id INTEGER NOT NULL REFERENCES versions(id),
        path TEXT NOT NULL,
        parent TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('file','dir')),
        hash TEXT,
        size INTEGER,
        mode INTEGER,
        PRIMARY KEY (version_id, path)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS entries_parent_idx
        ON entries(version_id, parent);

      CREATE TABLE IF NOT EXISTS workspaces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        base_version_id INTEGER NOT NULL REFERENCES versions(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS edits (
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        parent TEXT NOT NULL,
        name TEXT NOT NULL,
        op TEXT NOT NULL CHECK (op IN ('upsert','delete')),
        hash TEXT,
        size INTEGER,
        mode INTEGER,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, path)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS edits_parent_idx
        ON edits(workspace_id, parent);
    `);
  }

  /**
   * Every CLI command runs in one IMMEDIATE transaction.  This serializes
   * command critical sections across processes after a SIGKILL as well,
   * because SQLite releases the lock when the process disappears.
   */
  async exclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this.inExclusive) return await fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inExclusive = true;
    try {
      const result = await fn();
      this.db.exec('COMMIT');
      this.inExclusive = false;
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The transaction may already have been rolled back by SQLite.
      }
      this.inExclusive = false;
      throw err;
    }
  }

  private fault(point: string): void {
    if (process.env.SV_FAULT === point) {
      // A real forced termination, at a precise commit-boundary point.
      process.kill(process.pid, 'SIGKILL');
    }
  }

  private now(): string {
    return new Date().toISOString();
  }

  versionRef(id: number): string {
    return `v${id}`;
  }

  resolveVersion(ref: string | number, includeDeleted = false): any {
    let row: any;
    if (typeof ref === 'number' || /^\d+$/.test(String(ref))) {
      const id = Number(ref);
      row = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(id);
    } else if (ref === 'latest') {
      row = this.db.prepare('SELECT * FROM versions ORDER BY id DESC LIMIT 1').get();
    } else {
      const m = /^v?(\d+)$/.exec(String(ref));
      if (!m) {
        throw new CliError(`无法识别的版本引用: ${ref}（应为 v1、1 或 latest）`, 'bad_version', 4);
      }
      row = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(Number(m[1]));
    }

    if (!row) throw new CliError(`版本不存在: ${ref}`, 'not_found', 4);
    if (row.status === 'deleted' && !includeDeleted) {
      throw new CliError(
        `版本 v${row.id} 已删除；被工作区固定的元数据仍可通过工作区使用`,
        'version_deleted',
        4,
      );
    }
    return row;
  }

  listVersions(includeDeleted = false): any[] {
    const sql = `
      SELECT v.*,
        (SELECT count(*) FROM entries e WHERE e.version_id = v.id AND e.kind = 'file') AS file_count,
        (SELECT count(*) FROM entries e WHERE e.version_id = v.id AND e.kind = 'dir') AS dir_count,
        (SELECT count(*) FROM workspaces w WHERE w.base_version_id = v.id) AS workspace_count
      FROM versions v
      ${includeDeleted ? '' : "WHERE v.status = 'live'"}
      ORDER BY v.id
    `;
    return this.db.prepare(sql).all();
  }

  private insertBlobRow(hash: string, size: number): void {
    this.db
      .prepare('INSERT OR IGNORE INTO blobs(hash, size, created_at) VALUES (?, ?, ?)')
      .run(hash, size, this.now());
  }

  private insertEntry(versionId: number, e: {
    path: string;
    kind: 'file' | 'dir';
    hash?: string | null;
    size?: number | null;
    mode?: number | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO entries(version_id, path, parent, name, kind, hash, size, mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        versionId,
        e.path,
        parentOf(e.path),
        nameOf(e.path),
        e.kind,
        e.hash ?? null,
        e.size ?? null,
        e.mode ?? null,
      );
  }

  entryAt(versionId: number, relPath: string, meter?: PathMeter): EntryRow | null {
    if (meter) meter.probes++;
    const row = this.db
      .prepare('SELECT * FROM entries WHERE version_id = ? AND path = ?')
      .get(versionId, relPath) as EntryRow | undefined;
    if (row && meter) meter.entryRecords++;
    return row ?? null;
  }

  descendantEntry(versionId: number, prefix: string, meter?: PathMeter): EntryRow | null {
    if (meter) {
      meter.probes++;
      meter.descendantProbes++;
    }
    const row = this.db
      .prepare(
        `SELECT * FROM entries
         WHERE version_id = ? AND path LIKE ? ESCAPE '\\'
         LIMIT 1`,
      )
      .get(versionId, `${escapeLike(prefix)}/%`) as EntryRow | undefined;
    if (row && meter) meter.entryRecords++;
    return row ?? null;
  }

  editAt(workspaceId: number, relPath: string): EditRow | null {
    const row = this.db
      .prepare('SELECT * FROM edits WHERE workspace_id = ? AND path = ?')
      .get(workspaceId, relPath) as EditRow | undefined;
    return row ?? null;
  }

  descendantEdit(workspaceId: number, prefix: string): EditRow | null {
    return (
      (this.db
        .prepare(
          `SELECT * FROM edits
           WHERE workspace_id = ? AND path LIKE ? ESCAPE '\\'
           LIMIT 1`,
        )
        .get(workspaceId, `${escapeLike(prefix)}/%`) as EditRow | undefined) ?? null
    );
  }

  async importDirectory(rootDir: string, message: string): Promise<any> {
    const absRoot = path.resolve(rootDir);
    let rootStat;
    try {
      rootStat = statSync(absRoot);
    } catch {
      throw new CliError(`导入目录不存在: ${rootDir}`, 'not_found', 4);
    }
    if (!rootStat.isDirectory()) {
      throw new CliError(`导入路径不是目录: ${rootDir}`, 'not_directory', 4);
    }

    return await this.exclusive(async () => {
      const createdAt = this.now();
      const result = this.db
        .prepare(
          `INSERT INTO versions(message, source, status, created_at)
           VALUES (?, ?, 'live', ?)`,
        )
        .run(message || '', absRoot, createdAt);
      const versionId = Number(result.lastInsertRowid);

      let fileCount = 0;
      let dirCount = 0;
      let bytes = 0;
      const skipped: Array<{ path: string; reason: string }> = [];

      const walkAsync = async (dir: string, relDir: string): Promise<void> => {
        const names = readdirSync(dir).sort((a, b) => a.localeCompare(b));
        for (const name of names) {
          const abs = path.join(dir, name);
          const rel = relDir ? `${relDir}/${name}` : name;
          const st = lstatSync(abs);
          if (st.isSymbolicLink()) {
            skipped.push({ path: rel, reason: 'symbolic-link-skipped' });
            continue;
          }
          if (st.isDirectory()) {
            this.insertEntry(versionId, { path: rel, kind: 'dir', mode: st.mode & 0o7777 });
            dirCount++;
            await walkAsync(abs, rel);
          } else if (st.isFile()) {
            const blob = await installBlobFromFile(this.home, abs);
            this.insertBlobRow(blob.hash, blob.size);
            this.insertEntry(versionId, {
              path: rel,
              kind: 'file',
              hash: blob.hash,
              size: blob.size,
              mode: st.mode & 0o7777,
            });
            fileCount++;
            bytes += blob.size;
          } else {
            skipped.push({ path: rel, reason: 'special-file-skipped' });
          }
        }
      };

      await walkAsync(absRoot, '');
      return { id: versionId, ref: this.versionRef(versionId), fileCount, dirCount, bytes, skipped };
    });
  }

  async streamVerifiedEntry(
    scopeLabel: string,
    versionId: number,
    relPathInput: string,
    out: Writable,
  ): Promise<{ hash: string; size: number }> {
    const relPath = normalizeRelPath(relPathInput);
    const entry = this.entryAt(versionId, relPath);
    if (!entry) throw new CliError(`路径不存在: ${scopeLabel}:${relPath}`, 'not_found', 4);
    if (entry.kind !== 'file') {
      throw new CliError(`不是普通文件: ${scopeLabel}:${relPath}`, 'not_file', 4);
    }
    const verification = await verifyBlob(this.home, entry.hash!);
    if (!verification.ok) {
      throw new CorruptionError(`${scopeLabel}:${relPath}`, entry.hash!, verification.reason);
    }
    await pipeline(
      (await import('node:fs')).createReadStream(verification.physicalPath),
      out,
      { end: false },
    );
    return { hash: entry.hash!, size: entry.size ?? verification.size };
  }

  async catVersion(ref: string, relPathInput: string, out: Writable): Promise<any> {
    return await this.exclusive(async () => {
      const version = this.resolveVersion(ref, false);
      return await this.streamVerifiedEntry(this.versionRef(version.id), version.id, relPathInput, out);
    });
  }

  private async materializeEntries(
    entries: EntryRow[],
    staging: string,
  ): Promise<{ files: number; dirs: number }> {
    let files = 0;
    let dirs = 0;
    for (const e of entries) {
      const target = resolveInside(staging, e.path);
      if (e.kind === 'dir') {
        mkdirSync(target, { recursive: true });
        if (e.mode) {
          try {
            chmodSync(target, e.mode);
          } catch {
            // Best effort on filesystems with limited mode support.
          }
        }
        dirs++;
      }
    }
    for (const e of entries) {
      if (e.kind !== 'file') continue;
      const target = resolveInside(staging, e.path);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(blobPath(this.home, e.hash!), target);
      chmodSync(target, e.mode ?? 0o644);
      files++;
    }
    return { files, dirs };
  }

  async restoreVersion(ref: string, destinationInput: string): Promise<any> {
    const destination = path.resolve(destinationInput);
    if (existsSync(destination)) {
      throw new CliError(`恢复目标已存在；请指定一个尚不存在的新目录: ${destination}`, 'exists', 4);
    }
    const parent = path.dirname(destination);
    mkdirSync(parent, { recursive: true });
    const staging = path.join(parent, `.snapvault-restore-${process.pid}-${randomUUID()}`);
    mkdirSync(staging, { recursive: false, mode: 0o755 });

    try {
      return await this.exclusive(async () => {
        const version = this.resolveVersion(ref, false);
        const entries = this.db
          .prepare('SELECT * FROM entries WHERE version_id = ? ORDER BY path ASC')
          .all(version.id) as EntryRow[];

        // Verify every blob before delivering the final directory.
        const failures: Array<{ path: string; hash: string; reason: string }> = [];
        for (const e of entries) {
          if (e.kind !== 'file' || !e.hash) continue;
          const check = await verifyBlob(this.home, e.hash);
          if (!check.ok) {
            failures.push({ path: e.path, hash: e.hash, reason: check.reason });
          }
        }
        if (failures.length > 0) {
          throw new CliError(
            `整版校验失败，未交付目录；受损路径 ${failures.length} 个`,
            'corruption',
            3,
            { failures },
          );
        }

        const counts = await this.materializeEntries(entries, staging);
        renameSync(staging, destination);
        return { destination, versionId: version.id, ...counts };
      });
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }

  locateVersion(ref: string, relPathInput: string): any {
    return this.exclusive(() => {
      const version = this.resolveVersion(ref, false);
      const relPath = normalizeRelPath(relPathInput);
      const entry = this.entryAt(version.id, relPath);
      if (!entry) throw new CliError(`路径不存在: v${version.id}:${relPath}`, 'not_found', 4);
      if (entry.kind !== 'file') throw new CliError(`不是普通文件: ${relPath}`, 'not_file', 4);
      return {
        version: this.versionRef(version.id),
        path: relPath,
        hash: entry.hash,
        size: entry.size,
        mode: entry.mode,
        blob_path: blobPath(this.home, entry.hash!),
      };
    });
  }

  deleteVersion(ref: string): any {
    return this.exclusive(() => {
      const version = this.resolveVersion(ref, true);
      if (version.status === 'deleted') {
        return { id: version.id, ref: this.versionRef(version.id), alreadyDeleted: true, pinnedBy: [] };
      }
      const pinnedBy = this.db
        .prepare('SELECT name FROM workspaces WHERE base_version_id = ? ORDER BY name')
        .all(version.id)
        .map((r: any) => r.name);
      this.db
        .prepare("UPDATE versions SET status = 'deleted', deleted_at = ? WHERE id = ?")
        .run(this.now(), version.id);
      return { id: version.id, ref: this.versionRef(version.id), alreadyDeleted: false, pinnedBy };
    });
  }

  listWorkspaces(): Promise<any[]> {
    return this.exclusive(() => {
      return this.db
        .prepare(
          `SELECT w.*, v.status AS base_status,
             (SELECT count(*) FROM edits e WHERE e.workspace_id = w.id) AS edit_count
           FROM workspaces w JOIN versions v ON v.id = w.base_version_id
           ORDER BY w.name`,
        )
        .all();
    });
  }

  private getWorkspaceRow(name: string): any {
    const ws = this.db.prepare('SELECT * FROM workspaces WHERE name = ?').get(name);
    if (!ws) throw new CliError(`工作区不存在: ${name}`, 'not_found', 4);
    return ws;
  }

  openWorkspace(name: string, meter = newMeter()): OpenedWorkspace {
    const ws = this.getWorkspaceRow(name);
    const base = this.resolveVersion(ws.base_version_id, true);
    const edits = this.db
      .prepare('SELECT * FROM edits WHERE workspace_id = ? ORDER BY path ASC')
      .all(ws.id) as EditRow[];
    meter.editRecords += edits.length;
    return { ws, base, edits, meter };
  }

  async withWorkspace<T>(name: string, fn: (opened: OpenedWorkspace) => Promise<T> | T): Promise<T> {
    return await this.exclusive(async () => {
      const meter = newMeter();
      const opened = this.openWorkspace(name, meter);
      return await fn(opened);
    });
  }

  createWorkspace(nameInput: string, baseRef: string): any {
    const name = String(nameInput);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      throw new CliError(
        '工作区名只能包含字母、数字、点、下划线和连字符，并以字母或数字开头',
        'bad_name',
        4,
      );
    }
    return this.exclusive(() => {
      const exists = this.db.prepare('SELECT id FROM workspaces WHERE name = ?').get(name);
      if (exists) throw new CliError(`工作区已存在: ${name}`, 'exists', 4);
      const base = this.resolveVersion(baseRef, false);
      const now = this.now();
      const result = this.db
        .prepare(
          `INSERT INTO workspaces(name, base_version_id, created_at, updated_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(name, base.id, now, now);
      return { id: Number(result.lastInsertRowid), name, base: this.versionRef(base.id) };
    });
  }

  async writeWorkspaceFile(
    name: string,
    relPathInput: string,
    source: { filePath?: string; buffer?: Buffer | string },
  ): Promise<any> {
    return await this.withWorkspace(name, async ({ ws, base }) => {
      const relPath = normalizeRelPath(relPathInput);

      const exactEdit = this.editAt(ws.id, relPath);
      if (exactEdit?.op !== 'upsert') {
        if (exactEdit?.op === 'delete') {
          // Replacing a deletion is legal.
        } else {
          const baseEntry = this.entryAt(base.id, relPath);
          if (baseEntry?.kind === 'dir') {
            throw new CliError(`不能用文件替换目录: ${relPath}`, 'is_directory', 4, {
              paths: [relPath],
            });
          }
        }
      }

      for (const anc of ancestorsOf(relPath)) {
        const ancEdit = this.editAt(ws.id, anc);
        if (ancEdit?.op === 'upsert') {
          throw new CliError(
            `无法形成合法目录：${anc} 是文件，不能在其下写入 ${relPath}`,
            'invalid_workspace',
            4,
            { conflicts: [{ code: 'directory-conflict', paths: [anc, relPath] }] },
          );
        }
        if (!ancEdit || ancEdit.op !== 'delete') {
          const ancBase = this.entryAt(base.id, anc);
          if (ancBase?.kind === 'file') {
            throw new CliError(
              `无法形成合法目录：基准路径 ${anc} 是文件，不能在其下写入 ${relPath}`,
              'invalid_workspace',
              4,
              { conflicts: [{ code: 'directory-conflict', paths: [anc, relPath] }] },
            );
          }
        }
      }

      const editDescendant = this.descendantEdit(ws.id, relPath);
      if (editDescendant) {
        throw new CliError(
          `无法形成合法目录：${relPath} 之下已有编辑 ${editDescendant.path}`,
          'invalid_workspace',
          4,
          {
            conflicts: [
              { code: 'directory-conflict', paths: [relPath, editDescendant.path] },
            ] satisfies Conflict[],
          },
        );
      }
      const baseDescendant = this.descendantEntry(base.id, relPath);
      if (baseDescendant) {
        throw new CliError(
          `不能把目录路径写成文件：${relPath} 之下存在 ${baseDescendant.path}`,
          'is_directory',
          4,
          { conflicts: [{ code: 'directory-conflict', paths: [relPath, baseDescendant.path] }] },
        );
      }

      let blob;
      let mode = 0o644;
      if (source.filePath) {
        const st = statSync(source.filePath);
        if (!st.isFile()) throw new CliError(`替换源不是普通文件: ${source.filePath}`, 'not_file', 4);
        mode = st.mode & 0o7777;
        blob = await installBlobFromFile(this.home, source.filePath);
      } else {
        blob = await installBlobBuffer(this.home, source.buffer ?? '');
      }
      this.insertBlobRow(blob.hash, blob.size);

      this.db
        .prepare(
          `INSERT INTO edits(workspace_id, path, parent, name, op, hash, size, mode, updated_at)
           VALUES (?, ?, ?, ?, 'upsert', ?, ?, ?, ?)
           ON CONFLICT(workspace_id, path) DO UPDATE SET
             op='upsert', hash=excluded.hash, size=excluded.size,
             mode=excluded.mode, updated_at=excluded.updated_at`,
        )
        .run(ws.id, relPath, parentOf(relPath), nameOf(relPath), blob.hash, blob.size, mode, this.now());
      this.db.prepare('UPDATE workspaces SET updated_at = ? WHERE id = ?').run(this.now(), ws.id);
      return { workspace: name, path: relPath, hash: blob.hash, size: blob.size };
    });
  }

  deleteWorkspaceFile(name: string, relPathInput: string): any {
    return this.withWorkspace(name, ({ ws, base }) => {
      const relPath = normalizeRelPath(relPathInput);
      const edit = this.editAt(ws.id, relPath);

      if (edit?.op === 'delete') {
        return { workspace: name, path: relPath, alreadyDeleted: true };
      }

      if (edit?.op === 'upsert') {
        const baseEntry = this.entryAt(base.id, relPath);
        if (baseEntry?.kind === 'file') {
          this.db
            .prepare(
              `UPDATE edits SET op='delete', hash=NULL, size=NULL, mode=NULL, updated_at=?
               WHERE workspace_id=? AND path=?`,
            )
            .run(this.now(), ws.id, relPath);
        } else {
          this.db.prepare('DELETE FROM edits WHERE workspace_id=? AND path=?').run(ws.id, relPath);
        }
      } else {
        const baseEntry = this.entryAt(base.id, relPath);
        if (!baseEntry) {
          throw new CliError(`工作区中没有此路径: ${name}:${relPath}`, 'not_found', 4);
        }
        if (baseEntry.kind === 'dir') {
          throw new CliError(`暂不支持递归删除目录，请指定普通文件: ${relPath}`, 'is_directory', 4);
        }
        this.db
          .prepare(
            `INSERT INTO edits(workspace_id, path, parent, name, op, hash, size, mode, updated_at)
             VALUES (?, ?, ?, ?, 'delete', NULL, NULL, NULL, ?)`,
          )
          .run(ws.id, relPath, parentOf(relPath), nameOf(relPath), this.now());
      }

      this.db.prepare('UPDATE workspaces SET updated_at = ? WHERE id = ?').run(this.now(), ws.id);
      return { workspace: name, path: relPath, deleted: true };
    });
  }

  async catWorkspace(name: string, relPathInput: string, out: Writable): Promise<any> {
    return await this.withWorkspace(name, async ({ ws, base }) => {
      const relPath = normalizeRelPath(relPathInput);
      const edit = this.editAt(ws.id, relPath);
      if (edit?.op === 'delete') {
        throw new CliError(`路径已在工作区删除: ${name}:${relPath}`, 'not_found', 4);
      }

      let hash: string;
      let size: number | null = null;
      if (edit?.op === 'upsert') {
        hash = edit.hash!;
        size = edit.size;
      } else {
        const entry = this.entryAt(base.id, relPath);
        if (!entry) throw new CliError(`路径不存在: ${name}:${relPath}`, 'not_found', 4);
        if (entry.kind !== 'file') {
          throw new CliError(`不是普通文件: ${name}:${relPath}`, 'not_file', 4);
        }
        hash = entry.hash!;
        size = entry.size;
      }

      const check = await verifyBlob(this.home, hash);
      if (!check.ok) {
        throw new CorruptionError(`workspace:${name}:${relPath}`, hash, check.reason);
      }
      const fs = await import('node:fs');
      await pipeline(fs.createReadStream(check.physicalPath), out, { end: false });
      return { hash, size: size ?? check.size };
    });
  }

  async saveWorkspace(name: string, message: string): Promise<any> {
    return await this.withWorkspace(name, async (opened) => {
      const { ws, base, edits } = opened;

      // Verify workspace-native replacement content before declaring a version.
      for (const edit of edits) {
        if (edit.op !== 'upsert' || !edit.hash) continue;
        const check = await verifyBlob(this.home, edit.hash);
        if (!check.ok) {
          throw new CorruptionError(`workspace:${name}:${edit.path}`, edit.hash, check.reason);
        }
      }

      const now = this.now();
      const result = this.db
        .prepare(
          `INSERT INTO versions(message, source, status, created_at)
           VALUES (?, ?, 'live', ?)`,
        )
        .run(message || `save-as ${name}`, `workspace:${name}`, now);
      const versionId = Number(result.lastInsertRowid);

      this.db
        .prepare(
          `INSERT INTO entries(version_id, path, parent, name, kind, hash, size, mode)
           SELECT ?, path, parent, name, kind, hash, size, mode
           FROM entries WHERE version_id = ?`,
        )
        .run(versionId, base.id);

      for (const edit of edits) {
        if (edit.op === 'delete') {
          this.db
            .prepare('DELETE FROM entries WHERE version_id = ? AND path = ?')
            .run(versionId, edit.path);
          continue;
        }

        for (const anc of ancestorsOf(edit.path)) {
          const ancEntry = this.db
            .prepare('SELECT kind FROM entries WHERE version_id=? AND path=?')
            .get(versionId, anc) as EntryRow | undefined;
          if (ancEntry && ancEntry.kind !== 'dir') {
            throw new CliError(
              `另存失败：${anc} 不是目录，无法容纳 ${edit.path}`,
              'invalid_workspace',
              4,
            );
          }
          this.db
            .prepare(
              `INSERT OR IGNORE INTO entries(version_id, path, parent, name, kind, hash, size, mode)
               VALUES (?, ?, ?, ?, 'dir', NULL, NULL, NULL)`,
            )
            .run(versionId, anc, parentOf(anc), nameOf(anc));
        }

        const old = this.entryAt(versionId, edit.path);
        if (old && old.kind === 'dir') {
          throw new CliError(
            `另存失败：${edit.path} 是目录，不能作为文件保存`,
            'invalid_workspace',
            4,
          );
        }

        this.db
          .prepare(
            `INSERT INTO entries(version_id, path, parent, name, kind, hash, size, mode)
             VALUES (?, ?, ?, ?, 'file', ?, ?, ?)
             ON CONFLICT(version_id, path) DO UPDATE SET
               kind='file', hash=excluded.hash, size=excluded.size,
               mode=excluded.mode, parent=excluded.parent, name=excluded.name`,
          )
          .run(
            versionId,
            edit.path,
            parentOf(edit.path),
            nameOf(edit.path),
            edit.hash,
            edit.size,
            edit.mode,
          );
      }

      this.fault('save-before-commit');
      return { id: versionId, ref: this.versionRef(versionId), editCount: edits.length };
    });
  }

  rebaseWorkspace(
    name: string,
    targetRef: string,
    options: { dryRun?: boolean } = {},
  ): Promise<any> {
    return this.withWorkspace(name, (opened) => {
      const { ws, base, edits, meter } = opened;
      const target = this.resolveVersion(targetRef, false);
      if (target.id === base.id) {
        return {
          from: this.versionRef(base.id),
          to: this.versionRef(target.id),
          unchangedBase: true,
          totalEdits: edits.length,
          dropped: 0,
          kept: edits.length,
          conflicts: [],
          meter,
        };
      }

      const conflicts: Conflict[] = [];
      const decisions: Array<{ path: string; action: 'drop' | 'keep'; reason: string }> = [];
      const conflictKeys = new Set<string>();
      const addConflict = (c: Conflict) => {
        const key = `${c.code}:${c.paths.join('|')}`;
        if (!conflictKeys.has(key)) {
          conflictKeys.add(key);
          conflicts.push(c);
        }
      };

      for (const edit of edits) {
        const p = edit.path;
        const w = edit.op === 'upsert' ? { kind: 'file', hash: edit.hash } : null;
        const b = nodeFromEntry(this.entryAt(base.id, p, meter));
        const n = nodeFromEntry(this.entryAt(target.id, p, meter));

        const wEqB = sameNode(w, b);
        const wEqN = sameNode(w, n);
        const nEqB = sameNode(n, b);

        if (wEqB) {
          decisions.push({ path: p, action: 'drop', reason: 'workspace-unchanged-from-base' });
          continue;
        }
        if (wEqN) {
          decisions.push({ path: p, action: 'drop', reason: 'same-result-as-new-base' });
          continue;
        }

        if (nEqB) {
          decisions.push({ path: p, action: 'keep', reason: 'new-base-unchanged' });
        } else {
          let code: Conflict['code'] = 'content-conflict';
          let message = `同一路径双方改成不同结果: ${p}`;
          if (w === null || n === null) {
            code = 'modify-delete-conflict';
            message = `一方修改/删除而另一方给出不同结果: ${p}`;
          } else if (w.kind !== n.kind) {
            code = 'type-conflict';
            message = `路径类型冲突: ${p}`;
          }
          addConflict({ code, paths: [p], message });
          decisions.push({ path: p, action: 'keep', reason: 'conflict' });
        }

        // Namespace legality checks are point probes around the fixed edit set.
        if (w?.kind === 'file') {
          for (const anc of ancestorsOf(p)) {
            const ancTarget = this.entryAt(target.id, anc, meter);
            if (ancTarget?.kind === 'file') {
              addConflict({
                code: 'directory-conflict',
                paths: [anc, p],
                message: `新基准中的 ${anc} 是文件，无法容纳工作区路径 ${p}`,
              });
            }
          }
          const descendant = this.descendantEntry(target.id, p, meter);
          if (descendant) {
            addConflict({
              code: 'directory-conflict',
              paths: [p, descendant.path],
              message: `工作区把 ${p} 作为文件，但新基准在其下包含 ${descendant.path}`,
            });
          }
        } else if (w === null) {
          const descendant = this.descendantEntry(target.id, p, meter);
          if (descendant) {
            addConflict({
              code: 'directory-conflict',
              paths: [p, descendant.path],
              message: `工作区删除 ${p}，但新基准在其下包含 ${descendant.path}`,
            });
          }
        }
      }

      if (conflicts.length > 0) {
        throw new RebaseConflictError(conflicts, meter);
      }

      if (options.dryRun) {
        return {
          from: this.versionRef(base.id),
          to: this.versionRef(target.id),
          unchangedBase: target.id === base.id,
          dryRun: true,
          totalEdits: edits.length,
          dropped: decisions.filter((d) => d.action === 'drop').length,
          kept: decisions.filter((d) => d.action === 'keep').length,
          decisions,
          meter,
        };
      }

      let dropped = 0;
      let kept = 0;
      for (const d of decisions) {
        if (d.action === 'drop') {
          this.db
            .prepare('DELETE FROM edits WHERE workspace_id = ? AND path = ?')
            .run(ws.id, d.path);
          dropped++;
        } else {
          kept++;
        }
      }
      this.db
        .prepare('UPDATE workspaces SET base_version_id = ?, updated_at = ? WHERE id = ?')
        .run(target.id, this.now(), ws.id);

      this.fault('rebase-before-commit');
      return {
        from: this.versionRef(base.id),
        to: this.versionRef(target.id),
        unchangedBase: false,
        totalEdits: edits.length,
        dropped,
        kept,
        decisions,
        meter,
      };
    });
  }

  async exportWorkspace(name: string, destinationInput: string): Promise<any> {
    const destination = path.resolve(destinationInput);
    if (existsSync(destination)) {
      throw new CliError(`导出目标已存在；请指定一个尚不存在的新目录: ${destination}`, 'exists', 4);
    }
    const parent = path.dirname(destination);
    mkdirSync(parent, { recursive: true });
    const staging = path.join(parent, `.snapvault-ws-export-${process.pid}-${randomUUID()}`);
    mkdirSync(staging, { mode: 0o755 });

    try {
      return await this.withWorkspace(name, async ({ ws, base, edits }) => {
        const entries = new Map<string, EntryRow>();
        for (const e of this.db.prepare('SELECT * FROM entries WHERE version_id=?').all(base.id) as EntryRow[]) {
          entries.set(e.path, e);
        }
        for (const edit of edits) {
          if (edit.op === 'delete') entries.delete(edit.path);
          else {
            entries.set(edit.path, {
              version_id: base.id,
              path: edit.path,
              parent: edit.parent,
              name: edit.name,
              kind: 'file',
              hash: edit.hash,
              size: edit.size,
              mode: edit.mode,
            });
          }
        }

        const all = [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
        const failures = [];
        for (const e of all) {
          if (e.kind !== 'file' || !e.hash) continue;
          const check = await verifyBlob(this.home, e.hash);
          if (!check.ok) failures.push({ path: e.path, hash: e.hash, reason: check.reason });
        }
        if (failures.length) {
          throw new CliError('工作区内容校验失败，未导出目录', 'corruption', 3, { failures });
        }
        const counts = await this.materializeEntries(all, staging);
        renameSync(staging, destination);
        return { destination, workspace: ws.name, ...counts };
      });
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }

  async gc(): Promise<any> {
    return await this.exclusive(async () => {
      const reachableRows = this.db
        .prepare(
          `SELECT DISTINCT e.hash AS hash
           FROM entries e
           WHERE e.kind = 'file' AND e.hash IS NOT NULL
             AND e.version_id IN (
               SELECT id FROM versions WHERE status = 'live'
               UNION
               SELECT base_version_id FROM workspaces
             )
           UNION
           SELECT DISTINCT hash FROM edits
           WHERE op = 'upsert' AND hash IS NOT NULL`,
        )
        .all() as Array<{ hash: string }>;
      const reachable = new Set(reachableRows.map((r) => r.hash));

      const tempRemoved = await removeTempBlobs(this.home);
      const blobRoot = path.join(this.home, 'blobs');
      mkdirSync(blobRoot, { recursive: true });

      const garbage: Array<{ file: string; size: number }> = [];
      let physicalFiles = 0;
      let physicalBytes = 0;

      for (const shard of readdirSync(blobRoot)) {
        if (shard === 'tmp' || shard.startsWith('.')) continue;
        const shardDir = path.join(blobRoot, shard);
        if (!statSync(shardDir).isDirectory()) continue;
        for (const file of readdirSync(shardDir)) {
          if (!/^[0-9a-f]{64}$/.test(file)) continue;
          const full = path.join(shardDir, file);
          const st = statSync(full);
          if (!st.isFile()) continue;
          physicalFiles++;
          physicalBytes += st.size;
          if (!reachable.has(file)) garbage.push({ file: full, size: st.size });
        }
      }

      let deletedFiles = 0;
      let reclaimedBytes = 0;
      for (const g of garbage) {
        rmSync(g.file, { force: true });
        deletedFiles++;
        reclaimedBytes += g.size;
        if (process.env.SV_FAULT === 'gc-mid-delete' && deletedFiles === 1) {
          process.kill(process.pid, 'SIGKILL');
        }
      }

      const allBlobRows = this.db.prepare('SELECT hash FROM blobs').all() as Array<{ hash: string }>;
      let deletedRows = 0;
      const deleteRow = this.db.prepare('DELETE FROM blobs WHERE hash = ?');
      for (const row of allBlobRows) {
        if (!reachable.has(row.hash)) {
          deleteRow.run(row.hash);
          deletedRows++;
        }
      }

      return {
        reachableBlobs: reachable.size,
        physicalFiles,
        physicalBytes,
        deletedFiles,
        reclaimedBytes,
        deletedBlobRows: deletedRows,
        tempRemoved,
      };
    });
  }

  stats(): any {
    return this.exclusive(() => {
      const one = (sql: string) => (this.db.prepare(sql).get() as any).n;
      const versions = one("SELECT count(*) n FROM versions WHERE status='live'");
      const deletedVersions = one("SELECT count(*) n FROM versions WHERE status='deleted'");
      const workspaces = one('SELECT count(*) n FROM workspaces');
      const edits = one('SELECT count(*) n FROM edits');
      const entries = one('SELECT count(*) n FROM entries');
      const blobRows = one('SELECT count(*) n FROM blobs');

      let physicalFiles = 0;
      let physicalBytes = 0;
      const blobRoot = path.join(this.home, 'blobs');
      if (existsSync(blobRoot)) {
        for (const shard of readdirSync(blobRoot)) {
          if (shard === 'tmp' || shard.startsWith('.')) continue;
          const dir = path.join(blobRoot, shard);
          let st;
          try {
            st = statSync(dir);
          } catch {
            continue;
          }
          if (!st.isDirectory()) continue;
          for (const f of readdirSync(dir)) {
            const full = path.join(dir, f);
            const fst = statSync(full);
            if (fst.isFile()) {
              physicalFiles++;
              physicalBytes += fst.size;
            }
          }
        }
      }
      return {
        home: this.home,
        versions,
        deletedVersions,
        workspaces,
        edits,
        entries,
        blobRows,
        physicalFiles,
        physicalBytes,
      };
    });
  }

  async doctor(): Promise<{ problems: any[]; checked: number }> {
    return await this.exclusive(async () => {
      const rows = this.db
        .prepare(
          `SELECT v.id AS version_id, v.status, e.path, e.hash
           FROM entries e JOIN versions v ON v.id = e.version_id
           WHERE e.kind='file' AND e.hash IS NOT NULL
             AND e.version_id IN (
               SELECT id FROM versions WHERE status='live'
               UNION
               SELECT base_version_id FROM workspaces
             )
           ORDER BY v.id, e.path`,
        )
        .all() as Array<{ version_id: number; status: string; path: string; hash: string }>;

      const problems: any[] = [];
      for (const row of rows) {
        const check = await verifyBlob(this.home, row.hash);
        if (!check.ok) {
          problems.push({
            scope: this.versionRef(row.version_id),
            path: row.path,
            hash: row.hash,
            reason: check.reason,
          });
        }
      }

      const edits = this.db
        .prepare(
          `SELECT w.name AS workspace, e.path, e.hash
           FROM edits e JOIN workspaces w ON w.id = e.workspace_id
           WHERE e.op='upsert' AND e.hash IS NOT NULL
           ORDER BY w.name, e.path`,
        )
        .all() as Array<{ workspace: string; path: string; hash: string }>;
      for (const edit of edits) {
        const check = await verifyBlob(this.home, edit.hash);
        if (!check.ok) {
          problems.push({
            scope: `workspace:${edit.workspace}`,
            path: edit.path,
            hash: edit.hash,
            reason: check.reason,
          });
        }
      }
      return { problems, checked: rows.length + edits.length };
    });
  }
}
