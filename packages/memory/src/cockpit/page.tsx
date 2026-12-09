/** The memory of an agent: what is shown first, every note it holds, its pages, and the questions waiting for the owner. */

import { requestOpen } from "@niwa-labs/requests/records";
import type { agentList } from "@niwa-labs/agent/records";
import { EntityLink, PageCommands, PageLink, pathFor, useCall, type PageProps } from "@niwa-labs/cockpit-sdk";
import { CopyValue, DataValue, Markdown } from "@niwa-labs/ui-kit";

import {
  MAX_NOTES,
  memoryGet,
  memoryList,
  memoryPageGet,
  memoryPageList,
  type NoteSource,
  type NoteView as Note,
  type PageItemView as PageItem,
  type PageSummary,
} from "../actions.ts";
import { memoryChoice, newestFirst, shareQuestions, shownText, sourceText, standingText, topParts, type Open, type ShareQuestion } from "./notes.ts";

// `@niwa-labs/agent/records` pulls server-only `sessions` bindings, so keep only its wire contract type.
const agentListAction = { name: "agent.list", input: { "~standard": {} }, output: { "~standard": {} } } as unknown as typeof agentList;

const NOTES = { refreshOn: { types: ["memory.note.*", "memory.consolidated"] } };
const PAGES = { refreshOn: { types: ["memory.page.*"] } };
const PAGE_BODY = { refreshOn: { types: [...PAGES.refreshOn.types, ...NOTES.refreshOn.types] } };
const SHARES = { refreshOn: { types: ["request.*", "memory.share.*"] } };

function memoryPath(memory: string, page?: string): string {
  return pathFor("/memory", {}, { memory, page });
}

function Failed({ what, message }: { what: string; message: string }) {
  return <p role="alert" className="text-sm text-destructive">Не удалось загрузить {what}. {message}</p>;
}

function SourceValue({ source }: { source: NoteSource }) {
  const label = sourceText(source);
  if (source.kind === "session") return <CopyValue value={source.session} label={label} />;
  if (source.kind === "record") return <CopyValue value={source.record} label={label} />;
  return <span>{label}</span>;
}

function NoteRow({ note, showId = false }: { note: Note; showId?: boolean }) {
  return (
    <li data-slot="note-row" data-about={note.about} data-top={note.top} className="flex min-w-0 flex-col gap-1 py-2">
      <span className="text-sm">{note.text}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{note.about === "owner" ? "О владельце" : "О работе"}</span>
        {note.project === undefined ? null : <DataValue value={note.project} />}
        <span>{standingText(note)}</span>
        <span>Источник</span>
        <SourceValue source={note.source} />
        {note.top ? <span>{note.pinned ? "Закреплено вручную" : "Показывается агенту первой"}</span> : null}
        {note.revision > 1 ? <span>версия {note.revision}</span> : null}
        {showId ? <span className="ml-auto"><CopyValue value={note.note} label="ID заметки" name="Скопировать ID заметки" /></span> : null}
      </div>
    </li>
  );
}

function TopLayer({ notes }: { notes: readonly Note[] }) {
  const parts = topParts(notes);
  if (parts.length === 0) return <p className="text-sm text-muted-foreground">В приоритетных заметках пока пусто.</p>;
  return (
    <div data-slot="top-layer" className="flex min-w-0 flex-col gap-3">
      {parts.map((part) => (
        <section key={part.heading} data-slot="top-part" className="flex min-w-0 flex-col gap-1">
          <h4 className="truncate text-xs font-semibold text-muted-foreground">{part.heading}</h4>
          <ul className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
            {part.notes.map((note) => (
              <NoteRow key={note.note} note={note} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function PageItemRow({ item }: { item: PageItem }) {
  return (
    <li data-slot="page-item" className="flex min-w-0 flex-col gap-2 py-3">
      <Markdown text={item.text} className="break-words" />
      {item.context === undefined ? null : (
        <div className="flex min-w-0 flex-col gap-1 rounded bg-muted px-2 py-1.5 text-xs">
          <span className="font-medium">Контекст на странице</span>
          <span className="whitespace-pre-wrap break-words">{item.context}</span>
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>Источник</span>
        <SourceValue source={item.source} />
        <span className="ml-auto">Позиция {item.position}</span>
        <CopyValue value={item.item} label={<span className="break-all">{item.item}</span>} name="Скопировать ID элемента страницы" />
      </div>
    </li>
  );
}

function PageBody({ memory, page }: { memory: string; page: string }) {
  const got = useCall(memoryPageGet, { memory, page }, PAGE_BODY);
  if (got.isPending) return <p className="text-sm text-muted-foreground">Загружаем страницу…</p>;
  if (got.isError) return <Failed what="страницу" message={got.error.message} />;
  const preset = { memory, page, revision: got.data.revision };
  return (
    <article data-slot="memory-page" className="flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3 text-card-foreground">
      <h4 className="text-sm font-semibold">{got.data.title}</h4>
      <PageCommands key={got.data.revision} commands={[
        { action: "memory.page.item.put", label: "Добавить или изменить элемент", preset },
        { action: "memory.page.item.remove", label: "Убрать элемент со страницы", preset },
      ]} />
      {got.data.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">На этой странице пока нет заметок.</p>
      ) : (
        <ol className="divide-y">
          {got.data.items.map((item) => <PageItemRow key={item.item} item={item} />)}
        </ol>
      )}
    </article>
  );
}

function Pages({ memory, open }: { memory: string; open: string | undefined }) {
  const pages = useCall(memoryPageList, { memory }, PAGES);
  if (pages.isPending) return <p className="text-sm text-muted-foreground">Загружаем страницы…</p>;
  if (pages.isError) return <Failed what="страницы" message={pages.error.message} />;
  if (pages.data.pages.length === 0) return <p className="text-sm text-muted-foreground">Для этой памяти пока нет страниц.</p>;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ul data-slot="pages" className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
        {pages.data.pages.map((page: PageSummary) => (
          <li key={page.page} data-slot="page-row" className="flex min-w-0 flex-wrap items-center gap-2 py-2">
            <PageLink to={memoryPath(memory, page.page)} className="min-w-0 truncate text-sm font-medium hover:underline">
              {page.title}
            </PageLink>
            <span className="text-xs"><CopyValue value={page.page} /></span>
            {page.project === undefined ? null : <span className="text-xs text-muted-foreground"><DataValue value={page.project} /></span>}
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">версия {page.revision}</span>
          </li>
        ))}
      </ul>
      {open === undefined ? null : <PageBody key={open} memory={memory} page={open} />}
    </div>
  );
}

/** The note a question is about, read when it is shown: its text only while it holds as the question named it. */
function QuestionNote({ reference }: { reference: NonNullable<ShareQuestion["reference"]> }) {
  const got = useCall(memoryGet, { memory: reference.memory, note: reference.note }, NOTES);
  if (got.isPending) return <span className="text-xs text-muted-foreground">Загружаем заметку…</span>;
  if (got.isError) return <span className="text-xs text-muted-foreground">Заметка больше недоступна.</span>;
  const text = shownText(reference, got.data);
  return text === undefined ? (
    <span className="text-xs text-muted-foreground">После отправки вопроса заметка изменилась.</span>
  ) : (
    <span className="whitespace-pre-wrap text-sm">{text}</span>
  );
}

function ShareQuestions({ memory }: { memory: string }) {
  const open = useCall(requestOpen, {}, SHARES);
  if (open.isPending) return <p className="text-sm text-muted-foreground">Загружаем вопросы…</p>;
  if (open.isError) return <Failed what="вопросы" message={open.error.message} />;
  const questions = shareQuestions(open.data.requests as unknown as Open[], memory);
  if (questions.length === 0) return <p className="text-sm text-muted-foreground">Нет вопросов о доступе к этой памяти.</p>;
  return (
    <ul data-slot="share-questions" className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
      {questions.map((question) => (
        <li key={question.id} data-slot="share-question" className="flex min-w-0 flex-col gap-1 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 break-words text-sm font-medium">{question.title}</span>
            <EntityLink entity={{ kind: "request", id: question.id }} short />
          </div>
          {question.reference === undefined ? null : <QuestionNote reference={question.reference} />}
          {question.purpose === undefined ? null : <span className="whitespace-pre-wrap text-xs text-muted-foreground">Цель запроса · {question.purpose}</span>}
        </li>
      ))}
    </ul>
  );
}

function MemoryView({ memory, page }: { memory: string; page: string | undefined }) {
  const notes = useCall(memoryList, { memory, limit: MAX_NOTES }, NOTES);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <section className="flex min-w-0 flex-col gap-2">
        <h3 className="text-sm font-semibold text-muted-foreground">Вопросы о доступе к памяти</h3>
        <ShareQuestions memory={memory} />
      </section>
      <section className="flex min-w-0 flex-col gap-2">
        <h3 className="text-sm font-semibold text-muted-foreground">Приоритетные заметки</h3>
        {notes.isPending ? <p className="text-sm text-muted-foreground">Загружаем заметки…</p> : notes.isError ? <Failed what="заметки" message={notes.error.message} /> : <TopLayer notes={notes.data.notes} />}
      </section>
      <section className="flex min-w-0 flex-col gap-2">
        <h3 className="text-sm font-semibold text-muted-foreground">Все заметки</h3>
        {notes.isPending ? (
          <p className="text-sm text-muted-foreground">Загружаем заметки…</p>
        ) : notes.isError ? (
          <Failed what="заметки" message={notes.error.message} />
        ) : notes.data.notes.length === 0 ? (
          <p className="text-sm text-muted-foreground">У этого агента пока нет заметок.</p>
        ) : (
          <ul data-slot="notes" className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
            {newestFirst(notes.data.notes).map((note) => (
              <NoteRow key={note.note} note={note} showId />
            ))}
          </ul>
        )}
      </section>
      <section className="flex min-w-0 flex-col gap-2">
        <h3 className="text-sm font-semibold text-muted-foreground">Страницы</h3>
        <Pages memory={memory} open={page} />
      </section>
    </div>
  );
}

export function MemoryPage({ search }: PageProps<"/memory">) {
  const agents = useCall(agentListAction, {});
  const names = agents.data?.items.map((one) => one.name) ?? [];
  const memory = memoryChoice(search["memory"], names);
  return (
    <div className="desk-page">
      {agents.isPending ? (
        <p className="text-sm text-muted-foreground">Загружаем список агентов…</p>
      ) : agents.isError ? (
        <Failed what="список агентов" message={agents.error.message} />
      ) : memory === undefined ? (
        <p className="text-sm text-muted-foreground">Добавьте агента, чтобы открыть его память.</p>
      ) : (
        <>
          <nav aria-label="Агенты" data-slot="memories" className="flex flex-wrap items-center gap-1 text-sm">
            {names.map((name) => (
              <PageLink key={name} to={memoryPath(name)} className={name === memory ? "rounded bg-muted px-2 py-0.5 font-semibold" : "rounded px-2 py-0.5 hover:bg-muted"}>
                {name}
              </PageLink>
            ))}
          </nav>
          <MemoryView key={memory} memory={memory} page={search["page"]} />
        </>
      )}
    </div>
  );
}
