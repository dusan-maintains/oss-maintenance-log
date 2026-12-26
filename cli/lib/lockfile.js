'use strict';

const fs = require('fs');
const path = require('path');

// Collect package names from a lockfile (the full dependency tree).
// npm package-lock.json (v1/v2/v3) is parsed precisely; yarn.lock and
// pnpm-lock.yaml are parsed best-effort by name without extra deps.
function readLockfile(dir, opts) {
  opts = opts || {};
  const prodOnly = !!opts.prodOnly;
  const names = new Set();

  const npmLock = path.join(dir, 'package-lock.json');
  if (fs.existsSync(npmLock)) {
    try {
      const lock = JSON.parse(fs.readFileSync(npmLock, 'utf8'));
      if (lock.packages) {
        // v2/v3 — keys are "node_modules/<name>" (possibly nested)
        for (const [key, meta] of Object.entries(lock.packages)) {
          const idx = key.lastIndexOf('node_modules/');
          if (idx === -1) continue;
          if (prodOnly && meta && meta.dev) continue;
          const name = key.slice(idx + 'node_modules/'.length);
          if (name) names.add(name);
        }
      } else if (lock.dependencies) {
        // v1 — nested dependencies object
        const walk = (deps) => {
          for (const [name, meta] of Object.entries(deps)) {
            if (prodOnly && meta && meta.dev) continue;
            names.add(name);
            if (meta && meta.dependencies) walk(meta.dependencies);
          }
        };
        walk(lock.dependencies);
      }
      return { names: [...names], source: 'package-lock.json' };
    } catch (e) { /* fall through to other lockfiles */ }
  }

  const yarnLock = path.join(dir, 'yarn.lock');
  if (fs.existsSync(yarnLock)) {
    try {
      const txt = fs.readFileSync(yarnLock, 'utf8');
      for (const line of txt.split('\n')) {
        if (/^\s/.test(line) || !line.trim()) continue;
        const m = line.match(/^"?((?:@[^/]+\/)?[^@\s",]+)@/);
        if (m) names.add(m[1]);
      }
      return { names: [...names], source: 'yarn.lock' };
    } catch (e) { /* fall through */ }
  }

  const pnpmLock = path.join(dir, 'pnpm-lock.yaml');
  if (fs.existsSync(pnpmLock)) {
    try {
      const txt = fs.readFileSync(pnpmLock, 'utf8');
      for (const line of txt.split('\n')) {
        const m = line.match(/^\s{2,}\/?((?:@[^/]+\/)?[a-z0-9][^@\s:'"]*)[@(]/i);
        if (m) names.add(m[1]);
      }
      return { names: [...names], source: 'pnpm-lock.yaml' };
    } catch (e) { /* fall through */ }
  }

  return { names: [], source: null };
}

// --- Workspace detection ---------------------------------------------------

// Convert a simple glob pattern to an anchored regex. Supports `*`, `**`, `?`
// and escapes regex metacharacters. No external dependencies.
function globToRegex(pattern) {
  let re = '';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      re += '.*';
      i += 2;
    } else if (c === '*') {
      re += '[^/]*';
      i += 1;
    } else if (c === '?') {
      re += '[^/]';
      i += 1;
    } else if (c === '.') {
      re += '\\.';
      i += 1;
    } else if ('+^${}()|[]\\'.includes(c)) {
      re += '\\' + c;
      i += 1;
    } else {
      re += c;
      i += 1;
    }
  }
  return new RegExp('^' + re + '$');
}

function normalizeGlob(pattern) {
  return pattern.replace(/^\.\//, '').replace(/\/+$/, '');
}

// Parse a minimal pnpm-workspace.yaml `packages:` list without a YAML dep.
function parsePnpmWorkspace(txt) {
  const patterns = [];
  let inPackages = false;
  for (const line of txt.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed === 'packages:') { inPackages = true; continue; }
    if (inPackages) {
      // Stop at a new top-level key.
      if (/^[^\s-]/.test(trimmed) && !trimmed.startsWith('-')) break;
      const m = trimmed.match(/^[-*]\s*['"]?([^'"]+)['"]?\s*$/);
      if (m) patterns.push(m[1]);
    }
  }
  return patterns;
}

// Collect dependency names from every workspace package.json matched by the
// root package.json `workspaces` globs (or pnpm-workspace.yaml). Dependencies
// are deduplicated across workspaces. Works regardless of which lockfile
// (package-lock.json, yarn.lock, pnpm-lock.yaml) is present.
function readWorkspaceDeps(dir, opts) {
  const includeDev = !!(opts && opts.dev);
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return { names: [], workspaces: [] };

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    return { names: [], workspaces: [] };
  }

  const patterns = [];
  const ws = pkg.workspaces;
  if (Array.isArray(ws)) {
    patterns.push(...ws);
  } else if (ws && typeof ws === 'object' && Array.isArray(ws.packages)) {
    patterns.push(...ws.packages);
  }

  const pnpmWs = path.join(dir, 'pnpm-workspace.yaml');
  if (fs.existsSync(pnpmWs)) {
    try {
      patterns.push(...parsePnpmWorkspace(fs.readFileSync(pnpmWs, 'utf8')));
    } catch (e) { /* ignore invalid pnpm-workspace.yaml */ }
  }

  if (patterns.length === 0) return { names: [], workspaces: [] };

  const includeRegexes = [];
  const excludeRegexes = [];
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue;
    const isNeg = raw.startsWith('!');
    const cleaned = normalizeGlob(isNeg ? raw.slice(1) : raw);
    if (!cleaned) continue;
    (isNeg ? excludeRegexes : includeRegexes).push(globToRegex(cleaned));
  }
  if (includeRegexes.length === 0) return { names: [], workspaces: [] };

  const foundDirs = [];
  const visited = new Set();
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (e) { continue; }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (!entry.isDirectory()) continue;
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (includeRegexes.some(r => r.test(rel)) && !excludeRegexes.some(r => r.test(rel)) && !visited.has(full)) {
        visited.add(full);
        foundDirs.push(full);
      }
      stack.push(full);
    }
  }

  const names = new Set();
  const workspaces = [];
  for (const wdir of foundDirs) {
    const wpkgPath = path.join(wdir, 'package.json');
    if (!fs.existsSync(wpkgPath)) continue;
    try {
      const wpkg = JSON.parse(fs.readFileSync(wpkgPath, 'utf8'));
      for (const name of Object.keys(wpkg.dependencies || {})) names.add(name);
      if (includeDev) {
        for (const name of Object.keys(wpkg.devDependencies || {})) names.add(name);
      }
      workspaces.push(wpkgPath);
    } catch (e) { /* ignore invalid workspace package.json */ }
  }

  return { names: [...names], workspaces };
}

module.exports = { readLockfile, readWorkspaceDeps };
