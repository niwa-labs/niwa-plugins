import { actionName } from "@niwa-labs/niwa/core";
import type { connectAsOwner } from "@niwa-labs/niwa/testing";
import { eventually } from "@niwa-labs/niwa/testing";

// The sample actually checks a separate workflow file. No repository or external services.
export async function waitingRun(owner: Awaited<ReturnType<typeof connectAsOwner>>, home: string) {
  const file = home + "/development.ts",
    source = home + "/sample.ts",
    packaging = home + "/packaging.ts";
  await Bun.write(packaging, 'export default workflow({output:z.string()}, async()=>"package");');
  await Bun.write(source, "export default workflow({output:z.number()}, async()=>42);");
  await Bun.write(
    file,
    `export default workflow({
 description:"Local verification",
 phases:[{title:"Подготовка"},{title:"Разбор"},{title:"Решение"},{title:"Проверка"}],
 uses:["workflow.check"],output:z.json()
 },async()=>{
 phase("Подготовка"); await now();
 phase("Разбор");
 const checks=await parallel({
 build:()=>call("workflow.check",{file:${JSON.stringify(source)}},{key:"Сценарий_сборки"}),
 package:()=>call("workflow.check",{file:${JSON.stringify(packaging)}},{key:"Упаковка"})
 });
 if(!checks.build.ok||!checks.package.ok)throw Error("Fixture validation failed");
 phase("Решение"); const accepted=await ask.confirm("Запустить итоговую проверку?",{label:"Запустить_итоговую_проверку?"});
 if(!accepted) return null;
 phase("Проверка");
 const report=await call("workflow.check",{file:${JSON.stringify(source)}},{key:"Итоговая_проверка"});
 return {verification:{action:"workflow.check",ok:report.ok}};
 });`,
  );
  const { id } = (await owner.call(actionName("workflow.register"), { file })) as { id: string };
  const { run } = (await owner.call(actionName("workflow.start"), { id, label: "Проверить сценарий сборки" })) as {
    run: string;
  };
  let request = "";
  await eventually(async () => {
    const info = (await owner.call(actionName("workflow.inspect"), { run })) as {
      status: { state: string; reason?: string; requests?: string[] };
    };
    if (info.status.state !== "running") throw Error(JSON.stringify(info.status));
    request = info.status.requests?.[0] ?? "";
    return !!request;
  }, 60000);
  return { run, request };
}
