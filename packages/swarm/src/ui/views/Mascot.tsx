import { snapshotActivity } from "../live-activity.ts";
import type { MemberView } from "../contracts.ts";
import { mascot, memberMood, type Mood } from "../mascot.ts";

type Traits = ReturnType<typeof mascot>;
const ink = "#162946";
const gold = "#ffcf55";
const cream = "#fff9e6";
const shapes: Record<Traits["body"], string> = {
  bean: "M20 68Q22 57 25 46C34 13 79 15 82 51C84 67 96 79 75 84Q53 91 30 84Q13 82 20 68Z",
  bot: "M33 28H73Q85 28 85 41V71Q85 84 72 84H34Q21 84 21 71V41Q21 28 33 28Z",
  owl: "M24 43Q15 16 32 25L42 30Q53 27 64 30L76 23Q91 18 82 44C101 99 5 103 24 43Z",
  cat: "M23 47L26 21Q27 17 32 20L45 30Q53 28 62 30L77 19Q82 16 82 23L84 47C103 100 2 100 23 47Z",
  mushroom: "M30 43Q30 56 24 67C12 94 96 94 83 67Q76 55 76 43Z",
  star: "M42 33Q54 3 65 33L69 39Q108 35 81 63Q94 98 57 81L51 81Q13 99 25 64Q-2 36 37 39Z",
  acorn: "M23 44Q19 79 53 89Q88 79 83 44Z",
};

function Shell({ body, color, tuft }: Traits) {
  return (
    <>
      {body === "cat" && <path d="M75 77Q97 78 94 60Q91 54 86 60L85 68L75 66Z" />}
      {body === "bot" && <rect x="15" y="46" width="76" height="19" rx="6" fill={gold} />}
      <path d={shapes[body]} />
      <path d="M30 75Q52 87 76 75Q55 95 30 75" stroke="none" fill={ink} opacity=".14" />
      {body === "bot" && <rect x="27" y="37" width="52" height="35" rx="12" fill={cream} />}
      {body === "cat" && <path d="M31 36L31 26L39 33M68 33L77 26L77 37" stroke="none" fill="#ffb5af" />}
      {body === "owl" && <path d="M53 45C29 20 14 71 50 71H56C92 71 77 20 53 45" fill={cream} stroke="none" />}
      {body === "acorn" && (
        <g fill="#cc8051">
          <path d="M18 45Q14 19 53 22Q91 19 88 45Q53 40 18 45Z" />
          <path d="M30 33l4 4 4-4m9-3 5 5 5-5m9 3 4 4 4-4" stroke={cream} fill="none" />
        </g>
      )}
      {body === "mushroom" && (
        <>
          <path d="M13 44C11 9 92 5 94 44Q93 51 77 46Q54 40 29 46Q14 51 13 44Z" fill="#ff806f" />
          <path d="M28 37l4-3m18-6h5m19 5 4 3" stroke={cream} strokeWidth="8" />
        </>
      )}
      {body === "bean" && <path d="M31 45Q33 38 40 35" stroke={cream} strokeWidth="5" fill="none" />}
      {tuft === 0 && <path d="M51 27Q44 21 43 12" fill="none" />}
      {tuft === 0 && <circle cx="42" cy="11" r="5" fill={gold} />}
      {tuft === 1 && (
        <g fill="#70df95">
          <path d="M53 26Q54 9 70 11Q69 23 53 22Q38 22 37 12Q50 10 53 22Z" />
        </g>
      )}
      {tuft === 2 && <path d="M43 28Q31 13 50 20Q59 5 62 21L59 27" fill={color} />}
    </>
  );
}

function Face({ traits, mood, glasses }: { traits: Traits; mood: Mood; glasses: boolean }) {
  const sleepy = mood === "waiting" || mood === "killed";
  const eyes = sleepy ? "closed" : mood === "done" ? "happy" : mood === "blocked" ? "wide" : traits.eyes;
  return (
    <g fill={ink}>
      {[39, 67].map((x) => (
        <g key={x} transform={`translate(${x} 55)`}>
          <ellipse className="ss-blush" cx={x < 50 ? -6 : 6} cy="9" rx="6" ry="3.5" stroke="none" fill="#ff7984" />
          <g className="ss-blink">
            {eyes === "happy" || eyes === "closed" ? (
              <path d={eyes === "happy" ? "M-5 2Q0-7 5 2" : "M-5 0Q0 5 5 0"} fill="none" strokeWidth="3.6" />
            ) : (
              <>
                <ellipse rx={eyes === "wide" ? 6 : 5} ry={eyes === "sleepy" ? 3 : 6.5} stroke="none" />
                <circle cx="-1.6" cy="-2" r="2" fill="white" stroke="none" />
                {eyes === "sparkle" && <circle cx="2" cy="2" r="1.5" fill="white" stroke="none" />}
                {eyes === "focused" && <path d={x < 50 ? "M-6-9L5-6" : "M6-9L-5-6"} />}
                {eyes === "sleepy" && <path d="M-6-3H6" />}
              </>
            )}
          </g>
          {glasses && <circle r="10" strokeWidth="2" fill="none" />}
        </g>
      ))}
      {glasses && <path d="M49 55Q53 52 57 55" fill="none" />}
      {mood === "speaking" || mood === "done" ? (
        <path className="ss-mouth" d="M47 64H59Q58 76 53 75Q48 75 47 64Z" fill="#ed7789" />
      ) : mood === "blocked" || sleepy ? (
        <ellipse cx="53" cy="65" rx="2" ry="2.6" />
      ) : (
        <path
          d={["M47 64Q53 71 59 64", "M47 64Q50 69 53 64Q56 69 59 64", "M49 65Q54 68 58 63"][traits.smile]}
          fill="none"
        />
      )}
    </g>
  );
}

function Action({ mood }: { mood: Mood }) {
  switch (mood) {
    case "read":
      return (
        <g className="ss-lens">
          <path d="M80 61L94 78" strokeWidth="7" />
          <circle cx="72" cy="52" r="14" fill="#dafaff" fillOpacity=".32" strokeWidth="4" />
          <circle className="ss-radar" cx="72" cy="52" r="15" fill="none" stroke="#74e9ff" />
          <path d="M64 49Q65 45 70 44" stroke="white" fill="none" />
        </g>
      );
    case "edit":
      return (
        <>
          <g className="ss-pencil" fill={gold}>
            <path d="M72 85L76 71L95 45Q104 44 104 52L84 78Z" />
            <path d="M72 85L76 71L84 78Z" fill={cream} />
            <path d="M91 51L100 58" stroke="#ef7388" strokeWidth="5" />
          </g>
          <path className="ss-sparks" d="M84 84l5-3m5-7 6 1m-4-10 3-4" stroke="#ff95b4" strokeWidth="4" />
        </>
      );
    case "run":
      return (
        <>
          <g className="ss-gear" fill={gold}>
            <circle cx="87" cy="67" r="13" stroke={gold} strokeWidth="7" strokeDasharray="6 4.21" />
            <circle cx="87" cy="67" r="11" />
            <circle cx="87" cy="67" r="5" fill={cream} />
          </g>
          <path className="ss-sparks" d="M82 44l-2-6m11 5 4-8m3 13 7-3" stroke={gold} strokeWidth="4" />
        </>
      );
    case "board":
      return (
        <g className="ss-plane" fill={cream}>
          <path d="M68 49L98 34L90 61L82 54L78 60L77 52Z" />
          <path d="M78 59L78 52L98 34L82 54Z" fill="#78dbff" />
        </g>
      );
    case "thinking":
      return (
        <g className="ss-cloud" fill={cream}>
          <path d="M73 33Q58 19 76 14Q86 1 97 14Q115 25 97 32H85L77 38L78 33Z" />
          {[77, 86, 95].map((x) => (
            <circle key={x} cx={x} cy="23" r="1.5" fill={ink} />
          ))}
        </g>
      );
    case "waiting":
      return <path className="ss-cloud" d="M81 36h7l-7 7h7m1-24h12L89 31h12" stroke="currentColor" fill="none" strokeWidth="3.5" />;
    case "operation-wait":
      return (
        <g className="ss-hourglass" fill={cream}>
          <path d="M78 43H99Q98 52 91 57Q99 63 99 72H78Q78 63 86 57Q78 52 78 43Z" />
          <path d="M82 48H95L89 56ZM82 69L89 61L95 69Z" stroke="none" fill="#ee9940" />
        </g>
      );
    case "blocked":
      return (
        <g className="ss-flag">
          <path d="M82 75V27H104L100 39L104 50H82" fill="#ff7784" />
          <path d="M92 33v7m0 5v.1" stroke="white" strokeWidth="4" />
        </g>
      );
    case "done":
      return (
        <path
          className="ss-stars"
          fill={gold}
          d="M16 19l3 9 8 3-8 3-3 9-3-9-8-3 8-3ZM90 5l4 11 10 4-10 4-4 11-4-11-10-4 10-4Z"
        />
      );
    default:
      return null;
  }
}

export function Mascot({
  mission,
  name,
  role,
  helper,
  mood,
  size = 96,
}: {
  mission: string;
  name: string;
  role: string;
  helper?: boolean;
  mood?: Mood;
  size?: number;
}) {
  const traits = mascot(mission, name, role);
  const mini = helper || role === "helper";
  return (
    <svg
      className="ss-mascot"
      data-mood={mood}
      data-phase={traits.phase}
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 112 100"
      fill={traits.color}
      stroke={ink}
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <g transform={mini ? "translate(9 17) scale(.82)" : undefined}>
        <g className="ss-body">
          <ellipse cx="37" cy="85" rx="10" ry="6" />
          <ellipse cx="68" cy="85" rx="10" ry="6" />
          <Shell {...traits} tuft={role === "coordinator" ? -1 : mini ? 1 : traits.tuft} />
          {role === "coordinator" ? (
            <g fill={gold}>
              <path d="M36 29L30 12L45 19L53 5L61 19L76 12L70 29Z" />
              <path d="M53 14l2 5 5 1-5 2-2 5-2-5-5-2 5-1Z" stroke="none" fill={cream} />
            </g>
          ) : (
            role === "worker" &&
            !mini && <path d="M29 73Q47 82 76 74Q56 85 41 82L26 90L28 82L18 80Z" fill="#ff7677" />
          )}
          <Face traits={traits} mood={mood ?? "thinking"} glasses={role === "verifier" || role === "reviewer"} />
          <ellipse cx="24" cy="67" rx="7" ry="9" transform="rotate(32 24 67)" />
          <ellipse className="ss-paw" cx="81" cy="67" rx="7" ry="9" />
        </g>
        {mood && <Action mood={mood} />}
      </g>
    </svg>
  );
}

export function Avatar({ mission, member, size }: { mission: string; member: MemberView; size: number }) {
  return (
    <Mascot
      mission={mission}
      name={member.name}
      role={member.role}
      size={size}
      helper={isHelper(member)}
      mood={memberMood(member, snapshotActivity(member).tool)}
    />
  );
}

export function isHelper(member: MemberView) {
  return member.role === "worker" && !!member.parent && member.parent !== "coordinator";
}
