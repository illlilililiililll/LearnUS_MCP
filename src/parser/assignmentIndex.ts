import { load } from 'cheerio';
import { cleanText, learnUsUrl, normalizeDate } from '../normalize.js';
import type { Assignment } from '../models/Assignment.js';

export type AssignmentIndexRow={cmid:number;title?:string;dueDate?:string;submissionStatus?:string;gradingStatus?:string;
  grade?:string;lastModified?:string;timeRemaining?:string};
export type AssignmentIndex={rows:Map<number,AssignmentIndexRow>;completeSummary:boolean};
type IndexInspection={index?:AssignmentIndex;headers:string[];reason?:'no table'|'header mismatch'|'row parse failed'};
type Field=Exclude<keyof AssignmentIndexRow,'cmid'>;
const aliases:Record<Field,RegExp>={
  title:/^(?:assignment(?: name)?|name|과제(?:명| 이름)?)$/i,
  dueDate:/^(?:due(?: date)?|submission due date|제출 (?:기한|마감|일시)|마감(?:일|일시)?)$/i,
  submissionStatus:/^(?:submission status|submitted|제출(?: 상태| 여부| 현황)?)$/i,
  gradingStatus:/^(?:grading status|채점 (?:상태|현황))$/i,
  grade:/^(?:grade|성적|점수)$/i,
  lastModified:/^(?:last modified|최근 수정 일시|최종 수정 일시)$/i,
  timeRemaining:/^(?:time remaining|남은 시간)$/i,
};
export function parseAssignmentIndex(html:string):IndexInspection {
  const $=load(html);
  const tables=$('table').toArray(),headers=new Set<string>();
  let reason:IndexInspection['reason']=tables.length?'header mismatch':'no table';
  for(const table of tables){
    const rows=$(table).find('tr').filter((_,row)=>$(row).closest('table')[0]===table);
    const header=rows.first().children('th,td').toArray().map(cell=>cleanText($(cell).text()).replace(/[:：]$/,''));
    const fields=header.map(label=>{
      const field=(Object.keys(aliases) as Field[]).find(key=>aliases[key].test(label));
      if(field)headers.add(label);
      return field;
    });
    if(!fields.includes('title')||!fields.includes('dueDate')||!fields.includes('submissionStatus'))continue;
    const known=fields.filter(Boolean);
    if(new Set(known).size!==known.length)continue;
    if(known.length===Object.keys(aliases).length)reason='row parse failed';
    const results=new Map<number,AssignmentIndexRow>();
    let invalid=false;
    for(const row of rows.slice(1).toArray()){
      const cells=$(row).children('td,th');
      const url=learnUsUrl(cells.eq(fields.indexOf('title')).find('a[href]').first().attr('href')??'');
      const cmid=Number(url?.searchParams.get('id'));
      if(url?.pathname!=='/mod/assign/view.php'||!Number.isSafeInteger(cmid)||cmid<1){
        if(cells.length===fields.length)invalid=true;
        continue;
      }
      if(cells.length!==fields.length||results.has(cmid)){invalid=true;continue;}
      const entry:AssignmentIndexRow={cmid};
      fields.forEach((field,index)=>{
        if(!field)return;
        const cell=cells.eq(index);
        const raw=cleanText(cell.text());
        if(field==='dueDate'||field==='lastModified'){
          const value=normalizeDate(cell.find('time[datetime]').first().attr('datetime')??raw);
          if(!value&&raw&&raw!=='-')invalid=true;
          entry[field]=value;
        }else entry[field]=raw||undefined;
      });
      if(!entry.title||!entry.submissionStatus)invalid=true;
      results.set(cmid,entry);
    }
    if(!invalid&&results.size){
      const completeSummary=known.length===Object.keys(aliases).length;
      return {index:{rows:results,completeSummary},headers:[...headers],...(completeSummary?{}:{reason:'header mismatch'})};
    }
  }
  return {headers:[...headers],reason};
}
export function sameAssignmentIndexRow(index:AssignmentIndex,row:AssignmentIndexRow,detail:Assignment):boolean {
  return index.completeSummary&&!!row.dueDate&&detail.dueDateSource==='status'&&detail.dueDateConfidence==='high'&&
    detail.warnings.length===0&&(Object.keys(aliases) as Field[]).every(field=>row[field]===detail[field]);
}
