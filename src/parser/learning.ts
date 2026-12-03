import { load } from 'cheerio';
import { cleanText, localUrl, ORIGIN } from './dashboard.js';
import { contentText } from './content.js';
import type { ActivityAvailability, CompletionReport, CourseContextIndex, CourseOverride, LearningDeadline, TimetableEvidence, VideoEvidence, VideoLearningStatus } from '../models/Learning.js';
import type { AcademicSemester } from '../models/Course.js';
import { activityIdentity, normalizeDate, shortCourseName } from '../normalize.js';
import { parseActivityCompletion } from './completion.js';
import type { CalendarEvent } from '../models/CalendarEvent.js';
import { coursePageSemesterEvidence, periodDates, resolveSemester, semesterApplies, type SemesterEvidence } from './semester.js';

const datePattern = /(?:20\d{2})[년./-]\s*\d{1,2}[월./-]\s*\d{1,2}일?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?/g;
const dateRange = new RegExp('('+datePattern.source+')\\s*[-~〜～–]\\s*('+datePattern.source+')');
const latePeriod=/\s*[\[(]?\s*(?:지각(?:\s*(?:기간|마감|기한))?|late(?:\s*(?:period|deadline))?)\s*[:：]\s*([^\])\n]+)[\])]?/i;
export const courseSectionSelector='li.section,.section[data-sectionid],.course-section';
export const attendanceModule=/^(?:attendance|ubattendance|ubcompletion|attendancebook)$/;
export function activityAvailability(value:string):ActivityAvailability {
  const range=value.replace(latePeriod,'').match(dateRange);
  const late=value.match(latePeriod)?.[1].match(datePattern)?.at(-1);
  return {availableFrom:range?normalizeDate(range[1]):undefined,availableUntil:range?normalizeDate(range[2],true):undefined,
    lateUntil:late?normalizeDate(late,true):undefined};
}
export function videoLabel(value:string,metadata='') {
  const inline=activityAvailability(value),separate=activityAvailability(metadata);
  const range={availableFrom:inline.availableFrom??separate.availableFrom,availableUntil:inline.availableUntil??separate.availableUntil,
    lateUntil:inline.lateUntil??separate.lateUntil};
  const withoutRange=cleanText(value.replace(latePeriod,'').replace(dateRange,''));
  const duration=withoutRange.match(/(?:^|[\s[(])(?:재생\s*시간\s*[:：]?\s*)?(\d{1,3}:\d{2}(?::\d{2})?)\s*[)\]]?$/);
  return {
    title:cleanText(duration?withoutRange.slice(0,duration.index):withoutRange),
    ...range,systemAvailableFrom:range.availableFrom,systemAvailableUntil:range.availableUntil,
    contentLengthSeconds:duration?seconds(duration[1]):undefined,
  };
}
export function learningDate(text:string, end = false):string|undefined {
  return normalizeDate(text,end);
}
export function resolveDeadline(text:string, courseId:string, timetable:TimetableEvidence[]=[]):LearningDeadline {
  const result:LearningDeadline = {deadlinePrecision:'unknown',deadlineBasis:[],deadlineCandidates:[]};
  for (const line of text.split('\n').map(cleanText).filter(Boolean)) {
    const dates = line.match(datePattern) || [];
    if (/(?:이용|열람|시청|학습|재생)\s*기간|available|availability/i.test(line) && dates.length) {
      if (dates.length>1) result.systemAvailableFrom=learningDate(dates[0]!);
      result.systemAvailableUntil=learningDate(dates.at(-1)!,true);
    }
    if (/(?:이전|전)\s*까지|수업\s*(?:이전|전)|before\s+(?:the\s+)?(?:class|lab)/i.test(line)) {
      result.instructionalDueRule=line; result.deadlinePrecision='relative'; result.deadlineBasis=['INSTRUCTOR_RELATIVE_RULE'];
      const evidence=timetable.filter(e=>e.courseId===courseId && e.rule===line && e.confidence==='high' && Number.isFinite(Date.parse(e.startsAt)));
      if (evidence.length===1) { result.instructionalDueAt=evidence[0].startsAt; result.effectiveDueAt=evidence[0].startsAt; result.deadlineCandidates!.push({date:evidence[0].startsAt,source:'instructor'});result.deadlinePrecision='exact';result.deadlineBasis.push('MATCHED_TIMETABLE'); }
    }
    if (/(?:시청|수강|학습|완료)\s*(?:기한|마감)|출석\s*인정\s*기간|due\s*(?:date|by)|must.*by/i.test(line) && dates.length) {
      result.instructionalDueAt=learningDate(dates.at(-1)!,true);result.effectiveDueAt=result.instructionalDueAt;
      if(result.instructionalDueAt)result.deadlineCandidates!.push({date:result.instructionalDueAt,source:'instructor'});
      result.deadlinePrecision=/\d:\d{2}/.test(dates.at(-1)!)?'exact':'day';result.deadlineBasis=['EXPLICIT_INSTRUCTIONAL_DEADLINE'];
    }
  }
  if(result.effectiveDueAt)result.effectiveDueSource='instructor';
  if(new Set(result.deadlineCandidates!.map(c=>Date.parse(c.date))).size>1){result.effectiveDueAt=undefined;result.effectiveDueSource='unknown';}
  return result;
}
export function resolveApplicability(title:string, text:string, audience:string[]):Pick<VideoLearningStatus,'applicability'|'applicabilityConfidence'|'applicabilityBasis'> {
  void title; // Compatibility parameter; titles are never target evidence.
  const excluded=/(?:시청|수강).{0,12}(?:필요\s*없|않아도|안\s*해도)|need\s+not\s+(?:watch|view)|not\s+required/i;
  const engineering=audience.some(t=>/^(engineering|general|공학|일반)$/i.test(t));
  if (engineering && /일반|공학|engineering|general/i.test(text) && excluded.test(text))
    return {applicability:'not_applicable',applicabilityConfidence:'high',applicabilityBasis:['EXPLICIT_AUDIENCE_EXCLUSION','MATCHED_STUDENT_AUDIENCE']};
  if(excluded.test(text)&&!/UIC|일반|공학|engineering|general/i.test(text))return {applicability:'not_applicable',applicabilityConfidence:'high',applicabilityBasis:['EXPLICIT_ACTIVITY_EXCLUSION']};
  if (/선택\s*(?:시청|수강)|optional|참고용/i.test(text) && !/UIC/i.test(text)) return {applicability:'optional',applicabilityConfidence:'high',applicabilityBasis:['EXPLICIT_OPTIONAL_INSTRUCTION']};
  if (/(?:전원|모든\s*수강생|필수).{0,20}(?:시청|수강)|required\s+(?:viewing|video)|all\s+students\s+must/i.test(text) && !excluded.test(text))
    return {applicability:'required',applicabilityConfidence:'high',applicabilityBasis:['EXPLICIT_REQUIRED_INSTRUCTION']};
  return {applicability:'unknown',applicabilityConfidence:'low',applicabilityBasis:['AUDIENCE_REQUIREMENT_UNCONFIRMED']};
}
export function currentWeek(weeks:CourseContextIndex['weeks'], now=Date.now()):number|undefined {
  const dated=weeks.filter(w=>w.start&&Date.parse(w.start)<=now&&(!w.end||Date.parse(w.end)>=now)).sort((a,b)=>b.week-a.week)[0];
  const current=weeks.filter(w=>w.current);
  return dated?.week??(current.length===1?current[0].week:undefined);
}
export function requiredVideo(video:VideoLearningStatus):boolean {
  return video.attendanceTarget==='yes'&&video.completionState!=='not_tracked'&&!video.titleHints?.includes('optional')&&
    !['completed','upcoming','not_yet_available'].includes(video.state)&&!video.warnings.includes('VIDEO_DEADLINE_CONFLICT')&&(video.completionState==='incomplete'||['not_started','in_progress','overdue_unwatched','overdue_incomplete'].includes(video.state));
}
export function videoEvidence(title:string):VideoEvidence {
  const optional=/(?:^|[(\[（])\s*(?:optional|선택(?:\s*(?:시청|수강))?)\s*(?:$|[)\]）:：])|[\s_-](?:optional|선택)$|(?:^|\s)선택\s*(?:시청|수강)(?=$|\s)/i;
  return optional.test(title)?{titleHints:['optional']}:{};
}
export function applyCourseVideoAudience(videos:VideoLearningStatus[],courseName:string|undefined):void {
  if(!/폭력\s*예방\s*교육/.test(courseName??''))return;
  const staff=/교직원|교원용|직원용|faculty|faculties|staff|教[职職][员員工]/i;
  const student=/학생|학부생|대학원생|students?|[学學]生/i;
  const language=(v:VideoLearningStatus)=>{
    if(/영문|영어|English|(?:^|[^a-z0-9])(?:EN|ENG)(?=$|[^a-z0-9])/i.test(v.title))return 'en';
    if(/중문|중국어|Chinese|中文|(?:^|[^a-z0-9])(?:CN|CHN)(?=$|[^a-z0-9])/i.test(v.title))return 'cn';
    return 'ko';
  };
  const variants=videos.filter(v=>student.test(v.title)&&!staff.test(v.title));
  const unique=(items:VideoLearningStatus[])=>new Set(items.map(language)).size===items.length;
  const wholeCourseGroup=unique(variants);
  const completed=(v:VideoLearningStatus)=>v.state!=='not_yet_available'&&(v.state==='completed'||v.completionState==='complete'||
    v.officiallyRecognized===true||v.progressPercent===100||v.completionHint===true);
  for(const v of videos){
    const sameWeek=variants.filter(other=>other.week===v.week);
    const alternatives=student.test(v.title)&&wholeCourseGroup?variants:unique(sameWeek)?sameWeek:[];
    if(staff.test(v.title)){
      v.applicability='not_applicable';v.applicabilityBasis=['STAFF_AUDIENCE_LABEL'];
    }else if(student.test(v.title)&&completed(v)){
      v.applicability='required';v.applicabilityBasis=['STUDENT_AUDIENCE_LABEL'];v.state='completed';
    }else if((student.test(v.title)&&alternatives.some(other=>language(other)!==language(v)&&completed(other)))||
      (language(v)!=='ko'&&unique(sameWeek)&&sameWeek.some(local=>language(local)==='ko'))){
      v.applicability='optional';v.applicabilityBasis=['ALTERNATIVE_LANGUAGE_VARIANT'];
    }else if(student.test(v.title)&&v.applicability==='unknown'){
      v.applicability='required';v.applicabilityBasis=['STUDENT_AUDIENCE_LABEL'];
    }else continue;
    v.applicabilityConfidence='high';
    v.attendanceTarget=v.applicability==='required'?'yes':'no';
    if(v.attendanceTarget==='no')v.state='not_required';
  }
}
function sectionMonthDates(range:RegExpMatchArray,year:number) {
  const endYear=year+(Number(range[3])<Number(range[1])?1:0);
  return {start:learningDate(`${year}-${range[1]}-${range[2]}`),end:learningDate(`${endYear}-${range[3]}-${range[4]}`,true)};
}

export function parseCourseContextSnapshot(html:string,courseId:string,override:CourseOverride={}, now=Date.now()) {
  const $=load(html);$('script,style,nav,footer,#page-header,.block_navigation').remove();
  const root=$('.course-content'), name=cleanText($('.coursename').first().text()||$('h1').first().text())||undefined;
  const audience=override.audienceTags||[];
  const result:CourseContextIndex={courseId,courseName:name,courseCode:name?.match(/\b[A-Z]{3}\d{4}[.-]\d{2}(?:-\d{2})?\b/)?.[0],weeks:[],activities:[],videos:[],audienceContext:audience,fetchedAt:now,warnings:[]};
  const yearlessRanges=new Map<number,RegExpMatchArray>();
  const deadlines:{id:number;type:'assign'|'quiz';date?:string}[]=[];
  const attendanceDates:string[]=[];
  root.find(courseSectionSelector).each((_,e)=>{
    const s=$(e), heading=cleanText(s.find('.sectionname,.section-title,.section-name').first().text()), week=Number(heading.match(/(\d+)\s*주차|week\s*(\d+)/i)?.slice(1).find(Boolean));
    const range=heading.match(/(\d{1,2})월\s*(\d{1,2})일\s*[-~]\s*(\d{1,2})월\s*(\d{1,2})일/);
    if(!week||result.weeks.some(w=>w.week===week))return;
    const explicit=heading.match(dateRange),start=learningDate(s.attr('data-start-date')||explicit?.[1]||'');
    const end=learningDate(s.attr('data-end-date')||explicit?.[2]||'',true);
    const headingYear=heading.match(/(20\d{2})\s*년/)?.[1];
    const dates=range&&headingYear?sectionMonthDates(range,Number(headingYear)):undefined;
    if(range&&!headingYear)yearlessRanges.set(week,range);
    result.weeks.push({week,start:start??dates?.start,end:end??dates?.end,current:s.hasClass('current')||s.attr('aria-current')==='true'});
  });
  const seen=new Set<string>();
  const modules=root.find('.activity,[id^="module-"]');
  const standalone=(root.length?root:$('main,#region-main')).find('a[href]').filter((_,node)=>{
    const link=$(node);
    return !link.closest('.activity,[id^="module-"],.breadcrumb,.course-article,.menu-item').length&&
      /^\/mod\/(?:assign|quiz|vod|ubboard|attendance|ubattendance|ubcompletion|attendancebook)\/view\.php$/.test(localUrl(link.attr('href')||'')?.pathname||'');
  });
  modules.add(standalone).each((_,e)=>{
    const el=$(e), a=el.is('a')?el:el.find('a[href]').filter((_,a)=>/^\/mod\/[a-z0-9_]+\/view\.php$/.test(localUrl($(a).attr('href')||'')?.pathname||'')).first();
    const href=a.attr('href'),u=href?localUrl(href):undefined,id=u?.searchParams.get('id')||el.attr('data-cmid')||el.attr('id')?.match(/^module-(\d+)$/)?.[1];
    const identity=activityIdentity(id);if(!identity||seen.has(identity))return;seen.add(identity);
    const type=u?.pathname.match(/\/mod\/([a-z0-9_]+)\//)?.[1]||el.attr('class')?.match(/modtype_([a-z0-9_]+)/)?.[1]||'unknown';
    const titleNode=el.find('.instancename,.activity-title,.activitytitle').first().clone();titleNode.find('.accesshide,.sr-only,[aria-hidden="true"]').remove();
    const title=cleanText(titleNode.text()||a.attr('aria-label')||a.attr('title')||a.text()||el.attr('data-name')||''), section=el.closest(courseSectionSelector), heading=section.find('.sectionname,.section-title,.section-name').first().text();
    const week=Number(heading.match(/(\d+)\s*주차|week\s*(\d+)/i)?.slice(1).find(Boolean))||undefined;
    const url=u?`${ORIGIN}${u.pathname}?id=${id}`:type==='vod'?`${ORIGIN}/mod/vod/view.php?id=${id}`:undefined;
    const label=type==='vod'?videoLabel(title,el.find('.displayoptions,.activity-dates,.activity-dates-info,.availabilityinfo').text()):undefined;
    const completionState=parseActivityCompletion($.html(el));
    if(type==='assign'||type==='quiz'){
      const key=type==='assign'?'data-duedate':'data-timeclose';
      const dates=el.find('.activity-dates,.activity-dates-info,[data-region="activity-dates"],.displayoptions');
      const closing=dates.find('div,p,li,dt,tr').add(dates).toArray().find(node=>
        /^(?:(?:과제|제출|퀴즈|응시)\s*)?(?:마감|종료|닫힘)(?:\s*(?:일시|일자|일|기한))?\s*[:：]|^(?:due(?: date)?|closes?(?: on)?|available until)\b/i.test(cleanText($(node).text())));
      const label=closing?$(closing):$([]);
      const value=label.is('dt')?label.next('dd'):label;
      const date=normalizeDate(el.attr(key)||el.find(`[${key}]`).first().attr(key),true)??
        normalizeDate(value.find('time[datetime]').first().attr('datetime')||value.text(),true)??
        (type==='quiz'?activityAvailability(title+' '+dates.text()).availableUntil:undefined);
      deadlines.push({id:Number(id),type,date});
    }
    if(attendanceModule.test(type)){
      const dates=el.find('.activity-dates,.activity-dates-info,[data-region="activity-dates"],.displayoptions');
      const interval=activityAvailability(dates.text());
      const from=normalizeDate(el.attr('data-start-date')||el.attr('data-timeopen'))??interval.availableFrom;
      const to=normalizeDate(el.attr('data-end-date')||el.attr('data-timeclose'),true)??interval.availableUntil;
      attendanceDates.push(...periodDates(from,to));
    }
    result.activities.push({id:id!,title:label?.title??title,type,url,week,completionState});if(!label)return;
    const instanceId=el.attr('data-instanceid')||el.attr('data-instance')||el.find('[data-modname="vod"][data-modid]').first().attr('data-modid');
    const image=el.find('.autocompletion img'), src=image.attr('src')||'',alt=image.attr('title')||image.attr('alt')||'';
    const completionHint=/completion-auto-y/.test(src)?true:/completion-auto-n/.test(src)?false:/^완료함:/.test(alt)?true:/^완료하지 못함:/.test(alt)?false:undefined;
    const direct=contentText(el.find('.contentafterlink,.availabilityinfo,.displayoptions').toArray().map(e=>$.html(e)).join('\n'));
    const deadline=resolveDeadline(direct,courseId);
    const availableFrom=deadline.systemAvailableFrom??label.availableFrom,availableUntil=deadline.systemAvailableUntil??label.availableUntil;
    result.videos.push({videoId:id!,courseId,url,week,completionHint,completionState,...videoEvidence(label.title),instanceId:activityIdentity(instanceId)?instanceId:undefined,
      ...resolveApplicability('',direct,audience),...deadline,...label,availableFrom,availableUntil,systemAvailableFrom:availableFrom,
      systemAvailableUntil:availableUntil,state:'unknown',completionBasis:'unknown',confidence:'low',warnings:[]});
  });
  if(!root.length)result.warnings.push('COURSE_STRUCTURE_UNRECOGNIZED');
  const evidence:SemesterEvidence={courseId,courseName:name,...coursePageSemesterEvidence($),
    availabilityDates:[...result.weeks.flatMap(week=>periodDates(week.start,week.end)),
      ...result.videos.flatMap(video=>periodDates(video.availableFrom,video.availableUntil))],
    availabilityOpenings:[...result.weeks.flatMap(week=>week.start?[week.start]:[]),
      ...result.videos.flatMap(video=>video.availableFrom?[video.availableFrom]:[])]};
  return {result,evidence,yearlessRanges,deadlines,attendanceDates};
}

export function finishCourseContext(snapshot:ReturnType<typeof parseCourseContextSnapshot>,semester:AcademicSemester|undefined,now=snapshot.result.fetchedAt) {
  const {result,yearlessRanges}=snapshot;
  result.semester=semester;
  const year=semester?.year??new Date(now+9*3600000).getUTCFullYear();
  for(const week of result.weeks){
    const range=yearlessRanges.get(week.week);
    if(!range)continue;
    const dates=sectionMonthDates(range,week.start?Number(week.start.slice(0,4)):year);
    week.start??=dates.start;
    week.end??=dates.end;
  }
  const courseName=shortCourseName(result.courseName);
  for(const video of result.videos){
    video.courseName=courseName;
    if(video.availableFrom&&Date.parse(video.availableFrom)>now)video.state='not_yet_available';
  }
  applyCourseVideoAudience(result.videos,result.courseName);
  if(!semester&&semesterApplies(result.courseId,result.courseName))result.warnings.push('SEMESTER_UNCONFIRMED');
  return result;
}

export function parseCourseContext(html:string,courseId:string,override:CourseOverride={}, now=Date.now(),listed?:AcademicSemester):CourseContextIndex {
  const snapshot=parseCourseContextSnapshot(html,courseId,override,now);
  return finishCourseContext(snapshot,resolveSemester(snapshot.evidence,now,listed,snapshot.deadlines.map(item=>item.date),snapshot.attendanceDates));
}
function seconds(value:string):number|undefined {
  const t=value.match(/(?<!\d)(\d+):(\d{2})(?::(\d{2}))?/);if(t)return t[3]!==undefined?Number(t[1])*3600+Number(t[2])*60+Number(t[3]):Number(t[1])*60+Number(t[2]);
  const m=value.match(/(?:(\d+)\s*시간)?\s*(?:(\d+)\s*분)?\s*(\d+)\s*초/);
  if(m)return Number(m[1]||0)*3600+Number(m[2]||0)*60+Number(m[3]);
  const units=[...value.matchAll(/(\d+)\s*(h(?:ours?|rs?)?|m(?:in(?:utes?)?s?)?|s(?:ec(?:onds?)?s?)?)\b/gi)];
  if(units.length)return units.reduce((sum,[,amount,unit])=>sum+Number(amount)*(unit.toLowerCase()[0]==='h'?3600:unit.toLowerCase()[0]==='m'?60:1),0);
}
const observedDate=normalizeDate;
const reportMaterial=/^(?:(?:강의|학습)\s*자료|학습\s*활동|동영상(?:\s*제목)?|(?:강의|콘텐츠)\s*명|(?:learning\s+)?(?:materials?|activit(?:y|ies)|contents?|resources?)(?:\s+(?:name|title))?|video(?:\s*(?:title|name))?)$/i;
const reportAttendance=/^(?:(?:개별\s*)?(?:출석|출결)(?:\s*(?:인정|여부|상태))?|(?:individual\s+)?attendance(?:\s*(?:status|recognition|result|\([OY][/×XN]\)))?|presence|attended)$/i;
const reportProgress=/진도\s*율|(?:learning\s+)?progress(?:\s*(?:rate|percent|percentage|\(%\)))?/i;
export function parseCompletionReport(html:string,finalUrl:string):CompletionReport {
  const $=load(html), result:CompletionReport={mode:'unknown',entries:[],warnings:[]};
  const span=(value:string|undefined)=>Math.min(100,Math.max(1,Number(value)||1));
  const table=$('table').toArray().map(node=>{
    const rows=$(node).find('tr').filter((_,row)=>$(row).closest('table')[0]===node).toArray();
    const carried=new Map<number,{node:ReturnType<typeof $>;remaining:number}>();
    const grid=rows.map(row=>{
      const cells:ReturnType<typeof $>[]=[];
      for(const [i,value] of carried){cells[i]=value.node;if(--value.remaining===0)carried.delete(i);}
      let column=0;
      $(row).children('td,th').each((_,element)=>{
        const cell=$(element),columns=span(cell.attr('colspan')),rows=span(cell.attr('rowspan'));
        for(let n=0;n<columns;n++){
          while(cells[column])column++;
          cells[column]=cell;
          if(rows>1)carried.set(column,{node:cell,remaining:rows-1});
          column++;
        }
      });
      return cells;
    });
    const identity=$(node).find('a[href*="/mod/vod/view.php"],[data-cmid],[data-modid][data-modname="vod"]').length>0;
    const material=identity?new RegExp(reportMaterial.source+'|^(?:title|name|module(?: name)?)$','i'):reportMaterial;
    const headings=grid.slice(0,8).map(cells=>cells.map(cell=>cleanText(cell?.text()??'').replace(/[:：]$/,'')));
    const header=headings.findIndex(columns=>columns.some(text=>material.test(text))&&
      columns.some(text=>reportAttendance.test(text)||reportProgress.test(text)));
    return {rows,grid,header,headers:headings[header],material};
  }).find(candidate=>candidate.header>=0);
  if(!table){result.warnings.push('COMPLETION_STRUCTURE_UNRECOGNIZED');return result;}
  const {headers,rows,header,grid,material}=table;
  result.mode=headers.some(text=>reportAttendance.test(text))?'attendance':headers.some(text=>reportProgress.test(text))?'progress':/user_progress_a\.php/.test(finalUrl)?'attendance':'unknown';
  rows.slice(header+1).forEach((row,index)=>{
    const cells=grid[header+1+index];
    const cell=(re:RegExp)=>cells[headers.findIndex(h=>re.test(h))];
    const titleCell=cell(material), imageTitle=titleCell?.find('img').first().attr('alt')||titleCell?.find('img').first().attr('title');
    const title=videoLabel(cleanText(titleCell?.clone().find('img,button,.accesshide,.sr-only').remove().end().text()||imageTitle||'')).title;
    const identity=$(row).find('[data-modid]').first(), module=identity.attr('data-modname');
    if(module && module!=='vod')return;
    if(!title)return;
    const weekLabel=cleanText(cell(/^(?:주|주차|week)$/i)?.text()||cells[0]?.find('.sectiontitle,.sectionname').text()||
      (headers[0]===''?cells[0]?.text():'')||'');
    const week=Number(weekLabel.match(/^(?:week\s*)?(\d+)(?:\s*주차)?$/i)?.[1])||undefined;
    const instanceId=identity.attr('data-modid');
    const entry:CompletionReport['entries'][number]={title,week,instanceId:activityIdentity(instanceId)?instanceId:undefined};
    const link=$(row).find('a[href*="/mod/vod/view.php"]').first(),u=localUrl(link.attr('href')||'');
    const videoId=(u?.pathname==='/mod/vod/view.php'?u.searchParams.get('id'):undefined)||$(row).attr('data-cmid')||identity.attr('data-cmid');
    if(videoId&&activityIdentity(videoId))entry.videoId=videoId;
    const progress=cleanText(cell(reportProgress)?.text()||'').match(/^(\d+(?:\.\d+)?)\s*%?$/);
    if(progress && Number(progress[1])<=100)entry.progressPercent=Number(progress[1]);
    entry.watchedSeconds=seconds(cell(/총\s*학습시간|total\s*(?:learning|study|watch(?:ed)?)\s*time|total\s*time\s*spent|(?:actual\s*)?play(?:back)?\s*time|watched\s*time/i)?.text()||'');
    const pos=cell(/최대\s*학습위치|max.*position/i)?.text();entry.maxPositionSeconds=seconds(pos||'');
    if(pos?.trim()==='-')entry.maxPositionSeconds=0;
    entry.contentLengthSeconds=seconds(cell(/콘텐츠\s*길이|content\s*length/i)?.text()||'');
    const recognized=(value:ReturnType<typeof $>|undefined)=>{
      const icon=value?.find('[alt],[title],[aria-label]').first();
      const text=cleanText(value?.text()||value?.attr('data-status')||value?.attr('aria-label')||value?.attr('title')||
        icon?.attr('alt')||icon?.attr('title')||icon?.attr('aria-label')||'');
      return /^(?:O|○|Y|yes|인정|출석|출석 인정|present|attended|recognized)$/i.test(text)?true:
        /^(?:X|×|N|no|결석|미인정|출석 미인정|absent|not attended|not recognized)$/i.test(text)?false:null;
    };
    if(result.mode==='attendance'){
      const required=cell(/^(?:출석\s*인정\s*(?:(?:요구|필요)\s*)?시간|required\s+(?:(?:attendance|learning|watch)\s+)?time|attendance\s+required\s+time)$/i);
      entry.attendanceRequiredSeconds=seconds(required?.text()||'');
      entry.officiallyRecognized=recognized(cell(reportAttendance));
      entry.weeklyAttendanceRecognized=recognized(cell(/주차\s*(?:출석|출결)|weekly\s*attendance/i));
    }
    const starts=observedDate(identity.attr('data-sterm')),ends=observedDate(identity.attr('data-eterm'),true);
    if(result.mode==='attendance'&&ends){entry.attendanceDueAt=ends;entry.effectiveDueAt=ends;entry.effectiveDueSource='attendance';entry.deadlineCandidates=[{date:ends,source:'attendance'}];entry.deadlinePrecision='exact';entry.deadlineBasis=['ATTENDANCE_RECOGNITION_PERIOD'];}
    else {if(starts)entry.systemAvailableFrom=starts;if(ends)entry.systemAvailableUntil=ends;}
    result.entries.push(entry);
  });
  if(!result.entries.length)result.warnings.push('NO_VIDEO_RECORDS_FOUND');return result;
}
export function resolveVideo(video:VideoLearningStatus,report:CompletionReport, now=Date.now(),events:CalendarEvent[]=[],courseVideos:VideoLearningStatus[]=[]):VideoLearningStatus {
  let matches=report.entries.filter(e=>e.videoId===video.videoId);
  if(!matches.length&&video.instanceId&&courseVideos.filter(v=>v.instanceId===video.instanceId).length<=1)
    matches=report.entries.filter(e=>!e.videoId&&e.instanceId===video.instanceId);
  const sameWeekAndTitle=(item:{week?:number;title:string})=>item.week===video.week&&item.title.normalize('NFC')===video.title.normalize('NFC');
  const matchedByTitle=!matches.length&&!!video.week&&!!video.title&&courseVideos.filter(sameWeekAndTitle).length===1;
  if(matchedByTitle){
    matches=report.entries.filter(e=>!e.videoId&&(!e.instanceId||!video.instanceId||e.instanceId===video.instanceId)&&sameWeekAndTitle(e));
  }
  const raw=matches.length===1?matches[0]:undefined;
  const v={...video,...raw,videoId:video.videoId,courseId:video.courseId,title:video.title||raw?.title||'',week:video.week??raw?.week,
    instanceId:video.instanceId??raw?.instanceId,contentLengthSeconds:raw?.contentLengthSeconds??video.contentLengthSeconds,warnings:[...video.warnings]};
  v.availableFrom??=v.systemAvailableFrom;
  v.availableUntil??=v.systemAvailableUntil;
  if(matches.length>1)v.warnings.push('AMBIGUOUS_REPORT_IDENTITY');
  if(video.completionState!=='not_tracked'&&!raw&&report.entries.some(entry=>!entry.videoId))v.warnings.push('REPORT_IDENTITY_UNRESOLVED');
  const candidates=[...(video.deadlineCandidates??(video.instructionalDueAt?[{date:video.instructionalDueAt,source:'instructor' as const}]:[])),...matches.flatMap(e=>e.deadlineCandidates??[])];
  for(const event of events)if(String(event.cmid)===video.videoId&&event.module==='vod'&&event.type==='progressstop')candidates.push({date:event.date,source:'calendar_progress_stop'});
  v.deadlineCandidates=candidates;
  if(candidates.length){const rank={attendance:1,calendar_progress_stop:2,instructor:3};const tier=Math.min(...candidates.map(c=>rank[c.source]));const best=candidates.filter(c=>rank[c.source]===tier);const dates=new Set(best.map(c=>Date.parse(c.date)));
    if(dates.size>1){v.effectiveDueAt=undefined;v.effectiveDueSource='unknown';v.warnings.push('VIDEO_DEADLINE_CONFLICT');}
    else{v.effectiveDueAt=best[0].date;v.effectiveDueSource=best[0].source;if(new Set(candidates.map(c=>Date.parse(c.date))).size>1)v.warnings.push('VIDEO_DEADLINE_SOURCES_DIFFER');}
  }
  const completed=v.officiallyRecognized===true || v.progressPercent===100 || v.completionState==='complete';
  v.completionBasis=v.officiallyRecognized!==undefined&&v.officiallyRecognized!==null?'attendance':raw&&(v.progressPercent!==undefined||v.maxPositionSeconds!==undefined)?'progress':v.completionHint!==undefined?'completion_hint':'unknown';
  v.confidence=raw?(matchedByTitle?'medium':'high'):v.completionHint!==undefined?'medium':'low';
  if(raw && v.completionHint!==undefined && v.completionHint!==completed)v.warnings.push('COMPLETION_HINT_DISAGREEMENT');
  if(v.applicability==='unknown'&&v.officiallyRecognized===false){v.applicability='required';v.applicabilityConfidence='high';v.applicabilityBasis=['INDIVIDUAL_ATTENDANCE_NOT_RECOGNIZED'];}
  if(v.applicability==='unknown'&&v.officiallyRecognized===true){v.applicability='required';v.applicabilityConfidence='high';v.applicabilityBasis=['INDIVIDUAL_ATTENDANCE_RECOGNIZED'];}
  v.attendanceTarget=v.applicability==='required'?'yes':['not_applicable','optional'].includes(v.applicability)?'no':'unknown';
  v.attendanceStatus=v.officiallyRecognized===true?'attended':v.officiallyRecognized===false?'not_attended':(v.progressPercent??0)>0&&v.progressPercent!==100?'in_progress':'unknown';
  if(v.applicability==='not_applicable'||v.applicability==='optional')v.state='not_required';
  else if(v.availableFrom&&Date.parse(v.availableFrom)>now)v.state='not_yet_available';
  else if(completed || (!raw && v.completionHint===true))v.state='completed';
  else {
    const partial=(v.progressPercent||0)>0||(v.watchedSeconds||0)>0||(v.maxPositionSeconds||0)>0;
    const overdue=v.applicability==='required'&&v.effectiveDueAt&&Date.parse(v.effectiveDueAt)<now;
    v.state=overdue?(partial?'overdue_incomplete':'overdue_unwatched'):partial?'in_progress':raw?'not_started':'unknown';
  }
  return v;
}
