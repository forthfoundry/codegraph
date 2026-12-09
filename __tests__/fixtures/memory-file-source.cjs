'use strict';
/**
 * An in-memory FileSource (src/file-source) for tests: a project held in one
 * SharedArrayBuffer, with no files on disk anywhere. Plain CommonJS so that a
 * resolver worker thread can `require` it from the descriptor's `module` and
 * rebuild the very same source from the shared bytes (`createFileSource`).
 *
 *   const { MemoryFileSource } = require('./fixtures/memory-file-source.cjs');
 *   const source = MemoryFileSource.fromFiles('/nowhere/project', {
 *     'src/a.ts': { content: 'export const a = 1;\n', size: 21, mtimeMs: 1700000000000 },
 *   });
 *
 * `size` and `mtimeMs` default to the content's length and 0: give them the
 * values the same files have on disk to compare `files` rows.
 */
const path = require('path');

function errno(code, message, rel, syscall) {
  return Object.assign(new Error(`${code}: ${message}, ${syscall} '${rel}'`), { code, syscall, path: rel });
}

class MemoryFileSource {
  /**
   * @param {string} root
   * @param {SharedArrayBuffer} buffer every file's bytes, back to back
   * @param {Record<string, { offset: number, length: number, size: number, mtimeMs: number }>} index
   */
  constructor(root, buffer, index, options = {}) {
    this.root = root;
    this.options = options;
    // Without a descriptor the engine cannot rebuild the source in a worker.
    if (options.noDescriptor) this.describe = undefined;
    // A source that lists its own files, as a tree read from git objects would.
    if (options.listing) this.listFiles = () => ({ files: options.listing });
    this.buffer = buffer;
    this.index = index;
    this.bytes = new Uint8Array(buffer);
    // Every folder above a file, '' (the root) included.
    this.dirs = new Map([['', new Map()]]);
    for (const file of Object.keys(index)) {
      const parts = file.split('/');
      let dir = '';
      for (let i = 0; i < parts.length; i++) {
        const name = parts[i];
        const child = dir ? `${dir}/${name}` : name;
        const last = i === parts.length - 1;
        this.dirs.get(dir).set(name, last ? 'file' : 'directory');
        if (!last && !this.dirs.has(child)) this.dirs.set(child, new Map());
        dir = child;
      }
    }
    this.reads = 0;
  }

  /** @param {Record<string, string | { content: string | Buffer, size?: number, mtimeMs?: number }>} files */
  static fromFiles(root, files, options = {}) {
    const entries = Object.entries(files).map(([rel, spec]) => {
      const content = typeof spec === 'string' || Buffer.isBuffer(spec) ? spec : spec.content;
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      const meta = typeof spec === 'object' && !Buffer.isBuffer(spec) ? spec : {};
      return { rel, bytes, size: meta.size ?? bytes.length, mtimeMs: meta.mtimeMs ?? 0 };
    });
    const total = entries.reduce((n, e) => n + e.bytes.length, 0);
    const buffer = new SharedArrayBuffer(Math.max(1, total));
    const view = new Uint8Array(buffer);
    const index = {};
    let offset = 0;
    for (const e of entries) {
      view.set(e.bytes, offset);
      index[e.rel] = { offset, length: e.bytes.length, size: e.size, mtimeMs: e.mtimeMs };
      offset += e.bytes.length;
    }
    return new MemoryFileSource(root, buffer, index, options);
  }

  /** The project-relative key of `rel`, or null for a path outside the tree. */
  key(rel) {
    if (path.isAbsolute(rel)) return null;
    const norm = path.posix.normalize(String(rel).replace(/\\/g, '/'));
    if (norm === '.' || norm === '' || norm === './') return '';
    if (norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return null;
    return norm.replace(/\/+$/, '');
  }

  kindOf(key) {
    if (key === null) return null;
    if (this.dirs.has(key)) return 'directory';
    return Object.prototype.hasOwnProperty.call(this.index, key) ? 'file' : null;
  }

  stat(rel) {
    const key = this.key(rel);
    const kind = this.kindOf(key);
    if (kind === null) return null;
    if (kind === 'directory') return { kind, size: 0, mtimeMs: 0 };
    const entry = this.index[key];
    return { kind, size: entry.size, mtimeMs: entry.mtimeMs };
  }

  lstat(rel) {
    return this.stat(rel);
  }

  exists(rel) {
    return this.kindOf(this.key(rel)) !== null;
  }

  readFile(rel) {
    const key = this.key(rel);
    const kind = this.kindOf(key);
    if (kind === null) throw errno('ENOENT', 'no such file or directory', rel, 'open');
    if (kind !== 'file') throw errno('ENOTSUP', 'not a regular file', rel, 'open');
    const entry = this.index[key];
    this.reads++;
    // A copy: the caller owns what it is given, and the shared bytes stay as they are.
    return Buffer.from(this.bytes.slice(entry.offset, entry.offset + entry.length));
  }

  readBounded(rel, maxBytes = 4 * 1024 * 1024) {
    const stat = this.stat(rel);
    if (stat === null) throw errno('ENOENT', 'no such file or directory', rel, 'open');
    if (stat.kind !== 'file') throw errno('ENOTSUP', 'not a regular file', rel, 'open');
    if (stat.size > maxBytes) return { stat, bytes: null };
    return { stat, bytes: this.readFile(rel) };
  }

  async readBoundedAsync(rel, maxBytes) {
    return this.readBounded(rel, maxBytes);
  }

  readDir(rel) {
    const key = this.key(rel);
    const kind = this.kindOf(key);
    if (kind === null) throw errno('ENOENT', 'no such file or directory', rel, 'scandir');
    if (kind !== 'directory') throw errno('ENOTDIR', 'not a directory', rel, 'scandir');
    return [...this.dirs.get(key)].map(([name, entryKind]) => ({ name, kind: entryKind }));
  }

  realpath(rel) {
    const key = this.key(rel);
    if (this.kindOf(key) === null) throw errno('ENOENT', 'no such file or directory', rel, 'realpath');
    return key === '' ? this.root : path.join(this.root, key);
  }

  describe() {
    return { module: __filename, export: 'createFileSource', options: { root: this.root, buffer: this.buffer, index: this.index } };
  }
}

/** What a resolver worker calls to rebuild the source from `describe()`. */
function createFileSource(options) {
  return new MemoryFileSource(options.root, options.buffer, options.index);
}

module.exports = { MemoryFileSource, createFileSource };
