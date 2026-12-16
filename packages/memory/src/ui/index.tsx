/**
 * Trusted product screen for `@niwa-labs/niwa-memory` (`memory.review`):
 * top-layer notes, full list with confirm/retract/detail, structured pages, and pending share questions.
 */

import { useCallback, useEffect, useState } from "react";
import {
  defineScreen,
  target,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
  type UiModuleBundle,
} from "@niwa-labs/niwa/ui";
import { Alert, Button, Card, CopyValue, DataValue, EmptyState, Markdown } from "@niwa-labs/niwa/ui-kit";

import type { NoteSource, NoteSummary, NoteView, PageItemView, PageSummary } from "../actions.ts";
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

interface MemoryScreenParams extends Record<string, unknown> {
  readonly memory?: string;
  readonly page?: string;
  readonly note?: string;
}

function SourceValue({ source }: { source: NoteSource }) {
  const label = sourceText(source);
  if (source.kind === "session") return <CopyValue value={source.session} label={label} />;
  if (source.kind === "record") return <CopyValue value={source.record} label={label} />;
  return <span>{label}</span>;
}

function NoteRow({
  memory,
  note,
  defaultExpanded,
  onMutated,
}: {
  memory: string;
  note: Note;
  defaultExpanded?: boolean;
  onMutated: () => void;
}) {
  const client = useNiwa();
  const [expanded, setExpanded] = useState(Boolean(defaultExpanded));
  const [full, setFull] = useState<NoteView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!expanded || full !== null) return;
    let alive = true;
    void client
      .call<NoteView>("memory.get", { memory, note: note.note })
      .then((res) => {
        if (alive) setFull(res);
      })
      .catch((e) => {
        if (alive) setErr(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [client, expanded, full, memory, note.note]);

  async function confirmNote() {
    setBusy(true);
    setErr(null);
    try {
      await client.call("memory.confirm", { memory, note: note.note });
      setFull(null);
      onMutated();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function retractNote() {
    setBusy(true);
    setErr(null);
    try {
      await client.call("memory.retract", { memory, note: note.note });
      onMutated();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li data-slot="note-row" data-about={note.about} data-top={note.top === true} className="flex min-w-0 flex-col gap-1 py-2">
      <span className="text-sm">{note.text}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{note.about === "owner" ? "О владельце" : "О работе"}</span>
        {note.project === undefined ? null : <DataValue value={note.project} />}
        {note.confirmed ? <span>подтверждено владельцем</span> : null}
        {note.top ? <span>{note.pinned ? "Закреплено вручную" : "Приоритетная"}</span> : null}
        {note.revision > 1 ? <span>версия {note.revision}</span> : null}
        <button
          type="button"
          className="underline-offset-2 hover:underline"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "Скрыть" : "Подробности"}
        </button>
        {!note.confirmed ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void confirmNote()}>
            Подтвердить
          </Button>
        ) : null}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void retractNote()}>
          Отозвать
        </Button>
        <span className="ml-auto">
          <CopyValue value={note.note} label="ID" />
        </span>
      </div>
      {err ? <Alert>{err}</Alert> : null}
      {expanded && full ? (
        <div data-slot="note-detail" className="mt-1 flex flex-col gap-1.5 rounded bg-muted/60 px-2.5 py-2 text-xs">
          <p className="whitespace-pre-wrap break-words text-sm text-foreground">{full.text}</p>
          {full.detail ? (
            <div className="rounded bg-background/80 px-2 py-1.5">
              <span className="font-medium text-muted-foreground">Обоснование: </span>
              <span>{full.detail}</span>
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
            <span>{standingText(full)}</span>
            <span>Источник:</span>
            <SourceValue source={full.source} />
          </div>
        </div>
      ) : null}
    </li>
  );
}

function ShareQuestionCard({ question }: { question: ShareQuestion }) {
  const client = useNiwa();
  const nav = useNavigation();
  const [noteText, setNoteText] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!question.reference) return;
    let alive = true;
    const ref = question.reference;
    void client
      .call<NoteView & { status?: string }>("memory.get", { memory: ref.memory, note: ref.note })
      .then((res) => {
        if (!alive) return;
        setNoteText(shownText(ref, { text: res.text, revision: res.revision, status: res.status ?? "live" }));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [client, question.reference]);

  return (
    <li data-slot="share-question" className="flex flex-col gap-1 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">{question.title}</span>
        <Button size="sm" variant="outline" onClick={() => nav.navigate(target.entity("request", question.id))}>
          Ответить в запросе
        </Button>
      </div>
      {question.purpose ? <p className="text-xs text-muted-foreground">Цель: {question.purpose}</p> : null}
      {noteText ? <p className="rounded bg-muted/50 px-2 py-1 text-xs">{noteText}</p> : null}
    </li>
  );
}

function MemoryReviewScreen({ params }: ScreenComponentProps<MemoryScreenParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [agents, setAgents] = useState<string[]>([]);
  const [selectedMemory, setSelectedMemory] = useState<string | undefined>(params.memory);
  const [notes, setNotes] = useState<Note[]>([]);
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [openPage, setOpenPage] = useState<{ title: string; revision: number; items: PageItemView[] } | null>(null);
  const [questions, setQuestions] = useState<ShareQuestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadMemories = useCallback(async () => {
    try {
      const res = await client.call<{ agents?: Array<{ name: string }> }>("agent.list", {});
      const names = (res.agents ?? []).map((a) => a.name);
      setAgents(names);
      const chosen = memoryChoice(params.memory ?? selectedMemory, names) ?? params.memory;
      setSelectedMemory(chosen);
      return chosen;
    } catch {
      const fallback = params.memory ?? selectedMemory ?? "rin";
      setSelectedMemory(fallback);
      return fallback;
    }
  }, [client, params.memory, selectedMemory]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const mem = await loadMemories();
      if (!mem) {
        setNotes([]);
        setPages([]);
        setQuestions([]);
        setLoading(false);
        return;
      }
      const [listRes, pagesRes, reqRes] = await Promise.all([
        client.call<{ notes?: NoteSummary[] }>("memory.list", { memory: mem, limit: 100 }),
        client.call<{ pages?: PageSummary[] }>("memory.page.list", { memory: mem, limit: 100 }),
        client.call<{ requests?: Open[] }>("request.open", { includeInput: true }).catch(() => ({ requests: [] })),
      ]);
      setNotes(newestFirst(listRes.notes ?? []));
      setPages(pagesRes.pages ?? []);
      setQuestions(shareQuestions(reqRes.requests ?? [], mem));

      if (params.page) {
        const pg = await client.call<{ title: string; revision: number; items: PageItemView[] }>("memory.page.get", {
          memory: mem,
          page: params.page,
          limit: 100,
        });
        setOpenPage(pg);
      } else {
        setOpenPage(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [client, loadMemories, params.page]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useLive("memory", {
    onEvent: () => {
      void loadData();
    },
  });

  const parts = topParts(notes);

  return (
    <div data-slot="memory-review" className="flex min-w-0 flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Память {selectedMemory ? `· ${selectedMemory}` : ""}</h2>
        {agents.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {agents.map((name) => (
              <Button
                key={name}
                size="sm"
                variant={name === selectedMemory ? "default" : "outline"}
                onClick={() => nav.navigate(target.screen("memory.review", { memory: name }))}
              >
                {name}
              </Button>
            ))}
          </div>
        ) : null}
      </header>

      {error ? <Alert>{error}</Alert> : null}
      {loading && notes.length === 0 ? <p className="text-sm text-muted-foreground">Загружаем память…</p> : null}

      {questions.length > 0 ? (
        <Card>
          <h3 className="mb-2 text-sm font-semibold">Запросы на передачу заметок ({questions.length})</h3>
          <ul className="divide-y">
            {questions.map((q) => (
              <ShareQuestionCard key={q.id} question={q} />
            ))}
          </ul>
        </Card>
      ) : null}

      {parts.length > 0 && selectedMemory ? (
        <Card>
          <h3 className="mb-2 text-sm font-semibold">Приоритетные заметки</h3>
          <div className="flex flex-col gap-3">
            {parts.map((part) => (
              <section key={part.heading}>
                <h4 className="mb-1 text-xs font-semibold text-muted-foreground">{part.heading}</h4>
                <ul className="divide-y">
                  {part.notes.map((n) => (
                    <NoteRow
                      key={n.note}
                      memory={selectedMemory}
                      note={n}
                      defaultExpanded={params.note === n.note}
                      onMutated={() => void loadData()}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </Card>
      ) : null}

      {selectedMemory ? (
        <Card>
          <h3 className="mb-2 text-sm font-semibold">Все заметки ({notes.length})</h3>
          {notes.length === 0 ? (
            <EmptyState title="Заметок пока нет">
              <p>Подтверждённые и новые выводы агента появятся здесь.</p>
            </EmptyState>
          ) : (
            <ul className="divide-y">
              {notes.map((n) => (
                <NoteRow
                  key={n.note}
                  memory={selectedMemory}
                  note={n}
                  defaultExpanded={params.note === n.note}
                  onMutated={() => void loadData()}
                />
              ))}
            </ul>
          )}
        </Card>
      ) : null}

      {pages.length > 0 && selectedMemory ? (
        <Card>
          <h3 className="mb-2 text-sm font-semibold">Страницы ({pages.length})</h3>
          <ul className="divide-y">
            {pages.map((pg) => (
              <li key={pg.page} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <button
                  type="button"
                  className="font-medium hover:underline"
                  onClick={() => nav.navigate(target.screen("memory.review", { memory: selectedMemory, page: pg.page }))}
                >
                  {pg.title}
                </button>
                <span className="text-xs text-muted-foreground">версия {pg.revision}</span>
              </li>
            ))}
          </ul>
          {openPage ? (
            <div className="mt-3 rounded border p-3">
              <h4 className="mb-2 text-sm font-semibold">
                {openPage.title} (r{openPage.revision})
              </h4>
              <ol className="divide-y">
                {openPage.items.map((item) => (
                  <li key={item.item} className="py-2 text-sm">
                    <Markdown text={item.text} />
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}

export const memoryReviewScreen = defineScreen<MemoryScreenParams>({
  id: "memory.review",
  title: "Memory",
  layouts: ["full", "pane"],
  component: MemoryReviewScreen,
});

export const uiModule: UiModuleBundle = {
  id: "memory",
  screens: {
    "memory.review": memoryReviewScreen,
  },
};

export default uiModule;
