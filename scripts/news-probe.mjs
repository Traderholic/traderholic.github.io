const UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const dec=s=>s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/<[^>]+>/g,'').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();
const tag=(x,n)=>{const m=x.match(new RegExp(`<${n}[^>]*>([\\s\\S]*?)</${n}>`,'i'));return m?dec(m[1]):'';};
const g=q=>`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ar&gl=SA&ceid=SA%3Aar`;
const b=q=>`https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss&setlang=ar&cc=SA&qft=sortbydate%3d%221%22`;
const F={
 'G gold 2d':g('(الذهب OR الفضة) (أوقية OR الأوقية OR الأونصة OR "المعدن الأصفر" OR الفيدرالي OR الدولار OR "المعدن النفيس" OR "الملاذ الآمن") when:2d'),
 'G gold 1h':g('الذهب when:1h'),'G gold 6h':g('(الذهب OR الفضة) (أوقية OR الأونصة OR الدولار OR الفيدرالي) when:6h'),
 'G btc 6h':g('(بتكوين OR البيتكوين OR "العملات المشفرة") when:6h'),'G us 6h':g('("وول ستريت" OR "الأسهم الأمريكية" OR ناسداك OR "الفيدرالي") when:6h'),
 'B gold':b('الذهب الأونصة'),'B silver':b('الفضة الأونصة'),'B btc':b('بيتكوين'),'B us':b('وول ستريت الأسهم الأمريكية'),
 'INV commod':'https://sa.investing.com/rss/news_11.rss','INV crypto':'https://sa.investing.com/rss/news_301.rss','INV stocks':'https://sa.investing.com/rss/news_25.rss','INV forex':'https://sa.investing.com/rss/news_1.rss','INV econ':'https://sa.investing.com/rss/news_14.rss','INV all':'https://sa.investing.com/rss/news.rss',
 'Arabiya aswaq':'https://www.alarabiya.net/feed/rss2/ar/aswaq.xml','Arabiya':'https://www.alarabiya.net/.mrss/ar.xml',
 'CNBCArabia':'https://www.cnbcarabia.com/rss','Asharq':'https://asharqbusiness.com/rss','Asharq2':'https://www.asharqbusiness.com/feed',
 'Argaam':'https://www.argaam.com/ar/rss/ho-main-news?sectionid=1524','SkyAr':'https://www.skynewsarabia.com/web/rss/business.xml',
 'Aljazeera':'https://www.aljazeera.net/aljazeerarss/a7c186be-1baa-4bd4-9d80-a84db769f779/73d0e1b4-532f-45ef-b135-bfdff8b8cab9',
 'Youm7 econ':'https://www.youm7.com/rss/SectionRss?SectionID=297','DailyForexAr':'https://www.dailyforex.com/ar/rss','FXStreetAr':'https://www.fxstreet.com/ar/rss/news',
};
for(const [k,u] of Object.entries(F)){try{const r=await fetch(u,{headers:{'user-agent':UA,accept:'*/*'},signal:AbortSignal.timeout(20000)});const x=await r.text();
 const it=[...x.matchAll(/<item[\s>]([\s\S]*?)<\/item>/gi)].map(m=>({t:tag(m[1],'title'),d:Date.parse(tag(m[1],'pubDate')||tag(m[1],'dc:date'))})).filter(i=>!isNaN(i.d)).sort((a,b)=>b.d-a.d);
 console.log(`## ${k} status=${r.status} items=${it.length} newest=${it[0]?Math.round((Date.now()-it[0].d)/60000)+'m':'-'} 1h=${it.filter(i=>Date.now()-i.d<3600e3).length} 3h=${it.filter(i=>Date.now()-i.d<3*3600e3).length}`);
 it.slice(0,4).forEach(i=>console.log('   ',Math.round((Date.now()-i.d)/60000)+'m',i.t.slice(0,90)));}catch(e){console.log('##',k,'ERR',String(e.message).slice(0,80));}}
