import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureSnapshot } from '../dist/snapshot.js';
import { compareSnapshots } from './compare-snapshots.mjs';

const range={from:'2026-09-07',to:'2026-09-21'};
const marker='<body class="loggedin"><script>M.cfg={sesskey:"fixture"}</script><a href="/login/logout.php">Logout</a>';
const title='글쓰기와 컴퓨팅 (TST1000)';
const assignment=(id,name)=>'<li class="activity modtype_assign" id="module-'+id+'"><a href="/mod/assign/view.php?id='+id+'">'+name+'</a><img src="/completion-auto-n"></li>';
const activity=(type,id,name,inner='')=>'<li class="activity modtype_'+type+'" id="module-'+id+'"><a href="/mod/'+type+'/view.php?id='+id+'">'+name+'</a>'+inner+'</li>';
const course=(id,edge)=>marker+'<h1 class="coursename">'+(id==='7'?title:'학기 근거 비교')+'</h1><div class="course-content"'+(id==='7'||!edge?' data-semester="2026-2"':'')+'>'+
  '<li class="section"><h3 class="sectionname">2주차 [9월 7일 - 9월 21일]</h3><ul>'+
  (id==='7'?assignment(11,'최종 포트폴리오')+assignment(15,'완료 과제')+assignment(16,'연장 과제')+
    activity('vod',12,'온라인 강의','<img src="/completion-auto-n"><div class="contentafterlink">필수 시청</div>')+
    activity('vod',18,'다음 강의 2026-09-14 00:00 ~ 2026-09-18 23:59','<img src="/completion-auto-n">')+
    activity('vod',19,'완료 강의','<img src="/completion-auto-y">')+
    activity('quiz',14,'중간 퀴즈','<img src="/completion-auto-n">')+activity('ubfile',13,'한국어 읽기 자료','<img src="/completion-auto-y">')+activity('ubboard',21,'강좌 공지사항'):
    assignment(31,'다른 과제')+activity('quiz',32,'보충 퀴즈'))+'</ul></li>'+
  (id==='7'?'<section class="course-article"><header class="course-article-header"><h5>Announcements</h5></header>'+
    '<a href="/mod/ubboard/view.php?id=21">More</a><div class="article-list-item"><a href="/mod/ubboard/article.php?id=21&amp;bwid=4"><span class="article-subject">한국어 공지</span></a><span class="article-date">2026-09-09</span></div></section>':'')+'</div>';
const due={11:'2026-09-14T23:59:00+09:00',15:'2026-09-11T23:59:00+09:00',16:'2026-09-20T23:59:00+09:00',31:'2026-09-18T23:59:00+09:00'};
const event=Object.entries(due).map(([id,date],index)=>({id:index+1,cmid:Number(id),courseid:id==='31'?8:7,modulename:'assign',eventtype:'due',name:'과제 제출 기한',timesort:Date.parse(date)/1000}));
const report='<table class="user_progress"><tr><th>Week</th><th>Content</th><th>Required time</th><th>Watched time</th><th>Attendance</th></tr>'+
  '<tr><td>2</td><td><a href="/mod/vod/view.php?id=12">온라인 강의</a></td><td>10:00</td><td>05:00</td><td>X</td></tr>'+
  '<tr><td>2</td><td><a href="/mod/vod/view.php?id=19">완료 강의</a></td><td>10:00</td><td>10:00</td><td>O</td></tr></table>';
const board='<table><tr><th>Title</th><th>Author</th><th>Date</th></tr>'+
  '<tr><td><a href="/mod/ubboard/article.php?id=21&amp;bwid=4">한국어 공지</a></td><td>강사</td><td>2026-09-09</td></tr>'+
  '<tr><td><a href="/mod/ubboard/article.php?id=21&amp;bwid=5">게시판 전용 공지</a></td><td>강사</td><td>2026-09-10</td></tr></table>';

function response(url,text,status=200){return {status:()=>status,ok:()=>status>=200&&status<300,url:()=>url,text:async()=>text,dispose:async()=>{}};}

export async function fixtureSnapshot(dist,edge=false){
  const module=name=>import(pathToFileURL(path.join(path.resolve(dist),name)).href);
  const [{PlaywrightAuthManager},{SessionManager},{LearnUsClient},{createServer},{Setup},{SetupSettings}]=await Promise.all([
    module('auth/PlaywrightAuthManager.js'),module('auth/SessionManager.js'),module('client/LearnUsClient.js'),module('tools/index.js'),module('setup/Setup.js'),module('setup/Settings.js'),
  ]);
  const httpSession=typeof SessionManager.prototype.newDataSession==='function';
  let language=httpSession?'en':'ko';
  const requests={get:async(url)=>{
    const {pathname,searchParams}=new URL(url),id=searchParams.get('id'),article=searchParams.get('bwid');
    if(pathname==='/'||pathname==='/my/')return response(url,marker+'<li><a href="/course/view.php?id=7">'+title+'</a></li><li><a href="/course/view.php?id=8">학기 근거 비교</a></li>');
    if(pathname==='/course/view.php')return response(url,course(id,edge));
    if(pathname==='/mod/assign/view.php'){
      if(edge&&id==='31')return response(url,marker+'Missing activity',404);
      return response(url,marker+'<main><h2>과제 '+id+'</h2><div id="intro">한국어 과제 안내. <a href="/pluginfile.php/100/mod_assign/introattachment/0/reading.pdf?forcedownload=1">첨부</a></div><table>'+
        '<tr><th>Due date</th><td><time datetime="'+due[id]+'"></time></td></tr><tr><th>Submission status</th><td>'+
        (id==='15'?(language==='ko'?'제출 완료':'Submitted for grading'):(language==='ko'?'미제출':'Not submitted'))+'</td></tr>'+
        '<tr><th>Grading status</th><td>'+(language==='ko'?'채점되지 않음':'Not graded')+'</td></tr>'+
        (language==='en'?'<tr><th>Time remaining</th><td>1 day 23 hours</td></tr>':'')+'</table></main>');
    }
    if(pathname==='/mod/quiz/view.php')return response(url,marker+'<main class="quizinfo"><div>Opens: 2026-09-14 09:00</div><div>Closes: 2026-09-21 23:59</div><p>No attempts have been made</p></main>');
    if(pathname==='/mod/ubboard/view.php')return response(url,marker+(language==='ko'?board:board.replace('2026-09-10','Thursday, 10 September')));
    if(pathname==='/mod/ubboard/article.php')return response(url,marker+'<article><h2>공식 공지 '+article+'</h2><div class="article-content">누락 없이 보존해야 하는 한국어 본문입니다.</div><time datetime="2026-09-09T10:30:00+09:00"></time>'+
      '<div class="attachments"><a href="/pluginfile.php/100/mod_ubboard/attachment/4/notice.pdf?forcedownload=1">공지 파일</a></div></article>');
    if(pathname==='/report/ubcompletion/progress.php'&&edge)return response(url,marker+
      '<a href="/report/ubcompletion/user_progress_a.php?id='+id+'">Attendance report</a>'+
      '<a href="/report/ubcompletion/user_progress_a.php?lang=ko&amp;id='+id+'">Same report</a>');
    if(pathname.startsWith('/report/'))return response(url,marker+report);
    if(pathname==='/mod/ubfile/view.php')return response(url,marker+'<a href="/pluginfile.php/100/mod_ubfile/attachment/0/course.pdf?forcedownload=1">자료</a>');
    return response(url,marker+'<main></main>',404);
  },post:async(url,opts)=>response(url,opts.form?
    '<div class="media-lists"><a class="media unread" data-id="91" href="/mod/assign/view.php?id=11"><div class="media-body"><div class="text-title">과제 알림</div><small>2026-09-10</small></div></a></div>':
    JSON.stringify([{error:false,data:{events:event}}]))};
  const fetcher=async(url,init)=>{
    const {pathname,searchParams}=url;
    if(pathname==='/passni/sso/spLogin2.php'){
      language='en';
      return new Response(null,{status:302,headers:{location:'/'}});
    }
    if(pathname==='/my/'&&searchParams.get('lang')==='ko')language='ko';
    if(init.method==='POST'){
      const item=await requests.post(url.href,{form:init.body instanceof URLSearchParams});
      return new Response(await item.text(),{status:item.status()});
    }
    const item=await requests.get(url.href);
    return new Response('<html lang="'+language+'">'+await item.text()+'</html>',{status:item.status(),headers:{'content-type':'text/html'}});
  };
  const auth=new PlaywrightAuthManager({getCredentials:async()=>({id:'fixture',password:'fixture'})},
    new SessionManager(undefined,fetcher),undefined,()=> 'http',false);
  if(!httpSession){
    auth.session.sesskey='fixture';
    Object.defineProperty(auth.session,'active',{value:true});
    auth.ensureAuthenticated=async()=>{};
    auth.session.getContext=async()=>({request:requests});
  }
  const settings=new SetupSettings(path.resolve('fixture-profile-placeholder.env'),{LEARNUS_ID:'fixture',LEARNUS_PASSWORD:'fixture'});
  const server=createServer(new LearnUsClient(auth),new Setup(settings,auth));
  const client=new Client({name:'snapshot-fixture',version:'1'});
  const [left,right]=InMemoryTransport.createLinkedPair();
  try{
    await server.connect(left);
    await client.connect(right);
    return await captureSnapshot(client,range);
  }finally{await client.close();await server.close();await auth.close();}
}

export async function compareFixtures(baseline,current){
  const NativeDate=Date;
  const fixed='2026-09-10T00:00:00Z';
  globalThis.Date=class extends NativeDate{
    constructor(...args){super(...(args.length?args:[fixed]));}
    static now(){return NativeDate.parse(fixed);}
  };
  try{
    const results=[];
    for(const edge of [false,true]){
      const before=await fixtureSnapshot(baseline,edge),after=await fixtureSnapshot(current,edge);
      results.push({fixture:edge?'partial source and linked report':'full Korean coursework',...compareSnapshots(before,after)});
    }
    return results;
  }finally{globalThis.Date=NativeDate;}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [baseline,current='dist']=process.argv.slice(2);
  if(!baseline)throw new Error('Baseline dist path required');
  const results=await compareFixtures(baseline,current);
  console.log(JSON.stringify(results,null,2));
  if(results.some(result=>result.differences.length||result.uncovered.length))process.exitCode=1;
}
