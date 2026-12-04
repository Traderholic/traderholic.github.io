const UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const P={
 'FF day':['https://www.forexfactory.com/calendar?day=dec4.2026',{}],
 'FF json':['https://nfs.faireconomy.media/ff_calendar_thisweek.json',{}],
 'Nasdaq':['https://api.nasdaq.com/api/calendar/economicevents?date=2026-12-04',{accept:'application/json, text/plain, */*',origin:'https://www.nasdaq.com',referer:'https://www.nasdaq.com/'}],
 'Investing widget':['https://sslecal2.investing.com/?columns=exc_flags,exc_currency,exc_importance,exc_actual,exc_forecast,exc_previous&countries=5&calType=day&timeZone=8&lang=1',{}],
 'FXStreet api':['https://calendar-api.fxstreet.com/en/api/v1/eventDates/2026-12-04T00:00:00Z/2026-12-04T23:59:59Z?&volatilities=HIGH&volatilities=MEDIUM&countries=US',{accept:'application/json',origin:'https://www.fxstreet.com',referer:'https://www.fxstreet.com/'}],
 'Myfxbook':['https://www.myfxbook.com/forex-economic-calendar',{}],
 'TE':['https://tradingeconomics.com/united-states/calendar',{}],
 'MarketWatch':['https://www.marketwatch.com/economy-politics/calendar',{}],
 'Kiplinger/Econoday':['https://us.econoday.com/byweek.asp?cust=us',{}],
 'Bloomberg cal':['https://www.bloomberg.com/markets/economic-calendar',{}],
 'Briefing':['https://www.briefing.com/the-big-picture/economic-calendar',{}],
 'Yahoo cal':['https://finance.yahoo.com/calendar/economic?day=2026-12-04',{}],
 'CNBC':['https://www.cnbc.com/economic-calendar/',{}],
 'UMich':['https://www.sca.isr.umich.edu/',{}],
};
for(const [k,[u,h]] of Object.entries(P)){const t0=Date.now();try{const r=await fetch(u,{headers:{'user-agent':UA,accept:'text/html,application/json,*/*','accept-language':'en-US,en;q=0.9',...h},signal:AbortSignal.timeout(15000)});const x=await r.text();
 const hit=['55.7','3.5%','-6K','4.0%'].filter(v=>x.includes(v));console.log(`## ${k} ${r.status} len=${x.length} ms=${Date.now()-t0} cf=${/cf-chl|Just a moment|challenge-platform/i.test(x)} hits=${hits(hit)}`);
 if(k==='Nasdaq')console.log(x.slice(0,600));}catch(e){console.log('##',k,'ERR',String(e.message).slice(0,80))}}
function hits(h){return h.join(',')}
