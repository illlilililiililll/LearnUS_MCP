import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'release-candidate');
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run npm run pack:release.');
const offline = process.argv.slice(2).includes('--offline');
function run(args, cwd, capture = false) {
  const result = spawnSync(process.execPath, [npm, ...args], {
    cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  if (result.error || result.status !== 0) throw new Error('npm ' + args[0] + ' failed');
  return result.stdout;
}
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const pack = (args, stage) => {
  const result = JSON.parse(run(['pack', '--ignore-scripts', '--json', ...args], stage, true));
  const report = Array.isArray(result) ? result[0] : result.filename ? result : result[project.name];
  if (!report?.filename || !Array.isArray(report.files)) throw new Error('npm pack did not return an inventory');
  return report;
};
const project = readJson(path.join(root, 'package.json'));
if (process.env.LEARNUS_RELEASE_VERSION && process.env.LEARNUS_RELEASE_VERSION !== project.version) {
  throw new Error('Requested release version does not match package.json');
}
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== 'v' + project.version) {
  throw new Error('Release tag does not match package.json');
}
const minimum = project.engines.node.match(/^>=(\d+\.\d+\.\d+)$/)?.[1];
for (const [file, patterns] of Object.entries({
  'install.sh': [`minimum=${minimum}\n`, `version=${project.version}\n`],
  'install.ps1': [`$minimum = [version]'${minimum}'`, `$version = '${project.version}'`],
})) {
  const source = readFileSync(path.join(root, file), 'utf8').replaceAll('\r', '');
  if (!minimum || !patterns.every(pattern => source.includes(pattern))) throw new Error(file + ' version does not match package.json');
}

const stage = mkdtempSync(path.join(os.tmpdir(), 'learnus-release-'));
try {
  run(['run', 'build', '--', '--outDir', path.join(stage, 'dist')], root);
  const dependencies = { ...project.dependencies };
  delete dependencies['learnus-mcp-bin'];
  const bundled = Object.keys(dependencies);
  const files = ['dist', '.env.example', 'README.md', 'LICENSE', 'CHANGELOG.md', 'install.ps1', 'install.sh'];
  const manifest = {
    name: project.name, version: project.version, type: project.type, license: project.license,
    repository: project.repository, engines: project.engines, bin: { 'learnus-mcp': 'dist/cli.js' },
    dependencies, bundleDependencies: bundled, files,
  };
  const lock = readJson(path.join(root, 'package-lock.json'));
  lock.packages[''].dependencies = dependencies;
  delete lock.packages['node_modules/learnus-mcp-bin'];
  writeJson(path.join(stage, 'package.json'), manifest);
  writeJson(path.join(stage, 'package-lock.json'), lock);
  for (const file of files.filter(file => file !== 'dist')) cpSync(path.join(root, file), path.join(stage, file));

  if (offline) {
    // Reuse the lockfile-matched production install when registry access is unavailable.
    for (const [directory, entry] of Object.entries(lock.packages)) {
      if (!directory.startsWith('node_modules/') || entry.dev) continue;
      const from = path.join(root, directory);
      const installed = path.join(from, 'package.json');
      if (entry.optional && !existsSync(installed)) continue;
      if (entry.version !== readJson(installed).version) throw new Error('Install from package-lock.json before packing: ' + directory);
      cpSync(from, path.join(stage, directory), { recursive: true, filter: file =>
        file === from || !path.relative(from, file).split(path.sep).includes('node_modules'),
      });
    }
  } else {
    run(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);
  }
  const inventory = pack(['--dry-run'], stage);
  const forbidden = /(?:^|\/)(?:\.env(?!\.example$)(?:\.[^/]+)?|coverage|test-results|playwright-report|storageState[^/]*\.json|cookies[^/]*\.json|debug-dumps|browser-profiles?|downloads)(?:\/|$)|\.har$/i;
  const unexpected = inventory.files.map(file => file.path).filter(file =>
    forbidden.test(file) || !files.includes(file) && file !== 'package.json' && !file.startsWith('dist/') && !file.startsWith('node_modules/'));
  if (unexpected.length || !inventory.files.some(file => file.path === 'dist/bootstrap.js') ||
    !bundled.every(name => inventory.files.some(file => file.path === 'node_modules/' + name + '/package.json'))) {
    throw new Error('Unexpected package inventory ' + JSON.stringify(unexpected));
  }
  mkdirSync(output, { recursive: true });
  const packed = pack(['--pack-destination', output], stage);
  if (packed.integrity !== inventory.integrity || packed.filename !== inventory.filename) throw new Error('Package inventory changed');
  cpSync(path.join(stage, 'install.sh'), path.join(output, 'install.sh'));
  cpSync(path.join(stage, 'install.ps1'), path.join(output, 'install.ps1'));
  const assets = [inventory.filename, 'install.ps1', 'install.sh'];
  writeFileSync(path.join(output, 'SHA256SUMS'), assets.map(file =>
    createHash('sha256').update(readFileSync(path.join(output, file))).digest('hex') + '  ' + file + '\n').join(''));
  writeJson(path.join(output, 'pack-files.json'), inventory);
  console.log(`${inventory.filename} · ${inventory.entryCount} files · ${inventory.size} bytes`);
  console.log('release-candidate/pack-files.json contains the npm pack --dry-run inventory.');
} finally {
  rmSync(stage, { recursive: true, force: true });
}
