// Path helpers for repository-relative POSIX-style paths.
// All metadata paths use '/' regardless of the host platform.

import nodePath from 'node:path';

export class PathError extends Error {
  code = 'invalid_path';
}

export function normalizeRelPath(input: string): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new PathError('路径不能为空');
  }
  if (input.includes('\0')) {
    throw new PathError(`非法路径（包含 NUL）: ${JSON.stringify(input)}`);
  }
  if (input.startsWith('/')) {
    throw new PathError(`只允许相对路径: ${input}`);
  }
  // Reject Windows-style drive prefixes and UNC paths early.
  if (/^[A-Za-z]:/.test(input) || input.startsWith('\\\\')) {
    throw new PathError(`只允许普通相对路径: ${input}`);
  }

  const parts = input.split('/');
  const out: string[] = [];
  for (const rawPart of parts) {
    const part = rawPart;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      throw new PathError(`路径不能包含 ..: ${input}`);
    }
    out.push(part);
  }
  if (out.length === 0) {
    throw new PathError(`路径没有有效组成部分: ${input}`);
  }
  return out.join('/');
}

export function parentOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

export function nameOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}

export function ancestorsOf(path: string): string[] {
  const parts = path.split('/');
  const result: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    result.push(parts.slice(0, i).join('/'));
  }
  return result;
}

export function isPrefixDir(prefix: string, path: string): boolean {
  return path === prefix || path.startsWith(prefix + '/');
}

export function escapeLike(literal: string): string {
  return literal.replace(/[\\%_]/g, (ch) => '\\' + ch);
}

export function resolveInside(root: string, relPath: string): string {
  const normalized = normalizeRelPath(relPath);
  const resolvedRoot = nodePath.resolve(root);
  const target = nodePath.resolve(resolvedRoot, ...normalized.split('/'));
  const withSep = resolvedRoot.endsWith(nodePath.sep) ? resolvedRoot : resolvedRoot + nodePath.sep;
  if (target !== resolvedRoot && !target.startsWith(withSep)) {
    throw new PathError(`路径越界: ${relPath}`);
  }
  return target;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(1)}${units[i]}`;
}
