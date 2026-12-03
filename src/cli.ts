#!/usr/bin/env node
import { unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { SetupCredentialProvider, type CredentialProvider } from './auth/CredentialProvider.js';
import { PlaywrightAuthManager } from './auth/PlaywrightAuthManager.js';
import { SessionManager } from './auth/SessionManager.js';
import { envFilePath, platformPaths } from './setup/EnvFile.js';
import { ClientInstaller, clients, executable, runInstallerCommand, type ClientName } from './setup/Install.js';
import { Setup } from './setup/Setup.js';
import { productionSettings, type SetupSettings } from './setup/Settings.js';
import { browserCache, installRoot, isExecutable, ownedPaths, purgeManaged, readManifest, verifyOwnedPath } from './setup/ManagedInstall.js';

for(const key of ['DEBUG','PWDEBUG','NODE_DEBUG'])delete process.env[key];
const usage='learnus-mcp setup | doctor | install [--client claude|claude-code|codex | --all] [--dry-run] | uninstall [--client ... | --all] [--dry-run] [--purge]';
const entry=fileURLToPath(new URL('./index.js',import.meta.url));
const require=createRequire(import.meta.url);

async function promptCredentials() {
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('INTERACTIVE_TERMINAL_REQUIRED');
  let hidden=false;
  const output=new Writable({write(chunk,_encoding,done){if(!hidden)process.stdout.write(chunk);done();}});
  const rl=createInterface({input:process.stdin,output,terminal:true,historySize:0});
  const interrupt=new AbortController();
  rl.once('SIGINT',()=>interrupt.abort());
  try{
    const id=(await rl.question('Yonsei portal ID: ',{signal:interrupt.signal})).trim();
    hidden=true;
    process.stdout.write('Password: ');
    const password=await rl.question('',{signal:interrupt.signal});
    process.stdout.write('\n');
    if(!id||!password)throw new Error('ACCOUNT_REQUIRED');
    return {id,password};
  }catch(error){if(interrupt.signal.aborted)throw new Error('SETUP_CANCELLED');throw error;}
  finally{rl.close();output.end();}
}

async function browserAvailable(settings:SetupSettings) {
  return isExecutable(settings.get('browserExecutablePath')??chromium.executablePath());
}

async function login(settings:SetupSettings,provider:CredentialProvider=new SetupCredentialProvider(settings)) {
  const auth=new PlaywrightAuthManager(provider,
    new SessionManager(()=>settings.get('browserExecutablePath')),()=>settings.get('autoReloginEnabled'));
  try{await auth.ensureAuthenticated();return 'success';}
  catch{return 'failure';}
  finally{await auth.close().catch(()=>undefined);}
}

function createInstaller() {
  return new ClientInstaller({paths:platformPaths(),find:executable,run:runInstallerCommand,
    entry:{command:process.execPath,args:[entry]}});
}

async function agentRegistration(command:'install'|'uninstall',args:string[]) {
  const {values}=parseArgs({args,options:{client:{type:'string',multiple:true},all:{type:'boolean'},
    'dry-run':{type:'boolean'},purge:{type:'boolean'}},strict:true});
  if(values.all&&values.client||command==='install'&&values.purge||
    values.client?.some(name=>!clients.includes(name as ClientName)))throw new Error('INVALID_ARGUMENTS');
  const installer=createInstaller(),status=await installer.status();
  const chosen=values.client as ClientName[]|undefined;
  const selected=chosen?[...new Set(chosen)]:status.filter(client=>client.installed||command==='uninstall'&&client.registered).map(client=>client.client);
  const results=[];
  for(const client of selected){
    try{results.push(await installer.change(client,command==='install',!!values['dry-run']));}
    catch(error){results.push({client,error:code(error)});}
  }
  const failures=results.some(result=>'error' in result);
  const purge=command==='uninstall'&&!!values.purge;
  let cleanup:'planned'|'completed'|'scheduled'|'registration_failed'|undefined;
  const manifest=purge?await readManifest():undefined;
  const targets=manifest?ownedPaths(manifest,installRoot(),browserCache()):undefined;
  if(purge&&failures)cleanup='registration_failed';
  if(purge&&values['dry-run']&&!failures)cleanup='planned';
  if(purge&&!failures&&!values['dry-run']){
    const remaining=(await installer.status()).some(client=>client.registered!==false);
    if(manifest&&remaining)throw new Error('LEARNUS_CLIENTS_STILL_REGISTERED');
    for(const target of targets??[])await verifyOwnedPath(target);
    await verifyOwnedPath(envFilePath());
    await unlink(envFilePath()).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new Error('PURGE_FAILED');});
    cleanup=manifest?await purgeManaged(manifest):'completed';
  }
  emit({clients:results,skipped:clients.filter(client=>!selected.includes(client)),
    ...(purge?{envFile:envFilePath(),purge:cleanup,...(targets?{ownedPaths:targets}:{})}:{})});
  return failures?1:0;
}

function emit(value:unknown) {process.stdout.write(JSON.stringify(value,null,2)+'\n');}
function code(error:unknown) {
  const message=error instanceof Error?error.message:'';
  return /^[A-Z][A-Z_]+$/.test(message)?message:'COMMAND_FAILED';
}

async function main() {
  const [command,...args]=process.argv.slice(2);
  if(!command||command==='--help'||command==='help'){process.stdout.write(usage+'\n');return 0;}
  if(command==='install'||command==='uninstall')return agentRegistration(command,args);
  if(args.length||command!=='setup'&&command!=='doctor')throw new Error('INVALID_ARGUMENTS');
  const settings=productionSettings();
  await settings.load();
  if(command==='setup'){
    const {id,password}=await promptCredentials();
    await settings.saveAccount(id,password);
    if(!await browserAvailable(settings)&&settings.get('browserExecutablePath')===null){
      process.stdout.write('Installing Playwright Chromium…\n');
      const playwrightCli=path.join(path.dirname(require.resolve('playwright/package.json')),'cli.js');
      await runInstallerCommand(process.execPath,[playwrightCli,'install','chromium']);
    }
    const result=await login(settings,{getCredentials:async()=>({id,password})});
    emit({envFile:settings.location,source:settings.account().source,testedSource:'.env',login:result});
    return result==='success'?0:1;
  }
  const status=await new Setup(settings,{clearSession:async()=>undefined}).status();
  const browserInstalled=await browserAvailable(settings);
  const manifest=await readManifest();
  const browserPath=settings.get('browserExecutablePath')??chromium.executablePath();
  const loginResult=!status.setupRequired&&browserInstalled?await login(settings):'not_run';
  emit({...status,browserInstalled,login:loginResult,node:{path:process.execPath,version:process.version,
    source:manifest?.node.path===process.execPath?manifest.node.source:'system'},
    browser:{path:browserPath,source:manifest?.browser.path===browserPath?manifest.browser.source:
      settings.get('browserExecutablePath')?'configured':'playwright-cache'},
    clients:await createInstaller().status()});
  return status.setupRequired||!browserInstalled||loginResult!=='success'?1:0;
}

try{process.exitCode=await main();}
catch(error){emit({error:code(error)});process.exitCode=1;}
