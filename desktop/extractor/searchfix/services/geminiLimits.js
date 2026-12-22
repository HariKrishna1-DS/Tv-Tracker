import storage from '../storage.cjs';

const pacific='America/Los_Angeles';
function nextReset(now) {
  const today=storage.day(now,pacific);
  let lo=now,hi=now+26*3600000;
  while(hi-lo>1) {
    const middle=Math.floor((lo+hi)/2);
    if(storage.day(middle,pacific)===today) lo=middle;
    else hi=middle;
  }
  return hi;
}

function retryDelay(response,details,now) {
  const header=response.headers?.get?.('retry-after')?.trim();
  let delay=0;
  if(header) delay=Number.isFinite(Number(header))?Number(header)*1000:Date.parse(header)-now;
  for(const {retryDelay:value} of details) {
    const seconds=typeof value==='object' && value
      ? Number(value.seconds||0)+Number(value.nanos||0)/1e9 : parseFloat(value);
    if(Number.isFinite(seconds)) delay=Math.max(delay||0,Math.ceil(seconds*1000));
  }
  return Math.max(0,delay||0);
}

// A quota labelled "PerProjectPerModel" is still model-scoped. A separate
// project violation always wins. An unscoped 429 must never multiply traffic.
export function restriction(response,error,now,attempt) {
  const details=Array.isArray(error?.details)?error.details.filter(Boolean):[];
  const message=String(error?.message||'');
  const retrySeconds=message.match(/\bretry in\s+(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b/i);
  const delay=Math.max(retryDelay(response,details,now),Math.ceil(Number(retrySeconds?.[1]||0)*1000));
  if(response.status!==429) {
    const missing=response.status===404;
    const timedOut=response.status===408 || response.status===504;
    const retry=!missing && !timedOut && attempt<2 && delay<=15000;
    const wait=retry ? 2000*2**attempt : missing ? 3600000 : 60000;
    const busy=/high demand|overload|high traffic|capacity|busy/i.test(message);
    const kind=missing?'access':timedOut?'timeout':busy?'busy':'service';
    return {modelOnly:true,kind,retry,until:now+Math.max(delay,wait)};
  }
  const violations=details.flatMap(d=>Array.isArray(d.violations)?d.violations:[]);
  const named=/per[ _-]?model|model[- ](?:specific|level|quota|rate limit)|\bmodel\s*[:=]\s*gemini-|(?:quota|limit) (?:for|on) (?:model )?gemini-/i;
  // The standard quota message suggests checking billing even for model-only
  // failures. Only an explicit shared cap or billing restriction takes priority.
  const project=/project[-_ ]?(?:wide|level)|across (?:all )?models|all models combined|project (?:itself |is )?capped|project quota (?:is )?exhausted|billing (?:disabled|limit|cap)|spend limit/i;
  const modelOnly=!project.test(message) && (violations.length
    ? violations.every(v=>!project.test(v?.quotaId) && (v?.quotaDimensions?.model || named.test(v?.quotaId)))
    : named.test(message) || details.some(d=>d.metadata?.model || named.test(d.metadata?.quota_limit)));
  const description=[message,...violations.map(v=>v?.quotaId),...details.map(d=>d.metadata?.quota_limit)].join(' ');
  const daily=/per[ _-]?day|daily|\brpd\b/i.test(description);
  const zero=violations.some(v=>String(v?.quotaValue)==='0') || /\blimit[:= ]+0\b/i.test(message);
  const minute=/per[ _-]?minute|\b[rt]pm\b|minute limit|rate limit/i.test(description);
  const exhausted=daily || zero || (!minute && (project.test(message) ||
    /quota (?:is )?exhausted|exceeded (?:your )?(?:current )?quota|no (?:remaining )?quota|project (?:is )?capped|spend limit/i.test(message)));
  const retry=!exhausted && attempt<(modelOnly?1:2) && delay<=90000;
  const minimum=daily ? nextReset(now)-now : exhausted ? delay||3600000 :
    delay && (modelOnly || minute) ? delay : 65000*2**attempt;
  return {modelOnly,kind:zero?'quota':daily?'daily':exhausted?'quota':'rate',retry,until:now+Math.max(delay,minimum)};
}

// Each saved credential has its own encrypted ledger, including retries and token counts.
export function ledger({budget,config,now,progress,check,wait,pause}) {
  const caps=storage.limits(config);
  function read() {
    const time=now(),saved=budget.read('usage');
    const state=storage.usage(saved,time);
    state.models=saved?.models||{};
    return state;
  }
  async function reserve(model,tokens) {
    if(tokens>caps.tpm) throw pause('This request exceeds the local token budget.');
    while(true) {
      check();
      const state=read(),time=now();
      if(state.rpd>=caps.rpd) throw pause(storage.geminiMessage('local'));
      if(state.blocked>time+130000 || (state.blocked>time && state.kind && state.kind!=='rate'))
        throw pause(storage.geminiMessage(state.kind));
      const {events}=state;
      const until=Math.max(state.blocked,
        events.length ? events.at(-1).at+Math.ceil(61000/caps.rpm) : 0,
        (state.rpm>=caps.rpm || state.tpm+tokens>caps.tpm) && events.length ? events[0].at+61000 : 0);
      if(until>time) {
        progress(state.blocked>time?'Gemini rate limit. Retrying':'Next Gemini request',until);
        await wait(Math.min(until-time,1000));
        continue;
      }
      const specific=storage.usage(state.models[model],time);
      state.models[model]=specific;
      for(const counter of [state,specific]) {
        counter.events.push({at:time,tokens});
        counter.rpm++;
        counter.tpm+=tokens;
        counter.rpd++;
      }
      budget.write('usage',state);
      return state;
    }
  }
  function record(state,model,limit,reported) {
    const specific=state.models[model];
    let changed=false;
    if(limit) {
      const counter=limit.modelOnly?specific:state;
      counter.blocked=limit.until;
      counter.kind=limit.kind;
      changed=true;
    }
    for(const counter of [state,specific]) {
      const event=counter.events.at(-1);
      if(Number.isSafeInteger(reported) && reported>event.tokens) {
        counter.tpm+=reported-event.tokens;
        event.tokens=reported;
        changed=true;
      }
    }
    if(changed) budget.write('usage',state);
  }
  return {read,reserve,record,caps};
}
