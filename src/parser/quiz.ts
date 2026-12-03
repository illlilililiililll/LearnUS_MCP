import { load } from 'cheerio';
import type { QuizCompletionReason } from '../models/Activity.js';
import type { ActivityAvailability } from '../models/Learning.js';
import { activityIdentity,cleanText,learnUsUrl,normalizeDate } from '../normalize.js';
import { activityAvailability } from './learning.js';

export interface QuizView extends ActivityAvailability {
  completionState?:'complete'|'incomplete';
  completionReason?:QuizCompletionReason;
}

const openLabel=/^(?:(?:(?:퀴즈|응시|시험)\s*)?(?:시작|개시|열림)(?:\s*(?:일시|시각|시간|일자))?|(?:quiz\s+)?(?:opens?|opened)(?:\s+on)?\b|available\s+from\b|this quiz (?:opens? on|will open on|(?:is|will be) available from|(?:is not|will not be) available until)\b)\s*[:：]?\s*/i;
const closeLabel=/^(?:(?:(?:퀴즈|응시|시험)\s*)?(?:마감|종료|닫힘)(?:\s*(?:일시|시각|시간|일자))?|(?:quiz\s+)?(?:closes?|closed)(?:\s+on)?\b|available\s+until\b|this quiz (?:closes on|will close on|is available until)\b)\s*[:：]?\s*/i;
const lateLabel=/^(?:지각\s*(?:마감|기한)|late(?: submission)? (?:deadline|until))\s*[:：]?\s*/i;
const summaryHeading=/응시\s*(?:요약|결과|내역)|시도\s*(?:요약|내역)|summary of (?:your )?(?:previous )?attempts|attempt summary/i;
const awardedGrade=/^(?:\d+(?:[.,]\d+)?(?:\s*\/\s*\d+(?:[.,]\d+)?)?\s*(?:점|%)?|[A-F][+-]?)$/i;
const explicitGrade=/(?:최고\s*(?:점수|성적)|최종\s*(?:점수|성적)|highest grade|final grade(?: for this quiz)?)\s*(?::|：|\bis\b)\s*\d+(?:[.,]\d+)?(?:\s*\/\s*\d+(?:[.,]\d+)?)?/i;
const attemptIncomplete=/^(?:inprogress|in progress|overdue|abandoned|never submitted|진행\s*중|미제출|시간\s*초과)(?:[\s:]|$)/i;

export function parseQuizView(html:string):QuizView {
  const $=load(html);$('script,style,nav,footer,[hidden],[aria-hidden="true"]').remove();
  $('br').replaceWith(' ');
  const scope=$('.activity-dates,[data-region="activity-dates"],.quizdates,.quizinfo,.quizaccessnotices');
  const dates=scope.length?scope:$('#region-main,main');
  const availability:ActivityAvailability={
    availableFrom:normalizeDate($('[data-timeopen]').first().attr('data-timeopen')),
    availableUntil:normalizeDate($('[data-timeclose]').first().attr('data-timeclose'),true),
  };
  dates.find('div,p,li,tr,dt').add(dates).each((_,element)=>{
    const row=$(element),label=cleanText(row.text());
    const matched=openLabel.test(label)?['availableFrom',openLabel] as const:
      closeLabel.test(label)?['availableUntil',closeLabel] as const:lateLabel.test(label)?['lateUntil',lateLabel] as const:undefined;
    if(!matched){
      const opening=label.match(/^이\s*퀴즈는\s*(.+?)\s*(?:에\s*(?:열립니다|시작됩니다)|부터\s*(?:이용|응시)할\s*수\s*있습니다)/)?.[1];
      if(opening)availability.availableFrom??=normalizeDate(opening);
      return;
    }
    const target=row.is('dt')?row.next('dd'):row;
    const value=target.find('time[datetime]').first().attr('datetime')||(row.is('dt')?target.text():label.replace(matched[1],''));
    availability[matched[0]]??=normalizeDate(value,matched[0]!=='availableFrom');
  });
  const range=activityAvailability(cleanText(scope.text()));
  availability.availableFrom??=range.availableFrom;
  availability.availableUntil??=range.availableUntil;
  availability.lateUntil??=range.lateUntil;

  $('#quizintro,.quizintro').remove();
  const main=$('#region-main,main,.quizattemptsummary,.quizgradefeedback,[data-region="quiz-grade-feedback"]');
  if(explicitGrade.test(cleanText(main.text())))return {...availability,completionState:'complete'};
  const tables=$('table').toArray().filter(element=>{
    const table=$(element),header=cleanText(table.find('tr').first().text());
    return table.closest('.quizattemptsummary,.quiz-attempt-summary,[data-region="quiz-attempt-summary"]').length>0||
      summaryHeading.test(cleanText(table.find('caption').first().text()||table.prev('h2,h3,h4,h5').text()||table.parent().prev('h2,h3,h4,h5').text()))||
      /시도|응시|회차|attempt/i.test(header)&&/상태|점수|성적|검토|state|status|grade|marks?|review/i.test(header);
  });
  let hasRows=false,incomplete=false;
  for(const element of tables){
    const table=$(element),rows=table.find('tr').toArray(),header=$(rows[0]).children('th,td').toArray();
    const stateColumn=header.findIndex(cell=>/^(?:(?:응시\s*|시도\s*)?상태|state|status)$/i.test(cleanText($(cell).text())));
    const gradeColumn=header.findIndex(cell=>/^(?:점수|성적|grade|marks?|score)(?:\s*\/\s*\d+(?:[.,]\d+)?)?$/i.test(cleanText($(cell).text())));
    const attemptColumn=header.findIndex(cell=>/^(?:(?:응시|시도)\s*)?회차$|^(?:응시|시도|attempt)(?:\s*(?:번호|number))?$/i.test(cleanText($(cell).text())));
    const hasHeader=stateColumn>=0||gradeColumn>=0||attemptColumn>=0||$(rows[0]).children('th').length>0;
    for(const element of hasHeader?rows.slice(1):rows){
      const row=$(element),cells=row.children('th,td');
      if(!cells.length)continue;
      hasRows=true;
      const stateCell=stateColumn>=0?cells.eq(stateColumn):cells.filter('.attemptstate,.state,.status,[data-state]').first();
      const label=stateCell.clone();label.find('.statedetails,time').remove();
      const value=stateCell.attr('data-state')||row.attr('data-state')||cleanText(label.text());
      if(/^(?:finished|completed|완료(?:됨|함)?|종료(?:됨|함)?)(?:[\s:]|$)/i.test(value))return {...availability,completionState:'complete'};
      if(attemptIncomplete.test(value)){incomplete=true;continue;}
      const hasReview=row.find('a[href*="/mod/quiz/review.php"]').toArray().some(anchor=>{
        const url=learnUsUrl($(anchor).attr('href')||'');
        return url?.pathname==='/mod/quiz/review.php'&&!!activityIdentity(url.searchParams.get('attempt'));
      });
      const hasGrade=gradeColumn>=0&&awardedGrade.test(cleanText(cells.eq(gradeColumn).text()));
      const hasAttempt=attemptColumn>=0&&/^[1-9]\d*$/.test(cleanText(cells.eq(attemptColumn).text()));
      if(hasReview||hasGrade||(hasAttempt&&stateColumn<0&&!value))return {...availability,completionState:'complete'};
    }
  }
  const noAttempts=/no attempts have been made|you have not yet attempted|(?:시도|응시)(?:한)?\s*(?:기록|내역)이\s*없습니다|(?:시도|응시)\s*횟수\s*[:：]?\s*0\b/i;
  if(incomplete||noAttempts.test(main.text()))return {...availability,completionState:'incomplete'};
  const completionReason=!tables.length?'QUIZ_ATTEMPT_SUMMARY_NOT_FOUND':hasRows?'QUIZ_ATTEMPT_STATE_UNRECOGNIZED':'QUIZ_ATTEMPT_SUMMARY_EMPTY';
  return {...availability,completionReason};
}
