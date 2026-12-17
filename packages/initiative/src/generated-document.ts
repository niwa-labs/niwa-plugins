import type { Blueprint } from "./generator.ts";

// The model supplies typed field names and plain text only. Source values arrive through the viewer's broker at open time.
export function generatedDocument(id: string, digest: string, plan: Blueprint) {
  const { filters: _privateFilters, ...display } = plan;
  const options = JSON.stringify({ id, digest, plan: display }).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title></title>
<style>
:root{color-scheme:light dark;--paper:var(--niwa-bg,light-dark(#f7f8fa,#15171a));--ink:var(--niwa-fg,light-dark(#191e29,#f5f6fa));--muted:light-dark(#575f70,#b2b9c9);--rule:light-dark(#dce0e7,#383d49);--accent:light-dark(#24564b,#9bd9c2);--panel:light-dark(#fff,#21242a)}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--paper);font:15px/1.5 system-ui,sans-serif}
main{width:min(1060px,100%);margin:auto;padding:clamp(16px,4vw,48px)}
p,h1,h2{margin:0}h1{font-size:clamp(24px,4vw,38px);line-height:1.15;letter-spacing:-.04em;text-wrap:balance}
p{color:var(--muted);max-width:70ch;margin:8px 0 20px;overflow-wrap:anywhere}
button,input,select{font:inherit;color:inherit;background:var(--panel);border:1px solid var(--rule);border-radius:8px;padding:8px 12px;min-width:0;max-width:100%}
button{cursor:pointer}button:disabled{opacity:.55;cursor:default}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--accent)}
.filters{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 18px}input{flex:1 1 11rem}select{flex:0 1 15rem}
#count{font-variant-numeric:tabular-nums;color:var(--accent);font-weight:600}#content{margin-top:14px}
section{margin:12px 0 20px;overflow:auto;border:1px solid var(--rule);border-radius:12px;background:var(--panel)}
h2{font-size:17px;font-weight:600;padding:14px 16px;overflow-wrap:anywhere}table{border-collapse:collapse;width:100%;text-align:left}
th,td{padding:10px 14px;vertical-align:top;overflow-wrap:anywhere;min-width:105px;border-bottom:1px solid var(--rule)}
th{font-size:13px;font-weight:500;white-space:nowrap;color:var(--muted)}th button{font:inherit;border:0;padding:0;text-align:left}
tr:last-child td{border:0}.bar{display:grid;grid-template-columns: minmax(75px,32%) 1fr 3em;gap:12px;align-items:center;margin:14px 16px}
.bar>span{overflow-wrap:anywhere}.bar>b{height:8px;background:var(--accent);border-radius:4px}.bar>strong{text-align:right;font-variant-numeric:tabular-nums}
[role=alert]{color:light-dark(#952926,#ffaba6)}
@media print{.filters{display:none}section{overflow:visible}main{padding:0}}
</style></head>
<body><main><h1></h1><p id="caption"></p>
<div class="filters" role="search"><input aria-label="Поиск по таблице" type="search" placeholder="Поиск по таблице">
<select aria-label="Группа"></select><button type="button" id="refresh">Обновить</button></div>
<div id="count" role="status" aria-live="polite"></div><div id="content"></div>

</main><script>
"use strict";
const {id,digest,plan}=${options};
const select=s=>document.querySelector(s), group=select("select"), search=select("input"), content=select("#content"),
  count=select("#count");
document.title=select("h1").textContent=plan.title;select("#caption").textContent=plan.description;
const add=(el,tag,text)=>{const a=document.createElement(tag);if(text!=null)a.textContent=String(text);el.append(a);return a};
const display=(field,v)=>v==null?"—":typeof v==="number"&&["dueAt","updatedAt"].includes(field)?new Date(v).toLocaleString("ru"):String(v);
const groupName=r=>display(plan.groupBy,r[plan.groupBy]);
let data=[],offset=0,sort=plan.sortBy,direction=plan.order==="desc"?-1:1,sizes=[],ready=false;
function table(rows,title){
 const wrap=add(content,"section");if(title)add(wrap,"h2",title);
 const t=add(wrap,"table"),head=add(add(t,"thead"),"tr");
 for(const c of plan.columns){
  const cell=add(head,"th"),button=add(cell,"button",c.label+(c.field===sort?(direction===1?" ↑":" ↓"):""));
  if(c.field===sort)cell.setAttribute("aria-sort",direction===1?"ascending":"descending");
  button.onclick=()=>{direction=sort===c.field?-direction:1;sort=c.field;offset=0;render()};
 }
 const body=add(t,"tbody");
 for(const r of rows){const row=add(body,"tr");for(const c of plan.columns)add(row,"td",display(c.field,r[c.field]))}
}
function grouped(rows){
 const groups=new Map();
 for(const r of rows){const k=groupName(r);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r)}
 return groups;
}
function render(){
 if(!ready)return;
 content.replaceChildren();
 const query=search.value.trim().toLocaleLowerCase();
 const rows=data.filter(r=>(!group.value||groupName(r)===group.value)&&plan.columns.some(c=>display(c.field,r[c.field]).toLocaleLowerCase().includes(query)));
 rows.sort((a,b)=>direction*String(a[sort]??"").localeCompare(String(b[sort]??""),"ru",{numeric:true}));
 const groups=grouped(rows);
 sizes=Array.from(groups.values(),v=>v.length);

 const visible=rows.slice(offset,offset+100);
 count.textContent=!data.length?"Подходящих записей пока нет.":!rows.length?"По этим условиям ничего не найдено.":
   "Найдено "+rows.length+" из "+data.length+(rows.length>100?" · строки "+(offset+1)+"–"+(offset+visible.length):"");
 if(!rows.length)return;
 if(plan.layout==="summary"){
   const c=add(content,"section");const max=Math.max(...sizes);
   if(groups.size>12)add(c,"h2","12 крупнейших групп из "+groups.size);
   for(const [name,list] of Array.from(groups).sort((a,b)=>b[1].length-a[1].length).slice(0,12)){
    const bar=add(c,"div");bar.className="bar";add(bar,"span",name);add(bar,"b").style.width=(list.length/max*100)+"%";add(bar,"strong",list.length)
   }
 }
 if(rows.length>100){
  const nav=add(content,"nav");nav.setAttribute("aria-label","Страницы отчёта");
  for(const [title,step] of [["Назад",-100],["Далее",100]]){
   const b=add(nav,"button",title);b.disabled=offset+step<0||offset+step>=rows.length;
   b.onclick=()=>{offset+=step;render()};
  }
 }
 if(plan.layout==="groups"){for(const [name,list] of grouped(visible))table(list,name+" · "+groups.get(name).length)}
 else table(visible);
}
async function refresh(){
 ready=false;data=[];sizes=[];offset=0;group.replaceChildren();content.replaceChildren();
 count.setAttribute("role","status");count.textContent="Загружаем данные…";select("#refresh").disabled=true;
 try{
  let page=await window.niwa.call("initiative.dataset",{id,digest});
  const all=page.rows.slice(),snapshot=page.snapshot,total=page.total??all.length;
  while(page.truncated){
   if(!snapshot||page.nextOffset!==all.length||!page.rows.length||all.length>=total)throw Error("Invalid page");
   count.textContent="Загружено "+all.length+" из "+total;
   page=await window.niwa.call("initiative.dataset",{id,digest,snapshot,offset:page.nextOffset});
   if(page.snapshot!==snapshot||page.total!==total)throw Error("Stale page");
   all.push(...page.rows);
  }
  if(all.length!==total)throw Error("Incomplete dataset");
  data=all;
  add(group,"option","Все группы").value="";
  for(const name of new Set(data.map(groupName)))add(group,"option",name).value=name;
  ready=true;render();
 }catch{ready=false;data=[];group.replaceChildren();content.replaceChildren();count.setAttribute("role","alert");count.textContent="Источник недоступен. Проверьте права и обновите данные."}
 finally{select("#refresh").disabled=false}
}
// The embedded app has allow-scripts only. Native form submissions are blocked.
search.oninput=group.onchange=()=>{offset=0;render()};select("#refresh").onclick=refresh;
search.onkeydown=e=>{if(e.key==="Enter"&&!e.isComposing)select("#refresh").click()};refresh();
</script></body></html>`;
}
