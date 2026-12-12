/**
 * Journal `record.view` slot renderers for `@niwa-labs/apps` lifecycle records:
 * `app.published`, `app.activated`, and `app.reported`.
 */

import { EntityLink, type StoredRecord } from "@niwa-labs/cockpit-sdk";
import { Badge } from "@niwa-labs/ui-kit";

import { pluralRu, recordObject, shortVersion } from "./protocol.ts";

const clockFormat = new Intl.DateTimeFormat("ru", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const dateTimeFormat = new Intl.DateTimeFormat("ru", {
  dateStyle: "medium",
  timeStyle: "medium",
});

function RecordStamp({ record }: { record: StoredRecord }) {
  return (
    <span className="journal-when">
      <time dateTime={new Date(record.at).toISOString()} title={dateTimeFormat.format(record.at)}>
        {clockFormat.format(record.at)}
      </time>
      <span>#{record.seq}</span>
    </span>
  );
}

function RecordFamily({ author }: { author?: string | undefined }) {
  return (
    <span className="journal-by">
      <span className="journal-family" data-family="app">
        Приложения
      </span>
      {author ? <EntityLink entity={{ kind: "session", id: author }} short /> : null}
    </span>
  );
}

/** Custom journal row for `app.published`: clickable app chip, short version, note, workflow count, author. */
export function AppPublishedRecordView({ record }: { record: StoredRecord }) {
  const data = recordObject(record.data);
  const id = typeof data?.id === "string" ? data.id : undefined;
  const title = typeof data?.title === "string" && data.title.trim() !== "" ? data.title : undefined;
  const version = typeof data?.version === "string" ? data.version : undefined;
  const previousVersion = typeof data?.previousVersion === "string" ? data.previousVersion : undefined;
  const note = typeof data?.note === "string" && data.note.trim() !== "" ? data.note.trim() : undefined;
  const author = typeof data?.author === "string" && data.author.trim() !== "" ? data.author.trim() : undefined;
  const workflows = recordObject(data?.workflows);
  const workflowsCount = workflows ? Object.keys(workflows).length : 0;

  return (
    <div
      data-slot="app-record-view"
      data-record-type="app.published"
      style={{
        display: "grid",
        gridTemplateColumns: "5rem minmax(0, 1fr) minmax(8rem, auto)",
        alignItems: "center",
        gap: "0.75rem",
        padding: "0.45rem 0.35rem",
      }}
    >
      <RecordStamp record={record} />
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm font-semibold">Опубликовано приложение</span>
          {id ? <EntityLink entity={{ kind: "app", id }} label={title && title !== id ? `${title} (${id})` : id} /> : null}
          {version ? (
            <Badge variant="outline" className="font-mono" title={version}>
              {previousVersion ? `${shortVersion(previousVersion)} → ${shortVersion(version)}` : shortVersion(version)}
            </Badge>
          ) : null}
          {workflowsCount > 0 ? (
            <Badge variant="secondary">{pluralRu(workflowsCount, "сценарий", "сценария", "сценариев")}</Badge>
          ) : null}
        </div>
        {note ? <p className="text-xs text-muted-foreground break-words">{note}</p> : null}
      </div>
      <RecordFamily author={author} />
    </div>
  );
}

/** Custom journal row for `app.activated`: clickable app chip and previous -> active version transition. */
export function AppActivatedRecordView({ record }: { record: StoredRecord }) {
  const data = recordObject(record.data);
  const id = typeof data?.id === "string" ? data.id : undefined;
  const version = typeof data?.version === "string" ? data.version : undefined;
  const previousVersion = typeof data?.previousVersion === "string" ? data.previousVersion : undefined;

  return (
    <div
      data-slot="app-record-view"
      data-record-type="app.activated"
      style={{
        display: "grid",
        gridTemplateColumns: "5rem minmax(0, 1fr) minmax(8rem, auto)",
        alignItems: "center",
        gap: "0.75rem",
        padding: "0.45rem 0.35rem",
      }}
    >
      <RecordStamp record={record} />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">Переключена версия приложения</span>
        {id ? <EntityLink entity={{ kind: "app", id }} /> : null}
        {version ? (
          <Badge variant="outline" className="font-mono" title={version}>
            {previousVersion ? `${shortVersion(previousVersion)} → ${shortVersion(version)}` : shortVersion(version)}
          </Badge>
        ) : null}
      </div>
      <RecordFamily />
    </div>
  );
}

/** Custom journal row for `app.reported`: clickable app chip, kind badge, version, and diagnostic message. */
export function AppReportedRecordView({ record }: { record: StoredRecord }) {
  const data = recordObject(record.data);
  const id = typeof data?.id === "string" ? data.id : undefined;
  const version = typeof data?.version === "string" ? data.version : undefined;
  const kind = typeof data?.kind === "string" ? data.kind : "error";
  const message = typeof data?.message === "string" ? data.message : "";
  const source = typeof data?.source === "string" ? data.source : undefined;
  const line = typeof data?.line === "number" ? data.line : undefined;
  const col = typeof data?.col === "number" ? data.col : undefined;
  const isError = kind !== "custom";
  const location = source ? `${source}${line !== undefined ? `:${line}${col !== undefined ? `:${col}` : ""}` : ""}` : undefined;

  return (
    <div
      data-slot="app-record-view"
      data-record-type="app.reported"
      style={{
        display: "grid",
        gridTemplateColumns: "5rem minmax(0, 1fr) minmax(8rem, auto)",
        alignItems: "center",
        gap: "0.75rem",
        padding: "0.45rem 0.35rem",
      }}
    >
      <RecordStamp record={record} />
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm font-semibold">{isError ? "Ошибка приложения" : "Сообщение приложения"}</span>
          {id ? <EntityLink entity={{ kind: "app", id }} /> : null}
          <Badge variant={isError ? "destructive" : "secondary"}>{kind}</Badge>
          {version ? (
            <Badge variant="outline" className="font-mono" title={version}>
              {shortVersion(version)}
            </Badge>
          ) : null}
        </div>
        {message ? (
          <p className="text-xs text-muted-foreground break-words">
            {message}
            {location ? <span className="font-mono"> · {location}</span> : null}
          </p>
        ) : null}
      </div>
      <RecordFamily />
    </div>
  );
}
