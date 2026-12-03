import { spawn } from 'node:child_process';
import { chmod, lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { atomicWrite } from './setup/EnvFile.js';
import { browserCache, chromiumDownloads, downloadSize, findSystemBrowser, installRoot, isExecutable, launcher,
  playwrightInstall, readManifest, verifyOwnedPath, writeManifest, type InstallManifest } from './setup/ManagedInstall.js';
import { productionSettings } from './setup/Settings.js';

const exists=(file:string)=>lstat(file).then(()=>true,()=>false);
async function downloadConsent(plans:{directory:string;url:string}[],yes:boolean) {
  for(const {directory,url} of plans)console.log(directory+' · '+await downloadSize(url)+' · '+url);
  if(yes)return true;
  if(!process.stdin.isTTY)return false;
  const input=createInterface({input:process.stdin,output:process.stdout});
  try{return /^(?:y|yes)?$/i.test((await input.question('Download Playwright Chromium and its runtime components? [Y/n] ')).trim());}
  finally{input.close();}
}

export async function resolveBrowser(input:{configured?:string|null;cached:string;cache:string;yes:boolean},deps={
  exists,isExecutable,findSystemBrowser,playwrightInstall,downloadConsent,remove:async(file:string)=>{
    await verifyOwnedPath(file);
    await rm(file,{recursive:true,force:true});
  },
}):Promise<{browser:InstallManifest['browser'];owned:string[]}> {
  if(input.configured){
    if(!await deps.isExecutable(input.configured))throw new Error('INVALID_BROWSER_EXECUTABLE');
    return {browser:{source:'configured',path:input.configured},owned:[]};
  }
  const browser=await deps.findSystemBrowser();
  if(browser)return {browser:{source:'system',path:browser},owned:[]};
  const dryRun=await deps.playwrightInstall(['--dry-run','chromium'],input.cache);
  const plans=chromiumDownloads(dryRun,input.cache);
  if(!plans.length||!plans.some(plan=>path.basename(plan.directory).startsWith('chromium-')))
    throw new Error('CHROMIUM_PLAN_UNAVAILABLE');
  const unowned=await Promise.all(plans.map(async plan=>({plan,existing:await deps.exists(plan.directory)})));
  const missing=unowned.filter(item=>!item.existing).map(item=>item.plan);
  if(!missing.length&&await deps.isExecutable(input.cached))return {browser:{source:'cached',path:input.cached},owned:[]};
  const pending=missing.length?missing:plans;
  if(!await deps.downloadConsent(pending,input.yes))throw new Error('DOWNLOAD_DECLINED');
  try{
    await deps.playwrightInstall(['chromium'],input.cache);
    if(!await deps.isExecutable(input.cached))throw new Error('CHROMIUM_INSTALL_FAILED');
  }catch(error){
    for(const item of missing)await deps.remove(item.directory).catch(()=>undefined);
    throw error;
  }
  return {browser:{source:missing.length?'bundled':'cached',path:input.cached},owned:missing.map(item=>item.directory)};
}

async function runCli(cli:string,args:string[]) {
  return new Promise<number>((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,...args],{stdio:'inherit'});
    child.once('error',reject);child.once('exit',code=>resolve(code??1));
  });
}

async function main() {
  const [source,ownedDirectory,...flags]=process.argv.slice(2);
  if(source!=='system'&&source!=='bundled')throw new Error('INVALID_INSTALL_ARGUMENTS');
  if(source==='bundled'&&ownedDirectory!=='-'&&!/^node-v\d+\.\d+\.\d+-(?:win|darwin|linux)-(?:x64|arm64)$/.test(ownedDirectory??''))
    throw new Error('INVALID_INSTALL_ARGUMENTS');
  const root=installRoot();
  const cli=fileURLToPath(new URL('./cli.js',import.meta.url));
  if(path.resolve(root,'app','dist','cli.js')!==path.resolve(cli))throw new Error('INSTALL_PATH_REDIRECTED');
  for(const directory of [root,path.join(root,'app'),path.join(root,'node'),path.join(root,'bin')])await verifyOwnedPath(directory);
  const cache=browserCache();
  const previous=await readManifest(root);
  const nodeDirectories=[...new Set([...(previous?.nodeDirectories??[]),...(source==='bundled'&&ownedDirectory!=='-'?[ownedDirectory]:[])])];
  const browserDirectories=previous?.browserDirectories??[];
  const runtime:InstallManifest['node']={source,path:process.execPath,version:process.version};
  // Record what the bootstrap already installed so a cancelled setup remains removable.
  const current:InstallManifest={format:1,node:runtime,nodeDirectories,browserDirectories,
    browser:previous?.browser??{path:'',source:'configured'}};
  await writeManifest(root,current);
  const settings=productionSettings();
  await settings.load();
  const bin=path.join(root,'bin',process.platform==='win32'?'learnus-mcp.cmd':'learnus-mcp');
  await atomicWrite(bin,launcher(process.execPath,cli));
  if(process.platform!=='win32')await chmod(bin,0o755);
  const currentCached=chromium.executablePath();
  const executableInCache=path.join(cache,path.relative(path.dirname(path.dirname(currentCached)),currentCached));
  // Chromium uses different executable depths on each platform; preserve its registry-relative path.
  const match=currentCached.match(/(?:^|[/\\])(chromium-\d+[/\\].+)$/);
  const cached=match?path.join(cache,match[1]):executableInCache;
  const result=await resolveBrowser({configured:settings.get('browserExecutablePath'),cached,cache,yes:flags.includes('--yes')});
  const browser=previous?.browser.path===result.browser.path?previous.browser:result.browser;
  await writeManifest(root,{...current,browser,browserDirectories:[...new Set([...browserDirectories,...result.owned])]});
  if(!settings.get('browserExecutablePath'))await settings.update({browserExecutablePath:browser.path});
  console.log('LearnUs MCP launcher: '+bin);
  if(await runCli(cli,['setup'])!==0)throw new Error('SETUP_FAILED');
  if(await runCli(cli,['install','--all'])!==0)throw new Error('CLIENT_REGISTRATION_FAILED');
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{await main();}
  catch(error){
    const code=error instanceof Error&&/^[A-Z][A-Z_]+$/.test(error.message)?error.message:'INSTALL_FAILED';
    process.stderr.write(code+'\n');
    process.stderr.write('Manual setup: install Chromium with npx playwright install chromium, then run learnus-mcp setup and learnus-mcp install --all.\n');
    process.exitCode=1;
  }
}
