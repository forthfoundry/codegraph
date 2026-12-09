/**
 * The FileSource seam (src/file-source): a full index reads every file it
 * scans, parses and resolves through one source. Indexed through a source that
 * has no files on disk at all, a project must come out exactly as the same
 * files indexed from a directory: every node, edge, unresolved reference, file
 * row (size and modification time included) and stamp. A read that went around
 * the seam finds nothing at the source's root and the graphs differ.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { CodeGraph } from '../src';
import { DiskFileSource, createFileSource, type FileSource } from '../src/file-source';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { MemoryFileSource } = require('./fixtures/memory-file-source.cjs') as {
  MemoryFileSource: {
    fromFiles(
      root: string,
      files: Record<string, { content: string; size?: number; mtimeMs?: number }>,
      options?: { noDescriptor?: boolean; listing?: string[] },
    ): FileSource & { reads: number };
  };
};

const repo = path.resolve(__dirname, '..');
const dist = path.join(repo, 'dist');
const memorySourceModule = path.join(__dirname, 'fixtures', 'memory-file-source.cjs');

/**
 * A project in TypeScript (a workspace package, tsconfig `paths`, an Express
 * app detected from package.json), Python (a package, relative and absolute
 * imports) and Go (a module and an in-module package import), with the walk's
 * rules exercised: a root and a nested .gitignore, a codegraph.json `exclude`,
 * a built-in default-ignored folder and a file no language claims.
 */
const PROJECT: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'demo',
    private: true,
    workspaces: ['packages/*'],
    dependencies: { express: '^4.18.0' },
  }, null, 2),
  'tsconfig.json': JSON.stringify({
    compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } },
  }, null, 2),
  'codegraph.json': JSON.stringify({ exclude: ['vendor/**'] }, null, 2),
  '.gitignore': 'ignored/\n*.log\n',
  'src/.gitignore': 'generated.ts\n',
  'src/generated.ts': 'export function generatedOnly(): number { return 1; }\n',
  'src/util.ts': [
    'export function formatName(first: string, last: string): string {',
    '  return `${first} ${last}`;',
    '}',
    '',
    'export class BaseService {',
    '  describe(): string { return formatName("base", "service"); }',
    '}',
    '',
  ].join('\n'),
  'src/main.ts': [
    "import { formatName, BaseService } from '@app/util';",
    "import { sharedGreeting } from '@acme/shared';",
    '',
    'export class UserService extends BaseService {',
    '  greet(first: string, last: string): string {',
    '    return sharedGreeting(formatName(first, last));',
    '  }',
    '}',
    '',
    'export function run(): string {',
    '  const service = new UserService();',
    "  return service.greet('Ada', 'Lovelace') + service.describe();",
    '}',
    '',
  ].join('\n'),
  'src/server.ts': [
    "import express from 'express';",
    "import { run } from './main';",
    '',
    'const app = express();',
    "app.get('/users', (req, res) => { res.send(run()); });",
    'app.listen(3000);',
    '',
  ].join('\n'),
  'packages/shared/package.json': JSON.stringify({ name: '@acme/shared', main: 'src/index.ts' }, null, 2),
  'packages/shared/src/index.ts': [
    'export function sharedGreeting(name: string): string {',
    '  return `Hello, ${name}`;',
    '}',
    '',
  ].join('\n'),
  'py/app/__init__.py': 'from .models import User\n',
  'py/app/models.py': [
    'class User:',
    '    def __init__(self, name):',
    '        self.name = name',
    '',
    '    def display(self):',
    '        return self.name.title()',
    '',
  ].join('\n'),
  'py/app/service.py': [
    'from .models import User',
    '',
    '',
    'def make_user(name):',
    '    user = User(name)',
    '    return user.display()',
    '',
  ].join('\n'),
  'go.mod': 'module example.com/demo\n\ngo 1.21\n',
  'main.go': [
    'package main',
    '',
    'import "example.com/demo/pkg/greet"',
    '',
    'func main() {',
    '\tgreet.Hello("world")',
    '}',
    '',
  ].join('\n'),
  'pkg/greet/greet.go': [
    'package greet',
    '',
    'import "fmt"',
    '',
    '// Hello prints a greeting.',
    'func Hello(name string) {',
    '\tfmt.Println(format(name))',
    '}',
    '',
    'func format(name string) string { return "hello " + name }',
    '',
  ].join('\n'),
  'vendor/lib.ts': 'export function vendored(): void {}\n',
  'node_modules/left-pad/index.js': 'module.exports = function leftPad() {};\n',
  'ignored/secret.ts': 'export const hidden = 1;\n',
  'notes.txt': 'not source\n',
};

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Write `files` under `dir` and give each the same modification time, as a checkout would. */
function writeProject(dir: string, files: Record<string, string>): void {
  const mtime = new Date('2024-01-02T03:04:05.000Z');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    fs.utimesSync(abs, mtime, mtime);
  }
}

/** A memory source holding exactly what `dir` holds, with the sizes and mtimes it has on disk. */
function memorySourceOf(dir: string, files: Record<string, string>, root: string) {
  const entries: Record<string, { content: string; size: number; mtimeMs: number }> = {};
  for (const [rel, content] of Object.entries(files)) {
    const stat = fs.statSync(path.join(dir, rel));
    entries[rel] = { content, size: stat.size, mtimeMs: stat.mtimeMs };
  }
  return MemoryFileSource.fromFiles(root, entries);
}

/** A root that names nothing on disk. */
function nowhere(): string {
  const root = path.join(os.tmpdir(), `codegraph-file-source-nowhere-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  expect(fs.existsSync(root)).toBe(false);
  return root;
}

/** A JSON object's text with its keys sorted. */
function sortedJson(text: string): string {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  return JSON.stringify(Object.fromEntries(Object.entries(parsed).sort(([a], [b]) => a.localeCompare(b))));
}

/** Everything the index holds that does not depend on when it was built, by natural key, sorted. */
function dumpIndex(projectRoot: string): Record<string, string[]> {
  const db = new DatabaseSync(path.join(projectRoot, '.codegraph', 'codegraph.db'), { readOnly: true });
  try {
    const rows = (sql: string): string[] => (db.prepare(sql).all() as unknown[]).map((r) => JSON.stringify(r)).sort();
    return {
      nodes: rows(`SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column,
                          docstring, signature, visibility, is_exported, is_async, is_static, is_abstract, decorators,
                          type_parameters, return_type FROM nodes`),
      edges: rows('SELECT source, target, kind, metadata, line, col, provenance FROM edges'),
      refs: rows(`SELECT from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language, status, name_tail
                  FROM unresolved_refs`),
      files: rows('SELECT path, content_hash, language, size, modified_at, node_count, errors, generated FROM files'),
      // The module-config snapshot is a JSON object whose keys come in the order
      // resolution first read each config, which follows the order directories
      // list their entries in: compared as the object it is.
      metadata: (db.prepare('SELECT key, value FROM project_metadata').all() as Array<{ key: string; value: string }>)
        .map(({ key, value }) => JSON.stringify({ key, value: key === 'module_config_snapshot' ? sortedJson(value) : value }))
        .sort(),
    };
  } finally {
    db.close();
  }
}

async function indexWith(projectRoot: string, fileSource?: FileSource): Promise<Record<string, string[]>> {
  const cg = await CodeGraph.init(projectRoot, { index: true, fileSource });
  cg.close();
  return dumpIndex(projectRoot);
}

describe('FileSource', () => {
  it('exports the contract version and the default read bound', async () => {
    const api = await import('../src');
    expect(api.FILE_SOURCE_VERSION).toBe(1);
    expect(api.MAX_SOURCE_FILE_SIZE_BYTES).toBe(4 * 1024 * 1024);
  });

  it('DiskFileSource answers as fs does, by project-relative path', () => {
    const dir = tempDir('codegraph-disk-source-');
    writeProject(dir, { 'a/b.ts': 'export const b = 1;\n' });
    const source = new DiskFileSource(dir);
    expect(source.stat('a/b.ts')).toMatchObject({ kind: 'file', size: 20, mtimeMs: fs.statSync(path.join(dir, 'a/b.ts')).mtimeMs });
    expect(source.stat('a')?.kind).toBe('directory');
    expect(source.stat('missing')).toBeNull();
    expect(source.exists('')).toBe(true);
    expect(source.readDir('').map((e) => e.name)).toEqual(['a']);
    expect(source.readFile('a/b.ts').toString()).toBe('export const b = 1;\n');
    expect(source.readBounded('a/b.ts', 5)).toMatchObject({ bytes: null, stat: { size: 20 } });
    expect(() => source.readFile('a')).toThrow();
    expect(source.realpath('a')).toBe(fs.realpathSync(path.join(dir, 'a')));
    // Rebuilt through its descriptor as any source is, from the module that defines it.
    const descriptor = source.describe();
    expect(descriptor.export).toBe('createDiskFileSource');
    const rebuilt = createFileSource(structuredClone(descriptor));
    expect(rebuilt.root).toBe(dir);
    expect(rebuilt.worktree?.dir).toBe(dir);
    expect(source.worktree?.dir).toBe(dir);
  });

  it('a memory source rebuilds from its descriptor, sharing its bytes', () => {
    const source = MemoryFileSource.fromFiles(nowhere(), { 'x/y.py': { content: 'print(1)\n' } });
    const descriptor = structuredClone(source.describe!()!);
    expect(descriptor.module).toBe(memorySourceModule);
    const rebuilt = createFileSource(descriptor);
    expect(rebuilt.readFile('x/y.py').toString()).toBe('print(1)\n');
    expect(rebuilt.readDir('x')).toEqual([{ name: 'y.py', kind: 'file' }]);
    expect(rebuilt.worktree).toBeUndefined();
  });

  it('indexes a project with no files on disk exactly as the same files on disk', async () => {
    const diskRoot = tempDir('codegraph-file-source-disk-');
    writeProject(diskRoot, PROJECT);
    const fromDisk = await indexWith(diskRoot);

    const sourceRoot = nowhere();
    const source = memorySourceOf(diskRoot, PROJECT, sourceRoot);
    const indexRoot = tempDir('codegraph-file-source-memory-');
    const fromMemory = await indexWith(indexRoot, source);
    expect(fs.existsSync(sourceRoot)).toBe(false);
    expect(source.reads).toBeGreaterThan(0);

    // What the project holds, so an empty pair of graphs can't pass.
    const files = fromDisk.files.map((row) => (JSON.parse(row) as { path: string }).path).sort();
    for (const f of ['src/main.ts', 'packages/shared/src/index.ts', 'py/app/service.py', 'main.go', 'pkg/greet/greet.go']) {
      expect(files).toContain(f);
    }
    for (const f of ['vendor/lib.ts', 'ignored/secret.ts', 'src/generated.ts', 'node_modules/left-pad/index.js', 'notes.txt']) {
      expect(files).not.toContain(f);
    }
    const edges = fromDisk.edges.join('\n');
    // Through tsconfig `paths`, the workspace package and the Go module.
    expect(fromDisk.nodes.some((n) => n.includes('"name":"sharedGreeting"'))).toBe(true);
    expect(edges.length).toBeGreaterThan(0);
    expect(fromDisk.nodes.some((n) => n.includes('"kind":"route"'))).toBe(true);

    expect(fromMemory.files).toEqual(fromDisk.files);
    expect(fromMemory.nodes).toEqual(fromDisk.nodes);
    expect(fromMemory.edges).toEqual(fromDisk.edges);
    expect(fromMemory.refs).toEqual(fromDisk.refs);
    expect(fromMemory.metadata.filter((r) => !/"key":"index_/.test(r)))
      .toEqual(fromDisk.metadata.filter((r) => !/"key":"index_/.test(r)));
  });

  it('indexes from a list the source gives exactly as a git checkout of the same files', async () => {
    // On disk, a committed git repository: the scan takes `git ls-files`. The
    // memory source lists the same tracked files itself, and everything after
    // the listing (default ignores, .gitignore, exclude, include) is shared.
    const diskRoot = tempDir('codegraph-file-source-git-');
    writeProject(diskRoot, PROJECT);
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: diskRoot, encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    expect(git('add', '-A').status).toBe(0);
    expect(git('commit', '-q', '-m', 'fixture').status).toBe(0);
    const tracked = git('ls-files', '-z').stdout.split('\0').filter(Boolean);
    // A tracked file under an ignored folder (committed before the rule): git lists it, the scope drops it.
    expect(tracked).toContain('vendor/lib.ts');
    for (const f of tracked) fs.utimesSync(path.join(diskRoot, f), new Date('2024-01-02T03:04:05.000Z'), new Date('2024-01-02T03:04:05.000Z'));
    const fromDisk = await indexWith(diskRoot);

    const trackedFiles = Object.fromEntries(Object.entries(PROJECT).filter(([rel]) => tracked.includes(rel)));
    const entries: Record<string, { content: string; size: number; mtimeMs: number }> = {};
    for (const [rel, content] of Object.entries(trackedFiles)) {
      const stat = fs.statSync(path.join(diskRoot, rel));
      entries[rel] = { content, size: stat.size, mtimeMs: stat.mtimeMs };
    }
    const source = MemoryFileSource.fromFiles(nowhere(), entries, { listing: tracked });
    const fromMemory = await indexWith(tempDir('codegraph-file-source-listed-'), source);

    expect(fromDisk.files.some((r) => r.includes('"path":"src/main.ts"'))).toBe(true);
    expect(fromDisk.files.some((r) => r.includes('vendor/lib.ts'))).toBe(false);
    expect(fromMemory.files).toEqual(fromDisk.files);
    expect(fromMemory.nodes).toEqual(fromDisk.nodes);
    expect(fromMemory.edges).toEqual(fromDisk.edges);
    expect(fromMemory.refs).toEqual(fromDisk.refs);
  });

  it('refuses the operations that read the directory on disk', async () => {
    const source = MemoryFileSource.fromFiles(nowhere(), { 'a.ts': { content: 'export const a = 1;\n' } });
    const cg = await CodeGraph.init(tempDir('codegraph-file-source-refuse-'), { index: true, fileSource: source });
    try {
      await expect(cg.sync()).rejects.toThrow(/indexAll/);
      expect(() => cg.watch()).toThrow(/indexAll/);
      await expect(cg.indexFiles(['a.ts'])).rejects.toThrow(/indexAll/);
    } finally {
      cg.close();
    }
  });
});

/**
 * The same, built: parse workers and the resolver pool run, and each resolver
 * worker rebuilds the memory source from its descriptor (the shared buffer and
 * the module that reads it). Run in a process of its own against `dist/`, as
 * the pool needs its compiled worker.
 */
describe.runIf(fs.existsSync(path.join(dist, 'resolution', 'resolver-worker.js')))('FileSource in the resolver pool', () => {
  let script: string;
  beforeAll(() => {
    script = `
      const path = require('path');
      const { CodeGraph } = require(${JSON.stringify(path.join(dist, 'index.js'))});
      const { MemoryFileSource } = require(${JSON.stringify(memorySourceModule)});
      const [projectRoot, specPath] = process.argv.slice(1);
      (async () => {
        let fileSource;
        if (specPath) {
          const spec = JSON.parse(require('fs').readFileSync(specPath, 'utf8'));
          fileSource = MemoryFileSource.fromFiles(spec.root, spec.files, { noDescriptor: spec.noDescriptor });
        }
        const cg = await CodeGraph.init(projectRoot, { index: true, fileSource });
        cg.close();
      })().catch((err) => { console.error(err); process.exit(1); });
    `;
  });

  function indexInChild(projectRoot: string, specPath?: string): string {
    const result = spawnSync(process.execPath, ['-e', script, projectRoot, ...(specPath ? [specPath] : [])], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CODEGRAPH_NO_DAEMON: '1',
        DO_NOT_TRACK: '1',
        CODEGRAPH_TELEMETRY: '0',
        CODEGRAPH_PARALLEL_RESOLVE_MIN: '0',
        CODEGRAPH_RESOLVE_WORKERS: '2',
        CODEGRAPH_SYNTH_TIMINGS: '1',
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stderr;
  }

  it('resolves on worker threads through the rebuilt source', () => {
    // Enough files and calls for the pool to take batches.
    const files: Record<string, string> = { ...PROJECT };
    for (let f = 0; f < 8; f++) {
      const lines = [`import { formatName } from '@app/util';`];
      for (let g = 0; g < 8; g++) if (g !== f) lines.push(`import { helper${g} } from './helper${g}';`);
      lines.push(`export function helper${f}(): string {`);
      for (let g = 0; g < 8; g++) if (g !== f) lines.push(`  helper${g}();`);
      lines.push(`  return formatName('a', 'b');`, '}', '');
      files[`src/helper${f}.ts`] = lines.join('\n');
    }
    const diskRoot = tempDir('codegraph-file-source-pool-disk-');
    writeProject(diskRoot, files);
    indexInChild(diskRoot);
    const fromDisk = dumpIndex(diskRoot);

    const entries: Record<string, { content: string; size: number; mtimeMs: number }> = {};
    for (const [rel, content] of Object.entries(files)) {
      const stat = fs.statSync(path.join(diskRoot, rel));
      entries[rel] = { content, size: stat.size, mtimeMs: stat.mtimeMs };
    }
    const specDir = tempDir('codegraph-file-source-pool-spec-');
    const specPath = path.join(specDir, 'spec.json');
    const sourceRoot = nowhere();
    fs.writeFileSync(specPath, JSON.stringify({ root: sourceRoot, files: entries }));
    const indexRoot = tempDir('codegraph-file-source-pool-memory-');
    const log = indexInChild(indexRoot, specPath);
    expect(log).toMatch(/\[pool-timing\] pool size=2/);
    expect(log).toMatch(/\[pool-timing\] worker open/);
    expect(fs.existsSync(sourceRoot)).toBe(false);
    const fromMemory = dumpIndex(indexRoot);

    expect(fromDisk.edges.length).toBeGreaterThan(50);
    expect(fromMemory.files).toEqual(fromDisk.files);
    expect(fromMemory.nodes).toEqual(fromDisk.nodes);
    expect(fromMemory.edges).toEqual(fromDisk.edges);
    expect(fromMemory.refs).toEqual(fromDisk.refs);

    // A source with no descriptor can't be rebuilt in a worker: it resolves on
    // the main thread alone, to the same graph.
    const plainSpec = path.join(specDir, 'plain.json');
    fs.writeFileSync(plainSpec, JSON.stringify({ root: sourceRoot, files: entries, noDescriptor: true }));
    const plainRoot = tempDir('codegraph-file-source-pool-plain-');
    const plainLog = indexInChild(plainRoot, plainSpec);
    expect(plainLog).not.toMatch(/\[pool-timing\] worker open/);
    const fromPlain = dumpIndex(plainRoot);
    expect(fromPlain.files).toEqual(fromDisk.files);
    expect(fromPlain.nodes).toEqual(fromDisk.nodes);
    expect(fromPlain.edges).toEqual(fromDisk.edges);
    expect(fromPlain.refs).toEqual(fromDisk.refs);
  }, 180_000);
});
