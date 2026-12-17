import type { AppPublishInput } from "./records.ts";

/** A host can pin the installed dev/start workflow without giving the frame registry access. */
export function developmentApp(expectedHead: string | null = null, options: { devWorkflow?: string } = {}): AppPublishInput {
  if (options.devWorkflow !== undefined && !/^[a-zA-Z0-9._:/-]{1,160}$/.test(options.devWorkflow))
    throw new Error("Invalid development workflow id");
  return {
    id: "development",
    title: "Разработка",
    expectedHead,
    permissions: { actions: ["workflow.runs", "workflow.inspect"] },
    html: documentHtml.replace("DEV_WORKFLOW_PIN", JSON.stringify(options.devWorkflow ?? null)),
  };
}
const documentHtml = `<!doctype html><html lang="ru"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Разработка</title>
<style>
*{box-sizing:border-box}body{margin:0;color:var(--foreground);background:var(--background);font:15px/1.48 var(--font-sans,system-ui);--quiet:var(--muted-foreground);--ink:var(--foreground);--ok:light-dark(#087354,#65d6af);--live:light-dark(#2555bf,#92b9ff);--ask:light-dark(#98520b,#ffbc65);--fail:var(--destructive)}
html{color-scheme:light}html.dark{color-scheme:dark}
.dark body{--live:var(--primary);--ask:var(--state-decision);--ok:var(--state-done)}
main{max-width:1120px;margin:auto;padding:clamp(16px,3vw,34px);overflow-wrap:anywhere}
header,nav,.line,.row,.panel{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,.line{justify-content:space-between}
header{margin-bottom:20px;align-items:baseline}nav{gap:6px;max-width:100%}
button,select,input[type="search"]{font:inherit;color:inherit;min-width:0;background:var(--card);border:1px solid var(--border);border-radius:3px;padding:6px 9px;min-height:34px}
select,button,summary{cursor:pointer}select{max-width:min(38vw,320px);text-overflow:ellipsis}input[type="search"]{width:125px}
:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
h1{font-size:clamp(24px,3vw,34px);line-height:1.18;letter-spacing:-.035em;margin:4px 0 8px}h2{font-size:17px;margin:0}
small,footer,output,summary,.hint{color:var(--quiet);font-size:13px}
time,.number,.status,.clock,.axis,.tag,output,.branch{font:13px/1.5 var(--font-mono,monospace);font-variant-numeric:tabular-nums}
.hero{margin-bottom:14px}.hero>div:first-child{flex:1 1 300px}.clock{font-size:22px;text-align:right}
.jump{padding:0;min-height:24px;border:0;color:var(--live);background:transparent;font-size:14px}
.jump:hover{color:var(--live);text-decoration:underline;background:transparent}.dark .jump:hover{color:var(--brand-top)}
.panel{border-block:1px solid var(--border);padding:13px 0;gap:6px 18px}.panel h2{font-size:16px}.panel small{flex-basis:100%}.panel p{margin:0}
.chart{margin:23px 0 10px}
.route{color:var(--quiet);font:13px/1.6 var(--font-mono,monospace);margin-top:5px}
.route strong{color:var(--live)}.route em{font-style:normal;color:var(--ink)}.route small{display:block;font:14px/1.5 var(--font-sans,system-ui)}
.panel .summary{flex-basis:100%;max-width:82ch;white-space:pre-wrap;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:4;overflow:hidden}
.compare{padding-block:18px;border-top:1px solid var(--border)}.compare h2{margin-bottom:5px}
.compare .shots{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:18px;margin-block-start:12px}
.compare figure{margin:0;min-width:0}.compare figcaption{font-size:13px;font-weight:600;margin-bottom:6px}
.compare figure:last-child figcaption{color:var(--primary)}
.compare img{display:block;width:100%;height:auto;border:1px solid var(--border);background:var(--muted)}
.panel .warning{color:var(--ask)}.panel .receipt{flex-basis:100%;line-height:1.55;min-width:0}
.receipt summary{padding:3px 0;font:13px/1.6 var(--font-mono,monospace)}
.receipt div{font:13px/1.6 var(--font-mono,monospace);color:var(--quiet);white-space:pre-wrap}
.receipt div+div{margin-top:6px}.receipt .full{font:inherit;color:var(--foreground)}
#history{margin-top:22px;border-width:0;background:transparent;color:var(--live);padding-inline:0}
[hidden]{display:none!important}.blocked,.unconfirmed{--tone:var(--ask)}
.panel.blocked h2,.panel.unconfirmed h2,.panel.failed h2{color:var(--tone)}
.env{font:12px/1.55 var(--font-mono,monospace);color:var(--quiet)}
.lane.done .status,.lane.completed .status{color:var(--ok)}
.lane.stage-error .name,.lane.stage-error .status{color:var(--fail)}
.lane.stage-blocked .name,.lane.stage-blocked .status{color:var(--ask)}
.tag,.status{color:var(--tone)}.done,.completed{--tone:var(--ok)}.running,.current{--tone:var(--live)}.paused,.waiting{--tone:var(--ask)}.failed,.unknown{--tone:var(--fail)}.ahead,.skipped,.cancelled,.superseded{--tone:var(--quiet)}
.lane{display:grid;grid-template-columns:minmax(180px,1fr) 110px minmax(180px,28%) 108px;column-gap:13px;align-items:center;min-height:38px;border-bottom:1px solid var(--border);padding:0 10px}
.name{position:relative;padding-left:17px;min-width:0}.phase .name{font-weight:600}.number{display:inline-block;min-width:30px;color:var(--quiet)}.step .name{padding-left:47px;font-size:14px}
.branch{display:block;color:var(--quiet);font-size:11px}.step{padding-block:4px}.lane time,.axis>span:last-child{text-align:right}
.selected{background:var(--muted)}.selected .name:before{content:"›";position:absolute;left:1px;top:50%;transform:translateY(-53%);color:var(--primary);font:bold 20px/1 var(--font-mono,monospace)}
.selected .name{color:var(--primary)}.ahead .name{color:var(--quiet)}
.intervals{display:none}.interval{text-align:right;font:12px var(--font-mono,monospace);color:var(--quiet);font-variant-numeric:tabular-nums}
.branches summary{font-size:13px;padding:6px 0 6px 57px}
.meter{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin:10px 0 16px}
.progress{width:min(100%,270px);height:10px;background:light-dark(#c2cede,#43505e)}
.progress>div{height:100%;background:var(--live)}
.meter.interrupted .progress>div{background:var(--ok)}.meter.interrupted .progress{display:flex;height:8px}.meter.interrupted .progress>.interruption{background:var(--tone)}
.lane .status.failed{color:var(--fail)}.lane .status.done{color:var(--ok)}
.lane .status.unconfirmed{color:var(--ask)}.phase .branch{padding-left:30px;font-weight:400}.complete .progress>div{background:var(--ok)}
.meter small{font-size:14px;line-height:20px;font-variant-numeric:tabular-nums}
.meter strong{color:var(--foreground);font-weight:600}
.step[data-track="0"]{--lane:var(--live)}
.step[data-track="1"]{--lane:var(--quiet)}.dark .step[data-track="1"]{--lane:var(--state-done)}
.step[data-track="2"]{--lane:var(--work-violet,var(--ok))}
.step[data-track] .branch{color:var(--lane)}
.dark .step .name{color:#d3dfea}.dark .step.selected .name{color:var(--primary)}
.dark .number{color:var(--quiet)}.dark time,.dark .clock{color:var(--work-time)}
.dark .phase.done .number{color:#91a7be}
.dark .panel.waiting h2{color:var(--ask)}.dark .panel.failed h2{color:var(--fail)}
.proof{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.proof code{font:12px var(--font-mono,monospace);color:var(--work-violet,var(--quiet));background:none;padding:0}
.proof span{color:var(--tone);font-weight:550}
.dark .technical .step .name{color:var(--quiet)}
.dark .selected time{color:var(--foreground)}
.dark .phase.done .branch{color:var(--work-violet)}

.axis{font-size:12px;color:var(--quiet);min-height:32px}
summary{padding:10px 0;color:var(--live)}footer{margin-top:16px}output{font-size:12px}
@media(max-width:720px){
 main{padding:14px}header{margin-bottom:12px}nav{width:100%}input[type="search"]{width:42%}select{flex:1;max-width:none}
 h1{font-size:24px}.hero{gap:6px}.hero>div:last-child{display:flex;align-items:baseline;gap:8px}.clock{font-size:16px}
 .chart{gap:4px;margin:16px 0 6px}.chart small{font-size:11px}
 .lane{grid-template-columns:minmax(0,1fr) 80px 66px;gap:4px 6px;padding:7px 4px;font-size:13px}
 .intervals{display:block;font-size:12px} .interval{display:none}.branches summary{padding-left:17px}
 .meter{flex-direction:column;align-items:flex-start;gap:7px;margin:12px 0}
 .intervals .lane{display:grid;grid-template-columns:1fr auto}.intervals .interval{display:block}
 .name{padding-left:13px}.step .name{font-size:13px;padding-left:33px}.branch{font-size:10px}
 .panel{padding-block:9px}.panel h2{font-size:15px}.panel small{font-size:12px}.lane time{white-space:nowrap}
}
</style></head>
<body><main><header><output id="sync"></output>
<nav><input type="search" id="search" aria-label="Поиск по названию или ID" placeholder="Поиск"><select id="runs" aria-label="Запуск"></select><button id="refresh" hidden aria-label="Повторить">↻</button></nav></header>
<div id="view">Читаю запуски…</div><button id="history" hidden>Более ранние запуски</button></main>
<script>
const devPin=DEV_WORKFLOW_PIN, api=window.niwa, $=id=>document.getElementById(id), view=$("view"), picker=$("runs"), search=$("search");
const titles={blocked:"Нужна помощь",unconfirmed:"Нет подтверждения",done:"Завершено",completed:"Готово",failed:"Ошибка",running:"В работе",paused:"На паузе",current:"Сейчас",ahead:"Не начато",waiting:"Ожидание",unknown:"Исход неизвестен",skipped:"Пропущено",cancelled:"Отменено",superseded:"Заменено",finished:"Завершено"};
function add(parent,tag,text,cls=""){const el=document.createElement(tag);el.className=cls;el.textContent=text;parent.append(el);return el}
function jump(parent,type,id,label){const el=add(parent,"button",(label||({request:"Открыть вопрос",mission:"Доска Swarm",session:"Сессия исполнителя",run:"Открыть запуск"})[type])+" ↗","jump");el.title=id;el.dataset.entity=id;el.dataset.key=type+":"+id;el.onclick=()=>api.ui.navigate("niwa://entity/"+type+"/"+encodeURIComponent(id)).catch(()=>{$("sync").textContent="Переход недоступен"})}
function elapsed(ms){if(!Number.isFinite(ms)||ms<0)return "—";if(ms<1000)return Math.round(ms)+" мс";if(ms<10000)return (ms/1000).toFixed(2).replace(".",",")+" с"; const s=Math.round(ms/1000);return [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n=>String(n).padStart(2,"0")).join(":")}
// Keep live nodes (including keyboard focus and the open state of details).
// Updates only touch changed attributes, text or newly appearing rows.
function reconcile(parent,next){
 const keys=new Map([...parent.children].filter(n=>n.dataset.key).map(n=>[n.dataset.key,n]));
 let current=parent.firstChild;
 for(const node of [...next.childNodes]){
  const key=node.dataset?.key;
  const old=key?keys.get(key):current;
  if(!old||old.nodeName!==node.nodeName||old.dataset?.key!==key){
    parent.insertBefore(node,current);continue;
  }
  if(old!==current)parent.insertBefore(old,current);
  if(old.nodeType===3){if(old.data!==node.data)old.data=node.data}
  else{
   for(const a of [...old.attributes])if(a.name!=="open"&&!node.hasAttribute(a.name))old.removeAttribute(a.name);
   for(const a of node.attributes)if(a.name!=="open"&&old.getAttribute(a.name)!==a.value)old.setAttribute(a.name,a.value);
   reconcile(old,node);
  }
  current=old.nextSibling;
 }
 while(current){const next=current.nextSibling;current.remove();current=next}
}
const engines={session:"Один исполнитель",workflow:"Сценарий проекта",swarm:"Swarm",pstack:"P-Stack"};
const ends={research:"Исследование",local:"Локальные изменения",pr:"Pull request",merge:"Слияние",release:"Выпуск",deploy:"Выкладка"};
const phaseNames={Route:"Допуск",Execute:"Выполнение",Verify:"Проверка",Deliver:"Результат"};
const stepNames={"dev.internal.plan":"Проверка прав и проекта","dev.internal.capture":"Снимок интерфейса","dev.internal.check":"Проверка проекта","dev.internal.team":"Старт координатора","dev.internal.status":"Результат миссии","dev.internal.child":"Запуск сценария","dev.internal.result":"Проверка результата","dev.internal.supply":"Передача на поставку","dev.internal.verify":"Подтверждение версии","session.start":"Запуск исполнителя","session.ask":"Работа исполнителя","session.end":"Закрытие сессии","niwa.wait":"Ожидание результата"};
const devStepValue=r=>r&&typeof r==="object"&&r.data&&typeof r.data==="object"&&"value" in r.data?r.data.value:r;
const devStepKey=t=>typeof t?.id==="string"?t.id.replace(/^label:/,""):"";
const reasons={"matched a pinned project procedure":"Для этой задачи есть сценарий проекта","bounded read-only investigation":"Исследование без изменения файлов","one executor and project checks":"Локальная правка с проверками проекта","investigation with sources":"Исследование с проверкой источников","verified pull request with separate roles":"Раздельные роли и обязательная проверка PR","coordinator manages changing work streams":"Координатор распределяет работу по мере уточнения задачи","host policy selected an eligible executor":"Исполнитель определён политикой проекта","available team for local work":"Доступна команда для локальной работы"};
function routing(goal,meta){
 const route=add(goal,"div","","route");
 add(route,"strong",engines[meta.executor]||meta.executor);
 if(ends[meta.task?.delivery]){add(route,"span","  /  ");add(route,"em",ends[meta.task.delivery])}
 if(meta.task?.target)add(route,"span"," · "+meta.task.target);
 if(meta.reason)add(route,"small",reasons[meta.reason]||meta.reason);
}
function report(panel,result,status){
 add(panel,"h2",({done:"Результат подтверждён",failed:"Проверка не пройдена",blocked:"Задача остановлена",unconfirmed:"Итог нужно сверить"})[status]||titles[status]);
 if(!result){add(panel,"p","Полный результат недоступен. Откройте запуск для сверки.","warning");return}
 if(result.summary){
   const exit=/^Check (\\d+) exited \\((\\d+)\\)$/.exec(result.summary);
   add(panel,"p",exit?"Проверка "+exit[1]+" завершилась с кодом "+exit[2]:result.summary,"summary");
 }
 const facts=[...new Set([result.receipt,result.pr,result.revision,...(result.evidence||[])].filter(x=>typeof x==="string"&&x))];
 if(status==="done"&&result.revision)add(panel,"code",result.revision.slice(0,12),"env");
 if(facts.length||result.summary){
   const evidence=add(panel,"details","","receipt");evidence.dataset.key="receipt";
   add(evidence,"summary",facts.length?"Подробности и источники · "+facts.length:"Подробности");
   if(result.summary)add(evidence,"div",result.summary,"full");
   for(const fact of facts)add(evidence,"div",fact);
 }
}
function compare(view,visual,parts){
 const section=add(view,"section","","compare");section.dataset.key="visual-"+visual.after;
 add(section,"h2","Что изменилось");
 add(section,"small",visual.title+" · "+visual.width+" × "+visual.height+" · "+(visual.theme==="dark"?"тёмная тема":"светлая тема"));
 if(!parts){add(section,"p","Снимки недоступны. Откройте подробности запуска.");return}
 const shots=add(section,"div","","shots");
 for(const part of parts){
  const figure=add(shots,"figure"),label=part.phase==="before"?"Было":"Стало";
  add(figure,"figcaption",label);
  const image=add(figure,"img");image.alt=label+" · "+visual.title;
  image.width=visual.width;image.height=visual.height;image.src="data:image/png;base64,"+part.png;
 }
}
function render(entry,d){
 const view=document.createElement("div");
 const s=d.status, steps=d.steps||[], outcome=s.outcome||{}, q=s.requests||[], done=s.state==="finished", now=Date.now();
 const meta=d.development, result=meta&&outcome.status==="done"?outcome.result:null;
 const status=meta&&outcome.status==="done"?(result?.status==="done"&&result.receipt?"done":["failed","blocked"].includes(result?.status)?result.status:"unconfirmed"):outcome.status||(q.length?"waiting":s.state), hero=add(view,"div","","hero line"), goal=add(hero,"div","");
 add(goal,"span",q.length?"Нужно решение":titles[status],"tag "+status);
 add(goal,"h1",entry.name);
 if(meta)routing(goal,meta);
 const links=add(goal,"div","","row");jump(links,"run",entry.run);
 if(meta){
   const child=result?.child||d.related?.run,mission=result?.mission||d.related?.mission,session=result?.session||d.related?.session;
   if(child)jump(links,"run",child,"Запуск исполнителя");
   if(mission)jump(links,"mission",mission);
   if(session)jump(links,"session",session);
 }
 const beginnings=steps.map(t=>Date.parse(t.startedAt)), endings=steps.map(t=>t.endedAt?Date.parse(t.endedAt):done?Date.parse(t.startedAt):now);
 const start=Math.min(...beginnings,Date.parse(entry.requestedAt)), end=done?(Date.parse(d.origin?.finishedAt)||Math.max(...endings)):now;
 const clock=add(hero,"div","");add(clock,"small",done?(d.origin?.finishedAt?"Заняло":"До последнего шага"):"Прошло");add(clock,"div",elapsed(end-start),"clock");
 const phases=d.phases||[];
 const broken=meta&&done&&status!=="done" ? phases.findLastIndex(p=>p.state!=="ahead"&&p.state!=="skipped") : -1;
 const panel=add(view,"div","","panel "+status);
 if(q.length){
 const asks=steps.filter(t=>t.action==="request.ask"&&!t.endedAt);
 const ask=q.length===1&&asks.length===1?asks[0]:null;
 add(panel,"h2",ask&&ask.label!==ask.action?ask.label.replaceAll("_"," "):"Ожидает ответа");const row=add(panel,"div","","row");for(const id of q)jump(row,"request",id)}
 else if(meta&&done&&outcome.status==="done")report(panel,result,status);
 else if(done){
 add(panel,"h2",outcome.status==="done"?"Сценарий завершён":titles[status]);
 const result=outcome.result;
 const v=d.check;
 if(typeof v?.ok==="boolean"){
  const proof=add(panel,"p","","proof "+(v.ok?"done":"failed"));
  add(proof,"code","workflow.check");add(proof,"span",v.ok?"проверка пройдена":"найдены ошибки");
 }
 else if(outcome.status==="done")add(panel,"p",d.checkUnavailable?"Нет доступа к результату проверки":"Отдельная проверка не подтверждена");
 else if(outcome.error?.message)add(panel,"p",outcome.error.message,"summary");
 if(typeof result?.commit==="string"&&/^[a-f0-9]{7,64}$/i.test(result.commit))add(panel,"code","Коммит из результата · "+result.commit);
 }else{
 add(panel,"h2",s.hold?"Операции приостановлены":s.state==="paused"?"Требуется решение":s.waiting?"Ожидание события":"В работе");
 for(const t of steps.filter(t=>!t.endedAt&&t.status==="running").slice(0,4))add(panel,"p",meta?stepNames[t.action]||t.action:t.action);
 }
 if(!done&&typeof d.check?.ok==="boolean"){
  const proof=add(panel,"small","","proof "+(d.check.ok?"done":"failed"));
  add(proof,"code","workflow.check");add(proof,"span",d.check.ok?"Последняя проверка пройдена":"Проверка выявила ошибки");
 }
 if(d.usage&&Number.isFinite(d.usage.total)){
  const c=d.usageCoverage;
  const bits=[(meta?"В этом запуске · ":"")+d.usage.total.toLocaleString("ru")+" токенов"];
  if(c&&c.reported<c.ended)bits.push("учтено ходов "+c.reported+" из "+c.ended);
  if(c?.incomplete)bits.push("неполные данные");
  if(Number.isFinite(d.usage.costUsd)&&(c?c.priced>0:d.usage.costUsd>0)){
   bits.push("$"+d.usage.costUsd.toFixed(4)+(c&&c.priced<c.ended?" за "+c.priced+" из "+c.ended+" ходов":""));
  }
  add(panel,"small",bits.join(" · "));
 }
 if(result?.visual)compare(view,result.visual,d.images);
 const chart=add(view,"div","","chart line");add(chart,"h2","Ход работы");
 const total=phases.length;
 if(total){
  const interrupted=meta&&done&&status!=="done";
  const count=phases.filter((phase,i)=>phase.state==="done"&&i!==broken).length;
  const complete=count===total&&status==="done";
  const meter=add(view,"div","","meter"+(complete?" complete":""));meter.dataset.key="progress"; if(interrupted)meter.classList.add("interrupted",status);
  const progress=add(meter,"div","","progress");
  progress.setAttribute("role","progressbar");progress.setAttribute("aria-label","Завершено известных этапов");
  progress.setAttribute("aria-valuemin","0");progress.setAttribute("aria-valuemax",String(total));progress.setAttribute("aria-valuenow",String(count));
  add(progress,"div","").style.width=(100*count/total)+"%";
  if(broken>=0)add(progress,"div","","interruption").style.width=(100/total)+"%";
  const caption=add(meter,"small",interrupted?"Пройдено ":"Готово ");add(caption,"strong",count+" из "+total);
  add(caption,"span",total%10===1&&total%100!==11?" известного этапа":" известных этапов");
 }
 const intervals=document.createElement("details");intervals.dataset.key="intervals";intervals.className="intervals";
 add(intervals,"summary","Интервалы от старта");
 if(!steps.length)add(view,"p","Пока нет доступных шагов","hint");
 const axis=add(view,"div","","lane axis");add(axis,"span","Этап и шаг");add(axis,"span","Статус");
 add(axis,"span","От старта","interval");add(axis,"span","Время").setAttribute("aria-label","Длительность шага");
 const technical=steps.filter(t=>(t.action==="niwa.now"||meta&&t.action==="session.end"&&t.status==="completed")&&!t.branch);
 const tech=document.createElement("details");tech.dataset.key="tech";tech.className="technical";add(tech,"summary","Технические шаги · "+technical.length);
 const short={done:"Готово",ahead:"Не начато",current:"В работе",waiting:"Ждёт",unknown:"Неясно",cancelled:"Отмена",skipped:"Пропуск",paused:"Пауза"};
 function lane(parent,key,label,state,from,to,number,branch,active=false){
   const el=add(parent,"div","","lane "+(number?"phase ":"step ")+state+(active?" selected":""));
   el.dataset.key=key;
   const name=add(el,"div","","name");
   if(number)add(name,"span",String(number).padStart(2,"0"),"number");
   add(name,"span",label);
   if(branch)add(name,"span",branch,"branch");
   add(el,"span",short[state]||titles[state],"status");
   const known=Number.isFinite(from)&&Number.isFinite(to)&&to>=from;
   const range=known?elapsed(from-start)+" – "+elapsed(to-start):"—";
   add(el,"span",range,"interval");
   if(known){
    const item=add(intervals,"div","","lane");item.dataset.key="range:"+key;
    add(item,"span",label);add(item,"span",range,"interval");
   }
   add(el,"time",elapsed(to-from));return el;
 }
 // One color per branch across phases. Separate collisions while colors remain.
 const tracks=new Map();
 for(const t of steps){
  if(!t.branch||tracks.has(t.branch))continue;
  let index=Array.from(t.branch).reduce((sum,c)=>sum+c.codePointAt(0),0)%3;
  while(tracks.size<3&&Array.from(tracks.values()).includes(index))index=(index+1)%3;
  tracks.set(t.branch,index);
 }
 function checkStatus(row,t){
   if((t.action==="dev.internal.check"||(t.action==="niwa.wait"&&/^test-\d+:wait$/.test(devStepKey(t))))&&t.status==="completed"){
     const cell=row.querySelector(".status");
     if(t.id!==d.localCheckId||typeof d.localCheck?.passed!=="boolean"){cell.textContent="Выполнено";return}
     cell.textContent=d.localCheck.passed?"Пройдено":"Ошибка";
     cell.classList.add(d.localCheck.passed?"done":"failed");
     return;
   }
   if(t.action!=="workflow.check"||t.id!==d.checkedId||typeof d.check?.ok!=="boolean")return;
   const cell=row.querySelector(".status");
   cell.textContent=d.check.ok?"Пройдено":"Ошибка";
   cell.classList.add(d.check.ok?"done":"failed");
 }
 function step(t,parent=view){
   const i=steps.indexOf(t);
   const name=meta&&stepNames[t.action]?stepNames[t.action]:t.action==="request.ask"?"Запрос решения":t.label!==t.action?t.label.replaceAll("_"," "):({"workflow.check":"Проверка сценария","session.ask":"Экспертная проверка","session.start":"Запуск исполнителя"})[t.action]||t.action;
   const state=t.action==="request.ask"&&!t.endedAt&&q.length?"waiting":t.status;
   const row=lane(technical.includes(t)?tech:parent,"step:"+t.id,name,state,beginnings[i],endings[i],0,t.branch,!t.phase&&!t.endedAt&&!done);
   if(t.branch)row.dataset.track=String(tracks.get(t.branch));
   row.title=t.action;checkStatus(row,t);
 }
 phases.forEach((phase,index)=>{
  const group=steps.filter(t=>t.phase===phase.title),active=phase.state==="current"&&!done;
  const state=active&&q.length&&group.some(t=>t.action==="request.ask"&&!t.endedAt)?"waiting":phase.state;
  const from=Math.min(...group.map(t=>beginnings[steps.indexOf(t)]));
  const to=Math.max(...group.map(t=>endings[steps.indexOf(t)]));
  const single=group.length===1&&!group[0].branch&&!technical.includes(group[0])?group[0]:null;
  const merge=single&&((state==="waiting"&&single.action==="request.ask")||(state==="done"&&single.status==="completed"));
  const label=merge&&single.action!=="request.ask"&&single.label!==single.action?single.label.replaceAll("_"," "):phase.title;
  const name=meta?phaseNames[phase.title]||phase.title:phase.title;
  const row=lane(view,"phase:"+phase.title,name,state,from,to,index+1,meta&&merge?stepNames[single.action]:label===phase.title?null:label,active);
  if(index===broken&&["failed","blocked","unconfirmed"].includes(status)){
    row.classList.add(status==="failed"?"stage-error":"stage-blocked");row.querySelector(".status").textContent=status==="failed"?"Ошибка":"Нет итога";
  }
  if(merge){row.title=single.action;checkStatus(row,single);}
  else {
   const branches=group.filter(t=>t.branch);
   const overlap=branches.some(a=>branches.some(b=>a.branch!==b.branch&&beginnings[steps.indexOf(a)]<endings[steps.indexOf(b)]&&beginnings[steps.indexOf(b)]<endings[steps.indexOf(a)]));
   if(overlap){
    const tree=add(view,"details","","branches");tree.dataset.key="parallel:"+phase.title;tree.open=true;
    add(tree,"summary","Параллельные ветви · "+new Set(branches.map(t=>t.branch)).size);
    group.forEach(t=>step(t,t.branch?tree:view));
   }else group.forEach(t=>step(t));
  }
 });
 steps.filter(t=>!phases.some(p=>p.title===t.phase)).forEach(t=>step(t));
 if(technical.length)view.append(tech);
 if(intervals.children.length>1)view.append(intervals);
 if(d.stepsTotal>steps.length||d.hasMore)add(view,"p","Видно шагов "+steps.length+" из "+(d.stepsTotal||"неизвестного числа")+". Полная хронология — в запуске.","hint");
 if(!phases.length)add(view,"p","Сценарий не объявил этапы","hint");
 reconcile($("view"),view);
}
let entries=[], selected="", seq=0, busy=false, nextCursor, oldPage=false;
const historyButton=$("history");
async function developmentData(d,run){
 const plan=d.steps?.find(t=>t.action==="dev.internal.plan"||(t.action==="niwa.wait"&&devStepKey(t)==="authorize:wait"));
 if(!plan||(devPin&&d.origin?.workflow!==devPin))return;
 const read=async q=>{
   const data=await api.call("workflow.inspect",{run,...q});
   if(data.run!==run)throw Error("wrong run");
   return data;
 };
 // Never infer success from the outer workflow, an execution label or agent prose.
 const origin=(await read({section:"origin",includeArgs:true,maxBytes:65536})).origin;
 const result=d.status.outcome;
 if(result?.truncated)d.status=(await read({section:"status",includeResult:true,maxBytes:65536})).status;
 const args=origin?.args;
 if(plan.status!=="completed")return;
 d.development=args&&Object.hasOwn(engines,args.executor)?args:{executor:d.status.outcome?.result?.executor||"DevStart"};
 const visual=d.status.outcome?.result?.visual;
 if(visual&&args?.task?.visual===visual.scenario){
   const parts=d.steps.filter(t=>(t.action==="dev.internal.capture"||(t.action==="niwa.wait"&&(devStepKey(t)==="before:wait"||devStepKey(t)==="after:wait")))&&t.status==="completed");
   if(parts.length===2)try{
     const previews=await Promise.all(parts.map(async t=>{
       const {step}=await read({step:t.id,includeResult:true,includeArgs:false,maxBytes:65536});
       if(step?.id!==t.id)throw Error("wrong preview");
       return devStepValue(step.result);
     }));
     const images=["before","after"].map(phase=>previews.find(p=>p?.phase===phase&&p.id===visual.scenario&&p.hash===visual[phase]
       &&p.width===visual.width&&p.height===visual.height&&p.theme===visual.theme
       &&typeof p.png==="string"&&p.png.length<=61440&&/^iVBORw0KGgo[A-Za-z0-9+/]+=*$/.test(p.png)));
     if(images.every(Boolean))d.images=images;
   }catch{d.images=undefined}
 }
 const gate=d.steps.findLast(t=>(t.action==="dev.internal.check"||(t.action==="niwa.wait"&&/^test-\d+:wait$/.test(devStepKey(t))))&&t.status==="completed");
 if(gate){
   const {step}=await read({step:gate.id,includeResult:true,includeArgs:false});
   if(step?.id===gate.id){d.localCheck=devStepValue(step.result);d.localCheckId=step.id}
 }
 const start=d.steps.find(t=>(["dev.internal.child","dev.internal.team","session.start"].includes(t.action)||(t.action==="niwa.wait"&&["start-child:wait","team:wait","engineer:wait"].includes(devStepKey(t))))&&t.status==="completed");
 if(start&&!d.status.outcome?.result){
   const {step}=await read({step:start.id,includeResult:true});
   if(step?.id===start.id)d.related=devStepValue(step.result);
 }
}
function options(){
 const term=search.value.trim().toLowerCase();
 if(document.activeElement===picker)return;
 const signature=JSON.stringify([term,selected,entries.map(r=>[r.run,r.name,r.state,r.requests])]);
 if(picker.dataset.signature===signature)return;
 picker.dataset.signature=signature;
 picker.replaceChildren();
 const choice=add(picker,"option","Сменить запуск");choice.value="";choice.disabled=true;choice.selected=true;
 const found=entries.filter(r=>(r.name+" "+r.run).toLowerCase().includes(term));
 const group=r=>r.state==="finished"?2:r.requests?0:1;
 for(const [i,title] of ["Нужно решение","В работе","Закончились"].entries()){
   const set=found.filter(r=>group(r)===i);
   if(!set.length)continue;
   const box=add(picker,"optgroup","");box.label=title+" · "+set.length;
   for(const r of set){
     const at=new Date(r.requestedAt).toLocaleString("ru",{day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit"});
     const option=add(box,"option",r.name+(found.some(x=>x.run!==r.run&&x.name===r.name)?" · "+at:""));option.value=r.run;
   }
 }
 if(!found.length)choice.textContent="Нет совпадений";
}
async function load(refresh=true,cursor){
 const token=++seq;busy=true;$("refresh").hidden=true;
 try{
 if(!(await api.viewer()).isOwner)throw Error("owner");
 if(refresh){
 const list=await api.call("workflow.runs",{limit:80,...(devPin?{workflow:devPin}:{}),...(cursor?{cursor}:{})});if(token!==seq)return;
 entries=list.entries;
 oldPage=!!cursor;nextCursor=list.nextCursor;
 historyButton.hidden=!nextCursor&&!oldPage;
 historyButton.textContent=nextCursor?"Более ранние запуски":"К последним запускам";
 if(!entries.some(r=>r.run===selected))selected=(entries.find(r=>r.requests&&r.state!=="finished")||entries.find(r=>r.state!=="finished")||entries[0])?.run||"";
 options();
 $("sync").textContent=(list.hasMore||oldPage?(oldPage?"На странице ":"Последние ")+entries.length+" из "+list.total+" · ":"")+"Обновлено "+new Date().toLocaleTimeString("ru");
 }
 const entry=entries.find(r=>r.run===selected);
 if(!entry){view.textContent="Запусков пока нет. Здесь появятся этапы зарегистрированных сценариев.";return}
 try{
 const run=selected;
 const d=await api.call("workflow.inspect",{run,limit:60});
 // Keep a hard cap on catch-up reads. A partial page is explicitly labelled.
 for(let n=0;n<3&&d.nextCursor&&token===seq;n++){
   const page=await api.call("workflow.inspect",{run,limit:60,cursor:d.nextCursor});
   if(page.run!==run)throw Error();
   d.steps.push(...(page.steps||[]));d.nextCursor=page.nextCursor;d.hasMore=page.hasMore;
 }
 if(token!==seq)return;
 await developmentData(d,run);
 const check=d.steps?.findLast(t=>t.action==="workflow.check"&&t.status==="completed");
 if(check&&!d.hasMore&&token===seq){
   // A workflow's own success flag never attests to a check.
   try{
    const proof=await api.call("workflow.inspect",{run,step:check.id,includeResult:true});
    if(proof.run===run&&proof.step?.id===check.id){d.check=proof.step.result;d.checkedId=check.id}
   }catch{d.checkUnavailable=true}
 }
 if(token!==seq)return;
 if(d.run!==selected||!d.status)throw Error();
 render(entry,d);
 }catch{if(token===seq){$("refresh").hidden=false;view.replaceChildren();add(view,"h1",entry.name);jump(view,"run",entry.run);add(view,"p","Подробности недоступны. Проверьте право workflow.inspect.")}}
 }catch{if(token===seq){$("refresh").hidden=false;picker.replaceChildren();entries=[];historyButton.hidden=true;view.textContent="Запуски недоступны. Нужны личный доступ и право workflow.runs.";$("sync").textContent=""}}
 finally{if(token===seq)busy=false}
}
picker.onchange=()=>{if(picker.value){selected=picker.value;picker.selectedIndex=0;view.textContent="Открываю…";load(false)}};
search.oninput=()=>{options();if(picker.length===2&&search.value){picker.selectedIndex=1;picker.onchange()}};
historyButton.onclick=()=>{if(!busy){search.value="";selected="";load(true,nextCursor)}};
$("refresh").onclick=()=>load();
load(); setInterval(()=>{if(!busy&&!document.hidden&&document.activeElement!==picker&&document.activeElement!==search)load(!oldPage)},10000);
</script></body></html>`;
