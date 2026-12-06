import { chmod, mkdtemp, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cacheAccount, DiskCache } from '../src/client/DiskCache.js';
import { dataCachePath, envPermissionsOpen } from '../src/setup/EnvFile.js';
import { LearnUsClient } from '../src/client/LearnUsClient.js';
import { PlaywrightAuthManager } from '../src/auth/PlaywrightAuthManager.js';
import { AssignmentSubmission } from '../src/client/AssignmentSubmission.js';
import { parseAssignmentIndex } from '../src/parser/assignmentIndex.js';

const verifyNative=process.platform!=='win32'||process.env.LEARNUS_VERIFY_WINDOWS_ACL==='1';
vi.mock('../src/setup/EnvFile.js',async importOriginal=>{
  const actual=await importOriginal<typeof import('../src/setup/EnvFile.js')>();
  return process.platform!=='win32'||process.env.LEARNUS_VERIFY_WINDOWS_ACL==='1'?actual:
    {...actual,privateCacheDirectory:async(root:string)=>{await mkdir(root,{recursive:true});}};
});
const owner=cacheAccount('fixture-a')!,other=cacheAccount('fixture-b')!;
const base=await realpath(tmpdir()),directories:string[]=[];
const policy={freshMs:100,maxAgeMs:1000};
afterEach(async()=>{
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for(const root of directories.splice(0))if(path.dirname(path.resolve(root))===base)await rm(root,{recursive:true,force:true});
});
async function fixture(){
  const root=await mkdtemp(path.join(base,'learnus-cache-test-'));
  directories.push(root);
  let now=Date.parse('2026-12-05T00:00:00Z');
  return {root,clock:()=>now,advance:(delta:number)=>{now+=delta;}};
}

it('bounds disk entries and bytes and evicts the least recently used snapshot',async()=>{
  const {root,clock,advance}=await fixture(),cache=new DiskCache(root,clock,{entries:2,bytes:1024});
  for(const key of ['first','second']){
    await cache.get(owner,key,policy,async()=>({title:key}));
    advance(10);
  }
  expect(await cache.peek(owner,'first')).toEqual({title:'first'});
  advance(10);
  await cache.get(owner,'third',policy,async()=>({title:'third'}));
  expect(await cache.peek(owner,'second')).toBeUndefined();
  expect(await cache.peek(owner,'first')).toEqual({title:'first'});
  await cache.get(owner,'large',policy,async()=>({text:'x'.repeat(2048)}));
  expect(await cache.peek(owner,'large')).toBeUndefined();
  expect(await cache.stats(owner)).toMatchObject({entries:2,bytes:expect.any(Number)});
});

it('purges expired, deleted-course, old-term, old-version and previous-account entries',async()=>{
  const {root,clock,advance}=await fixture(),cache=new DiskCache(root,clock);
  await cache.get(owner,'removed',{...policy,courseId:99},async()=>({value:99}));
  await cache.get(owner,'kept',{...policy,courseId:7},async()=>({value:7}));
  const oldName='v1-2026-2-assignments-'+('a'.repeat(64))+'.json';
  await writeFile(path.join(root,owner,oldName),'{}');
  const legacyArchive='v1-archive-assignment-meta-'+('b'.repeat(64))+'.json';
  await writeFile(path.join(root,owner,legacyArchive),'{}');
  await cache.cleanup(owner,new Set([7]));
  expect(await readdir(path.join(root,owner))).toHaveLength(1);
  advance(1100);
  await cache.cleanup(owner);
  expect(await cache.stats(owner)).toMatchObject({entries:0});
  await cache.get(owner,'previous-term',{freshMs:86400000,maxAgeMs:86400000},async()=>({value:1}));
  advance(40*86400000);
  await cache.cleanup(owner);
  expect(await cache.stats(owner)).toMatchObject({entries:0});
  await cache.get(owner,'account',policy,async()=>({value:1}));
  await cache.get(other,'account',policy,async()=>({value:2}));
  expect(await readdir(root)).toEqual([other]);
  await cache.clear(other);
  expect(await cache.stats(other)).toMatchObject({entries:0});
});

it('stores normalized fields and rejects obsolete files',async()=>{
  const {root,clock}=await fixture(),cache=new DiskCache(root,clock);
  await cache.get(owner,'courses',policy,async()=>({title:'Synthetic',html:'private',cookie:'private',sesskey:'private',
    url:'https://ys.learnus.org/course/view.php?id=7&sesskey=private',fileId:'private'}));
  const directory=path.join(root,owner),[name]=await readdir(directory),file=path.join(directory,name);
  const stored=await readFile(file,'utf8');
  expect(stored).not.toContain('private');
  expect(await new DiskCache(root,clock).peek(owner,'courses')).toEqual({title:'Synthetic',url:'https://ys.learnus.org/course/view.php?id=7'});
  await writeFile(file,JSON.stringify({...JSON.parse(stored),version:1}));
  expect(await cache.peek(owner,'courses')).toBeUndefined();
});

it.skipIf(!verifyNative)('requires user-only permissions on cache storage',async()=>{
  const {root,clock}=await fixture(),cache=new DiskCache(root,clock);
  await cache.get(owner,'weekly',policy,async()=>({value:1}));
  const directory=path.join(root,owner),[name]=await readdir(directory),file=path.join(directory,name);
  expect(await envPermissionsOpen(root)).toBe(false);
  expect(await envPermissionsOpen(file)).toBe(false);
  if(process.platform!=='win32'){
    await chmod(file,0o644);
    expect(await cache.peek(owner,'weekly')).toBeUndefined();
  }
},20000);

it.skipIf(process.platform==='win32')('accepts a cache root under an aliased parent but rejects a linked cache root',async()=>{
  const {root}=await fixture(),real=path.join(root,'real'),alias=path.join(root,'alias');
  await mkdir(real);
  await symlink(real,alias);
  const actual=await vi.importActual<typeof import('../src/setup/EnvFile.js')>('../src/setup/EnvFile.js');
  await expect(actual.privateCacheDirectory(path.join(alias,'cache'))).resolves.toBeUndefined();
  await expect(actual.privateCacheDirectory(alias)).rejects.toThrow('CACHE_PATH_REDIRECTED');
});

function client(root:string,clock:()=>number,assignmentIndex=false) {
  const auth=new PlaywrightAuthManager({getCredentials:vi.fn()});
  vi.spyOn(auth,'ensureAuthenticated').mockResolvedValue();
  const marker='<body class="loggedin"><script>M.cfg={sesskey:"fixture"}</script>';
  let state={status:'Not submitted',due:'2026-12-03T12:00:00+09:00'};
  const row=(cmid:number)=>cmid===11?state:{status:'Not submitted',due:'2026-12-04T12:00:00+09:00'};
  const cell=(value:string)=>'<td>'+value+'</td>';
  const get=vi.fn(async(url:string)=>{
    const address=new URL(url),cmid=Number(address.searchParams.get('id'));
    let body=marker;
    if(address.pathname==='/mod/assign/index.php'){
      const headers=['Assignment','Due date','Submission status','Grading status','Grade','Last modified','Time remaining'];
      body+='<table><tr>'+headers.map(title=>'<th>'+title+'</th>').join('')+'</tr>'+
        [11,12,13].map(id=>'<tr>'+cell('<a href="/mod/assign/view.php?id='+id+'">Assignment '+id+'</a>')+
          cell('<time datetime="'+row(id).due+'"></time>')+cell(row(id).status)+cell('Not graded')+cell('')+cell('')+cell('')+'</tr>').join('')+'</table>';
    }else if(address.pathname==='/mod/assign/view.php'){
      body+='<main><h2>Assignment '+cmid+'</h2><table><tr><th>Due date</th>'+cell('<time datetime="'+row(cmid).due+'"></time>')+
        '</tr><tr><th>Submission status</th>'+cell(row(cmid).status)+'</tr><tr><th>Grading status</th>'+cell('Not graded')+'</tr></table></main>';
    }
    return {url:()=>url,status:()=>200,ok:()=>true,text:async()=>body,dispose:async()=>{}};
  });
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get}} as never);
  const instance=new LearnUsClient(auth,{persistent:{root,account:()=>owner},now:clock,assignmentIndex});
  vi.spyOn(instance,'upcoming').mockResolvedValue({events:[],warnings:[],truncated:false});
  vi.spyOn(instance,'listAnnouncements').mockResolvedValue({items:[],warnings:[],diagnostics:{courseCount:0,announcementWidgetCount:0,emptyCourseCount:0,boardCount:0,boardRequestCount:0,announcementCount:0,parserMismatchCount:0}});
  vi.spyOn(instance,'getVideoAttendance').mockResolvedValue({mode:'unknown',items:[],currentWeek:undefined,semester:undefined,warnings:[]});
  return {instance,get,setState:(value:typeof state)=>{state=value;}};
}

it('returns the prior weekly snapshot on restart and refreshes it before the next call',async()=>{
  const {root,clock}=await fixture();
  const first=client(root,clock).instance,second=client(root,clock).instance;
  const input={courseId:'7',from:'2026-12-02',to:'2026-12-10'};
  vi.spyOn(first,'listActivities').mockResolvedValue({activities:[{id:12,type:'unknown',module:'resource'}]});
  expect((await first.getWeeklyTasks(input)).resources).toMatchObject([{cmid:12}]);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  vi.spyOn(second,'listActivities').mockImplementation(async()=>{await gate;return {activities:[{id:13,type:'unknown',module:'resource'}]};});
  try{
    expect(await second.getWeeklyTasks(input)).toMatchObject({stale:true,cachedAt:expect.any(String),resources:[{cmid:12}]});
    const pending=vi.fn();
    const refresh=second.finishWeeklyRefresh().then(pending);
    await Promise.resolve();
    expect(pending).not.toHaveBeenCalled();
    release();
    await refresh;
  }finally{release();}
  await expect.poll(async()=>(await second.getWeeklyTasks(input)).resources?.[0]?.cmid).toBe(13);
  expect(await second.getWeeklyTasks({...input,refresh:true})).not.toHaveProperty('cachedAt');
  vi.spyOn(AssignmentSubmission.prototype,'cancel').mockResolvedValue({} as never);
  await second.cancelAssignmentSubmission(7);
  expect(await second.getWeeklyTasks(input)).not.toHaveProperty('cachedAt');
});

it('keeps the weekly cache for completed items separate from the opt-out cache',async()=>{
  const {root,clock}=await fixture(),{instance}=client(root,clock);
  const input={courseId:'7',from:'2026-12-02',to:'2026-12-10'};
  vi.spyOn(instance,'listActivities').mockResolvedValue({
    activities:[{id:12,type:'unknown',module:'resource',completionState:'complete'}],
  });
  expect((await instance.getWeeklyTasks({...input,includeCompleted:false})).resources).toEqual([]);
  const defaults=await instance.getWeeklyTasks(input);
  expect(defaults.resources).toMatchObject([{cmid:12,classification:'completed'}]);
  expect(defaults.cachedAt).toBeUndefined();
  expect(await instance.getWeeklyTasks({...input,includeCompleted:true})).toMatchObject({
    cachedAt:expect.any(String),resources:[{cmid:12,classification:'completed'}],
  });
  expect(await instance.getWeeklyTasks({...input,includeCompleted:false})).toMatchObject({
    cachedAt:expect.any(String),resources:[],
  });
});

it('checks assignment details without spending requests on the index by default',async()=>{
  const {root,clock}=await fixture(),{get,instance}=client(root,clock);
  vi.spyOn(instance,'listActivities').mockResolvedValue({activities:[11,12,13].map(id=>({id,type:'assign',completionState:'incomplete'}))});
  expect((await instance.getWeeklyTasks({courseId:'7',from:'2026-12-01',to:'2026-12-06'})).assignments).toHaveLength(3);
  const paths=get.mock.calls.map(([url])=>new URL(url).pathname);
  expect(paths).not.toContain('/mod/assign/index.php');
  expect(paths.filter(path=>path==='/mod/assign/view.php')).toHaveLength(3);
});

it('revalidates a complete assignment index, reuses unchanged details, and sees deadline and submission changes',async()=>{
  const {root,clock}=await fixture(),{get,instance,setState}=client(root,clock,true);
  vi.spyOn(instance,'listActivities').mockResolvedValue({activities:[11,12,13].map(id=>({id,type:'assign',completionState:'incomplete'}))});
  const details=()=>get.mock.calls.filter(([url])=>new URL(url).pathname==='/mod/assign/view.php').map(([url])=>new URL(url).searchParams.get('id'));
  const options={courseId:'7',from:'2026-12-01',to:'2026-12-06',includeCompleted:true};
  expect((await instance.getWeeklyTasks(options)).assignments).toHaveLength(3);
  expect(details().sort()).toEqual(['11','12','13']);
  get.mockClear();
  await instance.getWeeklyTasks({...options,to:'2026-12-07'});
  expect(details()).toEqual([]);
  setState({status:'Submitted for grading',due:'2026-12-08T12:00:00+09:00'});
  get.mockClear();
  expect((await instance.getWeeklyTasks({...options,to:'2026-12-09'})).assignments?.at(-1)).toMatchObject({
    cmid:11,classification:'completed',dueDate:'2026-12-08T12:00:00+09:00',
  });
  expect(details()).toEqual(['11']);
  expect(instance.performanceMetrics().tools.get_weekly_tasks.counts).toMatchObject({
    'assignment index parsed':3,'assignment index unchanged':5,'assignment index changed detail':1,
  });
});

it('recognizes Korean index headers and falls back on absent submission columns',()=>{
  const html='<table><tr><th>과제명</th><th>제출 기한</th><th>제출 여부</th></tr>'+
    '<tr><td><a href="/mod/assign/view.php?id=11">한국어 과제</a></td><td>2026-12-03 12:00</td><td>제출 완료</td></tr></table>';
  expect(parseAssignmentIndex(html)).toMatchObject({reason:'header mismatch',headers:['과제명','제출 기한','제출 여부'],
    index:{completeSummary:false,rows:new Map([[11,{cmid:11,title:'한국어 과제',
      dueDate:'2026-12-03T12:00:00+09:00',submissionStatus:'제출 완료'}]])}});
  expect(parseAssignmentIndex(html.replace('제출 여부','Private name'))).toEqual({reason:'header mismatch',headers:['과제명','제출 기한']});
  expect(parseAssignmentIndex('<main>No table</main>')).toEqual({reason:'no table',headers:[]});
  const headers=['과제명','제출 기한','제출 여부','채점 상태','점수','최근 수정 일시','남은 시간'];
  const invalid='<table><tr>'+headers.map(label=>'<th>'+label+'</th>').join('')+'</tr>'+
    '<tr><td><a href="/mod/assign/view.php?id=11">Private name</a></td><td>invalid</td><td>미제출</td>'+
    '<td></td><td></td><td></td><td></td></tr></table>';
  expect(parseAssignmentIndex(invalid)).toEqual({reason:'row parse failed',headers});
});

it('uses the platform-specific cache root',()=>{
  expect(dataCachePath({LOCALAPPDATA:'C:\\Profile\\Local'},'win32','C:\\Profile')).toBe('C:\\Profile\\Local\\LearnUS-MCP\\cache');
  expect(dataCachePath({},'darwin','/Users/fixture')).toBe('/Users/fixture/Library/Caches/LearnUS-MCP');
  expect(dataCachePath({XDG_CACHE_HOME:'/var/cache/fixture'},'linux','/home/fixture')).toBe('/var/cache/fixture/learnus-mcp');
});
