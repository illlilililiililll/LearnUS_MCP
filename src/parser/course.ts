import { load } from 'cheerio';
import { cleanText, localUrl, ORIGIN } from './dashboard.js';
import type { Activity } from '../models/Activity.js';
import { activityIdentity } from '../normalize.js';
import { parseActivityCompletion } from './completion.js';
import { courseSectionSelector, resolveDeadline, videoEvidence, videoLabel } from './learning.js';
import { contentText } from './content.js';
export function activityState(activity:Pick<Activity,'type'|'completionState'|'availableFrom'|'availableUntil'>,now=Date.now()):Activity['state'] {
  if(activity.availableFrom&&Date.parse(activity.availableFrom)>now)return 'not_yet_available';
  if(activity.type!=='quiz')return;
  if(activity.completionState==='complete')return 'completed';
  if(!activity.availableFrom&&activity.availableUntil&&Date.parse(activity.availableUntil)>now)return 'scheduled_unknown_open';
  return activity.completionState==='incomplete'?'incomplete':'unknown';
}
export function parseCourse(html: string, now=Date.now()) {
  const $ = load(html), activities: Activity[] = [], seen = new Set<string>();
  const sections = new Map<object,Activity[]>();
  // Course themes can mix Moodle containers with plain activity links.
  const containers = $('.activity');
  const standalone=$('.course-content a[href]').filter((_,node)=>{
    const link=$(node);
    return !link.closest('.activity,nav,footer,.breadcrumb,.menu-item,.course-article').length&&
      /^\/mod\/[a-z0-9_]+\/view\.php$/.test(localUrl(link.attr('href')||'')?.pathname||'');
  });
  containers.add(standalone).each((_, element) => {
    const el = $(element), a = el.is('a') ? el : el.find('a[href]').filter((_, link) => {
      const candidate = localUrl($(link).attr('href') || '');
      return !!candidate?.pathname.match(/^\/mod\/[a-z0-9_]+\/view\.php$/);
    }).first();
    const url = localUrl(a.attr('href') || '');
    const match = url?.pathname.match(/^\/mod\/([a-z0-9_]+)\/view\.php$/);
    const module = match?.[1] || el.attr('class')?.match(/modtype_([a-z0-9_]+)/)?.[1];
    if (!module && !el.hasClass('activity')) return;
    const rawId = Number(url?.searchParams.get('id')) || Number(el.attr('data-cmid') || el.attr('id')?.match(/^module-(\d+)$/)?.[1]);
    const id = Number.isSafeInteger(rawId) && rawId > 0 ? rawId : undefined;
    const key = activityIdentity(id) || el.attr('id');
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    const type = ['assign','quiz','ubboard','vod'].includes(module || '') ? module as Activity['type'] : 'unknown';
    const label=el.find('.instancename,.activity-title,.activitytitle').first().clone();label.find('.accesshide,.sr-only,[aria-hidden="true"]').remove();
    const name=cleanText(label.text()||a.attr('aria-label')||a.attr('title')||a.text()||el.attr('data-name')||el.text());
    const instance=Number(el.attr('data-instanceid')||el.attr('data-instance'));
    const labelWithPeriod=type==='vod'||type==='quiz'?videoLabel(name,el.find('.displayoptions,.activity-dates,.activity-dates-info,.availabilityinfo').text()):undefined;
    const vodMetadata=type==='vod'&&!labelWithPeriod?.availableFrom?el.find('.contentafterlink,.availabilityinfo,.displayoptions'):undefined;
    const vodDeadline=vodMetadata?.length?resolveDeadline(contentText(vodMetadata.toArray().map(node=>$.html(node)).join('\n')),''):undefined;
    const availableFrom=labelWithPeriod?.availableFrom??vodDeadline?.systemAvailableFrom;
    const availableUntil=labelWithPeriod?.availableUntil??vodDeadline?.systemAvailableUntil;
    const completionState=el.is('a')?'unknown':parseActivityCompletion($.html(el));
    const state=activityState({type,completionState,availableFrom,availableUntil},now);
    const activity:Activity={id,type,module,completionState,state,name:(labelWithPeriod?.title??name)||undefined,
      ...(Number.isSafeInteger(instance)&&instance>0?{instanceId:instance}:{}),
      ...(labelWithPeriod?{availableFrom,availableUntil,lateUntil:labelWithPeriod.lateUntil}:{}),
      ...(type==='vod'&&labelWithPeriod?{...videoEvidence(labelWithPeriod.title),contentLengthSeconds:labelWithPeriod.contentLengthSeconds,systemAvailableFrom:availableFrom,systemAvailableUntil:availableUntil}:{}),
      url:id&&(match||type==='vod')?`${ORIGIN}/mod/${module}/view.php?id=${id}`:undefined};
    activities.push(activity);
    if(type==='vod'||type==='quiz'){
      const section=el.closest(courseSectionSelector)[0];
      if(section){
        const items=sections.get(section)??[];
        items.push(activity);
        sections.set(section,items);
      }
    }
  });
  for(const section of sections.values()){
    const openings=new Set(section.flatMap(activity=>activity.type==='vod'&&activity.availableFrom?[activity.availableFrom]:[]));
    const opening=openings.values().next().value;
    for(const quiz of section){
      if(quiz.type!=='quiz'||quiz.availableFrom||quiz.completionState==='complete'||!opening)continue;
      if(openings.size>1||(quiz.availableUntil&&Date.parse(opening)>=Date.parse(quiz.availableUntil))){
        quiz.availabilityReason='SECTION_VOD_OPEN_TIMES_CONFLICT';
        continue;
      }
      quiz.availableFrom=opening;
      quiz.availableFromSource='section_vod';
      quiz.availableFromConfidence='low';
      quiz.state=activityState(quiz,now);
    }
  }
  return {name: cleanText($('.coursename').first().text() || $('h1').first().text()) || undefined, activities};
}
