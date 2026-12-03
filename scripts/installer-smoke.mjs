import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = mkdtempSync(path.join(os.tmpdir(), 'learnus-installer-smoke-'));
const base = { ...process.env };
for (const key of Object.keys(base)) {
  if (/^(?:path|home|localappdata|programfiles(?:\(x86\))?|programw6432|learnus_.+)$/i.test(key)) delete base[key];
}
const install = windows ? path.join(root, 'install.ps1') : path.join(root, 'install.sh');
const shell = windows ? path.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/sh';
const invoke = (params, env) => spawnSync(shell, [
  ...(windows ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'] : []),
  install, ...params,
], { env, encoding: 'utf8', timeout: 30000, windowsHide: true });
const assertPass = result => assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
const write = (name, contents = '', mode = 0o600) => {
  mkdirSync(path.dirname(name), { recursive: true });
  writeFileSync(name, contents, { mode });
};
function installedMacBrowser(home) {
  if (process.platform !== 'darwin') return;
  for (const product of ['Google Chrome', 'Microsoft Edge', 'Chromium']) {
    for (const root of ['/Applications', path.join(home, 'Applications')]) {
      const candidate = path.join(root, product + '.app', 'Contents', 'MacOS', product);
      try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* Try the next candidate. */ }
    }
  }
}
try {
  const home = path.join(fixture, 'profile');
  mkdirSync(home);
  const bin = path.join(fixture, 'bin');
  mkdirSync(bin);
  let fakeBrowser;
  if (windows) {
    fakeBrowser = path.join(home, 'Google', 'Chrome', 'Application', 'chrome.exe');
  } else {
    for (const command of ['uname', 'awk', 'basename', 'dirname']) {
      const result = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'smoke', command], { encoding: 'utf8' });
      assertPass(result);
      symlinkSync(result.stdout.trim(), path.join(bin, command));
    }
    fakeBrowser = process.platform === 'darwin' ?
      path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome') : path.join(bin, 'google-chrome');
  }
  const empty = { ...base, PATH: bin, ...(windows ? { LOCALAPPDATA: home } : { HOME: home }) };
  const missing = invoke(['--dry-run'], empty);
  assertPass(missing);
  assert.match(missing.stdout, /Node: bundled \(download official LTS\)/);
  assert.ok(missing.stdout.includes('Browser: ' + (installedMacBrowser(home) ?? 'not detected')));

  write(fakeBrowser, '', 0o755);
  const detectedBrowser = installedMacBrowser(home) ?? fakeBrowser;
  if (!windows) write(path.join(bin, 'node'), '#!/bin/sh\nprintf "%s\\n" v18.0.0\n', 0o755);
  const old = invoke(['--dry-run'], empty);
  assertPass(old);
  assert.match(old.stdout, /Node: bundled \(download official LTS\)/);
  assert.ok(old.stdout.includes(detectedBrowser));
  const ready = invoke(['--dry-run'], { ...empty, PATH: path.dirname(process.execPath) + path.delimiter + bin });
  assertPass(ready);
  assert.match(ready.stdout, /Node: system/);
  assert.ok(ready.stdout.includes(detectedBrowser));
  const userInstall = path.join(home, windows ? 'LearnUS-MCP' : '.learnus-mcp');
  assert.ok(!existsSync(userInstall), 'dry-run changed the installation root');

  const packageDir = path.join(fixture, 'package');
  write(path.join(packageDir, 'dist', 'bootstrap.js'),
    'const fs=require("node:fs");fs.writeFileSync(require("node:path").join(__dirname,"smoke.json"),JSON.stringify(process.argv.slice(2)));');
  const archive = path.join(fixture, 'smoke.tgz');
  assertPass(spawnSync(windows ? 'tar.exe' : 'tar', ['-czf', archive, '-C', fixture, 'package'], { encoding: 'utf8' }));
  const runtime = { ...empty, PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || '') };
  const checksums = path.join(fixture, 'SHA256SUMS');
  write(checksums, '0'.repeat(64) + '  smoke.tgz\n');
  const damaged = invoke(['--yes', '--bundle', archive], runtime);
  assert.notEqual(damaged.status, 0);
  assert.match(damaged.stdout + damaged.stderr, /SHA-256 mismatch/);
  assert.ok(!existsSync(path.join(userInstall, 'app')));
  assert.ok(!readdirSync(userInstall).some(file => file.startsWith('.install-')));

  write(checksums, createHash('sha256').update(readFileSync(archive)).digest('hex') + '  smoke.tgz\n');
  assertPass(invoke(['--yes', '--bundle', archive], runtime));
  const handoff = JSON.parse(readFileSync(path.join(userInstall, 'app', 'dist', 'smoke.json'), 'utf8'));
  assert.deepEqual(handoff, ['system', '-', '--yes']);
  console.log('Installer smoke passed: runtime present / absent, browser present / absent, dry-run, corrupt and verified bundles.');
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
