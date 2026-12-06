import { AsyncLocalStorage } from 'node:async_hooks';
import { LearnUsError } from '../errors.js';

export type RequestCategory = 'page'|'calendar'|'announcement'|'notification'|'completion'|'file';
type Timing={calls:number;elapsedMs:number;requests:number;queueMs:number;maxQueueMs:number;serviceMs:number;
  firstStartMs?:number;lastFinishMs?:number};
type Profile=Timing&{stages:Record<string,Timing>;counts:Record<string,number>;duplicateGets:Record<string,number>;
  attendanceRequests:Record<number,number>;assignmentIndexHeaders:string[]};

export interface LearnUsPerformanceMetrics {
  networkRequestsStarted:number;
  networkRequestsCompleted:number;
  networkRequestsFailed:number;
  cacheHits:number;
  cacheMisses:number;
  coalescedRequests:number;
  activeRequests:number;
  peakConcurrentRequests:number;
  concurrencyLimit:number;
  throttledResponses:number;
  requestsByCategory:Partial<Record<RequestCategory,number>>;
  requestsByPattern:Record<string,number>;
  cacheHitsByKey:Record<string,number>;
  tools:Record<string,Profile>;
}

const timing=():Timing=>({calls:0,elapsedMs:0,requests:0,queueMs:0,maxQueueMs:0,serviceMs:0});
const blank=():LearnUsPerformanceMetrics=>({networkRequestsStarted:0,networkRequestsCompleted:0,networkRequestsFailed:0,cacheHits:0,cacheMisses:0,coalescedRequests:0,activeRequests:0,peakConcurrentRequests:0,concurrencyLimit:0,throttledResponses:0,requestsByCategory:{},requestsByPattern:{},cacheHitsByKey:{},tools:{}});

export function maxConcurrentRequests(value=process.env.LEARNUS_MAX_CONCURRENT_REQUESTS):number {
  const parsed=Number(value);return Number.isSafeInteger(parsed)&&parsed>=1&&parsed<=32?parsed:6;
}

function stable(value:unknown):string {
  if(value instanceof URLSearchParams)return stable(Object.fromEntries([...value.entries()].filter(([key])=>!['sesskey','token'].includes(key)).sort(([a],[b])=>a.localeCompare(b))));
  if(Array.isArray(value))return `[${value.map(stable).join(',')}]`;
  if(value&&typeof value==='object')return `{${Object.entries(value).filter(([key])=>!['sesskey','token'].includes(key)).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>`${JSON.stringify(key)}:${stable(item)}`).join(',')}}`;
  return JSON.stringify(value)??String(value);
}

export function requestIdentity(method:string,url:string,body:unknown,generation:number):string {
  const parsed=new URL(url);
  for(const key of [...parsed.searchParams.keys()])if(['sesskey','token'].includes(key))parsed.searchParams.delete(key);
  const query=[...parsed.searchParams.entries()].sort(([ak,av],[bk,bv])=>ak.localeCompare(bk)||av.localeCompare(bv));parsed.search='';for(const [key,value] of query)parsed.searchParams.append(key,value);parsed.hash='';
  return `${generation}:${method.toUpperCase()}:${parsed.pathname}${parsed.search}:${stable(body)}`;
}

export class DataRequestCoordinator {
  private readonly metrics=blank();
  private readonly flights=new Map<string,Promise<unknown>>();
  private readonly profile=new AsyncLocalStorage<{tool:Profile;start:number;stage?:Timing;background:boolean;
    seenGets:Set<string>;attendanceByCourse:Map<string,number>}>();
  private readonly urgent=new AsyncLocalStorage<boolean>();
  private active=0;
  private readonly waiters:Array<{priority:number;resume:()=>void}>=[];
  private readonly max:number;
  private limit:number;
  private successes=0;
  private backoffUntil=0;
  private backoffTimer?:ReturnType<typeof setTimeout>;
  constructor(max?:number){
    this.max=maxConcurrentRequests(max===undefined?undefined:String(max));
    this.limit=this.metrics.concurrencyLimit=this.max;
  }
  snapshot():LearnUsPerformanceMetrics{return structuredClone(this.metrics);}
  reset():void{Object.assign(this.metrics,blank(),{activeRequests:this.active,peakConcurrentRequests:this.active,concurrencyLimit:this.limit});}
  prioritize<T>(work:()=>Promise<T>):Promise<T>{return this.urgent.run(true,work);}
  count(key:string):void{
    const tool=this.profile.getStore()?.tool;
    if(tool)tool.counts[key]=(tool.counts[key]??0)+1;
  }
  recordAssignmentIndexHeaders(headers:string[]):void{
    const current=this.profile.getStore()?.tool.assignmentIndexHeaders;
    if(current)for(const header of headers)if(!current.includes(header))current.push(header);
  }
  recordAttendanceCourse(courseId:string):void{
    const courses=this.profile.getStore()?.attendanceByCourse;
    if(courses&&!courses.has(courseId))courses.set(courseId,0);
  }
  cacheHit(key:string):void{
    this.metrics.cacheHits++;
    const category=key.split(':',1)[0];
    this.metrics.cacheHitsByKey[category]=(this.metrics.cacheHitsByKey[category]??0)+1;
  }
  cacheMiss():void{this.metrics.cacheMisses++;}
  coalesced():void{this.metrics.coalescedRequests++;}
  async tool<T>(name:string,work:()=>Promise<T>,background=false):Promise<T>{
    if(!background&&this.profile.getStore())return work();
    const tool=this.metrics.tools[name]??={...timing(),stages:{},counts:{},duplicateGets:{},attendanceRequests:{},assignmentIndexHeaders:[]};
    const start=performance.now(),attendanceByCourse=new Map<string,number>();
    tool.calls++;
    try{return await this.profile.run({tool,start,background,seenGets:new Set(),attendanceByCourse},work);}
    finally{
      tool.elapsedMs+=performance.now()-start;
      for(const requests of attendanceByCourse.values())
        tool.attendanceRequests[requests]=(tool.attendanceRequests[requests]??0)+1;
    }
  }
  async stage<T>(name:string,work:()=>Promise<T>):Promise<T>{
    const profile=this.profile.getStore();
    if(!profile)return work();
    const stage=profile.tool.stages[name]??=timing(),start=performance.now();
    stage.calls++;
    stage.firstStartMs=Math.min(stage.firstStartMs??Infinity,start-profile.start);
    try{return await this.profile.run({...profile,stage},work);}finally{
      const finish=performance.now();
      stage.elapsedMs+=finish-start;
      stage.lastFinishMs=Math.max(stage.lastFinishMs??0,finish-profile.start);
    }
  }
  private permit(priority:number):Promise<void>{
    return new Promise(resume=>{this.waiters.push({priority,resume});this.drain();});
  }
  private drain():void{
    if(!this.waiters.length||this.active>=this.limit)return;
    const remaining=this.backoffUntil-performance.now();
    if(remaining>0){
      this.backoffTimer??=setTimeout(()=>{this.backoffTimer=undefined;this.drain();},Math.min(Math.ceil(remaining),2147483647));
      return;
    }
    while(this.waiters.length&&this.active<this.limit){
      const next=this.waiters.reduce((best,item,index)=>item.priority>this.waiters[best].priority?index:best,0);
      this.active++;
      this.waiters.splice(next,1)[0].resume();
    }
  }
  private backoff(error:unknown):void{
    const status=error instanceof LearnUsError?error.httpStatus:undefined;
    if(status===undefined||(status!==429&&(status<500||status>599)))return;
    const now=performance.now();
    if(now>=this.backoffUntil)this.limit=this.metrics.concurrencyLimit=Math.max(1,Math.floor(this.limit/2));
    this.successes=0;
    this.metrics.throttledResponses++;
    const delay=error instanceof LearnUsError?error.retryAfterMs:undefined;
    this.backoffUntil=Math.max(this.backoffUntil,now+(delay??(status===429?1000:500)));
  }
  async run<T>(input:{method:string;url:string;body?:unknown;generation:number;category:RequestCategory;coalesce?:boolean},work:()=>Promise<T>):Promise<T>{
    const key=requestIdentity(input.method,input.url,input.body,input.generation);
    if(input.coalesce!==false){const active=this.flights.get(key);if(active){this.metrics.coalescedRequests++;return structuredClone(await active) as T;}}
    const profile=this.profile.getStore();
    const priority=profile?.background?0:input.category==='calendar'||this.urgent.getStore()?2:1;
    const flight=(async()=>{const queued=performance.now();await this.permit(priority);this.metrics.networkRequestsStarted++;this.metrics.activeRequests++;this.metrics.peakConcurrentRequests=Math.max(this.metrics.peakConcurrentRequests,this.metrics.activeRequests);
      const {category,method,url}=input;
      const {pathname,searchParams}=new URL(url);
      const pattern=method.toUpperCase()+' '+(pathname.startsWith('/pluginfile.php/')?'/pluginfile.php/*':pathname);
      if(profile&&method.toUpperCase()==='GET'){
        if(profile.seenGets.has(key))profile.tool.duplicateGets[pattern]=(profile.tool.duplicateGets[pattern]??0)+1;
        profile.seenGets.add(key);
        if(category==='completion'){
          const courseId=searchParams.get('id')??searchParams.get('courseid')??searchParams.get('course');
          if(courseId)profile.attendanceByCourse.set(courseId,(profile.attendanceByCourse.get(courseId)??0)+1);
        }
      }
      const started=performance.now(),queueMs=started-queued;
      const timings=[profile?.tool,profile?.stage];
      for(const target of timings)if(target){target.requests++;target.queueMs+=queueMs;target.maxQueueMs=Math.max(target.maxQueueMs,queueMs);}
      this.metrics.requestsByCategory[category]=(this.metrics.requestsByCategory[category]??0)+1;
      this.metrics.requestsByPattern[pattern]=(this.metrics.requestsByPattern[pattern]??0)+1;
      try{
        const value=await work();
        this.metrics.networkRequestsCompleted++;
        if(this.limit<this.max&&performance.now()>=this.backoffUntil&&++this.successes>=8){
          this.limit++;this.metrics.concurrencyLimit=this.limit;this.successes=0;
        }
        return value;
      }catch(error){this.metrics.networkRequestsFailed++;this.backoff(error);throw error;}finally{
        const elapsed=performance.now()-started;
        for(const target of timings)if(target)target.serviceMs+=elapsed;
        this.metrics.activeRequests--;this.active--;this.drain();
      }
    })();
    if(input.coalesce!==false)this.flights.set(key,flight);
    try{return structuredClone(await flight);}finally{if(this.flights.get(key)===flight)this.flights.delete(key);}
  }
}
