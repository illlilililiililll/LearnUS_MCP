
import { expect,it } from 'vitest';
import { compareSnapshots } from '../scripts/compare-snapshots.mjs';

const result=(value:unknown)=>({format:1,uncovered:[],entries:{'get_weekly_tasks:with-completed':{tool:'get_weekly_tasks',input:{},error:false,value}}});

it('compares coverage, ordering, evidence, Korean text and warnings without printing the underlying data',()=>{
  const baseline=result({assignments:[{cmid:1,title:'과제',deadline:'2026-12-03',evidence:['status']},{cmid:2,title:'퀴즈'}],warningDetails:[{code:'UNRESOLVED'}]});
  const same=result({cachedAt:'2026-12-01',stale:true,assignments:[{cmid:1,title:'과제',deadline:'2026-12-03',evidence:['status'],courseName:'한국어 강좌'},{cmid:2,title:'퀴즈'}],warningDetails:[{code:'UNRESOLVED'}]});
  expect(compareSnapshots(baseline,same)).toMatchObject({differences:[],allowed:[{path:'$.assignments[0].courseName'}]});
  const bad=result({assignments:[{cmid:1,title:'Changed',deadline:'2026-12-04'}],warningDetails:[]});
  expect(compareSnapshots(baseline,bad).differences.map(row=>row.path)).toEqual([
    '$.assignments','$.assignments[0].deadline','$.assignments[0].evidence','$.assignments[0].title','$.warningDetails',
  ]);
});


it('requires the same query while allowing the new completed option',()=>{
  const before=result({assignments:[]}),after=result({assignments:[]});
  const key='get_weekly_tasks:with-completed';
  before.entries[key].input={from:'2026-12-06'};
  after.entries[key].input={from:'2026-12-06',includeCompleted:true};
  expect(compareSnapshots(before,after).differences).toEqual([]);
  after.entries[key].input={from:'2026-12-07',includeCompleted:true};
  expect(compareSnapshots(before,after).differences).toEqual([
    {case:key,path:'$.input',reason:'tool or input changed'},
  ]);
});
