import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { IncomingHttpHeaders } from 'node:http';
import { mkdir, open, unlink, realpath, lstat, link } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { TextDecoder } from 'node:util';
import { type FetchSession, redirectStatuses } from '../auth/FetchSession.js';
import { load } from 'cheerio';
import { ORIGIN, cleanText } from '../parser/dashboard.js';
import { contentUrl } from '../parser/content.js';
import { httpFailure, LearnUsError } from '../errors.js';
import type { AttachmentRef } from '../models/Attachment.js';
import type { CourseContextIndex } from '../models/Learning.js';
import { learnUsUrl } from '../normalize.js';
import { semesterDirectory } from '../parser/semester.js';
import { assertActiveSession, isLoginUrl } from '../parser/session.js';
import type { SetupSettings } from '../setup/Settings.js';

export function safeName(value:string):string {
  const clean=value.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/^[. ]+|[. ]+$/g,'').slice(0,150).replace(/[. ]+$/g,'');
  return !clean?'unnamed':/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(clean)?`_${clean}`:clean;
}
export function dispositionFileName(disposition:string):string|undefined {
  const encoded=disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1],plain=disposition.match(/filename="([^"]+)"|filename=([^;]+)/i);
  try {
    if(encoded)return safeName(decodeURIComponent(encoded));
    let name=(plain?.[1]||plain?.[2])?.trim();if(!name)return;
    if([...name].every(character=>character.charCodeAt(0)<=255))name=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(name,'latin1'));
    return safeName(name);
  } catch { return plain?safeName((plain[1]||plain[2]).trim()):undefined; }
}
export function below(root:string,target:string):boolean {
  const rel=path.relative(root,target);return !!rel&&!rel.startsWith(`..${path.sep}`)&&rel!=='..'&&!path.isAbsolute(rel);
}
export function downloadDirectory(root:string,course:Pick<CourseContextIndex,'courseId'|'courseName'|'courseCode'|'semester'>,
  structure:'semester/course'|'course'='semester/course'):string {
  const parent=structure==='course'?root:path.join(root,semesterDirectory(course.semester));
  const name=safeName(course.courseName||'course'),suffix=` (${safeName(course.courseCode||`course-${course.courseId}`)})`;
  const target=path.resolve(parent,name.toLowerCase().endsWith(suffix.toLowerCase())?name:`${name}${suffix}`);
  if(!below(path.resolve(root),target))throw new LearnUsError('PARSE_ERROR');return target;
}
export async function publishDownloaded(temporary:string,directory:string,name:string):Promise<string> {
  const ext=path.extname(name),stem=name.slice(0,name.length-ext.length);
  for(let n=1;n<=10000;n++){
    const candidate=path.join(directory,n===1?name:`${stem} (${n})${ext}`);
    try{await link(temporary,candidate);return candidate;}catch(e){if((e as NodeJS.ErrnoException).code==='EEXIST')continue;throw e;}
  }
  throw new LearnUsError('ENDPOINT_UNAVAILABLE');
}
export function fileUrl(value:string):URL|undefined {
  try { const u=learnUsUrl(value);if(!u)return;
    if(/^\/pluginfile\.php\//.test(u.pathname)&&[...u.searchParams.keys()].every(k=>k==='forcedownload'))return u;
    if(u.pathname==='/mod/ubfile/view.php'&&/^\d+$/.test(u.searchParams.get('id')||'')&&[...u.searchParams.keys()].every(k=>k==='id'))return u;
  } catch { /* Invalid URLs are not registered. */ }
}
export function sourceFileUrl(value:string,source:AttachmentRef['sourceType']):URL|undefined {
  const url=fileUrl(value);if(!url)return;
  if(source==='assignment'&&(!/^\/pluginfile\.php\/\d+\/mod_assign\/introattachment\/0\/.+/.test(url.pathname)||url.searchParams.get('forcedownload')!=='1'))return;
  if(source==='board'&&!/^\/pluginfile\.php\/\d+\/mod_ubboard\//.test(url.pathname))return;
  return url;
}
export function downloadHeaders(source:AttachmentRef['sourceType'],headers:IncomingHttpHeaders,max:number){
  const mime=String(headers['content-type']||'').split(';')[0],disposition=String(headers['content-disposition']||''),length=Number(headers['content-length']);
  if(!mime||/html|json|javascript/i.test(mime)||source==='assignment'&&!/^attachment(?:;|$)/i.test(disposition))throw new LearnUsError('ENDPOINT_UNAVAILABLE');
  if(Number.isFinite(length)&&length>max)throw new LearnUsError('DOWNLOAD_TOO_LARGE');
  return {mime,disposition,contentDisposition:/^attachment(?:;|$)/i.test(disposition),contentLengthHeader:headers['content-length']!==undefined};
}
export function attachmentLinks(html:string,source:AttachmentRef['sourceType']):{url:string;name:string}[] {
  const $=load(html);$('script,style,nav,footer,form,.modal').remove();
  const scope=source==='assignment'?$('#intro,.activity-description'):source==='announcement'||source==='board'
    ?$('.ubboard_view .files,.ubboard_view .attachments,.ubboard_view .content,article[data-articleid] .files,article[data-articleid] .attachments,article[data-articleid] .article-content')
    :$('.course-content');
  const found=new Map<string,{url:string;name:string}>();
  scope.find('a[href]').each((_,e)=>{const url=contentUrl($(e).attr('href')||'',true);if(url&&sourceFileUrl(url,source)){
    let fallback='attachment';try{fallback=decodeURIComponent(new URL(url).pathname.split('/').at(-1)||fallback);}catch{/* Keep safe fallback. */}
    found.set(url,{url,name:cleanText($(e).text())||fallback});
  }});return [...found.values()];
}
export class FileClient {
  constructor(private readonly settings?:SetupSettings) {}
  private registry=new Map<string,{ref:AttachmentRef;url:string}>();
  register(url:string,name:string,sourceType:AttachmentRef['sourceType'],courseId:string,parentId?:string):AttachmentRef {
    const valid=sourceFileUrl(url,sourceType);if(!valid||!/^\d+$/.test(courseId))throw new LearnUsError('PARSE_ERROR');
    const existing=[...this.registry.values()].find(e=>e.url===valid.href&&e.ref.courseId===courseId);if(existing)return {...existing.ref};
    const ref:AttachmentRef={fileId:randomUUID(),fileName:safeName(name),sourceType,courseId,parentId,downloadable:true};
    this.registry.set(ref.fileId,{ref,url:valid.href});return {...ref};
  }
  private entry(fileId:string) {
    const entry=this.registry.get(fileId);
    if(!entry)throw new LearnUsError('FILE_ID_EXPIRED_OR_UNKNOWN');
    return entry;
  }
  courseId(fileId:string):string {return this.entry(fileId).ref.courseId;}
  requestUrl(fileId:string):string {return this.entry(fileId).url;}
  async download(fileId:string,context:FetchSession,course:CourseContextIndex) {
    const entry=this.entry(fileId);
    const max=Number(process.env.LEARNUS_MAX_DOWNLOAD_BYTES||50*1024*1024);
    if(!Number.isSafeInteger(max)||max<=0)throw new LearnUsError('PARSE_ERROR');
    let url=entry.url;
    const abort=new AbortController(),idle=setTimeout(()=>abort.abort(),30000).unref();
    try{
    for(let redirects=0;redirects<=5;redirects++){
      const allowed=sourceFileUrl(url,entry.ref.sourceType);if(!allowed)throw new LearnUsError('ENDPOINT_UNAVAILABLE');
      // Validate every hop BEFORE fetching cookies. No authenticated external-host request exists.
      idle.refresh();
      const reply=await context.send(allowed.href,{headers:{Referer:ORIGIN+'/', 'Accept-Encoding':'identity'},signal:abort.signal});
      const status=reply.status;
      if(redirectStatuses.has(status)){
        const location=reply.headers.get('location');
        await reply.body?.cancel();
        const next=location&&URL.canParse(location,url)?new URL(location,url):undefined;
        if(next&&isLoginUrl(next.href))throw new LearnUsError('SESSION_EXPIRED');
        if(!next)assertActiveSession(status,url);
        if(!next||!sourceFileUrl(next.href,entry.ref.sourceType))throw new LearnUsError('ENDPOINT_UNAVAILABLE');
        url=next.href;continue;
      }
      const response=reply.body?Readable.fromWeb(reply.body as Parameters<typeof Readable.fromWeb>[0]):Readable.from([]);
      const headers=Object.fromEntries(reply.headers);
      if(status===401){response.destroy();throw new LearnUsError('SESSION_EXPIRED');}
      if(status===429||status>=500){response.destroy();throw httpFailure('ENDPOINT_UNAVAILABLE',status,reply.headers.get('retry-after')??undefined);}
      if(/\bhtml\b/i.test(headers['content-type']??'')){
        try{
          const chunks:Buffer[]=[];
          let bytes=0;
          for await(const chunk of response){
            idle.refresh();
            const part=Buffer.from(chunk).subarray(0,32768-bytes);
            chunks.push(part);
            bytes+=part.length;
            if(bytes>=32768)break;
          }
          assertActiveSession(status,url,Buffer.concat(chunks).toString('utf8'));
        }finally{response.destroy();}
        throw new LearnUsError('ENDPOINT_UNAVAILABLE');
      }
      if(status!==200){response.destroy();throw new LearnUsError('ENDPOINT_UNAVAILABLE');}
      let metadata:ReturnType<typeof downloadHeaders>;
      try{metadata=downloadHeaders(entry.ref.sourceType,headers,max);}catch(error){response.destroy();throw error;}
      const {mime,disposition}=metadata;
      try {
      const root=path.resolve(this.settings?.get('downloadRoot')??(process.env.LEARNUS_DOWNLOAD_ROOT||path.join(os.homedir(),'Documents','LearnUS')));
      const directory=downloadDirectory(root,course,this.settings?.get('folderStructure'));
      await mkdir(root,{recursive:true});const rootReal=await realpath(root);
      // Reject symlink/junction descendants rather than following them outside the selected root.
      let component=root;
      for(const part of path.relative(root,directory).split(path.sep)){
        component=path.join(component,part);await mkdir(component).catch(e=>{if(e.code!=='EEXIST')throw e;});
        if((await lstat(component)).isSymbolicLink()||!below(rootReal,await realpath(component))){response.destroy();throw new LearnUsError('PARSE_ERROR');}
      }
      const name=dispositionFileName(disposition)||entry.ref.fileName;
      const temporary=path.join(directory,`.${randomUUID()}.partial`);let final:string|undefined;
      try {
        const file=await open(temporary,'wx');let size=0;
        try {for await(const chunk of response){idle.refresh();size+=chunk.length;if(size>max)throw new LearnUsError('DOWNLOAD_TOO_LARGE');await file.writeFile(chunk);}await file.sync();}finally{await file.close();response.destroy();}
        final=await publishDownloaded(temporary,directory,name);
        if(!below(root,final))throw new LearnUsError('PARSE_ERROR');
        return {fileId,path:final,sizeBytes:size,mimeType:mime,contentDisposition:metadata.contentDisposition,contentLengthHeader:metadata.contentLengthHeader};
      } catch(error){if(final)await unlink(final).catch(()=>{});throw error;}finally{response.destroy();await unlink(temporary).catch(()=>{});}
      } finally { response.destroy(); }
    }
    throw new LearnUsError('ENDPOINT_UNAVAILABLE');
    }finally{clearTimeout(idle);}
  }
}
export class AssignmentAttachmentAdapter {
  constructor(private readonly files:FileClient){}
  resolve(html:string,courseId:string,parentId:string):AttachmentRef[]{
    return attachmentLinks(html,'assignment').map(file=>this.files.register(file.url,file.name,'assignment',courseId,parentId));
  }
}
