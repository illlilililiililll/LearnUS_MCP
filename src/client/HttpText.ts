import type { DataContext } from '../auth/FetchSession.js';
import { LearnUsError } from '../errors.js';

export interface HttpTextResponse {status:number;ok:boolean;url:string;text:string;retryAfter?:string}

export async function getText(context:DataContext,url:string):Promise<HttpTextResponse>{
  const read=()=>context.request.get(url,{timeout:30000});
  const response=await read().catch(error=>{
    if(error instanceof LearnUsError&&error.code!=='NETWORK_ERROR')throw error;
    return read();
  });
  try{
    const headers=response.headers?.();
    return {status:response.status(),ok:response.ok(),url:response.url(),text:await response.text(),
      ...(headers?.['retry-after']?{retryAfter:headers['retry-after']}:{})};
  }
  finally{await response.dispose();}
}
