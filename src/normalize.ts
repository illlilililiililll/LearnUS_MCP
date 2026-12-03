export const ORIGIN='https://ys.learnus.org';
export const learnUsLocale={locale:'ko-KR',timezoneId:'Asia/Seoul'} as const;
export const cleanText=(value:string)=>value.replace(/\s+/g,' ').trim();

export function shortCourseName(value:string|undefined):string|undefined {
  if(!value)return;
  const name=cleanText(value);
  const code=/\s*[(\[]\s*[A-Z]{2,6}\d{3,5}[.-]\d{2}(?:-\d{2})?\s*[)\]]|\b[A-Z]{2,6}\d{3,5}[.-]\d{2}(?:-\d{2})?\b/i.exec(name);
  const withoutCode=code?(name.slice(0,code.index).trim()||name.slice(code.index+code[0].length)):name;
  return cleanText(withoutCode
    .replace(/\s*\((?:(?:20\d{2})\s*(?:년\s*|[-–]\s*)?)?(?:[12]\s*학기|[12](?:st|nd)?\s*semester|(?:하계|동계|여름|겨울)\s*(?:계절)?학기)\)/gi,' ')
    .replace(/\s*\((?:[^()]*\s교수(?:님)?|(?:교수(?:명)?|professor|instructor)\s*[:：.]?\s*[^()]*)\)\s*$/i,'')
    .replace(/\s*(?:[-–|]\s*)?(?:교수(?:명)?|professor|instructor)\s*[:：]\s*.+$/i,'')
    .replace(/\s+(?:[12]\s*학기|[12](?:st|nd)?\s*semester)\s*$/i,'')
    .replace(/\s+[-–|]\s*$/,''))||undefined;
}

export function learnUsUrl(value:string):URL|undefined {
  try{
    const url=new URL(value,ORIGIN);if(url.origin!==ORIGIN||url.username||url.password)return;
    url.hash='';for(const key of [...url.searchParams.keys()])if(/^(?:utm_.+|fbclid|gclid|sesskey|token)$/i.test(key))url.searchParams.delete(key);
    url.searchParams.sort();return url;
  }catch{return;}
}
function id(value:string|number|null|undefined):string|undefined {const text=String(value??'');return /^[1-9]\d*$/.test(text)&&Number.isSafeInteger(Number(text))?text:undefined;}
export const courseIdentity=(value:string|number|null|undefined)=>{const key=id(value);return key&&`course:${key}`;};
export const activityIdentity=(value:string|number|null|undefined)=>{const key=id(value);return key&&`activity:${key}`;};
export const assignmentIdentity=activityIdentity;
export const calendarEventIdentity=(value:string|number|null|undefined)=>{const key=id(value);return key&&`event:${key}`;};
export const announcementIdentity=(moduleId:string|number|null|undefined,articleId:string|number|null|undefined)=>{const module=id(moduleId),article=id(articleId);return module&&article&&`announcement:${module}:${article}`;};
export function notificationIdentity(value:{id?:string;url?:string;createdAt?:string;title?:string;text?:string}):string {
  if(value.id)return `notification:${value.id}`;
  const url=value.url?learnUsUrl(value.url)?.href:'',date=normalizeDate(value.createdAt)||cleanText(value.createdAt||'');
  return `notification-composite:${JSON.stringify([url,date,cleanText(value.title||''),cleanText(value.text||'')])}`;
}
export function dedupeBy<T>(items:T[],identity:(item:T)=>string|undefined):T[]{
  const seen=new Set<string>();return items.filter(item=>{const key=identity(item);if(!key||!seen.has(key)){if(key)seen.add(key);return true;}return false;});
}

const months=['january','february','march','april','may','june','july','august','september','october','november','december'];
const englishMonth='('+months.map(name=>name.length===3?name:name.slice(0,3)+'(?:'+name.slice(3)+')?').join('|')+'|sept)';
const englishDay='(\\d{1,2})(?:st|nd|rd|th)?';
const englishDayFirst=new RegExp('\\b'+englishDay+'\\s+'+englishMonth+'\\.?[,\\s]+(20\\d{2})\\b','i');
const englishMonthFirst=new RegExp('\\b'+englishMonth+'\\.?\\s+'+englishDay+'[,\\s]+(20\\d{2})\\b','i');
export const seoulTimestamp=(time:number)=>new Date(time+9*3600000).toISOString().replace(/(?:\.000)?Z$/,'+09:00');
export function normalizeDate(value:string|undefined,end=false):string|undefined {
  if(!value)return;const text=cleanText(value);
  if(/^\d{10}$/.test(text))return seoulTimestamp(Number(text)*1000);
  if(/^\d{13}$/.test(text))return seoulTimestamp(Number(text));
  if(/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text))return Number.isFinite(Date.parse(text))?seoulTimestamp(Date.parse(text)):undefined;
  const match=text.match(/(20\d{2})[년./-]\s*(\d{1,2})[월./-]\s*(\d{1,2})(?:일|\.)?(?:\s*(?:\((?:[월화수목금토일](?:요일)?|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?)\)|[월화수목금토일]요일))?(?:[T,\s]+(?:at\s+)?(?:(오전|오후)\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]\.?M\.?)?)?/i);
  let year:number,month:number,day:number,hour:number|undefined,minute:number|undefined,second:number|undefined,period:string|undefined;
  if(match){year=Number(match[1]);month=Number(match[2]);day=Number(match[3]);period=match[4]??match[8]?.replace(/\./g,'');hour=match[5]===undefined?undefined:Number(match[5]);minute=match[6]===undefined?undefined:Number(match[6]);second=match[7]===undefined?undefined:Number(match[7]);}
  else{
    const dayFirst=text.match(englishDayFirst),english=dayFirst??text.match(englishMonthFirst);
    if(!english)return;
    day=Number(english[dayFirst?1:2]);month=months.findIndex(name=>name.startsWith(english[dayFirst?2:1].toLowerCase()))+1;year=Number(english[3]);
    const clock=text.slice(english.index!+english[0].length).match(/^[\s,]*(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]\.?M\.?)?/i);
    hour=clock?Number(clock[1]):undefined;minute=clock?Number(clock[2]):undefined;
    second=clock?.[3]===undefined?undefined:Number(clock[3]);period=clock?.[4]?.replace(/\./g,'');
  }
  if(period&&/^(?:오후|PM)$/i.test(period)&&hour!==undefined&&hour<12)hour+=12;if(period&&/^(?:오전|AM)$/i.test(period)&&hour===12)hour=0;
  const iso=`${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}T${String(hour??(end?23:0)).padStart(2,'0')}:${String(minute??(end?59:0)).padStart(2,'0')}:${String(second??(hour===undefined&&end?59:0)).padStart(2,'0')}+09:00`;
  const time=Date.parse(iso),local=Number.isFinite(time)?new Date(time+9*3600000).toISOString().slice(0,19):'';
  return local===iso.slice(0,19)?iso:undefined;
}
export const dateTimestamp=(value:string|undefined,end=false)=>{const normalized=normalizeDate(value,end);return normalized===undefined?undefined:Date.parse(normalized);};
