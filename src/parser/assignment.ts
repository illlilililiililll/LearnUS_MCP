import { load } from 'cheerio';
import { cleanText } from './dashboard.js';
import type { Assignment } from '../models/Assignment.js';
import { learnUsUrl, normalizeDate, seoulTimestamp } from '../normalize.js';

const aliases = {
  grade:['성적','점수','평가 점수','Grade','Grade out of'],
  submissionStatus:['제출 여부','제출 상태','제출 상황','Submission status'],
  gradingStatus:['채점 상황','채점 상태','Grading status'],
  dueDate:['종료 일시','마감 일시','제출 마감일','마감일','Due date','Due','Submission due date'],
  lastModified:['최종 수정 일시','최근 수정 일시','Last modified'],
  timeRemaining:['남은 시간','Time remaining'],
} as const;
type StatusField = keyof typeof aliases;
const normalize = (label: string) => cleanText(label).replace(/[:：]\s*$/, '').toLowerCase();
const fieldFor = new Map<string, StatusField>(Object.entries(aliases)
  .flatMap(([field, labels]) => labels.map(label => [normalize(label), field as StatusField])));
const submissionTables='.submissionstatustable table,table.submissionstatustable,.submissionsummarytable table,table.submissionsummarytable';

export function submissionFileLinks(html:string) {
  const $=load(html),files=new Map<string,{name:string;url:string}>();
  $(submissionTables).find('a[href]').each((_,node)=>{
    const url=learnUsUrl($(node).attr('href')??'');
    if(!url||!/^\/pluginfile\.php\/\d+\/assignsubmission_file\/submission_files\/\d+\/.+/.test(url.pathname)||
      [...url.searchParams.keys()].some(key=>key!=='forcedownload'))return;
    try{
      const name=decodeURIComponent(url.pathname.split('/').at(-1)??'');
      if(name&&!/[\\/\x00-\x1f]/.test(name))files.set(url.pathname,{name,url:url.href});
    }catch{/* An invalid filename cannot identify a submitted file. */}
  });
  return [...files.values()];
}

function descriptionDeadline(text: string, now: number) {
  const currentYear = Number(seoulTimestamp(now).slice(0,4));
  const dates = new Map<string, 'medium' | 'low'>();
  const pattern = /(?:(20\d{2})\s*년\s*)?(\d{1,2})월\s*(\d{1,2})일\s*(?:\([^()]{1,8}\)\s*)?(?:(오전|오후|밤|새벽)\s*)?(?:(\d{1,2})\s*(?:시(?:\s*(\d{1,2})분)?|:(\d{2})))?\s*(?:까지|마감)/g;
  for (const [,year,month,day,period,hour,minute,clockMinute] of text.matchAll(pattern)) {
    let h=Number(hour);
    const m=Number(minute??clockMinute??0);
    const midnight=hour!==undefined && ((h===12&&period==='밤')||(h===24&&!period));
    if ((period==='오후'||period==='밤')&&h<12)h+=12;
    if ((period==='오전'||period==='새벽')&&h===12)h=0;
    if(midnight){if(m!==0)continue;h=0;}
    const clock=hour===undefined?'':` ${h}:${String(m).padStart(2,'0')}`;
    const candidate=normalizeDate(`${year??currentYear}-${month}-${day}${clock}`,true);
    if(!candidate)continue;
    const date=midnight?seoulTimestamp(Date.parse(candidate)+86400000):candidate;
    const confidence=year&&hour!==undefined?'medium':'low';
    if(!dates.has(date)||confidence==='medium')dates.set(date,confidence);
  }
  return dates.size===1?[...dates][0]:undefined;
}

export function parseAssignment(html: string, now=Date.now()): Omit<Assignment, 'cmid' | 'url'> {
  const $ = load(html);
  $('script, style, input, textarea, select, button, [hidden], [aria-hidden="true"]').remove();
  $('br').replaceWith(' ');
  $('p, li').append(' ');
  const result: Omit<Assignment, 'cmid' | 'url'> = {
    title: cleanText($('#region-main h2, main h2, h2').not('.coursename').first().text()) || undefined,
    description: cleanText($('#intro, .assignmentintro').first().text()) || undefined,
    extraFields:[], warnings:[],
  };
  const scoped = $(submissionTables+',.feedback table,#feedback table,table.feedbacktable');
  const files=submissionFileLinks(html);
  if(files.length)result.submissionFiles=files.map(file=>file.name);
  (scoped.length ? scoped : $('table')).each((_, table) => {
    const rows: {label:string; value:string; datetime?:string}[] = [];
    $(table).find('tr').each((_, row) => {
      if ($(row).closest('table')[0] !== table || $(row).closest('thead').length) return;
      const cells = $(row).children('th,td');
      const labelCell = cells.filter('th[scope="row"]').first().length
        ? cells.filter('th[scope="row"]').first() : cells.first();
      const valueCells=cells.not(labelCell);
      const value=cleanText(valueCells.text());
      const datetime=valueCells.find('time[datetime]').first().attr('datetime');
      const label = cleanText(labelCell.text());
      if(label&&(value||datetime))rows.push({label,value,datetime});
    });
    // Without familiar classes, require a known label before treating a table as status data.
    if (!scoped.length && !rows.some(row => fieldFor.has(normalize(row.label)))) return;
    for (const row of rows) {
      const field = fieldFor.get(normalize(row.label));
      if(field)result[field]??=field==='dueDate'||field==='lastModified'?normalizeDate(row.datetime)??normalizeDate(row.value):row.value;
      else if (!/___[a-z][a-z0-9_]*___/i.test(row.value) && !result.extraFields.some(other => other.label === row.label && other.value === row.value)) result.extraFields.push(row);
    }
  });
  if(!result.dueDate){
    const dates=$('.activity-dates,.activity-dates-info,[data-region="activity-dates"]');
    const label=dates.find('div,p,li,dt,tr').add(dates).toArray().find(node=>
      /^(?:due(?:\s+(?:date|on))?\s*[:：]|제출\s*마감(?:일|일시)?\s*[:：]|마감(?:일|일시)?\s*[:：])/i.test(cleanText($(node).text())));
    const node=label?$(label):$([]);
    const value=node.is('dt')?node.next('dd'):node;
    result.dueDate=normalizeDate($('[data-duedate]').first().attr('data-duedate'))??
      normalizeDate(value.find('time[datetime]').first().attr('datetime'))??normalizeDate(value.text());
  }
  if (!Object.keys(aliases).some(field => result[field as StatusField])) result.warnings.push('NO_ASSIGNMENT_STATUS_FIELDS');
  if(result.dueDate){result.dueDateSource='status';result.dueDateConfidence='high';}
  else if(result.description){
    const candidate=descriptionDeadline(result.description,now);
    if(candidate){[result.dueDate,result.dueDateConfidence]=candidate;result.dueDateSource='description';}
  }
  return result;
}
