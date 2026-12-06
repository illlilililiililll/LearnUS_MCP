import { load } from 'cheerio';
import { parse } from 'acorn';
import { ORIGIN } from './dashboard.js';
import { LearnUsError } from '../errors.js';
type Node = { type?: string; [key: string]: unknown };
function member(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as Node;
  if (n.type === 'Identifier') return String(n.name);
  if (n.type === 'MemberExpression') return `${member(n.object)}.${n.computed ? String((n.property as Node)?.value) : member(n.property)}`;
  return '';
}
// Parse JavaScript syntax without executing scripts from remote HTML.
function moodleConfig(html:string,field:string):string|number|undefined {
  const $ = load(html);
  let result: string | number | undefined;
  const primitive=(value:unknown):value is string|number=>typeof value==='string'||typeof value==='number';
  function visit(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    const n = value as Node;
    if (n.type === 'AssignmentExpression') {
      const value=(n.right as Node)?.value;
      if (member(n.left) === 'M.cfg.'+field && primitive(value)) result=value;
      if (member(n.left) === 'M.cfg' && (n.right as Node)?.type === 'ObjectExpression') {
        for (const prop of (n.right as Node).properties as Node[]) {
          const key = prop.key as Node, val = prop.value as Node;
          if ((key?.name===field||key?.value===field)&&primitive(val?.value))result=val.value;
        }
      }
    }
    for (const child of Object.values(n)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  }
  $('script:not([src])').each((_, el) => { try { visit(parse($(el).html() || '', {ecmaVersion:'latest'})); } catch { /* Optional script may use unsupported syntax. */ } });
  return result;
}
export function extractSesskey(html: string): string | undefined {
  const value=moodleConfig(html,'sesskey');
  return typeof value==='string'&&value?value:load(html)('input[name="sesskey"]').first().attr('value');
}
export function responseLanguage(html:string,header?:string):string|undefined {
  const opening=html.match(/<html\b[^>]*>/i)?.[0];
  const language=opening?.match(/\slang\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
  return (language?.[1]??language?.[2]??language?.[3]??header)?.trim().split(/[-_,]/,1)[0].toLowerCase()||undefined;
}
export function extractOwnUserId(html:string):string|undefined {
  const configured=String(moodleConfig(html,'userid')??'');
  if(/^[1-9]\d*$/.test(configured))return configured;
  const href=load(html)('[data-region="user-menu"] a[href*="/user/profile.php?id="], .usermenu a[href*="/user/profile.php?id="]').first().attr('href');
  if(href&&URL.canParse(href,ORIGIN)){
    const url=new URL(href,ORIGIN),id=url.searchParams.get('id');
    if(url.origin===ORIGIN&&url.pathname==='/user/profile.php'&&id&&/^[1-9]\d*$/.test(id))return id;
  }
}
export function authenticatedHtml(html: string, url: string): boolean {
  try {
    const u = new URL(url);
    if (u.origin !== ORIGIN || /\/(login|passni)\//.test(u.pathname)) return false;
    const $ = load(html);
    return !$('input#loginPasswd, body.notloggedin').length && !!extractSesskey(html) &&
      !!$('a[href*="/login/logout.php"], a[href*="/passni/sso/spLogout"], body.loggedin, [data-region="user-menu"] a[href*="/user/profile.php?id="]').length;
  } catch { return false; }
}

export function isLoginUrl(value:string):boolean {
  try {
    const url=new URL(value,ORIGIN);
    return (url.origin===ORIGIN&&/^\/(?:login|passni)(?:\/|$)/i.test(url.pathname))||
      (url.origin==='https://infra.yonsei.ac.kr'&&/^\/sso(?:\/|$)/i.test(url.pathname));
  }catch{return false;}
}

export function isSessionErrorCode(value:unknown):boolean {
  return typeof value==='string'&&/^(?:invalidsesskey|requireloginerror|notloggedin|servicerequireslogin|sessionexpired|session_expired)$/i.test(value);
}

export function assertActiveSession(status:number,url:string,html=''):void {
  if(status===401||status===303||isLoginUrl(url))throw new LearnUsError('SESSION_EXPIRED');
  if(/^\s*</.test(html)){
    const $=load(html);
    if($('#loginId,#loginPasswd,body.notloggedin,form#login input[type="password"],body > input[name="password"]:only-child').length||
      (!$('a[href*="/login/logout.php"],a[href*="/passni/sso/spLogout"],body.loggedin').length&&$('a[href*="/passni/sso/spLogin2.php"],form[action*="/login/index.php"]').length)||
      $('[data-errorcode]').toArray().some(node=>isSessionErrorCode($(node).attr('data-errorcode'))))
      throw new LearnUsError('SESSION_EXPIRED');
  }
}
