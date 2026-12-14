// Crisp inline SVG icon set for Swarm Studio (never use emoji as UI icons).

const ICON_PATHS: Readonly<Record<string, string>> = {
  swarm: "M12 3l3 5.2H9L12 3z M4 14.5l3 5.2H1l3-5.2z M20 14.5l3 5.2h-6l3-5.2z M12 8.2v4.3 M12 12.5l-6.5 3.2 M12 12.5l6.5 3.2",
  plus: "M12 5v14 M5 12h14",
  repo: "M5 18V5a2 2 0 0 1 2-2h12v14H7a2 2 0 0 0 0 4h1 M19 17v4h-3 M9 7h6",
  branch: "M6 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6v8a3 3 0 1 0 .1 0 M6 15c0-6 12 0 12-7a3 3 0 1 0-.1 0",
  check: "M5 12l4 4L19 6",
  cross: "M6 6l12 12 M6 18L18 6",
  pause: "M8 5h3v14H8z M14 5h3v14h-3z",
  play: "M6 4l14 8-14 8z",
  stop: "M6 6h12v12H6z",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 7v5l3 2",
  users: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75",
  board: "M4 5h16v12H9l-5 4z M8 10h8 M8 13h5",
  outcomes: "M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z",
  image: "M4 5h16v14H4z M9 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z M4 16l5-5 4 4 3-3 4 4",
  decision: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M9.5 9.5a2.5 2.5 0 1 1 3.7 2.2c-.8.4-1.2 1-1.2 1.8 M12 17h.01",
  warn: "M10.3 3.8L2.8 17a2 2 0 0 0 1.7 3h15a2 2 0 0 0 1.7-3L13.7 3.8a2 2 0 0 0-3.4 0z M12 9v4 M12 16.5h.01",
  send: "M3 4l18 8-18 8 3-8z M6 12h15",
  menu: "M4 7h16 M4 12h16 M4 17h16",
  arrowUpRight: "M7 17L17 7 M9 7h8v8",
  chevronDown: "M6 9l6 6 6-6",
  chevronUp: "M18 15l-6-6-6 6",
  refresh: "M4 11a8 8 0 1 1 2.3 5.6 M4 4v7h7",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z",
  terminal: "M4 5h16v14H4z M8 9l3 3-3 3 M13 15h4",
  shield: "M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z",
  swap: "M4 7h15l-3.5-3.5 M20 17H5l3.5 3.5",
  trash: "M5 7h14 M9 7V5h6v2 M7 7l1 12h8l1-12",
  pin: "M12 17v5 M7 4h10l-1.5 6 2.5 3H6l2.5-3L7 4z",
  diff: "M6 5v14 M18 5v14 M10 9h4 M12 7v4 M10 15h4",
  history: "M3 12a9 9 0 1 0 3-6.7L3 8 M3 3v5h5 M12 7v5l3 2",
};

export function Icon({ name, size = 15 }: { readonly name: keyof typeof ICON_PATHS | string; readonly size?: number }) {
  const d = ICON_PATHS[name] ?? ICON_PATHS.swarm;
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flex: "none", display: "inline-block", verticalAlign: "middle" }}
    >
      <path d={d} />
    </svg>
  );
}
