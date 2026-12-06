import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec=promisify(execFile);
export function platformPaths(env=process.env,platform=process.platform,home=os.homedir()) {
  const paths=platform==='win32'?path.win32:path.posix;
  const configRoot=platform==='win32'?env.APPDATA||paths.join(home,'AppData','Roaming'):
    platform==='darwin'?paths.join(home,'Library','Application Support'):
      env.XDG_CONFIG_HOME&&paths.isAbsolute(env.XDG_CONFIG_HOME)?env.XDG_CONFIG_HOME:paths.join(home,'.config');
  const config=paths.join(configRoot,platform==='linux'?'learnus-mcp':'LearnUS-MCP');
  const fallback=paths.join(home,'.config');
  return {config,home,configRoot,
    legacy:paths.join(platform==='win32'?configRoot:env.XDG_CONFIG_HOME||fallback,'LearnUS-MCP','config.json'),
    claude:paths.join(platform==='linux'?fallback:configRoot,'Claude','claude_desktop_config.json'),
    claudeCode:paths.join(env.CLAUDE_CONFIG_DIR||home,'.claude.json'),
    codex:paths.join(env.CODEX_HOME||paths.join(home,'.codex'),'config.toml')};
}

export function expandHome(value:string,home=os.homedir()) {
  return /^~(?:[/\\]|$)/.test(value)?path.join(home,value.slice(1)):value;
}

export function envFilePath(env=process.env,platform=process.platform,home=os.homedir()) {
  const paths=platform==='win32'?path.win32:path.posix;
  const override=env.LEARNUS_ENV_FILE;
  return override?paths.resolve(/^~(?:[/\\]|$)/.test(override)?paths.join(home,override.slice(1)):override):
    paths.join(platformPaths(env,platform,home).config,'.env');
}

export function dataCachePath(env=process.env,platform=process.platform,home=os.homedir()) {
  if(platform==='win32')return path.win32.join(env.LOCALAPPDATA||path.win32.join(home,'AppData','Local'),'LearnUS-MCP','cache');
  if(platform==='darwin')return path.posix.join(home,'Library','Caches','LearnUS-MCP');
  const base=env.XDG_CACHE_HOME;
  return path.posix.join(base&&path.posix.isAbsolute(base)?base:path.posix.join(home,'.cache'),'learnus-mcp');
}

type Entry={key:string;value?:string;start:number;end:number};

export function parseEnvDocument(text:string) {
  const entries:Entry[]=[],values=new Map<string,string>(),invalid=new Set<string>();
  const assignment=/^[\t \uFEFF]*(?:export[\t ]+)?([A-Za-z_][A-Za-z_0-9]*)[\t ]*=[\t ]*/gm;
  for(let match:RegExpExecArray|null;(match=assignment.exec(text));){
    const key=match[1],start=assignment.lastIndex,quote=text[start];
    let end=start,value:string|undefined;
    if(quote==='"'||quote==="'"||quote==='`'){
      end=start+1;
      for(;end<text.length&&text[end]!==quote;end++)
        if(quote==='"'&&text[end]==='\\')end++;
      if(end<text.length){
        end++;
        const raw=text.slice(start+1,end-1);
        value=quote==='"'?raw.replace(/\\(["\\nrtbf]|u[\da-fA-F]{4})/g,(escape,code:string)=>{
          if(code==='\\')return '\\';
          return JSON.parse('"'+escape+'"') as string;
        }):raw;
        const tail=text.slice(end).match(/^[^\r\n]*/)?.[0]??'';
        if(!/^[\t ]*(?:#.*)?$/.test(tail))value=undefined;
      }else end=start+(text.slice(start).match(/^[^\r\n]*/)?.[0].length??0);
    }else{
      const raw=text.slice(start).match(/^[^\r\n#]*/)?.[0].trimEnd()??'';
      end=start+raw.length;
      value=raw;
    }
    entries.push({key,value,start,end});
    if(value===undefined){invalid.add(key);values.delete(key);}
    else values.set(key,value);
    // Quoted multiline values may themselves contain text resembling assignments.
    assignment.lastIndex=Math.max(assignment.lastIndex,end);
  }
  return {entries,values,invalid};
}

export function patchEnvDocument(text:string,changes:Record<string,string>) {
  const pending=new Set(Object.keys(changes));
  const encode=(value:string)=>value===''||/^[\p{L}\d_~./:\\-]+$/u.test(value)?value:JSON.stringify(value);
  for(const {key,start,end} of parseEnvDocument(text).entries.reverse()){
    if(!Object.hasOwn(changes,key))continue;
    const value=encode(changes[key]);
    const gap=value&&start===end&&text[end]==='#'?' ':'';
    text=text.slice(0,start)+value+gap+text.slice(end);
    pending.delete(key);
  }
  if(pending.size){
    const eol=text.includes('\r\n')?'\r\n':'\n';
    if(text&&!text.endsWith('\n'))text+=eol;
    for(const key of pending)text+=key+'='+encode(changes[key])+eol;
  }
  return text;
}

async function windowsPowerShell(program:string,extra:NodeJS.ProcessEnv={}) {
  const powershell=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const env={...process.env,...extra};
  delete env.LEARNUS_ID;
  delete env.LEARNUS_PASSWORD;
  const {stdout}=await exec(powershell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(program,'utf16le').toString('base64')],
    {env,windowsHide:true,timeout:15000});
  return stdout.trim();
}

let documentsLookup:Promise<string|undefined>|undefined;
export function windowsDocuments() {
  documentsLookup??=windowsPowerShell("[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath('MyDocuments')")
    .then(folder=>folder&&path.isAbsolute(folder)?folder:undefined,()=>undefined);
  return documentsLookup;
}

async function windowsAcl(file:string,write:boolean,directory=false) {
  const api=directory?'Directory':'File';
  const inheritance=directory?"'ContainerInherit,ObjectInherit','None',":'';
  const program=`$ErrorActionPreference='Stop'
$file=$env:LEARNUS_ACL_FILE
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=[System.IO.${api}]::GetAccessControl($file)
if ($env:LEARNUS_ACL_WRITE -eq '1') {
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { $acl.SetOwner($sid) }
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($rule in @($acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]))) { $acl.RemoveAccessRuleAll($rule) }
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl',${inheritance}'Allow'))
  [System.IO.${api}]::SetAccessControl($file,$acl)
  $acl=[System.IO.${api}]::GetAccessControl($file)
}
$owner=$acl.GetOwner([Security.Principal.SecurityIdentifier])
$other=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {
  $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -ne $sid.Value
})
$elevated=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$ownerOk=$owner.Value -eq $sid.Value -or ($elevated -and $owner.Value -eq 'S-1-5-32-544')
$open=-not $ownerOk -or $other.Count -ne 0
if ($env:LEARNUS_ACL_WRITE -eq '1' -and ($open -or !$acl.AreAccessRulesProtected)) { exit 1 }
if ($open) {
  'OPEN'
} else {
  'PRIVATE'
}`;
  const stdout=await windowsPowerShell(program,{LEARNUS_ACL_FILE:file,LEARNUS_ACL_WRITE:write?'1':'0'})
    .catch(()=>{throw new Error('ENV_FILE_ACL_UNAVAILABLE');});
  return stdout==='OPEN';
}

export async function envPermissionsOpen(file:string) {
  const info=await stat(file);
  return os.platform()==='win32'?windowsAcl(file,false,info.isDirectory()):(info.mode&0o077)!==0;
}

export async function privateCacheDirectory(directory:string) {
  await mkdir(directory,{recursive:true,mode:0o700});
  const info=await lstat(directory);
  const canonical=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
  // Resolve the parent first so system aliases (macOS /var -> /private/var, Windows 8.3 names) are accepted,
  // while the cache directory itself must not be a link or junction.
  const resolved=path.resolve(directory),expected=path.join(await realpath(path.dirname(resolved)),path.basename(resolved));
  if(!info.isDirectory()||info.isSymbolicLink()||canonical(await realpath(directory))!==canonical(expected)||
      process.getuid&&process.getuid()!==info.uid)throw new Error('CACHE_PATH_REDIRECTED');
  if(process.platform==='win32')await windowsAcl(directory,true,true);
  else if((info.mode&0o777)!==0o700)await chmod(directory,0o700);
}
async function preserveWindowsAcl(file:string,temporary:string) {
  await windowsPowerShell(`$ErrorActionPreference='Stop'
$sections=[Security.AccessControl.AccessControlSections]::Access
$target=[IO.File]::GetAccessControl($env:LEARNUS_TARGET_FILE)
$temp=[IO.File]::GetAccessControl($env:LEARNUS_TEMP_FILE)
$access=$target.GetSecurityDescriptorSddlForm($sections)
$changeAccess=$temp.GetSecurityDescriptorSddlForm($sections) -ne $access
$sidType=[Security.Principal.SecurityIdentifier]
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$keepUserOwner=$target.GetOwner($sidType).Value -eq $sid.Value
$changeOwner=$keepUserOwner -and $temp.GetOwner($sidType).Value -ne $sid.Value
if ($changeAccess) { $temp.SetSecurityDescriptorSddlForm($access,$sections) }
if ($changeOwner) { $temp.SetOwner($sid) }
if ($changeAccess -or $changeOwner) {
  [IO.File]::SetAccessControl($env:LEARNUS_TEMP_FILE,$temp)
  $temp=[IO.File]::GetAccessControl($env:LEARNUS_TEMP_FILE)
  if ($temp.GetSecurityDescriptorSddlForm($sections) -ne $access -or ($keepUserOwner -and $temp.GetOwner($sidType).Value -ne $sid.Value)) { exit 1 }
}`,{LEARNUS_TEMP_FILE:temporary,LEARNUS_TARGET_FILE:file});
}

export async function atomicWrite(file:string,text:string,permissions?:'private'|'preserve') {
  const directory=path.dirname(file),temporary=path.join(directory,'.learnus-'+randomUUID()+'.tmp');
  const windows=os.platform()==='win32';
  const existing=permissions==='preserve'?await stat(file).catch(error=>{
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
  }):undefined;
  await mkdir(directory,{recursive:true,mode:0o700});
  try{
    await writeFile(temporary,'',{flag:'wx',mode:0o600});
    if(permissions==='private'&&windows)await windowsAcl(temporary,true);
    if(windows&&existing)await preserveWindowsAcl(file,temporary);
    await writeFile(temporary,text,'utf8');
    if(!windows&&permissions)await chmod(temporary,existing?existing.mode&0o777:0o600);
    if(windows&&existing){
      await windowsPowerShell("$ErrorActionPreference='Stop'; [IO.File]::Replace($env:LEARNUS_TEMP_FILE,$env:LEARNUS_TARGET_FILE,[NullString]::Value)",
        {LEARNUS_TEMP_FILE:temporary,LEARNUS_TARGET_FILE:file});
    }else await rename(temporary,file);
  }finally{await unlink(temporary).catch(()=>undefined);}
}

export async function optionalRead(file:string) {
  try{return await readFile(file,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
}

export function documentsFolder(home=os.homedir(),linux=process.platform==='linux',xdgConfig?:string,locations='') {
  if(linux){
    if(xdgConfig){
      const folder=expandHome(xdgConfig,home).replace(/^\$HOME(?=\/|$)/,()=>home);
      if(path.isAbsolute(folder))return path.normalize(folder);
    }
    const value=locations.match(/^\s*XDG_DOCUMENTS_DIR\s*=\s*"([^"]+)"\s*$/m)?.[1];
    if(value){
      const expanded=value.replace(/^\$HOME(?=\/|$)/,()=>home);
      if(path.isAbsolute(expanded))return path.normalize(expanded);
    }
  }
  return path.join(home,'Documents');
}
