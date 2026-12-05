import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const volatile=new Set(['cachedAt','stale','lastLoginAt','asOf']);
const loginDiagnostics=new Set(['loginMode','lastLoginDurationMs','httpLogin','consecutiveHttpFallbacks','pinnedLoginMode']);
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);

function normalize(value,tool,path=[]){
  if(Array.isArray(value))return value.map((item,index)=>normalize(item,tool,[...path,index]));
  if(!value||typeof value!=='object')return value;
  return Object.fromEntries(Object.keys(value).sort().filter(key=>{
    if(volatile.has(key))return false;
    if(tool==='auth_status'&&!path.length&&loginDiagnostics.has(key))return false;
    return !(tool==='get_setup_status'&&path.length===1&&path[0]==='settings'&&key==='loginMode');
  }).map(key=>[key,key==='fileId'&&typeof value[key]==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value[key])?'FILE_ID':normalize(value[key],tool,[...path,key])]));
}

function hideCompleted(value){
  const result=structuredClone(value);
  if(Array.isArray(result.assignments))result.assignments=result.assignments.filter(item=>item.classification!=='completed');
  if(Array.isArray(result.resources))result.resources=result.resources.filter(item=>item.classification!=='completed');
  if(result.learning)delete result.learning.completed;
  return result;
}

export function compareSnapshots(before,after){
  if(before.format!==1||after.format!==1)throw new Error('UNSUPPORTED_SNAPSHOT_FORMAT');
  const differences=[],allowed=[],tools={};
  for(const key of new Set([...Object.keys(before.entries),...Object.keys(after.entries)])){
    const left=before.entries[key],right=after.entries[key];
    const tool=(left??right).tool;
    const summary=tools[tool]??={cases:0,allowed:0,differences:0};
    summary.cases++;
    const fail=(path,reason)=>{summary.differences++;differences.push({case:key,path,reason});};
    const allow=(path,reason)=>{summary.allowed++;allowed.push({case:key,path,reason});};
    if(!left||!right){fail('$','case missing');continue;}
    const expectedCompleted=key==='get_weekly_tasks:with-completed'?true:key==='get_weekly_tasks:without-completed'?false:undefined;
    const input=entry=>Object.fromEntries(Object.entries(entry.input).filter(([name,value])=>
      !(expectedCompleted!==undefined&&name==='includeCompleted'&&value===expectedCompleted))
      .sort(([a],[b])=>a.localeCompare(b)));
    if(left.tool!==right.tool||JSON.stringify(input(left))!==JSON.stringify(input(right)))fail('$.input','tool or input changed');
    if(left.error!==right.error)fail('$','tool success changed');
    let leftValue=normalize(left.value,tool),rightValue=normalize(right.value,tool);
    if(key==='get_weekly_tasks:without-completed'&&left.input.includeCompleted===undefined&&!left.error&&leftValue&&typeof leftValue==='object'){
      const filtered=hideCompleted(leftValue);
      if(JSON.stringify(filtered)!==JSON.stringify(leftValue))allow('$','completed items omitted by requested mode');
      leftValue=filtered;
    }
    const walk=(a,b,at)=>{
      if(Object.is(a,b))return;
      if(Array.isArray(a)&&Array.isArray(b)){
        if(a.length!==b.length)fail(at,'item count changed');
        for(let i=0;i<Math.min(a.length,b.length);i++)walk(a[i],b[i],at+'['+i+']');
        return;
      }
      if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b)){
        fail(at,'value changed');
        return;
      }
      for(const field of new Set([...Object.keys(a),...Object.keys(b)])){
        const location=at+'.'+field;
        if(!own(a,field)&&field==='courseName'&&typeof b[field]==='string'){allow(location,'course name added');continue;}
        if(!own(a,field)||!own(b,field)){fail(location,'field added or removed');continue;}
        walk(a[field],b[field],location);
      }
    };
    walk(leftValue,rightValue,'$');
  }
  return {tools,differences,allowed,uncovered:[...new Set([...before.uncovered,...after.uncovered])]};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv.length!==4){process.stderr.write('Usage: node scripts/compare-snapshots.mjs <baseline.json> <candidate.json>\n');process.exitCode=2;}
  else {
    const [before,after]=await Promise.all(process.argv.slice(2).map(async file=>JSON.parse(await readFile(file,'utf8'))));
    const result=compareSnapshots(before,after);
    console.log(JSON.stringify(result,null,2));
    if(result.differences.length||result.uncovered.length)process.exitCode=1;
  }
}
