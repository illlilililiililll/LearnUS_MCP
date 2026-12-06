
import { expect,it } from 'vitest';
import { compareSnapshots } from '../scripts/compare-snapshots.mjs';

const key='get_weekly_tasks:default';
const result=(value:unknown)=>({format:1,uncovered:[],entries:{[key]:{tool:'get_weekly_tasks',input:{},error:false,value}}});

it('compares coverage, ordering, evidence, Korean text and warnings without printing the underlying data',()=>{
  const baseline=result({assignments:[{cmid:1,title:'과제',deadline:'2026-12-03',evidence:['status']},{cmid:2,title:'퀴즈'}],warningDetails:[{code:'UNRESOLVED'}]});
  const same=result({cachedAt:'2026-12-01',stale:true,assignments:[{cmid:1,title:'과제',deadline:'2026-12-03',evidence:['status'],courseName:'한국어 강좌'},{cmid:2,title:'퀴즈'}],warningDetails:[{code:'UNRESOLVED'}]});
  expect(compareSnapshots(baseline,same)).toMatchObject({differences:[],allowed:[{path:'$.assignments[0].courseName'}]});
  const bad=result({assignments:[{cmid:1,title:'Changed',deadline:'2026-12-04'}],warningDetails:[]});
  expect(compareSnapshots(baseline,bad).differences.map(row=>row.path)).toEqual([
    '$.assignments','$.assignments[0].deadline','$.assignments[0].evidence','$.assignments[0].title','$.warningDetails',
  ]);
});


it('requires identical weekly inputs',()=>{
  const before=result({assignments:[]}),after=result({assignments:[]});
  before.entries[key].input={from:'2026-12-06'};
  after.entries[key].input={from:'2026-12-06'};
  expect(compareSnapshots(before,after).differences).toEqual([]);
  after.entries[key].input={from:'2026-12-06',includeCompleted:true};
  expect(compareSnapshots(before,after).differences).toEqual([
    {case:key,path:'$.input',reason:'tool or input changed'},
  ]);
});

it('reports missing completed coursework from the default weekly response',()=>{
  const before=result({
    assignments:[{cmid:1,classification:'completed'}],
    resources:[{cmid:2,classification:'completed'}],
    learning:{actionable:[],completed:[{videoId:'3',state:'completed'}],unknown:[]},
  });
  const after=result({assignments:[],resources:[],learning:{actionable:[],unknown:[]}});
  const comparison=compareSnapshots(before,after);
  expect(comparison.differences.map(row=>row.path)).toEqual(['$.assignments','$.learning.completed','$.resources']);
  expect(comparison.allowed).toEqual([]);
});
