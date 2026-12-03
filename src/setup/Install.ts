import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { atomicWrite, optionalRead, platformPaths } from './EnvFile.js';

const exec=promisify(execFile);
export const clients=['claude','claude-code','codex'] as const;
export type ClientName=typeof clients[number];
export type Registration={command:string;args:string[]};
type Plan={next:string;backup:string;registered:boolean};
type RecordValue=Record<string,unknown>;
type Run=(file:string,args:string[])=>Promise<void>;

function object(value:unknown):RecordValue {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('INVALID_CLIENT_CONFIG');
  return value as RecordValue;
}

function cleanEntry(entry:RecordValue) {
  if(!entry.env||typeof entry.env!=='object'||Array.isArray(entry.env))return entry;
  const env={...entry.env as RecordValue};
  if(!Object.hasOwn(env,'LEARNUS_ID')&&!Object.hasOwn(env,'LEARNUS_PASSWORD'))return entry;
  delete env.LEARNUS_ID;
  delete env.LEARNUS_PASSWORD;
  if(Object.keys(env).length)return {...entry,env};
  const clean={...entry};delete clean.env;return clean;
}

export function jsonRegistration(text:string,entry?:Registration):Plan {
  let document:RecordValue;
  try{document=object(JSON.parse(text.replace(/^\uFEFF/,'')));}
  catch{throw new Error('INVALID_CLIENT_CONFIG');}
  const servers=document.mcpServers===undefined?{}:object(document.mcpServers);
  const previous=Object.hasOwn(servers,'learnus')?object(servers.learnus):undefined;
  const clean=previous?cleanEntry(previous):undefined;
  const backup=previous&&clean!==previous?JSON.stringify({...document,mcpServers:{...servers,learnus:clean}},null,2)+'\n':text;
  if(entry){
    const next:RecordValue={...clean,...entry};
    for(const key of ['url','headers'])delete next[key];
    if(next.type&&next.type!=='stdio')next.type='stdio';
    servers.learnus=next;
  }else if(previous)delete servers.learnus;
  else return {next:text,backup,registered:false};
  document.mcpServers=servers;
  return {next:JSON.stringify(document,null,2)+'\n',backup,registered:!!previous};
}

// Track arrays, inline tables and multiline strings so section-like text inside values
// cannot be mistaken for an MCP table boundary.
function tomlLines(text:string) {
  const lines=text.match(/[^\n]*\n|[^\n]+$/g)??[];
  let triple='',nesting=0;
  const top: boolean[]=[];
  for(const line of lines){
    top.push(!triple&&nesting===0);
    let quote='';
    for(let i=0;i<line.length;i++){
      const c=line[i];
      if(triple){
        if(triple==='"""'&&c==='\\'){i++;continue;}
        if(line.startsWith(triple,i)){i+=2;triple='';}
        continue;
      }
      if(quote){
        if(quote==='"'&&c==='\\')i++;
        else if(c===quote)quote='';
        continue;
      }
      if(c==='#')break;
      if(c==='"'||c==="'"){
        const marker=c.repeat(3);
        if(line.startsWith(marker,i)){triple=marker;i+=2;}else quote=c;
      }else if(c==='['||c==='{')nesting++;
      else if(c===']'||c==='}')nesting--;
    }
    if(nesting<0)throw new Error('INVALID_CLIENT_CONFIG');
  }
  if(triple||nesting)throw new Error('INVALID_CLIENT_CONFIG');
  return {lines,top};
}

function comparable(value:string) {
  const segments=value.match(/"(?:\\.|[^"])*"|'[^']*'|[\w-]+/g)??[];
  const keys=segments.map(segment=>segment[0]==='"'||segment[0]==="'"?segment.slice(1,-1):segment);
  return keys.some(key=>key.includes('.'))?value.trim():keys.join('.');
}

export function tomlRegistration(text:string,entry?:Registration):Plan {
  const {lines,top}=tomlLines(text);
  const headers=lines.flatMap((line,index)=>{
    if(!top[index])return [];
    const item=line.match(/^\s*\[\[?\s*(.+?)\s*\]\]?\s*(?:#.*)?$/);
    return item?[{path:comparable(item[1]),index,array:line.trimStart().startsWith('[[')}]:[];
  });
  const target='mcp_servers.learnus';
  const exact=headers.filter(header=>header.path===target);
  if(exact.length>1||exact[0]?.array)throw new Error('INVALID_CLIENT_CONFIG');
  let parent='';
  for(let i=0;i<lines.length;i++)if(top[i]){
    const header=headers.find(item=>item.index===i);
    if(header){parent=header.path;continue;}
    const assignment=lines[i].match(/^\s*([^#=]+?)\s*=/);
    if(!assignment)continue;
    const key=comparable(assignment[1]);
    if((!parent&&(key===target||key.startsWith(target+'.')||key==='mcp_servers'))||
      (parent==='mcp_servers'&&(key==='learnus'||key.startsWith('learnus.'))))
      throw new Error('UNSUPPORTED_CODEX_CONFIG_LAYOUT');
  }
  const eol=text.includes('\r\n')?'\r\n':'\n';
  const result=[...lines],backup=[...lines];
  let changed=false;
  for(const [index,section] of headers.entries()){
    if(section.path!==target&&!section.path.startsWith(target+'.'))continue;
    const end=headers[index+1]?.index??lines.length;
    const redact=(start:number,last:number)=>{for(let i=start;i<last;i++)backup[i]='';};
    const remove=(start:number,last:number)=>{for(let i=start;i<last;i++)result[i]='';changed=true;};
    if(!entry||section.path===target+'.env'||section.path===target+'.http_headers'){
      if(section.path===target+'.env'){
        for(let i=section.index+1;i<end;i++)if(/^\s*["']?LEARNUS_(?:ID|PASSWORD)["']?\s*=/.test(lines[i])){
          const next=top.findIndex((value,j)=>j>i&&value);
          redact(i,next<0?end:Math.min(end,next));
        }
      }
      if(section.path!==target||!entry)remove(section.index,end);
    }
    if(section.path!==target)continue;
    for(let i=section.index+1;i<end;i++)if(top[i]){
      const key=lines[i].match(/^\s*["']?([\w-]+)["']?\s*=/)?.[1];
      if(!key||!['command','args','url','http_headers','env'].includes(key))continue;
      const next=top.findIndex((value,j)=>j>i&&value),last=next<0?end:Math.min(end,next);
      if(key==='env'&&/LEARNUS_(?:ID|PASSWORD)\s*["']?\s*=/.test(lines.slice(i,last).join('')))redact(i,last);
      if(entry)remove(i,last);
    }
  }
  if(entry){
    const body='command = '+JSON.stringify(entry.command)+eol+'args = '+JSON.stringify(entry.args)+eol;
    if(exact.length){
      const index=exact[0].index;
      result[index]+= (result[index].endsWith('\n')?'':eol)+body;
    }else{
      const original=result.join('');
      result.push(original&&!original.endsWith('\n')?eol:'',original?eol:'','['+target+']'+eol,body);
    }
  }
  return {next:entry||changed?result.join(''):text,backup:backup.join(''),registered:exact.length>0};
}

async function exists(file:string) {return access(file).then(()=>true,()=>false);}

export async function executable(name:string,env=process.env) {
  const empty=process.platform==='win32'?['.exe','.cmd','.bat']:[''];
  for(const directory of (env.PATH??env.Path??'').split(path.delimiter).filter(Boolean))
    for(const ext of empty){
      const file=path.resolve(directory.replace(/^"|"$/g,''),name+ext);
      try{if((await stat(file)).isFile()){await access(file,constants.X_OK);return file;}}catch{/* Try the next path entry. */}
    }
}

export async function runInstallerCommand(file:string,args:string[]) {
  const env={...process.env} as NodeJS.ProcessEnv;
  for(const key of ['LEARNUS_ID','LEARNUS_PASSWORD','DEBUG','PWDEBUG','NODE_DEBUG'])delete env[key];
  if(process.platform==='win32'&&/\.(?:cmd|bat)$/i.test(file)){
    env.LEARNUS_INSTALL_EXECUTABLE=file;env.LEARNUS_INSTALL_ARGS=JSON.stringify(args);
    const command="$a=@($env:LEARNUS_INSTALL_ARGS | ConvertFrom-Json); & $env:LEARNUS_INSTALL_EXECUTABLE @a; exit $LASTEXITCODE";
    file=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    args=['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')];
  }
  try{await exec(file,args,{env,windowsHide:true,maxBuffer:1048576,timeout:180000});}
  catch{throw new Error('CLIENT_COMMAND_FAILED');}
}

type Machine={paths:ReturnType<typeof platformPaths>;find:(name:string)=>Promise<string|undefined>;run:Run;entry:Registration};
export class ClientInstaller {
  constructor(private readonly machine:Machine) {}
  private file(client:ClientName) {return this.machine.paths[client==='claude-code'?'claudeCode':client];}

  async status() {
    return Promise.all(clients.map(async client=>{
      const location=this.file(client);
      const text=await optionalRead(location).catch(()=>undefined);
      const installed=client==='claude-code'?!!await this.machine.find('claude'):
        text!==undefined||await exists(path.dirname(location))||client==='codex'&&!!await this.machine.find('codex');
      let registered:boolean|null=false;
      if(text!==undefined)try{
        registered=(client==='codex'?tomlRegistration(text):jsonRegistration(text)).registered;
      }catch{registered=null;}
      return {client,location,installed,registered};
    }));
  }

  async change(client:ClientName,install:boolean,dryRun:boolean) {
    const location=this.file(client),previous=await optionalRead(location);
    const entry=install?this.machine.entry:undefined;
    const plan=client==='codex'?tomlRegistration(previous??'',entry):jsonRegistration(previous??'{}',entry);
    const action=install?(plan.registered?'update':'add'):plan.registered?'remove':'unchanged';
    const backup=previous===undefined?undefined:location+'.bak';
    const result={client,location,action,dryRun,...(backup&&action!=='unchanged'?{backup}:{})};
    const launcher=client==='claude-code'?await this.machine.find('claude'):undefined;
    if(client==='claude-code'&&!launcher&&action!=='unchanged')throw new Error('CLAUDE_CODE_NOT_FOUND');
    if(dryRun||action==='unchanged')return result;
    if(backup)await atomicWrite(backup,plan.backup,'private');
    if(!launcher)await atomicWrite(location,plan.next,'preserve');
    else try{
      if(plan.registered)await this.machine.run(launcher,['mcp','remove','--scope','user','learnus']);
      if(entry)await this.machine.run(launcher,['mcp','add','--scope','user','learnus','--',entry.command,...entry.args]);
    }catch(error){
      if(previous!==undefined)await atomicWrite(location,plan.backup,'preserve').catch(()=>undefined);
      throw error;
    }
    return result;
  }
}
