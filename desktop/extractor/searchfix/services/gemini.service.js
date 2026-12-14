import {setTimeout as sleep} from 'node:timers/promises';
import storage from '../storage.cjs';

export const MODEL = 'gemini-3.5-flash-lite';
export const pause = message => Object.assign(new Error(message), {pause:true});
const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':generateContent';

// A worker processes one order at a time. Persist *before* each HTTP attempt,
// including retries. A crash can overcount, but never resets the local budget.
export function client({db, budget=db, config, progress, check, now=Date.now, wait=sleep, send=fetch}) {
  const cap = storage.limits(config);
  async function reserve(tokens) {
    if (tokens > cap.tpm) throw pause('This request exceeds the local token budget. Check your project limits before resuming.');
    while (true) {
      check();
      const time = now();
      const state = storage.usage(budget.read('usage'),time);
      if (state.rpd >= cap.rpd) throw pause('Daily request budget reached. Resume after midnight Pacific time.');
      const {events} = state;
      const until = Math.max(state.blocked,
        events.length ? events.at(-1).at + Math.ceil(61000 / cap.rpm) : 0,
        (state.rpm >= cap.rpm || state.tpm + tokens > cap.tpm) && events.length ? events[0].at + 61000 : 0);
      if (until <= time) {
        state.rpd++;
        events.push({at:time,tokens});
        budget.write('usage',state);
        return state;
      }
      progress('Waiting for Gemini quota', until);
      await wait(Math.min(until-time, 1000));
    }
  }

  async function generate(system, prompt, parts=[], pages=0) {
    check();
    const payload = JSON.stringify({
      systemInstruction:{parts:[{text:system}]},
      contents:[{role:'user',parts:[{text:prompt},...parts]}],
      generationConfig:{responseMimeType:'application/json'}
    });
    // Reuse matching work only within this restart, including a later resume.
    // Token counts describe the input and can be shared across all runs.
    const base = 'step-' + storage.digest(MODEL + config.order + payload);
    const cache = config.restartId ? base + '-' + config.restartId : base;
    const saved = db.read(cache);
    if (saved) {
      progress('Reusing matching analysis');
      return saved;
    }
    // Text uses a conservative UTF-8 byte ceiling. Count multimodal inputs
    // before generation, including the system text and every PDF part.
    let tokens=512 + Buffer.byteLength(system + prompt) +
      parts.reduce((n,p) => n + Buffer.byteLength(p.text || ''),0);
    if (pages || tokens>cap.tpm) {
      const countKey='count-'+base;
      let total=db.read(countKey);
      if (!total) {
        const body=JSON.stringify({contents:[{role:'user',parts:[{text:system},{text:prompt},...parts]}]});
        const response=await request(endpoint.replace(':generateContent',':countTokens'),body,0,'Checking document token count');
        total=response?.totalTokens;
        if (!Number.isSafeInteger(total) || total<1) throw pause('Gemini could not count the input. Resume to retry.');
        db.write(countKey,total);
      }
      tokens=Math.ceil(total*1.1)+256;
    }
    const json=await request(endpoint,payload,tokens,parts.length?'Checking evidence with Gemini':'Analyzing with Gemini');
    const answer = json?.candidates?.[0];
    let result;
    try {
      if (answer?.finishReason !== 'STOP') throw Error();
      result = JSON.parse(answer.content.parts.filter(p=>!p.thought).map(p=>p.text).join(''));
      if (!result || typeof result!=='object' || Array.isArray(result)) throw Error();
    } catch {
      throw Error('Gemini did not return a complete assessment. Review this order manually.');
    }
    db.write(cache,result);
    return result;
  }

  async function request(url,payload,tokens,message) {
    for (let attempt=0; attempt<3; attempt++) {
      const state = await reserve(tokens);
      progress(message);
      let response;
      try {
        response = await send(url, {method:'POST', redirect:'error', signal:AbortSignal.timeout(180000),
          headers:{'x-goog-api-key':config.key,'Content-Type':'application/json'}, body:payload});
      } catch {
        throw pause('Gemini connection interrupted. Check the network and resume.');
      }
      const json = await response.json().catch(()=>null);
      if (response.status===429 || response.status>=500) {
        const retry = json?.error?.details?.find(d=>d.retryDelay)?.retryDelay;
        const seconds = parseFloat(retry || response.headers?.get('retry-after')) || 0;
        const daily = /per.?day|daily/i.test(JSON.stringify(json?.error || {}));
        state.blocked = now() + 1000*Math.max(seconds, 65*2**attempt);
        budget.write('usage',state);
        if (daily || attempt===2 || seconds>600)
          throw pause('Gemini has limited requests. Check the project quota and resume later. Completed work is saved.');
        continue;
      }
      if (!response.ok) {
        const rejected=[401,403].includes(response.status) || /api.?key|unauthenticated/i.test(JSON.stringify(json?.error||{}));
        if (rejected) throw Object.assign(pause('Gemini could not use this key. Check project access or replace the key in Gemini settings, then resume.'),{keyRejected:true});
        throw pause('Gemini rejected the request ('+response.status+'). Check model access and the order documents before resuming.');
      }
      const reported = json?.usageMetadata?.promptTokenCount;
      if (Number.isSafeInteger(reported) && reported>tokens) {
        state.events.at(-1).tokens=reported;
        budget.write('usage',state);
      }
      return json;
    }
  }
  return {generateJSON:(system,prompt)=>generate(system,prompt), generateContentWithFiles:generate};
}

// These are the two methods used by the extension's classification services.
export const geminiService = {};
export function configureGemini(options) {
  Object.assign(geminiService, client(options));
}
