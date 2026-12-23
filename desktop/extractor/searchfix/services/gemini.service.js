import {setTimeout as sleep} from 'node:timers/promises';
import storage from '../storage.cjs';
import {ledger,restriction} from './geminiLimits.js';

export const MODEL='gemini-3.5-flash-lite';
export const pause=message=>Object.assign(new Error(message),{pause:true});
const connectionMessage='Gemini connection interrupted. Check your network.';
const tokenCountTimeout=30000;
const generationTimeout=120000;
const modelPause=kind=>pause(storage.geminiMessage(kind));

function responseTimedOut(error,signal) {
  const code=error?.cause?.code||error?.code;
  return signal.aborted || error?.name==='TimeoutError' ||
    code==='UND_ERR_HEADERS_TIMEOUT' || code==='UND_ERR_BODY_TIMEOUT';
}

export async function testConnection(key,send=fetch) {
  const signal=AbortSignal.timeout(10000);
  let response, model;
  try {
    response=await send('https://generativelanguage.googleapis.com/v1beta/models/'+MODEL,{
      method:'GET',redirect:'error',signal,headers:{'x-goog-api-key':key}
    });
    if(response.ok) model=await response.json();
  } catch(error) {
    if(responseTimedOut(error,signal)) throw Error('The Gemini connection check timed out. Try again.');
    if(error instanceof SyntaxError) throw Error('Gemini returned an unexpected response. Try again.');
    throw Error('Could not reach Gemini. Check your network.');
  }
  if(response.ok) {
    if(!model?.name || !Array.isArray(model.supportedGenerationMethods))
      throw Error('Gemini returned an unexpected response. Try again.');
    if(!model.supportedGenerationMethods.includes('generateContent'))
      throw Error('Gemini 3.5 Flash-Lite is unavailable for analysis with this project.');
    return;
  }
  if([400,403].includes(response.status)) {
    const data=await response.json().catch(()=>null);
    if(Array.isArray(data?.error?.details) && data.error.details.some(detail=>detail?.reason==='API_KEY_INVALID'))
      throw Error('Gemini rejected this API key. Check or replace it.');
  }
  if(response.status===401) throw Error('Gemini rejected this API key. Check or replace it.');
  if(response.status===403) throw Error('Access denied. Check project permissions.');
  if(response.status===404) throw Error('Flash-Lite unavailable. Check model access.');
  if(response.status===429 || response.status===503) {
    const json=await response.json().catch(()=>null);
    const {kind}=restriction(response,json?.error,Date.now(),0);
    if(kind==='rate') throw Error('Gemini rate-limited this check. Try again shortly.');
    if(kind==='busy') throw Error('Gemini is busy. Try again shortly.');
    if(kind!=='service') throw Error(storage.geminiMessage(kind).replace('Resume','Try again'));
  }
  if(response.status>=500) throw Error('Gemini is temporarily unavailable. Try again shortly.');
  throw Error('Could not verify this key. Check Google AI Studio.');
}

export function client({db,budget=db,config,progress,check,now=Date.now,wait=sleep,send=fetch,onStage=()=>{}}) {
  const limits=ledger({budget,config,now,progress,check,wait,pause});
  async function request(method,payload,tokens,label) {
    const model=MODEL;
    const url='https://generativelanguage.googleapis.com/v1beta/models/'+model+':'+method;
    for(let attempt=0; ;attempt++) {
      const state=await limits.reserve(model,tokens);
      const timeout=method==='countTokens'?tokenCountTimeout:generationTimeout;
      progress(label+' · '+model,now()+timeout);
      const signal=AbortSignal.timeout(timeout);
      let response,json;
      try {
        response=await send(url,{method:'POST',redirect:'error',signal,
          headers:{'x-goog-api-key':config.key,'Content-Type':'application/json'},body:payload});
        json=await response.json();
      } catch(error) {
        if((!response || response.ok) && responseTimedOut(error,signal)) {
          limits.record(state,model,{modelOnly:true,kind:'timeout',until:now()+60000});
          throw modelPause('timeout');
        }
        // An HTTP error can have an empty or non-JSON body. Its status
        // still determines whether to pause, retry or stop.
        if(!response || (response.ok && !(error instanceof SyntaxError))) throw pause(connectionMessage);
      }
      if([404,408,429,500,502,503,504].includes(response.status)) {
        const limit=restriction(response,json?.error,now(),attempt);
        limits.record(state,model,limit,json?.usageMetadata?.promptTokenCount);
        if(!limit.retry) throw modelPause(limit.kind);
        while(now()<limit.until) {
          check();
          progress(limit.kind==='rate'?'Gemini rate limit. Retrying':
            limit.kind==='busy'?'Gemini is busy. Retrying':'Gemini unavailable. Retrying',limit.until);
          await wait(Math.min(1000,limit.until-now()));
        }
        continue;
      }
      if(!response.ok) {
        const rejected=[401,403].includes(response.status) || /api.?key|unauthenticated/i.test(JSON.stringify(json?.error||{}));
        if(rejected) throw Object.assign(pause(response.status===403 && !/API_KEY_INVALID/i.test(JSON.stringify(json?.error||{}))
          ?'Gemini access denied. Check project permissions.'
          :'Gemini could not use this key. Check Gemini settings.'),{keyRejected:true});
        if(response.status===413) throw pause('Gemini request too large. Check the files.');
        throw pause('Gemini rejected the request ('+response.status+'). Check the files.');
      }
      if(!json) throw pause('Invalid Gemini response. Resume to retry.');
      limits.record(state,model,null,json.usageMetadata?.promptTokenCount);
      return json;
    }
  }

  async function generate(stage,system,prompt,parts=[],pages=0) {
    check();
    const payload=JSON.stringify({
      systemInstruction:{parts:[{text:system}]},
      contents:[{role:'user',parts:[{text:prompt},...parts]}],
      generationConfig:{responseMimeType:'application/json'}
    });
    const input=storage.digest(JSON.stringify([stage,config.order,payload]));
    const base='step-'+storage.digest(MODEL+':'+input);
    const cache=config.restartId?base+'-'+config.restartId:base;
    const prior=config.reviewRetry && stage==='Comments' ? db.read(base) : null;
    const saved=db.read(cache) || (prior?.disposition==='ANALYZE' && prior);
    if(saved) {
      progress('Using saved analysis');
      onStage({stage,model:MODEL,cached:true});
      return saved;
    }
    const previous=limits.read().models[MODEL];
    if(previous?.blocked>now()) throw modelPause(previous.kind);
    let tokens=512+Buffer.byteLength(system+prompt)+parts.reduce((n,p)=>n+Buffer.byteLength(p.text||''),0);
    if(pages || tokens>limits.caps.tpm) {
      const countKey='count-'+base;
      let total=db.read(countKey);
      if(!total) {
        const countBody=JSON.stringify({contents:[{role:'user',parts:[{text:system},{text:prompt},...parts]}]});
        const count=await request('countTokens',countBody,0,'Checking document token count');
        total=count.totalTokens;
        if(!Number.isSafeInteger(total) || total<1) throw pause('Gemini could not count the input. Resume to retry.');
        db.write(countKey,total);
      }
      tokens=Math.ceil(total*1.1)+256;
    }
    const response=await request('generateContent',payload,tokens,stage);
    const answer=response.candidates?.[0];
    let result;
    try {
      if(answer?.finishReason!=='STOP') throw Error();
      result=JSON.parse(answer.content.parts.filter(p=>!p.thought).map(p=>p.text).join(''));
      if(!result || typeof result!=='object' || Array.isArray(result)) throw Error();
    } catch {
      throw Object.assign(Error('Gemini did not return a complete assessment.'),{incomplete:true});
    }
    db.write(cache,result);
    onStage({stage,model:MODEL,cached:false});
    return result;
  }
  return {
    generateJSON:(system,prompt,stage,parts,pages)=>generate(stage==='documents'?'Verdict':'Comments',system,prompt,parts,pages),
    generateContentWithFiles:(system,prompt,parts,pages)=>generate('Evidence',system,prompt,parts,pages)
  };
}

export const geminiService={};
export function configureGemini(options) {
  Object.assign(geminiService,client(options));
}
