import {expect,it,vi} from 'vitest';
import {LearnUsClient} from '../src/client/LearnUsClient.js';
import {PlaywrightAuthManager} from '../src/auth/PlaywrightAuthManager.js';
import type {LearnUsOverview} from '../src/models/Overview.js';
import type {VideoLearningStatus} from '../src/models/Learning.js';

it('delegates once and preserves actionability, partial warnings, and all summary sections',async()=>{
  const client=new LearnUsClient(new PlaywrightAuthManager({getCredentials:vi.fn()}));
  const result:LearnUsOverview={range:{from:'2026-09-07',to:'2026-09-13'},assignments:[{cmid:1,courseId:7,url:'https://ys.learnus.org/mod/assign/view.php?id=1',classification:'completed'},{cmid:2,courseId:7,url:'https://ys.learnus.org/mod/assign/view.php?id=2',classification:'actionable'}],resources:[{cmid:3,courseId:7,completionState:'complete',classification:'completed'},{cmid:4,courseId:7,completionState:'unknown',classification:'unknown'}],learning:{actionable:[],completed:[],unknown:[]},notifications:[{text:'New file uploaded'}],sectionSemantics:{announcements:'informational',notifications:'informational',upcoming:'schedule_not_completion'},warnings:['LEARNING_UNAVAILABLE']};
  const overview=vi.spyOn(client,'getOverview').mockResolvedValue(result);
  expect(await client.getWeeklyTasks({courseId:'7',from:'2026-09-07',to:'2026-09-13'})).toBe(result);
  expect(overview).toHaveBeenCalledExactlyOnceWith({courseId:7,from:'2026-09-07',to:'2026-09-13',includeLearning:true},true,true);
});

it('uses the Seoul calendar date through today plus 14 days and preserves explicit endpoints',async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-09-06T16:00:00Z'));
  try{const client=new LearnUsClient(new PlaywrightAuthManager({getCredentials:vi.fn()}));
    vi.spyOn(client,'listCourses').mockResolvedValue({courses:[],warnings:[]});
    vi.spyOn(client,'listAnnouncements').mockResolvedValue({items:[],warnings:[],diagnostics:{courseCount:0,announcementWidgetCount:0,emptyCourseCount:0,boardCount:0,boardRequestCount:0,announcementCount:0,parserMismatchCount:0}});
    vi.spyOn(client,'upcoming').mockResolvedValue({events:[],warnings:[],truncated:false});
    expect((await client.getWeeklyTasks()).range).toEqual({from:'2026-09-07',to:'2026-09-21'});
    expect((await client.getWeeklyTasks({from:'2026-12-07'})).range).toEqual({from:'2026-12-07',to:'2026-12-13'});
    expect((await client.getWeeklyTasks({to:'2026-12-10'})).range).toEqual({from:'2026-12-04',to:'2026-12-10'});
    await expect(client.getWeeklyTasks({from:'2026-09-14',to:'2026-09-07'})).rejects.toThrow('INVALID_DATE_RANGE');
  }finally{vi.useRealTimers();}
});

it('includes recent overdue work and the OOP final on day 14, and identifies exactly what was trimmed',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-02T14:00:00+09:00'));
  const client=new LearnUsClient(new PlaywrightAuthManager({getCredentials:vi.fn()})),origin='https://ys.learnus.org';
  const ids=[...Array.from({length:10},(_,index)=>100+index),4663944],finalProject=4656983,undated=987;
  const dueDates:Record<number,string>={96:'2026-11-29T23:59:00+09:00',97:'2026-11-30T09:00:00+09:00',
    98:'2026-11-30T23:59:00+09:00',99:'2026-12-17T00:00:00+09:00',4663944:'2026-12-10T23:59:00+09:00',
    [finalProject]:'2026-12-16T23:00:00+09:00'};
  vi.spyOn(client,'listActivities').mockResolvedValue({courseName:'객체지향프로그래밍',activities:[
    ...[1,96,97,98,99,...ids,finalProject,undated].map(id=>({id,type:'assign' as const})),
    {id:199,type:'unknown',module:'resource',completionState:'complete'},
    ...Array.from({length:12},(_,index)=>({id:200+index,type:'unknown' as const,module:'resource'})),
    {id:4521653,type:'quiz',name:'Week 15',state:'not_yet_available',availableFrom:'2026-12-07T00:00:00+09:00'},
  ]});
  vi.spyOn(client,'getAssignment').mockImplementation(async cmid=>({cmid,url:origin+'/mod/assign/view.php?id='+cmid,
    dueDate:cmid===undated?undefined:dueDates[cmid]??'2026-12-02T23:59:00+09:00',
    submissionStatus:[1,97].includes(cmid)?'Submitted for grading':'No attempt',extraFields:[],attachments:[],warnings:[]}));
  vi.spyOn(client,'upcoming').mockResolvedValue({events:[],warnings:[],truncated:false});
  vi.spyOn(client,'listAnnouncements').mockResolvedValue({items:[],warnings:[],diagnostics:{courseCount:0,announcementWidgetCount:0,emptyCourseCount:0,boardCount:0,boardRequestCount:0,announcementCount:0,parserMismatchCount:0}});
  const video:VideoLearningStatus={videoId:'4521652',courseId:'7',title:'VOD',state:'not_yet_available',
    availableFrom:'2026-12-07T00:00:00+09:00',applicability:'required',applicabilityConfidence:'high',
    completionBasis:'unknown',confidence:'low',warnings:[],attendanceTarget:'yes'};
  vi.spyOn(client,'getVideoAttendance').mockResolvedValue({mode:'attendance',currentWeek:14,warnings:[],items:[
    video,{...video,videoId:'20',state:'not_started'},{...video,videoId:'21',state:'completed'},
    {...video,videoId:'22',state:'unknown',attendanceTarget:'unknown'},
  ]});
  try{
    const result=await client.getWeeklyTasks({courseId:'7',includeCompleted:false});
    expect(result.range).toEqual({from:'2026-12-02',to:'2026-12-16'});
    expect(result.truncated).toBe(true);
    expect(result.truncatedSections).toEqual([
      {section:'resources',limit:10,returned:10,omitted:2},
    ]);
    expect(result.assignments?.map(item=>item.cmid)).toEqual([98,...ids,finalProject]);
    expect(result.assignments?.at(-1)).toMatchObject({cmid:finalProject,dueDate:dueDates[finalProject],classification:'actionable'});
    expect(result.undatedAssignments).toMatchObject([{cmid:undated,classification:'actionable',courseName:'객체지향프로그래밍'}]);
    expect(result.warnings).toContain('ASSIGNMENT_DATE_UNRECOGNIZED');
    expect(result.warningDetails).toEqual([{code:'ASSIGNMENT_DATE_UNRECOGNIZED',cmid:undated,courseId:7,reason:'missing_due_date'}]);
    expect((await client.getWeeklyTasks({courseId:'7',from:'2026-12-02',to:'2026-12-16',includeCompleted:false})).assignments?.map(item=>item.cmid))
      .toEqual([...ids,finalProject]);
    expect(result.scheduledActivities).toMatchObject([{cmid:4521652,courseName:'객체지향프로그래밍'},{cmid:4521653,courseName:'객체지향프로그래밍'}]);
    expect(result.learning?.completed).toBeUndefined();
    expect(result.resources?.some(item=>item.cmid===199)).toBe(false);
    const defaults=await client.getWeeklyTasks({courseId:'7'});
    expect(defaults.resources?.[0]).toMatchObject({cmid:199,classification:'completed'});
    expect(defaults.learning?.completed).toMatchObject([{videoId:'21'}]);
    const named=[...result.assignments??[],...Object.values(result.learning??{}).flat()];
    expect(named.every(item=>item.courseName==='객체지향프로그래밍')).toBe(true);
  }finally{clock.mockRestore();}
});

it('rejects invalid inputs before orchestration',async()=>{
  const client=new LearnUsClient(new PlaywrightAuthManager({getCredentials:vi.fn()})),overview=vi.spyOn(client,'getOverview');
  for(const input of [{courseId:'0'},{courseId:'9007199254740992'},{courseId:'7&action=delete'},{from:'invalid'}])await expect(client.getWeeklyTasks(input)).rejects.toThrow('PARSE_ERROR');
  expect(overview).not.toHaveBeenCalled();
});

it('keeps the same coursework, video, calendar, and announcement results through the weekly path',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-09-01T10:00:00+09:00'));
  const origin='https://ys.learnus.org',marker='<body class="loggedin"><script>M.cfg={sesskey:"fixture"}</script>';
  const course=marker+`<h1>Perf fixture</h1><div class="course-content">
    <li class="activity modtype_assign" id="module-11"><a href="/mod/assign/view.php?id=11">Known</a>
      <span data-condition="Make a submission" data-completion-state="0"></span></li>
    <li class="activity modtype_assign" id="module-12" data-duedate="2026-08-20"><a href="/mod/assign/view.php?id=12">Old</a></li>
    <li class="activity modtype_assign" id="module-13"><a href="/mod/assign/view.php?id=13">Unknown</a></li>
    <li class="activity modtype_quiz" id="module-21"><a href="/mod/quiz/view.php?id=21">Quiz this week</a></li>
    <li class="activity modtype_quiz" id="module-22" data-timeopen="2026-09-15"><a href="/mod/quiz/view.php?id=22">Later quiz</a></li>
    <li class="activity modtype_vod" id="module-31"><a href="/mod/vod/view.php?id=31">Video</a><img src="/completion-auto-n"></li>
    <section class="course-article"><header class="course-article-header"><h5>Announcements</h5></header>
      <div class="article-list-item"><a href="/mod/ubboard/article.php?id=19&amp;bwid=1"><span class="article-subject">Notice</span></a><span class="article-date">2026-09-03</span></div>
    </section></div>`;
  const dates:Record<string,string>={'11':'2026-09-03T12:00:00+09:00','12':'2026-08-20T23:59:59+09:00','13':'2026-09-04T12:00:00+09:00'};
  const event={id:1,cmid:11,courseid:7,name:'Known deadline',modulename:'assign',eventtype:'due',timesort:Date.parse(dates['11'])/1000};
  const report='<table class="user_progress"><tr><th>Week</th><th>Content</th><th>Required time</th><th>Watched time</th><th>Attendance</th></tr><tr><td>1</td><td><a href="/mod/vod/view.php?id=31">Video</a></td><td>10:00</td><td>05:00</td><td>X</td></tr></table>';
  const make=()=>{
    const auth=new PlaywrightAuthManager({getCredentials:vi.fn()});
    vi.spyOn(auth,'ensureAuthenticated').mockResolvedValue();
    auth.session.sesskey='fixture';
    const response=(url:string,body:string)=>({url:()=>url,status:()=>200,ok:()=>true,text:async()=>body,dispose:async()=>{}});
    const get=vi.fn(async(url:string)=>{
      const path=new URL(url),id=path.searchParams.get('id')??'';
      if(path.pathname==='/course/view.php')return response(url,course);
      if(path.pathname==='/mod/assign/view.php')return response(url,marker+`<main><h2>${id==='11'?'Known':id==='12'?'Old':'Unknown'}</h2><table><tr><th>Due date</th><td><time datetime="${dates[id]}"></time></td></tr><tr><th>Submission status</th><td>No attempt</td></tr></table></main>`);
      if(path.pathname==='/mod/quiz/view.php')return response(url,marker+`<main><div data-timeopen="${id==='21'?'2026-09-06':'2026-09-15'}">No attempts have been made</div></main>`);
      if(path.pathname.startsWith('/report/'))return response(url,marker+report);
      if(path.pathname==='/mod/ubboard/view.php')return response(url,marker+'No announcements found');
      if(path.pathname==='/mod/ubboard/article.php')return response(url,marker+'<article><h1>Notice</h1><time datetime="2026-09-03T09:00:00+09:00"></time></article>');
      return response(url,marker+'<a href="/course/view.php?id=7">Perf fixture</a>');
    });
    const post=vi.fn(async(url:string)=>response(url,JSON.stringify([{error:false,data:{events:[event]}}])));
    vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get,post}} as never);
    return {get,post,client:new LearnUsClient(auth)};
  };
  const range={from:'2026-09-01',to:'2026-09-07'};
  try{
    const reference=make(),optimized=make();
    const previous=await reference.client.getOverview({...range,courseId:7,includeLearning:true});
    const weekly=await optimized.client.getWeeklyTasks({...range,courseId:'7'});
    const assignments=(result:LearnUsOverview)=>result.assignments?.map(({cmid,title,dueDate,classification})=>({cmid,title,dueDate,classification}));
    expect(assignments(weekly)).toEqual(assignments(previous));
    expect(assignments(weekly)?.map(item=>item.cmid)).toEqual([11,13]);
    expect(weekly.learning?.actionable).toEqual(previous.learning?.actionable);
    expect(weekly.learning?.actionable).toMatchObject([{videoId:'31'}]);
    expect(weekly.upcoming).toEqual(previous.upcoming);
    expect(weekly.scheduledActivities?.map(item=>item.cmid)).toEqual(previous.scheduledActivities?.map(item=>item.cmid));
    expect(weekly.scheduledActivities?.map(item=>item.cmid)).toEqual([21,22]);
    expect(weekly.announcements?.map(item=>item.id)).toEqual(previous.announcements?.map(item=>item.id));
    const urls=optimized.get.mock.calls.map(([url])=>url);
    expect(urls.filter(url=>url.includes('/mod/assign/')).sort()).toEqual([11,12,13].map(id=>origin+'/mod/assign/view.php?id='+id));
    expect(urls.filter(url=>url.includes('/mod/quiz/')).sort()).toEqual([21,22].map(id=>origin+'/mod/quiz/view.php?id='+id));
    expect(urls.some(url=>url.includes('/mod/ubboard/article.php'))).toBe(true);
    expect(optimized.post).toHaveBeenCalledTimes(reference.post.mock.calls.length);
    const {stages,duplicateGets,attendanceRequests}=optimized.client.performanceMetrics().tools.get_weekly_tasks;
    expect(urls.filter(url=>url.includes('/course/view.php'))).toHaveLength(1);
    expect(duplicateGets).toEqual({});
    expect(attendanceRequests).toEqual({1:1});
    expect(stages['attendance reports'].requests).toBeGreaterThanOrEqual(1);
    expect(urls.filter(url=>url.includes('/report/'))).toEqual(reference.get.mock.calls.map(([url])=>url).filter(url=>url.includes('/report/')));
  }finally{clock.mockRestore();}
});
