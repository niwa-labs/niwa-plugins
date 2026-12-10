/** The memory of an agent: what is shown first, every note it holds, its pages, and the questions waiting for the owner. */

import { requestOpen } from "@niwa-labs/requests/records";
import type { agentList } from "@niwa-labs/agent/records";
import { EntityLink, PageCommands, PageLink, pathFor, useCall, useHost, type PageProps } from "@niwa-labs/cockpit-sdk";
import { Button, CopyValue, DataValue, Markdown } from "@niwa-labs/ui-kit";
import { useEffect, useState } from "react";

import {
  MAX_NOTES,
  memoryGet,
  memoryList,
  memoryPageGet,
  memoryPageList,
  type NoteSource,
  type PageItemView as PageItem,
  type PageSummary,
} from "../actions.ts";
import {
  memoryChoice,
  newestFirst,
  shareQuestions,
  shownText,
  sourceText,
  standingText,
  topParts,
  type Note,
  type Open,
  type ShareQuestion,
} from "./notes.ts";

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

function NoteFullCard({ memory, noteId }: { memory: string; noteId: string }) {
  const got = useCall(memoryGet, { memory, note: noteId }, NOTES);
  if (got.isPending) return <p className="text-xs text-muted-foreground">Загружаем подробности…</p>;
  if (got.isError) return <Failed what="заметку" message={got.error.message} />;
  const full = got.data;
  return (
    <div data-slot="note-detail" className="mt-1 flex min-w-0 flex-col gap-1.5 rounded bg-muted/60 px-2.5 py-2 text-xs">
      <p className="whitespace-pre-wrap break-words text-sm text-foreground">{full.text}</p>
      {full.detail === undefined ? null : (
        <div className="flex min-w-0 flex-col gap-0.5 rounded bg-background/80 px-2 py-1.5">
          <span className="font-medium text-muted-foreground">Обоснование</span>
          <span className="whitespace-pre-wrap break-words text-foreground">{full.detail}</span>
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground">
        <span>{standingText(full)}</span>
        <span>Источник</span>
        <SourceValue source={full.source} />
      </div>
    </div>
  );
}

function NoteRow({ memory, note, showId = false }: { memory: string; note: Note; showId?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <li data-slot="note-row" data-about={note.about} data-top={note.top === true} className="flex min-w-0 flex-col gap-1 py-2">
      <span className="text-sm">{note.text}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{note.about === "owner" ? "О владельце" : "О работе"}</span>
        {note.project === undefined ? null : <DataValue value={note.project} />}
        {note.confirmed ? <span>подтверждено владельцем</span> : null}
        {note.top ? <span>{note.pinned ? "Закреплено вручную" : "Показывается агенту первой"}</span> : null}
        {note.hasDetail ? <span>есть подробности</span> : null}
        {note.revision > 1 ? <span>версия {note.revision}</span> : null}
        <button
          type="button"
          className="underline-offset-2 hover:underline"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? "Скрыть карточку" : note.truncated || note.hasDetail ? "Открыть полностью" : "Карточка"}
        </button>
        {showId ? <span className="ml-auto"><CopyValue value={note.note} label="ID заметки" name="Скопировать ID заметки" /></span> : null}
      </div>
      {expanded ? <NoteFullCard memory={memory} noteId={note.note} /> : null}
    </li>
  );
}

function TopLayer({ memory, notes }: { memory: string; notes: readonly Note[] }) {
  const parts = topParts(notes);
  if (parts.length === 0) return <p className="text-sm text-muted-foreground">В приоритетных заметках пока пусто.</p>;
  return (
    <div data-slot="top-layer" className="flex min-w-0 flex-col gap-3">
      {parts.map((part) => (
        <section key={part.heading} data-slot="top-part" className="flex min-w-0 flex-col gap-1">
          <h4 className="truncate text-xs font-semibold text-muted-foreground">{part.heading}</h4>
          <ul className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
            {part.notes.map((note) => (
              <NoteRow key={note.note} memory={memory} note={note} />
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
  const host = useHost();
  const got = useCall(memoryPageGet, { memory, page, limit: MAX_NOTES }, PAGE_BODY);
  const [extraItems, setExtraItems] = useState<PageItem[]>([]);
  const [extraRevision, setExtraRevision] = useState<number | undefined>(undefined);
  const [extraError, setExtraError] = useState<string | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);

  const first = got.data;
  useEffect(() => {
    if (first === undefined) return;
    if (first.nextCursor === undefined) {
      setExtraItems([]);
      setExtraRevision(first.revision);
      setExtraError(undefined);
      setLoadingMore(false);
      return;
    }
    let cancelled = false;
    setLoadingMore(true);
    setExtraError(undefined);
    void (async () => {
      try {
        const collected: PageItem[] = [];
        let cursor: string | undefined = first.nextCursor;
        while (cursor !== undefined) {
          const next = await host.call(memoryPageGet, { memory, page, limit: MAX_NOTES, cursor });
          if (cancelled) return;
          if (next.revision !== first.revision) break;
          collected.push(...next.items);
          cursor = next.nextCursor;
        }
        if (!cancelled) {
          setExtraItems(collected);
          setExtraRevision(first.revision);
        }
      } catch (err) {
        if (!cancelled) setExtraError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoadingMore(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [host, memory, page, first?.revision, first?.nextCursor]);

  if (got.isPending) return <p className="text-sm text-muted-foreground">Загружаем страницу…</p>;
  if (got.isError) return <Failed what="страницу" message={got.error.message} />;
  const items = extraRevision === got.data.revision ? [...got.data.items, ...extraItems] : got.data.items;
  const preset = { memory, page, revision: got.data.revision };
  return (
    <article data-slot="memory-page" className="flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3 text-card-foreground">
      <h4 className="text-sm font-semibold">{got.data.title}</h4>
      <PageCommands
        key={got.data.revision}
        commands={[
          { action: "memory.page.item.put", label: "Добавить или изменить элемент", preset },
          { action: "memory.page.item.remove", label: "Убрать элемент со страницы", preset },
        ]}
      />
      {extraError !== undefined ? <Failed what="остальные элементы страницы" message={extraError} /> : null}
      {loadingMore ? <p className="text-xs text-muted-foreground">Догружаем элементы страницы…</p> : null}
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">На этой странице пока нет заметок.</p>
      ) : (
        <ol className="divide-y">
          {items.map((item) => <PageItemRow key={item.item} item={item} />)}
        </ol>
      )}
    </article>
  );
}

function Pages({ memory, open }: { memory: string; open: string | undefined }) {
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const cursor = cursorStack.at(-1);
  const pages = useCall(
    memoryPageList,
    cursor === undefined ? { memory, limit: MAX_NOTES } : { memory, limit: MAX_NOTES, cursor },
    PAGES,
  );
  if (pages.isPending) return <p className="text-sm text-muted-foreground">Загружаем страницы…</p>;
  if (pages.isError) return <Failed what="страницы" message={pages.error.message} />;
  if (pages.data.pages.length === 0 && cursorStack.length === 0) {
    return <p className="text-sm text-muted-foreground">Для этой памяти пока нет страниц.</p>;
  }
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
      {(cursorStack.length > 0 || pages.data.nextCursor !== undefined) && (
        <div className="flex items-center gap-2">
          {cursorStack.length > 0 && (
            <Button variant="outline" size="sm" onClick={() => setCursorStack((stack) => stack.slice(0, -1))}>
              Назад
            </Button>
          )}
          {pages.data.nextCursor !== undefined && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCursorStack((stack) => [...stack, pages.data.nextCursor!])}
            >
              Дальше
            </Button>
          )}
        </div>
      )}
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
  const open = useCall(requestOpen, { includeInput: true }, SHARES);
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
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const cursor = cursorStack.at(-1);
  const topNotes = useCall(memoryList, { memory, topOnly: true, limit: MAX_NOTES }, NOTES);
  const notes = useCall(
    memoryList,
    cursor === undefined ? { memory, limit: MAX_NOTES } : { memory, limit: MAX_NOTES, cursor },
    NOTES,
  );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <section className="flex min-w-0 flex-col gap-2">
        <h3 className="text-sm font-semibold text-muted-foreground">Вопросы о доступе к памяти</h3>
        <ShareQuestions memory={memory} />
      </section>
      <section className="flex min-w-0 flex-col gap-2">
        <h3 className="text-sm font-semibold text-muted-foreground">Приоритетные заметки</h3>
        {topNotes.isPending ? (
          <p className="text-sm text-muted-foreground">Загружаем заметки…</p>
        ) : topNotes.isError ? (
          <Failed what="заметки" message={topNotes.error.message} />
        ) : (
          <TopLayer memory={memory} notes={topNotes.data.notes} />
        )}
      </section>
      <section className="flex min-w-0 flex-col gap-2">
        <h3 className="text-sm font-semibold text-muted-foreground">Все заметки</h3>
        {notes.isPending ? (
          <p className="text-sm text-muted-foreground">Загружаем заметки…</p>
        ) : notes.isError ? (
          <Failed what="заметки" message={notes.error.message} />
        ) : notes.data.notes.length === 0 && cursorStack.length === 0 ? (
          <p className="text-sm text-muted-foreground">У этого агента пока нет заметок.</p>
        ) : (
          <>
            <ul data-slot="notes" className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
              {newestFirst(notes.data.notes).map((note) => (
                <NoteRow key={note.note} memory={memory} note={note} showId />
              ))}
            </ul>
            {(cursorStack.length > 0 || notes.data.nextCursor !== undefined) && (
              <div className="flex items-center gap-2">
                {cursorStack.length > 0 && (
                  <Button variant="outline" size="sm" onClick={() => setCursorStack((stack) => stack.slice(0, -1))}>
                    Назад
                  </Button>
                )}
                {notes.data.nextCursor !== undefined && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setCursorStack((stack) => [...stack, notes.data.nextCursor!])}
                  >
                    Дальше
                  </Button>
                )}
              </div>
            )}
          </>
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
