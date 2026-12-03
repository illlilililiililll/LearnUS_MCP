import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type { Locator, Page } from 'playwright';
import { LearnUsError, rethrowAuthError, safeCode, SubmissionError, type DraftStatus } from '../errors.js';
import { ORIGIN, cleanText, learnUsUrl } from '../normalize.js';
import { parseAssignment, submissionFileLinks } from '../parser/assignment.js';
import { assertActiveSession, extractOwnUserId, isLoginUrl, isSessionErrorCode } from '../parser/session.js';
import type { PlaywrightAuthManager } from '../auth/PlaywrightAuthManager.js';

export interface SubmissionInput { cmid:number; text?:string; filePaths?:string[] }
type Attachment = {path:string; name:string; bytes:number; hash:string};
type Upload = {name:string; mimeType:string; buffer:Buffer};
type Plan = {cmid:number; text?:string; files:Attachment[]; accountKey?:string; expires:number; revision:string;
  saveStarted?:boolean; savedRevision?:string; finalizationStarted?:boolean; uncertainWrite?:boolean};
type AssignmentStatus = ReturnType<typeof parseAssignment>;
const maxBytes=50*1024*1024;
const planTtlSeconds=600;
const edit='editsubmission', save='savesubmission', submit='submit', confirm='confirmsubmit';
const remove='removesubmission', reviewRemoval='removesubmissionconfirm';
const assignPath='/mod/assign/view.php';
const assignmentUrl=(cmid:number)=>ORIGIN+assignPath+'?id='+cmid;
const textField='textarea[name="onlinetext_editor[text]"], textarea[name="assignsubmission_onlinetext_editor[text]"]';
const statementField='input[type="checkbox"][name="submissionstatement"]';
const submitControl='[name="submitbutton"]:visible, button[type="submit"]:visible, input[type="submit"]:visible';

function summaryLines(name:string,buffer:Buffer) {
  if(!/\.(?:txt|md|csv|tsv|json|xml|html|log|py|js|ts|c|cpp|java|sql)$/i.test(name))return;
  try {
    const source=new TextDecoder('utf-8',{fatal:true}).decode(buffer);
    const lines=source.split(/\r?\n|(?<=[.!?。])\s+/).map(line=>cleanText(line.replace(/^\s*#+\s+/,'').replace(/<[^>]*>/g,' ')))
      .filter(line=>/[\p{L}\p{N}]/u.test(line));
    const summary=[...new Set(lines)].slice(0,3).map(line=>line.length>160?line.slice(0,159)+'…':line);
    return summary.length?summary:undefined;
  }catch { return; }
}

async function attachment(filePath:string, remaining:number) {
  if(!path.isAbsolute(filePath))throw new LearnUsError('SUBMISSION_FILE_UNAVAILABLE');
  try {
    const file=await open(filePath,'r');
    try {
      const {size}=await file.stat().then(stat=>{
        if(!stat.isFile())throw new LearnUsError('SUBMISSION_FILE_UNAVAILABLE');
        return stat;
      });
      if(size>remaining)throw new LearnUsError('SUBMISSION_FILE_TOO_LARGE');
      const buffer=Buffer.alloc(size);
      let offset=0;
      while(offset<size){
        const {bytesRead}=await file.read(buffer,offset,size-offset,offset);
        if(!bytesRead)throw new LearnUsError('SUBMISSION_FILE_UNAVAILABLE');
        offset+=bytesRead;
      }
      if((await file.stat()).size!==size)throw new LearnUsError('SUBMISSION_CHANGED');
      return {buffer,info:{path:filePath,name:path.basename(filePath),bytes:size,hash:createHash('sha256').update(buffer).digest('hex')}};
    } finally { await file.close(); }
  } catch(error) {
    if(error instanceof LearnUsError)throw error;
    throw new LearnUsError('SUBMISSION_FILE_UNAVAILABLE');
  }
}

async function assignmentPage(page:Page,cmid:number) {
  const response=await page.goto(assignmentUrl(cmid),{waitUntil:'domcontentloaded',timeout:30000});
  assertActiveSession(response?.status()??0,page.url());
  const html=await page.content();
  assertActiveSession(response?.status()??0,page.url(),html);
  if(response?.status()===404||response?.status()===410)throw new LearnUsError('NOT_FOUND');
  const target=learnUsUrl(page.url());
  if(!response?.ok()||target?.pathname!==assignPath||target.searchParams.get('id')!==String(cmid))
    throw new LearnUsError('ASSIGNMENT_SUBMISSION_UNAVAILABLE');
  return parseAssignment(html);
}

function submitted(status:AssignmentStatus) {
  return /^(?:submitted(?: for grading)?|제출\s*(?:완료(?:됨)?|했(?:습니다|음))|채점(?:을 위해|해야 할)\s*제출(?:됨|함|물)?)[.!。]?$/i.test(status.submissionStatus??'');
}

function draftStatus(status:AssignmentStatus|undefined):DraftStatus {
  if(!status)return 'unknown';
  const label=status.submissionStatus??'';
  if(/^(?:draft\b|임시\s*저장|제출\s*전)/i.test(label))return 'present';
  if(submitted(status)||/^(?:no (?:attempt|submissions?)|not submitted|제출\s*안\s*함|미제출|제출(?:물|한\s*내용)(?:이|가)?\s*없)/i.test(label))return 'absent';
  return 'unknown';
}

function revision(status:AssignmentStatus) {
  return JSON.stringify([status.title,status.submissionStatus,status.lastModified,status.gradingStatus,status.submissionFiles]);
}

async function assignmentForm(page:Page,cmid:number,action:string):Promise<Locator|undefined> {
  if(learnUsUrl(page.url())?.pathname!==assignPath)return;
  const input=`input[name="action"][value="${action}"]`;
  for(const form of await page.locator(`form:has(${input})`).all()){
    const valid=await form.evaluate((element,args)=>{
      try {
        const target=new URL(element.getAttribute('action')||location.href,document.baseURI);
        const id=element.querySelector<HTMLInputElement>('input[name="id"]')?.value;
        const window=element.getAttribute('target');
        const method=element.getAttribute('method')?.toLowerCase();
        return target.origin===args.origin&&target.pathname===args.pathname&&(id??target.searchParams.get('id'))===args.cmid&&
          (!target.searchParams.has('id')||target.searchParams.get('id')===args.cmid)&&(!window||window==='_self')&&
          (!args.requiresPost||method==='post');
      }catch { return false; }
    },{origin:ORIGIN,pathname:assignPath,cmid:String(cmid),requiresPost:action===save||action===confirm||action===remove});
    const control=form.locator(submitControl).first();
    if(valid&&await control.isVisible()&&await control.isEnabled())return form;
  }
}

async function clickSubmit(page:Page,form:Locator) {
  const button=form.locator(submitControl).first();
  if(await button.getAttribute('formaction')!==null||await button.getAttribute('formtarget')!==null||await button.getAttribute('formmethod')!==null)
    throw new LearnUsError('ASSIGNMENT_SUBMISSION_UNAVAILABLE');
  let expired=false;
  const observe=(response:import('playwright').Response)=>{
    if((response.request().isNavigationRequest()||learnUsUrl(response.url())?.pathname===assignPath)&&
      (response.status()===401||isLoginUrl(response.url())||isLoginUrl(response.headers().location??'')))expired=true;
  };
  page.on('response',observe);
  try {
    await button.click({timeout:15000});
  } finally {
    page.off('response',observe);
    if(expired||isLoginUrl(page.url()))throw new LearnUsError('SESSION_EXPIRED');
  }
  assertActiveSession(0,page.url(),await page.content());
}

function ownAssignmentAction(url:URL,cmid:number,action:string,userId?:string) {
  const targets=url.searchParams.getAll('userid');
  return url.origin===ORIGIN&&!url.username&&!url.password&&url.pathname===assignPath&&
    url.searchParams.getAll('id').join(',')===String(cmid)&&url.searchParams.getAll('action').join(',')===action&&
    (targets.length===0||targets.length===1&&targets[0]===userId)&&
    [...url.searchParams.keys()].every(key=>['id','action','userid','sesskey'].includes(key));
}

async function ownRemovalForm(form:Locator,cmid:number,action:string,userId?:string) {
  const {target,fields}=await form.evaluate(element=>({
    target:new URL(element.getAttribute('action')||location.href,document.baseURI).href,
    fields:[...new FormData(element as HTMLFormElement)].map(([key,value])=>[key,String(value)] as const),
  }));
  const url=new URL(target);
  for(const [key,value] of fields)url.searchParams.append(key,value);
  return ownAssignmentAction(url,cmid,action,userId);
}

async function removalControl(page:Page,cmid:number,userId?:string) {
  const review=await assignmentForm(page,cmid,reviewRemoval);
  if(review&&await ownRemovalForm(review,cmid,reviewRemoval,userId))return {review};
  const links=page.locator('a[href*="action=removesubmissionconfirm"]:visible');
  const choices:Locator[]=[];
  for(const link of await links.all()){
    const href=await link.getAttribute('href');
    if(href&&URL.canParse(href,page.url())&&ownAssignmentAction(new URL(href,page.url()),cmid,reviewRemoval,userId))choices.push(link);
  }
  if(choices.length===1)return {link:choices[0]};
}

async function removalConfirmation(page:Page,cmid:number,control:NonNullable<Awaited<ReturnType<typeof removalControl>>>,userId?:string) {
  if(control.review)await clickSubmit(page,control.review);
  else if(control.link){
    await control.link.click({timeout:10000});
    assertActiveSession(0,page.url(),await page.content());
  }
  const confirmation=await assignmentForm(page,cmid,remove);
  if(!confirmation||!await ownRemovalForm(confirmation,cmid,remove,userId))
    throw new LearnUsError('ASSIGNMENT_CANCELLATION_UNAVAILABLE');
  return confirmation;
}

function fileManager(form:Locator) {
  return form.locator('.filemanager').first();
}

function namedDraftFile(manager:Locator,name:string) {
  return manager.locator('.fp-filename').and(manager.getByText(name,{exact:true}));
}

async function repositoryMutation(page:Page,button:Locator,endpoint:string) {
  const [response]=await Promise.all([
    page.waitForResponse(response=>response.request().method()==='POST'&&learnUsUrl(response.url())?.pathname===endpoint,{timeout:15000}),
    button.click({timeout:15000}),
  ]);
  if(isLoginUrl(response.headers().location??''))throw new LearnUsError('SESSION_EXPIRED');
  assertActiveSession(response.status(),response.url());
  const body=await response.text();
  assertActiveSession(response.status(),response.url(),body);
  const result=await response.json().catch(()=>undefined);
  if(isSessionErrorCode(result?.errorcode)||isSessionErrorCode(result?.exception?.errorcode))throw new LearnUsError('SESSION_EXPIRED');
  if(!response.ok()||result?.error)throw new LearnUsError('SUBMISSION_VALIDATION_FAILED');
}

async function deleteDraftFile(page:Page,file:Locator) {
  await file.click({timeout:5000});
  const remove=page.locator('.fp-select:visible .fp-file-delete:visible');
  if(await remove.count()!==1)throw new LearnUsError('ASSIGNMENT_FILE_REPLACEMENT_UNAVAILABLE');
  await remove.click({timeout:5000});
  const confirm=page.locator('.fp-dlg-butconfirm:visible');
  if(await confirm.count()!==1)throw new LearnUsError('ASSIGNMENT_FILE_REPLACEMENT_UNAVAILABLE');
  await repositoryMutation(page,confirm,'/repository/draftfiles_ajax.php');
  await file.waitFor({state:'hidden',timeout:5000});
}

async function editForm(page:Page,cmid:number) {
  if(!await assignmentForm(page,cmid,edit)){
    const links=page.locator('a[href*="action=editsubmission"]:visible');
    const targets=await links.evaluateAll(items=>items.map(item=>(item as HTMLAnchorElement).href));
    if(!targets.some(target=>ownAssignmentAction(new URL(target),cmid,edit)))throw new LearnUsError('ASSIGNMENT_SUBMISSION_UNAVAILABLE');
  }
  const response=await page.goto(assignmentUrl(cmid)+'&action='+edit,{waitUntil:'domcontentloaded',timeout:30000});
  assertActiveSession(response?.status()??0,page.url());
  assertActiveSession(response?.status()??0,page.url(),await page.content());
  const form=response?.ok()?await assignmentForm(page,cmid,save):undefined;
  if(!form)throw new LearnUsError('ASSIGNMENT_SUBMISSION_UNAVAILABLE');
  return form;
}

async function requireInputs(form:Locator,input:{text?:string; files:Attachment[]}) {
  if(input.text!==undefined&&!await form.locator(textField).count())throw new LearnUsError('ASSIGNMENT_SUBMISSION_UNAVAILABLE');
  if(input.files.length&&!await fileManager(form).count()&&!await form.locator('input[type="file"]').count())
    throw new LearnUsError('ASSIGNMENT_SUBMISSION_UNAVAILABLE');
}

async function fillText(form:Locator,text:string) {
  const field=form.locator(textField).first();
  const id=await field.getAttribute('id');
  const editor=id?form.locator('.editor_atto_content[contenteditable], [contenteditable][role="textbox"]')
    .and(form.locator(`[id=${JSON.stringify(id+'editable')}]`)):undefined;
  if(editor&&await editor.isVisible()){await editor.fill(text);return;}
  const frame=await form.locator('iframe').all();
  for(const item of frame){
    if(id&&await item.getAttribute('id')===id+'_ifr'){
      await item.contentFrame().locator('body[contenteditable]').fill(text,{timeout:15000});
      return;
    }
  }
  const format=form.locator('[name$="[format]"]').first();
  if(await format.isVisible()&&await format.locator('option[value="2"]').count()){await format.selectOption('2');}
  else if(!await format.count()||await format.inputValue({timeout:1000})!=='2'){
    // The textarea's HTML format must submit the supplied string as text.
    text=text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replace(/\r?\n/g,'<br>');
  }
  await field.fill(text,{timeout:15000});
}

async function uploadFiles(page:Page,form:Locator,files:Upload[]) {
  if(!files.length)return;
  const manager=fileManager(form);
  if(!await manager.count()){
    await form.locator('input[type="file"]').first().setInputFiles(files,{timeout:15000});
    return;
  }
  for(const file of files){
    const listed=namedDraftFile(manager,file.name);
    if(await listed.count())throw new LearnUsError('SUBMISSION_FILE_CONFLICT');
    await manager.locator('.fp-btn-add').first().click({timeout:15000});
    const picker=page.locator('.file-picker:visible').last();
    const upload=picker.getByText(/^(?:Upload a file|파일\s*업로드|파일\s*올리기)$/i).first();
    await picker.waitFor({timeout:15000});
    if(await upload.isVisible())await upload.click({timeout:15000});
    await picker.locator('input[type="file"]').first().setInputFiles(file,{timeout:15000});
    await repositoryMutation(page,picker.locator('.fp-upload-btn').first(),'/repository/repository_ajax.php');
    await listed.first().waitFor({timeout:30000});
  }
}

async function statement(form:Locator) {
  const checkbox=form.locator(statementField).first();
  if(!await checkbox.isVisible())return;
  const label=await checkbox.evaluate(el=>Array.from((el as HTMLInputElement).labels??[]).map(node=>node.textContent).join(' '));
  return {checkbox,text:cleanText(label)};
}

export class AssignmentSubmission {
  private readonly plans=new Map<string,Plan>();
  private readonly sending=new Set<number>();
  constructor(private readonly auth:PlaywrightAuthManager) {}

  private async withPage<T>(run:(page:Page)=>Promise<T>) {
    const page=await (await this.auth.session.getContext()).newPage();
    try {
      await page.route('**/*',route=>route.request().method()!=='GET'&&new URL(route.request().url()).origin!==ORIGIN?route.abort():route.fallback());
      return await run(page);
    } finally { await page.close().catch(()=>undefined); }
  }

  private async change<T>(cmid:number,run:(page:Page)=>Promise<T>) {
    if(this.sending.has(cmid))throw new SubmissionError('SUBMISSION_IN_PROGRESS','unknown',cmid);
    this.sending.add(cmid);
    try {
      await this.auth.ensureAuthenticated();
      const account=this.auth.accountKey;
      return await this.auth.withSessionRetry(()=>{
        if(this.auth.accountKey!==account)throw new LearnUsError('SUBMISSION_CHANGED');
        return this.withPage(run);
      });
    }finally{this.sending.delete(cmid);}
  }

  async cancel(cmid:number) {
    let originalRevision:string|undefined;
    return this.change(cmid,async page=>{
      const current=await assignmentPage(page,cmid);
      const empty=(status:AssignmentStatus|undefined)=>!!status&&!submitted(status)&&draftStatus(status)==='absent'&&!status.submissionFiles?.length;
      const outcome=(status:AssignmentStatus|undefined,cancelled:boolean)=>({cmid,state:cancelled?'cancelled':'unverified',
        draftStatus:draftStatus(status),submissionStatus:status?.submissionStatus});
      const userId=extractOwnUserId(await page.content());
      const control=await removalControl(page,cmid,userId);
      if(!control){
        if(empty(current))return outcome(current,true);
        throw new LearnUsError('ASSIGNMENT_CANCELLATION_UNAVAILABLE');
      }
      if(originalRevision&&revision(current)!==originalRevision)throw new LearnUsError('SUBMISSION_CHANGED');
      originalRevision=revision(current);
      const form=await removalConfirmation(page,cmid,control,userId);
      try{await clickSubmit(page,form);}catch(error){rethrowAuthError(error);}
      const updated=await this.readStatus(page,cmid);
      return outcome(updated,empty(updated)&&!await removalControl(page,cmid,userId));
    });
  }

  async replaceFile(input:{cmid:number;currentFileName:string;filePath:string;acceptedStatement?:string}) {
    const {cmid,currentFileName,filePath,acceptedStatement}=input;
    const {info,buffer}=await attachment(filePath,maxBytes);
    const upload={name:info.name,mimeType:'application/octet-stream',buffer};
    let originalRevision:string|undefined,expectedFiles:string[]|undefined,saveStarted=false;
    return this.change(cmid,async page=>{
      const current=await assignmentPage(page,cmid);
      const outcome=async(status:AssignmentStatus|undefined)=>{
        const matches=status&&expectedFiles&&JSON.stringify([...(status.submissionFiles??[])].sort())===JSON.stringify(expectedFiles);
        const link=matches?submissionFileLinks(await page.content()).find(file=>file.name===info.name):undefined;
        let verified=false;
        if(link){
          const response=await page.request.get(link.url,{timeout:30000,maxRedirects:0}).catch(()=>undefined);
          if(response)try{
            assertActiveSession(response.status(),response.url());
            const size=Number(response.headers()['content-length']??info.bytes);
            if(response.ok()&&size===info.bytes)
              verified=createHash('sha256').update(await response.body()).digest('hex')===info.hash;
          }finally{await response.dispose();}
        }
        return {cmid,state:verified?'file_replaced':'unverified',draftStatus:draftStatus(status),submissionStatus:status?.submissionStatus,
          previousFileName:currentFileName,fileName:info.name,submissionFiles:status?.submissionFiles};
      };
      if(saveStarted){
        const result=await outcome(current);
        if(result.state==='file_replaced'||revision(current)!==originalRevision)return result;
      }
      if(originalRevision&&revision(current)!==originalRevision)throw new LearnUsError('SUBMISSION_CHANGED');
      originalRevision=revision(current);
      const form=await editForm(page,cmid).catch(error=>{
        rethrowAuthError(error);
        throw new LearnUsError('ASSIGNMENT_FILE_REPLACEMENT_UNAVAILABLE');
      });
      const manager=fileManager(form);
      if(!await manager.count()||!await manager.locator('.fp-btn-add').first().isVisible())
        throw new LearnUsError('ASSIGNMENT_FILE_REPLACEMENT_UNAVAILABLE');
      const declaration=await statement(form);
      if(declaration&&(!declaration.text||declaration.text!==acceptedStatement))
        return {cmid,state:'confirmation_required',draftStatus:draftStatus(current),submissionStatement:declaration.text};
      if(declaration)await declaration.checkbox.check();
      await manager.locator('.fp-filename').first().waitFor({state:'visible',timeout:5000}).catch(()=>undefined);
      const target=namedDraftFile(manager,currentFileName);
      if(!await target.count())throw new LearnUsError('SUBMISSION_ATTACHMENT_NOT_FOUND');
      if(await target.count()!==1||info.name!==currentFileName&&await namedDraftFile(manager,info.name).count())
        throw new LearnUsError('SUBMISSION_FILE_CONFLICT');
      const names=(await manager.locator('.fp-filename:visible').allTextContents()).map(name=>name.trim());
      expectedFiles=names.map(name=>name===currentFileName?info.name:name).sort();
      await deleteDraftFile(page,target);
      await uploadFiles(page,form,[upload]);
      saveStarted=true;
      try{await clickSubmit(page,form);}catch(error){rethrowAuthError(error);}
      if(await assignmentForm(page,cmid,save))throw new LearnUsError('SUBMISSION_VALIDATION_FAILED');
      return outcome(await this.readStatus(page,cmid));
    });
  }

  async prepare(input:SubmissionInput) {
    const {cmid,text,filePaths=[]}=input,files:Attachment[]=[];
    const previews:{name:string;sizeBytes:number;summary?:string[]}[]=[];
    let remaining=maxBytes;
    for(const filePath of filePaths){
      const {info,buffer}=await attachment(filePath,remaining);
      if(files.some(file=>file.name.toLowerCase()===info.name.toLowerCase()))throw new LearnUsError('SUBMISSION_FILE_CONFLICT');
      files.push(info);remaining-=info.bytes;
      previews.push({name:info.name,sizeBytes:info.bytes,summary:summaryLines(info.name,buffer)});
    }
    await this.auth.ensureAuthenticated();
    return this.auth.withSessionRetry(()=>this.withPage(async page=>{
      const current=await assignmentPage(page,cmid);
      if(submitted(current))throw new LearnUsError('ASSIGNMENT_SUBMISSION_UNAVAILABLE');
      const hasContent=text!==undefined||files.length>0;
      if(hasContent){
        if(await assignmentForm(page,cmid,submit))throw new LearnUsError('ASSIGNMENT_SUBMISSION_UNAVAILABLE');
        await requireInputs(await editForm(page,cmid),{text,files});
      }
      else if(!await assignmentForm(page,cmid,submit))throw new LearnUsError('ASSIGNMENT_SUBMISSION_UNAVAILABLE');
      const now=Date.now(),expires=now+planTtlSeconds*1000,accountKey=this.auth.accountKey;
      for(const [id,plan] of this.plans)if(plan.expires<=now||plan.accountKey!==accountKey)this.plans.delete(id);
      const submissionId=randomUUID();
      this.plans.set(submissionId,{cmid,text,files,accountKey,expires,revision:revision(current)});
      return {submissionId,cmid,title:current.title,submissionStatus:current.submissionStatus,mode:hasContent?'new_content':'existing_draft',
        files:previews,expiresAt:new Date(expires).toISOString(),expiresInSeconds:planTtlSeconds};
    }));
  }

  async send(submissionId:string,acceptedStatement?:string) {
    const plan=this.plans.get(submissionId);
    if(!plan||plan.expires<=Date.now())throw new SubmissionError('SUBMISSION_PLAN_EXPIRED_OR_UNKNOWN','unknown');
    const {cmid}=plan;
    if(this.sending.has(cmid))throw new SubmissionError('SUBMISSION_IN_PROGRESS','unknown');
    this.sending.add(cmid);
    try {
      await this.auth.ensureAuthenticated();
      const result=await this.auth.withSessionRetry(()=>this.withPage(async page=>{
        if(plan.accountKey!==this.auth.accountKey||plan.expires<=Date.now())
          throw new SubmissionError('SUBMISSION_PLAN_EXPIRED_OR_UNKNOWN','unknown');
        try {return await this.sendOnPage(page,plan,acceptedStatement);}
        catch(error){
          if(safeCode(error)==='SESSION_EXPIRED')
            throw new SubmissionError('SESSION_EXPIRED',plan.savedRevision?'present':'unknown',cmid);
          rethrowAuthError(error);
          const result=await this.verify(page,cmid).catch(verifyError=>{
            throw new SubmissionError(safeCode(verifyError),plan.savedRevision?'present':'unknown',cmid);
          });
          if(result.state==='submitted'&&safeCode(error)==='SUBMISSION_VALIDATION_FAILED')return result;
          throw new SubmissionError(safeCode(error),result.draftStatus,cmid);
        }
      }));
      this.plans.delete(submissionId);
      return result;
    }catch(error){
      if(safeCode(error)!=='AUTH_REQUIRED'&&safeCode(error)!=='SESSION_EXPIRED')this.plans.delete(submissionId);
      if(error instanceof SubmissionError)throw error;
      throw new SubmissionError(safeCode(error),plan.savedRevision?'present':'unknown',cmid);
    }finally {this.sending.delete(cmid);}
  }

  private async sendOnPage(page:Page,plan:Plan,acceptedStatement?:string) {
    const {cmid}=plan;
    let current=await assignmentPage(page,cmid);
    if(plan.expires<=Date.now())throw new LearnUsError('SUBMISSION_PLAN_EXPIRED_OR_UNKNOWN');
    if(submitted(current)&&(plan.saveStarted||plan.finalizationStarted))return this.outcome(cmid,current);
    if(plan.uncertainWrite)return this.outcome(cmid,current);
    if(submitted(current)||revision(current)!==(plan.savedRevision??plan.revision)){
      // The server may have saved before redirecting to sign-in. Only a draft we observed after saving may be finalized.
      if(!plan.savedRevision&&plan.saveStarted&&draftStatus(current)==='present')return this.outcome(cmid,current);
      throw new LearnUsError('SUBMISSION_CHANGED');
    }

    const hasContent=plan.text!==undefined||plan.files.length>0;
    if(hasContent&&!plan.savedRevision){
      const uploads:Upload[]=[];
      let remaining=maxBytes;
      for(const file of plan.files){
        const {info,buffer}=await attachment(file.path,remaining);
        if(info.hash!==file.hash)throw new LearnUsError('SUBMISSION_CHANGED');
        uploads.push({name:file.name,buffer,mimeType:'application/octet-stream'});remaining-=info.bytes;
      }
      if(await assignmentForm(page,cmid,submit))throw new LearnUsError('SUBMISSION_CHANGED');
      const form=await editForm(page,cmid);
      await requireInputs(form,plan);
      const declaration=await statement(form);
      if(declaration&&(!declaration.text||declaration.text!==acceptedStatement))
        return {cmid,state:'confirmation_required',draftStatus:draftStatus(current),submissionStatement:declaration.text,submissionStatus:current.submissionStatus};
      if(declaration)await declaration.checkbox.check();
      if(plan.text!==undefined)await fillText(form,plan.text);
      try { await uploadFiles(page,form,uploads); }
      catch(error) {
        if(error instanceof LearnUsError)throw error;
        throw new LearnUsError('SUBMISSION_VALIDATION_FAILED');
      }
      plan.saveStarted=true;
      if(!await this.clickWrite(page,form,plan))return this.verify(page,cmid);
      if(await assignmentForm(page,cmid,save))throw new LearnUsError('SUBMISSION_VALIDATION_FAILED');
      if(await assignmentForm(page,cmid,submit)){
        const saved=parseAssignment(await page.content());
        if(draftStatus(saved)==='present'&&revision(saved)!==plan.revision)plan.savedRevision=revision(saved);
      }
      const checked=await this.readStatus(page,cmid);
      if(!checked)return this.outcome(cmid,undefined);
      current=checked;
    }
    if(submitted(current))return this.outcome(cmid,current);
    const submitForm=await assignmentForm(page,cmid,submit);
    if(!submitForm)return this.outcome(cmid,current);
    if(hasContent&&(revision(current)===plan.revision||plan.savedRevision&&revision(current)!==plan.savedRevision))
      return this.outcome(cmid,current);
    if(hasContent)plan.savedRevision=revision(current);
    plan.finalizationStarted=true;
    if(!await this.clickWrite(page,submitForm,plan))return this.verify(page,cmid);
    const confirmation=await assignmentForm(page,cmid,confirm);
    if(confirmation){
      const declaration=await statement(confirmation);
      if(declaration&&(!declaration.text||declaration.text!==acceptedStatement))
        return {cmid,state:'draft_saved',draftStatus:'present' as const,submissionStatus:current.submissionStatus,submissionStatement:declaration.text};
      if(declaration)await declaration.checkbox.check();
      if(!await this.clickWrite(page,confirmation,plan))return this.verify(page,cmid);
    }
    return this.verify(page,cmid);
  }

  private outcome(cmid:number,current:AssignmentStatus|undefined) {
    return {cmid,state:current&&submitted(current)?'submitted':'unverified',draftStatus:draftStatus(current),
      submissionStatus:current?.submissionStatus,lastModified:current?.lastModified};
  }

  private async clickWrite(page:Page,form:Locator,plan:Plan) {
    try{await clickSubmit(page,form);return true;}
    catch(error){
      rethrowAuthError(error);
      plan.uncertainWrite=true;
      return false;
    }
  }

  private async readStatus(page:Page,cmid:number) {
    return assignmentPage(page,cmid).catch(error=>{rethrowAuthError(error);return undefined;});
  }

  private async verify(page:Page,cmid:number) {
    return this.outcome(cmid,await this.readStatus(page,cmid));
  }
}
