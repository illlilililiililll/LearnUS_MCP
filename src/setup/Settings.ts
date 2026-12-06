import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { LearnUsError } from '../errors.js';
import { atomicWrite, documentsFolder, envFilePath, envPermissionsOpen, expandHome, optionalRead, parseEnvDocument, patchEnvDocument, platformPaths, windowsDocuments } from './EnvFile.js';

export const settingsSchema=z.object({
  downloadRoot:z.string().min(1).refine(value=>path.isAbsolute(expandHome(value))).describe('Existing writable download directory, using an absolute path or ~.'),
  folderStructure:z.enum(['semester/course','course']).describe('Group downloads by semester then course, or by course only.'),
  defaultLookupDays:z.number().int().min(1).max(90).describe('Days ahead for the default weekly coursework query, from 1 to 90.'),
  defaultPlaybackMode:z.enum(['visible','headless']).describe('Default video playback mode.'),
  defaultPlaybackSpeed:z.union([z.literal(1),z.literal(2)]).describe('Default requested video playback speed.'),
  autoReloginEnabled:z.boolean().describe('Whether to automatically restore expired LearnUs sessions.'),
  loginMode:z.enum(['auto','http','browser']).describe('LearnUs login method. Auto tries HTTP and falls back for an unsupported SSO page.'),
  language:z.literal('ko').describe('LearnUs interface language.'),
  cacheTtlSeconds:z.number().int().min(0).max(86400).nullable().describe('Cache lifespan in seconds. Zero disables it. Null restores per-tool defaults.'),
  browserExecutablePath:z.string().min(1).refine(path.isAbsolute).nullable().describe('Absolute path to the user-selected Chromium executable. Null restores the bundled browser.'),
}).partial();
export type SettingsPatch=z.infer<typeof settingsSchema>;
type Settings=Required<SettingsPatch>;
type Key=keyof Settings;
type Source='env'|'.env'|'default';

const envKeys:Record<Key,readonly [string,...string[]]>={
  downloadRoot:['LEARNUS_DOWNLOAD_ROOT'],folderStructure:['LEARNUS_FOLDER_STRUCTURE'],
  defaultLookupDays:['LEARNUS_LOOKUP_DAYS','LEARNUS_DEFAULT_LOOKUP_DAYS'],
  defaultPlaybackMode:['LEARNUS_PLAYBACK_MODE','LEARNUS_DEFAULT_PLAYBACK_MODE'],
  defaultPlaybackSpeed:['LEARNUS_PLAYBACK_SPEED','LEARNUS_DEFAULT_PLAYBACK_SPEED'],
  autoReloginEnabled:['LEARNUS_AUTO_RELOGIN','LEARNUS_AUTO_RELOGIN_ENABLED'],loginMode:['LEARNUS_LOGIN_MODE'],
  language:['LEARNUS_LANGUAGE'],cacheTtlSeconds:['LEARNUS_CACHE_TTL_SECONDS'],
  browserExecutablePath:['LEARNUS_BROWSER_PATH','LEARNUS_BROWSER_EXECUTABLE_PATH'],
};
const keys=Object.keys(envKeys) as Key[];
const accountKeys=['LEARNUS_ID','LEARNUS_PASSWORD'] as const;
const known=new Set([...Object.values(envKeys).flat(),...accountKeys,'LEARNUS_ENV_FILE','LEARNUS_CACHE_ENABLED',
  'LEARNUS_MAX_DOWNLOAD_BYTES','LEARNUS_MAX_CONCURRENT_REQUESTS','LEARNUS_COURSE_CONTEXT_OVERRIDES','LEARNUS_INTEGRATION','LEARNUS_DOWNLOAD_INTEGRATION']);
const numberKeys:Key[]=['defaultLookupDays','defaultPlaybackSpeed','cacheTtlSeconds'];
const template=async()=>(await readFile(new URL('../../.env.example',import.meta.url),'utf8')).replace(/\r\n/g,'\n');
export const defaultSettings:Settings={
  downloadRoot:path.join(documentsFolder(),'LearnUS'),folderStructure:'semester/course',
  defaultLookupDays:14,defaultPlaybackMode:'visible',defaultPlaybackSpeed:1,autoReloginEnabled:true,loginMode:'auto',
  language:'ko',cacheTtlSeconds:null,browserExecutablePath:null,
};

function rawValue(key:Key,raw:string) {
  if(numberKeys.includes(key))return /^\d+$/.test(raw)?Number(raw):NaN;
  if(key==='autoReloginEnabled')return /^(?:1|true|on)$/i.test(raw)?true:/^(?:0|false|off)$/i.test(raw)?false:raw;
  return raw;
}
function settingsEnv(patch:SettingsPatch):Record<string,string> {
  return Object.fromEntries(Object.entries(patch).map(([key,value])=>[envKeys[key as Key][0],value==null?'':String(value)]));
}

async function validatePaths(input:SettingsPatch) {
  if(input.downloadRoot)try{
    const root=expandHome(input.downloadRoot);
    if(!(await stat(root)).isDirectory())throw new Error();
    const probe=await mkdtemp(path.join(root,'.learnus-write-'));
    await rmdir(probe);
  }catch{throw new LearnUsError('INVALID_DOWNLOAD_ROOT');}
  if(input.browserExecutablePath)try{
    if(!(await stat(input.browserExecutablePath)).isFile()||
      process.platform==='win32'&&path.extname(input.browserExecutablePath).toLowerCase()!=='.exe')throw new Error();
    await access(input.browserExecutablePath,constants.X_OK);
  }catch{throw new LearnUsError('INVALID_BROWSER_EXECUTABLE');}
}

export class SetupSettings {
  private document=parseEnvDocument('');
  private pending:Promise<unknown>=Promise.resolve();
  private configIssue?:'INVALID_CONFIG_FILE'|'CONFIG_UNAVAILABLE';
  private hasFile=false;
  private downloadDefault=defaultSettings.downloadRoot;
  private readonly legacyFiles:string[];
  constructor(readonly location=envFilePath(),private readonly env:NodeJS.ProcessEnv=process.env,
    legacyFiles=[path.join(path.dirname(location),'config.json')],private readonly resolveWindowsDocuments=false) {
    this.legacyFiles=legacyFiles;
  }

  async load() {
    if(process.platform==='linux'){
      const directory=this.env.XDG_CONFIG_HOME||path.join(os.homedir(),'.config');
      const locations=await optionalRead(path.join(directory,'user-dirs.dirs')).catch(()=>undefined);
      this.downloadDefault=path.join(documentsFolder(os.homedir(),true,this.env.XDG_DOCUMENTS_DIR,locations),'LearnUS');
    }
    if(process.platform==='win32'&&this.resolveWindowsDocuments){
      const folder=await windowsDocuments();
      if(folder)this.downloadDefault=path.join(folder,'LearnUS');
    }
    try{
      let current=await optionalRead(this.location);
      for(const file of new Set(this.legacyFiles)){
        if(path.resolve(file)===path.resolve(this.location))continue;
        const legacy=await optionalRead(file);
        if(legacy===undefined)continue;
        const parsed=settingsSchema.strict().safeParse(JSON.parse(legacy));
        if(!parsed.success){this.configIssue='INVALID_CONFIG_FILE';continue;}
        const base=current??await template();
        const entries=parseEnvDocument(current??'').values;
        const changes=Object.fromEntries(Object.entries(settingsEnv(parsed.data)).filter(([key])=>!entries.has(key)));
        if(current===undefined||Object.keys(changes).length){
          current=patchEnvDocument(base,changes);
          await atomicWrite(this.location,current,'private');
        }
        await unlink(file);
      }
    }catch(error){this.configIssue=error instanceof SyntaxError?'INVALID_CONFIG_FILE':'CONFIG_UNAVAILABLE';}
    await this.refresh();
  }

  async refresh() {
    try{
      const text=await optionalRead(this.location);
      this.hasFile=text!==undefined;
      this.document=parseEnvDocument(text??'');
    }catch{this.configIssue='CONFIG_UNAVAILABLE';this.document=parseEnvDocument('');}
  }

  private resolve<K extends Key>(key:K):{value:Settings[K];source:Source;variable?:string;invalid:string[]} {
    const invalid:string[]=[];
    let selected:{value:Settings[K];source:Source;variable:string}|undefined;
    for(const source of ['env','.env'] as const){
      const read=(name:string)=>source==='env'?this.env[name]:this.document.values.get(name);
      if(key==='cacheTtlSeconds'&&read('LEARNUS_CACHE_ENABLED')==='0')selected??={value:0 as Settings[K],source,variable:'LEARNUS_CACHE_ENABLED'};
      for(const variable of envKeys[key]){
        const raw=read(variable);
        if(raw===undefined||raw==='')continue;
        const parsed=settingsSchema.shape[key].safeParse(rawValue(key,raw));
        if(!parsed.success||parsed.data===undefined){invalid.push(variable);continue;}
        const value=key==='downloadRoot'?raw==='~/Documents/LearnUS'?this.downloadDefault:expandHome(String(parsed.data)):parsed.data;
        selected??={value:value as Settings[K],source,variable};
      }
    }
    return selected?{...selected,invalid}:{value:(key==='downloadRoot'?this.downloadDefault:defaultSettings[key]) as Settings[K],source:'default',invalid};
  }

  get<K extends Key>(key:K):Settings[K] {return this.resolve(key).value;}

  account() {
    const env=accountKeys.map(key=>this.env[key]),file=accountKeys.map(key=>this.document.values.get(key));
    const source=env.every(Boolean)?'env':file.every(Boolean)?'.env':null;
    const pair=source==='env'?env:source==='.env'?file:undefined;
    const stored=file.some(Boolean)||accountKeys.some(key=>this.document.invalid.has(key));
    return {source,pair:pair as [string,string]|undefined,stored,incomplete:env.some(Boolean)&&!env.every(Boolean)};
  }

  playbackMode(requested:'visible'|'headless',platform=process.platform) {
    return platform==='linux'&&requested==='visible'&&!this.env.DISPLAY&&!this.env.WAYLAND_DISPLAY?'headless':requested;
  }

  async status() {
    const invalid=new Set(this.document.invalid);
    for(const key of this.document.values.keys())if(!known.has(key))invalid.add(key);
    for(const key of Object.keys(this.env))if(key.startsWith('LEARNUS_')&&!known.has(key))invalid.add(key);
    const settings=Object.fromEntries(keys.map(key=>{
      const {value,source,variable,invalid:bad}=this.resolve(key);
      for(const item of bad)invalid.add(item);
      return [key,{required:false,configured:value!==null,value,source,location:source==='.env'?this.location:source==='env'?'MCP process environment':null,
        ...(variable?{environmentVariable:variable}:{})}];
    }));
    const warnings:string[]=[];
    if(this.hasFile)try{if(await envPermissionsOpen(this.location))warnings.push('ENV_FILE_PERMISSIONS_OPEN');}
    catch{warnings.push('ENV_FILE_PERMISSIONS_UNVERIFIED');}
    return {configLocation:this.location,envFileExists:this.hasFile,precedence:['env','.env','default'] as const,settings,
      warnings,invalidEnvironment:[...invalid].sort(),...(this.configIssue?{configIssue:this.configIssue}:{})};
  }

  update(input:SettingsPatch) {
    const parsed=settingsSchema.safeParse(input);
    if(!parsed.success)throw new LearnUsError('INVALID_SETUP_SETTING');
    const patch=parsed.data;
    if(!Object.keys(patch).length)return Promise.resolve([] as string[]);
    return this.write(settingsEnv(patch),()=>validatePaths(patch)).then(()=>Object.keys(patch));
  }

  saveAccount(id:string,password:string) {return this.write({LEARNUS_ID:id,LEARNUS_PASSWORD:password});}

  private write(changes:Record<string,string>,validate?:()=>Promise<void>) {
    const job=this.pending.then(async()=>{
      await validate?.();
      try{
        const current=await optionalRead(this.location)??await template();
        await atomicWrite(this.location,patchEnvDocument(current,changes),'private');
        this.configIssue=undefined;
        await this.refresh();
      }catch{throw new LearnUsError('CONFIG_UNAVAILABLE');}
    });
    this.pending=job.catch(()=>undefined);
    return job;
  }
}

export function productionSettings() {
  return new SetupSettings(envFilePath(),process.env,[platformPaths().legacy],true);
}
