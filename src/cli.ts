#!/usr/bin/env node
import { mkdtemp, realpath, rm, unlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { chromium } from 'playwright';
import { SetupCredentialProvider, type CredentialProvider } from './auth/CredentialProvider.js';
import { PlaywrightAuthManager, type LoginMode } from './auth/PlaywrightAuthManager.js';
import { SessionManager } from './auth/SessionManager.js';
import { LearnUsClient } from './client/LearnUsClient.js';
import { maxConcurrentRequests, type LearnUsPerformanceMetrics } from './client/DataRequestCoordinator.js';
import { DiskCache, cacheAccount } from './client/DiskCache.js';
import { safeCode } from './errors.js';
import { writeSnapshot } from './snapshot.js';
import { dataCachePath, envFilePath, platformPaths } from './setup/EnvFile.js';
import { ClientInstaller, clients, executable, runInstallerCommand, type ClientName } from './setup/Install.js';
import { Setup } from './setup/Setup.js';
import { productionSettings, type SetupSettings } from './setup/Settings.js';
import { browserCache, installRoot, isExecutable, ownedPaths, purgeManaged, readManifest, verifyOwnedPath } from './setup/ManagedInstall.js';

for(const key of ['DEBUG','PWDEBUG','NODE_DEBUG'])delete process.env[key];
const usage='learnus-mcp setup | doctor | cache clear | snapshot --out FILE [--server PATH] | bench-login [--runs 3] [--concurrency 6] | install [--client claude|claude-code|codex | --all] [--dry-run] | uninstall [--client ... | --all] [--dry-run] [--purge]';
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
    new SessionManager(()=>settings.get('browserExecutablePath')),()=>settings.get('autoReloginEnabled'),()=>settings.get('loginMode'));
  try{await auth.ensureAuthenticated();return 'success';}
  catch{return 'failure';}
  finally{await auth.close().catch(()=>undefined);}
}

type BenchMode=Exclude<LoginMode,'auto'>;
type Milliseconds={coldMs?:number;warmMs?:number;coursesMs?:number;cachedCoursesMs?:number;weeklyMs?:number;cachedWeeklyMs?:number};
type Timing=Milliseconds&{error?:string;weeklyProfile?:LearnUsPerformanceMetrics['tools'][string];weeklyCache?:'hit'|'stale hit'|'stale components'|'miss';
  weeklyWarnings?:string[];throttled?:number;queueLimit?:number;peakConcurrency?:number;restartRequests?:number};
function benchAuth(mode:BenchMode,settings:SetupSettings) {
  const session=new SessionManager(()=>settings.get('browserExecutablePath'));
  return new PlaywrightAuthManager(new SetupCredentialProvider(settings),session,()=>true,()=>mode,false);
}
async function weeklyRestartSample(mode:BenchMode,root:string) {
  const parent=path.dirname(path.resolve(root)),temp=await realpath(tmpdir());
  if(path.basename(root)!=='weekly'||path.dirname(parent)!==temp||!path.basename(parent).startsWith('learnus-bench-'))
    throw new Error('INVALID_ARGUMENTS');
  await verifyOwnedPath(parent);
  await verifyOwnedPath(root);
  const settings=productionSettings();
  await settings.load();
  const auth=benchAuth(mode,settings),client=new LearnUsClient(auth,{settings,persistent:{root,account:()=>cacheAccount(settings.account().pair?.[0])}});
  const result:Timing={};
  try{
    const start=performance.now();
    const weekly=await client.getWeeklyTasks();
    const metrics=client.performanceMetrics();
    result.restartRequests=metrics.tools.get_weekly_tasks?.requests??0;
    result.weeklyCache=metrics.cacheHitsByKey.weekly?(weekly.stale?'stale hit':'hit'):weekly.stale?'stale components':'miss';
    if(weekly.cachedAt)result.cachedWeeklyMs=Math.round(performance.now()-start);
  }catch(error){result.error='weekly after restart: '+safeCode(error);}
  finally{await auth.close().catch(()=>undefined);}
  emit(result);
  return 0;
}
async function loginSample(mode:BenchMode) {
  const settings=productionSettings();
  await settings.load();
  const auth=benchAuth(mode,settings);
  const result:Timing={};
  const errors:string[]=[];
  const record=(phase:string,error:unknown)=>{
    const diagnostic=auth.loginDiagnostics.httpLogin;
    const reason=phase==='cold login'||phase==='warm login'?diagnostic?.error&&` (${diagnostic.stage}/${diagnostic.reason}/${diagnostic.error})`:undefined;
    errors.push(`${phase}: ${safeCode(error)}${reason??''}`);
  };
  const base=await realpath(tmpdir()),root=await mkdtemp(path.join(base,'learnus-bench-'));
  try {
    const persistent={root:path.join(root,'courses'),account:()=>cacheAccount(settings.account().pair?.[0])};
    const client=new LearnUsClient(auth,{settings,persistent});
    const cached=new LearnUsClient(auth,{settings,persistent});
    const cold=performance.now();
    await auth.ensureAuthenticated();
    result.coldMs=Math.round(performance.now()-cold);
    try{
      await client.listCourses(true);
      result.coursesMs=Math.round(performance.now()-cold);
      await cached.warmCache();
      const start=performance.now();
      if((await cached.listCourses(true)).cachedAt)result.cachedCoursesMs=Math.round(performance.now()-start);
    }catch(error){record('courses',error);}
    const warm=performance.now();
    try{
      await auth.ensureAuthenticated(auth.session.generation);
      result.warmMs=Math.round(performance.now()-warm);
    }catch(error){record('warm login',error);}
    if(result.warmMs!==undefined){
      const weeklyRoot=path.join(root,'weekly');
      const weekly=new LearnUsClient(auth,{settings,persistent:{...persistent,root:weeklyRoot}});
      try{
        const start=performance.now();
        const first=await weekly.getWeeklyTasks();
        result.weeklyMs=Math.round(performance.now()-start);
        result.weeklyWarnings=first.warnings.filter(warning=>/^[A-Z][A-Z0-9_]{1,79}$/.test(warning)).slice(0,20);
        const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(import.meta.url),'__bench-weekly-cache',mode,weeklyRoot],
          {timeout:120000,windowsHide:true,maxBuffer:4096});
        const restart=JSON.parse(stdout) as Timing;
        result.weeklyCache=restart.weeklyCache;
        result.cachedWeeklyMs=restart.cachedWeeklyMs;
        result.restartRequests=restart.restartRequests;
        if(restart.error)errors.push(restart.error);
      }catch(error){record('weekly tasks',error);}
      finally{
        const metrics=weekly.performanceMetrics();
        result.weeklyProfile=metrics.tools.get_weekly_tasks;
        result.queueLimit=metrics.concurrencyLimit;
        result.peakConcurrency=metrics.peakConcurrentRequests;
        result.throttled=metrics.throttledResponses;
      }
    }
  }catch(error){record('cold login',error);}
  finally{
    await auth.close().catch(()=>undefined);
    await verifyOwnedPath(root);
    if(path.dirname(path.resolve(root))===base)await rm(root,{recursive:true,force:true}).catch(()=>undefined);
  }
  if(errors.length)result.error=errors.join(' | ');
  emit(result);
  return 0;
}

async function benchLogin(args:string[]) {
  const {values}=parseArgs({args,options:{runs:{type:'string',default:'3'},concurrency:{type:'string'}},strict:true});
  const runs=Number(values.runs);
  if(!/^\d+$/.test(values.runs)||!Number.isSafeInteger(runs)||runs<1)throw new Error('INVALID_ARGUMENTS');
  const concurrency=maxConcurrentRequests(values.concurrency);
  if(values.concurrency!==undefined&&(!/^\d+$/.test(values.concurrency)||Number(values.concurrency)!==concurrency))
    throw new Error('INVALID_ARGUMENTS');
  const settings=productionSettings();
  await settings.load();
  if(!settings.account().pair)throw new Error('SETUP_REQUIRED');
  const samples:{mode:BenchMode;run:number;timing:Timing}[]=[];
  const spawn=promisify(execFile);
  for(let run=1;run<=runs;run++){
    const order:BenchMode[]=run%2?['browser','http']:['http','browser'];
    for(const mode of order){
      let timing:Timing;
      try {
        const {stdout}=await spawn(process.execPath,[fileURLToPath(import.meta.url),'__bench-login',mode],
          {timeout:240000,windowsHide:true,maxBuffer:16384,env:{...process.env,LEARNUS_MAX_CONCURRENT_REQUESTS:String(concurrency)}});
        timing=JSON.parse(stdout) as Timing;
      }catch{timing={error:'BENCH_LOGIN_FAILED'};}
      samples.push({mode,run,timing});
    }
  }
  const row=(mode:BenchMode,run:string,timing:Timing)=>({mode,run,
    'weekly cache':timing.weeklyCache??'',
    'restart requests':timing.restartRequests??'',
    'cold login ms':timing.coldMs??'—','warm login ms':timing.warmMs??'—',
    'cold through list_courses ms':timing.coursesMs??'—','cached list_courses ms':timing.cachedCoursesMs??'—',
    'cold weekly (empty disk) ms':timing.weeklyMs??'?','weekly after restart ms':timing.cachedWeeklyMs??'?',
    'peak concurrency':timing.peakConcurrency??'','final queue limit':timing.queueLimit??'','rate/server responses':timing.throttled??'',error:timing.error??''});
  const median=(values:number[])=>{
    const sorted=values.slice().sort((a,b)=>a-b),middle=Math.floor(sorted.length/2);
    return sorted.length?(sorted[Math.floor((sorted.length-1)/2)]+sorted[middle])/2:undefined;
  };
  const medians=(['browser','http'] as const).map(mode=>{
    const entries=samples.filter(sample=>sample.mode===mode).map(sample=>sample.timing);
    const field=(key:keyof Milliseconds)=>median(entries.flatMap(item=>item[key]===undefined?[]:[item[key]]));
    return row(mode,'median',{coldMs:field('coldMs'),warmMs:field('warmMs'),coursesMs:field('coursesMs'),
      cachedCoursesMs:field('cachedCoursesMs'),weeklyMs:field('weeklyMs'),cachedWeeklyMs:field('cachedWeeklyMs')});
  });
  console.table([...samples.map(({mode,run,timing})=>row(mode,String(run),timing)),...medians]);
  const stageRows=samples.flatMap(({mode,run,timing})=>{
    const profile=timing.weeklyProfile;
    if(!profile)return [];
    const row=(stage:string,value:Omit<typeof profile,'stages'|'counts'>)=>({mode,run,stage,calls:value.calls,requests:value.requests,
      'first start ms':Math.round(value.firstStartMs??0),'last finish ms':Math.round(value.lastFinishMs??value.elapsedMs),
      'total elapsed ms':Math.round(value.elapsedMs),'queue sum ms':Math.round(value.queueMs),
      'max queue ms':Math.round(value.maxQueueMs),'service sum ms':Math.round(value.serviceMs)});
    return [row('weekly total',profile),...Object.entries(profile.stages)
      .sort(([,a],[,b])=>(a.firstStartMs??0)-(b.firstStartMs??0)).map(([name,stage])=>row(name,stage))];
  });
  if(stageRows.length)console.table(stageRows);
  const decisions=samples.flatMap(({mode,run,timing})=>timing.weeklyProfile&&Object.keys(timing.weeklyProfile.counts).length?
    [{mode,run,...timing.weeklyProfile.counts}]:[]);
  if(decisions.length)console.table(decisions);
  const warnings=samples.flatMap(({mode,run,timing})=>timing.weeklyWarnings?.length?[{mode,run,warnings:timing.weeklyWarnings.join(', ')}]:[]);
  if(warnings.length)console.table(warnings);
  return samples.some(sample=>sample.timing.error)?1:0;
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
  const dataCache=purge?dataCachePath():undefined;
  if(purge&&failures)cleanup='registration_failed';
  if(purge&&values['dry-run']&&!failures)cleanup='planned';
  if(purge&&!failures&&!values['dry-run']){
    const remaining=(await installer.status()).some(client=>client.registered!==false);
    if(manifest&&remaining)throw new Error('LEARNUS_CLIENTS_STILL_REGISTERED');
    for(const target of targets??[])await verifyOwnedPath(target);
    await verifyOwnedPath(envFilePath());
    if(dataCache){
      await verifyOwnedPath(dataCache);
      await rm(dataCache,{recursive:true,force:true});
    }
    await unlink(envFilePath()).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new Error('PURGE_FAILED');});
    cleanup=manifest?await purgeManaged(manifest):'completed';
  }
  emit({clients:results,skipped:clients.filter(client=>!selected.includes(client)),
    ...(purge?{envFile:envFilePath(),dataCache,purge:cleanup,...(targets?{ownedPaths:targets}:{})}:{})});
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
  if(command==='snapshot'){
    const {values}=parseArgs({args,options:{out:{type:'string'},server:{type:'string'},from:{type:'string'},to:{type:'string'}},strict:true});
    if(!values.out)throw new Error('INVALID_ARGUMENTS');
    const result=await writeSnapshot(values.server??entry,values.out,{from:values.from,to:values.to});
    emit({entries:Object.keys(result.entries).length,uncovered:result.uncovered});
    return 0;
  }
  if(command==='cache'){
    if(args.length!==1||args[0]!=='clear')throw new Error('INVALID_ARGUMENTS');
    const settings=productionSettings();await settings.load();
    const account=cacheAccount(settings.account().pair?.[0]);
    if(!account)throw new Error('SETUP_REQUIRED');
    const cache=new DiskCache(dataCachePath());
    if(!await cache.warm(account))throw new Error('CACHE_UNAVAILABLE');
    await cache.clear(account);
    emit({cleared:true});
    return 0;
  }
  if(command==='bench-login')return benchLogin(args);
  if(command==='__bench-login'&&args.length===1&&(args[0]==='http'||args[0]==='browser'))return loginSample(args[0]);
  if(command==='__bench-weekly-cache'&&args.length===2&&(args[0]==='http'||args[0]==='browser'))return weeklyRestartSample(args[0],args[1]);
  if(command==='install'||command==='uninstall')return agentRegistration(command,args);
  if(args.length||command!=='setup'&&command!=='doctor')throw new Error('INVALID_ARGUMENTS');
  const settings=productionSettings();
  await settings.load();
  if(command==='setup'){
    const {id,password}=await promptCredentials();
    await settings.saveAccount(id,password);
    if(settings.get('loginMode')==='browser'&&!await browserAvailable(settings)&&settings.get('browserExecutablePath')===null){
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
  const expectsBrowser=settings.get('loginMode')==='browser';
  const loginResult=!status.setupRequired&&(!expectsBrowser||browserInstalled)?await login(settings):'not_run';
  const account=cacheAccount(settings.account().pair?.[0]);
  const dataCache=account?await new DiskCache(dataCachePath()).stats(account):{entries:0,bytes:0};
  emit({...status,dataCache,browserInstalled,login:loginResult,node:{path:process.execPath,version:process.version,
    source:manifest?.node.path===process.execPath?manifest.node.source:'system'},
    browser:{path:browserPath,source:manifest?.browser.path===browserPath?manifest.browser.source:
      settings.get('browserExecutablePath')?'configured':'playwright-cache'},
    clients:await createInstaller().status()});
  return status.setupRequired||expectsBrowser&&!browserInstalled||loginResult!=='success'?1:0;
}

try{process.exitCode=await main();}
catch(error){emit({error:code(error)});process.exitCode=1;}
