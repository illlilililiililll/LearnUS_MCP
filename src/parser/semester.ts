import type { CheerioAPI } from 'cheerio';
import type { AcademicSemester, SemesterTerm } from '../models/Course.js';
import { cleanText, dateTimestamp, normalizeDate, seoulTimestamp } from '../normalize.js';

export function semesterApplies(courseId:string|number,courseName?:string):boolean {
  return !['294482','294591'].includes(String(courseId))&&!/법정\s*의무\s*교육|상시\s*과목/.test(courseName??'');
}

export function semesterTerm(label:string):SemesterTerm|undefined {
  const text=cleanText(label);
  const term=text.match(/^([12])$/)?.[1]??text.match(/(?:^|\D)([12])\s*학기|(?:^|\D)([12])(?:st|nd)?\s*semester\b/i)?.slice(1).find(Boolean);
  if(term)return term==='1'?1:2;
  if(/^(?:summer|여름|하계)(?:\s*(?:semester|term|계절학기|학기))?$/i.test(text))return 'summer';
  if(/^(?:winter|겨울|동계)(?:\s*(?:semester|term|계절학기|학기))?$/i.test(text))return 'winter';
}

export function semesterLabel(label:string,year?:number):AcademicSemester|undefined {
  const full=cleanText(label).match(/^(20\d{2})\s*(?:[-./]|년(?:도)?|학년도|\s)\s*(.+)$/);
  const fullTerm=full?semesterTerm(full[2]):undefined;
  if(full&&fullTerm)return {year:Number(full[1]),term:fullTerm,source:'learnus'};
  const term=semesterTerm(label);
  if(year&&term)return {year,term,source:'learnus'};
}

export function inferredSemester(label:string|undefined,now:number):AcademicSemester|undefined {
  const term=label?semesterTerm(label):undefined;
  if(term===1||term===2)return {year:Number(seoulTimestamp(now).slice(0,4)),term,source:'inferred'};
}

export function currentSemester(semester:AcademicSemester|undefined,now:number):AcademicSemester|undefined {
  return semester?.source==='inferred'?{...semester,year:Number(seoulTimestamp(now).slice(0,4))}:semester;
}

function datedSemester(timestamp:number):AcademicSemester {
  const date=seoulTimestamp(timestamp),year=Number(date.slice(0,4)),month=Number(date.slice(5,7));
  return {year:month<=2?year-1:year,term:month<=2?'winter':month<=6?1:month<=8?'summer':2,source:'course_dates'};
}

export function semesterFromDates(dates:(string|undefined)[],openings:string[]=[],hint?:SemesterTerm):AcademicSemester|undefined {
  const day=86400000;
  const days=(values:(string|undefined)[])=>new Set(values.flatMap(value=>{
    const time=dateTimestamp(value);
    return time===undefined?[]:[Date.parse(seoulTimestamp(time).slice(0,10)+'T00:00:00+09:00')];
  }));
  const values=days(dates),openingDays=days(openings);
  const termKey=({year,term}:AcademicSemester)=>`${year}-${term}`;
  const observed=new Set([...values].map(time=>termKey(datedSemester(time))));
  const votes=new Map<string,{semester:AcademicSemester;count:number}>();
  for(const time of values){
    let semester=datedSemester(time);
    if(openingDays.has(time)){
      const year=Number(seoulTimestamp(time).slice(0,4));
      for(const [term,start] of [[1,'03-01'],[2,'09-01']] as const){
        const until=Date.parse(`${year}-${start}T00:00:00+09:00`)-time;
        if(until>0&&until<=14*day&&(hint===term||observed.has(`${year}-${term}`))){
          semester={year,term,source:'course_dates'};
          break;
        }
      }
    }
    const key=termKey(semester),count=(votes.get(key)?.count??0)+1;
    votes.set(key,{semester,count});
  }
  return [...votes.values()].find(vote=>vote.count>values.size/2)?.semester;
}

export function periodDates(start?:string,end?:string):string[] {
  return start&&end&&end<start?[]:[start,end].filter((date):date is string=>date!==undefined);
}

export function coursePageSemesterEvidence($:CheerioAPI) {
  const info=$('.course-info,.courseinfo,.course-detail');
  const field=(name:RegExp)=>{
    const label=info.find('dt,th,td:first-child').filter((_,node)=>name.test(cleanText($(node).text()).replace(/[:：]$/,''))).first();
    const cell=label.next('dd,td');
    return cell.find('time[datetime]').first().attr('datetime')||cell.text();
  };
  const semesterData=$('[data-semester]').filter((_,node)=>!$(node).closest('.activity,.section').length).first();
  const dataYear=semesterData.attr('data-year')||'';
  const fieldLabel=field(/^(?:수강\s*학기|개설\s*학기|학기|(?:academic\s+)?semester)$/i);
  const explicit=semesterLabel(semesterData.attr('data-semester')||'',/^20\d{2}$/.test(dataYear)?Number(dataYear):undefined)??
    semesterLabel(fieldLabel)??$('.course-content .semester').toArray().map(node=>semesterLabel($(node).text())).find(Boolean);

  const dateFields=$('[data-course-start-date],[data-course-end-date],body,.course-content,.course-info,.courseinfo,.course-detail');
  const dateAttribute=(specific:string,short:string)=>dateFields.filter(`[${specific}]`).first().attr(specific)||
    dateFields.filter(`[${short}]`).first().attr(short);
  const start=dateAttribute('data-course-start-date','data-start-date')||field(/^(?:(?:강좌|강의|수강)\s*)?시작\s*일(?:시|자)?$|^(?:course\s+)?start date$/i);
  const end=dateAttribute('data-course-end-date','data-end-date')||field(/^(?:(?:강좌|강의|수강)\s*)?종료\s*일(?:시|자)?$|^(?:course\s+)?end date$/i);
  return {explicit,courseDates:periodDates(normalizeDate(start),normalizeDate(end,true))};
}

export interface SemesterEvidence {
  courseId:string;
  courseName?:string;
  explicit?:AcademicSemester;
  courseDates:string[];
  availabilityDates:string[];
  availabilityOpenings?:string[];
}

export function resolveSemester(evidence:SemesterEvidence,now:number,listed?:AcademicSemester,deadlines:(string|undefined)[]=[],supplemental:string[]=[]):AcademicSemester|undefined {
  if(!semesterApplies(evidence.courseId,evidence.courseName))return;
  const inferred=inferredSemester(evidence.courseName,now)??(listed?.source==='inferred'?currentSemester(listed,now):undefined);
  return evidence.explicit??(listed?.source==='learnus'?listed:undefined)??semesterFromDates(evidence.courseDates)??
    semesterFromDates(evidence.availabilityDates,evidence.availabilityOpenings,inferred?.term)??
    semesterFromDates(deadlines)??semesterFromDates(supplemental)??inferred;
}

export function semesterDirectory(semester:AcademicSemester|undefined):string {
  if(!semester||!Number.isInteger(semester.year)||semester.year<1900||semester.year>2099||
    ![1,2,'summer','winter'].includes(semester.term))return '기타';
  return `${semester.year}-${semester.term}`;
}
