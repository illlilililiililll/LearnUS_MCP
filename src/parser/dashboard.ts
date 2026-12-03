import { load } from 'cheerio';
export { ORIGIN,cleanText } from '../normalize.js';
import { ORIGIN,cleanText,learnUsUrl,courseIdentity } from '../normalize.js';
import { inferredSemester, semesterApplies, semesterLabel, semesterTerm } from './semester.js';
export const localUrl=learnUsUrl;
export function parseDashboard(html: string,now=Date.now()) {
  const $ = load(html);
  const selectedValue=(selector:string)=>{
    const options=$(selector).first().find('option');
    const selected=options.filter('[selected]').first();
    const option=selected.length?selected:options.first();
    return [option.attr('value')||'',option.text()];
  };
  const year=selectedValue('select[name="year"],select[name="academic_year"],select[name="syear"],select#year')
    .map(label=>cleanText(label).match(/^(20\d{2})(?:\s*(?:년|학년도))?$/)?.[1]).find(Boolean);
  const selected=selectedValue('select[name="semester"],select[name="term"],select[name="hakgi"],select#semester')
    .map(label=>semesterLabel(label,year?Number(year):undefined)).find(Boolean);
  const courses = new Map<string, import('../models/Course.js').Course>();
  $('a[href]').each((_, element) => {
    const a = $(element), url = localUrl(a.attr('href')!);
    if (url?.pathname !== '/course/view.php') return;
    const id = Number(url.searchParams.get('id'));
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const container = a.closest('[data-courseid], .coursebox, .course-box, .course-item, .course_info, article, li');
    const heading=a.find('.coursename,h3,.course-title[role="heading"]').first();
    const nameNode=(heading.length?heading:a).clone();
    nameNode.find('.prof,.professor,.teacher,.instructor,.new,.sr-only').remove();
    const name=cleanText(nameNode.text()||container.find('.coursename,h3').first().text());
    const label=container.attr('data-semester')||a.attr('data-semester')||container.find('.semester-name,.semester').first().text();
    const term=semesterTerm(label)||semesterTerm(name);
    const inCourseList=a.closest('.my-course-lists,.course_lists,.course-list,[data-region="course-list"],.course-item,.course-box,.coursebox').length>0;
    const semester=semesterApplies(id,name)?semesterLabel(label)??
      (inCourseList&&(!term||term===selected?.term)?selected:undefined)??inferredSemester(name+' '+label,now):undefined;
    const key=courseIdentity(id)!;const previous=courses.get(key);
    if(!previous||(!previous.name&&name)||(semester&&(!previous.semester||previous.semester.source==='inferred'&&semester.source==='learnus'))){
      courses.set(key,{id,name:previous?.name||name||undefined,url:`${ORIGIN}/course/view.php?id=${id}`,
        semester:previous?.semester?.source==='learnus'?previous.semester:semester??previous?.semester});
    }
  });
  return {courses: [...courses.values()], warnings: courses.size ? [] : ['NO_COURSE_LINKS_FOUND']};
}
