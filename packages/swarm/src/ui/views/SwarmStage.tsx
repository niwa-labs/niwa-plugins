import { useEffect, useRef, useState } from "react";
import { useNiwa } from "@niwa-labs/niwa/ui";
import type { MemberView, MissionSnapshot } from "../contracts.ts";
import { snapshotActivity, streamSlots, watchActivity, type Activity } from "../live-activity.ts";
import { mascot, memberMood, type Mood } from "../mascot.ts";
import { bubbleText, cleanText } from "../text.ts";
import { Mascot, isHelper } from "./Mascot.tsx";
import { OperationWait } from "./OperationWait.tsx";

const labels: Record<Mood, string> = {
  read: "Ищет",
  edit: "Редактирует",
  run: "Проверяет",
  board: "На связи",
  speaking: "Говорит",
  thinking: "Думает",
  waiting: "Отдыхает",
  blocked: "Нужно решение",
  "operation-wait": "Ожидание операции",
  done: "Готово",
  killed: "Завершил работу",
};

interface StageProps {
  snapshot: MissionSnapshot;
  members: readonly MemberView[];
  canOpenPools: boolean;
  inspect: (name: string) => void;
}

function Performer({
  snapshot,
  member,
  session,
  inspect,
  canOpenPools,
}: Omit<StageProps, "members"> & {
  member: MemberView;
  session: string | null;
}) {
  const client = useNiwa();
  const [live, setLive] = useState<Activity>();
  const [offline, setOffline] = useState(false);
  const initial = useRef(snapshotActivity(member));
  useEffect(() => {
    if (!session) return;
    try {
      return watchActivity(client, session, initial.current, setLive);
    } catch {
      setOffline(true);
    }
  }, [client, session]);

  const activity = live ?? snapshotActivity(member);
  const { mission } = snapshot;
  const traits = mascot(mission, member.name, member.role);
  let mood = memberMood(member, activity.tool, activity.speaking);
  if (mood === "waiting" || mood === "thinking") {
    if (snapshot.attentionPreview.some((a) => a.member === member.name && a.priority === "decision")) {
      mood = "blocked";
    } else if (
      snapshot.state === "completed" ||
      snapshot.metrics.lanes.some((l) => l.nodeId === member.currentNodeId && l.state === "accepted")
    ) {
      mood = "done";
    }
  }
  const wait = mood === "operation-wait";
  const speech = activity.speech;
  const caption = wait ? "" : speech || bubbleText(member.currentActivity);
  const ticker = activity.recent.join(" › ");
  const name = cleanText(member.name, 64);
  return (
    <div className="ss-performer" data-color={traits.color}>
      <button
        className="ss-character"
        type="button"
        onClick={() => inspect(member.name)}
        title={caption || labels[mood]}
        aria-label={`Открыть @${name} · ${activity.tool || labels[mood]} · ${caption}`}
      >
        <span className="ss-balloon-space">
          {caption && (
            <span className="ss-balloon" data-speech={!!speech}>
              <span>{caption}</span>
            </span>
          )}
        </span>
        <span className="ss-plot">
          <svg className="ss-foliage" width="160" height="46" viewBox="0 0 160 46" aria-hidden="true">
            <path fill="currentColor" d="M0 39Q32 26 74 35Q117 26 160 39V46H0Z" opacity=".14" />
            <path
              fill="currentColor"
              d="M20 39Q4 38 3 26Q15 26 19 36Q10 19 18 12Q25 23 21 35Q28 22 36 26Q33 35 20 39ZM138 38Q124 38 121 28Q131 27 138 35Q137 21 150 20Q150 32 138 38Z"
            />
            <path d="M142 35Q135 26 135 13" stroke="currentColor" fill="none" strokeWidth="2" />
            <path d="M130 12h10m-5-5v10" stroke={traits.color} strokeWidth="6" strokeLinecap="round" />
            <circle cx="135" cy="12" r="3" fill="#fff1ba" />
          </svg>
          <Mascot mission={mission} name={member.name} role={member.role} mood={mood} helper={isHelper(member)} />
        </span>
        <strong className="ss-mono">@{name}</strong>
      </button>
      {wait ? (
        <OperationWait canOpenPools={canOpenPools} />
      ) : (
        <span className="ss-tool ss-mono" data-active={!!activity.tool || activity.speaking}>
          {activity.tool || labels[mood]}
        </span>
      )}
      <span className="ss-recent ss-mono" title={ticker}>
        {offline ? "По снимку" : ticker}
      </span>
    </div>
  );
}

export function SwarmStage({ snapshot, members, inspect, canOpenPools }: StageProps) {
  const track = useRef<HTMLDivElement>(null);
  const [scrollable, setScrollable] = useState(false);
  useEffect(() => {
    const node = track.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setScrollable(node.scrollWidth > node.clientWidth));
    observer.observe(node);
    return () => observer.disconnect();
  }, [members.length]);

  const slots = streamSlots(snapshot.state === "running" || snapshot.state === "draining" ? members : []);
  return (
    <section className="ss-stage" aria-label="Сцена сворма">
      <div className="ss-stage-head">
        <strong>Сцена сворма</strong>
        <span className="ss-header-sub">{members.length} в команде</span>
        {scrollable && (
          <div>
            {[-1, 1].map((step) => (
              <button
                key={step}
                type="button"
                className="ss-btn"
                aria-label={step < 0 ? "Назад по сцене" : "Вперёд по сцене"}
                onClick={() => track.current?.scrollBy({ left: step * track.current.clientWidth * 0.8 })}
              >
                {step < 0 ? "←" : "→"}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="ss-stage-track" ref={track}>
        {members.map((member) => {
          const session = slots.has(member.id) ? member.session : null;
          return (
            <Performer
              key={JSON.stringify([member.id, member.generation, session])}
              snapshot={snapshot}
              member={member}
              session={session}
              inspect={inspect}
              canOpenPools={canOpenPools}
            />
          );
        })}
      </div>
    </section>
  );
}
