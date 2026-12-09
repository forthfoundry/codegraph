/**
 * Where the files of an index come from.
 *
 * A full index (`codegraph init`, `codegraph index`, `CodeGraph.indexAll`)
 * reads every file it scans, parses and resolves through one {@link FileSource}.
 * {@link DiskFileSource}, the default, is the directory on disk and does exactly
 * what the index path did before the seam existed. Another source can serve a
 * tree that is not a directory at all (one commit of a bare clone, a snapshot
 * in memory) and gets the same file selection a plain exported directory gets.
 *
 * Contract:
 * - Every path a method takes is project-relative and `/`-separated; `''` (or
 *   `'.'`) is the root. No method takes an absolute path.
 * - `root` is used for path arithmetic only (`path.join(root, rel)`,
 *   `path.relative(root, abs)`). It may name a directory that does not exist.
 * - Reads, stats, existence checks and listings are synchronous: resolution
 *   reads files from deep inside synchronous code.
 * - A missing path is reported as fs reports it: `stat`/`lstat` return null,
 *   `exists` returns false, the rest throw an error whose `code` is `ENOENT`
 *   (or `ENOTDIR` when a folder on the way is a file).
 * - `describe()` returns a structured-cloneable descriptor that
 *   {@link createFileSource} turns back into the same source, which is how a
 *   resolver worker thread reads the same tree as the main thread.
 *
 * What only a real working tree on local disk has (git processes, `.git`
 * directory probes, realpath-based symlink containment) is the optional
 * {@link FileSource.worktree} capability: a source without it skips every one
 * of those probes, which is what a plain directory with no git around it gets.
 */

import * as fs from 'fs';
import * as path from 'path';
import { readBoundedSource, readBoundedSourceSync, readRegularFileSync, readSourceText, MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';

/** What a path names. `symlink` only ever comes from {@link FileSource.lstat} and {@link FileSource.readDir}. */
export type FileSourceEntryKind = 'file' | 'directory' | 'symlink' | 'other';

/** The part of a stat the index uses: `files.size` and `files.modified_at` are stored from it. */
export interface FileSourceStat {
  kind: FileSourceEntryKind;
  size: number;
  mtimeMs: number;
}

/** One entry of a directory listing. `kind` is the entry's own (a link is `symlink`, not its target's kind). */
export interface FileSourceDirent {
  name: string;
  kind: FileSourceEntryKind;
}

/** A file's stat, and its bytes when they are within the limit asked for (null = over it). */
export interface FileSourceBoundedRead {
  stat: FileSourceStat;
  bytes: Buffer | null;
}

/**
 * The serialisable form of a source, posted to a worker thread. It must survive
 * `structuredClone` (so it may carry a `SharedArrayBuffer`). `kind: 'disk'` is
 * built in; any other kind names, in `module`, an absolute path to a CommonJS
 * module whose `createFileSource(descriptor)` export rebuilds the source.
 */
export interface FileSourceDescriptor {
  kind: string;
  root: string;
  /** Absolute path of the module that rebuilds a non-disk source (`require(module).createFileSource(descriptor)`). */
  module?: string;
  /** Whatever the source needs to rebuild itself: plain data, typed arrays, `SharedArrayBuffer`s. */
  data?: unknown;
}

/**
 * A working tree on local disk. Present only on a source whose files ARE the
 * directory `dir`: the index path runs `git` there (`git ls-files`, `.git/info/exclude`,
 * `core.excludesFile`, embedded repositories, sparse checkout, `HEAD`) and checks
 * symlinks against it with `realpath`. A source without it gets none of that.
 */
export interface FileSourceWorktree {
  readonly dir: string;
}

export interface FileSource {
  /** The absolute path the project-relative paths are relative to. Path arithmetic only; it may not exist. */
  readonly root: string;
  /** The working-tree capability; see {@link FileSourceWorktree}. */
  readonly worktree?: FileSourceWorktree;

  /** The stat of what `rel` names, links followed. Null when nothing is there. */
  stat(rel: string): FileSourceStat | null;
  /** The stat of `rel` itself, a link not followed. Null when nothing is there. */
  lstat(rel: string): FileSourceStat | null;
  /** `fs.existsSync`: whether `rel` names anything, links followed. Never throws. */
  exists(rel: string): boolean;
  /** The bytes of the regular file `rel` (a link to one is one). Throws for anything else. */
  readFile(rel: string): Buffer;
  /**
   * The stat of the regular file `rel` and, when it is at most `maxBytes`
   * long, its bytes. Never holds more than `maxBytes + 1` bytes. Throws when
   * `rel` is missing or not a regular file.
   */
  readBounded(rel: string, maxBytes?: number): FileSourceBoundedRead;
  /** {@link readBounded}, without blocking the thread where the source can. */
  readBoundedAsync?(rel: string, maxBytes?: number): Promise<FileSourceBoundedRead>;
  /** The entries of the directory `rel`, in no particular order. Throws when it is not a readable directory. */
  readDir(rel: string): FileSourceDirent[];
  /**
   * An absolute path identifying what `rel` really is, links resolved: two
   * paths reaching the same directory give the same string. For cycle
   * detection and path arithmetic; it may lie outside `root` (a link out of
   * the tree on disk). Throws when `rel` does not exist.
   */
  realpath(rel: string): string;
  /** The descriptor {@link createFileSource} rebuilds this source from, in a worker thread. */
  describe(): FileSourceDescriptor;
}

/** `rel` as a path under `root`: `''` and `'.'` are the root itself. */
export function sourcePath(source: Pick<FileSource, 'root'>, rel: string): string {
  return rel === '' || rel === '.' ? source.root : path.resolve(source.root, rel);
}

/**
 * The project-relative, `/`-separated form of `abs` (a path under, or
 * computed from, `source.root`): `''` for the root itself. Callers that build
 * absolute paths from `root` (`path.join(root, dir, 'go.mod')`) come back to
 * the source's form through this.
 */
export function relativeToSource(source: Pick<FileSource, 'root'>, abs: string): string {
  return path.relative(source.root, abs).split(path.sep).join('/');
}

function kindOf(stats: fs.Stats | fs.Dirent): FileSourceEntryKind {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isFile()) return 'file';
  if (stats.isDirectory()) return 'directory';
  return 'other';
}

function toStat(stats: fs.Stats): FileSourceStat {
  return { kind: kindOf(stats), size: stats.size, mtimeMs: stats.mtimeMs };
}

/**
 * The project directory on disk: every method is the `fs` call the index path
 * made before the seam, on `path.join(root, rel)`.
 */
export class DiskFileSource implements FileSource {
  readonly root: string;
  readonly worktree: FileSourceWorktree;

  constructor(root: string) {
    this.root = root;
    this.worktree = { dir: root };
  }

  private abs(rel: string): string {
    return sourcePath(this, rel);
  }

  stat(rel: string): FileSourceStat | null {
    const stats = fs.statSync(this.abs(rel), { throwIfNoEntry: false });
    return stats ? toStat(stats) : null;
  }

  lstat(rel: string): FileSourceStat | null {
    const stats = fs.lstatSync(this.abs(rel), { throwIfNoEntry: false });
    return stats ? toStat(stats) : null;
  }

  exists(rel: string): boolean {
    return fs.existsSync(this.abs(rel));
  }

  readFile(rel: string): Buffer {
    return readRegularFileSync(this.abs(rel));
  }

  readBounded(rel: string, maxBytes = MAX_SOURCE_FILE_SIZE_BYTES): FileSourceBoundedRead {
    const { stats, bytes } = readBoundedSourceSync(this.abs(rel), maxBytes);
    return { stat: toStat(stats), bytes };
  }

  async readBoundedAsync(rel: string, maxBytes = MAX_SOURCE_FILE_SIZE_BYTES): Promise<FileSourceBoundedRead> {
    const { stats, bytes } = await readBoundedSource(this.abs(rel), maxBytes);
    return { stat: toStat(stats), bytes };
  }

  readDir(rel: string): FileSourceDirent[] {
    return fs.readdirSync(this.abs(rel), { withFileTypes: true }).map((entry) => ({ name: entry.name, kind: kindOf(entry) }));
  }

  realpath(rel: string): string {
    return fs.realpathSync(this.abs(rel));
  }

  describe(): FileSourceDescriptor {
    return { kind: 'disk', root: this.root };
  }
}

/** The source of `rootOrSource`: itself, or the directory it names on disk. */
export function toFileSource(rootOrSource: string | FileSource): FileSource {
  return typeof rootOrSource === 'string' ? new DiskFileSource(rootOrSource) : rootOrSource;
}

/**
 * The source a resolution context reads through: its own, or the directory on
 * disk at its project root for a context built without one.
 */
export function contextFileSource(context: { getProjectRoot(): string; getFileSource?(): FileSource }): FileSource {
  return context.getFileSource?.() ?? new DiskFileSource(context.getProjectRoot());
}

/** Whether `source` is the plain directory on disk, so code that may only run there (git, realpath containment) can. */
export function isDiskSource(source: FileSource): source is DiskFileSource {
  return source instanceof DiskFileSource;
}

/**
 * Rebuild a source from its {@link FileSource.describe} descriptor: in a
 * worker thread, the same tree the main thread reads. `disk` is built in;
 * another kind is rebuilt by its `module`'s `createFileSource` export.
 */
export function createFileSource(descriptor: FileSourceDescriptor): FileSource {
  if (descriptor.kind === 'disk') return new DiskFileSource(descriptor.root);
  if (!descriptor.module) {
    throw new Error(`Cannot rebuild a '${descriptor.kind}' file source: its descriptor names no module`);
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const factory = (require(descriptor.module) as { createFileSource?: (d: FileSourceDescriptor) => FileSource }).createFileSource;
  if (typeof factory !== 'function') {
    throw new Error(`Cannot rebuild a '${descriptor.kind}' file source: ${descriptor.module} exports no createFileSource`);
  }
  return factory(descriptor);
}

/**
 * `readSourceText` for a source: the text of the regular file `rel`, or null
 * for what extraction wouldn't take (not a regular file, or over the source
 * size limit). Throws what a failed read throws (a missing file included).
 */
export function readSourceTextFrom(source: FileSource, rel: string, encoding: BufferEncoding = 'utf-8'): string | null {
  // On disk, the one-open read it always was (a second lookup of the path is a quarter of the read).
  if (isDiskSource(source)) return readSourceText(sourcePath(source, rel), encoding);
  let read: FileSourceBoundedRead;
  try {
    read = source.readBounded(rel);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOTSUP') return null;
    throw err;
  }
  return read.bytes === null ? null : read.bytes.toString(encoding);
}

/** `readRegularFileSync(file, encoding)` for a source. */
export function readTextFrom(source: FileSource, rel: string, encoding: BufferEncoding = 'utf-8'): string {
  return source.readFile(rel).toString(encoding);
}

/*
 * The `…Via` helpers below serve code that computes absolute paths from the
 * project root (`path.join(root, dir, 'go.mod')`): with a source they read
 * `abs` through it, by its path relative to `source.root`; without one they
 * are the `fs` call such code always made.
 */

/** The regular file at `abs`: through `source` when given, else `readRegularFileSync`. */
export function readFileVia(source: FileSource | undefined, abs: string): Buffer {
  return source ? source.readFile(relativeToSource(source, abs)) : readRegularFileSync(abs);
}

/** `readFileVia` decoded. */
export function readTextVia(source: FileSource | undefined, abs: string, encoding: BufferEncoding = 'utf-8'): string {
  return readFileVia(source, abs).toString(encoding);
}

/** `fs.existsSync(abs)`, through `source` when given. */
export function existsVia(source: FileSource | undefined, abs: string): boolean {
  return source ? source.exists(relativeToSource(source, abs)) : fs.existsSync(abs);
}

/** `fs.statSync(abs, { throwIfNoEntry: false })`, through `source` when given. */
export function statVia(source: FileSource | undefined, abs: string): FileSourceStat | null {
  if (source) return source.stat(relativeToSource(source, abs));
  const stats = fs.statSync(abs, { throwIfNoEntry: false });
  return stats ? toStat(stats) : null;
}

/** The entries of the directory `abs`, through `source` when given. Throws when it can't be listed. */
export function readDirVia(source: FileSource | undefined, abs: string): FileSourceDirent[] {
  if (source) return source.readDir(relativeToSource(source, abs));
  return fs.readdirSync(abs, { withFileTypes: true }).map((entry) => ({ name: entry.name, kind: kindOf(entry) }));
}

/** `fs.realpathSync(abs)`, through `source` when given. */
export function realpathVia(source: FileSource | undefined, abs: string): string {
  return source ? source.realpath(relativeToSource(source, abs)) : fs.realpathSync(abs);
}

/** What a missing path throws, for sources that are not on disk. */
export function missingPathError(rel: string, syscall = 'open'): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOENT: no such file or directory, ${syscall} '${rel}'`), { code: 'ENOENT', syscall, path: rel });
}

/** What a name that is not a regular file throws when read, as `readRegularFileSync` throws it. */
export function notRegularFileError(rel: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOTSUP: not a regular file, open '${rel}'`), { code: 'ENOTSUP', syscall: 'open', path: rel });
}

/** What listing something that is not a directory throws. */
export function notDirectoryError(rel: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOTDIR: not a directory, scandir '${rel}'`), { code: 'ENOTDIR', syscall: 'scandir', path: rel });
}
