// Self-contained App bundle. Data is fetched only through the viewer's injected bridge.
export function documentFor(page: string, title: string) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:var(--background);color:var(--foreground);font:15px/1.48 var(--font-sans,system-ui)}
main{max-width:860px;margin:auto;padding:clamp(16px,4vw,40px);overflow-wrap:anywhere}
header,article,.line{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header{margin-bottom:15px;justify-content:space-between}h1{font-size:clamp(23px,4vw,32px);letter-spacing:-.03em;margin:0}
h2,summary{font-size:14px;font-weight:600;margin:22px 0 8px}article{padding:16px 0;align-items:baseline;border-top:1px solid var(--border)}
article div{flex:1 1 240px;min-width:0}article button{display:block;margin-top:8px}article div.line button{margin:0}article div.line{justify-content:space-between}article button{font-size:14px}article aside{min-height:24px}strong{font-size:16px}p{margin:4px 0;white-space:pre-wrap}
small,time,#sync{color:var(--muted-foreground);font-size:13px;font-variant-numeric:tabular-nums}
button,summary{cursor:pointer}button{border:1px solid var(--border);background:var(--card);color:inherit;border-radius:3px;padding:8px 13px;font:inherit;min-height:40px}
button:hover,summary:hover{background:var(--muted)}:focus-visible{outline:2px solid var(--primary);outline-offset:3px}
output{display:block;color:var(--muted-foreground);padding:16px 0}aside{font-size:13px;display:flex;gap:7px;align-items:center}
aside{color:var(--tone,var(--muted-foreground));font:12px/1.5 var(--font-mono,monospace)}
.done{--tone:var(--state-done)}.attention{--tone:var(--state-waiting)}.cancelled{--tone:var(--state-idle)}
code{display:block;font:13px/1.5 var(--font-mono,monospace);white-space:pre-wrap;padding:10px;background:var(--muted);border-radius:3px}
details{margin-top:14px}summary{padding:10px 0}article details,article summary{margin:0}
[role=alert]{padding:12px 0;color:var(--destructive)}
h1, #reload[hidden]{display:none}
h2{font-size:17px;letter-spacing:-.02em}h2:before{content:"";display:inline-block;width:4px;height:14px;background:var(--primary);border-radius:0;margin-right:8px;vertical-align:-1px}
article{gap:6px 12px}article aside{order:-1}article div{flex-basis:100%}article aside + div{margin-top:0}
article time,article small{display:block;margin-top:6px}article details summary{color:var(--muted-foreground);font-size:13px;padding:4px 0}
input{font:inherit;padding:9px 12px;border:1px solid var(--border);color:inherit;background:var(--card);width:100%;border-radius:3px}
.count{font:13px var(--font-mono,monospace);margin-left:9px;color:var(--primary)}
.dark article p{color:#c3d1df}
.dark article aside{color:var(--tone,var(--work-violet))}
.dark article button,.dark article details summary{color:var(--primary)}
.dark .pending,.dark .waiting{--tone:var(--state-waiting)}
.dark .source{color:var(--work-violet)}.dark article .caution{color:var(--state-decision)}
.dark time{color:var(--work-time)}.dark .stamp{color:var(--muted-foreground)}
time,#sync,.source{font:12px/1.6 var(--font-mono,monospace)}
.dark .line button{background:transparent;border-color:var(--border)}
.dark .line button:hover{background:var(--card);color:var(--brand-top)}
[hidden]{display:none!important}code{user-select:all;overflow-wrap:anywhere}
</style></head>
<body><main><header><div><h1>${title}</h1><span id="sync" role="status">Загрузка…</span></div>
<button id="reload" hidden>Повторить</button></header><section id="rows"></section></main>
<script>
const page=${JSON.stringify(page)}, bridge=window.niwa;
const rows=document.getElementById("rows"), stamp=document.getElementById("sync"), reload=document.getElementById("reload");
const labels={pending:"Поручено",waiting:"Ожидается ответ",attention:"Нужна проверка",done:"Подтверждено",cancelled:"Отменено"};
const date=ms=>new Date(ms).toLocaleString("ru",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"});
function node(parent,tag,value){
 const el=document.createElement(tag); if(value!=null)el.textContent=value;parent.append(el);return el;
}
function failed(el,error){
 const msg=node(el,"p",error?.code==="denied"||error?.status===403?"Нет доступа к этому разделу.":"Не удалось получить данные. Обновите страницу.");
 msg.setAttribute("role","alert");
}
function button(parent,label,fn){
 const b=node(parent,"button",label);
 b.addEventListener("click",async()=>{try{await fn()}catch(err){failed(parent,err)}});
}
function card(parent,title,detail,status){
 const line=node(parent,"article"), body=node(line,"div");node(body,"strong",title);
 if(detail)node(body,"p",detail);
 if(status)node(line,"aside",labels[status]||status).className=status;
 return body;
}
function fold(parent,title){
 const box=node(parent,"details");node(box,"summary",title);return box;
}
function delivery(parent,d){
 const body=card(parent,d.subject,d.expected,d.status);
 if(d.dueAt!=null)node(body,"time","Срок · "+date(d.dueAt));
 if(d.remote)node(body,"small","Передано исполнителю").className="source";
 if(d.uncertain)node(body,"p","Исход неизвестен. Сначала сверьте результат у исполнителя.").className="caution";
 if(d.status==="attention"&&!d.uncertain)node(body,"p","Подтверждения пока нет. Уточните результат у исполнителя.");
 if(d.updatedAt){
   const stamp=node(body,"time");
   node(stamp,"span",d.receipt?"Квитанция получена · ":"Изменено · ").className="stamp";
   node(stamp,"span",date(d.updatedAt));
 }
 const info=fold(body,d.receipt?"Квитанция и поручение":"Подробности");
 if(d.receipt){node(info,"small","Квитанция");node(info,"code",d.receipt)}
 node(info,"small","Поручение");node(info,"code",d.key);
}
function section(parent,title,items,render){
 if(!items.length)return;
 if(title)node(node(parent,"h2",title),"span",String(items.length)).className="count";
 items.slice(0,5).forEach(item=>render(parent,item));
 if(items.length>5){
   const rest=fold(parent,"Ещё "+(items.length-5));
   items.slice(5).forEach(item=>render(rest,item));
 }
}
async function pages(action,field){
 const entries=[];let cursor;
 do{
   const result=await bridge.call(action,cursor?{cursor}:{});
   entries.push(...result[field]);cursor=result.nextCursor;
 }while(cursor);
 return entries;
}
async function render(el){
 if(page==="apps"){
   const all=await pages("app.list","apps");
   const active=all.filter(a=>a.head&&!a.removed&&a.id!=="initiative-apps");
   const show=(parent,a)=>{
     const body=card(parent,a.title);body.className="line";
     button(body,"Открыть",()=>bridge.ui.navigate("niwa://entity/app/"+encodeURIComponent(a.id)));
   };
   section(el,"Закреплены",active.filter(a=>a.pinned),show);
   section(el,"Доступные приложения",active.filter(a=>!a.pinned),show);
 }else if(page==="rin"){
   const {personal,board}=await bridge.call("rin.now",{limit:10});
   try{
     const {items,uncertain}=await bridge.call("initiative.view",{});
     const open=items.filter(d=>d.status==="attention"), pending=items.filter(d=>d.status==="pending"||d.status==="waiting");
     section(el,"Нужно ваше внимание",open,(p,d)=>card(p,d.subject,uncertain.includes(d.key)?"Сверьте исход перед повтором":d.expected));
     section(el,"Жду подтверждения",pending,(p,d)=>card(p,d.subject,d.dueAt?date(d.dueAt):d.expected));
   }catch(err){failed(el,err)}
   if(personal.brief&&!personal.items.length&&!el.children.length)node(el,"p",personal.brief);
   section(el,"Сейчас",personal.items,(p,i)=>card(p,i.text,null,({case:"Дело",attention:"Внимание",commitment:"Обещание"})[i.kind]));
   if(board?.changes.items.length){
     const changes=fold(el,"Изменения");
     board.changes.items.forEach(c=>card(changes,c.text,date(c.at)));
   }
 }else{
   if(page==="attention"){
     try{
       const questions=await pages("initiative.inbox","requests");
       section(el,"Нужен ответ",questions,(p,q)=>{
         const body=card(p,q.title,q.deadline==null?null:"До "+date(q.deadline));
         button(body,"Рассмотреть",()=>bridge.requests.review(q.id));
       });
     }catch(err){failed(el,err)}
   }
   const {items,findings,proposals,uncertain,delegated,connections=[]}=await bridge.call("initiative.view",{});
   const remoteKeys=new Set(delegated),unknownKeys=new Set(uncertain);
   for(const item of items){item.remote=remoteKeys.has(item.key);item.uncertain=unknownKeys.has(item.key)}
   function evidence(parent,f){
     const body=card(parent,f.impact||f.conclusion||"Возможная связь",f.evidence.join(" · "),f.impact?null:f.conclusion?"Вывод":"Гипотеза");
     if(f.totalChars>f.evidence.join("").length)node(fold(body,"Все сведения · "+f.totalChars+" знаков"),"code",f.readHint);
   }
   if(page==="attention"){
     section(el,"Проверить",items.filter(d=>d.status==="attention"),delivery);
     section(el,"Наблюдаемый ущерб",findings.filter(f=>f.impact),evidence);
     section(el,"Новые выводы",findings.filter(f=>f.conclusion),evidence);
     section(el,"Предложения",proposals,(p,r)=>{
       const body=card(p,r.title,r.expected||"Обсудите с агентом","Ждёт решения");
       node(fold(body,"Основание"),"code",[r.rule,...(r.refs||[])].join(" · "));
     });
   }else if(page==="assigned"){
     section(el,"В работе",items.filter(d=>!["done","cancelled"].includes(d.status)),delivery);
   }else{
     section(el,"Готово",items.filter(d=>d.status==="done"&&d.receipt),delivery);
     const cancelled=items.filter(d=>d.status==="cancelled");
     if(cancelled.length)section(fold(el,"Отменённые"),"",cancelled,delivery);
     if(connections.length)section(fold(el,"Возможные связи"),"",connections,(p,c)=>card(p,c.reference,c.evidence.join(" · "),"Гипотеза"));
     const quiet=findings.filter(f=>!f.impact&&!f.conclusion);
     if(quiet.length)section(fold(el,"Что изменилось"),"",quiet,evidence);
   }
 }
 if(!el.children.length)node(el,"output",({attention:"Сейчас ничего не требует внимания.",assigned:"Нет открытых поручений.",results:"Подтверждённых результатов пока нет.",apps:"Нет доступных приложений.",rin:"Нет открытых дел."})[page]);
}
async function refresh(){
 if(reload.disabled)return;
 reload.disabled=true;
 const content=document.createElement("section");
 try{await render(content)}catch(err){failed(content,err)}
 const cards=[...content.querySelectorAll("article")];
 if(cards.length>5){
   const search=document.createElement("input");search.type="search";search.placeholder="Найти по названию или номеру";search.setAttribute("aria-label",search.placeholder);content.prepend(search);
   search.oninput=()=>{const q=search.value.toLowerCase().trim();for(const a of cards){a.hidden=!a.textContent.toLowerCase().includes(q);if(!a.hidden&&a.parentElement.tagName==="DETAILS")a.parentElement.open=!!q}}
 }
 rows.replaceChildren(content);
 reload.hidden=!content.querySelector("[role=alert]");
 stamp.textContent=content.querySelector("[role=alert]")?"Данные неполны":"Обновлено · "+date(Date.now());
 reload.disabled=false;
}
reload.addEventListener("click",refresh);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh()});
setInterval(()=>{if(!document.hidden&&!rows.querySelector("details[open]")&&!rows.contains(document.activeElement))refresh()},60000);
refresh();
</script></body></html>`;
}
