import { expect,it,vi } from 'vitest';
import { DataRequestCoordinator, maxConcurrentRequests, requestIdentity } from '../src/client/DataRequestCoordinator.js';
import { MemoryCache } from '../src/client/MemoryCache.js';
import { LearnUsClient } from '../src/client/LearnUsClient.js';
import { PlaywrightAuthManager } from '../src/auth/PlaywrightAuthManager.js';
import { httpFailure } from '../src/errors.js';

const input=(id=1,generation=1)=>({method:'GET',url:`https://ys.learnus.org/course/view.php?id=${id}`,generation,category:'page' as const});

it('bounds ten data requests and releases every permit',async()=>{
  const requests=new DataRequestCoordinator(4);let active=0,peak=0;
  await Promise.all(Array.from({length:10},(_,index)=>requests.run(input(index+1),async()=>{active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,5));active--;return index;})));
  expect(peak).toBe(4);expect(requests.snapshot()).toMatchObject({networkRequestsStarted:10,networkRequestsCompleted:10,networkRequestsFailed:0,activeRequests:0,peakConcurrentRequests:4});
});

it('coalesces identical requests but keeps distinct course identities',async()=>{
  const requests=new DataRequestCoordinator();let calls=0;
  const work=async()=>{const value=++calls;await new Promise(resolve=>setTimeout(resolve,5));return {value};};
  const values=await Promise.all([requests.run(input(),work),requests.run(input(),work),requests.run(input(),work),requests.run(input(2),work)]);
  expect(calls).toBe(2);expect(values.slice(0,3)).toEqual([{value:1},{value:1},{value:1}]);
  expect(requests.snapshot()).toMatchObject({networkRequestsStarted:2,coalescedRequests:2});
});

it('clears a failed flight so the next request reaches the network',async()=>{
  const requests=new DataRequestCoordinator();let calls=0;
  await expect(requests.run(input(),async()=>{calls++;throw new Error('synthetic');})).rejects.toThrow('synthetic');
  await expect(requests.run(input(),async()=>++calls)).resolves.toBe(2);
  expect(requests.snapshot()).toMatchObject({networkRequestsStarted:2,networkRequestsFailed:1,networkRequestsCompleted:1,activeRequests:0});
});

it('caches normalized values by TTL and session generation',async()=>{
  let now=0,generation=1,calls=0;const requests=new DataRequestCoordinator();
  const cache=new MemoryCache({metrics:requests,now:()=>now,generation:()=>generation});
  const load=()=>requests.run(input(1,generation),async()=>({value:++calls}));
  expect((await cache.get('course:1',100,false,load)).value).toBe(1);
  expect((await cache.get('course:1',100,false,load)).value).toBe(1);
  now=101;expect((await cache.get('course:1',100,false,load)).value).toBe(2);
  generation=2;expect((await cache.get('course:1',100,false,load)).value).toBe(3);
  expect(requests.snapshot()).toMatchObject({networkRequestsStarted:3,cacheHits:1,cacheMisses:3});
});

it('canonicalizes request identity without session secrets',()=>{
  const left=requestIdentity('post','https://ys.learnus.org/lib/ajax/service.php?b=2&sesskey=private&a=1',{z:2,sesskey:'private',a:1},3);
  const right=requestIdentity('POST','https://ys.learnus.org/lib/ajax/service.php?a=1&b=2&sesskey=other',{a:1,sesskey:'other',z:2},3);
  expect(left).toBe(right);expect(left).not.toContain('private');expect(requestIdentity('GET','https://ys.learnus.org/course/view.php?id=1',undefined,1)).not.toBe(requestIdentity('GET','https://ys.learnus.org/course/view.php?id=2',undefined,1));
});

it('validates the concurrency setting',()=>{
  expect(maxConcurrentRequests(undefined)).toBe(6);expect(maxConcurrentRequests('4')).toBe(4);
  for(const value of ['0','33','4.5','invalid'])expect(maxConcurrentRequests(value)).toBe(6);
});

it('starts urgent requests ahead of ordinary and background work already waiting',async()=>{
  const queue=new DataRequestCoordinator(1),order:string[]=[];
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const blockers=queue.run(input(),()=>gate);
  const job=(label:string)=>async()=>{order.push(label);};
  const background=queue.tool('cache_revalidation',()=>queue.run(input(2),job('background')),true);
  const standard=queue.run(input(3),job('standard'));
  const calendar=queue.run({...input(4),category:'calendar'},job('calendar'));
  const assignment=queue.prioritize(()=>queue.run(input(5),job('assignment')));
  release();
  await Promise.all([blockers,background,standard,calendar,assignment]);
  expect(order).toEqual(['calendar','assignment','standard','background']);
});

it('honors Retry-After and increases the reduced concurrency after successful responses',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
  try{
    const queue=new DataRequestCoordinator(6);
    await expect(queue.run(input(),async()=>{throw httpFailure('NETWORK_ERROR',429,'1');})).rejects.toMatchObject({httpStatus:429});
    expect(queue.snapshot()).toMatchObject({concurrencyLimit:3,throttledResponses:1});
    const request=vi.fn(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});
    const jobs=Array.from({length:8},(_,index)=>queue.run(input(index+2),request));
    await vi.advanceTimersByTimeAsync(900);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(jobs);
    expect(queue.snapshot()).toMatchObject({concurrencyLimit:4,peakConcurrentRequests:3,networkRequestsCompleted:8});
  }finally{vi.useRealTimers();}
});

it('applies normalized caching and coalescing through LearnUsClient',async()=>{
  const auth=new PlaywrightAuthManager({getCredentials:vi.fn()}),client=new LearnUsClient(auth);
  auth.session.sesskey='synthetic';vi.spyOn(auth,'ensureAuthenticated').mockResolvedValue();
  const get=vi.fn(async(url:string)=>({url:()=>url,status:()=>200,ok:()=>true,text:async()=>'<body class="loggedin"><script>M.cfg={sesskey:"fixture"}</script><main class="course-content"></main></body>',dispose:vi.fn()}));
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get}} as never);
  await client.getCourse(1);await client.getCourse(1);
  expect(client.performanceMetrics()).toMatchObject({networkRequestsStarted:1,cacheHits:1,cacheMisses:1,
    requestsByCategory:{page:1},requestsByPattern:{'GET /course/view.php':1},cacheHitsByKey:{course:1}});
  client.resetPerformanceMetrics();
  await Promise.all([client.getCourse(2),client.getCourse(2),client.getCourse(2)]);
  expect(client.performanceMetrics()).toMatchObject({networkRequestsStarted:1,coalescedRequests:2,cacheMisses:1});
  auth.session.generation++;await client.getCourse(2);
  expect(client.performanceMetrics().networkRequestsStarted).toBe(2);
});
