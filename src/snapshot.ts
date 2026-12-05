import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { atomicWrite } from './setup/EnvFile.js';

type Entry={tool:string;input:Record<string,unknown>;error:boolean;value:unknown};
export type Snapshot={format:1;entries:Record<string,Entry>;uncovered:string[]};
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const items=(value:unknown):Record<string,unknown>[]=>Array.isArray(value)?value.map(object):[];
export async function captureSnapshot(client:Client,range:{from?:string;to?:string}={}):Promise<Snapshot> {
  const {tools}=await client.listTools();
  const weekly=tools.find(tool=>tool.name==='learnus_get_weekly_tasks');
  const entries:Snapshot['entries']={};
  const call=async(tool:string,input:Record<string,unknown>={},variant='default')=>{
    const response=await client.callTool({name:'learnus_'+tool,arguments:input},undefined,{timeout:180000});
    const text=items(response.content).find(item=>item.type==='text')?.text;
    let value=response.structuredContent??text??null;
    if(typeof value==='string')try{value=JSON.parse(value);}catch{/* Keep an MCP text response. */}
    entries[tool+':'+variant]={tool,input,error:response.isError===true,value};
    return object(value);
  };
  await call('get_setup_status');
  await call('auth_status');
  const rangeInput={...(range.from?{from:range.from}:{}),...(range.to?{to:range.to}:{})};
  await call('get_weekly_tasks',{...rangeInput,...(weekly?.inputSchema.properties?.includeCompleted?{includeCompleted:true}:{})},'with-completed');
  await call('get_weekly_tasks',{...rangeInput,...(weekly?.inputSchema.properties?.includeCompleted?{includeCompleted:false}:{})},'without-completed');
  const listed=await call('list_courses',{refresh:true});
  await call('get_overview',{...rangeInput,includeCourses:true,includeLearning:true,includeNotifications:true});
  await call('get_learning_overview',{week:'all'});
  await call('list_notifications',{limit:50});
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const from=range.from??today,to=range.to??new Date(Date.parse(today)+14*86400000).toISOString().slice(0,10);
  await call('upcoming',{from,to,limit:100});
  const seenAnnouncements=new Set<string>(),seenAssignments=new Set<number>();
  const readAnnouncements=async(result:Record<string,unknown>)=>{
    for(const row of items(result.items)){
      if(typeof row.moduleId!=='string'||typeof row.id!=='string')continue;
      const id=row.moduleId+':'+row.id;
      if(seenAnnouncements.has(id))continue;
      seenAnnouncements.add(id);
      await call('get_announcement',{moduleId:row.moduleId,articleId:row.id},id);
    }
  };
  await readAnnouncements(await call('list_announcements',{limit:50}));
  for(const course of items(listed.courses)){
    if(typeof course.id!=='number'||!Number.isSafeInteger(course.id))continue;
    const courseId=String(course.id),args={courseId};
    await call('get_course',args,courseId);
    const activities=await call('list_activities',args,courseId);
    await call('list_videos',args,courseId);
    await call('get_video_attendance',args,courseId);
    await call('list_files',{courseId,scope:'all'},courseId);
    await readAnnouncements(await call('list_announcements',{courseId,limit:50},courseId));
    for(const activity of items(activities.activities)){
      if(activity.type!=='assign'||typeof activity.id!=='number'||!Number.isSafeInteger(activity.id)||seenAssignments.has(activity.id))continue;
      seenAssignments.add(activity.id);
      await call('get_assignment',{cmid:activity.id},String(activity.id));
    }
  }
  const required=['list_courses','get_course','list_activities','get_overview','get_weekly_tasks','upcoming','get_learning_overview',
    'list_videos','get_video_attendance','list_announcements','get_announcement','list_notifications','list_files','get_assignment',
    'auth_status','get_setup_status'];
  return {format:1,entries,uncovered:required.filter(tool=>!Object.values(entries).some(entry=>entry.tool===tool))};
}

export async function writeSnapshot(server:string,out:string,range:{from?:string;to?:string}) {
  const env=Object.fromEntries(Object.entries(process.env).filter(([key,value])=>value!==undefined&&
    !['DEBUG','PWDEBUG','NODE_DEBUG'].includes(key))) as Record<string,string>;
  env.LEARNUS_CACHE_ENABLED='0';
  env.LEARNUS_CACHE_TTL_SECONDS='0';
  const executable=path.resolve(server);
  const transport=new StdioClientTransport({command:process.execPath,args:[executable],cwd:path.dirname(path.dirname(executable)),env,stderr:'pipe'});
  const client=new Client({name:'learnus-snapshot',version:'1.0.0'});
  // Drain diagnostics without including them in the snapshot.
  transport.stderr?.on('data',()=>undefined);
  try{
    await client.connect(transport);
    const snapshot=await captureSnapshot(client,range);
    await atomicWrite(path.resolve(out),JSON.stringify(snapshot,null,2)+'\n','private');
    return snapshot;
  }finally{await client.close();}
}
