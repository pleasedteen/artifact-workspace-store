export type EntryKind = 'file' | 'dir';
export type EditOp = 'upsert' | 'delete';
export type VersionStatus = 'live' | 'deleted';

export interface NodeValue {
  kind: EntryKind;
  hash?: string | null;
}

export interface EntryRow {
  version_id: number;
  path: string;
  parent: string;
  name: string;
  kind: EntryKind;
  hash: string | null;
  size: number | null;
  mode: number | null;
}

export interface EditRow {
  workspace_id: number;
  path: string;
  parent: string;
  name: string;
  op: EditOp;
  hash: string | null;
  size: number | null;
  mode: number | null;
  updated_at: string;
}

export interface PathMeter {
  /** Number of edit rows read while opening / rebasing a workspace. */
  editRecords: number;
  /** Number of version entry rows physically returned by point queries. */
  entryRecords: number;
  /** Number of point/range metadata probes, including misses. */
  probes: number;
  /** Number of descendant LIMIT probes. */
  descendantProbes: number;
}

export function newMeter(): PathMeter {
  return { editRecords: 0, entryRecords: 0, probes: 0, descendantProbes: 0 };
}

export function totalPathRecords(meter: PathMeter): number {
  return meter.editRecords + meter.entryRecords;
}

export interface Conflict {
  code:
    | 'content-conflict'
    | 'modify-delete-conflict'
    | 'type-conflict'
    | 'directory-conflict'
    | 'invalid-workspace';
  paths: string[];
  message: string;
}

export class CliError extends Error {
  code: string;
  exitCode: number;
  details?: unknown;

  constructor(message: string, code = 'error', exitCode = 1, details?: unknown) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export class CorruptionError extends CliError {
  logicalPath: string;
  hash: string;
  reason: string;

  constructor(logicalPath: string, hash: string, reason: string) {
    super(`内容校验失败: ${logicalPath} (${reason})`, 'corruption', 3, {
      path: logicalPath,
      hash,
      reason,
    });
    this.name = 'CorruptionError';
    this.logicalPath = logicalPath;
    this.hash = hash;
    this.reason = reason;
  }
}

export class RebaseConflictError extends CliError {
  conflicts: Conflict[];
  meter: PathMeter;

  constructor(conflicts: Conflict[], meter: PathMeter) {
    super(`换底冲突：${conflicts.length} 类路径需要处理`, 'rebase_conflict', 2, {
      conflicts,
      meter,
    });
    this.name = 'RebaseConflictError';
    this.conflicts = conflicts;
    this.meter = meter;
  }
}
