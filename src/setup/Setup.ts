import { z } from 'zod';
import { createHash } from 'node:crypto';
import { LearnUsError, SetupRequiredError } from '../errors.js';
import { settingsSchema, type SetupSettings } from './Settings.js';
import type { SetupTerminal } from './Terminal.js';

export const configurationInput=settingsSchema.strict();
type SessionControl={clearSession():Promise<void>};
export class Setup {
  private busy=false;
  private profile?:string;
  private clearing?:Promise<void>;
  constructor(readonly settings:SetupSettings,private readonly session:SessionControl,private readonly terminal?:SetupTerminal) {}

  private async prompt() {
    const info=await this.terminal?.request()??{terminalLaunched:false,command:'npx learnus-mcp setup'};
    return {...info,message:info.terminalLaunched?'열린 터미널 창에서 학번·비밀번호를 입력하세요. 완료되면 다시 요청하세요.':
      '터미널에서 setup 명령을 실행한 뒤 다시 요청하세요.'};
  }

  async requireConfigured() {
    await this.settings.refresh();
    await this.syncSession();
    if(!this.settings.account().pair){
      const {terminalLaunched,command}=await this.prompt();
      throw new SetupRequiredError(terminalLaunched,command);
    }
    this.terminal?.completed();
  }

  private async syncSession(force=false) {
    const profile=createHash('sha256').update(JSON.stringify([this.settings.account().pair,this.settings.get('browserExecutablePath'),
      this.settings.get('loginMode')])).digest('hex');
    if(force||this.profile!==undefined&&this.profile!==profile){
      this.clearing??=this.session.clearSession().finally(()=>{this.clearing=undefined;});
    }
    this.profile=profile;
    await this.clearing;
  }

  async status() {
    await this.settings.refresh();
    const {source,incomplete}=this.settings.account();
    const field={required:true,configured:source!==null,value:source?'********':null,source,
      location:source==='env'?'MCP process environment':this.settings.location};
    const configuration=await this.settings.status();
    if(source)this.terminal?.completed();
    return {...configuration,setupRequired:source===null,settings:{...configuration.settings,id:field,password:field},
      ...(incomplete?{incompleteCredentialEnvironment:true}:{})};
  }

  private async exclusive<T>(action:()=>Promise<T>) {
    if(this.busy)throw new LearnUsError('SETUP_IN_PROGRESS');
    this.busy=true;
    try{return await action();}finally{this.busy=false;}
  }

  async configure(input:z.infer<typeof configurationInput>) {
    return this.exclusive(async()=>{
      const browser=this.settings.get('browserExecutablePath'),loginMode=this.settings.get('loginMode');
      const saved=await this.settings.update(input);
      await this.syncSession(browser!==this.settings.get('browserExecutablePath')||loginMode!==this.settings.get('loginMode'));
      const status=await this.status();
      return {saved,...status,...(status.setupRequired?await this.prompt():{})};
    });
  }

  async reset(confirm:()=>Promise<boolean>) {
    return this.exclusive(async()=>{
      await this.settings.refresh();
      if(!this.settings.account().stored)return {reset:false,reason:'no_stored_credentials',...await this.status()};
      if(!await confirm())return {reset:false,reason:'confirmation_required',...await this.status()};
      await this.settings.saveAccount('','');
      await this.syncSession(this.settings.account().source!=='env');
      return {reset:true,...await this.status()};
    });
  }
}
