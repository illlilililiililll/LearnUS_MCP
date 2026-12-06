import { readFile, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { PlaywrightAuthManager } from '../src/auth/PlaywrightAuthManager.js';
import { LearnUsClient } from '../src/client/LearnUsClient.js';
import { parseCourseContext } from '../src/parser/learning.js';
import { createServer } from '../src/tools/index.js';
import { LearnUsError } from '../src/errors.js';

// Each case drives real Chromium through several page loads; hosted CI runners are slower than local machines.
// Shared CI runners occasionally stall a whole Chromium page; retry once there instead of masking it with a longer timeout.
const BROWSER_TEST_TIMEOUT={timeout:process.env.CI?45000:15000,retry:process.env.CI?1:0};

const origin='https://ys.learnus.org';
const assignment='/mod/assign/view.php';
const cmid=70;
let browser:Browser;
beforeAll(async()=>{browser=await chromium.launch({headless:true});});
afterAll(async()=>{await browser?.close();});

const form=(action:string,controls:string,method='post',target=assignment)=>
  `<form method="${method}" action="${target}" ${action==='savesubmission'?'enctype="multipart/form-data"':''}>
  <input type="hidden" name="id" value="${cmid}"><input type="hidden" name="action" value="${action}">
  ${controls}<button name="submitbutton" type="submit">Continue</button></form>`;
const textEditor='<textarea name="onlinetext_editor[text]"></textarea><input type="hidden" name="onlinetext_editor[format]" value="2">';

type ExpiryStep='before_submit'|'save_rejected'|'after_save'|'confirm_committed'|'save_unconfirmed';
async function assignmentHarness(options:{draft?:boolean;picker?:boolean;foreign?:boolean;failFinal?:boolean;expire?:ExpiryStep;failRenewal?:boolean}={}) {
  const context=await browser.newContext(),auth=new PlaywrightAuthManager({getCredentials:vi.fn()});
  const renew=vi.fn(async()=>{
    if(options.failRenewal&&renew.mock.calls.length===1)throw new LearnUsError('AUTH_CHALLENGE_REQUIRED');
    auth.session.generation++;
  });
  vi.spyOn(auth,'ensureAuthenticated').mockImplementation(async generation=>{if(generation!==undefined)await renew();});
  vi.spyOn(auth.session,'getContext').mockResolvedValue(context);
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:context.request} as never);
  const posts:{action:string;body:string}[]=[];
  let state='new';
  let armed=false,expired=false;
  const expires=(step:ExpiryStep)=>{
    if(!armed||expired||options.expire!==step)return false;
    expired=true;
    return true;
  };
  const statement='이 과제는 본인의 작업입니다.';
  const picker=`<div class="filemanager"><button class="fp-btn-add" type="button">Add…</button><div class="files"></div></div>
    <div class="file-picker" hidden><button type="button">Upload a file</button><input type="file"><button type="button" class="fp-upload-btn">Upload this file</button></div>
    <script>
    document.querySelector('.fp-btn-add').onclick=()=>document.querySelector('.file-picker').hidden=false;
    document.querySelector('.fp-upload-btn').onclick=async()=>{
      const picker=document.querySelector('.file-picker'), input=picker.querySelector('input');
      const data=new FormData();data.append('repo_upload_file',input.files[0]);
      if(!(await fetch('/repository/repository_ajax.php?action=upload',{method:'POST',body:data})).ok)return;
      const file=document.createElement('span');file.className='fp-filename';file.textContent=input.files[0].name;
      document.querySelector('.files').append(file);picker.hidden=true;
    };
    </script>`;
  await context.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==origin)return route.abort();
    if(url.pathname==='/login/index.php')return route.fulfill({contentType:'text/html',body:'<input name="password">'});
    if(url.pathname==='/repository/repository_ajax.php'){
      posts.push({action:'upload',body:request.postData()??''});
      return route.fulfill({json:{ok:true}});
    }
    if(url.pathname!==assignment)return route.abort();
    const response=(body:string)=>route.fulfill({contentType:'text/html; charset=utf-8',body});
    const loginRedirect=()=>route.fulfill({status:303,headers:{location:origin+'/login/index.php'}});
    const view=()=>{
      const statuses:{[key:string]:string}={new:'제출 안 함',draft:'Draft (not submitted)',submitted:'제출 완료'};
      const control=state==='new'?form('editsubmission','','get'):state==='draft'?form('submit',''):'';
      return response(`<h2>테스트 과제</h2><div class="submissionstatustable"><table>
        <tr><th>제출 상태</th><td>${statuses[state]}</td></tr></table></div>${control}`);
    };
    if(request.method()==='POST'){
      const raw=request.postData()??'',action=raw.match(/name="action"\r\n\r\n(\w+)/)?.[1]??new URLSearchParams(raw).get('action')??'';
      posts.push({action,body:raw});
      if(action==='savesubmission'){
        if(expires('save_rejected'))return loginRedirect();
        state=options.draft?'draft':'submitted';
        if(expires('save_unconfirmed'))return loginRedirect();
        return view();
      }
      if(action==='submit')return response(form('confirmsubmit','<label><input type="checkbox" name="submissionstatement">'+statement+'</label>'));
      if(action==='confirmsubmit'){
        if(options.failFinal)return route.fulfill({status:503,contentType:'text/html',body:'Temporarily unavailable'});
        state='submitted';
        if(expires('confirm_committed'))return loginRedirect();
        return view();
      }
      return route.fulfill({status:400});
    }
    if(expires('before_submit')||state==='draft'&&expires('after_save'))
      return route.fulfill({status:401,contentType:'text/html',body:'Unauthorized'});
    if(url.searchParams.get('action')==='editsubmission')return response(form('savesubmission',textEditor+
      (options.picker?picker:'<input type="file" name="attachment" multiple>'),'post',options.foreign?'https://example.invalid/collect':assignment));
    return view();
  });
  return {context,client:new LearnUsClient(auth),posts,statement,renew,arm:()=>{armed=true;}};
}

it('previews three lines then submits the exact file and text using the assignment form',async()=>{
  const {context,client,posts}=await assignmentHarness();
  const root=await mkdtemp(path.join(tmpdir(),'learnus-submission-')),file=path.join(root,'report.txt');
  const supplied='연구 목적\n실험 방법\n결과 분석\n참고 자료';
  const host=new Client({name:'submissions',version:'1'}),server=createServer(client);
  const [serverTransport,hostTransport]=InMemoryTransport.createLinkedPair();
  const call=async(name:string,args:Record<string,unknown>)=>{
    const result=await host.callTool({name,arguments:args});
    expect(result.isError).not.toBe(true);
    return JSON.parse(Array.isArray(result.content)?result.content.find(part=>part.type==='text')?.text??'{}':'{}');
  };
  try{
    await server.connect(serverTransport);
    await host.connect(hostTransport);
    await writeFile(file,supplied);
    const plan=await call('learnus_prepare_assignment_submission',{cmid,text:'<angle> & 본문',filePaths:[file]});
    expect(plan).toMatchObject({title:'테스트 과제',mode:'new_content',expiresInSeconds:600,files:[{name:'report.txt',summary:['연구 목적','실험 방법','결과 분석']}]});
    expect(Date.parse(plan.expiresAt)).toBeGreaterThan(Date.now());
    expect(posts).toEqual([]);
    const result=await call('learnus_submit_assignment',{submissionId:plan.submissionId});
    expect(result).toMatchObject({cmid,state:'submitted',draftStatus:'absent',submissionStatus:'제출 완료'});
    expect(posts.map(post=>post.action)).toEqual(['savesubmission']);
    expect(posts[0].body).toContain('filename="report.txt"');
    expect(posts[0].body).toContain('<angle> & 본문');
    expect(posts[0].body).toContain('결과 분석');
    await expect(client.submitAssignment(plan.submissionId)).rejects.toMatchObject({code:'SUBMISSION_PLAN_EXPIRED_OR_UNKNOWN'});
  }finally{await host.close();await server.close();await context.close();await rm(file,{force:true});await rmdir(root);}
},BROWSER_TEST_TIMEOUT);

it('uploads through the Moodle file picker and finalizes the saved draft after the site declaration is provided',async()=>{
  const {context,client,posts,statement}=await assignmentHarness({draft:true,picker:true});
  const root=await mkdtemp(path.join(tmpdir(),'learnus-picker-')),file=path.join(root,'notes.txt');
  try{
    await writeFile(file,'제출할 보고서');
    const prepared=await client.prepareAssignmentSubmission({cmid,filePaths:[file]});
    expect(await client.submitAssignment(prepared.submissionId)).toMatchObject({state:'draft_saved',draftStatus:'present',submissionStatement:statement});
    expect(posts.map(post=>post.action)).toEqual(['upload','savesubmission','submit']);
    expect(posts[0].body).toContain('제출할 보고서');
    await expect(client.prepareAssignmentSubmission({cmid,filePaths:[file]})).rejects.toMatchObject({code:'ASSIGNMENT_SUBMISSION_UNAVAILABLE'});
    const existing=await client.prepareAssignmentSubmission({cmid});
    expect(existing.mode).toBe('existing_draft');
    expect(await client.submitAssignment(existing.submissionId,statement)).toMatchObject({state:'submitted'});
    expect(posts.map(post=>post.action)).toEqual(['upload','savesubmission','submit','submit','confirmsubmit']);
  }finally{await context.close();await rm(file,{force:true});await rmdir(root);}
},BROWSER_TEST_TIMEOUT);

it('reports the remaining draft after a failed final submission and rejects an expired plan without a second write',async()=>{
  const {context,client,posts,statement}=await assignmentHarness({draft:true,failFinal:true});
  try{
    const first=await client.prepareAssignmentSubmission({cmid,text:'제출 본문'});
    expect(await client.submitAssignment(first.submissionId,statement)).toMatchObject({
      state:'unverified',draftStatus:'present',submissionStatus:'Draft (not submitted)',
    });
    expect(posts.map(post=>post.action)).toEqual(['savesubmission','submit','confirmsubmit']);
    const second=await client.prepareAssignmentSubmission({cmid});
    const clock=vi.spyOn(Date,'now').mockReturnValue(Date.parse(second.expiresAt));
    try{
      await expect(client.submitAssignment(second.submissionId,statement))
        .rejects.toMatchObject({code:'SUBMISSION_PLAN_EXPIRED_OR_UNKNOWN',draftStatus:'unknown'});
    }finally{clock.mockRestore();}
    expect(posts).toHaveLength(3);
  }finally{await context.close();}
},BROWSER_TEST_TIMEOUT);

it('rejects a changed file and an off-origin submission form before sending any data',async()=>{
  const live=await assignmentHarness(),foreign=await assignmentHarness({foreign:true});
  const root=await mkdtemp(path.join(tmpdir(),'learnus-changed-')),file=path.join(root,'report.txt');
  try{
    await writeFile(file,'One');
    const prepared=await live.client.prepareAssignmentSubmission({cmid,filePaths:[file]});
    await writeFile(file,'Two');
    await expect(live.client.submitAssignment(prepared.submissionId)).rejects.toMatchObject({code:'SUBMISSION_CHANGED'});
    await expect(foreign.client.prepareAssignmentSubmission({cmid,text:'fixture'})).rejects.toMatchObject({code:'ASSIGNMENT_SUBMISSION_UNAVAILABLE'});
    expect([...live.posts,...foreign.posts]).toEqual([]);
  }finally{await Promise.all([live.context.close(),foreign.context.close()]);await rm(file,{force:true});await rmdir(root);}
},BROWSER_TEST_TIMEOUT);

it.each([
  ['before_submit',['savesubmission','submit','confirmsubmit']],
  ['save_rejected',['savesubmission','savesubmission','submit','confirmsubmit']],
  ['after_save',['savesubmission','submit','confirmsubmit']],
  ['confirm_committed',['savesubmission','submit','confirmsubmit']],
] as [ExpiryStep,string[]][])('continues the same submission after one re-login at %s',async(expire,writes)=>{
  const {context,client,posts,statement,renew,arm}=await assignmentHarness({draft:true,expire});
  try{
    const plan=await client.prepareAssignmentSubmission({cmid,text:'작성한 답안'});
    arm();
    expect(await client.submitAssignment(plan.submissionId,statement)).toMatchObject({state:'submitted',draftStatus:'absent'});
    expect(renew).toHaveBeenCalledOnce();
    expect(posts.map(post=>post.action)).toEqual(writes);
    await expect(client.submitAssignment(plan.submissionId)).rejects.toMatchObject({code:'SUBMISSION_PLAN_EXPIRED_OR_UNKNOWN'});
  }finally{await context.close();}
},BROWSER_TEST_TIMEOUT);

it('keeps the prepared submission ID after re-login fails',async()=>{
  const {context,client,posts,statement,renew,arm}=await assignmentHarness({draft:true,expire:'before_submit',failRenewal:true});
  try{
    const plan=await client.prepareAssignmentSubmission({cmid,text:'작성한 답안'});
    arm();
    await expect(client.submitAssignment(plan.submissionId,statement)).rejects.toMatchObject({code:'AUTH_REQUIRED',cmid,draftStatus:'unknown'});
    expect(renew).toHaveBeenCalledOnce();
    expect(posts).toEqual([]);
    expect(await client.submitAssignment(plan.submissionId,statement)).toMatchObject({state:'submitted'});
    expect(posts.map(post=>post.action)).toEqual(['savesubmission','submit','confirmsubmit']);
  }finally{await context.close();}
},BROWSER_TEST_TIMEOUT);

it('does not replay a save or finalize a draft when the save redirected to login before verification',async()=>{
  const {context,client,posts,statement,renew,arm}=await assignmentHarness({draft:true,expire:'save_unconfirmed'});
  try{
    const plan=await client.prepareAssignmentSubmission({cmid,text:'작성한 답안'});
    arm();
    expect(await client.submitAssignment(plan.submissionId,statement)).toMatchObject({state:'unverified',draftStatus:'present'});
    expect(renew).toHaveBeenCalledOnce();
    expect(posts.map(post=>post.action)).toEqual(['savesubmission']);
  }finally{await context.close();}
},BROWSER_TEST_TIMEOUT);

async function editableSubmission(options:{locked?:boolean;foreignOwner?:boolean;failUpload?:boolean}={}){
  const context=await browser.newContext(),auth=new PlaywrightAuthManager({getCredentials:vi.fn()});
  vi.spyOn(auth,'ensureAuthenticated').mockResolvedValue();
  vi.spyOn(auth.session,'getContext').mockResolvedValue(context);
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:context.request} as never);
  const originalText='기존 제출 본문';
  let onlineText=originalText;
  let submitted=true,files=new Map([['old.txt','previous contents'],['keep.txt','keep this']]);
  let draft=new Map(files);
  const actions:string[]=[];
  const plugin='/pluginfile.php/8/assignsubmission_file/submission_files/12/';
  const marker='<script>M.cfg={userid:41,sesskey:"fixture"}</script><a href="/login/logout.php">Logout</a>';
  const view=()=>marker+'<h2>Editable assignment</h2><table class="submissionstatustable">'+
    '<tr><th>Submission status</th><td>'+(submitted?'Submitted for grading':'No attempt')+'</td></tr><tr><th>File submissions</th><td>'+
    [...files].map(([name])=>'<a href="'+plugin+encodeURIComponent(name)+'">'+name+'</a>').join(' ')+
    '</td></tr></table>'+(options.locked||!submitted?'':
      '<a href="'+assignment+'?id='+cmid+'&action=editsubmission">Edit submission</a>'+
      form('removesubmissionconfirm','','get'));
  const editor=()=>form('savesubmission','<textarea name="onlinetext_editor[text]">'+onlineText+'</textarea>'+
    `<div class="filemanager"><button class="fp-btn-add" type="button">Add…</button><div class="files">
    ${[...draft.keys()].map(name=>'<button type="button" class="fp-filename">'+name+'</button>').join('')}</div></div>
    <div class="fp-select" hidden><button type="button" class="fp-file-delete">Delete</button></div>
    <div hidden id="confirm-delete"><button type="button" class="fp-dlg-butconfirm">OK</button></div>
    <div class="file-picker" hidden><button type="button">Upload a file</button><input type="file"><button type="button" class="fp-upload-btn">Upload this file</button></div>
    <script>
      let selected;
      const files=document.querySelector('.files'), select=document.querySelector('.fp-select'), confirm=document.querySelector('#confirm-delete'),
        picker=document.querySelector('.file-picker');
      files.onclick=event=>{
        if(event.target.matches('.fp-filename')){selected=event.target;select.hidden=false;}
      };
      select.querySelector('button').onclick=()=>{select.hidden=true;confirm.hidden=false;};
      confirm.querySelector('button').onclick=async()=>{
        const response=await fetch('/repository/draftfiles_ajax.php?action=delete',{method:'POST',body:JSON.stringify(selected.textContent)});
        if(response.ok){selected.remove();confirm.hidden=true;}
      };
      document.querySelector('.fp-btn-add').onclick=()=>picker.hidden=false;
      picker.querySelector('.fp-upload-btn').onclick=async()=>{
        const input=picker.querySelector('input'), data=new FormData();data.append('repo_upload_file',input.files[0]);
        if(!(await fetch('/repository/repository_ajax.php?action=upload',{method:'POST',body:data})).ok)return;
        const file=document.createElement('button');file.type='button';file.className='fp-filename';file.textContent=input.files[0].name;
        files.append(file);picker.hidden=true;
      };
    </script>`);
  vi.spyOn(context.request,'get').mockImplementation(async value=>{
    const url=new URL(String(value)),isFile=url.pathname.startsWith(plugin);
    if(!isFile&&url.pathname!==assignment)throw new Error('UNEXPECTED_FIXTURE_REQUEST');
    const body=Buffer.from(isFile?files.get(decodeURIComponent(url.pathname.slice(plugin.length)))??'':view());
    return {ok:()=>true,status:()=>200,url:()=>url.href,text:async()=>body.toString(),body:async()=>body,
      headers:()=>({'content-type':isFile?'application/octet-stream':'text/html','content-length':String(body.length)}),
      dispose:async()=>undefined} as never;
  });
  await context.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url()),data=request.postData()??'';
    if(url.origin!==origin)return route.abort();
    const response=(body:string)=>route.fulfill({contentType:'text/html; charset=utf-8',body});
    if(url.pathname==='/repository/draftfiles_ajax.php'){
      actions.push('delete');
      draft.delete(JSON.parse(data));
      return route.fulfill({json:{ok:true}});
    }
    if(url.pathname==='/repository/repository_ajax.php'){
      actions.push('upload');
      if(options.failUpload)return route.fulfill({status:400,json:{error:'Upload rejected'}});
      const file=data.match(/filename="([^"]+)"\r\n[^\r\n]+\r\n\r\n([\s\S]*?)\r\n--/);
      if(!file)return route.fulfill({status:400});
      draft.set(file[1],file[2]);
      return route.fulfill({json:{ok:true}});
    }
    if(url.pathname!==assignment)return route.abort();
    const action=request.method()==='GET'?url.searchParams.get('action'):
      data.match(/name="action"\r\n\r\n(\w+)/)?.[1]??new URLSearchParams(data).get('action');
    if(action==='removesubmissionconfirm'){
      actions.push('review');
      return response(form('removesubmission','<input name="userid" type="hidden" value="'+(options.foreignOwner?99:41)+'">'));
    }
    if(action==='removesubmission'){
      actions.push('cancel');
      submitted=false;
      files.clear();
      return response(view());
    }
    if(action==='editsubmission'){draft=new Map(files);return response(editor());}
    if(action==='savesubmission'){
      actions.push('save');
      onlineText=data.match(/name="onlinetext_editor\[text\]"\r\n\r\n([^\r\n]+)/)?.[1]??'';
      files=new Map(draft);
    }
    return response(view());
  });
  return {context,client:new LearnUsClient(auth),actions,snapshot:()=>({files:[...files],onlineText})};
}

it('cancels only the current user’s submission and reports repeated cancellation without another write',async()=>{
  const own=await editableSubmission(),foreign=await editableSubmission({foreignOwner:true}),locked=await editableSubmission({locked:true});
  try{
    expect(await own.client.cancelAssignmentSubmission(cmid)).toMatchObject({state:'cancelled',draftStatus:'absent',submissionStatus:'No attempt'});
    expect(await own.client.cancelAssignmentSubmission(cmid)).toMatchObject({state:'cancelled'});
    expect(own.actions).toEqual(['review','cancel']);
    expect(own.snapshot().files).toEqual([]);
    for(const fixture of [foreign,locked])
      await expect(fixture.client.cancelAssignmentSubmission(cmid)).rejects.toMatchObject({code:'ASSIGNMENT_CANCELLATION_UNAVAILABLE'});
    expect(foreign.actions).toEqual(['review']);
    expect(locked.actions).toEqual([]);
  }finally{await Promise.all([own.context.close(),foreign.context.close(),locked.context.close()]);}
},BROWSER_TEST_TIMEOUT);

it.each(['old.txt','new.txt'])('replaces one attachment with %s and verifies stored content',async name=>{
  const {context,client,actions,snapshot}=await editableSubmission();
  const root=await mkdtemp(path.join(tmpdir(),'learnus-replace-')),file=path.join(root,name);
  try{
    await writeFile(file,'new contents');
    expect((await client.getAssignment(cmid)).submissionFiles).toEqual(['old.txt','keep.txt']);
    const result=await client.replaceAssignmentFile({cmid,currentFileName:'old.txt',filePath:file});
    expect(result).toMatchObject({state:'file_replaced',submissionStatus:'Submitted for grading',fileName:name,submissionFiles:['keep.txt',name]});
    expect(actions).toEqual(['delete','upload','save']);
    expect(snapshot()).toEqual({files:[['keep.txt','keep this'],[name,'new contents']],onlineText:'기존 제출 본문'});
    expect((await client.getAssignment(cmid)).submissionFiles).toEqual(['keep.txt',name]);
  }finally{await context.close();await rm(file,{force:true});await rmdir(root);}
},BROWSER_TEST_TIMEOUT);

it('retains all submitted files when replacement upload fails',async()=>{
  const {context,client,actions,snapshot}=await editableSubmission({failUpload:true});
  const root=await mkdtemp(path.join(tmpdir(),'learnus-replace-failure-')),file=path.join(root,'new.txt');
  try{
    await writeFile(file,'new contents');
    await expect(client.replaceAssignmentFile({cmid,currentFileName:'old.txt',filePath:file})).rejects.toMatchObject({code:'SUBMISSION_VALIDATION_FAILED'});
    expect(actions).toEqual(['delete','upload']);
    expect(snapshot()).toEqual({files:[['old.txt','previous contents'],['keep.txt','keep this']],onlineText:'기존 제출 본문'});
  }finally{await context.close();await rm(file,{force:true});await rmdir(root);}
},BROWSER_TEST_TIMEOUT);

it.each([2,1] as const)('plays the actual video at %sx using available controls and reads attendance separately',async expectedRate=>{
  const context=await browser.newContext(),auth=new PlaywrightAuthManager({getCredentials:vi.fn()});
  const renew=vi.spyOn(auth,'ensureAuthenticated').mockImplementation(async generation=>{
    if(generation!==undefined)auth.session.generation++;
  });
  vi.spyOn(auth.session,'openPlaybackContext').mockResolvedValue(context);
  vi.spyOn(auth.session,'getContext').mockResolvedValue(context);
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:context.request} as never);
  const client=new LearnUsClient(auth);
  const course=parseCourseContext('<div class="course-content" data-semester="2026-2"><div class="activity modtype_vod" id="module-11"><span class="instancename">테스트 영상</span></div></div>','7');
  vi.spyOn(client,'courseContext').mockResolvedValue(course);
  let actualEnd=false;
  let videoRequests=0;
  const sample=await readFile(new URL('./fixtures/sample-playback.webm',import.meta.url));
  const report=(recognized:boolean)=>`<table class="user_progress_table"><tr><th>주</th><th>강의 자료</th><th>출석인정 요구시간</th><th>총 학습시간</th><th>출석</th><th>주차 출석</th></tr>
    <tr><td>1</td><td><a href="/mod/vod/view.php?id=11">테스트 영상</a></td><td>00:03</td><td>${recognized?'00:03':'00:00'}</td><td>${recognized?'O':'X'}</td><td>${recognized?'O':'X'}</td></tr></table>`;
  const get=vi.spyOn(context.request,'get').mockImplementation(async url=>{
    const wrapper=expectedRate===2&&new URL(String(url)).pathname.endsWith('/progress.php');
    return {url:()=>String(url),ok:()=>true,status:()=>200,
      text:async()=>wrapper?'<iframe src="./user_progress_a.php?id=7"></iframe>':report(actualEnd),
      dispose:async()=>undefined} as never;
  });
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(url.pathname==='/login/index.php')return route.fulfill({contentType:'text/html',body:'<input name="password">'});
    if(url.pathname==='/mod/vod/view.php'){
      videoRequests++;
      if(expectedRate===2&&videoRequests===1)return route.fulfill({status:401,contentType:'text/html',body:'Unauthorized'});
      return route.fulfill({contentType:'text/html; charset=utf-8',
        body:'<a target="_blank" href="/mod/vod/player.php?id=11">동영상 보기</a>'});
    }
    if(url.pathname==='/mod/vod/player.php')return route.fulfill({contentType:'text/html; charset=utf-8',body:`
      <video src="/fixture.webm" controls></video><button id="play">Play</button>
      ${expectedRate===2?'<button id="rate" aria-label="Playback speed">Speed</button><button id="two" hidden>2×</button>':''}
      <script>
      const video=document.querySelector('video');
      document.querySelector('#play').onclick=()=>video.play();
      if(document.querySelector('#rate')){
        document.querySelector('#rate').onclick=()=>document.querySelector('#two').hidden=false;
        document.querySelector('#two').onclick=()=>video.playbackRate=2;
      }
      video.onended=()=>fetch('/fixture-ended');
      </script>`});
    if(url.pathname==='/fixture.webm')return route.fulfill({contentType:'video/webm',body:sample});
    if(url.pathname==='/fixture-ended'){actualEnd=true;return route.fulfill({status:204});}
    return route.abort();
  });
  try{
    const before=await client.getVideoAttendance({courseId:'7',videoId:'11',refresh:true});
    expect(before.items[0].attendanceStatus).toBe('not_attended');
    const started=await client.watchVideo({courseId:'7',videoId:'11',speed:2,mode:'visible'});
    expect(started).toMatchObject({mode:'visible',state:'playing',playbackRate:expectedRate,requestedSpeed:2});
    expect(videoRequests).toBe(expectedRate===2?2:1);
    expect(renew.mock.calls.filter(([generation])=>generation!==undefined)).toHaveLength(expectedRate===2?1:0);
    expect(actualEnd).toBe(false);
    await expect(client.watchVideo({courseId:'7',videoId:'11'})).rejects.toMatchObject({code:'VIDEO_PLAYBACK_IN_PROGRESS'});
    await expect.poll(()=>actualEnd,{timeout:7000}).toBe(true);
    const after=await client.getVideoAttendance({courseId:'7',videoId:'11',refresh:true});
    expect(after.items[0]).toMatchObject({state:'completed',attendanceStatus:'attended',officiallyRecognized:true});
    expect(after.playback).toMatchObject({state:'ended',playbackRate:expectedRate});
    expect(get).toHaveBeenCalledTimes(expectedRate===2?4:2);
    if(expectedRate===2){
      await context.pages().find(tab=>tab.url().includes('/mod/vod/player.php'))!.close();
      await expect.poll(async()=>(await client.getVideoAttendance({courseId:'7',videoId:'11'})).playback?.state).toBe('window_closed');
      expect(await client.watchVideo({courseId:'7',videoId:'11',mode:'visible'})).toMatchObject({state:'playing'});
    }
  }finally{await context.close();}
},BROWSER_TEST_TIMEOUT);

it('finishes real headless playback, closes its pages and reads attendance independently',async()=>{
  const context=await browser.newContext(),auth=new PlaywrightAuthManager({getCredentials:vi.fn()});
  await context.addCookies([{name:'MoodleSession',value:'cookie-private-fixture',url:origin}]);
  vi.spyOn(auth,'ensureAuthenticated').mockResolvedValue();
  const open=vi.spyOn(auth.session,'openPlaybackContext').mockResolvedValue(context);
  vi.spyOn(auth.session,'getContext').mockResolvedValue(context);
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:context.request} as never);
  const client=new LearnUsClient(auth);
  const course=parseCourseContext(
    '<div class="course-content"><li class="activity modtype_vod" id="module-11"><span class="instancename">영상</span>'+
    '<span class="autocompletion"><img src="/completion-auto-y"></span></li>'+
    '<li class="activity modtype_vod" id="module-12"><span class="instancename">미지원</span></li></div>','7');
  vi.spyOn(client,'courseContext').mockResolvedValue(course);
  const sample=await readFile(new URL('./fixtures/sample-playback.webm',import.meta.url));
  const report='<table><tr><th>학습활동</th><th>출석인정 요구시간</th><th>출석 여부</th></tr>'+
    '<tr><td><a href="/mod/vod/view.php?id=11">영상</a></td><td>00:03</td><td>X</td></tr></table>';
  const get=vi.spyOn(context.request,'get').mockImplementation(async url=>({
    url:()=>String(url),ok:()=>true,status:()=>200,text:async()=>report,dispose:async()=>undefined,
  }) as never);
  let mediaRequests=0;
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(url.pathname==='/mod/vod/view.php'){
      const playable=url.searchParams.get('id')==='11';
      return route.fulfill({contentType:'text/html; charset=utf-8',body:playable?`
        <script>setTimeout(()=>{const frame=document.createElement('iframe');frame.src='/mod/vod/player.php?id=11';document.body.append(frame);},300)</script>`:'<main>Unsupported player</main>'});
    }
    if(url.pathname==='/mod/vod/player.php')return route.fulfill({contentType:'text/html; charset=utf-8',body:`
      <video src="/fixture.webm?signature=private-fixture"></video>
      <button onclick="document.querySelector('video').playbackRate=2">2×</button>`});
    if(url.pathname==='/fixture.webm'){mediaRequests++;return route.fulfill({contentType:'video/webm',body:sample});}
    return route.abort();
  });
  try{
    const courseId='7',videoId='11';
    expect(course.videos[0].completionState).toBe('complete');
    expect((await client.getVideoAttendance({courseId,videoId})).items[0].attendanceStatus).toBe('not_attended');
    const first=await client.watchVideo({courseId,videoId,speed:2,mode:'headless'});
    expect(open).toHaveBeenCalledWith('headless');
    expect(first).toMatchObject({mode:'headless',state:'playing',playbackRate:2});
    expect(first.startup).toMatchObject({sessionCookiesPresent:true,playerDetected:true,mediaRequestCount:expect.any(Number)});
    expect(await context.pages()[0].frameLocator('iframe').locator('video').evaluate(video=>(video as HTMLVideoElement).muted)).toBe(true);
    expect(mediaRequests).toBeGreaterThan(0);
    await expect.poll(()=>context.pages().length,{timeout:8000}).toBe(0);
    const finished=await client.getVideoAttendance({courseId,videoId});
    expect(get).toHaveBeenCalledTimes(2);
    expect(finished.playback).toMatchObject({state:'ended',mode:'headless',positionSeconds:3,durationSeconds:3,
      mediaSources:[{origin,kind:'stream'}]});
    expect(finished.items[0]).toMatchObject({attendanceRequiredSeconds:3,attendanceStatus:'not_attended',officiallyRecognized:false});
    expect(JSON.stringify(finished)).not.toContain('private-fixture');
    await client.watchVideo({courseId,videoId,mode:'headless'});
    expect(await client.watchVideo({courseId,videoId,action:'stop'})).toMatchObject({state:'stopped'});
    expect(context.pages()).toHaveLength(0);
    expect(await client.watchVideo({courseId,videoId:'12',mode:'headless'})).toMatchObject({
      mode:'visible',state:'waiting_for_user',headlessFailure:{reason:'player_not_detected',startup:{playerDetected:false,mediaRequestCount:0}},
    });
    await client.watchVideo({courseId,videoId:'12',action:'stop'});
    expect(context.pages()).toHaveLength(0);
  }finally{await context.close();}
},25000);

it.each(['session_cookies_missing','no_media_requests','autoplay_blocked'] as const)('reports %s and opens the visible player',async reason=>{
  const headless=await browser.newContext(),visible=await browser.newContext();
  const auth=new PlaywrightAuthManager({getCredentials:vi.fn()});
  const open=vi.spyOn(auth.session,'openPlaybackContext').mockImplementation(async mode=>mode==='headless'?headless:visible);
  const client=new LearnUsClient(auth);
  vi.spyOn(client,'courseContext').mockResolvedValue(parseCourseContext(
    '<div class="course-content"><li class="activity modtype_vod" id="module-11"><span class="instancename">Video</span></li></div>','7'));
  if(reason!=='session_cookies_missing')await headless.addCookies([{name:'MoodleSession',value:'private-fixture-cookie',url:origin}]);
  await headless.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<video></video>'+
    (reason==='autoplay_blocked'?'<script>document.querySelector("video").play=()=>Promise.reject(new DOMException("denied","NotAllowedError"));</script>':'')}));
  await visible.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<video></video>'}));
  try {
    const result=await client.watchVideo({courseId:'7',videoId:'11',mode:'headless'});
    expect(result).toMatchObject({mode:'visible',state:'waiting_for_user',headlessFailure:{reason,startup:{
      sessionCookiesPresent:reason!=='session_cookies_missing',playerDetected:reason!=='session_cookies_missing',mediaRequestCount:0,
    }}});
    expect(open.mock.calls).toEqual([['headless'],['visible']]);
    expect(headless.pages()).toHaveLength(0);
    expect(visible.pages()).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('private-fixture-cookie');
  }finally{await headless.close();await visible.close();}
},BROWSER_TEST_TIMEOUT);

it('retains the headless failure when a visible fallback cannot open',async()=>{
  const context=await browser.newContext(),auth=new PlaywrightAuthManager({getCredentials:vi.fn()});
  await context.addCookies([{name:'MoodleSession',value:'fixture',url:origin}]);
  await context.route('**/*',route=>route.fulfill({status:503,body:'Player page unavailable'}));
  vi.spyOn(auth.session,'openPlaybackContext').mockResolvedValueOnce(context).mockRejectedValueOnce(new Error('private browser error'));
  const client=new LearnUsClient(auth);
  vi.spyOn(client,'courseContext').mockResolvedValue(parseCourseContext(
    '<div class="course-content"><li class="activity modtype_vod" id="module-11"></li></div>','7'));
  try{
    const result=await client.watchVideo({courseId:'7',videoId:'11',mode:'headless'});
    expect(result).toMatchObject({mode:'headless',state:'failed',reason:'player_page_unavailable',fallbackError:'VIDEO_WINDOW_UNAVAILABLE'});
    expect(JSON.stringify(result)).not.toContain('private browser error');
    expect(context.pages()).toHaveLength(0);
  }finally{await context.close();}
},BROWSER_TEST_TIMEOUT);
