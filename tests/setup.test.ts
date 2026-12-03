import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, expect, it, vi } from 'vitest';
import { SetupCredentialProvider } from '../src/auth/CredentialProvider.js';
import { PlaywrightAuthManager } from '../src/auth/PlaywrightAuthManager.js';
import { LearnUsClient } from '../src/client/LearnUsClient.js';
import { VideoPlayback } from '../src/client/VideoPlayback.js';
import { parseCourseContext } from '../src/parser/learning.js';
import { documentsFolder, envFilePath, parseEnvDocument, patchEnvDocument } from '../src/setup/EnvFile.js';
import { Setup } from '../src/setup/Setup.js';
import { SetupSettings } from '../src/setup/Settings.js';
import { SetupTerminal } from '../src/setup/Terminal.js';
import { createServer } from '../src/tools/index.js';

// Real ACL checks start PowerShell for each status call on hosted Windows runners.
vi.setConfig({testTimeout:process.platform==='win32'?30000:5000});

vi.mock('../src/setup/EnvFile.js',async importOriginal=>
  (await import('./support/env-file.js')).fixtureFileAccess(await importOriginal<typeof import('../src/setup/EnvFile.js')>()));

const fixtureId='synthetic-private-id',fixturePassword='synthetic #"\'\\ password';
const directories:string[]=[];
afterEach(async()=>{
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(directory=>rm(directory,{recursive:true,force:true})));
});

async function fixture(env:NodeJS.ProcessEnv={},terminal?:SetupTerminal) {
  const root=await mkdtemp(path.join(os.tmpdir(),'learnus-setup-'));
  directories.push(root);
  const configPath=path.join(root,'.env'),settingsEnv:NodeJS.ProcessEnv={XDG_CONFIG_HOME:root,...env};
  const settings=new SetupSettings(configPath,settingsEnv);
  const provider=new SetupCredentialProvider(settings);
  const auth=new PlaywrightAuthManager(provider,undefined,()=>settings.get('autoReloginEnabled'));
  const login=vi.spyOn(auth,'ensureAuthenticated').mockImplementation(async()=>{await provider.getCredentials();});
  const clear=vi.spyOn(auth,'clearSession').mockResolvedValue();
  const setup=new Setup(settings,auth,terminal),client=new LearnUsClient(auth,{settings});
  return {root,configPath,settingsEnv,settings,provider,auth,login,clear,setup,client};
}

async function connected(f:Awaited<ReturnType<typeof fixture>>,form=false,approved=true) {
  const server=createServer(f.client,f.setup),host=new Client({name:'setup-fixture',version:'1'},{capabilities:form?{elicitation:{form:{}}}:{}});
  const elicited=vi.fn();
  if(form)host.setRequestHandler(ElicitRequestSchema,request=>{
    elicited(request.params);
    return {action:'accept',content:{confirm:approved}};
  });
  const [a,b]=InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await host.connect(b);
  const call=async(name:string,args:Record<string,unknown>={})=>{
    const result=await host.callTool({name,arguments:args});
    const body=Array.isArray(result.content)?result.content.find(item=>item.type==='text')?.text??'{}':'{}';
    return {result,value:body.startsWith('{')?JSON.parse(body):body};
  };
  return {call,elicited,close:async()=>{await host.close();await server.close();}};
}

it('selects platform profiles, override locations and XDG Documents without using the working directory',()=>{
  expect(envFilePath({APPDATA:'C:\\Test\\Profile'},'win32','C:\\Test')).toBe('C:\\Test\\Profile\\LearnUS-MCP\\.env');
  expect(envFilePath({},'darwin','/Users/test')).toBe('/Users/test/Library/Application Support/LearnUS-MCP/.env');
  expect(envFilePath({XDG_CONFIG_HOME:'/xdg'},'linux','/home/test')).toBe('/xdg/learnus-mcp/.env');
  expect(envFilePath({},'linux','/home/test')).toBe('/home/test/.config/learnus-mcp/.env');
  expect(envFilePath({LEARNUS_ENV_FILE:'~/test.env'},'linux','/home/test')).toBe('/home/test/test.env');
  const home=os.homedir();
  expect(documentsFolder(home,true,undefined,'XDG_DOCUMENTS_DIR="$HOME/Personal Docs"')).toBe(path.join(home,'Personal Docs'));
});

it('preserves .env comments, inline comments, quoting, ordering and CRLF when editing only selected values',()=>{
  const original="# account\r\nLEARNUS_PASSWORD='old # literal' # note\r\n\r\n# downloads\r\nLEARNUS_LOOKUP_DAYS=14\r\nUNKNOWN=keep\r\n";
  const updated=patchEnvDocument(original,{LEARNUS_PASSWORD:fixturePassword,LEARNUS_LOOKUP_DAYS:'21'});
  const parsed=parseEnvDocument(updated);
  expect(parsed.values.get('LEARNUS_PASSWORD')).toBe(fixturePassword);
  expect(updated).toBe(original.replace("'old # literal'",JSON.stringify(fixturePassword)).replace('=14','=21'));
  expect(parseEnvDocument('LEARNUS_PASSWORD="line\nLEARNUS_ID=fake"\nLEARNUS_ID=actual').values.get('LEARNUS_ID')).toBe('actual');
  expect(parseEnvDocument(patchEnvDocument('LEARNUS_PASSWORD=old\nLEARNUS_PASSWORD=new\n',{LEARNUS_PASSWORD:''})).values.get('LEARNUS_PASSWORD')).toBe('');
});

it('reports unconfigured settings, gates data before auth, and reloads CLI changes from disk',async()=>{
  const f=await fixture(),host=await connected(f);
  try{
    expect((await host.call('learnus_get_setup_status')).value).toMatchObject({
      setupRequired:true,configLocation:f.configPath,precedence:['env','.env','default'],settings:{
        id:{configured:false,value:null},defaultLookupDays:{value:14,source:'default'},defaultPlaybackMode:{value:'visible'},
      },
    });
    expect((await host.call('learnus_list_courses')).value).toMatchObject({error:'SETUP_REQUIRED',message:expect.stringContaining('npx learnus-mcp setup')});
    expect(f.login).not.toHaveBeenCalled();
    await writeFile(f.configPath,'LEARNUS_ID=fixture\nLEARNUS_PASSWORD=fixture\n',{mode:0o600});
    expect((await host.call('learnus_get_setup_status')).value.setupRequired).toBe(false);
    expect(await f.provider.getCredentials()).toEqual({id:'fixture',password:'fixture'});
  }finally{await host.close();}
});

it('reports the launched setup terminal once and continues when the account appears on disk',async()=>{
  const open=vi.fn(async()=>true);
  const terminal=new SetupTerminal(async()=>[{file:'terminal-fixture',args:['setup']}],open);
  const f=await fixture({},terminal),host=await connected(f);
  try{
    expect((await host.call('learnus_get_setup_status')).value).toMatchObject({setupRequired:true});
    expect(open).not.toHaveBeenCalled();
    const responses=await Promise.all([host.call('learnus_list_courses'),host.call('learnus_auth_status')]);
    for(const {value} of responses)expect(value).toMatchObject({
      error:'SETUP_REQUIRED',terminalLaunched:true,command:expect.stringContaining(' setup'),
    });
    expect((await host.call('learnus_configure',{defaultLookupDays:21})).value).toMatchObject({
      setupRequired:true,terminalLaunched:true,
    });
    expect(open).toHaveBeenCalledOnce();
    expect(f.login).not.toHaveBeenCalled();
    await f.settings.saveAccount(fixtureId,fixturePassword);
    expect((await host.call('learnus_get_setup_status')).value.setupRequired).toBe(false);
    await expect(f.setup.requireConfigured()).resolves.toBeUndefined();
  }finally{await host.close();}
});

it.each(['\n','\r\n'])('migrates JSON settings while preserving existing .env values and line endings (%j)',async eol=>{
  const f=await fixture(),legacy=path.join(f.root,'config.json');
  await writeFile(legacy,JSON.stringify({defaultLookupDays:8,defaultPlaybackMode:'headless',language:'ko'}));
  const original=['# Keep this','LEARNUS_LOOKUP_DAYS=33',''].join(eol);
  await writeFile(f.configPath,original);
  await f.settings.load();
  const migrated=await readFile(f.configPath,'utf8');
  expect(migrated).toBe(original+'LEARNUS_PLAYBACK_MODE=headless'+eol+'LEARNUS_LANGUAGE=ko'+eol);
  expect(f.settings.get('defaultLookupDays')).toBe(33);
  expect(f.settings.get('defaultPlaybackMode')).toBe('headless');
  await expect(stat(legacy)).rejects.toMatchObject({code:'ENOENT'});
  await f.settings.load();
  expect(await readFile(f.configPath,'utf8')).toBe(migrated);
},30000);

it('reports broad file permissions and secures permissions when it writes the file',async()=>{
  const f=await fixture();
  await writeFile(f.configPath,'LEARNUS_LOOKUP_DAYS=21\n',{mode:0o644});
  if(process.platform!=='win32')await chmod(f.configPath,0o644);
  expect((await f.setup.status()).warnings).toContain('ENV_FILE_PERMISSIONS_OPEN');
  await f.settings.update({defaultLookupDays:5});
  expect((await f.setup.status()).warnings).toEqual([]);
  if(process.platform!=='win32')expect((await stat(f.configPath)).mode&0o777).toBe(0o600);
},30000);

it('reports unknown and invalid keys, masks both credentials, and honors env precedence',async()=>{
  const env={LEARNUS_ID:'external-id',LEARNUS_PASSWORD:'external-password',LEARNUS_LOOKUP_DAYS:'22',LEARNUS_PLAYBACK_MODE:'bad'};
  const f=await fixture(env);
  await writeFile(f.configPath,'LEARNUS_ID=fixture\nLEARNUS_PASSWORD=fixture-password\nLEARNUS_LOOKUP_DAYS=9\nLEARNUS_PLAYBACK_MODE=headless\nUNKNOWN=bad\n');
  const status=await f.setup.status();
  expect(status).toMatchObject({setupRequired:false,invalidEnvironment:['LEARNUS_PLAYBACK_MODE','UNKNOWN'],settings:{
    id:{configured:true,source:'env',value:'********'},password:{configured:true,source:'env',value:'********'},
    defaultLookupDays:{value:22,source:'env'},defaultPlaybackMode:{value:'headless',source:'.env'},
  }});
  expect(JSON.stringify(status)).not.toMatch(/external-id|external-password|fixture-password/);
  expect(await f.provider.getCredentials()).toEqual({id:'external-id',password:'external-password'});
  delete f.settingsEnv.LEARNUS_PASSWORD;
  expect(await f.provider.getCredentials()).toEqual({id:'fixture',password:'fixture-password'});
});

it('accepts only non-sensitive config arguments, updates settings live, and requires confirmation to clear credentials',async()=>{
  const f=await fixture(),host=await connected(f);
  try{
    const missing=path.join(f.root,'missing');
    expect((await host.call('learnus_configure',{downloadRoot:missing})).value.error).toBe('INVALID_DOWNLOAD_ROOT');
    expect((await host.call('learnus_configure',{browserExecutablePath:missing})).value.error).toBe('INVALID_BROWSER_EXECUTABLE');
    const invalid=await host.call('learnus_configure',{password:fixturePassword});
    expect(invalid.result.isError).toBe(true);
    expect(JSON.stringify(invalid.result)).not.toContain(fixturePassword);
    await f.settings.saveAccount(fixtureId,fixturePassword);
    const result=await host.call('learnus_configure',{downloadRoot:f.root,defaultLookupDays:8,folderStructure:'course'});
    expect(result.value).toMatchObject({settings:{defaultLookupDays:{value:8,source:'.env'}}});
    expect((await f.provider.getCredentials()).password).toBe(fixturePassword);
    expect((await host.call('learnus_reset_credentials')).value.reason).toBe('confirmation_required');
    expect((await host.call('learnus_reset_credentials',{confirm:true})).value).toMatchObject({reset:true,setupRequired:true});
    const disk=await readFile(f.configPath,'utf8');
    expect(disk.replace(/\r\n/g,'\n')).toContain('LEARNUS_ID=\nLEARNUS_PASSWORD=\n');
    expect(disk).not.toContain('\r\n');
    expect(disk).toContain('LEARNUS_LOOKUP_DAYS=8');
    expect(disk+JSON.stringify(result)).not.toContain(fixtureId);
    expect(f.clear).toHaveBeenCalledOnce();
  }finally{await host.close();}
},30000);

it('uses supported elicitation only to confirm deletion and honors rejection',async()=>{
  const f=await fixture();
  await f.settings.saveAccount(fixtureId,fixturePassword);
  const host=await connected(f,true,false);
  try{
    expect((await host.call('learnus_reset_credentials',{confirm:true})).value).toMatchObject({reset:false,reason:'confirmation_required'});
    expect(host.elicited.mock.calls[0][0]).toMatchObject({mode:'form',requestedSchema:{properties:{confirm:{type:'boolean'}}}});
    expect(f.clear).not.toHaveBeenCalled();
    expect(f.settings.account().pair).toBeDefined();
  }finally{await host.close();}
});

it('applies video settings immediately and adjusts visible to headless on Linux without a display',async()=>{
  const f=await fixture({DISPLAY:'',WAYLAND_DISPLAY:''}),open=vi.spyOn(VideoPlayback.prototype,'open').mockResolvedValue({mode:'headless'} as never);
  vi.spyOn(f.client,'courseContext').mockResolvedValue(parseCourseContext(
    '<div class="course-content"><li class="activity modtype_vod" id="module-8">Video</li></div>','7'));
  expect(f.settings.playbackMode('visible','linux')).toBe('headless');
  expect(f.settings.playbackMode('visible','darwin')).toBe('visible');
  const withDisplay=await fixture({DISPLAY:':2',WAYLAND_DISPLAY:''});
  expect(withDisplay.settings.playbackMode('visible','linux')).toBe('visible');
  await f.settings.update({defaultPlaybackMode:'headless',defaultPlaybackSpeed:2});
  await f.client.watchVideo({courseId:'7',videoId:'8'});
  expect(open).toHaveBeenLastCalledWith('7','8',2,'headless',process.platform!=='linux');
  const fallback=await f.client.watchVideo({courseId:'7',videoId:'8',mode:'visible'});
  if(process.platform==='linux')expect(fallback).toMatchObject({requestedMode:'visible',modeAdjustedReason:'no_display'});
});

it('clears the previous account session when the CLI replaces credentials on disk',async()=>{
  const f=await fixture();
  await f.settings.saveAccount('initial-fixture','initial-value');
  await f.setup.requireConfigured();
  await writeFile(f.configPath,'LEARNUS_ID=replaced-fixture\nLEARNUS_PASSWORD=replaced-value\n');
  await f.setup.requireConfigured();
  expect(f.clear).toHaveBeenCalledOnce();
  expect(await f.provider.getCredentials()).toEqual({id:'replaced-fixture',password:'replaced-value'});
});
