'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readLockfile, readWorkspaceDeps } = require('../lib/lockfile');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oss-lock-'));
}

describe('readLockfile', () => {
  it('parses npm package-lock v3 packages map and respects prodOnly', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'app' },
        'node_modules/lodash': { version: '4.17.21' },
        'node_modules/moment': { version: '2.30.1' },
        'node_modules/jest': { version: '29.0.0', dev: true },
        'node_modules/a/node_modules/b': { version: '1.0.0' }
      }
    }));
    const all = readLockfile(d);
    assert.equal(all.source, 'package-lock.json');
    for (const n of ['lodash', 'moment', 'jest', 'b']) assert.ok(all.names.includes(n), n);

    const prod = readLockfile(d, { prodOnly: true });
    assert.ok(!prod.names.includes('jest'));
    assert.ok(prod.names.includes('lodash'));
  });

  it('parses npm package-lock v1 nested dependencies', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 1,
      dependencies: {
        lodash: { version: '4.17.21' },
        chalk: { version: '5.0.0', dependencies: { 'ansi-styles': { version: '6.0.0' } } }
      }
    }));
    const all = readLockfile(d);
    for (const n of ['lodash', 'chalk', 'ansi-styles']) assert.ok(all.names.includes(n), n);
  });

  it('returns empty with no lockfile', () => {
    const r = readLockfile(tmp());
    assert.equal(r.names.length, 0);
    assert.equal(r.source, null);
  });

  describe('readWorkspaceDeps', () => {
    function writePkg(d, pkg) {
      fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify(pkg));
    }

    it('scans all workspace package.json files and deduplicates dependencies', () => {
      const d = tmp();
      writePkg(d, { name: 'root', workspaces: ['packages/*'] });
      fs.mkdirSync(path.join(d, 'packages', 'foo'), { recursive: true });
      fs.mkdirSync(path.join(d, 'packages', 'bar'), { recursive: true });
      writePkg(path.join(d, 'packages', 'foo'), { name: 'foo', dependencies: { lodash: '4.17.21', chalk: '5.0.0' } });
      writePkg(path.join(d, 'packages', 'bar'), { name: 'bar', dependencies: { chalk: '5.0.0', react: '18.0.0' } });

      const r = readWorkspaceDeps(d);
      assert.deepEqual(r.names.sort(), ['chalk', 'lodash', 'react']);
      assert.equal(r.workspaces.length, 2);
    });

    it('supports object-form workspaces { packages: [...] }', () => {
      const d = tmp();
      writePkg(d, { name: 'root', workspaces: { packages: ['services/*'] } });
      fs.mkdirSync(path.join(d, 'services', 'api'), { recursive: true });
      writePkg(path.join(d, 'services', 'api'), { name: 'api', dependencies: { express: '4.18.0' } });

      const r = readWorkspaceDeps(d);
      assert.ok(r.names.includes('express'));
      assert.equal(r.workspaces.length, 1);
    });

    it('supports pnpm-workspace.yaml', () => {
      const d = tmp();
      writePkg(d, { name: 'root' });
      fs.mkdirSync(path.join(d, 'pkg', 'a'), { recursive: true });
      fs.writeFileSync(path.join(d, 'pnpm-workspace.yaml'), "packages:\n  - 'pkg/*'\n");
      writePkg(path.join(d, 'pkg', 'a'), { name: 'a', dependencies: { axios: '1.0.0' } });

      const r = readWorkspaceDeps(d);
      assert.ok(r.names.includes('axios'));
      assert.equal(r.workspaces.length, 1);
    });

    it('works without any lockfile present (yarn.lock / pnpm-lock.yaml repos)', () => {
      const d = tmp();
      writePkg(d, { name: 'root', workspaces: ['packages/*'] });
      fs.mkdirSync(path.join(d, 'packages', 'x'), { recursive: true });
      writePkg(path.join(d, 'packages', 'x'), { name: 'x', dependencies: { semver: '7.0.0' } });
      // Only yarn.lock exists, no package-lock.json.
      fs.writeFileSync(path.join(d, 'yarn.lock'), 'semver@7.0.0:\n  version "7.0.0"\n');

      const r = readWorkspaceDeps(d);
      assert.ok(r.names.includes('semver'));
      assert.equal(r.workspaces.length, 1);
    });

    it('returns empty when no workspaces are configured', () => {
      const d = tmp();
      writePkg(d, { name: 'root', dependencies: { lodash: '4.17.21' } });
      const r = readWorkspaceDeps(d);
      assert.deepEqual(r.names, []);
      assert.deepEqual(r.workspaces, []);
    });

    it('ignores node_modules directories while walking', () => {
      const d = tmp();
      writePkg(d, { name: 'root', workspaces: ['packages/*'] });
      fs.mkdirSync(path.join(d, 'packages', 'keep'), { recursive: true });
      fs.mkdirSync(path.join(d, 'node_modules', 'skip'), { recursive: true });
      writePkg(path.join(d, 'packages', 'keep'), { name: 'keep', dependencies: { react: '18.0.0' } });
      writePkg(path.join(d, 'node_modules', 'skip'), { name: 'skip', dependencies: { shouldnot: '1.0.0' } });

      const r = readWorkspaceDeps(d);
      assert.ok(r.names.includes('react'));
      assert.ok(!r.names.includes('shouldnot'));
    });
    it('supports leading ./ globs, negation patterns, and optional devDependencies', () => {
      const d = tmp();
      writePkg(d, { name: 'root', workspaces: ['./packages/*', '!packages/excluded'] });
      fs.mkdirSync(path.join(d, 'packages', 'app'), { recursive: true });
      fs.mkdirSync(path.join(d, 'packages', 'excluded'), { recursive: true });
      writePkg(path.join(d, 'packages', 'app'), { name: 'app', dependencies: { zod: '3.0.0' }, devDependencies: { vitest: '1.0.0' } });
      writePkg(path.join(d, 'packages', 'excluded'), { name: 'excluded', dependencies: { nope: '1.0.0' } });

      const prod = readWorkspaceDeps(d);
      assert.deepEqual(prod.names.sort(), ['zod']);
      assert.equal(prod.workspaces.length, 1);

      const withDev = readWorkspaceDeps(d, { dev: true });
      assert.deepEqual(withDev.names.sort(), ['vitest', 'zod']);
    });
  });
});
