import type { AppPublishInput } from "./records.ts";

export function developmentApp(expectedHead: string | null = null): AppPublishInput {
  return {
    id: "development",
    title: "Разработка",
    expectedHead,
    permissions: { actions: ["workflow.runs", "workflow.inspect"] },
    html: documentHtml,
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
select,button,summary{cursor:pointer}select{max-width:210px}input[type="search"]{width:125px}
:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
h1{font-size:clamp(24px,3vw,34px);line-height:1.18;letter-spacing:-.035em;margin:4px 0 8px}h2{font-size:17px;margin:0}
small,footer,output,summary,.hint{color:var(--quiet);font-size:13px}
time,.number,.status,.clock,.axis,.tag,output,.branch{font:13px/1.5 var(--font-mono,monospace);font-variant-numeric:tabular-nums}
.hero{margin-bottom:14px}.hero>div:first-child{flex:1 1 300px}.clock{font-size:22px;text-align:right}
.jump{padding:0;min-height:24px;border:0;color:var(--live);background:transparent;font-size:14px}
.jump:hover{color:var(--live);text-decoration:underline;background:transparent}.dark .jump:hover{color:var(--brand-top)}
.panel{border-block:1px solid var(--border);padding:13px 0;gap:6px 18px}.panel h2{font-size:16px}.panel small{flex-basis:100%}.panel p{margin:0}
.chart{margin:23px 0 10px}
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
.progress>div{height:100%;background:var(--live)}.complete .progress>div{background:var(--ok)}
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
<div id="view">Читаю запуски…</div></main>
<script>
const api=window.niwa, $=id=>document.getElementById(id), view=$("view"), picker=$("runs"), search=$("search");
const titles={done:"Завершено",completed:"Готово",failed:"Ошибка",running:"В работе",paused:"На паузе",current:"Сейчас",ahead:"Не начато",waiting:"Ожидание",unknown:"Исход неизвестен",skipped:"Пропущено",cancelled:"Отменено",superseded:"Заменено",finished:"Завершено"};
function add(parent,tag,text,cls=""){const el=document.createElement(tag);el.className=cls;el.textContent=text;parent.append(el);return el}
function jump(parent,type,id){const el=add(parent,"button",(type==="request"?"Открыть вопрос":"Открыть запуск")+" ↗","jump");el.title=id;el.dataset.entity=id;el.dataset.key=type+":"+id;el.onclick=()=>api.ui.navigate("niwa://entity/"+type+"/"+encodeURIComponent(id)).catch(()=>{$("sync").textContent="Переход недоступен"})}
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
function render(entry,d){
 const view=document.createElement("div");
 const s=d.status, steps=d.steps||[], outcome=s.outcome||{}, q=s.requests||[], done=s.state==="finished", now=Date.now();
 const status=outcome.status||(q.length?"waiting":s.state), hero=add(view,"div","","hero line"), goal=add(hero,"div","");
 add(goal,"span",q.length?"Нужно решение":titles[status],"tag "+status);
 add(goal,"h1",entry.name); jump(goal,"run",entry.run);
 const beginnings=steps.map(t=>Date.parse(t.startedAt)), endings=steps.map(t=>t.endedAt?Date.parse(t.endedAt):done?Date.parse(t.startedAt):now);
 const start=Math.min(...beginnings,Date.parse(entry.requestedAt)), end=done?Math.max(...endings):now;
 const clock=add(hero,"div","");add(clock,"small",done?"До последнего шага":"Прошло");add(clock,"div",elapsed(end-start),"clock");
 const phases=d.phases||[];
 const panel=add(view,"div","","panel "+status);
 if(q.length){
 const asks=steps.filter(t=>t.action==="request.ask"&&!t.endedAt);
 const ask=q.length===1&&asks.length===1?asks[0]:null;
 add(panel,"h2",ask&&ask.label!==ask.action?ask.label.replaceAll("_"," "):"Ожидает ответа");const row=add(panel,"div","","row");for(const id of q)jump(row,"request",id)}
 else if(done){
 add(panel,"h2",outcome.status==="done"?"Сценарий завершён":titles[status]);
 const result=outcome.result;
 const v=d.check;
 if(typeof v?.ok==="boolean"){
  const proof=add(panel,"p","","proof "+(v.ok?"done":"failed"));
  add(proof,"code","workflow.check");add(proof,"span",v.ok?"проверка пройдена":"найдены ошибки");
 }
 else add(panel,"p","Отдельная проверка не подтверждена");
 if(typeof result?.commit==="string"&&/^[a-f0-9]{7,64}$/i.test(result.commit))add(panel,"code","Коммит из результата · "+result.commit);
 }else{
 add(panel,"h2",s.hold?"Операции приостановлены":s.state==="paused"?"Требуется решение":s.waiting?"Ожидание события":"В работе");
 for(const t of steps.filter(t=>!t.endedAt&&t.status==="running").slice(0,4))add(panel,"p",t.action);
 }
 if(!done&&typeof d.check?.ok==="boolean"){
  const proof=add(panel,"small","","proof "+(d.check.ok?"done":"failed"));
  add(proof,"code","workflow.check");add(proof,"span",d.check.ok?"Последняя проверка пройдена":"Проверка выявила ошибки");
 }
 if(d.usage)add(panel,"small",d.usage.total.toLocaleString("ru")+" токенов · $"+d.usage.costUsd.toFixed(4));
 const chart=add(view,"div","","chart line");add(chart,"h2","Ход работы");
 const total=phases.length;
 if(total){
  const count=phases.filter(phase=>phase.state==="done").length;
  const complete=count===total&&outcome.status==="done";
  const meter=add(view,"div","","meter"+(complete?" complete":""));meter.dataset.key="progress";
  const progress=add(meter,"div","","progress");
  progress.setAttribute("role","progressbar");progress.setAttribute("aria-label","Завершено известных этапов");
  progress.setAttribute("aria-valuemin","0");progress.setAttribute("aria-valuemax",String(total));progress.setAttribute("aria-valuenow",String(count));
  add(progress,"div","").style.width=(100*count/total)+"%";
  const caption=add(meter,"small","Готово ");add(caption,"strong",count+" из "+total);
  add(caption,"span",total%10===1&&total%100!==11?" известного этапа":" известных этапов");
 }
 const intervals=document.createElement("details");intervals.dataset.key="intervals";intervals.className="intervals";
 add(intervals,"summary","Интервалы от старта");
 if(!steps.length)add(view,"p","Пока нет доступных шагов","hint");
 const axis=add(view,"div","","lane axis");add(axis,"span","Этап и шаг");add(axis,"span","Статус");
 add(axis,"span","От старта","interval");add(axis,"span","Время").setAttribute("aria-label","Длительность шага");
 const technical=steps.filter(t=>t.action==="niwa.now"&&!t.branch);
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
   if(t.action!=="workflow.check"||t.id!==d.checkedId||typeof d.check?.ok!=="boolean")return;
   const cell=row.querySelector(".status");
   cell.textContent=d.check.ok?"Пройдено":"Ошибка";
   cell.classList.add(d.check.ok?"done":"failed");
 }
 function step(t,parent=view){
   const i=steps.indexOf(t);
   const name=t.action==="request.ask"?"Запрос решения":t.label!==t.action?t.label.replaceAll("_"," "):({"workflow.check":"Проверка сценария","session.ask":"Экспертная проверка","session.start":"Запуск исполнителя"})[t.action]||t.action;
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
  const row=lane(view,"phase:"+phase.title,phase.title,state,from,to,index+1,label===phase.title?null:label,active);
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
let entries=[], selected="", seq=0, busy=false;
function options(){
 const term=search.value.trim().toLowerCase();
 if(document.activeElement===picker)return;
 const signature=JSON.stringify([term,selected,entries.map(r=>[r.run,r.name])]);
 if(picker.dataset.signature===signature)return;
 picker.dataset.signature=signature;
 picker.replaceChildren();
 const choice=add(picker,"option","Сменить запуск");choice.value="";choice.disabled=true;choice.selected=true;
 for(const r of entries.filter(r=>(r.name+" "+r.run).toLowerCase().includes(term))){
 const option=add(picker,"option",r.name+(entries.filter(x=>x.name===r.name).length>1?" · "+r.run.slice(-6):""));option.value=r.run}
 if(picker.length===1)choice.textContent="Нет совпадений";
}
async function load(refresh=true){
 const token=++seq;busy=true;$("refresh").hidden=true;
 try{
 if(!(await api.viewer()).isOwner)throw Error("owner");
 if(refresh){
 const list=await api.call("workflow.runs",{limit:80});if(token!==seq)return;
 entries=list.entries;
 if(!entries.some(r=>r.run===selected))selected=entries[0]?.run||"";
 options();
 $("sync").textContent=(list.hasMore?"Последние "+entries.length+" из "+list.total+" · ":"")+"Обновлено "+new Date().toLocaleTimeString("ru");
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
 const check=d.steps?.findLast(t=>t.action==="workflow.check"&&t.status==="completed");
 if(check&&!d.hasMore&&token===seq){
   // A workflow's own success flag never attests to a check.
   try{
    const proof=await api.call("workflow.inspect",{run,step:check.id,includeResult:true});
    if(proof.run===run&&proof.step?.id===check.id){d.check=proof.step.result;d.checkedId=check.id}
   }catch{}
 }
 if(token!==seq)return;
 if(d.run!==selected||!d.status)throw Error();
 render(entry,d);
 }catch{if(token===seq){$("refresh").hidden=false;view.replaceChildren();add(view,"h1",entry.name);jump(view,"run",entry.run);add(view,"p","Подробности недоступны. Проверьте право workflow.inspect.")}}
 }catch{if(token===seq){$("refresh").hidden=false;picker.replaceChildren();entries=[];view.textContent="Запуски недоступны. Нужны личный доступ и право workflow.runs.";$("sync").textContent=""}}
 finally{if(token===seq)busy=false}
}
picker.onchange=()=>{if(picker.value){selected=picker.value;picker.selectedIndex=0;view.textContent="Открываю…";load(false)}};
search.oninput=()=>{options();if(picker.length===2&&search.value){picker.selectedIndex=1;picker.onchange()}};
$("refresh").onclick=()=>load();
load(); setInterval(()=>{if(!busy&&!document.hidden&&document.activeElement!==picker&&document.activeElement!==search)load()},10000);
</script></body></html>`;
