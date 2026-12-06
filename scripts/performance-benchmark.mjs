import path from 'node:path';
import { pathToFileURL } from 'node:url';
const distOption=process.argv.indexOf('--dist');
const root=path.resolve(distOption<0?'dist':process.argv[distOption+1]);
const load=name=>import(pathToFileURL(path.join(root,name)).href);
const [{LearnUsClient},{PlaywrightAuthManager}]=await Promise.all([load('client/LearnUsClient.js'),load('auth/PlaywrightAuthManager.js')]);

const marker='<script>M.cfg={sesskey:"synthetic"}</script><a href="/login/logout.php">Logout</a>';
const dashboard=marker+'<a href="/course/view.php?id=7">Synthetic course</a>';
const course=marker+`<h1>Synthetic course</h1><main class="course-content">
<li class="activity modtype_assign" id="module-11"><a href="/mod/assign/view.php?id=11">Submitted assignment</a><img src="/completion-auto-y"><span data-condition="Make a submission" data-completion-state="1"></span></li>
<li class="activity modtype_assign" id="module-14"><a href="/mod/assign/view.php?id=14">Open assignment</a></li>
<li class="activity modtype_vod" id="module-12"><a href="/mod/vod/view.php?id=12">Required video</a></li>
<li class="activity modtype_ubfile" id="module-13"><a href="/mod/ubfile/view.php?id=13">Course file</a></li>
<section class="course-article"><header class="course-article-header"><h5>Announcements</h5></header><div class="article-list-item"><a href="/mod/ubboard/article.php?id=10&amp;bwid=21"><span class="article-subject">Synthetic</span></a><span class="article-date">2026-09-04</span></div></section></main>`;
const assignment=(id)=>marker+`<main><h1>Synthetic assignment</h1><table><tr><th>Due date</th><td>2026-09-03</td></tr><tr><th>Submission status</th><td>${id==='11'?'Submitted for grading':'Not submitted'}</td></tr></table></main>`;
const report='<table class="user_progress"><tr><th>Week</th><th>Content</th><th>Length</th><th>Position</th><th>Progress</th></tr><tr><td>1</td><td><a href="/mod/vod/view.php?id=12">Synthetic video</a></td><td>10:00</td><td>05:00<button data-modname="vod" data-modid="901"></button></td><td>50%</td></tr></table>';
const event={id:1,cmid:11,courseid:7,name:'Assignment due',modulename:'assign',eventtype:'due',timesort:Date.parse('2026-09-03T23:59:00+09:00')/1000};
const range={from:'2026-09-01',to:'2026-09-07'};
const fanout=process.argv.includes('--weekly-fanout');
const verified=process.argv.includes('--verified-dates');
const courseIds=Array.from({length:11},(_,index)=>40+index);
const fanoutCourse=id=>marker+`<h1>${id==='50'?'법정의무교육':'Synthetic course'}</h1><div class="course-content">${
  Array.from({length:6},(_,offset)=>`<li class="activity modtype_assign" id="module-${Number(id)*100+offset}"${
    offset<3?' data-duedate="2026-08-20"':verified&&(offset<5||Number(id)>45)?' data-duedate="2026-09-03T00:00:00+09:00"':''}><a href="/mod/assign/view.php?id=${Number(id)*100+offset}">Task</a>${
    verified&&offset>=3?(offset<5||Number(id)>45?'<span data-condition="Make a submission" data-completion-state="0"></span>':'<img src="/completion-auto-n">'):''}</li>`).join('')}${
  Array.from({length:2},(_,offset)=>`<li class="activity modtype_quiz" id="module-${Number(id)*100+10+offset}" data-timeopen="2026-09-${offset?'16':'06'}"><a href="/mod/quiz/view.php?id=${Number(id)*100+10+offset}">Quiz</a></li>`).join('')}${
  Number(id)<=41?'<li class="activity modtype_vod" id="module-12"><a href="/mod/vod/view.php?id=12">Required video</a></li>':''}
  <section class="course-article"><header class="course-article-header"><h5>Announcements</h5></header><a href="/mod/ubboard/view.php?id=${id}">More</a></section></div>`;
const fanoutBoard=id=>marker+`<ul><li><a href="/mod/ubboard/article.php?id=${id}&amp;bwid=1">Notice</a><time datetime="2026-09-04">Date</time></li></ul>`;
const delay=()=>new Promise(resolve=>setTimeout(resolve,25));
function fixture(){
  const auth=new PlaywrightAuthManager({getCredentials:async()=>{throw Error('Unexpected login');}});
  auth.ensureAuthenticated=async()=>{};
  auth.session.sesskey='synthetic';
  Object.defineProperty(auth.session,'active',{value:true});
  const paths={};
  const response=(url,body)=>({url:()=>url,status:()=>200,ok:()=>true,text:async()=>body,dispose:async()=>{}});
  const request={
    get:async url=>{
      await delay();
      const {pathname,searchParams}=new URL(url);
      paths[pathname]=(paths[pathname]??0)+1;
      const id=searchParams.get('id');
      if(fanout){
        const html=pathname==='/'?marker+courseIds.map(id=>`<a href="/course/view.php?id=${id}">${id===50?'법정의무교육':'Synthetic course'}</a>`).join(''):
          pathname==='/course/view.php'?fanoutCourse(id):pathname==='/mod/ubboard/view.php'?fanoutBoard(id):
          pathname==='/mod/assign/view.php'?assignment(id).replace('2026-09-03',Number(id)%100<3?'2026-08-20':'2026-09-03'):
          pathname.startsWith('/report/')?report:marker;
        return response(url,html);
      }
      const body=pathname==='/'?'<main>Neutral landing page</main>':pathname==='/my/'?dashboard:pathname==='/course/view.php'?course:
        pathname==='/mod/assign/view.php'?assignment(searchParams.get('id')):pathname.startsWith('/report/')?report:
        marker+'<article><h2>Notice</h2><div class="article-content">Synthetic</div><time datetime="2026-09-04">Date</time></article>';
      return response(url,pathname==='/'&&searchParams.get('lang')===null?dashboard:body);
    },
    post:async(url,options)=>{
      await delay();
      const {pathname}=new URL(url);
      paths[pathname]=(paths[pathname]??0)+1;
      return response(url,pathname.startsWith('/lib/')?JSON.stringify([{error:false,data:{events:options.data[0].args.aftereventid?[]:[event]}}]):
        '<div class="media-lists"><a class="media" data-id="31" href="/mod/assign/view.php?id=11"><div class="media-body"><div class="text-title">Synthetic</div><small>2026-09-05</small></div></a></div>');
    },
  };
  if(auth.session.getDataContext)auth.session.getDataContext=async()=>({request});
  else auth.session.getContext=async()=>({request});
  return {client:new LearnUsClient(auth),paths};
}
const cases=[
  ['auth_status',c=>c.auth.status()],
  ['list_courses',c=>c.listCourses()],
  ['list_courses (dates)',c=>c.listCourses(true)],
  ['get_course',c=>c.getCourse(7)],
  ['list_activities',c=>c.listActivities(7)],
  ['get_assignment',c=>c.getAssignment(11)],
  ['upcoming',c=>c.upcoming(range)],
  ['list_announcements',c=>c.listAnnouncements({courseId:'7'})],
  ['get_announcement',c=>c.getAnnouncement('10','21')],
  ['list_notifications',c=>c.listNotifications()],
  ['list_videos',c=>c.listVideos({courseId:'7'})],
  ['get_video_attendance',c=>c.getVideoAttendance({courseId:'7'})],
  ['get_learning_overview',c=>c.learningOverview({week:'all'})],
  ['list_files',c=>c.listFiles({courseId:'7'})],
  ['get_overview',c=>c.getOverview(range)],
  ['get_weekly_tasks',c=>c.getWeeklyTasks(range)],
  ['list_courses after learning',c=>c.listCourses(),c=>c.learningOverview({week:'all'})],
  ['learning after attendance',c=>c.learningOverview({courseId:'7',week:'all'}),c=>c.getVideoAttendance({courseId:'7'})],
  ['get_overview (repeat)',c=>c.getOverview(range),c=>c.getOverview(range)],
  ['get_weekly_tasks (repeat)',c=>c.getWeeklyTasks(range),c=>c.getWeeklyTasks(range)],
];
for(const [tool,call,prepare] of fanout?cases.filter(([tool])=>tool==='get_weekly_tasks'):cases){
  const {client,paths}=fixture();
  await prepare?.(client);
  for(const key of Object.keys(paths))delete paths[key];
  client.resetPerformanceMetrics();
  const start=performance.now();
  await call(client);
  const {cacheHits,cacheHitsByKey,coalescedRequests,requestsByCategory,requestsByPattern,tools}=client.performanceMetrics();
  console.log(JSON.stringify({tool,elapsedMs:Math.round(performance.now()-start),requests:Object.values(paths).reduce((a,b)=>a+b,0),cacheHits,
    cacheHitsByKey,coalescedRequests,paths,requestsByCategory,requestsByPattern,tools}));
}
