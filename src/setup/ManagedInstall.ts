import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { z } from 'zod';
import { atomicWrite, optionalRead } from './EnvFile.js';
import { executable } from './Install.js';

const exec=promisify(execFile),require=createRequire(import.meta.url);
const nodeRelease=/^node-v\d+\.\d+\.\d+-(?:win|darwin|linux)-(?:x64|arm64)$/;
const browserDirectory=/^(?:chromium|chromium_headless_shell|ffmpeg|winldd)-\d+$/;
const manifestSchema=z.strictObject({
  format:z.literal(1),
  node:z.strictObject({source:z.enum(['system','bundled']),path:z.string(),version:z.string()}),
  nodeDirectories:z.array(z.string().regex(nodeRelease)),
  browser:z.strictObject({source:z.enum(['system','configured','cached','bundled']),path:z.string()}),
  browserDirectories:z.array(z.string()),
});
export type InstallManifest=z.infer<typeof manifestSchema>;

export function installRoot(env=process.env,platform=process.platform,home=os.homedir()) {
  return platform==='win32'?path.win32.join(env.LOCALAPPDATA||path.win32.join(home,'AppData','Local'),'LearnUS-MCP'):
    path.posix.join(home,'.learnus-mcp');
}

export function browserCache(env=process.env,platform=process.platform,home=os.homedir()) {
  if(platform==='win32')return path.win32.join(env.LOCALAPPDATA||path.win32.join(home,'AppData','Local'),'ms-playwright');
  if(platform==='darwin')return path.posix.join(home,'Library','Caches','ms-playwright');
  return path.posix.join(env.XDG_CACHE_HOME||path.posix.join(home,'.cache'),'ms-playwright');
}

export async function readManifest(root=installRoot()):Promise<InstallManifest|undefined> {
  const raw=await optionalRead(path.join(root,'manifest.json'));
  if(raw===undefined)return;
  const parsed=manifestSchema.safeParse(JSON.parse(raw));
  if(!parsed.success)throw new Error('INVALID_INSTALL_MANIFEST');
  return parsed.data;
}

export async function writeManifest(root:string,manifest:InstallManifest) {
  await atomicWrite(path.join(root,'manifest.json'),JSON.stringify(manifestSchema.parse(manifest),null,2)+'\n');
}

export function browserCandidates(env=process.env,platform=process.platform,home=os.homedir()) {
  if(platform==='win32'){
    const dirs=[...new Set([env.LOCALAPPDATA,env.ProgramFiles,env['ProgramFiles(x86)'],env.ProgramW6432].filter((dir):dir is string=>!!dir))];
    return [
      ['chrome','Google/Chrome/Application/chrome.exe'],['msedge','Microsoft/Edge/Application/msedge.exe'],['chromium','Chromium/Application/chrome.exe'],
    ].map(([name,relative])=>({commands:[name],paths:dirs.map(dir=>path.win32.join(dir,...relative.split('/')))}));
  }
  if(platform==='darwin')return ['Google Chrome','Microsoft Edge','Chromium'].map(name=>({commands:[],
    paths:['/Applications',path.posix.join(home,'Applications')].map(dir=>path.posix.join(dir,name+'.app','Contents','MacOS',name)),
  }));
  return [
    {commands:['google-chrome','google-chrome-stable'],paths:['/opt/google/chrome/chrome']},
    {commands:['microsoft-edge','microsoft-edge-stable'],paths:['/opt/microsoft/msedge/msedge']},
    {commands:['chromium','chromium-browser'],paths:['/snap/bin/chromium']},
  ];
}

export async function isExecutable(file:string) {
  try{if(!(await stat(file)).isFile())return false;await access(file,constants.X_OK);return true;}
  catch{return false;}
}

export async function findSystemBrowser(candidates=browserCandidates(),exists=isExecutable,find=executable) {
  for(const product of candidates){
    for(const file of product.paths)if(await exists(file))return file;
    for(const command of product.commands){const file=await find(command);if(file)return file;}
  }
}

export function chromiumDownloads(output:string,cache=browserCache()) {
  const plans:{directory:string;url:string}[]=[];
  let directory:string|undefined;
  for(const line of output.split(/\r?\n/)){
    const location=line.match(/^\s*Install location:\s*(.+?)\s*$/)?.[1];
    if(location){
      const expected=path.resolve(location);
      directory=path.dirname(expected)===path.resolve(cache)&&browserDirectory.test(path.basename(expected))?expected:undefined;
    }
    const url=line.match(/^\s*Download url:\s*(https:\/\/\S+)\s*$/i)?.[1];
    if(url&&directory){plans.push({directory,url});directory=undefined;}
  }
  return plans;
}

export async function playwrightInstall(args:string[],cache=browserCache()) {
  const cli=path.join(path.dirname(require.resolve('playwright/package.json')),'cli.js');
  const env:NodeJS.ProcessEnv={...process.env,PLAYWRIGHT_BROWSERS_PATH:cache,PLAYWRIGHT_SKIP_BROWSER_GC:'1'};
  for(const key of ['LEARNUS_ID','LEARNUS_PASSWORD','DEBUG','PWDEBUG','NODE_DEBUG'])delete env[key];
  try{return (await exec(process.execPath,[cli,'install',...args],{env,windowsHide:true,timeout:300000,maxBuffer:1048576})).stdout;}
  catch{throw new Error('CHROMIUM_INSTALL_FAILED');}
}

export async function downloadSize(url:string) {
  const curl=await executable('curl');
  if(!curl)return 'unknown';
  const {stdout}=await exec(curl,['-fsSIL','--proto','=https','--max-time','8',url],{windowsHide:true}).catch(()=>({stdout:''}));
  const size=[...stdout.matchAll(/^content-length:[ \t]*(\d+)[ \t]*\r?$/gmi)].at(-1)?.[1];
  return size?`${(Number(size)/1024**2).toFixed(1)} MiB`: 'unknown';
}

function posixQuote(value:string) {return "'"+value.replaceAll("'","'\\''")+"'";}
export function launcher(node:string,cli:string,platform=process.platform) {
  if(platform==='win32'){
    if(/["\r\n]/.test(node+cli))throw new Error('INVALID_LAUNCHER_PATH');
    const quote=(value:string)=>'"'+value.replaceAll('%','%%')+'"';
    return '@echo off\r\nsetlocal DisableDelayedExpansion\r\n'+quote(node)+' '+quote(cli)+' %*\r\n';
  }
  return '#!/bin/sh\nexec '+posixQuote(node)+' '+posixQuote(cli)+' "$@"\n';
}

export function ownedPaths(manifest:InstallManifest,root:string,cache=browserCache()) {
  const browsers=manifest.browserDirectories.map(directory=>path.resolve(directory)).filter(directory=>
    path.dirname(directory)===path.resolve(cache)&&browserDirectory.test(path.basename(directory)));
  if(browsers.length!==manifest.browserDirectories.length||manifest.nodeDirectories.some(directory=>!nodeRelease.test(directory)))
    throw new Error('INVALID_INSTALL_MANIFEST');
  return [...new Set([...browsers,path.join(root,'app'),path.join(root,'bin',process.platform==='win32'?'learnus-mcp.cmd':'learnus-mcp'),
    ...manifest.nodeDirectories.map(directory=>path.join(root,'node',directory))])];
}

export async function verifyOwnedPath(file:string) {
  const info=await lstat(file).catch(error=>{
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    return undefined;
  });
  const canonical=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
  if(info&&(info.isSymbolicLink()||canonical(await realpath(file))!==canonical(path.resolve(file))))
    throw new Error('INSTALL_PATH_REDIRECTED');
}

export async function purgeManaged(manifest:InstallManifest,root=installRoot()) {
  const targets=ownedPaths(manifest,root);
  for(const file of targets)await verifyOwnedPath(file);
  const marker=path.join(root,'manifest.json');
  await verifyOwnedPath(marker);
  if(process.platform!=='win32'){
    for(const file of [...targets,marker])await rm(file,{recursive:true,force:true});
    return 'completed';
  }
  const script=`$ErrorActionPreference='Stop'
Wait-Process -Id ([int]$env:LEARNUS_PURGE_PARENT) -ErrorAction SilentlyContinue
$files=@(ConvertFrom-Json $env:LEARNUS_PURGE_TARGETS)
foreach($file in $files) {
  $item=Get-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
  if($null -eq $item) { continue }
  if($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
  Remove-Item -LiteralPath $file -Recurse -Force
}`;
  const shell=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const env:NodeJS.ProcessEnv={...process.env,LEARNUS_PURGE_PARENT:String(process.pid),LEARNUS_PURGE_TARGETS:JSON.stringify([...targets,marker])};
  delete env.LEARNUS_ID;delete env.LEARNUS_PASSWORD;
  await new Promise<void>((resolve,reject)=>{
    const child=spawn(shell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
      {env,detached:true,stdio:'ignore',windowsHide:true});
    child.once('error',()=>reject(new Error('PURGE_FAILED')));
    child.once('spawn',()=>{child.unref();resolve();});
  });
  return 'scheduled';
}
