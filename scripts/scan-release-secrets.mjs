import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
const split = (buffer, separator) => buffer.toString('utf8').split(separator).filter(Boolean);
const rules = [
  ['PRIVATE_KEY', /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/],
  ['GITHUB_TOKEN', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ['OPENAI_TOKEN', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/],
  ['AWS_ACCESS_KEY', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['BEARER_TOKEN', /authorization["']?\s*[:=]\s*["']?Bearer [A-Za-z0-9._~+/-]{28,}/i],
  ['SESSION_COOKIE', /\b(?:MoodleSession(?:[A-Za-z0-9_-]*)?|JSESSIONID|PHPSESSID)=[A-Za-z0-9%._-]{16,}/],
];
const privatePath = /(?:^|\/)(?:\.env(?:\.[^/]+)?|storageState[^/]*\.json|cookies[^/]*\.json|browser-profiles?)(?:\/|$)|\.har$/i;
const placeholder = /^(?:|\s*#.*|["']{2}|<[^>]+>|\$[\w{].*|(?:your|example|sample|placeholder|dummy|fake|fixture|test)(?:[-_ ].*)?|\*+)$/i;
// Test fixtures name their fake session values (MoodleSession=fixture-...); real session IDs are random.
const fixtureCookie = /^(?:fixture|synthetic|example|sample|dummy|fake|test)(?:[-_.]|$)/i;
const findings = new Set();
const seen = new Map();

function check(label, file, bytes) {
  if (privatePath.test(file) && !file.endsWith('/.env.example') && file !== '.env.example') findings.add(`${label} PRIVATE_ARTIFACT ${file}`);
  if (!bytes || bytes.includes(0) || file === 'scripts/scan-release-secrets.mjs') return;
  const text = bytes.toString('utf8');
  for (const [rule, expression] of rules) {
    if (rule === 'SESSION_COOKIE') {
      const values = [...text.matchAll(new RegExp(expression.source, 'g'))].map(([match]) => match.slice(match.indexOf('=') + 1));
      if (values.some(value => !fixtureCookie.test(value))) findings.add(`${label} ${rule} ${file}`);
    } else if (expression.test(text)) findings.add(`${label} ${rule} ${file}`);
  }
  if (!file.startsWith('tests/') && !file.startsWith('.github/workflows/')) {
    for (const [, value] of text.matchAll(/^[\t ]*(?:export[\t ]+)?LEARNUS_(?:ID|PASSWORD)[\t ]*=[\t ]*([^\r\n]*)/gm)) {
      if (!placeholder.test(value.replace(/^(['"])(.*)\1$/, '$2').trim()) && !value.startsWith('`')) {
        findings.add(`${label} LEARNUS_CREDENTIAL ${file}`);
      }
    }
  }
}

const workingFiles = new Set(split(git('ls-files', '--cached', '--others', '--exclude-standard', '-z'), '\0'));
for (const file of workingFiles) {
  const absolute = path.join(cwd, file);
  let bytes;
  try { if (lstatSync(absolute).isFile()) bytes = readFileSync(absolute); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (bytes) check('tree', file, bytes);
}
let index = 0;
for (const entry of split(git('ls-files', '--stage', '-z'), '\0')) {
  const match = entry.match(/^\d+ ([a-f\d]+) 0\t(.*)$/s);
  if (match) { check('index', match[2], git('cat-file', 'blob', match[1])); index++; }
}
const commits = split(git('rev-list', '--all'), '\n');
for (const commit of commits) {
  check('commit ' + commit.slice(0, 12), '(message)', git('show', '-s', '--format=%B', commit));
  for (const entry of split(git('ls-tree', '-r', '-z', commit), '\0')) {
    const match = entry.match(/^\d+ blob ([a-f\d]+)\t(.*)$/s);
    if (!match) continue;
    const [, id, file] = match;
    const key = id + '\0' + file;
    if (seen.has(key)) continue;
    seen.set(key, true);
    check('history ' + commit.slice(0, 12), file, git('cat-file', 'blob', id));
  }
}
for (const finding of findings) console.error(JSON.stringify(finding));
console.log(JSON.stringify({ workingFiles: workingFiles.size, indexFiles: index, commits: commits.length,
  historicalBlobs: seen.size, findings: findings.size }));
if (findings.size) process.exitCode = 1;
