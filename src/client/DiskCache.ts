import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rmdir, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, privateCacheDirectory } from '../setup/EnvFile.js';
import { seoulTimestamp } from '../normalize.js';

const version=3,day=86400000;
const sensitive=/^(?:html|rawHtml|rawResponse|headers|cookies?|sesskey|sessionKey|token|credentials?|password|fileId)$/i;
const accountPattern=/^[a-f0-9]{64}$/;
const cacheFile=/^v\d+-(?:20\d{2}-(?:[12]|winter|summer)|archive)-[a-z0-9-]+-[a-f0-9]{64}\.json$/;
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
export const cacheAccount=(id:string|undefined)=>id?digest(id):undefined;
export function cacheSemester(now:number) {
  const [year,month]=seoulTimestamp(now).slice(0,7).split('-').map(Number);
  return month<3?`${year-1}-winter`:month<7?`${year}-1`:month<9?`${year}-summer`:`${year}-2`;
}
type Envelope={version:number;storedAt:number;expiresAt:number;courseId?:number;value:object};
type Policy={freshMs:number;maxAgeMs:number;refresh?:boolean;revalidateOnFirstRead?:boolean;courseId?:number};
type Result<T>={value:T;cachedAt?:string;stale?:boolean};
type Limits={bytes:number;entries:number};

function sanitized(key:string,value:unknown) {
  if(sensitive.test(key))return undefined;
  if(key==='url'&&typeof value==='string'&&URL.canParse(value)){
    const url=new URL(value);
    url.username='';url.password='';
    for(const name of [...url.searchParams.keys()])if(sensitive.test(name))url.searchParams.delete(name);
    return url.href;
  }
  return value;
}
async function linkFree(file:string) {
  const info=await lstat(file).catch(()=>undefined);
  return info&&!info.isSymbolicLink()?info:undefined;
}

export class DiskCache {
  private ready?:Promise<boolean>;
  private pending=Promise.resolve();
  private readonly revisions=new Map<string,number>();
  private readonly flights=new Map<string,Promise<object>>();
  private readonly seen=new Set<string>();
  private maintenanceAt=-Infinity;
  private owner?:string;
  constructor(private readonly root:string,private readonly now=Date.now,
    private readonly limits:Limits={bytes:20*1024*1024,entries:600}) {}
  private directory(account:string){return path.join(this.root,account);}
  private file(account:string,key:string){
    return path.join(this.directory(account),`v${version}-${cacheSemester(this.now())}-${key.split(':',1)[0]}-${digest(key)}.json`);
  }
  private enqueue(action:()=>Promise<void>) {
    this.pending=this.pending.then(action).catch(()=>undefined);
    return this.pending;
  }
  async warm(account:string) {
    if(!accountPattern.test(account))return false;
    this.ready??=privateCacheDirectory(this.root).then(()=>true,()=>false);
    if(!await this.ready)return false;
    const directory=this.directory(account);
    await mkdir(directory,{mode:0o700}).catch(()=>undefined);
    const info=await linkFree(directory);
    return !!info?.isDirectory()&&(process.platform==='win32'||(info.mode&0o077)===0&&(!process.getuid||info.uid===process.getuid()));
  }
  private async read<T>(file:string):Promise<(Envelope&{value:T})|undefined> {
    try{
      const info=await linkFree(file);
      if(!info?.isFile()||process.platform!=='win32'&&((info.mode&0o077)!==0||process.getuid&&process.getuid()!==info.uid))return;
      const item=JSON.parse(await readFile(file,'utf8')) as Envelope&{value:T};
      if(item.version===version&&Number.isFinite(item.storedAt)&&item.storedAt<=this.now()&&
        item.expiresAt>this.now()&&item.value&&typeof item.value==='object'&&!Array.isArray(item.value))return item;
    }catch{/* Expired, damaged, or older formats are cache misses. */}
  }
  async peek<T extends object>(account:string,key:string){
    if(!await this.warm(account))return;
    await this.pending;
    const file=this.file(account,key),item=await this.read<T>(file);
    if(item)await this.touch(file);
    return item?.value;
  }
  async finishRefreshes():Promise<void>{
    await Promise.all(this.flights.values());
  }
  private async touch(file:string) {
    const info=await linkFree(file);
    // mtime marks the last use: reading a file can move atime on relatime/APFS volumes, but never mtime.
    if(info?.isFile())await utimes(file,info.atime,new Date(this.now())).catch(()=>undefined);
  }
  async get<T extends object>(account:string,key:string,policy:Policy,load:(background:boolean,previous?:T)=>Promise<T>,
    keep:(value:T)=>boolean=()=>true,current=()=>true):Promise<Result<T>> {
    if(policy.maxAgeMs<=0||!await this.warm(account))return {value:await load(false)};
    if(this.owner!==account||this.now()-this.maintenanceAt>=day)await this.cleanup(account);
    await this.pending;
    const file=this.file(account,key),scope=account+':'+key.split(':',1)[0],revision=this.revisions.get(scope)??0;
    const loadOnce=(background:boolean,previous?:T)=>{
      const flightKey=file+':'+revision+(policy.refresh?':force':'');
      const existing=this.flights.get(flightKey);
      if(existing)return existing as Promise<T>;
      const ordinary=policy.refresh?this.flights.get(file+':'+revision):undefined;
      const work=Promise.resolve(ordinary).catch(()=>undefined).then(()=>load(background,previous)).then(async value=>{
        if(!keep(value)||!current())return value;
        await this.enqueue(async()=>{
          if((this.revisions.get(scope)??0)!==revision||!current()||file!==this.file(account,key))return;
          const storedAt=this.now(),expiresAt=storedAt+Math.min(policy.maxAgeMs,day);
          const json=JSON.stringify({version,storedAt,expiresAt,courseId:policy.courseId,value},sanitized);
          if(Buffer.byteLength(json)>this.limits.bytes)return;
          await atomicWrite(file,json);
          await this.touch(file);
          await this.prune(account);
        });
        return value;
      }).finally(()=>{this.flights.delete(flightKey);});
      this.flights.set(flightKey,work);
      return work;
    };
    const first=!this.seen.has(file);
    this.seen.add(file);
    if(!policy.refresh){
      const entry=await this.read<T>(file);
      if(entry&&current()&&(this.revisions.get(scope)??0)===revision){
        await this.touch(file);
        const cachedAt=seoulTimestamp(entry.storedAt),age=this.now()-entry.storedAt;
        if(age<policy.freshMs&&!(first&&policy.revalidateOnFirstRead))return {value:entry.value,cachedAt};
        if(age<policy.maxAgeMs){
          void loadOnce(true,entry.value).catch(()=>undefined);
          return {value:entry.value,cachedAt,stale:true};
        }
      }
    }
    return {value:await loadOnce(false)};
  }
  private async prune(account:string,courseIds?:ReadonlySet<number>) {
    const directory=this.directory(account),prefix=`v${version}-${cacheSemester(this.now())}-`;
    const names=await readdir(directory).catch(()=>[]);
    const rows=await Promise.all(names.filter(name=>cacheFile.test(name)).map(async name=>{
      const file=path.join(directory,name),info=await linkFree(file);
      if(!info?.isFile())return;
      const entry=name.startsWith(prefix)?await this.read(file):undefined;
      if(!entry||courseIds&&entry.courseId!==undefined&&!courseIds.has(entry.courseId)){
        await unlink(file).catch(()=>undefined);return;
      }
      return {file,size:info.size,lastUsed:Math.max(info.mtimeMs,entry.storedAt)};
    }));
    const active=rows.filter(row=>row!==undefined).sort((a,b)=>a.lastUsed-b.lastUsed||a.file.localeCompare(b.file));
    let size=active.reduce((sum,row)=>sum+row.size,0),count=active.length;
    for(const row of active){
      if(size<=this.limits.bytes&&count<=this.limits.entries)break;
      await unlink(row.file).catch(()=>undefined);
      size-=row.size;count--;
    }
  }
  async cleanup(account:string,courseIds?:ReadonlySet<number>) {
    if(!await this.warm(account))return;
    this.owner=account;this.maintenanceAt=this.now();
    await this.enqueue(async()=>{
      for(const other of await readdir(this.root)){
        if(other===account||!accountPattern.test(other))continue;
        await this.removeAccount(other);
      }
      await this.prune(account,courseIds);
    });
  }
  private async removeAccount(account:string){
    const directory=this.directory(account);
    if(!(await linkFree(directory))?.isDirectory())return;
    for(const name of await readdir(directory))if(cacheFile.test(name)){
      const target=path.join(directory,name);
      if((await linkFree(target))?.isFile())await unlink(target).catch(()=>undefined);
    }
    await rmdir(directory).catch(()=>undefined);
  }
  async stats(account:string) {
    if(!await this.warm(account))return {entries:0,bytes:0};
    await this.pending;
    const directory=this.directory(account);
    const rows=await Promise.all((await readdir(directory)).filter(name=>cacheFile.test(name))
      .map(name=>linkFree(path.join(directory,name))));
    const files=rows.filter(info=>info?.isFile());
    return {entries:files.length,bytes:files.reduce((sum,info)=>sum+(info?.size??0),0)};
  }
  async clear(account:string) {
    if(!await this.warm(account))return;
    const scopes=[...this.flights.keys()].filter(key=>key.startsWith(this.directory(account)+path.sep));
    for(const flight of scopes){
      const match=path.basename(flight).match(/^v\d+-20\d{2}-(?:[12]|summer|winter)-([a-z0-9-]+)-[a-f0-9]{64}\.json/);
      if(match){const scope=account+':'+match[1];this.revisions.set(scope,(this.revisions.get(scope)??0)+1);}
    }
    await this.enqueue(()=>this.removeAccount(account));
  }
  async invalidate(account:string,key:string) {
    if(!accountPattern.test(account))return;
    const group=key.split(':',1)[0],scope=account+':'+group;
    this.revisions.set(scope,(this.revisions.get(scope)??0)+1);
    await this.enqueue(async()=>{
      if(!await this.warm(account))return;
      const directory=this.directory(account);
      const pattern=new RegExp('-'+group+'-'+(key===group?'[a-f0-9]{64}':digest(key))+'\\.json$');
      for(const name of await readdir(directory))if(cacheFile.test(name)&&pattern.test(name))await unlink(path.join(directory,name)).catch(()=>undefined);
    });
  }
}
