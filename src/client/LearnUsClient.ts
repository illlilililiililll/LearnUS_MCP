import { AsyncLocalStorage } from 'node:async_hooks';
import { DiskCache } from './DiskCache.js';
import { PlaywrightAuthManager } from '../auth/PlaywrightAuthManager.js';
import { assertActiveSession, authenticatedHtml } from '../parser/session.js';
import { ORIGIN, parseDashboard } from '../parser/dashboard.js';
import { activityState,parseCourse } from '../parser/course.js';
import { parseAssignment } from '../parser/assignment.js';
import { parseAssignmentIndex, sameAssignmentIndexRow, type AssignmentIndex } from '../parser/assignmentIndex.js';
import type { Assignment } from '../models/Assignment.js';
import { parseQuizView, type QuizView } from '../parser/quiz.js';
import { httpFailure, LearnUsError, rethrowAuthError, safeCode, SubmissionError } from '../errors.js';
import { MoodleAjaxClient, record } from './MoodleAjaxClient.js';
import { upcomingInput, calendarBoundary, type UpcomingInput, type UpcomingResult } from '../models/CalendarEvent.js';
import { CoursemosClient } from './CoursemosClient.js';
import { announcementListInput, notificationListInput, learnusId, type AnnouncementSummary, type AnnouncementListResult } from '../models/Announcement.js';
import { parseAnnouncements, parseAnnouncement, announcementTime, parseInlineAnnouncements, isAnnouncementBoard } from '../parser/announcement.js';
import { parseNotifications } from '../parser/notification.js';
import { MemoryCache } from './MemoryCache.js';
import { AssignmentAttachmentAdapter, FileClient, attachmentLinks } from './FileClient.js';
import { attendanceModule, finishCourseContext, parseCourseContextSnapshot, parseCompletionReport, resolveVideo, currentWeek, requiredVideo, applyCourseVideoAudience } from '../parser/learning.js';
import { currentSemester, resolveSemester, semesterApplies, semesterFromDates } from '../parser/semester.js';
import type { Course } from '../models/Course.js';
import type { CourseContextIndex, CourseOverride, VideoLearningStatus } from '../models/Learning.js';
import type { Activity } from '../models/Activity.js';
import type { AttachmentRef } from '../models/Attachment.js';
import { overviewInput, weeklyTasksInput, type WeeklyTasksInput, type AssignmentSummary, type AssignmentDateWarning, type LearnUsOverview, type OverviewInput, type OverviewSection, type OverviewTruncation } from '../models/Overview.js';
import { load } from 'cheerio';
import { announcementIdentity, assignmentIdentity, calendarEventIdentity, courseIdentity, dateTimestamp, dedupeBy, notificationIdentity, seoulTimestamp, learnUsUrl, shortCourseName } from '../normalize.js';
import { DataRequestCoordinator, type LearnUsPerformanceMetrics, type RequestCategory } from './DataRequestCoordinator.js';
import { getText, type HttpTextResponse } from './HttpText.js';
import { AssignmentSubmission, type SubmissionInput } from './AssignmentSubmission.js';
import { VideoPlayback } from './VideoPlayback.js';
import type { PlaybackMode } from '../auth/SessionManager.js';
import { defaultSettings, type SetupSettings } from '../setup/Settings.js';
type ClientOptions={maxConcurrentRequests?:number;cacheEnabled?:boolean;assignmentIndex?:boolean;now?:()=>number;settings?:SetupSettings;persistent?:{root:string;account:()=>string|undefined}};
type BoardScan={moduleId:string;pages:number;articles:number;attachments:number;status:'parsed'|'empty'|'unrecognized'|'unavailable'|'partial'};
function optionalData(error:unknown):undefined {rethrowAuthError(error);return undefined;}
async function settledData<T>(requests:Promise<T>[]):Promise<PromiseSettledResult<T>[]> {
  const results=await Promise.allSettled(requests);
  for(const result of results)if(result.status==='rejected')rethrowAuthError(result.reason);
  return results;
}
function positiveId(value:unknown):number|undefined {
  if(typeof value==='string'&&!/^[1-9]\d*$/.test(value))return;
  if(typeof value!=='number'&&typeof value!=='string')return;
  const id=Number(value);return Number.isSafeInteger(id)&&id>0?id:undefined;
}
function assignmentClassification(item:Pick<AssignmentSummary,'submissionStatus'|'gradingStatus'|'grade'>):AssignmentSummary['classification'] {
  const gradingStatus=item.gradingStatus?.trim().replace(/[.!。]+$/,'')??'';
  if(/^(?:graded|marked|채점\s*완료|채점됨|채점했습니다|채점되었습니다)$/i.test(gradingStatus)||
    /^(?:\d+(?:[.,]\d+)?(?:\s*\/\s*\d+(?:[.,]\d+)?)?\s*(?:점|%)?|[A-F][+-]?|pass|fail|통과|미통과)$/i.test(item.grade?.trim()??''))return 'completed';
  const text=item.submissionStatus?.replace(/\s+/g,' ').trim().replace(/[.!。]+$/,'')??'';
  if(/^(?:submitted(?: for grading)?|제출\s*완료|채점을 위해 제출됨)$/i.test(text))return 'completed';
  if(/^(?:not submitted(?: for grading)?|no (?:attempt|submissions?(?: have been made yet)?)|draft\s*\(not submitted\)|미제출|제출\s*안\s*함|아직\s*제출하지\s*않(?:음|았습니다)|제출하지\s*않(?:음|았습니다)|제출되지\s*않음|제출(?:물|\s*내역)(?:이|가)?\s*없(?:음|습니다))$/i.test(text))return 'actionable';
  return 'unknown';
}
export class LearnUsClient {
  private readonly cache:MemoryCache;
  private readonly requests:DataRequestCoordinator;
  private readonly generalCache:MemoryCache;
  private readonly files:FileClient;
  private readonly assignmentFiles:AssignmentAttachmentAdapter;
  private readonly settings?:SetupSettings;
  private readonly ajax = new MoodleAjaxClient();
  private readonly coursemos = new CoursemosClient();
  private readonly submissions:AssignmentSubmission;
  private readonly playback:VideoPlayback;
  private readonly disk?:DiskCache;
  private readonly account:()=>string|undefined;
  private readonly fresh=new AsyncLocalStorage<'force'|'revalidate'|undefined>();
  private readonly overviewPages=new AsyncLocalStorage<{
    courses:Map<string,Promise<HttpTextResponse>>;boards:Map<string,Promise<string>>;
  }>();
  private mutation=0;
  constructor(readonly auth: PlaywrightAuthManager,private readonly options:ClientOptions={}) {
    this.settings=options.settings;
    this.account=options.persistent?.account??(()=>undefined);
    if(options.persistent&&options.cacheEnabled!==false&&process.env.LEARNUS_CACHE_ENABLED!=='0')this.disk=new DiskCache(options.persistent.root,options.now);
    this.files=new FileClient(this.settings);
    this.assignmentFiles=new AssignmentAttachmentAdapter(this.files);
    this.requests=new DataRequestCoordinator(options.maxConcurrentRequests);
    const ttl=()=>{
      const seconds=this.settings?.get('cacheTtlSeconds');
      return seconds==null?undefined:seconds*1000;
    };
    const scope={generation:()=>this.auth.session.generation,scope:this.account,refresh:()=>!!this.fresh.getStore(),ttl,now:options.now};
    this.cache=new MemoryCache(scope);
    this.generalCache=new MemoryCache({...scope,metrics:this.requests,enabled:options.cacheEnabled??process.env.LEARNUS_CACHE_ENABLED!=='0'});
    this.submissions=new AssignmentSubmission(auth);
    this.playback=new VideoPlayback(auth.session,courseId=>{void this.invalidate(courseId);});
  }
  async warmCache(checkCourses=false){
    const account=this.account();
    if(!account||!this.disk||this.settings?.get('cacheTtlSeconds')===0)return;
    await this.disk.cleanup(account);
    if(checkCourses){
      const roster=await this.loadCourses(false,true).catch(()=>undefined);
      if(roster?.courses.length&&roster.warnings.length===0&&this.account()===account)
        await this.disk.cleanup(account,new Set(roster.courses.map(course=>course.id)));
    }
  }
  private async invalidate(courseId?:string,cmid?:number){
    this.mutation++;
    this.cache.clear();
    this.generalCache.clear();
    const account=this.account();
    if(account&&this.disk){
      await this.disk.invalidate(account,'weekly');
      if(courseId)await this.disk.invalidate(account,'report:'+courseId);
      if(cmid)await this.disk.invalidate(account,'assignment-summary:'+cmid);
    }
  }
  performanceMetrics():LearnUsPerformanceMetrics{return this.requests.snapshot();}
  async finishWeeklyRefresh():Promise<void>{await this.disk?.finishRefreshes();}
  resetPerformanceMetrics():void{this.requests.reset();}
  resetEvaluationState(clearCaches=false):void{this.requests.reset();if(clearCaches){this.cache.clear();this.generalCache.clear();}}
  private checkId(id:string) {if(!learnusId.safeParse(id).success)throw new LearnUsError('PARSE_ERROR');}
  async courseContext(courseId:string,refresh=false,listed?:Course):Promise<CourseContextIndex> {
    this.checkId(courseId);
    await this.auth.ensureAuthenticated();
    const cached=await this.cache.get(`context:${courseId}`,120000,refresh,async()=>{
      let override:CourseOverride={};
      if(process.env.LEARNUS_COURSE_CONTEXT_OVERRIDES){
        try{const raw=JSON.parse(process.env.LEARNUS_COURSE_CONTEXT_OVERRIDES);const tags=raw[courseId]?.audienceTags;if(tags!==undefined){if(!Array.isArray(tags)||!tags.every(t=>typeof t==='string'))throw Error();override={audienceTags:tags};}}
        catch{throw new LearnUsError('PARSE_ERROR');}
      }
      const response=await this.courseResponse(courseId,true).catch(error=>{
        if(error instanceof LearnUsError&&error.code==='ENDPOINT_UNAVAILABLE')
          throw new LearnUsError('NETWORK_ERROR',error.httpStatus,error.retryAfterMs);
        throw error;
      });
      if(!authenticatedHtml(response.text,response.url))throw new LearnUsError('PARSE_ERROR');
      const html=response.text,now=Date.now();
      const snapshot=parseCourseContextSnapshot(html,courseId,override,now);
      const {evidence}=snapshot;
      if(!semesterApplies(courseId,evidence.courseName)||evidence.explicit)
        return {snapshot,semester:resolveSemester(evidence,now)};
      const card=listed??await this.semesterDashboard(refresh).then(
        result=>result.courses.find(course=>String(course.id)===courseId),optionalData);
      const inline=snapshot.deadlines.flatMap(item=>item.date?[item.date]:[]);
      const metadata=resolveSemester(evidence,now,card?.semester);
      if(metadata&&metadata.source!=='inferred')return {snapshot,semester:metadata};

      const missing=snapshot.deadlines.filter(item=>!item.date);
      const unresolved=new Set<number>();
      for(let offset=0;offset<missing.length;offset+=3){
        const dates=await Promise.all(missing.slice(offset,offset+3).map(async item=>{
          try{
            if(item.type==='quiz')return (await this.quizView(item.id,refresh)).availableUntil;
            const assignment=refresh?await this.getAssignment(item.id,true):await this.getAssignment(item.id);
            return assignment.dueDateSource==='status'||assignment.dueDateConfidence==='medium'?assignment.dueDate:undefined;
          }catch(error){return optionalData(error);}
        }));
        for(const [index,date] of dates.entries()){
          if(date)inline.push(date);
          else unresolved.add(missing[offset+index].id);
        }
      }
      if(unresolved.size||(!snapshot.deadlines.length&&card)){
        const dates=await this.semesterCalendarDates(courseId,now,inline.length?unresolved:undefined,refresh);
        inline.push(...dates);
      }
      const dated=resolveSemester(evidence,now,card?.semester,inline,snapshot.attendanceDates);
      if(dated&&dated.source!=='inferred')return {snapshot,semester:dated};
      const supplemental=await this.semesterSupplementalDates(html,snapshot,now,refresh);
      return {snapshot,semester:resolveSemester(evidence,now,card?.semester,inline,supplemental)};
    });
    const now=Date.now();
    return finishCourseContext(cached.snapshot,currentSemester(cached.semester,now),now);
  }
  private async semesterDashboard(refresh=false) {
    return this.cache.get('semester-dashboard',30000,refresh,()=>this.listCourses(false,refresh));
  }
  private async semesterCalendarEvents(courseId:string,now:number,refresh:boolean) {
    const today=seoulTimestamp(now),year=Number(today.slice(0,4)),academicYear=year-(Number(today.slice(5,7))<3?1:0);
    const result=await this.cache.get('semester-deadlines:'+academicYear,120000,refresh,
      ()=>this.upcoming({from:`${academicYear}-03-01`,to:new Date(Date.UTC(academicYear+1,2,0)).toISOString().slice(0,10),limit:500}))
      .catch(optionalData);
    return !result||result.truncated?[]:result.events.filter(event=>String(event.courseId)===courseId);
  }
  private async semesterCalendarDates(courseId:string,now:number,unresolved:Set<number>|undefined,refresh:boolean) {
    return (await this.semesterCalendarEvents(courseId,now,refresh)).filter(event=>{
      if(unresolved&&(!event.cmid||!unresolved.has(event.cmid)))return false;
      const type=event.type?.replace(/[\s_-]/g,'').toLowerCase();
      const deadline=event.module==='assign'?/^(?:due|duedate|assignmentdue|deadline)$/:
        event.module==='quiz'?/^(?:close|closes|timeclose|due|deadline)$/:undefined;
      return deadline&&(type?deadline.test(type):/\b(?:due|closes?)\b|마감\s*(?:기한|일시)|제출\s*마감/i.test(event.name??''));
    }).map(event=>event.date);
  }
  private async semesterSupplementalDates(html:string,snapshot:ReturnType<typeof parseCourseContextSnapshot>,now:number,refresh:boolean) {
    const {courseId,activities,videos}=snapshot.result;
    const hasAttendance=activities.some(activity=>attendanceModule.test(activity.type));
    if(videos.length||hasAttendance||/\/report\/ubcompletion\//.test(html)){
      const report=await this.completionReport(courseId).catch(optionalData);
      const attendance=[...snapshot.attendanceDates,...(report?.entries??[]).flatMap(entry=>
        [entry.attendanceDueAt,entry.systemAvailableFrom,entry.systemAvailableUntil].filter((date):date is string=>!!date))];
      if(semesterFromDates(attendance))return attendance;
      if(hasAttendance){
        const events=await this.semesterCalendarEvents(courseId,now,refresh);
        attendance.push(...events.filter(event=>attendanceModule.test(event.module??'')).map(event=>event.date));
        if(semesterFromDates(attendance))return attendance;
      }
    }
    const inline=parseInlineAnnouncements(html,courseId);
    const dates=inline.items.flatMap(item=>item.createdAt?[item.createdAt]:[]);
    if(semesterFromDates(dates))return dates;
    const boards=[...new Set([...inline.moduleIds,...activities.filter(activity=>activity.type==='ubboard').map(activity=>activity.id)])];
    for(let offset=0;offset<boards.length;offset+=3){
      const pages=await Promise.all(boards.slice(offset,offset+3).map(async moduleId=>{
        const page=await this.boardHtml(moduleId,0).catch(optionalData);
        return page?parseAnnouncements(page,moduleId,courseId).items.flatMap(item=>item.createdAt?[item.createdAt]:[]):[];
      }));
      dates.push(...pages.flat());
    }
    return dates;
  }
  async listVideos(input:{courseId:string;refresh?:boolean}) {
    return this.fresh.run(input.refresh?'force':this.fresh.getStore(),async()=>{
    const context=await this.courseContext(input.courseId,input.refresh);
    return {items:context.videos,currentWeek:currentWeek(context.weeks),semester:context.semester,warnings:context.warnings};
    });
  }
  private completionReport(courseId:string,refresh=false) {
    return this.cache.get(`report:${courseId}`,45000,refresh,async()=>{
      const read=async(url?:string)=>this.dataRequest('completion','GET',url??`${ORIGIN}/report/ubcompletion/progress.php?id=${courseId}`,
        undefined,async()=>this.coursemos.getCompletionHtml(await this.auth.session.getDataContext(),courseId,url));
      const response=await read().catch(error=>{
        if(error instanceof LearnUsError&&error.httpStatus!==undefined&&error.httpStatus>=500&&error.httpStatus<=599)return read();
        throw error;
      });
      const initial=parseCompletionReport(response.html,response.url);
      if(initial.mode!=='unknown'&&initial.entries.length)return initial;
      const linked=this.coursemos.completionReportLinks(response.html,response.url,courseId);
      const candidates=initial.mode==='unknown'?[...linked,...this.coursemos.defaultCompletionReportLinks(courseId)]:linked;
      let fallback=initial;
      for(const url of [...new Set(candidates)].filter(url=>url!==response.url).slice(0,3)){
        const next=await read(url).catch(optionalData);
        if(!next)continue;
        const candidate=parseCompletionReport(next.html,next.url);
        if(candidate.mode!=='unknown'&&candidate.entries.length)return candidate;
        if(candidate.mode!=='unknown'&&fallback.mode==='unknown')fallback=candidate;
      }
      return fallback;
    });
  }
  async getVideoAttendance(input:{courseId:string;videoId?:string;refresh?:boolean},events:import('../models/CalendarEvent.js').CalendarEvent[]=[]) {
    return this.fresh.run(input.refresh?'force':this.fresh.getStore(),async()=>{
    this.checkId(input.courseId);if(input.videoId)this.checkId(input.videoId);
    const context=await this.courseContext(input.courseId,input.refresh);
    const report=await this.completionReport(input.courseId,input.refresh);
    const now=Date.now(),videos=context.videos.map(v=>resolveVideo(v,report,now,events,context.videos));
    applyCourseVideoAudience(videos,context.courseName);
    const courseName=shortCourseName(context.courseName);
    return {mode:report.mode,items:input.videoId?videos.filter(v=>v.videoId===input.videoId):videos,currentWeek:currentWeek(context.weeks,now),
      ...(courseName?{courseName}:{}),semester:context.semester,warnings:[...context.warnings,...report.warnings],
      ...(input.videoId?{playback:await this.playback.status(input.courseId,input.videoId)}:{})};
    });
  }
  async watchVideo(input:{courseId:string;videoId:string;speed?:1|2;mode?:PlaybackMode;action?:'start'|'stop'}) {
    this.checkId(input.courseId);this.checkId(input.videoId);
    if(input.action==='stop'){
      const stopped=await this.playback.stop(input.courseId,input.videoId);
      await this.invalidate(input.courseId);
      return stopped;
    }
    const context=await this.courseContext(input.courseId);
    const video=context.videos.find(item=>item.videoId===input.videoId);
    if(!video)throw new LearnUsError('NOT_FOUND');
    if(video.availableFrom&&Date.parse(video.availableFrom)>Date.now())throw new LearnUsError('VIDEO_NOT_YET_AVAILABLE');
    const speed=input.speed??this.settings?.get('defaultPlaybackSpeed')??defaultSettings.defaultPlaybackSpeed;
    const requestedMode=input.mode??this.settings?.get('defaultPlaybackMode')??defaultSettings.defaultPlaybackMode;
    const mode=this.settings?.playbackMode(requestedMode)??requestedMode;
    const visibleFallback=this.settings?.playbackMode('visible')!=='headless';
    const result=await this.auth.withSessionRetry(()=>this.playback.open(input.courseId,input.videoId,speed,mode,visibleFallback));
    await this.invalidate(input.courseId);
    return mode===requestedMode?result:{...result,requestedMode,modeAdjustedReason:'no_display'};
  }
  prepareAssignmentSubmission(input:SubmissionInput) {
    if(!Number.isSafeInteger(input.cmid)||input.cmid<=0)throw new LearnUsError('PARSE_ERROR');
    return this.submissions.prepare(input);
  }
  async submitAssignment(submissionId:string,acceptedStatement?:string) {
    try{
      const result=await this.submissions.send(submissionId,acceptedStatement);
      await this.invalidate(undefined,result.cmid);
      return result;
    }catch(error){
      if(error instanceof SubmissionError&&error.cmid)await this.invalidate(undefined,error.cmid);
      throw error;
    }
  }
  async cancelAssignmentSubmission(cmid:number) {
    if(!Number.isSafeInteger(cmid)||cmid<=0)throw new LearnUsError('PARSE_ERROR');
    try{return await this.submissions.cancel(cmid);}
    finally{await this.invalidate(undefined,cmid);}
  }
  async replaceAssignmentFile(input:{cmid:number;currentFileName:string;filePath:string;acceptedStatement?:string}) {
    if(!Number.isSafeInteger(input.cmid)||input.cmid<=0||!input.currentFileName||/[\\/\x00-\x1f]/.test(input.currentFileName))
      throw new LearnUsError('PARSE_ERROR');
    try{return await this.submissions.replaceFile(input);}
    finally{await this.invalidate(undefined,input.cmid);}
  }
  async learningOverview(input:{courseId?:string;week?:'current'|'all'|number;status?:'not_started'|'in_progress'|'completed'|'overdue'|'all';refresh?:boolean}={}) {
    return this.fresh.run(input.refresh?'force':this.fresh.getStore(),async()=>{
    if(input.courseId)this.checkId(input.courseId);
    if(typeof input.week==='number'&&(!Number.isSafeInteger(input.week)||input.week<1))throw new LearnUsError('PARSE_ERROR');
    const ids=input.courseId?[input.courseId]:(await this.cache.get('learning-courses',3600000,!!input.refresh,()=>this.listCourses())).courses.map(c=>String(c.id));
    const courses=[],requiredIncomplete:VideoLearningStatus[]=[],completed:VideoLearningStatus[]=[],excludedOrOptional:VideoLearningStatus[]=[],scheduled:VideoLearningStatus[]=[],unknown:VideoLearningStatus[]=[],warnings=new Set<string>();
    for(const courseId of ids){
      try{
        const context=await this.courseContext(courseId,input.refresh);
        if(!context.videos.length){courses.push({courseId,currentWeek:currentWeek(context.weeks),semester:context.semester,items:[]});for(const w of context.warnings)warnings.add(w);continue;}
        const report=await this.getVideoAttendance({courseId,refresh:input.refresh});
        const week=input.week??'current';
        if(week==='current'&&report.currentWeek===undefined)warnings.add('CURRENT_WEEK_UNCONFIRMED');
        const items=report.items.filter(v=>{
          if(typeof week==='number'&&v.week!==week)return false;
          if(week==='current'&&(report.currentWeek===undefined||v.week!==report.currentWeek))return false;
          const status=input.status??'all';return status==='all'||(status==='overdue'?v.state.startsWith('overdue_'):v.state===status);
        });
        courses.push({courseId,currentWeek:report.currentWeek,semester:context.semester,mode:report.mode,items});
        for(const v of items){if(v.applicability==='optional'||v.applicability==='not_applicable')excludedOrOptional.push(v);else if(v.state==='not_yet_available')scheduled.push(v);else if(v.state==='completed')completed.push(v);else if(requiredVideo(v))requiredIncomplete.push(v);else unknown.push(v);}
        for(const w of report.warnings)warnings.add(w);
      }catch(error){if(error instanceof LearnUsError&&error.code==='ENDPOINT_UNAVAILABLE')warnings.add('COMPLETION_ENDPOINT_UNAVAILABLE');else throw error;}
    }
    return {asOf:seoulTimestamp(Date.now()),currentWeek:courses.length===1?courses[0].currentWeek:undefined,courses,requiredIncomplete,completed,excludedOrOptional,scheduled,unknown,warnings:[...warnings]};
    });
  }
  private registerAttachments(html:string,source:AttachmentRef['sourceType'],parentId:string,courseId?:string) {
    const $=load(html);
    const inferred=$('.breadcrumb a[href*="/course/view.php"],nav[aria-label="breadcrumb"] a[href*="/course/view.php"]').first().attr('href');
    let owner=courseId;try{owner??=inferred?new URL(inferred,ORIGIN).searchParams.get('id')||undefined:undefined;}catch{/* Missing owner stays unregistered. */}
    if(!owner||!learnusId.safeParse(owner).success)return [];
    return source==='assignment'?this.assignmentFiles.resolve(html,owner,parentId):attachmentLinks(html,source).map(a=>this.files.register(a.url,a.name,source,owner!,parentId));
  }
  async listFiles(input:{courseId:string;scope?:'course'|'assignments'|'announcements'|'board'|'all';refresh?:boolean}) {
    return this.fresh.run(input.refresh?'force':this.fresh.getStore(),async()=>{
    this.checkId(input.courseId);const scope=input.scope??'course';
    return this.cache.get(`files:${input.courseId}:${scope}`,1200000,!!input.refresh,async()=>{
      const context=await this.courseContext(input.courseId,input.refresh),items:AttachmentRef[]=[],warnings:string[]=[];
      const articles=new Map<string,number>();
      const appendArticle=async(moduleId:string,articleId:string,source:'announcement'|'board')=>{
        const identity=announcementIdentity(moduleId,articleId)!;
        const cached=articles.get(identity);
        if(cached!==undefined)return cached;
        const html=await this.articleHtml(moduleId,articleId);
        const files=this.registerAttachments(html,source,articleId,input.courseId);
        items.push(...files);
        articles.set(identity,files.length);
        return files.length;
      };
      if(scope==='course'||scope==='all')for(const a of context.activities){
        if(a.type==='ubfile'&&a.url)items.push({...this.files.register(a.url,a.title,'ubfile',input.courseId,a.id),completionState:a.completionState});
        else if(['resource','folder','unknown'].includes(a.type))warnings.push('FILE_SOURCE_RESEARCH_REQUIRED');
      }
      if(scope==='assignments'||scope==='all')for(const a of context.activities.filter(a=>a.type==='assign')){
        const html=await this.html(`/mod/assign/view.php?id=${a.id}`);items.push(...this.registerAttachments(html,'assignment',a.id,input.courseId).map(file=>({...file,completionState:a.completionState})));
      }
      if(scope==='announcements'||scope==='all'){
        const announcements=await this.listAnnouncements({courseId:input.courseId,limit:50});warnings.push(...announcements.warnings);
        if(announcements.items.length===50)warnings.push('FILE_ANNOUNCEMENT_SCAN_LIMIT_REACHED');
        for(const a of announcements.items)if(a.moduleId)await appendArticle(a.moduleId,a.id,'announcement');
      }
      const boardScan:BoardScan[]=[];
      if(scope==='board'||scope==='all'){
        let remaining=50;
        boards: for(const board of context.activities.filter(a=>a.type==='ubboard')){
          const scan:BoardScan={moduleId:board.id,pages:0,articles:0,attachments:0,status:'parsed'};
          boardScan.push(scan);
          const seen=new Set<string>();
          let page=0;
          for(;;){
            if(!remaining){scan.status='partial';warnings.push('FILE_BOARD_SCAN_LIMIT_REACHED');break boards;}
            remaining--;
            try{
              const path=`/mod/ubboard/view.php?id=${board.id}${page?`&page=${page}`:''}`;
              const html=await this.dataRequest('announcement','GET',ORIGIN+path,undefined,async()=>this.coursemos.getBoard(await this.auth.session.getDataContext(),board.id,page));
              scan.pages++;
              const result=parseAnnouncements(html,board.id,input.courseId,page);
              if(result.warnings.includes('ANNOUNCEMENT_STRUCTURE_UNRECOGNIZED')){
                scan.status=scan.articles?'partial':'unrecognized';
                warnings.push('FILE_BOARD_STRUCTURE_UNRECOGNIZED');break;
              }
              if(result.warnings.includes('ANNOUNCEMENT_FIELDS_MISSING')){scan.status='partial';warnings.push('FILE_BOARD_FIELDS_MISSING');}
              for(const item of result.items){
                if(seen.has(item.id))continue;
                seen.add(item.id);scan.articles++;
                if(!articles.has(announcementIdentity(board.id,item.id)!)){
                  if(!remaining){scan.status='partial';warnings.push('FILE_BOARD_SCAN_LIMIT_REACHED');break boards;}
                  remaining--;
                }
                scan.attachments+=await appendArticle(board.id,item.id,'board');
              }
              if(result.nextPage===undefined)break;
              page=result.nextPage;
            }catch(error){
              if(!(error instanceof LearnUsError)||error.code!=='ENDPOINT_UNAVAILABLE')throw error;
              scan.status=scan.articles?'partial':'unavailable';
              warnings.push('FILE_BOARD_UNAVAILABLE');break;
            }
          }
          if(scan.status==='parsed'&&!scan.articles){scan.status='empty';warnings.push('FILE_BOARD_EMPTY');}
          else if(scan.status==='parsed'&&!scan.attachments)warnings.push('FILE_BOARD_NO_ATTACHMENTS');
        }
      }
      if(scope==='board'&&!boardScan.length)warnings.push('NO_FILE_BOARDS_FOUND');
      return {items:[...new Map(items.map(a=>[a.fileId,a])).values()],warnings:[...new Set(warnings)],
        ...(scope==='board'||scope==='all'?{boardScan}:{})};
    });
    });
  }
  async downloadFile(fileId:string) {
    const courseId=this.files.courseId(fileId),context=await this.courseContext(courseId);
    return this.dataRequest('file','GET',this.files.requestUrl(fileId),undefined,async()=>this.files.download(fileId,await this.auth.session.getDataContext(),context),false);
  }
  private async withSessionRetry<T>(request: () => Promise<T>,authenticated=false): Promise<T> {
    try {
      if(!authenticated)await this.auth.ensureAuthenticated();
      return await this.auth.withSessionRetry(request);
    } catch (error) { throw error instanceof LearnUsError ? error : new LearnUsError(safeCode(error)); }
  }
  private dataRequest<T>(category:RequestCategory,method:string,url:string,body:unknown,request:()=>Promise<T>,coalesce=true,authenticated=false):Promise<T>{
    return this.withSessionRetry(()=>this.requests.run({category,method,url,body,generation:this.auth.session.generation,coalesce},request),authenticated);
  }
  private async html(path: string,authenticated=false): Promise<string> {
    return this.dataRequest('page','GET',ORIGIN+path,undefined,async () => {
      const response = await getText(await this.auth.session.getDataContext(),ORIGIN+path);
      assertActiveSession(response.status,response.url,response.text);
      if (path.startsWith('/mod/assign/view.php') && learnUsUrl(response.url)) {
        if (response.status === 404 || response.status === 410) throw new LearnUsError('NOT_FOUND');
        if (/invalidcoursemodule|invalid course module|course module is incorrect/i.test(response.text)) {
          const $=load(response.text);
          if($('[data-errorcode="invalidcoursemodule"],a[href*="/error/moodle/invalidcoursemodule"]').length ||
            /invalid course module|course module is incorrect/i.test($('#region-main .alert-danger,.errorbox').text()))throw new LearnUsError('NOT_FOUND');
        }
      }
      if (!response.ok) throw httpFailure('NETWORK_ERROR',response.status,response.retryAfter);
      if (!authenticatedHtml(response.text,response.url)) throw new LearnUsError('PARSE_ERROR');
      return response.text;
    },true,authenticated);
  }
  private async courseHtml(courseId:string,authenticated=false):Promise<string>{
    return (await this.courseResponse(courseId,authenticated)).text;
  }
  private courseResponse(courseId:string,authenticated:boolean):Promise<HttpTextResponse>{
    const url=`${ORIGIN}/course/view.php?id=${courseId}`;
    return this.overviewPage(this.overviewPages.getStore()?.courses,courseId,'course page reused',()=>
      this.dataRequest('page','GET',url,undefined,
        async()=>this.coursemos.getCourseResponse(await this.auth.session.getDataContext(),courseId),true,authenticated));
  }
  private boardHtml(moduleId:string,page:number):Promise<string>{
    const url=`${ORIGIN}/mod/ubboard/view.php?id=${moduleId}${page?`&page=${page}`:''}`;
    return this.overviewPage(this.overviewPages.getStore()?.boards,`${moduleId}:${page}`,'board page reused',()=>
      this.dataRequest('announcement','GET',url,undefined,
        async()=>this.coursemos.getBoard(await this.auth.session.getDataContext(),moduleId,page),true,true));
  }
  private overviewPage<T>(pages:Map<string,Promise<T>>|undefined,id:string,metric:string,read:()=>Promise<T>):Promise<T>{
    const key=`${this.auth.session.generation}:${id}`;
    const existing=pages?.get(key);
    if(existing){this.requests.count(metric);return existing;}
    const page=read();
    if(pages){
      pages.set(key,page);
      void page.catch(()=>{if(pages.get(key)===page)pages.delete(key);});
    }
    return page;
  }
  async upcoming(input: UpcomingInput): Promise<UpcomingResult> {
    const parsed = upcomingInput.safeParse(input);
    if (!parsed.success) throw new LearnUsError('PARSE_ERROR');
    const {from,to,limit,courseId} = parsed.data;
    const start = calendarBoundary(from,false), end = calendarBoundary(to,true);
    if (start > end) throw new LearnUsError('INVALID_DATE_RANGE');
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0) throw new LearnUsError('PARSE_ERROR');
    await this.auth.ensureAuthenticated();
    return this.generalCache.get(`upcoming:${JSON.stringify(parsed.data)}`,15000,false,async()=>{
    const result: UpcomingResult = {events:[],warnings:[],truncated:false};
    const warnings = new Set<string>(), seen = new Set<string>(), cursors = new Set<number>();
    let aftereventid = 0;
    // Bound work for extremely sparse course filters; report incomplete results explicitly.
    for (let page = 0; page < 100; page++) {
      const args={timesortfrom:start,timesortto:end,aftereventid,limitnum:50,limittononsuspendedevents:true};
      const events = await this.dataRequest('calendar','POST',`${ORIGIN}/lib/ajax/service.php?info=core_calendar_get_action_events_by_timesort`,args,async () => this.ajax.getActionEventsByTimesort(
        await this.auth.session.getDataContext(), this.auth.session.sesskey,
        args,
      ),true,true);
      for (const value of events) {
        const event = record(value), id = event.id, time = event.timesort;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || typeof time !== 'number' || !Number.isSafeInteger(time)) {
          warnings.add('INVALID_EVENT_SKIPPED'); continue;
        }
        const identity=calendarEventIdentity(id)!;if (seen.has(identity)) continue;
        seen.add(identity);
        const course = record(event.course), rawCourseId = course.id ?? event.courseid;
        const eventCourseId = typeof rawCourseId === 'number' && Number.isSafeInteger(rawCourseId) && rawCourseId > 0 ? rawCourseId : undefined;
        if (time < start || time > end || (courseId !== undefined && eventCourseId !== courseId)) continue;
        const module=typeof event.modulename==='string'?event.modulename:undefined;
        const actionUrl=learnUsUrl(String(record(event.action).url??event.url??''));
        const linkModule=actionUrl?.pathname.match(/^\/mod\/(assign|vod|quiz)\/view\.php$/)?.[1];
        const cmid=positiveId(event.cmid)??positiveId(event.coursemoduleid)??positiveId(record(event.coursemodule).id)??
          (linkModule&&(!module||module===linkModule)?positiveId(actionUrl?.searchParams.get('id')):undefined);
        const instanceId=positiveId(event.instance)??positiveId(event.instanceid)??positiveId(event.instanceId);
        result.events.push({id,timesort:time,date:seoulTimestamp(time*1000),...(cmid?{cmid}:{}),...(instanceId?{instanceId}:{}),
          name:typeof event.name === 'string' ? event.name : undefined,courseId:eventCourseId,
          module:module??linkModule,
          type:typeof event.eventtype === 'string' ? event.eventtype : undefined});
      }
      result.events.sort((a,b) => a.timesort-b.timesort || a.id-b.id);
       if (result.events.length > limit || (result.events.length === limit && events.length < 50)) {
         result.truncated = result.events.length > limit;
        result.events = result.events.slice(0,limit); break;
      }
      if (events.length < 50) break;
      const last = record(events[events.length-1]).id;
      if (typeof last !== 'number' || !Number.isSafeInteger(last) || last <= 0 || cursors.has(last)) {
        warnings.add('PAGINATION_STALLED'); result.truncated = true; break;
      }
      cursors.add(last); aftereventid = last;
      if (page === 99) { warnings.add('PAGE_LIMIT_REACHED'); result.truncated = true; }
    }
    result.warnings = [...warnings];
    return result;
    },result=>result.warnings.length===0);
  }
  async listCourses(includeCourseDates=false,refresh=false):Promise<{courses:Course[];warnings:string[];cachedAt?:string}> {
    return this.requests.tool('list_courses',()=>this.fresh.run(refresh?'force':this.fresh.getStore(),async()=>{
      const load=()=>this.loadCourses(includeCourseDates,refresh),account=this.account(),disk=this.disk;
      if(!includeCourseDates||!disk||!account||this.settings?.get('cacheTtlSeconds')===0)return load();
      const {value,cachedAt}=await disk.get(account,'courses',{freshMs:5*60000,maxAgeMs:5*60000,refresh:!!this.fresh.getStore()},
        async()=>{const listed=await load();if(listed.courses.length)void disk.cleanup(account,new Set(listed.courses.map(course=>course.id)));return listed;},
        value=>value.warnings.length===0,()=>this.account()===account);
      if(this.account()!==account)throw new LearnUsError('AUTH_REQUIRED');
      return {...value,...(cachedAt?{cachedAt}:{})};
    }));
  }
  private async loadCourses(includeCourseDates:boolean,refresh:boolean) {
    await this.auth.ensureAuthenticated();
    if(!includeCourseDates)return this.generalCache.get('courses',30000,refresh,
      async()=>parseDashboard(await this.html('/',true)),result=>result.warnings.length===0);
    const dashboard=await this.semesterDashboard(refresh);
    const warnings=new Set(dashboard.warnings);
    const courses=await Promise.all(dashboard.courses.map(async course=>{
      if(!semesterApplies(course.id,course.name))return course;
      // On a cold lookup even a selected filter can be overridden by the course's own field.
      const context=await this.courseContext(String(course.id),refresh,course).catch(optionalData);
      const semester=context?context.semester:currentSemester(course.semester,Date.now());
      if(context?.warnings.includes('SEMESTER_UNCONFIRMED')||(!context&&!semester))warnings.add('SEMESTER_UNCONFIRMED');
      return {...course,semester};
    }));
    return {courses,warnings:[...warnings]};
  }
  private quizView(quizId:number,refresh=false,onLoad?:(result:QuizView)=>void) {
    return this.generalCache.get(`quiz-view:${quizId}`,25000,refresh,async()=>{
      const html=await this.dataRequest('page','GET',ORIGIN+'/mod/quiz/view.php?id='+quizId,undefined,
        async()=>this.coursemos.getQuizView(await this.auth.session.getDataContext(),String(quizId)),true,true);
      const result=parseQuizView(html);
      onLoad?.(result);
      return result;
    });
  }
  async getCourse(id: number, includeQuizDetails=true) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new LearnUsError('PARSE_ERROR');
    await this.auth.ensureAuthenticated();
    const snapshot=await this.generalCache.get(`course:${id}`,30000,false,async()=>parseCourse(await this.courseHtml(String(id),true)));
    const now=Date.now(),course={...snapshot,activities:snapshot.activities.map(a=>a.availableFrom||a.type==='quiz'?{...a,state:activityState(a,now)}:a)};
    if(!includeQuizDetails)return course;
    const quizzes=course.activities.filter(a=>a.type==='quiz'&&a.id&&a.completionState!=='complete'&&
      (a.availableFromSource==='section_vod'||!a.availableFrom||a.state==='unknown'));
    const details=new Map<number,QuizView>();
    for(let offset=0;offset<quizzes.length;offset+=3){
      await Promise.all(quizzes.slice(offset,offset+3).map(async quiz=>{
        const quizId=quiz.id!;
        try{
          const detail=await this.quizView(quizId,false,result=>{
            if(quiz.state==='unknown'&&result.completionReason&&(!result.availableFrom||Date.parse(result.availableFrom)<=now)){
              process.stderr.write('QUIZ_COMPLETION_UNRESOLVED '+JSON.stringify({cmid:quizId,reason:result.completionReason})+'\n');
            }
          });
          details.set(quizId,detail);
        }catch(error){
          rethrowAuthError(error);
          const reason='QUIZ_VIEW_UNAVAILABLE';
          details.set(quizId,{completionReason:reason});
          if(quiz.state==='unknown')process.stderr.write('QUIZ_COMPLETION_UNRESOLVED '+JSON.stringify({cmid:quizId,reason,error:safeCode(error)})+'\n');
        }
      }));
    }
    if(!details.size)return course;
    return {...course,activities:course.activities.map(a=>{
      const detail=a.id?details.get(a.id):undefined;
      if(!detail)return a;
      const attemptState=a.completionState==='complete'&&detail.completionState==='incomplete'?undefined:detail.completionState;
      const completionState=attemptState??a.completionState,availableUntil=detail.availableUntil??a.availableUntil;
      const inferred=a.availableFromSource==='section_vod';
      const conflictingClose=inferred&&a.availableFrom&&availableUntil&&Date.parse(a.availableFrom)>=Date.parse(availableUntil);
      const keepCourseOpening=!inferred||(!conflictingClose&&completionState!=='complete');
      const activity:Activity={...a,availableUntil,completionState,lateUntil:detail.lateUntil??a.lateUntil,
        availableFrom:detail.availableFrom??(keepCourseOpening?a.availableFrom:undefined),
        availableFromSource:detail.availableFrom?'quiz_view':keepCourseOpening?a.availableFromSource:undefined,
        availableFromConfidence:detail.availableFrom?'high':keepCourseOpening?a.availableFromConfidence:undefined,
        ...(attemptState?{completionBasis:'quiz_attempt'}:{})};
      const state=activityState(activity,now);
      const availabilityReason=state==='scheduled_unknown_open'?
        (conflictingClose?'SECTION_VOD_OPEN_TIMES_CONFLICT':a.availabilityReason??
          (detail.completionReason==='QUIZ_VIEW_UNAVAILABLE'?'QUIZ_VIEW_UNAVAILABLE':'QUIZ_OPEN_TIME_NOT_FOUND')):undefined;
      return {...activity,state,availabilityReason,completionReason:state==='unknown'?detail.completionReason:undefined};
    })};
  }
  async listActivities(courseId: number, includeQuizDetails=true) {
    const {activities,name}=await this.getCourse(courseId,includeQuizDetails),courseName=shortCourseName(name);
    return {activities,...(courseName?{courseName}:{})};
  }
  async getAssignment(cmid: number,refresh=false) {
    if (!Number.isSafeInteger(cmid) || cmid <= 0) throw new LearnUsError('PARSE_ERROR');
    await this.auth.ensureAuthenticated();
    const path = `/mod/assign/view.php?id=${cmid}`;
    return this.generalCache.get(`assignment:${cmid}`,25000,refresh,async()=>{const html=await this.html(path,true);
      return {cmid, url:ORIGIN + path, ...parseAssignment(html),attachments:this.registerAttachments(html,'assignment',String(cmid))};
    },result=>result.warnings.length===0);
  }
  private async assignmentIndex(courseId:number):Promise<AssignmentIndex|undefined> {
    return this.requests.stage('assignment index',async()=>{
      try{
        const {index,headers,reason}=parseAssignmentIndex(await this.html('/mod/assign/index.php?id='+courseId));
        this.requests.recordAssignmentIndexHeaders(headers);
        if(reason)this.requests.count('assignment index fallback: '+reason);
        if(index)this.requests.count('assignment index parsed');
        return index;
      }catch(error){
        rethrowAuthError(error);
        this.requests.count('assignment index fallback: request failed');
      }
    });
  }
  private async assignmentOverview(cmid:number,courseId:number,index?:AssignmentIndex) {
    const disk=this.disk,account=this.account(),revision=this.mutation;
    const row=index?.rows.get(cmid),key='assignment-summary:'+cmid;
    const enabled=!!(disk&&account&&row&&index?.completeSummary&&this.settings?.get('cacheTtlSeconds')!==0);
    const previous=enabled&&this.fresh.getStore()!=='force'&&index&&row?await disk.peek<Assignment>(account,key):undefined;
    if(previous&&index&&row&&sameAssignmentIndexRow(index,row,previous)){
      this.requests.count('assignment index unchanged');
      return previous;
    }
    const changed=!!(previous&&index&&row);
    if(changed)this.requests.count('assignment index changed detail');
    else if(index)this.requests.count('assignment index fallback detail');
    const item=changed?await this.getAssignment(cmid,true):await this.getAssignment(cmid);
    if(enabled){
      const {title,dueDate,dueDateSource,dueDateConfidence,submissionStatus,gradingStatus,grade,lastModified,timeRemaining,warnings}=item;
      const current=()=>this.account()===account&&revision===this.mutation;
      await disk.get<Assignment>(account,key,{freshMs:120000,maxAgeMs:3*60000,refresh:true,courseId},
        async()=>({cmid,url:item.url,title,dueDate,dueDateSource,dueDateConfidence,submissionStatus,gradingStatus,grade,lastModified,
          timeRemaining,warnings,attachments:[],extraFields:[]}),value=>value.warnings.length===0,current);
    }
    return item;
  }
  async listAnnouncements(input: {courseId?:string;limit?:number} = {}, window?:{start:number;end:number}): Promise<AnnouncementListResult> {
    const parsed = announcementListInput.safeParse(input);
    if (!parsed.success) throw new LearnUsError('PARSE_ERROR');
    await this.auth.ensureAuthenticated();
    return this.generalCache.get(`announcements:${JSON.stringify([parsed.data,window])}`,20000,false,async()=>{
    const {courseId,limit} = parsed.data;
    const dashboard = courseId ? undefined : await this.listCourses();
    const courses = courseId ? [{id:Number(courseId)}] : dashboard!.courses;
    const items = new Map<string,AnnouncementSummary>(), warnings = new Set<string>();
    const inWindow=(item:AnnouncementSummary)=>{
      if(!window)return true;
      const time=announcementTime(item.createdAt);
      return time===undefined||(time<=window.end&&time+(item.createdAtPrecision==='day'?86399999:0)>=window.start);
    };
    if (!courseId && dashboard?.warnings.length) warnings.add('ANNOUNCEMENT_STRUCTURE_UNRECOGNIZED');
    const boardSources=new Map<string,{moduleId:string;courseId:string}>();
    let courseCount=0,announcementWidgetCount=0,emptyCourseCount=0,requests=0,boardRequestCount=0,emptyBoards=0,parserMismatchCount=0;
    for (const course of courses) {
      if (requests >= 50) { warnings.add('ANNOUNCEMENT_SCAN_LIMIT_REACHED'); break; }
      requests++;
      let courseHtml: string;
      try {
        courseHtml = await this.courseHtml(String(course.id),true);
      } catch (error) {
        if (error instanceof LearnUsError && error.code==='ENDPOINT_UNAVAILABLE') { warnings.add('ENDPOINT_UNAVAILABLE'); continue; }
        throw error;
      }
      courseCount++;
      const inline=parseInlineAnnouncements(courseHtml,String(course.id));
      announcementWidgetCount+=inline.widgetCount;
      parserMismatchCount+=inline.parserMismatchCount;
      if(!inline.items.length&&!inline.parserMismatchCount)emptyCourseCount++;
      for(const item of inline.items)items.set(announcementIdentity(item.moduleId,item.id)!,item);
      for(const moduleId of inline.moduleIds)boardSources.set(`${course.id}:${moduleId}`,{moduleId,courseId:String(course.id)});
      if(!inline.moduleIds.length)for(const activity of parseCourse(courseHtml).activities){
        if(activity.type==='ubboard'&&activity.id&&isAnnouncementBoard(activity.name??'')){
          const moduleId=String(activity.id);
          boardSources.set(`${course.id}:${moduleId}`,{moduleId,courseId:String(course.id)});
        }
      }
    }
    const inlineCount=[...items.values()].filter(inWindow).length;
    if(inlineCount<limit||(window&&inlineCount===limit))for(const {moduleId,courseId:sourceCourseId} of boardSources.values()) {
        let page = 0;
        for (;;) {
          if (requests >= 50) { warnings.add('ANNOUNCEMENT_SCAN_LIMIT_REACHED'); break; }
          requests++;
          try {
            boardRequestCount++;
            const html = await this.boardHtml(moduleId,page);
            const result = parseAnnouncements(html,moduleId,sourceCourseId,page);
            if (result.warnings.includes('NO_ANNOUNCEMENTS_FOUND')) emptyBoards++;
            if(result.warnings.includes('ANNOUNCEMENT_STRUCTURE_UNRECOGNIZED'))parserMismatchCount++;
            if(result.warnings.includes('ANNOUNCEMENT_FIELDS_MISSING'))parserMismatchCount++;
            for (const item of result.items) {
              const key=announcementIdentity(moduleId,item.id)!,previous=items.get(key);
              if(previous?.createdAt&&(!item.createdAt||previous.createdAtPrecision==='time'&&item.createdAtPrecision==='day')){
                item.createdAt=previous.createdAt;item.createdAtPrecision=previous.createdAtPrecision;
              }
              items.set(key,item);
            }
            if (result.nextPage === undefined) break;
            page = result.nextPage;
          } catch (error) {
            if (error instanceof LearnUsError && error.code==='ENDPOINT_UNAVAILABLE') { warnings.add('ENDPOINT_UNAVAILABLE'); break; }
            throw error;
          }
        }
    }
    const all = [...items.values()];
    if (!all.length) {
      if(parserMismatchCount)warnings.add('ANNOUNCEMENT_STRUCTURE_UNRECOGNIZED');
      else if(announcementWidgetCount||emptyBoards)warnings.add('NO_ANNOUNCEMENTS_FOUND');
      else if(courseCount&&!boardSources.size)warnings.add('NO_ANNOUNCEMENT_BOARDS');
    } else if(parserMismatchCount) {
      warnings.add('ANNOUNCEMENT_FIELDS_MISSING');
    }
    if(window)for(const item of all.filter(inWindow)){
      if((item.createdAt&&!(courseId&&item.createdAtPrecision==='day'))||!item.moduleId)continue;
      if(requests>=50){warnings.add('ANNOUNCEMENT_TIME_UNAVAILABLE');break;}
      requests++;
      try {
        const detail=parseAnnouncement(await this.articleHtml(item.moduleId,item.id,true),item.moduleId,item.id).item;
        if(detail?.createdAt&&(!item.createdAt||detail.createdAtPrecision==='time')){
          item.createdAt=detail.createdAt;item.createdAtPrecision=detail.createdAtPrecision;
        }
        else warnings.add('ANNOUNCEMENT_TIME_UNAVAILABLE');
      }catch(error){
        rethrowAuthError(error);
        if(!(error instanceof LearnUsError))throw error;
        warnings.add('ANNOUNCEMENT_TIME_UNAVAILABLE');
      }
    }
    if (all.some(item=>announcementTime(item.createdAt) === undefined)) warnings.add('ANNOUNCEMENT_DATES_MISSING');
    const filtered=all.filter(inWindow).sort((a,b)=>{
      const left = announcementTime(a.createdAt), right = announcementTime(b.createdAt);
      return left === undefined ? right === undefined ? 0 : 1 : right === undefined ? -1 : right-left;
    });
    return {items:filtered.slice(0,limit),warnings:[...warnings],...(window?{truncated:filtered.length>limit}:{}),
      diagnostics:{courseCount,announcementWidgetCount,emptyCourseCount,boardCount:boardSources.size,boardRequestCount,announcementCount:all.length,parserMismatchCount}};
    },result=>result.warnings.length===0);
  }
  private articleHtml(moduleId:string,articleId:string,authenticated=false):Promise<string> {
    return this.dataRequest('announcement','GET',`${ORIGIN}/mod/ubboard/article.php?id=${moduleId}&bwid=${articleId}`,undefined,async()=>this.coursemos.getArticle(await this.auth.session.getDataContext(),moduleId,articleId),true,authenticated);
  }
  async getAnnouncement(moduleId: string, articleId: string) {
    if (!learnusId.safeParse(moduleId).success || !learnusId.safeParse(articleId).success) throw new LearnUsError('PARSE_ERROR');
    const html = await this.articleHtml(moduleId,articleId);
    const result=parseAnnouncement(html,moduleId,articleId);
    return {...result,item:result.item?{...result.item,attachments:this.registerAttachments(html,'announcement',articleId)}:undefined};
  }
  async listNotifications(input: {limit?:number} = {}) {
    const parsed = notificationListInput.safeParse(input);
    if (!parsed.success) throw new LearnUsError('PARSE_ERROR');
    await this.auth.ensureAuthenticated();
    return this.generalCache.get(`notifications:${parsed.data.limit}`,7000,false,async()=>{
      const html = await this.dataRequest('notification','POST',`${ORIGIN}/theme/coursemosv2/action.php`,{type:'userInfoNotifications'},async()=>this.coursemos.getNotificationHtml(await this.auth.session.getDataContext(),this.auth.session.sesskey),true,true);
      const result = parseNotifications(html);
      return {...result,items:result.items.slice(0,parsed.data.limit)};
    },result=>result.warnings.length===0);
  }
  async getWeeklyTasks(input:WeeklyTasksInput={}):Promise<LearnUsOverview> {
    const parsed=weeklyTasksInput.safeParse(input);
    if(!parsed.success)throw new LearnUsError('PARSE_ERROR');
    const {courseId,includeCompleted,...range}=parsed.data;
    return this.getOverview({...range,...(courseId?{courseId:Number(courseId)}:{}),includeLearning:true},true,includeCompleted);
  }
  async getOverview(input:OverviewInput={},weekly=false,includeCompleted=true):Promise<LearnUsOverview> {
    const refresh=input.refresh===true;
    return this.requests.tool(weekly?'get_weekly_tasks':'get_overview',async()=>{
      const load=(revalidate=false)=>this.overviewPages.run({courses:new Map(),boards:new Map()},()=>
        this.fresh.run(revalidate?'revalidate':refresh?'force':undefined,()=>this.loadOverview(input,weekly,includeCompleted)));
      const account=this.account();
      if(!weekly||!account||!this.disk||this.settings?.get('cacheTtlSeconds')===0)return load();
      const {refresh:ignored,...filters}=input;
      void ignored;
      const key='weekly:'+seoulTimestamp(Date.now()).slice(0,10)+':'+JSON.stringify([filters,includeCompleted,process.env.LEARNUS_COURSE_CONTEXT_OVERRIDES??'']);
      const result=await this.disk.get(account,key,{freshMs:2*60000,maxAgeMs:5*60000,refresh,revalidateOnFirstRead:true},async background=>
        background?this.requests.tool('cache_revalidation',()=>load(true),true):load(),
        value=>!value.warnings.some(warning=>/UNAVAILABLE|_PARTIAL|STRUCTURE_UNRECOGNIZED/.test(warning)),()=>this.account()===account);
      if(this.account()!==account)throw new LearnUsError('AUTH_REQUIRED');
      if(result.cachedAt)this.requests.cacheHit('weekly');
      return {...result.value,...(result.cachedAt?{cachedAt:result.cachedAt,...(result.stale?{stale:true}:{})}:{})};
    });
  }
  private async loadOverview(input:OverviewInput,weekly:boolean,includeCompleted:boolean):Promise<LearnUsOverview> {
    const parsed=overviewInput.safeParse(input);
    if(!parsed.success)throw new LearnUsError('PARSE_ERROR');
    const options=parsed.data,day=86400000,koreaNow=new Date(Date.now()+9*3600000),monday=new Date(koreaNow.getTime()-((koreaNow.getUTCDay()+6)%7)*day);
    const date=(value:Date)=>value.toISOString().slice(0,10),shift=(value:string,days:number)=>value.length===10?date(new Date(Date.parse(value)+days*day)):new Date(Date.parse(value)+days*day).toISOString();
    const defaultWeeklyRange=weekly&&!options.from&&!options.to;
    const firstDay=defaultWeeklyRange?koreaNow:monday;
    const from=options.from??(options.to?shift(options.to,-6):date(firstDay));
    const days=this.settings?.get('defaultLookupDays')??defaultSettings.defaultLookupDays;
    const to=options.to??(options.from?shift(options.from,6):shift(date(firstDay),defaultWeeklyRange?days:6));
    const start=calendarBoundary(from,false),end=calendarBoundary(to,true);
    const overdueAssignmentStart=defaultWeeklyRange?calendarBoundary(date(monday),false):start;
    if(start>end)throw new LearnUsError('INVALID_DATE_RANGE');
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0)throw new LearnUsError('PARSE_ERROR');
    const warnings=new Set<string>(),result:LearnUsOverview={range:{from,to},warnings:[],truncated:false},limit=options.maxItemsPerSection;
    const truncations=new Map<OverviewSection,OverviewTruncation>(),dateWarnings:AssignmentDateWarning[]=[];
    const take=<T>(section:OverviewSection,items:T[],sectionLimit=limit)=>{
      if(items.length>sectionLimit)truncations.set(section,{section,limit:sectionLimit,returned:sectionLimit,omitted:items.length-sectionLimit});
      return items.slice(0,sectionLimit);
    };
    const markSourceLimit=(section:OverviewSection,returned:number)=>truncations.set(section,{section,limit,returned});
    const takeAssignments=(section:'assignments'|'undatedAssignments',items:AssignmentSummary[])=>take(section,items,weekly?
      Math.max(limit,items.filter(item=>item.classification==='actionable').length):limit);
    const warnDate=({cmid,courseId}:Pick<AssignmentSummary,'cmid'|'courseId'>,reason:AssignmentDateWarning['reason'])=>{
      const code='ASSIGNMENT_DATE_UNRECOGNIZED';
      warnings.add(code);
      dateWarnings.push({code,cmid,courseId,reason});
    };
    const neededCourses=options.includeCourses||options.includeAssignments||options.includeLearning;
    const unavailable=(warning:string)=>(error:unknown)=>{rethrowAuthError(error);warnings.add(warning);return undefined;};
    const coursesTask=neededCourses?(options.courseId?Promise.resolve<{courses:Course[];warnings:string[]}>({
      courses:[{id:options.courseId,url:`${ORIGIN}/course/view.php?id=${options.courseId}`}],warnings:[],
    }):this.listCourses()).catch(unavailable('COURSES_UNAVAILABLE')):Promise.resolve(undefined);
    const upcomingTask=options.includeUpcoming?this.upcoming({from,to,limit,...(options.courseId?{courseId:options.courseId}:{})}).catch(unavailable('UPCOMING_UNAVAILABLE')):Promise.resolve(undefined);
    const announcementsTask=options.includeAnnouncements?this.requests.stage('announcements',()=>this.listAnnouncements({limit,...(options.courseId?{courseId:String(options.courseId)}:{})},{start:start*1000,end:end*1000})).catch(unavailable('ANNOUNCEMENTS_UNAVAILABLE')):Promise.resolve(undefined);
    const notificationsTask=options.includeNotifications?this.listNotifications({limit}).catch(unavailable('NOTIFICATIONS_UNAVAILABLE')):Promise.resolve(undefined);
    const assignmentModules=new Map<string,number|null>();
    const courseNames=new Map<number,string>();
    const activitiesTask=options.includeAssignments||options.includeLearning?coursesTask.then(async listed=>{
      if(!listed)return;
      for(const course of listed.courses){
        const name=shortCourseName(course.name);
        if(name)courseNames.set(course.id,name);
      }
      return this.requests.stage('course activities',()=>settledData(listed.courses.map(async course=>{
        const {activities,courseName}=await this.listActivities(course.id,options.includeLearning);
        if(courseName)courseNames.set(course.id,courseName);
        return {courseId:course.id,activities};
      })));
    }):Promise.resolve(undefined);
    const assignmentsTask=options.includeAssignments?Promise.all([coursesTask,activitiesTask]).then(async ([listed,activities])=>{
      if(!listed||!activities){warnings.add('ASSIGNMENTS_UNAVAILABLE');return;}
      for(const warning of listed.warnings)warnings.add(warning);
      result.resources=[];
      for(const entry of activities)if(entry.status==='fulfilled')for(const activity of entry.value.activities)if(activity.id&&['ubfile','resource','folder'].includes(activity.module??'')&&(includeCompleted||activity.completionState!=='complete'))result.resources.push({cmid:activity.id,courseId:entry.value.courseId,completionState:activity.completionState,classification:activity.completionState==='complete'?'completed':activity.completionState==='incomplete'?'actionable':activity.completionState==='unknown'?'unknown':'informational'});
      result.resources=take('resources',result.resources);
      const refs=new Map<string,{cmid:number;courseId:number;completionState:AssignmentSummary['completionState'];title?:string}>(),failedCourses=activities.filter(value=>value.status==='rejected').length;
      for(const value of activities)if(value.status==='fulfilled')for(const activity of value.value.activities){
        const identity=assignmentIdentity(activity.id),courseId=value.value.courseId;
        if(activity.type!=='assign'||!activity.id||!identity||refs.has(identity))continue;
        refs.set(identity,{cmid:activity.id,courseId,completionState:activity.completionState,title:activity.name});
        if(activity.instanceId){const key=`${courseId}:${activity.instanceId}`;assignmentModules.set(key,assignmentModules.has(key)?null:activity.id);}
      }
      const values=[...refs.values()];
      const counts=new Map<number,number>();
      for(const ref of values)counts.set(ref.courseId,(counts.get(ref.courseId)??0)+1);
      const indexes=new Map<number,Promise<AssignmentIndex|undefined>>();
      if(weekly&&this.options.assignmentIndex&&this.disk&&this.account()&&this.settings?.get('cacheTtlSeconds')!==0)
        for(const [courseId,count] of counts)if(count>=3)indexes.set(courseId,this.assignmentIndex(courseId));
      const upcoming=await upcomingTask;
      const inRange=new Set((upcoming?.events??[]).flatMap(event=>event.module==='assign'&&event.cmid?[event.cmid]:[]));
      const details=await this.requests.stage('assignment details',()=>settledData(values.map(async ref=>{
        const index=await indexes.get(ref.courseId);
        const load=()=>weekly&&indexes.has(ref.courseId)?this.assignmentOverview(ref.cmid,ref.courseId,index):this.getAssignment(ref.cmid);
        return inRange.has(ref.cmid)?this.requests.prioritize(load):load();
      })));
      const items:AssignmentSummary[]=[],undated:AssignmentSummary[]=[];
      for(const [index,value] of details.entries()){
        const ref=values[index];
        if(value.status==='rejected'){
          if(ref.completionState==='incomplete'){
            undated.push({cmid:ref.cmid,courseId:ref.courseId,courseName:courseNames.get(ref.courseId),
              title:ref.title,completionState:'incomplete',classification:'unknown',url:ORIGIN+'/mod/assign/view.php?id='+ref.cmid});
            warnDate(ref,'detail_unavailable');
          }
          continue;
        }
        const item=value.value,due=dateTimestamp(item.dueDate);
        for(const warning of item.warnings)warnings.add(warning);
        const classification=assignmentClassification(item);
        if(!includeCompleted&&classification==='completed')continue;
        const firstDue=classification==='actionable'?overdueAssignmentStart:start;
        const outsideRange=due!==undefined&&(due<firstDue*1000||due>end*1000);
        const unconfirmedOutsideRange=outsideRange&&ref.completionState==='incomplete'&&item.dueDateSource==='description'&&item.dueDateConfidence==='low';
        if(outsideRange&&!unconfirmedOutsideRange)continue;
        const noConfirmedDate=due===undefined||unconfirmedOutsideRange;
        if(noConfirmedDate&&classification!=='completed')warnDate(ref,due===undefined?'missing_due_date':'unconfirmed_due_date');
        const summary={classification,cmid:item.cmid,courseId:ref.courseId,courseName:courseNames.get(ref.courseId),url:item.url,title:item.title??ref.title,dueDate:item.dueDate,
          dueDateSource:item.dueDateSource,dueDateConfidence:item.dueDateConfidence,completionState:ref.completionState,submissionStatus:item.submissionStatus,
          gradingStatus:item.gradingStatus,grade:item.grade,lastModified:item.lastModified,timeRemaining:item.timeRemaining};
        if(noConfirmedDate&&classification!=='completed'&&(classification==='actionable'||ref.completionState==='incomplete'))undated.push(summary);
        else items.push(summary);
      }
      const failedDetails=details.filter(value=>value.status==='rejected').length;
      if((failedCourses||failedDetails)&&(items.length||undated.length||failedCourses<activities.length||failedDetails<details.length))warnings.add('ASSIGNMENTS_PARTIAL');
      else if((failedCourses||failedDetails)&&!items.length)warnings.add('ASSIGNMENTS_UNAVAILABLE');
      const priority=(item:AssignmentSummary)=>item.classification==='actionable'?0:item.classification==='completed'?2:1;
      items.sort((a,b)=>priority(a)-priority(b)||(dateTimestamp(a.dueDate)??Infinity)-(dateTimestamp(b.dueDate)??Infinity)||a.cmid-b.cmid);
      undated.sort((a,b)=>priority(a)-priority(b)||a.cmid-b.cmid);
      if(undated.length)result.undatedAssignments=takeAssignments('undatedAssignments',undated);
      return takeAssignments('assignments',items);
    }):Promise.resolve(undefined);
    const attendanceTask=options.includeLearning?Promise.all([coursesTask,upcomingTask]).then(([listed,calendar])=>{
      const ids=options.courseId?[options.courseId]:(listed?.courses??[]).map(course=>course.id);
      for(const id of ids)this.requests.recordAttendanceCourse(String(id));
      return this.requests.stage('attendance reports',async()=>({ids,reports:await settledData(
        ids.map(id=>this.getVideoAttendance({courseId:String(id)},calendar?.events??[])))}));
    }):Promise.resolve(undefined);
    const [courses,upcoming,announcements,notifications,assignments,activities,attendance]=await Promise.all(
      [coursesTask,upcomingTask,announcementsTask,notificationsTask,assignmentsTask,activitiesTask,attendanceTask]);
    if(options.includeCourses&&courses){result.courses=take('courses',dedupeBy(courses.courses,course=>courseIdentity(course.id)));for(const warning of courses.warnings)warnings.add(warning);}
    if(options.includeUpcoming&&upcoming){
      result.upcoming=take('upcoming',dedupeBy(upcoming.events,event=>calendarEventIdentity(event.id)).sort((a,b)=>a.timesort-b.timesort)).map(event=>{
        const cmid=event.cmid??(event.module==='assign'&&event.courseId&&event.instanceId?assignmentModules.get(`${event.courseId}:${event.instanceId}`):undefined);
        return cmid?{...event,cmid}:event;
      });
      if(upcoming.truncated&&upcoming.events.length>=limit&&!upcoming.warnings.some(w=>w==='PAGINATION_STALLED'||w==='PAGE_LIMIT_REACHED'))markSourceLimit('upcoming',result.upcoming.length);
      for(const warning of upcoming.warnings)warnings.add(warning);
    }
    if(options.includeAssignments&&assignments)result.assignments=assignments;
    if(options.includeAnnouncements&&announcements){
      result.announcements=take('announcements',dedupeBy(announcements.items,item=>announcementIdentity(item.moduleId,item.id)).filter(item=>{
        const time=announcementTime(item.createdAt);
        return time===undefined||(time<=end*1000&&time+(item.createdAtPrecision==='day'?86399999:0)>=start*1000);
      }).sort((a,b)=>(announcementTime(b.createdAt)??-Infinity)-(announcementTime(a.createdAt)??-Infinity)));
      if(announcements.truncated)markSourceLimit('announcements',result.announcements.length);
      for(const warning of announcements.warnings)warnings.add(warning);
    }
    if(options.includeNotifications&&notifications){result.notifications=take('notifications',dedupeBy(notifications.items,item=>notificationIdentity(item)).filter(item=>{const time=announcementTime(item.createdAt);return time===undefined||(time>=start*1000&&time<=end*1000);}).sort((a,b)=>(announcementTime(b.createdAt)??-Infinity)-(announcementTime(a.createdAt)??-Infinity))).map(item=>({...item,text:item.text&&[...item.text].length>200?[...item.text].slice(0,197).join('')+'...':item.text}));for(const warning of notifications.warnings)warnings.add(warning);}
    if(attendance){result.learning={actionable:[],...(includeCompleted?{completed:[]}:{}),unknown:[]};const {ids,reports}=attendance;if(!courses&&!options.courseId)warnings.add('LEARNING_UNAVAILABLE');
      const scheduled:NonNullable<LearnUsOverview['scheduledActivities']>=[];
      for(const entry of activities??[])if(entry.status==='fulfilled')for(const quiz of entry.value.activities){
        if(quiz.type==='quiz'&&quiz.id&&quiz.state==='not_yet_available')scheduled.push({type:'quiz',cmid:quiz.id,courseId:entry.value.courseId,
          courseName:courseNames.get(entry.value.courseId),title:quiz.name,url:quiz.url,state:'not_yet_available',availableFrom:quiz.availableFrom,availableUntil:quiz.availableUntil,lateUntil:quiz.lateUntil,
          availableFromSource:quiz.availableFromSource,availableFromConfidence:quiz.availableFromConfidence});
      }
      {
        for(const [index,report] of reports.entries()){
          if(report.status==='rejected'){warnings.add('LEARNING_UNAVAILABLE');continue;}
          if(report.value.courseName)courseNames.set(ids[index],report.value.courseName);
          for(const item of report.value.items){
            const courseName=item.courseName??courseNames.get(Number(item.courseId));
            const video=courseName?{...item,courseName}:item;
            if(video.state==='not_yet_available'){
              if(video.attendanceTarget!=='no')scheduled.push({type:'vod',cmid:Number(video.videoId),courseId:Number(video.courseId),
                courseName,title:video.title,url:video.url,state:'not_yet_available',availableFrom:video.availableFrom,availableUntil:video.availableUntil,lateUntil:video.lateUntil});
            }else if(video.state==='completed')result.learning.completed?.push(video);
            else if(requiredVideo(video))result.learning.actionable.push(video);
            else if(video.attendanceTarget!=='no')result.learning.unknown.push(video);
          }
        }
      }
      for(const item of scheduled)item.courseName??=courseNames.get(item.courseId);
      if(scheduled.length)result.scheduledActivities=take('scheduledActivities',scheduled.sort((a,b)=>(dateTimestamp(a.availableFrom)??Infinity)-(dateTimestamp(b.availableFrom)??Infinity)||a.cmid-b.cmid));
      for(const key of ['actionable','unknown'] as const)result.learning[key]=take(`learning.${key}`,result.learning[key]);
      if(result.learning.completed)result.learning.completed=take('learning.completed',result.learning.completed);
    }
    result.truncated=truncations.size>0;
    if(result.truncated)result.truncatedSections=[...truncations.values()];
    if(dateWarnings.length)result.warningDetails=dateWarnings;
    result.sectionSemantics={announcements:'informational',notifications:'informational',upcoming:'schedule_not_completion'};
    result.warnings=[...warnings];return result;
  }
}
