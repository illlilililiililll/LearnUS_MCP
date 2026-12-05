import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { PlaywrightAuthManager } from '../src/auth/PlaywrightAuthManager.js';
import { LearnUsClient } from '../src/client/LearnUsClient.js';
import { downloadDirectory, FileClient } from '../src/client/FileClient.js';
import { errorMessages } from '../src/errors.js';
import { parseAnnouncement } from '../src/parser/announcement.js';
import { parseAssignment } from '../src/parser/assignment.js';
import { parseCourse } from '../src/parser/course.js';
import { currentWeek, parseCompletionReport, parseCourseContext, requiredVideo, resolveVideo } from '../src/parser/learning.js';

const origin = 'https://ys.learnus.org';
const marker = '<script>M.cfg={sesskey:"synthetic"}</script><a href="/login/logout.php">Logout</a>';
const date = '2026-12-08T13:05:00+09:00';
const range = { from:'2026-12-07', to:'2026-12-13' };
const reportUrl = origin + '/report/ubcompletion/user_progress_a.php';
const noReport = { mode:'unknown' as const, entries:[], warnings:[] };
const noticeDiagnostics = {courseCount:0,announcementWidgetCount:0,emptyCourseCount:0,boardCount:0,boardRequestCount:0,announcementCount:0,parserMismatchCount:0};
const response = (url:string, body:string, status=200) => ({
  url:()=>url, text:async()=>body, status:()=>status, ok:()=>status<400, dispose:vi.fn(),
});
function harness(getBody:(url:URL)=>{body:string;status?:number}=()=>({body:marker}), events:unknown[]=[]) {
  const auth = new PlaywrightAuthManager({getCredentials:vi.fn()});
  auth.session.sesskey = 'synthetic';
  const ensure = vi.spyOn(auth,'ensureAuthenticated').mockResolvedValue();
  const get = vi.fn(async (url:string) => {
    const {body,status}=getBody(new URL(url));
    return response(url,body,status);
  });
  const post = vi.fn(async (url:string) => response(url,JSON.stringify([{error:false,data:{events}}])));
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get,post}} as never);
  return {client:new LearnUsClient(auth),get,post,ensure};
}
function overviewSources(client:LearnUsClient) {
  vi.spyOn(client,'listCourses').mockResolvedValue({courses:[{id:7,url:origin+'/course/view.php?id=7'}],warnings:[]});
  vi.spyOn(client,'listAnnouncements').mockResolvedValue({items:[],warnings:[],diagnostics:noticeDiagnostics});
  return {
    activities:vi.spyOn(client,'listActivities'),
    assignments:vi.spyOn(client,'getAssignment'),
    upcoming:vi.spyOn(client,'upcoming').mockResolvedValue({events:[],warnings:[],truncated:false}),
  };
}
const assignment = (cmid:number,submissionStatus?:string,dueDate?:string) => ({
  cmid,url:origin+'/mod/assign/view.php?id='+cmid,submissionStatus,dueDate,extraFields:[],warnings:[],attachments:[],
});
const video = (id:number, name:string, extra='') => '<li class="activity modtype_vod" id="module-'+id+'" '+extra+'><span class="instancename">'+name+'</span></li>';
const section = (week:number, body:string, extra='') => '<li class="section '+extra+'"><h3 class="sectionname">'+week+'주차</h3><ul>'+body+'</ul></li>';

it('01 keeps an existing course-code suffix in the download folder exactly once',()=>{
  const courseName='객체지향프로그래밍 (CAS1102.02-00)';
  const directory=downloadDirectory(tmpdir(),{courseId:'7',courseName,courseCode:'CAS1102.02-00',semester:{year:2026,term:2,source:'learnus'}});
  expect(path.basename(directory)).toBe(courseName);
});

it('02 distinguishes missing assignments, unknown file IDs and reversed dates',async()=>{
  const missing=harness(()=>({body:'not found',status:404}));
  await expect(missing.client.getAssignment(1)).rejects.toMatchObject({code:'NOT_FOUND'});
  for(const status of [200,500]){
    const moodleError=harness(()=>({status,body:'<main id="region-main"><p data-errorcode="invalidcoursemodule">Invalid course module ID</p></main>'}));
    await expect(moodleError.client.getAssignment(1)).rejects.toMatchObject({code:'NOT_FOUND'});
  }
  const unused=harness();
  await expect(unused.client.downloadFile('cb2ab3ba-e2a0-4812-b5f3-63b3399ca10d')).rejects.toMatchObject({code:'FILE_ID_EXPIRED_OR_UNKNOWN'});
  await expect(unused.client.upcoming({from:range.to,to:range.from})).rejects.toMatchObject({code:'INVALID_DATE_RANGE'});
  expect(unused.ensure).not.toHaveBeenCalled();
  expect(errorMessages.NOT_FOUND).toBeTruthy();
  expect(errorMessages.INVALID_DATE_RANGE).toMatch(/from.*to/);
});

it('03 directs an expired ID from another MCP process back to file discovery',()=>{
  const first=new FileClient(),next=new FileClient();
  const file=first.register(origin+'/mod/ubfile/view.php?id=71','Example.pdf','ubfile','7');
  expect(()=>next.requestUrl(file.fileId)).toThrow('FILE_ID_EXPIRED_OR_UNKNOWN');
  expect(errorMessages.FILE_ID_EXPIRED_OR_UNKNOWN).toContain('learnus_list_files');
});

it('04 ranks unsubmitted assignments by deadline ahead of completed assignments before truncating',async()=>{
  const {client}=harness(),sources=overviewSources(client);
  sources.activities.mockResolvedValue({activities:[{type:'assign',id:20},{type:'assign',id:4656983},{type:'assign',id:4652915}]});
  sources.assignments.mockImplementation(async id=>id===20?assignment(id,'제출 완료','2026-12-07'):
    assignment(id,'제출 안 함',id===4652915?date:'2026-12-10'));
  const result=await client.getOverview({...range,maxItemsPerSection:2});
  expect(result.assignments?.map(item=>item.cmid)).toEqual([4652915,4656983]);
  expect(result.truncated).toBe(true);
});

it('05 marks the observed Korean unsubmitted status and known deadline actionable',async()=>{
  const {client}=harness(),sources=overviewSources(client);
  sources.activities.mockResolvedValue({activities:[{type:'assign',id:4652915}]});
  sources.assignments.mockResolvedValue(assignment(4652915,' 제출 안 함. ',date));
  expect((await client.getOverview(range)).assignments).toMatchObject([{cmid:4652915,dueDate:date,classification:'actionable'}]);
});

it('06 returns only the course-highlighted current week and reports an unknown week explicitly',async()=>{
  const {client}=harness();
  const context=parseCourseContext('<div class="course-content">'+section(1,video(1,'First'))+section(2,video(2,'Current'),'current')+section(3,video(3,'Next'))+'</div>','7');
  vi.spyOn(client,'courseContext').mockResolvedValue(context);
  const report=vi.spyOn(client,'getVideoAttendance').mockResolvedValue({mode:'unknown',items:context.videos,currentWeek:currentWeek(context.weeks),warnings:[]});
  const current=await client.learningOverview({courseId:'7',week:'current'});
  expect(current.currentWeek).toBe(2);
  expect(current.courses[0].items.map(item=>item.videoId)).toEqual(['2']);
  expect((await client.learningOverview({courseId:'7',week:'all'})).courses[0].items).toHaveLength(3);
  report.mockResolvedValue({mode:'unknown',items:context.videos,currentWeek:undefined,warnings:[]});
  expect(await client.learningOverview({courseId:'7',week:'current'})).toMatchObject({courses:[{items:[]}],warnings:['CURRENT_WEEK_UNCONFIRMED']});
});

it('07 separates a VOD label, availability and duration in course and weekly results',async()=>{
  const html='<div class="course-content">'+section(15,video(4521652,'15주차 강의 2026-12-07 00:00:00 ~ 2026-12-13 23:59:59 34:38'))+'</div>';
  const url=origin+'/mod/vod/view.php?id=4521652';
  const metadata={url,systemAvailableFrom:'2026-12-07T00:00:00+09:00',systemAvailableUntil:'2026-12-13T23:59:59+09:00',contentLengthSeconds:2078};
  expect(parseCourse(html).activities[0]).toMatchObject({...metadata,name:'15주차 강의'});
  const {client}=harness(),sources=overviewSources(client),context=parseCourseContext(html,'7');
  sources.activities.mockResolvedValue({activities:[]});
  vi.spyOn(client,'getVideoAttendance').mockResolvedValue({mode:'unknown',items:context.videos.map(item=>resolveVideo(item,noReport,Date.parse(date))),currentWeek:15,warnings:[]});
  expect((await client.getWeeklyTasks(range)).learning?.unknown[0]).toMatchObject({...metadata,title:'15주차 강의'});
});

it('08 trims the author label separator without changing the name',()=>{
  const html='<article><h2>공지</h2><div class="author"><span class="label">작성자</span> :  예시 작성자</div><div class="content">본문</div></article>';
  expect(parseAnnouncement(html,'10','20').item?.author).toBe('예시 작성자');
});

it('09 drops unresolved submission templates and keeps actual extra fields',()=>{
  const html='<table class="submissionstatustable"><tr><th>제출물 설명</th><td>___picture______name___ ...</td></tr><tr><th>참고</th><td>실제 설명</td></tr></table>';
  expect(parseAssignment(html).extraFields).toEqual([{label:'참고',value:'실제 설명'}]);
});

it('10 renders the same instant from the calendar and assignment in Asia/Seoul',async()=>{
  const {client}=harness(undefined,[{id:1,timesort:Date.parse(date)/1000}]);
  const result=await client.upcoming(range);
  const html='<table class="submissionstatustable"><tr><th>Due date</th><td>2026-12-08T04:05:00Z</td></tr></table>';
  expect(result.events[0].date).toBe(date);
  expect(parseAssignment(html).dueDate).toBe(date);
});

it('11 infers the next midnight from a body deadline and reports its confidence',()=>{
  const html='<div id="intro">12월22일 밤12시까지 제출해 주세요.</div>';
  const now=Date.parse('2026-12-02T12:00:00+09:00');
  expect(parseAssignment(html,now)).toMatchObject({dueDate:'2026-12-23T00:00:00+09:00',dueDateSource:'description',dueDateConfidence:'low'});
  expect(parseAssignment(html.replace('12월','2026년 12월'),now)).toMatchObject({dueDateConfidence:'medium'});
  const structured=html+'<table class="submissionstatustable"><tr><th>Due date</th><td>2026-12-24 17:00</td></tr></table>';
  expect(parseAssignment(structured,now)).toMatchObject({dueDate:'2026-12-24T17:00:00+09:00',dueDateSource:'status',dueDateConfidence:'high'});
  expect(parseAssignment(html.replace('제출해 주세요.','제출, 12월 25일까지 재제출'),now).dueDate).toBeUndefined();
});

it('12 retains assignment instance IDs and links only canonical module evidence',async()=>{
  const when=Date.parse(date)/1000;
  const {client}=harness(undefined,[
    {id:9821936,timesort:when,modulename:'assign',instance:14,courseid:7,action:{url:'/mod/assign/view.php?id=71'}},
    {id:9821937,timesort:when,modulename:'assign',instance:15,courseid:7,action:{url:'https://external.invalid/mod/assign/view.php?id=72'}},
  ]);
  const upcoming=await client.upcoming(range);
  expect(upcoming.events).toMatchObject([{id:9821936,instanceId:14,cmid:71},{id:9821937,instanceId:15}]);
  expect(upcoming.events[1].cmid).toBeUndefined();
  const sources=overviewSources(client);sources.upcoming.mockResolvedValue(upcoming);
  sources.activities.mockResolvedValue({activities:[{type:'assign',id:72,instanceId:15}]});
  sources.assignments.mockResolvedValue(assignment(72,'미제출',date));
  expect((await client.getOverview(range)).upcoming?.[1]).toMatchObject({instanceId:15,cmid:72});
});

it('13 exposes undated incomplete assignments separately in both summaries',async()=>{
  const {client}=harness(),sources=overviewSources(client);
  sources.activities.mockResolvedValue({activities:[{type:'assign',id:4560958,name:'OT레포트제출함',completionState:'incomplete'},{type:'assign',id:22}]});
  sources.assignments.mockImplementation(async id=>assignment(id,id===22?'제출 완료':undefined));
  vi.spyOn(client,'getVideoAttendance').mockResolvedValue({mode:'unknown',items:[],currentWeek:undefined,warnings:[]});
  for(const result of [await client.getOverview(range),await client.getWeeklyTasks(range)]){
    expect(result.undatedAssignments).toMatchObject([{cmid:4560958,title:'OT레포트제출함',completionState:'incomplete'}]);
    expect(result.assignments?.map(item=>item.cmid)).not.toContain(4560958);
  }
});

it('14 discovers course resource board attachments without following outside URLs',async()=>{
  const {client,get}=harness(url=>{
    if(url.pathname==='/mod/ubboard/view.php')return {body:'<table><tr><td><a href="/mod/ubboard/article.php?id=4534210&amp;bwid=31">자료실 글</a></td></tr></table>'};
    return {body:'<div class="ubboard_view"><div class="attachments"><a href="/pluginfile.php/9/mod_ubboard/article/31/example.pdf">강의자료.pdf</a><a href="https://external.invalid/pluginfile.php/9/mod_ubboard/article/31/private.pdf">External</a></div></div>'};
  });
  const board='<div class="course-content"><li class="activity modtype_ubboard" id="module-4534210"><a href="/mod/ubboard/view.php?id=4534210">자료실</a></li></div>';
  vi.spyOn(client,'courseContext').mockResolvedValue(parseCourseContext(board,'7'));
  expect(await client.listFiles({courseId:'7',scope:'board'})).toMatchObject({items:[{sourceType:'board',parentId:'31',fileName:'강의자료.pdf'}],warnings:[]});
  expect(get.mock.calls.map(([url])=>new URL(url).pathname)).toEqual(['/mod/ubboard/view.php','/mod/ubboard/article.php']);
});

it('15 matches attendance by module instance and excludes staff and alternative student videos',()=>{
  const html='<h1 class="coursename">폭력예방교육</h1><div class="course-content" data-semester="2026-2">'+
    section(1,video(81,'학생용 영상','data-instance="901"')+video(82,'교직원용 영상')+
      video(83,'학생용 영상 (영문)')+video(84,'학생용 영상 (중문)'))+'</div>';
  const context=parseCourseContext(html,'7');
  const report=parseCompletionReport('<table><tr><th>주차</th><th>강의 자료</th><th>출석</th></tr><tr><td>1</td><td>학생용 영상<button data-modname="vod" data-modid="901"></button></td><td>X</td></tr>' +
    '<tr><td>1</td><td>학생용 영상 (영문)</td><td>X</td></tr></table>',reportUrl);
  const items=context.videos.map(item=>resolveVideo(item,report,Date.parse(date),[],context.videos));
  expect(context.semester).toEqual({year:2026,term:2,source:'learnus'});
  expect(context.warnings).not.toContain('SEMESTER_UNCONFIRMED');
  expect(items.map(item=>item.attendanceTarget)).toEqual(['yes','no','no','no']);
  expect(items[0]).toMatchObject({attendanceStatus:'not_attended',applicability:'required',warnings:[]});
  expect(items[2]).toMatchObject({attendanceStatus:'not_attended',applicability:'optional',confidence:'medium',warnings:[]});
  const duplicate={...context.videos[2],videoId:'95'};
  expect(resolveVideo({...context.videos[2],completionState:'incomplete'},report,Date.parse(date),[],[...context.videos,duplicate])).toMatchObject({
    attendanceStatus:'unknown',warnings:['REPORT_IDENTITY_UNRESOLVED'],
  });
});

it('16 reads quiz completion controls and uses only the quiz view page for attempt evidence',async()=>{
  const {client,get}=harness(url=>url.pathname==='/course/view.php'?{body:marker+'<div class="course-content">' +
    '<li class="activity modtype_quiz" id="module-91"><a href="/mod/quiz/view.php?id=91">퀴즈</a><span data-completion-state="1"></span></li>'+
    '<li class="activity modtype_quiz" id="module-92"><a href="/mod/quiz/view.php?id=92">퀴즈</a><span class="activitycompletion">Tracking</span></li></div>'}:
    {body:marker+'<table class="quizattemptsummary"><tr><th>Attempt</th><th>State</th></tr><tr><td>1</td><td>Finished</td></tr></table>'});
  expect((await client.getCourse(7)).activities).toMatchObject([
    {id:91,completionState:'complete'},{id:92,completionState:'complete',completionBasis:'quiz_attempt'},
  ]);
  expect(get.mock.calls.map(([url])=>new URL(url).pathname)).toEqual(['/course/view.php','/mod/quiz/view.php']);
});

const recheckRange={from:'2026-11-30',to:'2026-12-06'};
const recheckCourseId=295108;
const emptyAttendance={mode:'unknown' as const,items:[],currentWeek:undefined,warnings:[]};
const activityBoard=(id:number,title:string)=>'<div class="course-content"><li class="activity modtype_ubboard" id="module-'+id+'"><a href="/mod/ubboard/view.php?id='+id+'">'+title+'</a></li></div>';
const articleRow=(id:number,board:number,dateText:string)=>'<tr><td><a href="/mod/ubboard/article.php?id='+board+'&amp;bwid='+id+'">공지 '+id+'</a></td><td class="date">'+dateText+'</td></tr>';

it('A retains the incomplete OT assignment when its detail fails and ignores counts outside the week for truncation',async()=>{
  const {client}=harness(),sources=overviewSources(client);
  sources.activities.mockResolvedValue({activities:[{type:'assign',id:4560958,name:'OT레포트제출함',completionState:'incomplete'}]});
  sources.assignments.mockRejectedValue(new Error('Detail unavailable'));
  vi.mocked(client.listAnnouncements).mockResolvedValue({items:[
    {id:'31',moduleId:'14',title:'첫 공지',createdAt:'2026-11-30T10:34:00+09:00',url:origin+'/mod/ubboard/article.php?id=14&bwid=31'},
    {id:'32',moduleId:'14',title:'둘째 공지',createdAt:'2026-12-01T10:34:00+09:00',url:origin+'/mod/ubboard/article.php?id=14&bwid=32'},
  ],warnings:[],diagnostics:{...noticeDiagnostics,announcementCount:22},truncated:false});
  vi.spyOn(client,'getVideoAttendance').mockResolvedValue(emptyAttendance);
  for(const result of [await client.getOverview({...recheckRange,courseId:recheckCourseId}),await client.getWeeklyTasks({...recheckRange,courseId:String(recheckCourseId)})]){
    expect(result).toMatchObject({assignments:[],truncated:false,undatedAssignments:[{
      cmid:4560958,title:'OT레포트제출함',courseId:recheckCourseId,completionState:'incomplete',classification:'unknown',
    }]});
    expect(result.announcements).toHaveLength(2);
    expect(result.warnings).toContain('ASSIGNMENTS_PARTIAL');
  }
  sources.assignments.mockResolvedValue({...assignment(4560958,'제출 안 함','2026-11-05'),dueDateSource:'description',dueDateConfidence:'low'});
  expect((await client.getOverview({...recheckRange,courseId:recheckCourseId})).undatedAssignments).toMatchObject([{cmid:4560958,dueDateConfidence:'low'}]);
});

it('B excludes alternatives after any student language completes and excludes all faculty variants',async()=>{
  const html=marker+'<h1 class="coursename">폭력예방교육</h1><div class="course-content">'+
    section(1,video(4363430,'교육_학생용_국문')+video(4363432,'교육_교직원용_국문'))+
    section(2,video(4363434,'(For Students) Education_EN')+video(4363438,'(For Students) Education_CN')+
      video(4363436,'(For Faculties) Education_EN')+video(4363440,'(For Faculties) Education_CN'))+'</div>';
  let attendance='<table><tr><th>주차</th><th>강의 자료</th><th>출석</th></tr>'+
    '<tr><td>1</td><td><a href="/mod/vod/view.php?id=4363430">교육_학생용_국문</a></td><td>O</td></tr>'+
    '<tr><td>2</td><td><a href="/mod/vod/view.php?id=4363434">(For Students) Education_EN</a></td><td>X</td></tr></table>';
  const {client}=harness(url=>({body:url.pathname==='/course/view.php'?html:attendance}));
  const sources=overviewSources(client);
  sources.activities.mockResolvedValue({activities:[]});
  const result=await client.getVideoAttendance({courseId:'294591'});
  expect(result.items.map(item=>[item.videoId,item.applicability,item.state])).toEqual([
    ['4363430','required','completed'],['4363432','not_applicable','not_required'],['4363434','optional','not_required'],
    ['4363438','optional','not_required'],['4363436','not_applicable','not_required'],['4363440','not_applicable','not_required'],
  ]);
  expect((await client.getVideoAttendance({courseId:'294591',videoId:'4363434'})).items).toMatchObject([{videoId:'4363434',applicability:'optional',attendanceTarget:'no'}]);
  expect((await client.getWeeklyTasks({courseId:'294591',...recheckRange})).learning?.actionable).toEqual([]);
  attendance=attendance.replace('<td>O</td>','<td>TEMP</td>').replace('<td>X</td>','<td>O</td>').replace('<td>TEMP</td>','<td>X</td>');
  const englishFirst=await client.getVideoAttendance({courseId:'294591',refresh:true});
  expect(englishFirst.items).toEqual(expect.arrayContaining([
    expect.objectContaining({videoId:'4363430',applicability:'optional',state:'not_required'}),
    expect.objectContaining({videoId:'4363434',applicability:'required',state:'completed'}),
    expect.objectContaining({videoId:'4363438',applicability:'optional',state:'not_required'}),
  ]));
});

it('C recognizes Korean quiz attempt states with adjacent detail markup even in response fragments',async()=>{
  const quizzes=Array.from({length:13},(_,index)=>{
    const id=500+index;
    return '<li class="activity modtype_quiz" id="module-'+id+'"><a href="/mod/quiz/view.php?id='+id+'">[Quiz] Week '+(index+1)+'</a><div class="activitycompletion">Tracking</div></li>';
  }).join('');
  const {client,get,ensure}=harness(url=>{
    if(url.pathname==='/course/view.php')return {body:'<div class="course-content">'+quizzes+'</div>'};
    if(url.searchParams.get('id')==='512')return {body:'<main>응시 내역이 없습니다</main>'};
    return {body:'<table class="quizattemptsummary"><tr><th>응시 회차</th><th>응시 상태</th></tr>'+
      '<tr><td>1</td><td>종료됨<span class="statedetails">제출 시간: 2026-11-30 10:34</span></td></tr></table>'};
  });
  const {activities}=await client.getCourse(295531);
  expect(activities.map(a=>a.completionState)).toEqual([...Array(12).fill('complete'),'incomplete']);
  expect(activities.every(a=>a.completionBasis==='quiz_attempt')).toBe(true);
  expect(get.mock.calls.filter(([url])=>new URL(url).pathname==='/mod/quiz/view.php')).toHaveLength(13);
  expect(ensure).toHaveBeenCalledOnce();
});

it('D finds announcement-named boards and distinguishes an empty resource board from an unrecognized layout',async()=>{
  const resourceId=4534210,noticeId=41;
  const {client}=harness(url=>{
    if(url.pathname==='/course/view.php')return {body:marker+activityBoard(noticeId,'과목공지 게시판')};
    if(url.pathname==='/mod/ubboard/view.php')return {body:'<table>'+articleRow(1,noticeId,'2026-11-30 10:34')+'</table>'};
    return {body:'<div class="ubboard_view"><div class="files"><a href="/pluginfile.php/9/mod_ubboard/article/1/example.pdf">공지자료.pdf</a></div></div>'};
  });
  const all=await client.listFiles({courseId:'295904',scope:'all'});
  expect(all.items).toMatchObject([{fileName:'공지자료.pdf'}]);
  expect(all.warnings).not.toContain('NO_ANNOUNCEMENT_BOARDS');
  expect(all.boardScan).toMatchObject([{moduleId:'41',pages:1,articles:1,attachments:1,status:'parsed'}]);
  const boardCases=[
    {body:'<div class="ubboard_list">등록된 게시글이 없습니다.</div>',status:'empty',warning:'FILE_BOARD_EMPTY'},
    {body:'<div class="ubboard_list"><table><tr><td>확인할 수 없는 마크업</td></tr></table></div>',status:'unrecognized',warning:'FILE_BOARD_STRUCTURE_UNRECOGNIZED'},
  ];
  for(const expected of boardCases){
    const {client}=harness(url=>({body:url.pathname==='/course/view.php'?marker+activityBoard(resourceId,'자료실'):expected.body}));
    const result=await client.listFiles({courseId:String(recheckCourseId),scope:'board'});
    expect(result).toMatchObject({items:[],warnings:[expected.warning],boardScan:[
      {moduleId:'4534210',pages:1,articles:0,attachments:0,status:expected.status},
    ]});
  }
});

it('E enriches course-filtered date-only tiles from article details and preserves precise times across merges',async()=>{
  const board=41;
  const tile=(id:number,text:string,title='')=>'<div class="article-list-item"><a href="/mod/ubboard/article.php?id=41&amp;bwid='+id+'"><span class="article-subject">공지 '+id+'</span></a><span class="article-date" title="'+title+'">'+text+'</span></div>';
  const widget='<section class="course-article"><header class="course-article-header"><h5>과목공지 게시판</h5></header>'+
    tile(1,'2026-11-30')+tile(2,'2026-11-30','2026년 11월 30일 월요일, 10:35')+
    Array.from({length:12},(_,i)=>tile(i+3,'2026-11-01')).join('')+'</section>';
  const {client,get}=harness(url=>{
    if(url.pathname==='/course/view.php')return {body:marker+widget};
    if(url.pathname==='/mod/ubboard/view.php')return {body:'<table>'+articleRow(1,board,'2026-11-30')+articleRow(2,board,'2026-11-30')+'</table>'};
    if(url.searchParams.get('bwid')==='1')return {body:'<article><h2>공지 1</h2><div class="date">2026. 11. 30.<br>10:34</div><div class="content">본문</div></article>'};
    return {body:'<main>예상하지 않은 요청</main>'};
  });
  vi.spyOn(client,'getVideoAttendance').mockResolvedValue(emptyAttendance);
  const result=await client.getWeeklyTasks({...recheckRange,courseId:String(recheckCourseId)});
  expect(result.truncated).toBe(false);
  expect(result.announcements?.map(a=>[a.id,a.createdAt,a.createdAtPrecision])).toEqual([
    ['2','2026-11-30T10:35:00+09:00','time'],['1','2026-11-30T10:34:00+09:00','time'],
  ]);
  expect(get.mock.calls.map(([url])=>new URL(url)).filter(url=>url.pathname.endsWith('/article.php')).map(url=>url.searchParams.get('bwid'))).toEqual(['1']);
});

it('Correction 1 exposes future videos and quizzes with late deadlines outside the actionable lists',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-06T23:59:59+09:00'));
  try{
    const period='2026-12-07 00:00:00 ~ 2026-12-18 23:59:59 (지각: 2026-12-19 00:00:00 ~ 2026-12-20 23:59:59)';
    const quiz=(id:number,name:string,metadata:string)=>'<li class="activity modtype_quiz" id="module-'+id+'"><a href="/mod/quiz/view.php?id='+id+'"><span class="instancename">'+name+'</span></a>'+
      '<div class="displayoptions">'+metadata+'</div><span class="activitycompletion">미확인</span></li>';
    const html='<div class="course-content">'+section(14,quiz(4521651,'[Quiz] Week 14','2026-11-23 00:00:00 ~ 2026-11-29 23:59:59'))+
      section(15,'<li class="activity modtype_vod" id="module-4521652"><span class="instancename">15주차 강의 '+period+' 34:38</span>'+
      '<div class="contentafterlink">필수 시청</div><img src="/completion-auto-n"></li>'+quiz(4521653,'[Quiz] Week 15',period))+'</div>';
    const {client,get}=harness(url=>{
      if(url.pathname==='/course/view.php')return {body:marker+html};
      if(url.pathname==='/mod/quiz/view.php')return {body:url.searchParams.get('id')==='4521653'?'<main>응시 내역이 없습니다</main>':'<main>응시 결과를 확인할 수 없음</main>'};
      return {body:'<main></main>'};
    });
    vi.spyOn(client,'listAnnouncements').mockResolvedValue({items:[],warnings:[],diagnostics:noticeDiagnostics});
    const periods={availableFrom:'2026-12-07T00:00:00+09:00',availableUntil:'2026-12-18T23:59:59+09:00',lateUntil:'2026-12-20T23:59:59+09:00'};
    const {activities}=await client.getCourse(295531);
    expect(activities).toMatchObject([
      {id:4521651,state:'unknown'},
      {id:4521652,name:'15주차 강의',state:'not_yet_available',...periods},
      {id:4521653,name:'[Quiz] Week 15',state:'not_yet_available',...periods},
    ]);
    expect(get.mock.calls.some(([url])=>url.includes('/mod/quiz/view.php?id=4521653'))).toBe(false);
    const learning=await client.learningOverview({courseId:'295531',week:'all'});
    expect(learning.requiredIncomplete).toEqual([]);
    expect(learning.scheduled).toMatchObject([{videoId:'4521652',state:'not_yet_available',...periods}]);
    const overview=await client.getWeeklyTasks({...recheckRange,courseId:'295531'});
    expect(overview.learning?.actionable).toEqual([]);
    expect(overview.scheduledActivities).toMatchObject([
      {cmid:4521652,type:'vod',state:'not_yet_available',...periods},
      {cmid:4521653,type:'quiz',state:'not_yet_available',...periods},
    ]);
    clock.mockReturnValue(Date.parse(periods.availableFrom));
    expect((await client.getCourse(295531)).activities[2]).toMatchObject({id:4521653,state:'incomplete',completionBasis:'quiz_attempt'});
    expect((await client.getVideoAttendance({courseId:'295531'})).items[0].state).not.toBe('not_yet_available');
  }finally{clock.mockRestore();}
});

it('Correction 3 classifies offline graded assignments without submission as completed and keeps genuine undated tasks',async()=>{
  const {client}=harness(),sources=overviewSources(client);
  sources.activities.mockResolvedValue({activities:[
    {type:'assign',id:4560958,name:'OT레포트제출함',completionState:'incomplete'},
    {type:'assign',id:4560959,name:'미제출 과제',completionState:'incomplete'},
  ]});
  vi.spyOn(client,'getVideoAttendance').mockResolvedValue(emptyAttendance);
  const parsed=parseAssignment('<table class="submissionstatustable"><tr><th>제출 여부</th><td>제출 안 함</td></tr></table>'+
    '<div class="feedback"><table><tr><th>성적</th><td>0 / 10</td></tr></table></div>');
  expect(parsed).toMatchObject({submissionStatus:'제출 안 함',grade:'0 / 10'});
  for(const graded of [{gradingStatus:'채점 완료'},{grade:parsed.grade}]){
    sources.assignments.mockImplementation(async id=>({
      ...assignment(id,'제출 안 함'),...(id===4560958?graded:{gradingStatus:'채점 안 됨',grade:'-'}),
    }));
    for(const summary of [await client.getOverview({...recheckRange,courseId:recheckCourseId}),await client.getWeeklyTasks({...recheckRange,courseId:String(recheckCourseId),includeCompleted:true})]){
      expect(summary.assignments).toMatchObject([{cmid:4560958,submissionStatus:'제출 안 함',classification:'completed'}]);
      expect(summary.undatedAssignments).toMatchObject([{cmid:4560959,classification:'actionable'}]);
    }
  }
});

it('Recheck 3-1 schedules a quiz from its view page even when the course marks it incomplete',async()=>{
  const opens='2026-12-07T00:00:00+09:00',closes='2026-12-18T23:59:59+09:00';
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse(opens)-1000);
  try{
    const quiz=(id:number)=>'<li class="activity modtype_quiz" id="module-'+id+'"><a href="/mod/quiz/view.php?id='+id+'">[Quiz] Week 15</a><img src="/completion-auto-n"></li>';
    const {client,get}=harness(url=>{
      if(url.pathname==='/course/view.php')return {body:marker+'<div class="course-content">'+section(15,quiz(4521653)+quiz(4521654)+quiz(4521655))+'</div>'};
      if(url.pathname==='/mod/quiz/view.php'){
        if(url.searchParams.get('id')==='4521655')return {body:'<div class="quizinfo"><p>This quiz will not be available until Monday, 7 December 2026, 12:00 AM.</p></div>'};
        const opening=url.searchParams.get('id')==='4521653'?'<div><strong>응시 시작:</strong><time datetime="2026-12-06T15:00:00Z">12월 7일</time></div>':'';
        return {body:'<div data-region="activity-dates">'+opening+'<div><strong>마감:</strong>2026-12-18 23:59:59</div></div>'};
      }
      return {body:'<main></main>'};
    },[{id:9752960,timesort:Date.parse(closes)/1000,modulename:'quiz',courseid:295531,cmid:4521653,name:'Week 15 closes'}]);
    vi.spyOn(client,'listAnnouncements').mockResolvedValue({items:[],warnings:[],diagnostics:noticeDiagnostics});
    const {activities}=await client.listActivities(295531);
    expect(activities).toMatchObject([
      {id:4521653,completionState:'incomplete',state:'not_yet_available',availableFrom:opens,availableUntil:closes,
        availableFromSource:'quiz_view',availableFromConfidence:'high'},
      {id:4521654,state:'scheduled_unknown_open',availableUntil:closes,availabilityReason:'QUIZ_OPEN_TIME_NOT_FOUND'},
      {id:4521655,state:'not_yet_available',availableFrom:opens},
    ]);
    expect(activities[1].availableFrom).toBeUndefined();
    const overview=await client.getWeeklyTasks({...recheckRange,courseId:'295531'});
    expect(overview.scheduledActivities).toMatchObject([
      {cmid:4521653,type:'quiz',state:'not_yet_available',availableFrom:opens,availableUntil:closes},
      {cmid:4521655,type:'quiz',state:'not_yet_available',availableFrom:opens},
    ]);
    expect(get.mock.calls.filter(([url])=>url.includes('/mod/quiz/view.php?id=4521653'))).toHaveLength(1);
    clock.mockReturnValue(Date.parse(opens));
    expect((await client.listActivities(295531)).activities[0]).toMatchObject({id:4521653,state:'incomplete',availableFrom:opens});
  }finally{clock.mockRestore();}
});

it('Recheck 4 uses the same section VOD opening for Week 15 when the quiz view only shows its close',async()=>{
  const opens='2026-12-07T00:00:00+09:00',closes='2026-12-18T23:59:59+09:00';
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-02T16:32:00+09:00'));
  try{
    const quiz=(id:number)=>'<li class="activity modtype_quiz" id="module-'+id+'"><a href="/mod/quiz/view.php?id='+id+'">[Quiz] Week 15</a><img src="/completion-auto-n"></li>';
    const lecture=video(4521652,'15주차 VOD').replace('</li>',
      '<div class="contentafterlink">시스템 이용 기간 2026-12-07 00:00:00 ~ 2026-12-18 23:59:59</div></li>');
    const {client,get}=harness(url=>{
      if(url.pathname==='/course/view.php')return {body:marker+'<div class="course-content">'+
        section(15,lecture+quiz(4521653)+quiz(4521654)+quiz(4521655))+section(15,quiz(4521656))+section(16,
          video(4521657,'16주차 VOD 2026-12-14 00:00:00 ~ 2026-12-18 23:59:59')+
          video(4521658,'16주차 VOD 2026-12-15 00:00:00 ~ 2026-12-18 23:59:59')+quiz(4521659))+'</div>'};
      if(url.pathname==='/mod/quiz/view.php'){
        const id=url.searchParams.get('id');
        const opening=id==='4521654'?'<p><strong>응시 시작:</strong> 2026-12-08 09:00:00</p>':'';
        const attempts=id==='4521655'?'<table class="quizattemptsummary"><tr><th>회차</th><th>상태</th></tr><tr><td>1</td><td>완료</td></tr></table>':'';
        return {body:'<div class="activity-dates">'+opening+'<p><strong>마감:</strong> 2026-12-18 23:59:59</p></div>'+attempts};
      }
      return {body:'<main></main>'};
    });
    vi.spyOn(client,'listAnnouncements').mockResolvedValue({items:[],warnings:[],diagnostics:noticeDiagnostics});
    const {activities}=await client.listActivities(295531);
    const byId=(id:number)=>activities.find(activity=>activity.id===id);
    const inferred={state:'not_yet_available',availableFrom:opens,availableUntil:closes,
      availableFromSource:'section_vod',availableFromConfidence:'low'};
    expect(byId(4521653)).toMatchObject(inferred);
    expect(byId(4521654)).toMatchObject({state:'not_yet_available',availableFrom:'2026-12-08T09:00:00+09:00',
      availableFromSource:'quiz_view',availableFromConfidence:'high'});
    expect(byId(4521655)).toMatchObject({state:'completed',completionBasis:'quiz_attempt'});
    expect(byId(4521655)?.availableFrom).toBeUndefined();
    expect(byId(4521656)).toMatchObject({state:'scheduled_unknown_open',availabilityReason:'QUIZ_OPEN_TIME_NOT_FOUND'});
    expect(byId(4521659)).toMatchObject({state:'scheduled_unknown_open',availabilityReason:'SECTION_VOD_OPEN_TIMES_CONFLICT'});
    const weekly=await client.getWeeklyTasks({...recheckRange,courseId:'295531'});
    expect(weekly.scheduledActivities?.filter(activity=>activity.type==='quiz')).toMatchObject([
      {cmid:4521653,...inferred},{cmid:4521654,state:'not_yet_available',availableFromSource:'quiz_view'},
    ]);
    expect(weekly.scheduledActivities?.find(activity=>activity.cmid===4521652)).toMatchObject({type:'vod',availableFrom:opens});
    expect(weekly.learning?.actionable).toEqual([]);
    expect(get.mock.calls.filter(([url])=>url.includes('/mod/quiz/view.php?id=4521653'))).toHaveLength(1);
  }finally{clock.mockRestore();}
});

it('Recheck 3-2 identifies quiz attempts and awarded grades, and logs only a safe reason for unknowns',async()=>{
  const ids=[4521589,4521590,4521591,4521592,4521593,4521594,4521595,4521596];
  const rows=ids.map(id=>'<li class="activity modtype_quiz" id="module-'+id+'"><a href="/mod/quiz/view.php?id='+id+'">퀴즈</a><span class="activitycompletion">Tracking</span></li>').join('');
  const {client}=harness(url=>{
    if(url.pathname==='/course/view.php')return {body:marker+'<div class="course-content">'+rows+'</div>'};
    switch(Number(url.searchParams.get('id'))){
      case 4521589: return {body:'<h3>응시 요약</h3><table><tr><th>회차</th><th>검토</th></tr><tr><td>1</td><td><a href="/mod/quiz/review.php?attempt=11">검토</a></td></tr></table>'};
      case 4521590: return {body:'<div class="quizgradefeedback">최고 점수: <strong>0.00 / 10.00</strong></div>'};
      case 4521591: return {body:'<table class="quizattemptsummary"><tr><th>Attempt</th><th>State</th></tr><tr><td>1</td><td>In progress</td></tr></table>'};
      case 4521592: return {body:'<table class="quizattemptsummary"><tr><th>Attempt</th><th>State</th></tr><tr><td>1</td><td>private fixture response</td></tr></table>'};
      case 4521594: return {status:503,body:'private fixture response'};
      case 4521595: return {body:'<table class="quizattemptsummary"><tr><th>회차</th><th>응시 날짜</th></tr><tr><td>1</td><td>2026-11-30</td></tr></table>'};
      case 4521596: return {body:'<div class="quizgradefeedback">Your final grade for this quiz is <strong>8.00/10.00</strong>.</div>'};
      default: return {body:'<main><div id="quizintro">최고 점수: 10</div>private fixture response</main>'};
    }
  });
  const stderr=vi.spyOn(process.stderr,'write').mockImplementation(()=>true);
  try{
    const {activities}=await client.getCourse(295531);
    expect(activities).toMatchObject([
      {id:4521589,completionState:'complete',state:'completed',completionBasis:'quiz_attempt'},
      {id:4521590,completionState:'complete',state:'completed',completionBasis:'quiz_attempt'},
      {id:4521591,completionState:'incomplete',state:'incomplete'},
      {id:4521592,completionState:'unknown',state:'unknown',completionReason:'QUIZ_ATTEMPT_STATE_UNRECOGNIZED'},
      {id:4521593,completionState:'unknown',state:'unknown',completionReason:'QUIZ_ATTEMPT_SUMMARY_NOT_FOUND'},
      {id:4521594,completionState:'unknown',state:'unknown',completionReason:'QUIZ_VIEW_UNAVAILABLE'},
      {id:4521595,completionState:'complete',state:'completed',completionBasis:'quiz_attempt'},
      {id:4521596,completionState:'complete',state:'completed',completionBasis:'quiz_attempt'},
    ]);
    expect(stderr.mock.calls).toHaveLength(3);
    await client.getCourse(295531);
    expect(stderr.mock.calls).toHaveLength(4);
    expect(stderr.mock.calls).toEqual(expect.arrayContaining([
      [expect.stringContaining('QUIZ_ATTEMPT_STATE_UNRECOGNIZED')],
      [expect.stringContaining('QUIZ_ATTEMPT_SUMMARY_NOT_FOUND')],
      [expect.stringContaining('"reason":"QUIZ_VIEW_UNAVAILABLE","error":"ENDPOINT_UNAVAILABLE"')],
    ]));
    expect(JSON.stringify(stderr.mock.calls)).not.toContain('private fixture response');
  }finally{stderr.mockRestore();}
});

it('Recheck 3-3 recognizes Chinese faculty labels before classifying language alternatives',()=>{
  const html='<h1 class="coursename">폭력예방교육</h1><div class="course-content">'+section(1,
    video(4363430,'교육_학생용_국문')+video(4363438,'(学生用) 2026 预防暴力教育_中文')+
    video(4363440,'(教职员用) 2026 预防暴力教育_中文')+video(4363441,'教职工教育_CN'))+'</div>';
  const {videos}=parseCourseContext(html,'294591');
  expect(videos.slice(2).map(v=>[v.videoId,v.applicability,v.attendanceTarget])).toEqual([
    ['4363440','not_applicable','no'],['4363441','not_applicable','no'],
  ]);
});

it('keeps optional title labels and missing completion tracking available for agent review',async()=>{
  const {client}=harness(url=>{
    if(url.pathname==='/course/view.php')return {body:marker+'<h1>공학수학2</h1><div class="course-content">'+section(2,
      video(4537700,'1.0 삼각함수(Optional)').replace('</li>','<img src="/completion-auto-n"></li>')+
      video(4556307,'2주차 수업-1')+video(4556308,'2주차 수업-2')+
      video(4556309,'보충 강의 (선택)').replace('</li>','<img src="/completion-auto-n"></li>')+
      video(4556310,'선택 정렬').replace('</li>','<img src="/completion-auto-n"></li>'))+'</div>'};
    return {body:marker};
  });
  vi.spyOn(client,'listAnnouncements').mockResolvedValue({items:[],warnings:[],diagnostics:noticeDiagnostics});
  const expected=[
    {videoId:'4537700',applicability:'unknown',titleHints:['optional'],completionState:'incomplete'},
    {videoId:'4556307',applicability:'unknown',completionState:'not_tracked'},
    {videoId:'4556308',applicability:'unknown',completionState:'not_tracked'},
    {videoId:'4556309',applicability:'unknown',titleHints:['optional']},
    {videoId:'4556310',applicability:'unknown'},
  ];
  const {items}=await client.listVideos({courseId:'7'});
  expect(items).toMatchObject(expected);
  expect(items[4].titleHints).toBeUndefined();
  expect(items[1]).not.toHaveProperty('trackingStatus');
  for(const item of items.slice(0,3)){
    const attendance=resolveVideo(item,{mode:'attendance',entries:[{videoId:item.videoId,title:item.title,officiallyRecognized:false}],warnings:[]});
    expect(attendance).toMatchObject({attendanceTarget:'yes',state:'not_started'});
    expect(requiredVideo(attendance)).toBe(false);
  }
  expect((await client.listActivities(7)).activities[1]).toMatchObject({id:4556307,completionState:'not_tracked'});
  const learning=await client.learningOverview({courseId:'7',week:'all'});
  expect(learning.unknown).toMatchObject(expected);
  expect(learning.requiredIncomplete).toEqual([]);
  expect(learning.excludedOrOptional).toEqual([]);
  const weekly=await client.getWeeklyTasks({...recheckRange,courseId:'7'});
  expect(weekly.learning?.actionable).toEqual([]);
  expect(weekly.learning?.unknown).toMatchObject(expected);
});

it('shares the selected LearnUs semester with learning responses and the download destination',async()=>{
  const semester={year:2026,term:2,source:'learnus'};
  const {client}=harness(url=>{
    if(url.pathname==='/course/view.php')return {body:marker+
      '<h1 class="coursename">공학수학2 (MAT2002.01-00)</h1><div class="course-content" data-course-start-date="2025-03-01" data-course-end-date="2025-06-20">'+
      section(2,video(4556307,'2주차 수업-1'),'current')+
      '<li class="activity modtype_ubfile" id="module-10"><a href="/mod/ubfile/view.php?id=10">자료</a></li></div>'};
    if(url.pathname==='/')return {body:marker+'<select name="year"><option>2025</option><option selected>2026</option></select>'+
      '<select name="semester"><option value="1">1학기</option><option value="2" selected>2학기</option></select>'+
      '<ul class="my-course-lists"><li><a href="/course/view.php?id=7">공학수학2</a></li></ul>'};
    return {body:marker};
  });
  expect((await client.listCourses()).courses[0]).toMatchObject({semester});
  const listing=await client.listVideos({courseId:'7'});
  expect(listing.semester).toEqual(semester);
  expect(listing.warnings).not.toContain('SEMESTER_UNCONFIRMED');
  expect((await client.getVideoAttendance({courseId:'7'})).semester).toEqual(semester);
  expect((await client.learningOverview({courseId:'7',week:'all'})).courses[0]).toMatchObject({semester});
  const {items:[file]}=await client.listFiles({courseId:'7'});
  const download=vi.spyOn(FileClient.prototype,'download').mockImplementation(async(fileId,_browser,course)=>({
    fileId,path:path.join(downloadDirectory(tmpdir(),course),'자료.pdf'),sizeBytes:1,mimeType:'application/pdf',
    contentDisposition:undefined,contentLengthHeader:undefined,
  }));
  try{
    const {path:destination}=await client.downloadFile(file.fileId);
    expect(path.basename(path.dirname(path.dirname(destination)))).toBe('2026-2');
    expect(download.mock.calls[0][2].semester).toEqual(semester);
  }finally{download.mockRestore();}
});

it('prefers the course semester field, falls back to course dates, and omits semester warnings for legal training',async()=>{
  const course=(metadata:string)=>marker+'<h1 class="coursename">강좌</h1>'+metadata+'<div class="course-content"></div>';
  const dates='<div class="course-info"><dl><dt>강좌 시작일</dt><dd>2026-09-01</dd><dt>강좌 종료일</dt><dd>2026-12-21</dd></dl></div>';
  const field='<div class="course-info"><table><tr><th>수강학기</th><td>2025년 1학기</td></tr></table></div>';
  const {client}=harness(url=>{
    const id=url.searchParams.get('id');
    if(url.pathname==='/course/view.php')return {body:course(['7','294482','294591'].includes(id??'')?field+dates:id==='8'?dates:'')};
    if(url.pathname==='/')return {body:marker+'<li class="course-item" data-semester="2026-2"><a href="/course/view.php?id=7">강좌</a></li>'+
      '<ul class="my-course-lists"><li><a href="/course/view.php?id=8">강좌 <span class="semester-name">1학기</span></a></li>'+
      '<li><a href="/course/view.php?id=9">강좌 <span class="semester-name">2학기</span></a></li></ul>'};
    return {body:marker};
  });
  expect((await client.listVideos({courseId:'7'})).semester).toEqual({year:2025,term:1,source:'learnus'});
  expect((await client.listVideos({courseId:'8'})).semester).toEqual({year:2026,term:2,source:'course_dates'});
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2027-01-12T00:00:00+09:00'));
  try{
    expect((await client.listVideos({courseId:'9'})).semester).toEqual({year:2027,term:2,source:'inferred'});
  }finally{clock.mockRestore();}
  expect((await client.listVideos({courseId:'10'})).warnings).toContain('SEMESTER_UNCONFIRMED');
  for(const courseId of ['294482','294591']){
    const exempt=await client.listVideos({courseId});
    expect(exempt.semester).toBeUndefined();
    expect(exempt.warnings).not.toContain('SEMESTER_UNCONFIRMED');
  }
});

it('Recheck 7 falls through mixed VOD terms to assignment and quiz deadlines and reuses the result for downloads',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2027-12-02T16:00:00+09:00'));
  const semester={year:2026,term:2,source:'course_dates'};
  const availability=(id:number,from:string,to:string)=>video(id,'강의').replace('</li>',
    '<div class="contentafterlink">시스템 이용 기간 '+from+' 00:00:00 ~ '+to+' 23:59:59</div></li>');
  const {client,get}=harness(url=>{
    if(url.pathname==='/')return {body:marker+'<ul class="my-course-lists"><li class="course-item">'+
      '<a href="/course/view.php?id=7">공학수학2 <span class="semester-name">2학기</span></a></li></ul>'};
    if(url.pathname==='/course/view.php')return {body:marker+'<h1 class="coursename">공학수학2 (MAT2002.01-00)</h1><div class="course-content">'+
      section(1,availability(4537700,'2026-08-01','2026-08-07')).replace('1주차','1주차 [8월 1일 - 8월 7일]')+
      section(2,availability(4556307,'2026-09-03','2026-09-09')).replace('2주차','2주차 [9월 3일 - 9월 9일]')+
      section(14,'','current')+
      '<li class="activity modtype_assign" id="module-4656983"><a href="/mod/assign/view.php?id=4656983">과제</a></li>'+
      '<li class="activity modtype_quiz" id="module-12"><a href="/mod/quiz/view.php?id=12">퀴즈</a>'+
      '<div class="activity-dates"><div>마감: <time datetime="2026-12-18T23:59:59+09:00">12월 18일</time></div></div></li>'+
      '<li class="activity modtype_ubfile" id="module-10"><a href="/mod/ubfile/view.php?id=10">자료</a></li></div>'};
    if(url.pathname==='/mod/assign/view.php')return {body:marker+'<div class="submissionstatustable"><table><tr><th>Due date</th><td>2026-12-10 23:59</td></tr></table></div>'};
    return {body:marker};
  });
  const download=vi.spyOn(FileClient.prototype,'download').mockImplementation(async(fileId,_browser,context)=>({
    fileId,path:path.join(downloadDirectory(tmpdir(),context),'자료.pdf'),sizeBytes:1,
    mimeType:'application/pdf',contentDisposition:undefined,contentLengthHeader:undefined,
  }));
  try{
    await client.getAssignment(4656983);
    const [listed,videos]=await Promise.all([client.listCourses(true),client.listVideos({courseId:'7'})]);
    expect(listed.courses[0]).toMatchObject({id:7,semester});
    expect(videos).toMatchObject({semester,currentWeek:14});
    expect(videos.items[0].availableFrom).toBe('2026-08-01T00:00:00+09:00');
    expect((await client.getVideoAttendance({courseId:'7'})).semester).toEqual(semester);
    expect((await client.courseContext('7')).weeks[1].start).toBe('2026-09-03T00:00:00+09:00');
    expect(get.mock.calls.map(([url])=>new URL(url).pathname)).toEqual(expect.arrayContaining(['/','/course/view.php','/mod/assign/view.php']));
    expect(get.mock.calls.filter(([url])=>url.includes('/course/view.php'))).toHaveLength(1);
    expect(get.mock.calls.filter(([url])=>url.includes('/mod/assign/view.php'))).toHaveLength(1);
    expect(get.mock.calls.some(([url])=>url.includes('/mod/quiz/view.php'))).toBe(false);
    const requestCount=get.mock.calls.length;
    clock.mockReturnValue(Date.parse('2027-12-04T16:00:00+09:00'));
    expect((await client.listCourses(true)).courses[0].semester).toEqual(semester);
    expect((await client.listVideos({courseId:'7',refresh:false})).semester).toEqual(semester);
    const {items:[file]}=await client.listFiles({courseId:'7'});
    const saved=await client.downloadFile(file.fileId);
    expect(path.basename(path.dirname(path.dirname(saved.path)))).toBe('2026-2');
    expect(download.mock.calls[0][2].semester).toEqual(videos.semester);
    expect(get.mock.calls.slice(requestCount).map(([url])=>new URL(url).pathname)).toContain('/course/view.php');
  }finally{download.mockRestore();clock.mockRestore();}
});

it('Recheck 7 applies the four term boundaries and keeps mixed or yearless periods inferred',()=>{
  const now=Date.parse('2027-12-02T16:00:00+09:00');
  const listed={year:2027,term:2,source:'inferred'} as const;
  const context=(body:string)=>parseCourseContext('<div class="course-content">'+body+'</div>','7',{},now,listed);
  const dated=(range:string)=>context(section(1,'').replace('1주차','1주차 ['+range+']')).semester;
  expect(dated('2026-08-27 ~ 2026-09-02')).toEqual({year:2026,term:2,source:'course_dates'});
  expect(dated('2026-02-27 ~ 2026-03-07')).toEqual({year:2026,term:1,source:'course_dates'});
  expect(dated('2026-08-17 ~ 2026-09-02')).toEqual(listed);
  expect(dated('2026-03-02 ~ 2026-06-30')).toEqual({year:2026,term:1,source:'course_dates'});
  expect(dated('2026-07-01 ~ 2026-08-27')).toEqual({year:2026,term:'summer',source:'course_dates'});
  expect(dated('2026-09-03 ~ 2026-12-20')).toEqual({year:2026,term:2,source:'course_dates'});
  expect(dated('2027-01-01 ~ 2027-02-25')).toEqual({year:2026,term:'winter',source:'course_dates'});
  expect(path.basename(path.dirname(downloadDirectory(tmpdir(),{courseId:'7',semester:dated('2027-01-01 ~ 2027-02-25')})))).toBe('2026-winter');
  expect(path.basename(path.dirname(downloadDirectory(tmpdir(),{courseId:'7'})))).toBe('기타');
  expect(context(section(1,'').replace('1주차','1주차 [8월 27일 - 9월 2일]')).semester).toEqual(listed);
  const old=video(1,'이전 강의 2025-09-01 00:00:00 ~ 2025-09-07 23:59:59');
  const longAvailability=video(3,'강의 2026-08-27 00:00:00 ~ 2027-06-30 23:59:59');
  const next=video(2,'최근 강의 2026-09-03 00:00:00 ~ 2026-09-09 23:59:59');
  expect(context(section(1,longAvailability)).semester).toEqual(listed);
  expect(context(section(1,old+next)).semester).toEqual(listed);
});

it('Recheck 7 treats a term in the course name as inferred and falls through mixed course dates to the availability tier',()=>{
  const now=Date.parse('2027-01-02T00:00:00+09:00'),title='<h1 class="coursename">강좌 2026년 2학기</h1>';
  const course=(start:string,end:string)=>parseCourseContext(title+'<div class="course-content" data-course-start-date="'+start+'" data-course-end-date="'+end+'">'+
    section(1,video(5,'강의 2026-07-10 00:00:00 ~ 2026-08-10 23:59:59'))+'</div>','7',{},now);
  expect(parseCourseContext(title+'<div class="course-content"></div>','7',{},now).semester).toEqual({year:2027,term:2,source:'inferred'});
  expect(course('2026-03-09','2026-06-22').semester).toEqual({year:2026,term:1,source:'course_dates'});
  expect(course('2026-06-22','2026-07-20').semester).toEqual({year:2026,term:'summer',source:'course_dates'});
});

it('Recheck 7 follows a same-course attendance report from the viewer and reads grouped headers and icons',async()=>{
  const {client,get}=harness(url=>{
    if(url.pathname==='/course/view.php')return {body:marker+'<div class="course-content" data-semester="2026-2">'+
      section(12,video(4646580,'영상'))+'</div>'};
    if(url.pathname.endsWith('/progress.php'))return {body:'<iframe src="./user_progress_a.php?id=295230"></iframe>'+
      '<a href="/report/ubcompletion/user_progress_a.php?id=295231">다른 강좌</a>'+
      '<iframe src="https://outside.example/report/ubcompletion/user_progress_a.php?id=295230"></iframe>'};
    if(url.pathname.endsWith('/user_progress_a.php'))return {body:'<table><thead><tr><th colspan="3">출결 상세</th></tr>'+
      '<tr><th>주차</th><th>학습활동</th><th>출석 여부</th></tr></thead><tbody>'+
      '<tr><td>12</td><td><a href="/mod/vod/view.php?id=4646580">영상</a></td><td><img alt="출석 인정"></td></tr></tbody></table>'};
    return {body:marker};
  });
  const result=await client.getVideoAttendance({courseId:'295230',refresh:true});
  expect(result.mode).toBe('attendance');
  expect(result.items[0]).toMatchObject({videoId:'4646580',attendanceStatus:'attended',attendanceTarget:'yes'});
  expect(result.warnings).not.toContain('COMPLETION_STRUCTURE_UNRECOGNIZED');
  expect(get.mock.calls.map(([url])=>url)).toEqual([
    origin+'/course/view.php?id=295230',origin+'/report/ubcompletion/progress.php?id=295230',origin+'/report/ubcompletion/user_progress_a.php?id=295230',
  ]);
});

it('Recheck 7 keeps a cached semester while a VOD passes its opening time',async()=>{
  const opens=Date.parse('2026-12-07T00:00:00+09:00'),clock=vi.spyOn(Date,'now').mockReturnValue(opens-1000);
  const {client,get}=harness(()=>({body:marker+'<div class="course-content" data-semester="2026-2">'+
    section(15,video(4521652,'VOD 2026-12-07 00:00:00 ~ 2026-12-18 23:59:59'))+'</div>'}));
  try{
    const first=await client.listVideos({courseId:'7'});
    expect(first.items[0].state).toBe('not_yet_available');
    clock.mockReturnValue(opens+1000);
    const second=await client.listVideos({courseId:'7',refresh:false});
    expect(second.items[0].state).toBe('unknown');
    expect(second.semester).toEqual(first.semester);
    expect(get).toHaveBeenCalledTimes(1);
  }finally{clock.mockRestore();}
});

it('Recheck 8 recovers a dated semester from an English assignment page reached by an unwrapped course activity',async()=>{
  const courseId='295230',cmid=4663944,semester={year:2026,term:2,source:'course_dates'};
  const {client,get,post}=harness(url=>{
    if(url.pathname==='/')return {body:marker+'<ul class="my-course-lists"><li class="course-item"><a href="/course/view.php?id='+courseId+'">'+
      '<div class="course-title"><h3>OBJECT-ORIENTED PROGRAMMING (CAS1102.02-00) <span class="semester-name">2nd Semester</span></h3>'+
      '<span class="prof">Professor Fixture</span></div></a></li></ul>'};
    if(url.pathname==='/course/view.php')return {body:marker+'<h1 class="coursename">OBJECT-ORIENTED PROGRAMMING (CAS1102.02-00) (2nd Semester)</h1>'+
      '<div class="course-content">'+video(4646580,'Lecture')+'<a href="/mod/assign/view.php?id='+cmid+'">HW</a></div>'};
    if(url.pathname==='/mod/assign/view.php')return {body:marker+'<h2>HW</h2><div data-region="activity-dates"><p>Due: Thu, Dec. 10th, 2026 at 11:59 PM</p></div>'+
      '<table class="submissionstatustable"><tr><th>Submission status</th><td>No attempt</td></tr>'+
      '<tr><th>Time remaining</th><td>16 hours 3 mins</td></tr></table>'};
    return {body:marker};
  });
  const listed=await client.listCourses();
  expect(listed.courses[0].name).not.toContain('Professor Fixture');
  expect(listed.courses[0].semester).toMatchObject({term:2,source:'inferred'});
  expect((await client.listCourses(true)).courses[0].semester).toEqual(semester);
  expect((await client.listActivities(Number(courseId))).activities).toContainEqual(expect.objectContaining({id:cmid,type:'assign'}));
  expect(await client.getAssignment(cmid)).toMatchObject({dueDate:'2026-12-10T23:59:00+09:00',dueDateSource:'status',timeRemaining:'16 hours 3 mins'});
  expect(get.mock.calls.filter(([url])=>url.includes('/mod/assign/view.php'))).toHaveLength(1);
  expect(post).not.toHaveBeenCalled();
});

it('Recheck 8 uses same-course calendar deadline evidence when the activity HTML lacks usable dates',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-02T14:00:00+09:00'));
  const events=[
    {id:1,courseid:7,modulename:'assign',eventtype:'due',name:'HW due',timesort:Date.parse('2026-12-10T23:59:00+09:00')/1000},
    {id:2,courseid:8,modulename:'assign',eventtype:'due',timesort:Date.parse('2026-07-10T10:00:00+09:00')/1000},
    {id:3,courseid:7,modulename:'quiz',eventtype:'open',timesort:Date.parse('2026-08-29T10:00:00+09:00')/1000},
    {id:4,courseid:7,modulename:'assign',eventtype:'due',timesort:Date.parse('2026-12-16T23:00:00+09:00')/1000},
    {id:5,courseid:7,modulename:'assign',eventtype:'due',timesort:Date.parse('2026-07-11T09:00:00+09:00')/1000},
  ];
  const {client,post}=harness(url=>{
    if(url.pathname==='/')return {body:marker+'<a href="/course/view.php?id=7">강좌 (2학기)</a><a href="/course/view.php?id=8">다른 과목 (여름학기)</a>'};
    if(url.pathname==='/course/view.php')return {body:marker+'<div class="course-content"><a href="/mod/assign/view.php?id=11">과제</a></div>'};
    return {body:marker+'<table class="submissionstatustable"><tr><th>Submission status</th><td>No attempt</td></tr></table>'};
  },events);
  try{
    const list=await client.listCourses(true);
    expect(list.courses.map(course=>course.semester)).toEqual([
      {year:2026,term:2,source:'course_dates'},{year:2026,term:'summer',source:'course_dates'},
    ]);
    expect((await client.listVideos({courseId:'7'})).semester).toEqual(list.courses[0].semester);
    expect(post).toHaveBeenCalledTimes(1);
  }finally{clock.mockRestore();}
});

it('Recheck 9 resolves engineering math from the August pre-opening and September activity dates',async()=>{
  const courseId='295230',semester={year:2026,term:2,source:'course_dates'};
  const {client,get}=harness(url=>url.pathname==='/'?{body:marker+
    '<a href="/course/view.php?id=295230">공학수학(2) (2학기)</a>'}:{body:marker+
    '<div class="course-content">'+section(1,video(4537700,'첫 강의 2026-08-27 00:00:00 ~ 2026-09-02 23:59:59'))+
    section(2,video(4556307,'둘째 강의 2026-09-03 00:00:00 ~ 2026-09-09 23:59:59'))+'</div>'});
  expect((await client.listCourses(true)).courses[0].semester).toEqual(semester);
  expect((await client.listVideos({courseId})).semester).toEqual(semester);
  expect(get.mock.calls.filter(([url])=>new URL(url).pathname==='/course/view.php')).toHaveLength(1);
});

it('Recheck 9 uses dated board posts and attendance when earlier semester evidence is absent',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2027-12-02T16:00:00+09:00'));
  const {client,get}=harness(url=>{
    if(url.pathname==='/')return {body:marker+'<a href="/course/view.php?id=7">RC자기주도활동 (2학기)</a>'+
      '<a href="/course/view.php?id=8">채플 (2학기)</a><a href="/course/view.php?id=9">기독교와세계문화 (2학기)</a>'};
    if(url.pathname==='/course/view.php'){
      const id=url.searchParams.get('id');
      const activity=id==='7'?'<a href="/mod/ubboard/view.php?id=19">과목공지</a>':
        id==='8'?'<a href="/mod/ubattendance/view.php?id=20">출석</a>':'';
      return {body:marker+'<div class="course-content">'+activity+'</div>'};
    }
    if(url.pathname==='/mod/ubboard/view.php')return {body:marker+'<table><tr>'+
      '<td><a href="/mod/ubboard/article.php?id=19&bwid=31">일정 공지</a></td><td class="article-date">2026-11-25</td></tr></table>'};
    if(url.pathname==='/report/ubcompletion/progress.php')return {body:marker+'<table>'+
      '<tr><th>강의 자료</th><th>출석</th></tr><tr><td>채플'+
      '<button data-modname="vod" data-modid="91" data-eterm="2026-10-15 23:59"></button></td><td>O</td></tr></table>'};
    return {body:marker};
  });
  try{
    const dated={year:2026,term:2,source:'course_dates'};
    const listing=await client.listCourses(true);
    expect(listing.courses.map(course=>course.semester)).toEqual([dated,dated,{year:2027,term:2,source:'inferred'}]);
    expect(listing.warnings).not.toContain('SEMESTER_UNCONFIRMED');
    expect((await client.listVideos({courseId:'7'})).semester).toEqual(dated);
    expect((await client.getVideoAttendance({courseId:'8'})).semester).toEqual(dated);
    expect(get.mock.calls.filter(([url])=>new URL(url).pathname==='/mod/ubboard/view.php')).toHaveLength(1);
    expect(get.mock.calls.filter(([url])=>new URL(url).pathname==='/report/ubcompletion/progress.php')).toHaveLength(1);
  }finally{clock.mockRestore();}
});

it('Recheck 9 only emits report matching warnings for videos with completion tracking',()=>{
  const fixture='<div class="course-content" data-semester="2026-2">'+section(2,
    video(4537700,'1.0 삼각함수(Optional)')+video(4556307,'2주차 수업-1')+video(4556308,'2주차 수업-2')+
    video(100,'Tracked lecture').replace('</li>','<span class="autocompletion"><img src="/completion-auto-n"></span></li>'))+'</div>';
  const context=parseCourseContext(fixture,'295230');
  const report=parseCompletionReport('<table><tr><th>주차</th><th>강의 자료</th><th>출석</th></tr>'+
    '<tr><td>2</td><td>Unlinked video<button data-modname="vod" data-modid="99"></button></td><td>O</td></tr>'+
    '<tr><td>2</td><td><a href="/mod/vod/view.php?id=4537700">1.0 삼각함수(Optional)</a></td><td>O</td></tr></table>',reportUrl);
  const results=context.videos.map(item=>resolveVideo(item,report,Date.parse(date),[],context.videos));
  for(const item of results.slice(0,3)){
    expect(item.completionState).toBe('not_tracked');
    expect(item.warnings).not.toContain('REPORT_IDENTITY_UNRESOLVED');
  }
  expect(results[0]).toMatchObject({attendanceStatus:'attended',state:'completed'});
  expect(results[3].warnings).toContain('REPORT_IDENTITY_UNRESOLVED');
});

it.each(['linked','direct'] as const)('Recheck 8 parses the English attendance report from a %s route',async mode=>{
  const courseId='295531';
  const {client,get}=harness(url=>{
    if(url.pathname==='/course/view.php')return {body:marker+'<div class="course-content" data-semester="2026-2">'+video(4521652,'Week 15')+'</div>'};
    if(url.pathname.endsWith('/progress.php'))return {body:mode==='linked'?
      '<main>Online Attendance</main><script>const report = "./user_progress_a.php?courseid=295531\\u0026userid=77\\u0026lang=en";</script>':
      '<main>Online Attendance</main>'};
    if(url.pathname.endsWith('/user_progress_a.php'))return {body:'<table><thead>'+
      '<tr><th rowspan="2">Learning Contents</th><th colspan="2">Online attendance</th></tr>'+
      '<tr><th>Watched Time</th><th>Attendance Recognition</th></tr></thead><tbody>'+
      '<tr><td><a href="/mod/vod/view.php?id=4521652">Week 15</a></td><td>16 hours 3 mins</td><td data-status="Y"></td></tr></tbody></table>'};
    return {body:marker};
  });
  const report=await client.getVideoAttendance({courseId,refresh:true});
  expect(report.mode).toBe('attendance');
  expect(report.items[0]).toMatchObject({videoId:'4521652',attendanceStatus:'attended',attendanceTarget:'yes',watchedSeconds:57780});
  expect(report.warnings).not.toContain('COMPLETION_STRUCTURE_UNRECOGNIZED');
  expect(get.mock.calls.map(([url])=>url)).toHaveLength(3);
  expect(get.mock.calls[2][0]).toBe(origin+'/report/ubcompletion/user_progress_a.php?'+
    (mode==='linked'?'courseid=295531&lang=en&userid=77':'id=295531'));
});

it('Recheck 8 resolves a relative English announcement date from its absolute article date',async()=>{
  const {client}=harness(url=>{
    if(url.pathname==='/')return {body:marker+'<a href="/course/view.php?id=7">강좌</a>'};
    if(url.pathname==='/course/view.php')return {body:marker+'<div class="course-article">'+
      '<div class="course-article-header"><h5>Course announcements</h5></div>'+
      '<div class="article-list-item"><a class="article-subject" href="/mod/ubboard/article.php?id=7&bwid=12">Notice</a>'+
      '<span class="article-date">16 hours 3 mins ago</span></div></div>'};
    if(url.pathname==='/mod/ubboard/article.php')return {body:marker+'<main><h2>Notice</h2>'+
      '<span class="posted-at">Monday, Nov. 30, 2026 at 10:34 AM</span><div class="article-content">Details</div></main>'};
    return {body:marker};
  });
  const result=await client.listAnnouncements({}, {start:Date.parse('2026-11-30T00:00:00+09:00'),end:Date.parse('2026-12-13T23:59:59+09:00')});
  expect(result.items).toMatchObject([{id:'12',createdAt:'2026-11-30T10:34:00+09:00',createdAtPrecision:'time'}]);
  expect(result.warnings).not.toContain('ANNOUNCEMENT_DATES_MISSING');
});
