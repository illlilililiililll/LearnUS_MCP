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
  expect(overview).toHaveBeenCalledExactlyOnceWith({courseId:7,from:'2026-09-07',to:'2026-09-13',includeLearning:true},true);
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
    const result=await client.getWeeklyTasks({courseId:'7'});
    expect(result.range).toEqual({from:'2026-12-02',to:'2026-12-16'});
    expect(result.truncated).toBe(true);
    expect(result.truncatedSections).toEqual([
      {section:'resources',limit:10,returned:10,omitted:2},
      {section:'assignments',limit:13,returned:13,omitted:1},
    ]);
    expect(result.assignments?.map(item=>item.cmid)).toEqual([98,...ids,finalProject]);
    expect(result.assignments?.at(-1)).toMatchObject({cmid:finalProject,dueDate:dueDates[finalProject],classification:'actionable'});
    expect(result.undatedAssignments).toMatchObject([{cmid:undated,classification:'actionable',courseName:'객체지향프로그래밍'}]);
    expect(result.warnings).toContain('ASSIGNMENT_DATE_UNRECOGNIZED');
    expect(result.warningDetails).toEqual([{code:'ASSIGNMENT_DATE_UNRECOGNIZED',cmid:undated,courseId:7,reason:'missing_due_date'}]);
    expect((await client.getWeeklyTasks({courseId:'7',from:'2026-12-02',to:'2026-12-16'})).assignments?.map(item=>item.cmid))
      .toEqual([...ids,finalProject]);
    expect(result.scheduledActivities).toMatchObject([{cmid:4521652,courseName:'객체지향프로그래밍'},{cmid:4521653,courseName:'객체지향프로그래밍'}]);
    const named=[...result.assignments??[],...Object.values(result.learning??{}).flat()];
    expect(named.every(item=>item.courseName==='객체지향프로그래밍')).toBe(true);
  }finally{clock.mockRestore();}
});

it('rejects invalid inputs before orchestration',async()=>{
  const client=new LearnUsClient(new PlaywrightAuthManager({getCredentials:vi.fn()})),overview=vi.spyOn(client,'getOverview');
  for(const input of [{courseId:'0'},{courseId:'9007199254740992'},{courseId:'7&action=delete'},{from:'invalid'}])await expect(client.getWeeklyTasks(input)).rejects.toThrow('PARSE_ERROR');
  expect(overview).not.toHaveBeenCalled();
});
