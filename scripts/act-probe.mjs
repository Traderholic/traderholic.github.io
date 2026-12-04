const UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const u='https://calendar-api.fxstreet.com/en/api/v1/eventDates/2026-11-30T00:00:00Z/2026-12-05T00:00:00Z?&volatilities=HIGH&volatilities=MEDIUM&volatilities=LOW&countries=US&countries=EMU&countries=UK&countries=JP&countries=DE&countries=CN&countries=CA&countries=AU';
const r=await fetch(u,{headers:{'user-agent':UA,accept:'application/json',origin:'https://www.fxstreet.com',referer:'https://www.fxstreet.com/'}});const j=await r.json();
console.log('N',j.length);console.log(JSON.stringify(j[0]));
for(const e of j)console.log('EV|'+e.dateUtc+'|'+e.countryCode+'|'+e.volatility+'|'+e.name+'|a='+e.actual+'|f='+e.consensus+'|p='+e.previous+'|unit='+(e.unit||'')+'|pot='+(e.potency||'')+'|isPct='+e.isPercentage+'|upd='+(e.lastUpdated||''));
