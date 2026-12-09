/**
 * `CODEGRAPH_DIR` can point anywhere: a plain name (unchanged), a relative path
 * with separators (against the project root), or an absolute path (used as is,
 * for one project root). Covers each form, each refused value, scan and watch
 * skipping an in-root data dir by path, root discovery with an absolute value,
 * removal safety, and `init → index → status → query → uninit` through the CLI
 * with the index outside the project.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  getCodeGraphDir,
  codeGraphDirName,
  isCodeGraphDataDir,
  isInitialized,
  isDataDirExternal,
  findNearestCodeGraphRoot,
  findIndexedSubprojectRoots,
  resolveServerRoot,
  removeDirectory,
  createDirectory,
  makeGitignoreLocalOnly,
} from '../src/directory';
import { getDatabasePath } from '../src/db';
import CodeGraph from '../src/index';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

const saved = process.env.CODEGRAPH_DIR;
let base: string;
let project: string;

function real(p: string): string {
  return fs.realpathSync(p);
}

beforeEach(() => {
  base = real(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-anywhere-')));
  project = path.join(base, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'a.ts'), 'export function alphaThing() { return 1; }\n');
  delete process.env.CODEGRAPH_DIR;
});

afterEach(() => {
  if (saved === undefined) delete process.env.CODEGRAPH_DIR;
  else process.env.CODEGRAPH_DIR = saved;
  fs.rmSync(base, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function listTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      out.push(rel);
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

describe('CODEGRAPH_DIR forms', () => {
  it('unset: .codegraph in the root', () => {
    expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph'));
    expect(isDataDirExternal(project)).toBe(false);
  });

  it('a plain name: one segment in the root, as before', () => {
    process.env.CODEGRAPH_DIR = '.codegraph-win';
    expect(codeGraphDirName()).toBe('.codegraph-win');
    expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph-win'));
  });

  it('a relative path with separators resolves against the project root', () => {
    process.env.CODEGRAPH_DIR = 'tools/cg';
    expect(getCodeGraphDir(project)).toBe(path.join(project, 'tools', 'cg'));
    expect(isDataDirExternal(project)).toBe(false);
  });

  it('a relative path with .. leaves the root', () => {
    process.env.CODEGRAPH_DIR = '../cg-data';
    expect(getCodeGraphDir(project)).toBe(path.join(base, 'cg-data'));
    expect(isDataDirExternal(project)).toBe(true);
  });

  it('an absolute path is used as is', () => {
    const abs = path.join(base, 'elsewhere', 'idx');
    process.env.CODEGRAPH_DIR = abs;
    expect(getCodeGraphDir(project)).toBe(abs);
    expect(getDatabasePath(project)).toBe(path.join(abs, 'codegraph.db'));
    expect(isDataDirExternal(project)).toBe(true);
  });

  it('an absolute path inside the project is in the root', () => {
    process.env.CODEGRAPH_DIR = path.join(project, 'deep', 'cg');
    expect(isDataDirExternal(project)).toBe(false);
  });

  describe('refused values keep .codegraph and warn once', () => {
    const cases: Array<[string, () => string]> = [
      ['the project root itself (.)', () => '.'],
      ['the project root by ./', () => './'],
      ['the project root absolute', () => project],
      ['the project root by ../project', () => '../project'],
      ['a parent of the project root', () => '..'],
      ['a parent of the project root, absolute', () => base],
      ['the filesystem root', () => path.parse(project).root],
      ['the home directory', () => os.homedir()],
      ['a parent of the home directory', () => path.dirname(os.homedir())],
    ];
    it.each(cases)('%s', (_label, value) => {
      process.env.CODEGRAPH_DIR = value();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph'));
      expect(isDataDirExternal(project)).toBe(false);
      expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it('a plain name with .. in it or a backslash (POSIX)', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (const bad of ['a..b', ...(process.platform === 'win32' ? [] : ['a\\b'])]) {
        process.env.CODEGRAPH_DIR = bad;
        expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph'));
      }
    });

    it('empty or blank is the same as unset', () => {
      for (const blank of ['', '   ']) {
        process.env.CODEGRAPH_DIR = blank;
        expect(getCodeGraphDir(project)).toBe(path.join(project, '.codegraph'));
      }
    });
  });
});

describe('scan and watch skip a data dir inside the root, by path', () => {
  it('isCodeGraphDataDir matches the resolved path, not the name', () => {
    process.env.CODEGRAPH_DIR = 'tools/cg';
    const dir = getCodeGraphDir(project);
    expect(isCodeGraphDataDir('cg', dir, project)).toBe(true);
    // Another directory called `cg` is just a directory.
    expect(isCodeGraphDataDir('cg', path.join(project, 'src', 'cg'), project)).toBe(false);
    expect(isCodeGraphDataDir('cg')).toBe(false);
  });

  it('the indexer skips tools/cg but still indexes another cg/', async () => {
    process.env.CODEGRAPH_DIR = 'tools/cg';
    fs.mkdirSync(path.join(project, 'src', 'cg'), { recursive: true });
    fs.writeFileSync(path.join(project, 'src', 'cg', 'real.ts'), 'export function realInCg() {}\n');
    const cg = await CodeGraph.init(project, { index: true });
    try {
      // A source file planted inside the data dir must not be indexed.
      // Without its own .gitignore the directory is only skipped if the scanner skips it.
      fs.rmSync(path.join(getCodeGraphDir(project), '.gitignore'), { force: true });
      fs.writeFileSync(path.join(getCodeGraphDir(project), 'decoy.ts'), 'export function decoyLeak() {}\n');
      await cg.indexAll();
      expect(cg.searchNodes('realInCg').length).toBeGreaterThan(0);
      expect(cg.searchNodes('decoyLeak')).toEqual([]);
      const files = cg.getFiles?.().map((f: { path: string }) => f.path) ?? [];
      expect(files.some((f: string) => f.startsWith('tools/cg'))).toBe(false);
    } finally {
      cg.close();
    }
  });

  it('the indexer skips it in a git repository too', async () => {
    spawnSync('git', ['init', '-q'], { cwd: project });
    process.env.CODEGRAPH_DIR = 'tools/cg';
    const cg = await CodeGraph.init(project, { index: true });
    try {
      fs.rmSync(path.join(getCodeGraphDir(project), '.gitignore'), { force: true });
      fs.writeFileSync(path.join(getCodeGraphDir(project), 'decoy2.ts'), 'export function decoyGit() {}\n');
      await cg.indexAll();
      expect(cg.searchNodes('alphaThing').length).toBeGreaterThan(0);
      expect(cg.searchNodes('decoyGit')).toEqual([]);
    } finally {
      cg.close();
    }
  });

  it('the watcher ignores events under it and sees the rest', async () => {
    const { isInsideInRootDataDir } = await import('../src/directory');
    process.env.CODEGRAPH_DIR = 'tools/cg';
    expect(isInsideInRootDataDir(project, 'tools/cg/codegraph.db')).toBe(true);
    expect(isInsideInRootDataDir(project, 'tools/cg')).toBe(true);
    expect(isInsideInRootDataDir(project, 'tools/cgx/file.ts')).toBe(false);
    expect(isInsideInRootDataDir(project, 'src/cg/file.ts')).toBe(false);
    expect(isInsideInRootDataDir(project, 'tools/other.ts')).toBe(false);
    process.env.CODEGRAPH_DIR = path.join(base, 'out');
    expect(isInsideInRootDataDir(project, 'out/x.ts')).toBe(false); // outside: nothing to skip
  });
});

describe('root discovery with an absolute CODEGRAPH_DIR', () => {
  it('the start path is the root, initialized iff the directory holds a database', async () => {
    const abs = path.join(base, 'idx');
    process.env.CODEGRAPH_DIR = abs;
    const sub = path.join(project, 'src');
    fs.mkdirSync(sub);

    expect(isInitialized(project)).toBe(false);
    expect(findNearestCodeGraphRoot(project)).toBeNull();
    expect(findNearestCodeGraphRoot(sub)).toBeNull();

    const cg = CodeGraph.initSync(project);
    cg.close();
    expect(isInitialized(project)).toBe(true);
    expect(findNearestCodeGraphRoot(project)).toBe(project);
    // No walk up: a subdirectory is its own root, not the project.
    expect(findNearestCodeGraphRoot(sub)).toBe(sub);
    expect(findIndexedSubprojectRoots(base)).toEqual([]);
    expect(resolveServerRoot(project).root).toBe(project);
  });

  it('relative values still walk up', () => {
    process.env.CODEGRAPH_DIR = 'tools/cg';
    const cg = CodeGraph.initSync(project);
    cg.close();
    const sub = path.join(project, 'src');
    fs.mkdirSync(sub);
    expect(findNearestCodeGraphRoot(sub)).toBe(project);
  });
});

describe('an index outside the project', () => {
  it('creates missing parents, writes nothing into the project, and has no .gitignore or git', async () => {
    const abs = path.join(base, 'a', 'b', 'c');
    process.env.CODEGRAPH_DIR = abs;
    const before = listTree(project);
    const cg = await CodeGraph.init(project, { index: true });
    try {
      expect(fs.existsSync(path.join(abs, 'codegraph.db'))).toBe(true);
      expect(fs.existsSync(path.join(abs, '.gitignore'))).toBe(false);
      expect(cg.searchNodes('alphaThing').length).toBeGreaterThan(0);
    } finally {
      cg.close();
    }
    expect(listTree(project)).toEqual(before);
    expect(makeGitignoreLocalOnly(project)).toBe('unchanged');
  });

  it('createDirectory refuses a second init, as in the root', () => {
    process.env.CODEGRAPH_DIR = path.join(base, 'idx');
    CodeGraph.initSync(project).close();
    expect(() => createDirectory(project)).toThrow(/already initialized/);
  });
});

describe('removal safety', () => {
  it('uninitialize removes what CodeGraph made and leaves unrelated files', async () => {
    const abs = path.join(base, 'shared-dir');
    fs.mkdirSync(abs);
    fs.writeFileSync(path.join(abs, 'precious.txt'), 'keep me');
    fs.mkdirSync(path.join(abs, 'mine'));
    fs.writeFileSync(path.join(abs, 'mine', 'note.md'), 'keep me too');
    process.env.CODEGRAPH_DIR = abs;

    const cg = await CodeGraph.init(project, { index: true });
    fs.writeFileSync(path.join(abs, 'errors.log'), 'x');
    cg.uninitialize();

    expect(fs.existsSync(path.join(abs, 'codegraph.db'))).toBe(false);
    expect(fs.existsSync(path.join(abs, 'errors.log'))).toBe(false);
    expect(fs.readFileSync(path.join(abs, 'precious.txt'), 'utf-8')).toBe('keep me');
    expect(fs.readFileSync(path.join(abs, 'mine', 'note.md'), 'utf-8')).toBe('keep me too');
    expect(fs.existsSync(project)).toBe(true);
  });

  it('an emptied directory is removed with it', () => {
    const abs = path.join(base, 'only-ours');
    process.env.CODEGRAPH_DIR = abs;
    CodeGraph.initSync(project).close();
    removeDirectory(project);
    expect(fs.existsSync(abs)).toBe(false);
  });

  it('a relative path in the root is removed the same careful way', () => {
    process.env.CODEGRAPH_DIR = 'tools/cg';
    CodeGraph.initSync(project).close();
    fs.writeFileSync(path.join(project, 'tools', 'cg', 'user-file.txt'), 'keep');
    removeDirectory(project);
    expect(fs.existsSync(path.join(project, 'tools', 'cg', 'user-file.txt'))).toBe(true);
    expect(fs.existsSync(path.join(project, 'tools', 'cg', 'codegraph.db'))).toBe(false);
  });

  it('never removes a refused directory: the project survives a parent value', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.CODEGRAPH_DIR = '..';
    removeDirectory(project); // falls back to <project>/.codegraph, which is absent
    expect(fs.existsSync(path.join(project, 'a.ts'))).toBe(true);
    expect(fs.existsSync(base)).toBe(true);
  });

  it('a plain name keeps removing the whole directory, as before', () => {
    process.env.CODEGRAPH_DIR = '.codegraph-win';
    CodeGraph.initSync(project).close();
    fs.writeFileSync(path.join(project, '.codegraph-win', 'extra.bin'), 'x');
    removeDirectory(project);
    expect(fs.existsSync(path.join(project, '.codegraph-win'))).toBe(false);
  });
});

describe('through the CLI with an absolute CODEGRAPH_DIR outside the project', () => {
  function cli(args: string[], env: NodeJS.ProcessEnv): { code: number | null; out: string } {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      cwd: project,
      env: { ...process.env, ...env, CODEGRAPH_NO_TELEMETRY: '1', CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' },
      encoding: 'utf-8',
      timeout: 80_000,
    });
    return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  }

  it('init → index → status → query → uninit leaves the project untouched', () => {
    const idx = path.join(base, 'data', 'idx');
    const env = { CODEGRAPH_DIR: idx };
    const before = listTree(project);

    const init = cli(['init'], env);
    expect(init.code, init.out).toBe(0);
    expect(fs.existsSync(path.join(idx, 'codegraph.db'))).toBe(true);

    const index = cli(['index'], env);
    expect(index.code, index.out).toBe(0);

    const status = cli(['status'], env);
    expect(status.code, status.out).toBe(0);
    expect(status.out).toMatch(/Files:\s+1/);

    const query = cli(['query', 'alphaThing'], env);
    expect(query.code, query.out).toBe(0);
    expect(query.out).toContain('alphaThing');

    // The project has no codegraph files in it, at any point.
    expect(listTree(project)).toEqual(before);

    fs.writeFileSync(path.join(idx, 'unrelated.txt'), 'not codegraph');
    const un = cli(['uninit', '--force'], env);
    expect(un.code, un.out).toBe(0);
    expect(fs.existsSync(path.join(idx, 'codegraph.db'))).toBe(false);
    expect(fs.readFileSync(path.join(idx, 'unrelated.txt'), 'utf-8')).toBe('not codegraph');
    expect(listTree(project)).toEqual(before);
  });
});

