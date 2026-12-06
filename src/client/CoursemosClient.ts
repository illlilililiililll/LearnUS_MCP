import type { DataContext } from '../auth/FetchSession.js';
import { load } from 'cheerio';
import { ORIGIN } from '../parser/dashboard.js';
import { httpFailure, LearnUsError } from '../errors.js';
import { learnusId } from '../models/Announcement.js';
import { record } from './MoodleAjaxClient.js';
import { getText, type HttpTextResponse } from './HttpText.js';
import { assertActiveSession, isSessionErrorCode } from '../parser/session.js';
import { learnUsUrl } from '../normalize.js';
async function readResponse(response: HttpTextResponse): Promise<string> {
    assertActiveSession(response.status,response.url,response.text);
    const text = response.text;
    if (!response.ok || !learnUsUrl(response.url)) throw httpFailure('ENDPOINT_UNAVAILABLE',response.status,response.retryAfter);
    return text;
}
function id(value: string) {
  if (!learnusId.safeParse(value).success) throw new LearnUsError('PARSE_ERROR');
  return value;
}
export class CoursemosClient {
  async getCompletionHtml(context:DataContext,courseId:string,reportUrl?:string) {
    const response=await getText(context,reportUrl??`${ORIGIN}/report/ubcompletion/progress.php?id=${id(courseId)}`);
    return {html:await readResponse(response),url:response.url};
  }
  completionReportLinks(html:string,baseUrl:string,courseId:string):string[] {
    const $=load(html),links=new Set<string>();
    const addLink=(href:string|undefined)=>{
      if(!href||!URL.canParse(href,baseUrl))return;
      const destination=learnUsUrl(new URL(href,baseUrl).href);
      if(!destination||!/^\/report\/ubcompletion\/user_progress(?:_a)?\.php$/.test(destination.pathname))return;
      const params=destination.searchParams;
      const owners=['id','courseid','course'].flatMap(key=>params.getAll(key));
      if(!owners.length||owners.some(owner=>owner!==courseId)||
        [...params].some(([key,value])=>params.getAll(key).length>1||
          (key==='lang'?!/^(?:ko|en)$/.test(value):!['id','courseid','course','userid','user','group','page'].includes(key)||!/^\d+$/.test(value))))return;
      if(destination.searchParams.get('lang')==='ko')destination.searchParams.delete('lang');
      destination.searchParams.sort();
      links.add(destination.href);
    };
    $('a[href],iframe[src],[data-src],[data-url],[data-href],option[value]').each((_,node)=>{
      const el=$(node);
      addLink(el.attr('src')||el.attr('href')||el.attr('data-src')||el.attr('data-url')||el.attr('data-href')||el.attr('value'));
    });
    for(const script of $('script:not([src])').toArray()){
      const source=$(script).text().replace(/\\\//g,'/').replace(/\\u0026|&amp;/gi,'&');
      for(const match of source.matchAll(/["']([^"'<>\\\s]*user_progress(?:_a)?\.php\?[^"'<>\\\s]+)["']/gi))addLink(match[1]);
    }
    return [...links].sort((a,b)=>Number(b.includes('user_progress_a.php'))-Number(a.includes('user_progress_a.php')));
  }
  defaultCompletionReportLinks(courseId:string):string[] {
    return ['user_progress_a.php','user_progress.php'].map(page=>`${ORIGIN}/report/ubcompletion/${page}?id=${id(courseId)}`);
  }
  async getCourseResponse(context: DataContext, courseId: string): Promise<HttpTextResponse> {
    const response=await getText(context,`${ORIGIN}/course/view.php?id=${id(courseId)}`);
    await readResponse(response);
    return response;
  }
  async getQuizView(context: DataContext, quizId: string): Promise<string> {
    return readResponse(await getText(context,ORIGIN+'/mod/quiz/view.php?id='+id(quizId)));
  }
  async getBoard(context: DataContext, moduleId: string, page = 0): Promise<string> {
    if (!Number.isSafeInteger(page) || page < 0) throw new LearnUsError('PARSE_ERROR');
    return readResponse(await getText(context,`${ORIGIN}/mod/ubboard/view.php?id=${id(moduleId)}${page ? `&page=${page}` : ''}`));
  }
  async getArticle(context: DataContext, moduleId: string, articleId: string): Promise<string> {
    return readResponse(await getText(context,`${ORIGIN}/mod/ubboard/article.php?id=${id(moduleId)}&bwid=${id(articleId)}`));
  }
  async getNotificationHtml(context: DataContext, sesskey: string | undefined): Promise<string | undefined> {
    if (!sesskey) throw new LearnUsError('SESSION_EXPIRED');
    // This class has no generic action method: state-changing notification actions cannot be selected.
    const response = await context.request.post(`${ORIGIN}/theme/coursemosv2/action.php`,{
      form:{type:'userInfoNotifications',sesskey},timeout:30000,
      headers:{Origin:ORIGIN,Referer:`${ORIGIN}/`,'X-Requested-With':'XMLHttpRequest'},
    });
    try {
    assertActiveSession(response.status(),response.url());
      if(response.status()===429||response.status()>=500)throw httpFailure('ENDPOINT_UNAVAILABLE',response.status(),response.headers?.()['retry-after']);
    const text=await response.text();
    assertActiveSession(response.status(),response.url(),text);
    if (/^\s*</.test(text)) return readResponse({status:response.status(),url:response.url(),ok:response.ok(),text});
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { if(!response.ok())throw new LearnUsError('ENDPOINT_UNAVAILABLE');return; }
    const data = record(payload), error = record(data.exception).errorcode ?? data.errorcode;
    if (isSessionErrorCode(error)||isSessionErrorCode(data.code)||[401,'401',303,'303'].includes(data.code as string|number)) throw new LearnUsError('SESSION_EXPIRED');
    const html=typeof payload==='string'?payload:typeof data.html==='string'?data.html:undefined;
    if(html)assertActiveSession(200,ORIGIN,html);
    if (!response.ok()||!learnUsUrl(response.url())||error||data.error||(data.code!==undefined&&String(data.code)!=='100')) throw new LearnUsError('ENDPOINT_UNAVAILABLE');
    return html;
    } finally { await response.dispose(); }
  }
}
