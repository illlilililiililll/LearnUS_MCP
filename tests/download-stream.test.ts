import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {mkdtemp,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {request} from 'node:https';
import {FileClient} from '../src/client/FileClient.js';
import type {CourseContextIndex} from '../src/models/Learning.js';
import {SetupSettings} from '../src/setup/Settings.js';
vi.mock('node:https',()=>({request:vi.fn()}));
vi.mock('../src/setup/EnvFile.js',async importOriginal=>
  (await import('./support/env-file.js')).fixtureFileAccess(await importOriginal<typeof import('../src/setup/EnvFile.js')>()));
const roots:string[]=[];
afterEach(async()=>{vi.unstubAllEnvs();vi.clearAllMocks();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const course:CourseContextIndex={courseId:'7',semester:{year:2026,term:2,source:'learnus'},activities:[],videos:[],weeks:[],audienceContext:[],fetchedAt:0,warnings:[]};
function response(status:number,headers:Record<string,string>,content=''){
  const stream=Object.assign(Readable.from([Buffer.from(content)]),{statusCode:status,headers});
  vi.mocked(request).mockImplementationOnce(((_url:unknown,_options:unknown,callback:(stream:unknown)=>void)=>{
    const req=Object.assign(new EventEmitter(),{setTimeout:vi.fn(),end:()=>{callback(stream);},destroy:vi.fn()});return req;
  }) as never);return stream;
}
function registered(settings?:SetupSettings){const files=new FileClient(settings),ref=files.register('https://ys.learnus.org/pluginfile.php/1/mod_assign/introattachment/0/example.pdf?forcedownload=1','example.pdf','assignment','7');return {files,ref};}
it('rejects an external redirect before requesting its cookies or body',async()=>{
  const {files,ref}=registered(),cookies=vi.fn(async()=>[]),stream=response(303,{location:'https://outside.example/pluginfile.php/1/file'});
  await expect(files.download(ref.fileId,{cookies} as never,course)).rejects.toThrow('ENDPOINT_UNAVAILABLE');
  expect(request).toHaveBeenCalledTimes(1);expect(cookies).toHaveBeenCalledTimes(1);expect(stream.destroyed).toBe(true);
});
it.each([
  [401,{},''],
  [303,{location:'https://infra.yonsei.ac.kr/sso/PmSSOService'},''],
  [200,{'content-type':'text/html'},'<form action="/login/index.php"><input name="password"></form>'],
] as [number,Record<string,string>,string][])('detects expired download responses without writing a file (%s)',async(status,headers,body)=>{
  const {files,ref}=registered(),cookies=vi.fn(async()=>[]),stream=response(status,headers,body);
  await expect(files.download(ref.fileId,{cookies} as never,course)).rejects.toMatchObject({code:'SESSION_EXPIRED'});
  expect(cookies).toHaveBeenCalledTimes(1);
  expect(stream.destroyed).toBe(true);
});
it('limits streamed bytes even without Content-Length and removes partial files',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'learnus-stream-'));roots.push(root);vi.stubEnv('LEARNUS_DOWNLOAD_ROOT',root);vi.stubEnv('LEARNUS_MAX_DOWNLOAD_BYTES','3');
  const {files,ref}=registered(),stream=response(200,{'content-type':'application/pdf','content-disposition':'attachment; filename="example.pdf"'},'oversized');
  await expect(files.download(ref.fileId,{cookies:async()=>[]} as never,course)).rejects.toThrow('DOWNLOAD_TOO_LARGE');
  const entries=await readdir(root,{recursive:true,withFileTypes:true});expect(entries.some(entry=>entry.isFile())).toBe(false);expect(stream.destroyed).toBe(true);
});
it('disposes a binary response when local directory creation fails',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'learnus-setup-'));roots.push(root);const blocked=path.join(root,'file');await writeFile(blocked,'synthetic');vi.stubEnv('LEARNUS_DOWNLOAD_ROOT',blocked);
  const {files,ref}=registered(),stream=response(200,{'content-type':'application/pdf','content-disposition':'attachment; filename="example.pdf"'},'ok');
  await expect(files.download(ref.fileId,{cookies:async()=>[]} as never,course)).rejects.toThrow();expect(stream.destroyed).toBe(true);
});
it('uses the configured download root and course folder on the next download',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'learnus-configured-download-'));roots.push(root);
  const settings=new SetupSettings(path.join(root,'.env'),{XDG_CONFIG_HOME:root});
  const {files,ref}=registered(settings);
  await settings.update({downloadRoot:root,folderStructure:'course'});
  response(200,{'content-type':'application/pdf','content-disposition':'attachment; filename="example.pdf"'},'ok');
  const result=await files.download(ref.fileId,{cookies:async()=>[]} as never,course);
  expect(result.path).toBe(path.join(root,'course (course-7)','example.pdf'));
});
