import { load } from 'cheerio';
export type CompletionState='complete'|'incomplete'|'not_tracked'|'unknown';
// Recorded course HTML uses Moodle completion-auto-n icons. Its y counterpart
// is covered synthetically; never interpret this as a download receipt.
export function parseActivityCompletion(html:string):CompletionState {
  const $=load(html),states=new Set<string>();
  $('img').each((_,node)=>{const match=($(node).attr('src')||'').match(/completion-(?:auto|manual)-(y|n)(?:[.?/]|$)/);if(match)states.add(match[1]);});
  $('[data-completion-state],[data-toggletype]').each((_,node)=>{
    const el=$(node),state=el.attr('data-completion-state'),toggle=el.attr('data-toggletype');
    if(state==='0'||state==='incomplete'||toggle==='manual:mark-done')states.add('n');
    if((state&&/^(?:[123]|complete|completed)$/.test(state))||toggle==='manual:undo')states.add('y');
  });
  if(!states.size){
    const labels=$('.activity-completion, .activitycompletion, [data-region="activity-completion"], [data-for="cm_completion"]').text().trim();
    if(/to do:|완료해야 할 일|완료하지 못함|미완료|mark as done/i.test(labels))states.add('n');
    else if(/(?:^|\s)(?:Done(?=[:\s]|$)|완료(?:함|됨)?(?=[:\s]|$))/i.test(labels))states.add('y');
  }
  if(states.size===1)return states.has('y')?'complete':'incomplete';
  if(states.size>1||/completion|type=["']checkbox/i.test(html))return 'unknown';
  return 'not_tracked';
}
