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
 * - `describe()`, when a source has it, returns a structured-cloneable
 *   descriptor that {@link createFileSource} turns back into the same source,
 *   which is how a resolver worker thread reads the same tree.
 * - `listFiles()`, when a source has it, lists the files to index instead of
 *   the engine walking the tree.
 *
 * What only a real working tree on local disk has (git processes, `.git`
 * directory probes, realpath-based symlink containment) is the optional
 * {@link FileSource.worktree} capability. The engine never asks which class a
 * source is: it asks for the capabilities it needs.
 */

import * as fs from 'fs';
import * as path from 'path';
import { readBoundedSource, readBoundedSourceSync, readRegularFileSync, readSourceText, MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';

/**
 * The version of the {@link FileSource} contract this engine reads through.
 * Bumped when the contract changes incompatibly (a method added as required,
 * a return or error shape changed), so a host can tell which contract it
 * implements against without probing for functions.
 */
export const FILE_SOURCE_VERSION = 1;

/**
 * The default `maxBytes` of {@link FileSource.readBounded} and
 * `readBoundedAsync` (4 MiB): the largest file the engine parses or reads
 * during resolution. A source implements its default with this rather than
 * its own number.
 */
export { MAX_SOURCE_FILE_SIZE_BYTES };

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
 * How a worker thread rebuilds a source: it `require`s `module` (an absolute
 * path, or a specifier the worker can resolve) and calls its `export` (default
 * `createFileSource`) with `options`, which must survive `structuredClone`
 * (plain data, typed arrays, `SharedArrayBuffer`s). The factory returns the
 * source, or a promise is NOT accepted: it is called synchronously.
 */
export interface FileSourceDescriptor {
  module: string;
  export?: string;
  options?: unknown;
}

/**
 * The files a source lists itself, instead of being walked (see
 * {@link FileSource.listFiles}). Every path is project-relative and
 * `/`-separated. What the engine does with the listing is the same for every
 * source: the built-in default ignores, the root `.gitignore`, `codegraph.json`
 * `exclude`/`include` and the source-file filter all apply after it.
 */
export interface FileSourceListing {
  /** Every file the source holds that may be indexed: for a git tree, its tracked (and untracked, not ignored) files. */
  files: Iterable<string>;
  /**
   * Roots of nested repositories, trailing-slashed (`vendor/lib/`): paths
   * under one are judged by that root's own `.gitignore`, not the project's.
   */
  embeddedRoots?: Iterable<string>;
  /** Folders the source itself reports as ignored, trailing-slashed: everything under them is out of scope. */
  ignoredDirectories?: Iterable<string>;
  /**
   * What the source reports as ignored, folders with a trailing slash and
   * files without, and whether `files` holds everything a manifest walk would
   * read. Given both, the index records where the package manifests are so a
   * later sync can skip the walk (git working trees only today).
   */
  ignoredEntries?: readonly string[];
  complete?: boolean;
}

/**
 * A working tree on local disk. Present only on a source whose files ARE the
 * directory `dir`: the engine may then read `path.join(dir, rel)` with `fs`
 * directly, runs `git` there (status, `HEAD`, sparse checkout) and checks
 * symlinks against it with `realpath`. A source without it gets none of that,
 * which is what a directory with no git around it gets.
 */
export interface FileSourceWorktree {
  readonly dir: string;
}

/**
 * Where a full index reads the project's files.
 *
 * Paths: every method takes a project-relative, `/`-separated path; `''` (or
 * `'.'`) is the root. A path that leaves the root (`../x`) names nothing for a
 * source that is not on disk. No method takes an absolute path.
 *
 * What a method does with each kind of path:
 *
 * | path is…          | stat / lstat        | exists | readFile / readBounded(Async) | readDir        | realpath |
 * |-------------------|---------------------|--------|-------------------------------|----------------|----------|
 * | missing           | null                | false  | throws, `code: 'ENOENT'`      | throws ENOENT  | throws ENOENT |
 * | a regular file    | `kind: 'file'`      | true   | its bytes                     | throws ENOTDIR | a path   |
 * | a directory       | `kind: 'directory'` | true   | throws, `code: 'ENOTSUP'`     | its entries    | a path   |
 * | a symlink         | stat: the target's; lstat: `'symlink'` | target exists | the target's | the target's | the target's |
 *
 * (`ENOTDIR` instead of `ENOENT` when a folder on the way is a file, as on disk.)
 *
 * Stored in the graph: `files.size` and `files.modified_at` come from the
 * stat (`size`, `mtimeMs`) a file is read with, and the module-config
 * snapshot records `mtimeMs` and `size` of the build configs it read. The
 * same bytes, size and mtime give the same index from any source.
 *
 * Sync and async: resolution reads deep inside synchronous code, so every
 * read has a synchronous form. The extraction batch reader reads with
 * `readBoundedAsync`, which a source may implement natively and its sync
 * reads through a slower bridge.
 */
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
   * long (default: the source-file limit, 4 MB), its bytes. Throws when `rel`
   * is missing or not a regular file.
   */
  readBounded(rel: string, maxBytes?: number): FileSourceBoundedRead;
  /** {@link readBounded}, asynchronously: what the extraction batch reader uses. */
  readBoundedAsync(rel: string, maxBytes?: number): Promise<FileSourceBoundedRead>;
  /**
   * Optional: the text of the regular file `rel` decoded with `encoding`, or
   * null when it is not a regular file or is over `maxBytes`. Throws when
   * nothing is there. Without it the engine uses `readBounded`.
   */
  readText?(rel: string, encoding: BufferEncoding, maxBytes: number): string | null;
  /** The entries of the directory `rel`, in no particular order. Throws when it is not a readable directory. */
  readDir(rel: string): FileSourceDirent[];
  /**
   * An absolute path identifying what `rel` really is, links resolved: two
   * paths reaching the same directory give the same string. For cycle
   * detection and path arithmetic; it may lie outside `root` (a link out of
   * the tree on disk). Throws when `rel` does not exist.
   */
  realpath(rel: string): string;
  /**
   * Optional: the files the source lists itself. Null (or no method) means
   * "walk me": the engine walks `readDir` with the default ignores and every
   * `.gitignore` it meets. A throw is taken as null.
   */
  listFiles?(): FileSourceListing | null;
  /**
   * Optional: how a worker thread rebuilds this source. A source with no
   * descriptor is resolved on the main thread alone: the same graph, slower.
   */
  describe?(): FileSourceDescriptor | null;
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

  /** The one-open read the engine always made: a second lookup of the path is a quarter of the read. */
  readText(rel: string, encoding: BufferEncoding, maxBytes: number): string | null {
    return maxBytes === MAX_SOURCE_FILE_SIZE_BYTES ? readSourceText(this.abs(rel), encoding) : readTextBounded(this, rel, encoding, maxBytes);
  }

  /** What `git ls-files` lists in this working tree (embedded repositories and submodules included); null when it is no git checkout. */
  listFiles(): FileSourceListing | null {
    if (!worktreeLister) throw new Error('The working-tree listing is not loaded');
    return worktreeLister(this.root);
  }

  describe(): FileSourceDescriptor {
    return { module: __filename, export: 'createDiskFileSource', options: { root: this.root } };
  }
}

/** What a worker calls to rebuild a {@link DiskFileSource} from its descriptor. */
export function createDiskFileSource(options: { root: string }): FileSource {
  return new DiskFileSource(options.root);
}

/**
 * The git listing of a working tree, which lives with the scanner in
 * src/extraction (it shares the scanner's ignore machinery). Registered by
 * that module when it loads, so this module stays light for the read path.
 */
let worktreeLister: ((dir: string) => FileSourceListing | null) | null = null;

/** @internal Called once by src/extraction. */
export function registerWorktreeLister(lister: (dir: string) => FileSourceListing | null): void {
  worktreeLister = lister;
}

function readTextBounded(source: FileSource, rel: string, encoding: BufferEncoding, maxBytes: number): string | null {
  let read: FileSourceBoundedRead;
  try {
    read = source.readBounded(rel, maxBytes);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOTSUP') return null;
    throw err;
  }
  return read.bytes === null ? null : read.bytes.toString(encoding);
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

/**
 * Rebuild a source from its {@link FileSource.describe} descriptor: in a
 * worker thread, the same tree the main thread reads. The descriptor's module
 * is `require`d and its factory called with the options.
 */
export function createFileSource(descriptor: FileSourceDescriptor): FileSource {
  const exportName = descriptor.export ?? 'createFileSource';
  // This module's own factories (the disk source) need no require: under a
  // TypeScript test runner `__filename` names a .ts file.
  const mod: Record<string, unknown> = path.resolve(descriptor.module) === __filename
    ? { createDiskFileSource }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    : (require(descriptor.module) as Record<string, unknown>);
  const factory = mod[exportName];
  if (typeof factory !== 'function') {
    throw new Error(`Cannot rebuild a file source: ${descriptor.module} exports no function '${exportName}'`);
  }
  return (factory as (options: unknown) => FileSource)(descriptor.options);
}

/**
 * `readSourceText` for a source: the text of the regular file `rel`, or null
 * for what extraction wouldn't take (not a regular file, or over the source
 * size limit). Throws what a failed read throws (a missing file included).
 */
export function readSourceTextFrom(source: FileSource, rel: string, encoding: BufferEncoding = 'utf-8'): string | null {
  return source.readText
    ? source.readText(rel, encoding, MAX_SOURCE_FILE_SIZE_BYTES)
    : readTextBounded(source, rel, encoding, MAX_SOURCE_FILE_SIZE_BYTES);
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
