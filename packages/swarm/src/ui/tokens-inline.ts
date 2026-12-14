// ALL custom styles for Swarm Studio exported as a scoped TS string.
// Niwa's app bundler discards emitted `.css` files, so index.tsx injects `<style>{tokens}</style>`.
// Semantic variables with deep ink-blue dark fallbacks (#081426, #10223D, #254566, #EAF3FF),
// light theme support, reduced motion, accessible focus rings, and <960px drawer/sheet collapse.

const tokens = `
.swarm-studio {
  --ss-bg: var(--background, #081426);
  --ss-surface: var(--card, #10223D);
  --ss-surface-alt: var(--sidebar, #0C1B33);
  --ss-surface-raised: var(--popover, #152B4C);
  --ss-muted: var(--muted, #132744);
  --ss-border: var(--border, #254566);
  --ss-border-strong: color-mix(in srgb, var(--ss-border) 72%, var(--ss-cyan));
  --ss-fg: var(--foreground, #EAF3FF);
  --ss-fg-muted: var(--muted-foreground, #9BB3D1);
  --ss-primary: var(--primary, #58B8FF);
  --ss-primary-fg: var(--primary-foreground, #05162B);
  --ss-ring: var(--ring, #68C0FF);

  /* Semantic status palette (paired with icons & labels) */
  --ss-cyan: var(--cyan, #22D3EE);
  --ss-mint: var(--state-done, #2ED58A);
  --ss-amber: var(--state-waiting, #F7B955);
  --ss-coral: var(--destructive, #FF6B7A);
  --ss-violet: #A78BFA;
  --ss-slate: var(--state-idle, #8AA0BE);

  --ss-soft-cyan: color-mix(in srgb, var(--ss-cyan) 12%, var(--ss-surface));
  --ss-soft-mint: color-mix(in srgb, var(--ss-mint) 12%, var(--ss-surface));
  --ss-soft-amber: color-mix(in srgb, var(--ss-amber) 14%, var(--ss-surface));
  --ss-soft-coral: color-mix(in srgb, var(--ss-coral) 13%, var(--ss-surface));
  --ss-soft-violet: color-mix(in srgb, var(--ss-violet) 14%, var(--ss-surface));
  --ss-shadow: 0 2px 10px rgba(3, 10, 24, 0.28), inset 0 1px 0 rgba(234, 243, 255, 0.04);

  --ss-radius: 12px;
  --ss-radius-sm: 8px;
  --ss-font-sans: var(--font-sans, "Golos Text Variable", "Golos Text", system-ui, -apple-system, sans-serif);
  --ss-font-mono: var(--font-mono, "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, monospace);

  background: var(--ss-bg);
  color: var(--ss-fg);
  font-family: var(--ss-font-sans);
  font-size: 14px;
  line-height: 1.48;
  min-height: 100vh;
  display: grid;
  grid-template-columns: 268px minmax(0, 1fr);
  overflow-x: clip;
}

.swarm-studio[data-theme="light"],
.light .swarm-studio {
  --ss-bg: var(--background, #F4F8FE);
  --ss-surface: var(--card, #FFFFFF);
  --ss-surface-alt: var(--sidebar, #ECF3FC);
  --ss-surface-raised: var(--popover, #FFFFFF);
  --ss-muted: var(--muted, #EBF2FC);
  --ss-border: var(--border, #D2E0F2);
  --ss-fg: var(--foreground, #0F1E36);
  --ss-fg-muted: var(--muted-foreground, #4D6280);
  --ss-primary: var(--primary, #175ED3);
  --ss-primary-fg: var(--primary-foreground, #FFFFFF);
  --ss-cyan: var(--cyan, #007E91);
  --ss-mint: var(--state-done, #0B7A46);
  --ss-amber: var(--state-waiting, #9A5B00);
  --ss-coral: var(--destructive, #C02C46);
  --ss-violet: #6D48C8;
  --ss-slate: var(--state-idle, #5A6D88);
  --ss-shadow: 0 2px 8px rgba(15, 36, 72, 0.06);
}

.swarm-studio *,
.swarm-studio *::before,
.swarm-studio *::after {
  box-sizing: border-box;
  min-width: 0;
}

.swarm-studio :focus-visible {
  outline: 2px solid var(--ss-ring);
  outline-offset: 2px;
}

.swarm-studio .ss-mono,
.swarm-studio .ss-num {
  font-family: var(--ss-font-mono);
  font-variant-numeric: tabular-nums;
}

.swarm-studio .ss-tabular {
  font-variant-numeric: tabular-nums;
}

.swarm-studio .ss-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

/* ==================== LEFT MULTI-SWARM RAIL ==================== */
.swarm-studio .ss-rail {
  background: var(--ss-surface-alt);
  border-right: 1px solid var(--ss-border);
  display: flex;
  flex-direction: column;
  height: 100vh;
  position: sticky;
  top: 0;
  padding: 16px 12px;
  gap: 12px;
  overflow: hidden;
}

.swarm-studio .ss-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 4px;
}

.swarm-studio .ss-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 680;
  letter-spacing: -0.025em;
  color: var(--ss-fg);
}

.swarm-studio .ss-brand-mark {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: linear-gradient(145deg, var(--ss-cyan), var(--ss-primary));
  color: var(--ss-primary-fg);
  display: grid;
  place-items: center;
  flex: none;
}

.swarm-studio .ss-new-btn {
  width: 100%;
  min-height: 40px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--ss-primary) 42%, transparent);
  background: var(--ss-primary);
  color: var(--ss-primary-fg);
  font-weight: 620;
  font-size: 13.5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  cursor: pointer;
  transition: filter 0.14s ease, transform 0.14s ease;
}

.swarm-studio .ss-new-btn:hover:not(:disabled) {
  filter: brightness(1.07);
}

.swarm-studio .ss-new-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.swarm-studio .ss-rail-scroll {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding-right: 2px;
}

.swarm-studio .ss-rail-group-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  font-weight: 640;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--ss-fg-muted);
  padding: 0 6px 6px;
}

.swarm-studio .ss-rail-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  list-style: none;
  margin: 0;
  padding: 0;
}

.swarm-studio .ss-mission-item {
  width: 100%;
  text-align: left;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 10px;
  padding: 9px 10px;
  color: var(--ss-fg);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.swarm-studio .ss-mission-item:hover {
  background: color-mix(in srgb, var(--ss-surface) 80%, transparent);
  border-color: var(--ss-border);
}

.swarm-studio .ss-mission-item[aria-current="page"] {
  background: var(--ss-surface);
  border-color: color-mix(in srgb, var(--ss-cyan) 48%, var(--ss-border));
  box-shadow: var(--ss-shadow);
}

.swarm-studio .ss-mission-top {
  display: flex;
  align-items: center;
  gap: 7px;
}

.swarm-studio .ss-mission-title {
  font-weight: 600;
  font-size: 13.5px;
  line-height: 1.3;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.swarm-studio .ss-attn-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
  background: var(--ss-coral);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ss-coral) 22%, transparent);
}

.swarm-studio .ss-state-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--ss-slate);
}
.swarm-studio .ss-state-dot[data-state="running"],
.swarm-studio .ss-state-dot[data-state="creating"] { background: var(--ss-cyan); }
.swarm-studio .ss-state-dot[data-state="paused"],
.swarm-studio .ss-state-dot[data-state="draining"] { background: var(--ss-amber); }
.swarm-studio .ss-state-dot[data-state="completed"] { background: var(--ss-mint); }
.swarm-studio .ss-state-dot[data-state="failed"],
.swarm-studio .ss-state-dot[data-state="closing"],
.swarm-studio .ss-state-dot[data-state="cancelled"] { background: var(--ss-coral); }

.swarm-studio .ss-mission-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--ss-fg-muted);
}

.swarm-studio .ss-project-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 7px;
  border-radius: 99px;
  background: var(--ss-muted);
  border: 1px solid var(--ss-border);
  font-size: 11.5px;
  color: var(--ss-fg);
}

.swarm-studio .ss-mini-bar {
  height: 5px;
  width: 100%;
  border-radius: 99px;
  background: color-mix(in srgb, var(--ss-border) 65%, transparent);
  overflow: hidden;
  position: relative;
}

.swarm-studio .ss-mini-bar-fill {
  height: 100%;
  border-radius: 99px;
  background: linear-gradient(90deg, var(--ss-mint), var(--ss-cyan));
  transition: width 0.2s ease;
}

.swarm-studio .ss-mini-bar-indeterminate {
  position: absolute;
  inset: 0;
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, var(--ss-cyan) 32%, transparent) 0 6px,
    transparent 6px 12px
  );
}

.swarm-studio .ss-rail-drawer-trigger {
  display: none;
}

.swarm-studio .ss-drawer-backdrop {
  display: none;
}

/* ==================== MAIN WORKSPACE COLUMN ==================== */
.swarm-studio .ss-main {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  padding: 16px 20px 0;
  gap: 16px;
}

.swarm-studio .ss-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding: 14px 16px;
  background: var(--ss-surface);
  border: 1px solid var(--ss-border);
  border-radius: var(--ss-radius);
  box-shadow: var(--ss-shadow);
}

.swarm-studio .ss-header-title-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 220px;
}

.swarm-studio .ss-header-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.swarm-studio .ss-header h1 {
  margin: 0;
  font-size: 19px;
  font-weight: 660;
  letter-spacing: -0.025em;
  line-height: 1.25;
}

.swarm-studio .ss-header-sub {
  margin: 0;
  font-size: 13px;
  color: var(--ss-fg-muted);
}

.swarm-studio .ss-header-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.swarm-studio .ss-header-actions > button:not(.ss-btn) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 34px;
  min-width: 34px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--ss-border);
  background: var(--ss-muted);
  color: var(--ss-fg);
  cursor: pointer;
}

.swarm-studio .ss-goal-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}

.swarm-studio .ss-goal-textarea {
  width: 100%;
  box-sizing: border-box;
  min-height: 82px;
  padding: 11px 13px;
  border-radius: 10px;
  border: 1px solid var(--ss-border);
  background: var(--ss-bg-inset);
  color: var(--ss-fg);
  font: inherit;
  font-size: 13.5px;
  line-height: 1.45;
  resize: vertical;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.swarm-studio .ss-goal-textarea::placeholder {
  color: var(--ss-fg-subtle);
}

.swarm-studio .ss-goal-textarea:focus {
  border-color: var(--ss-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--ss-primary) 24%, transparent);
}

.swarm-studio .ss-goal-hint {
  font-size: 11.5px;
  color: var(--ss-fg-subtle);
}

/* ==================== BADGES & BUTTONS ==================== */
.swarm-studio .ss-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 99px;
  font-size: 12px;
  font-weight: 560;
  line-height: 1.3;
  border: 1px solid var(--ss-border);
  background: var(--ss-muted);
  color: var(--ss-fg-muted);
  white-space: nowrap;
}

.swarm-studio .ss-badge[data-tone="cyan"] {
  background: var(--ss-soft-cyan);
  border-color: color-mix(in srgb, var(--ss-cyan) 36%, transparent);
  color: var(--ss-cyan);
}
.swarm-studio .ss-badge[data-tone="mint"] {
  background: var(--ss-soft-mint);
  border-color: color-mix(in srgb, var(--ss-mint) 36%, transparent);
  color: var(--ss-mint);
}
.swarm-studio .ss-badge[data-tone="amber"] {
  background: var(--ss-soft-amber);
  border-color: color-mix(in srgb, var(--ss-amber) 40%, transparent);
  color: var(--ss-amber);
}
.swarm-studio .ss-badge[data-tone="coral"] {
  background: var(--ss-soft-coral);
  border-color: color-mix(in srgb, var(--ss-coral) 40%, transparent);
  color: var(--ss-coral);
}
.swarm-studio .ss-badge[data-tone="violet"] {
  background: var(--ss-soft-violet);
  border-color: color-mix(in srgb, var(--ss-violet) 40%, transparent);
  color: var(--ss-violet);
}

.swarm-studio .ss-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--ss-border);
  background: var(--ss-muted);
  color: var(--ss-fg);
  font-size: 13px;
  font-weight: 560;
  cursor: pointer;
  transition: border-color 0.12s ease, background 0.12s ease;
}

.swarm-studio .ss-btn:hover:not(:disabled) {
  border-color: var(--ss-border-strong);
  background: var(--ss-surface-raised);
}

.swarm-studio .ss-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.swarm-studio .ss-btn[data-variant="primary"] {
  background: var(--ss-primary);
  color: var(--ss-primary-fg);
  border-color: transparent;
}

.swarm-studio .ss-btn[data-variant="danger"] {
  background: var(--ss-soft-coral);
  color: var(--ss-coral);
  border-color: color-mix(in srgb, var(--ss-coral) 42%, transparent);
}

.swarm-studio .ss-btn[data-variant="ghost"] {
  background: transparent;
  border-color: transparent;
  color: var(--ss-fg-muted);
}

.swarm-studio .ss-btn[data-variant="ghost"]:hover:not(:disabled) {
  color: var(--ss-fg);
  background: var(--ss-muted);
}

.swarm-studio .ss-op-wait {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 99px;
  font-size: 12px;
  font-weight: 580;
  background: var(--ss-soft-amber);
  border: 1px solid color-mix(in srgb, var(--ss-amber) 45%, transparent);
  color: var(--ss-amber);
}

.swarm-studio button.ss-op-wait {
  cursor: pointer;
}

.swarm-studio button.ss-op-wait:hover {
  filter: brightness(1.08);
}

/* ==================== CRITICAL PATH BAR ==================== */
.swarm-studio .ss-cp-card {
  background: linear-gradient(120deg, color-mix(in srgb, var(--ss-cyan) 7%, transparent), transparent 55%), var(--ss-surface);
  border: 1px solid var(--ss-border);
  border-radius: var(--ss-radius);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: var(--ss-shadow);
}

.swarm-studio .ss-cp-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.swarm-studio .ss-cp-phases {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.swarm-studio .ss-cp-phase-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 8px;
  font-size: 12px;
  border: 1px solid var(--ss-border);
  background: var(--ss-surface-alt);
  color: var(--ss-fg-muted);
}

.swarm-studio .ss-cp-phase-chip[data-state="done"] {
  border-color: color-mix(in srgb, var(--ss-mint) 38%, transparent);
  color: var(--ss-mint);
}
.swarm-studio .ss-cp-phase-chip[data-state="running"] {
  border-color: color-mix(in srgb, var(--ss-cyan) 44%, transparent);
  background: var(--ss-soft-cyan);
  color: var(--ss-fg);
}
.swarm-studio .ss-cp-phase-chip[data-state="waiting"] {
  border-color: color-mix(in srgb, var(--ss-amber) 44%, transparent);
  color: var(--ss-amber);
}

.swarm-studio .ss-cp-bar-track {
  display: flex;
  height: 14px;
  width: 100%;
  border-radius: 7px;
  background: color-mix(in srgb, var(--ss-border) 50%, var(--ss-bg));
  overflow: hidden;
  border: 1px solid var(--ss-border);
  gap: 2px;
  padding: 1px;
}

.swarm-studio .ss-cp-seg {
  height: 100%;
  border-radius: 4px;
  border: 0;
  padding: 0;
  cursor: pointer;
  position: relative;
  min-width: 6px;
  transition: filter 0.12s ease;
}

.swarm-studio .ss-cp-seg:hover {
  filter: brightness(1.16);
}

.swarm-studio .ss-cp-seg[data-kind="actual"] {
  background: var(--ss-mint);
}
.swarm-studio .ss-cp-seg[data-kind="active"] {
  background: var(--ss-cyan);
}
.swarm-studio .ss-cp-seg[data-kind="synthesis"] {
  background: var(--ss-violet);
}
.swarm-studio .ss-cp-seg[data-kind="forecast"] {
  background: color-mix(in srgb, var(--ss-cyan) 32%, transparent);
  border: 1px dashed color-mix(in srgb, var(--ss-cyan) 55%, transparent);
}
.swarm-studio .ss-cp-seg[data-kind="waiting"] {
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, var(--ss-amber) 68%, transparent) 0 5px,
    color-mix(in srgb, var(--ss-amber) 18%, transparent) 5px 10px
  );
}
.swarm-studio .ss-cp-seg[data-kind="blocked"] {
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, var(--ss-coral) 72%, transparent) 0 5px,
    color-mix(in srgb, var(--ss-coral) 20%, transparent) 5px 10px
  );
}

.swarm-studio .ss-cp-telemetry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
  font-size: 12.5px;
  color: var(--ss-fg-muted);
}

.swarm-studio .ss-cp-telemetry strong {
  color: var(--ss-fg);
  font-weight: 620;
}

.swarm-studio .ss-cp-detail {
  border-top: 1px solid var(--ss-border);
  padding-top: 12px;
  display: grid;
  gap: 12px;
}

.swarm-studio .ss-lane-grid {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.swarm-studio .ss-lane-row {
  display: grid;
  grid-template-columns: 150px minmax(0, 1fr) 74px;
  align-items: center;
  gap: 10px;
  font-size: 12px;
}

.swarm-studio .ss-lane-track {
  position: relative;
  height: 16px;
  border-radius: 5px;
  background: var(--ss-surface-alt);
  border: 1px solid var(--ss-border);
  overflow: hidden;
}

.swarm-studio .ss-lane-bar {
  position: absolute;
  top: 2px;
  bottom: 2px;
  border-radius: 3px;
  background: var(--ss-cyan);
}
.swarm-studio .ss-lane-bar[data-critical="true"] {
  background: var(--ss-violet);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--ss-violet) 60%, transparent);
}
.swarm-studio .ss-lane-bar[data-state="accepted"] {
  background: var(--ss-mint);
}
.swarm-studio .ss-lane-bar[data-state="blocked"],
.swarm-studio .ss-lane-bar[data-state="waiting-op"] {
  background: repeating-linear-gradient(
    -45deg,
    var(--ss-amber) 0 4px,
    color-mix(in srgb, var(--ss-amber) 25%, transparent) 4px 8px
  );
}

/* ==================== TABS + WORKSPACE + INSPECTOR ==================== */
.swarm-studio .ss-tabbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  border-bottom: 1px solid var(--ss-border);
  padding-bottom: 8px;
}

.swarm-studio .ss-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.swarm-studio .ss-tab {
  min-height: 36px;
  padding: 6px 13px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ss-fg-muted);
  font-size: 13.5px;
  font-weight: 560;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.swarm-studio .ss-tab:hover {
  color: var(--ss-fg);
  background: var(--ss-muted);
}

.swarm-studio .ss-tab[aria-selected="true"] {
  background: var(--ss-soft-cyan);
  color: var(--ss-fg);
  border-color: color-mix(in srgb, var(--ss-cyan) 42%, transparent);
}

.swarm-studio .ss-workspace {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  flex: 1;
  align-items: start;
}

.swarm-studio .ss-workspace[data-has-inspector="true"] {
  grid-template-columns: minmax(0, 1fr) minmax(360px, 420px);
}

.swarm-studio .ss-card {
  background: var(--ss-surface);
  border: 1px solid var(--ss-border);
  border-radius: var(--ss-radius);
  padding: 16px;
  box-shadow: var(--ss-shadow);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.swarm-studio .ss-card-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

.swarm-studio .ss-inspector {
  background: var(--ss-surface);
  border: 1px solid var(--ss-border);
  border-radius: var(--ss-radius);
  padding: 16px;
  box-shadow: var(--ss-shadow);
  display: flex;
  flex-direction: column;
  gap: 12px;
  position: sticky;
  top: 16px;
  max-height: calc(100vh - 160px);
  overflow-y: auto;
}

/* ==================== OUTCOMES ==================== */
.swarm-studio .ss-criteria {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.swarm-studio .ss-criteria li {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  font-size: 13px;
}

.swarm-studio .ss-pair {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--ss-fg-muted);
}

.swarm-studio .ss-path-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.swarm-studio .ss-path-chip {
  font-family: var(--ss-font-mono);
  font-size: 11.5px;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--ss-surface-alt);
  border: 1px solid var(--ss-border);
  color: var(--ss-fg-muted);
}

/* ==================== WORKERS TREE ==================== */
.swarm-studio .ss-worker-tree {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.swarm-studio .ss-open-worker {
  position:absolute; inset:0; border:0; border-radius:inherit; background:transparent; cursor:pointer;
}
.swarm-studio .ss-worker-row .ss-op-wait { position:relative }
.swarm-studio .ss-worker-row {
  position:relative;
  width: 100%;
  text-align: left;
  background: var(--ss-surface);
  border: 1px solid var(--ss-border);
  border-radius: 10px;
  padding: 12px 14px;
  color: var(--ss-fg);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: border-color 0.12s ease, background 0.12s ease;
}

.swarm-studio .ss-worker-row:hover {
  border-color: var(--ss-border-strong);
  background: var(--ss-surface-raised);
}

.swarm-studio .ss-worker-row[aria-current="true"] {
  border-color: var(--ss-cyan);
  background: var(--ss-soft-cyan);
}

.swarm-studio .ss-worker-helper {
  width:calc(100% - 24px);
  margin-left: 24px;
  border-left: 2px solid var(--ss-border);
}

.swarm-studio .ss-stream-box {
  height: 280px;
  border: 1px solid var(--ss-border);
  border-radius: 9px;
  background: var(--ss-surface-alt);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* ==================== BOARD ==================== */
.swarm-studio .ss-board-layout {
  display: grid;
  grid-template-columns: 180px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.swarm-studio .ss-channel-rail {
  display: flex;
  flex-direction: column;
  gap: 4px;
  background: var(--ss-surface);
  border: 1px solid var(--ss-border);
  border-radius: var(--ss-radius);
  padding: 10px;
}

.swarm-studio .ss-channel-btn {
  width: 100%;
  text-align: left;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ss-fg-muted);
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  cursor: pointer;
}

.swarm-studio .ss-channel-btn:hover {
  background: var(--ss-muted);
  color: var(--ss-fg);
}

.swarm-studio .ss-channel-btn[aria-current="true"] {
  background: var(--ss-soft-cyan);
  border-color: color-mix(in srgb, var(--ss-cyan) 40%, transparent);
  color: var(--ss-fg);
  font-weight: 600;
}

.swarm-studio .ss-post-card {
  background: var(--ss-surface);
  border: 1px solid var(--ss-border);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.swarm-studio .ss-post-card[data-highlighted="true"] {
  border-color: var(--ss-cyan);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--ss-cyan) 26%, transparent);
}

.swarm-studio .ss-post-card[data-kind="rule"],
.swarm-studio .ss-post-card[data-kind="contract"] {
  border-color: color-mix(in srgb, var(--ss-violet) 45%, var(--ss-border));
  background: linear-gradient(110deg, var(--ss-soft-violet), transparent 55%), var(--ss-surface);
}

.swarm-studio .ss-seq-link {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 6px;
  border: 1px solid var(--ss-border);
  background: var(--ss-muted);
  color: var(--ss-cyan);
  font-family: var(--ss-font-mono);
  font-size: 12px;
  cursor: pointer;
}

.swarm-studio .ss-seq-link:hover {
  border-color: var(--ss-cyan);
}

/* ==================== SCREENSHOT REEL ==================== */
.swarm-studio .ss-reel-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 14px;
}

.swarm-studio .ss-capture-card {
  background: var(--ss-surface);
  border: 1px solid var(--ss-border);
  border-radius: 10px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.swarm-studio .ss-capture-media {
  aspect-ratio: 16 / 10;
  background: var(--ss-surface-alt);
  display: grid;
  place-items: center;
  border-bottom: 1px solid var(--ss-border);
  overflow: hidden;
}

.swarm-studio .ss-capture-media img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.swarm-studio .ss-compare-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

/* ==================== DOCKED COORDINATOR CHAT ==================== */
.swarm-studio .ss-dock {
  position: sticky;
  bottom: 0;
  z-index: 20;
  margin-top: auto;
  background: color-mix(in srgb, var(--ss-surface) 95%, var(--ss-bg));
  backdrop-filter: blur(14px);
  border: 1px solid var(--ss-border-strong);
  border-bottom: 0;
  border-radius: 14px 14px 0 0;
  padding: 12px 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: 0 -6px 24px rgba(2, 10, 24, 0.34);
}

.swarm-studio .ss-dock-chain {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 176px;
  overflow-y: auto;
  padding-right: 4px;
}

.swarm-studio .ss-dock-msg {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 13px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--ss-surface-alt);
  border: 1px solid var(--ss-border);
}

.swarm-studio .ss-dock-msg[data-mine="true"] {
  border-color: color-mix(in srgb, var(--ss-primary) 38%, var(--ss-border));
}

.swarm-studio .ss-dock-form {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.swarm-studio .ss-select {
  min-height: 38px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--ss-border);
  background: var(--ss-surface-alt);
  color: var(--ss-fg);
  font-family: var(--ss-font-mono);
  font-size: 12.5px;
}

.swarm-studio .ss-input,
.swarm-studio .ss-textarea {
  width: 100%;
  border-radius: 8px;
  border: 1px solid var(--ss-border);
  background: var(--ss-surface-alt);
  color: var(--ss-fg);
  padding: 8px 12px;
  font-family: var(--ss-font-sans);
  font-size: 13.5px;
  line-height: 1.45;
}

.swarm-studio .ss-textarea {
  resize: vertical;
  min-height: 40px;
  max-height: 140px;
}

/* ==================== LAUNCHER SHEET / MODAL ==================== */
.swarm-studio .ss-sheet-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: rgba(4, 12, 26, 0.72);
  display: grid;
  place-items: center;
  padding: 20px;
}

.swarm-studio .ss-sheet {
  width: min(860px, 100%);
  max-height: calc(100vh - 40px);
  overflow-y: auto;
  background: var(--ss-surface);
  border: 1px solid var(--ss-border-strong);
  border-radius: 16px;
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  box-shadow: 0 20px 56px rgba(2, 8, 22, 0.56);
}

.swarm-studio .ss-repo-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.swarm-studio .ss-repo-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 36px;
  padding: 6px 13px;
  border-radius: 99px;
  border: 1px solid var(--ss-border);
  background: var(--ss-surface-alt);
  color: var(--ss-fg-muted);
  font-size: 13px;
  font-weight: 560;
  cursor: pointer;
}

.swarm-studio .ss-repo-pill[aria-pressed="true"] {
  background: var(--ss-soft-cyan);
  border-color: var(--ss-cyan);
  color: var(--ss-fg);
}

.swarm-studio .ss-preset-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 12px;
}

.swarm-studio .ss-preset-card {
  text-align: left;
  background: var(--ss-surface-alt);
  border: 1px solid var(--ss-border);
  border-radius: 11px;
  padding: 14px;
  color: var(--ss-fg);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.swarm-studio .ss-preset-card[aria-pressed="true"] {
  border-color: var(--ss-cyan);
  background: var(--ss-soft-cyan);
}

/* ==================== BANNERS & ALERTS ==================== */
.swarm-studio .ss-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid var(--ss-border);
  background: var(--ss-surface-alt);
  font-size: 13px;
}

.swarm-studio .ss-banner[data-tone="coral"] {
  background: var(--ss-soft-coral);
  border-color: color-mix(in srgb, var(--ss-coral) 45%, transparent);
  color: var(--ss-coral);
}

.swarm-studio .ss-banner[data-tone="amber"] {
  background: var(--ss-soft-amber);
  border-color: color-mix(in srgb, var(--ss-amber) 45%, transparent);
  color: var(--ss-amber);
}

/* ==================== RESPONSIVE (<960px) ==================== */
@media (max-width: 960px) {
  .swarm-studio {
    grid-template-columns: minmax(0, 1fr);
  }

  .swarm-studio .ss-rail {
    position: fixed;
    left: 0;
    top: 0;
    bottom: 0;
    width: min(300px, 86vw);
    z-index: 50;
    transform: translateX(-105%);
    transition: transform 0.18s ease;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
  }

  .swarm-studio .ss-rail[data-open="true"] {
    transform: translateX(0);
  }

  .swarm-studio .ss-drawer-backdrop[data-open="true"] {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 45;
    background: rgba(4, 12, 26, 0.6);
  }

  .swarm-studio .ss-rail-drawer-trigger {
    display: inline-flex;
  }

  .swarm-studio .ss-workspace[data-has-inspector="true"] {
    grid-template-columns: minmax(0, 1fr);
  }

  .swarm-studio .ss-workspace[data-has-inspector="true"] .ss-inspector {
    grid-row:1;
    position: static;
    max-height: none;
  }

  .swarm-studio .ss-dock { max-height:40vh; overflow-y:auto }
  .swarm-studio .ss-dock > * { flex-shrink:0 }

  .swarm-studio .ss-card-grid,
  .swarm-studio .ss-board-layout,
  .swarm-studio .ss-compare-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .swarm-studio .ss-lane-row {
    grid-template-columns: 110px minmax(0, 1fr) 56px;
  }
}


/* A continuous little meadow, with a single scroll track on narrow screens. */
.swarm-studio .ss-stage {
  border-radius: 18px;
  border: 1px solid var(--ss-border-strong);
  background:
    radial-gradient(ellipse at 50% 100%, color-mix(in srgb,var(--ss-mint) 10%,transparent), transparent 80%),
    linear-gradient(var(--ss-surface),var(--ss-soft-cyan) 65%,var(--ss-surface-alt) 65%);
  overflow: hidden;
}
.swarm-studio .ss-stage-head {
  display:flex; align-items:center; gap:10px; height:40px; padding:4px 14px 0;
}
.swarm-studio .ss-stage-head div { display:flex; gap:5px; margin-left:auto }
.swarm-studio .ss-stage-head .ss-btn { min-height:26px; padding:0 9px }
.swarm-studio .ss-stage-track {
  display:flex; overflow-x:auto; scroll-snap-type:x proximity; scrollbar-width:thin;
  padding:0 8px 8px; scrollbar-color:var(--ss-border-strong) transparent;
  background:radial-gradient(ellipse 66% 38px at 50% 158px, var(--ss-soft-mint) 98%,transparent);
}
.swarm-studio .ss-performer {
  --pet:#87bcff;
  --tint:color-mix(in srgb,var(--pet) 14%,var(--ss-surface));
  --line:color-mix(in srgb,var(--pet) 54%,var(--ss-border));
  flex:1 0 170px; scroll-snap-align:center; text-align:center;
  display:flex; flex-direction:column; align-items:center; gap:4px; padding:4px;
}
.swarm-studio .ss-performer[data-color="#68e1ef"] { --pet:#68e1ef }
.swarm-studio .ss-performer[data-color="#87e8ae"] { --pet:#87e8ae }
.swarm-studio .ss-performer[data-color="#ffcb69"] { --pet:#ffcb69 }
.swarm-studio .ss-performer[data-color="#c2a6ff"] { --pet:#c2a6ff }
.swarm-studio .ss-performer[data-color="#ff9988"] { --pet:#ff9988 }
.swarm-studio .ss-character {
  background:transparent; color:inherit; border:0; border-radius:12px; cursor:pointer;
  font:inherit; padding:0; width:100%; display:flex; flex-direction:column; align-items:center;
}
.swarm-studio .ss-balloon-space { height:60px; display:flex; align-items:end; max-width:240px }
.swarm-studio .ss-balloon {
  position:relative; border:1px dashed var(--ss-border-strong); background:var(--ss-surface-raised);
  padding:6px 10px; font-size:12px; line-height:15px; color:var(--ss-fg-muted); border-radius:15px;
}
.swarm-studio .ss-balloon span {
  display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden;
  overflow-wrap:anywhere;
}
.swarm-studio .ss-balloon[data-speech=true] {
  border:1px solid var(--line); background:var(--tint); font-weight:550;
  color:var(--ss-fg); box-shadow:0 3px 0 color-mix(in srgb,var(--pet) 14%,transparent);
}
.swarm-studio .ss-balloon[data-speech=true]::after {
  content:""; position:absolute; left:42%; bottom:-6px; width:10px; height:10px;
  background:inherit; border-right:inherit; border-bottom:inherit; transform:rotate(45deg) skew(12deg,12deg);
}
.swarm-studio .ss-plot {
  width:100%; height:104px; position:relative; display:grid; place-items:end center;
  background:radial-gradient(ellipse 39px 6px at 49% 93px, #10233866 60%,transparent);
}
.swarm-studio .ss-foliage {
  position:absolute; bottom:4px; max-width:100%;
  color:color-mix(in srgb,var(--ss-mint) 54%,var(--ss-surface));
}
.swarm-studio .ss-performer:nth-child(even) .ss-foliage { transform:scaleX(-1) }
.swarm-studio .ss-character strong, .swarm-studio .ss-tool, .swarm-studio .ss-recent {
  font-size:12px; max-width:100%; white-space:nowrap; text-overflow:ellipsis; overflow:hidden;
}
.swarm-studio .ss-tool {
  border:1px solid var(--ss-border); background:var(--ss-surface); color:var(--ss-fg-muted);
  font-size:11.5px; padding:2px 9px; border-radius:20px;
}
.swarm-studio .ss-tool[data-active=true] { border-color:var(--line); background:var(--tint); color:var(--ss-fg) }
.swarm-studio .ss-tool[data-active=true]::before {
  content:""; display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:6px;
  background:var(--pet); box-shadow:0 0 0 1px #16294655; animation:ss-shine 1.4s ease-in-out infinite;
}
.swarm-studio .ss-recent { height:15px; font-size:10px; color:var(--ss-fg-muted); direction:ltr }
.swarm-studio .ss-cast { display:flex; align-items:center }
.swarm-studio .ss-cast:empty { display:none }
.swarm-studio .ss-mascot { flex:none; position:relative; overflow:visible; vertical-align:middle }
.swarm-studio .ss-plot .ss-mascot { transition:transform .22s ease-out }
.swarm-studio .ss-character:is(:hover,:focus-visible) .ss-mascot { transform:translateY(-3px) scale(1.09) }
.swarm-studio .ss-character:is(:hover,:focus-visible) strong { color:var(--ss-primary) }
.swarm-studio .ss-mascot [class] { transform-box:fill-box; transform-origin:center }
.swarm-studio .ss-mascot[data-phase="1"] { --delay:-.7s }
.swarm-studio .ss-mascot[data-phase="2"] { --delay:-1.6s }
.swarm-studio .ss-mascot[data-phase="3"] { --delay:-2.3s }
.swarm-studio .ss-mascot[data-phase="4"] { --delay:-3.2s }
.swarm-studio .ss-blink { animation:ss-blink 4.7s var(--delay,0s) infinite }
.swarm-studio .ss-mascot .ss-body { transform-origin:50% 100% }
.swarm-studio .ss-plot .ss-body { animation:ss-breathe 3s ease-in-out infinite }
.swarm-studio [data-mood="killed"] .ss-body { opacity:.55; transform:rotate(-9deg) scaleY(.88); animation:none }
.swarm-studio [data-mood="waiting"] .ss-body { animation:ss-breathe 4.6s ease-in-out infinite }
.swarm-studio [data-mood="thinking"] .ss-body { animation:ss-tilt 3.2s ease-in-out infinite }
.swarm-studio [data-mood="read"] .ss-body { animation:ss-lean 2.4s ease-in-out infinite }
.swarm-studio [data-mood="edit"] .ss-body { animation:ss-hop .84s ease-in-out infinite }
.swarm-studio [data-mood="run"] .ss-body { animation:ss-tilt .78s ease-in-out infinite }
.swarm-studio [data-mood="board"] .ss-paw { animation:ss-wave .52s ease-in-out infinite alternate }
.swarm-studio [data-mood="speaking"] .ss-body { animation:ss-hop .62s ease-in-out infinite }
.swarm-studio [data-mood="speaking"] .ss-mouth { animation:ss-talk .36s ease-in-out infinite }
.swarm-studio [data-mood="speaking"] .ss-blush { animation:ss-shine .85s ease-in-out infinite }
.swarm-studio [data-mood="done"] .ss-body { animation:ss-hop 1.3s ease-in-out 3 }
.swarm-studio .ss-plot .ss-mascot .ss-body { animation-delay:var(--delay,0s) }
.swarm-studio .ss-lens { animation:ss-scan 2.4s ease-in-out infinite }
.swarm-studio .ss-radar { animation:ss-ping 1.6s ease-out infinite }
.swarm-studio .ss-pencil { animation:ss-write .84s ease-in-out infinite }
.swarm-studio .ss-sparks { animation:ss-fly .86s ease-out infinite }
.swarm-studio .ss-gear { animation:ss-spin 2.8s linear infinite }
.swarm-studio .ss-plane { animation:ss-send 2.6s ease-in-out infinite }
.swarm-studio .ss-cloud { animation:ss-drift 3s ease-in-out var(--delay,0s) infinite }
.swarm-studio .ss-hourglass { animation:ss-flip 3.4s ease-in-out infinite }
.swarm-studio .ss-flag { animation:ss-wave .8s ease-in-out infinite alternate; transform-origin:bottom left }
.swarm-studio .ss-stars { animation:ss-shine 1.6s ease-in-out infinite }
@keyframes ss-blink { 0%,42%,46%,100% {transform:scaleY(1)} 44% {transform:scaleY(.08)} }
@keyframes ss-breathe { 50% {transform:scale(1.035,.94)} }
@keyframes ss-tilt { 35%,60% {transform:rotate(-6deg)} 85% {transform:rotate(2deg)} }
@keyframes ss-lean { 50% {transform:rotate(5deg) scaleY(.94)} }
@keyframes ss-hop { 35% {transform:translateY(-5px)} 72% {transform:scale(1.04,.94)} }
@keyframes ss-wave { to {transform:translateY(-7px) rotate(14deg)} }
@keyframes ss-talk { 50% {transform:scale(.8,.33)} }
@keyframes ss-shine { 50% {opacity:.45; transform:scale(.85)} }
@keyframes ss-scan { 50% {transform:translate(-17px,4px) rotate(-13deg)} }
@keyframes ss-ping { to {transform:scale(1.75); opacity:0} }
@keyframes ss-write { 30%,68% {transform:translate(5px,-6px) rotate(-20deg)} 50% {transform:translate(7px,0)} }
@keyframes ss-fly { 0% {opacity:0} 35% {opacity:1} 100% {transform:translate(5px,-14px); opacity:0} }
@keyframes ss-spin { to {transform:rotate(360deg)} }
@keyframes ss-send { 0% {opacity:0; transform:translate(-8px,19px)} 25%,68% {opacity:1} 100% {opacity:0; transform:translate(13px,-32px) rotate(-17deg)} }
@keyframes ss-drift { 50% {transform:translate(2px,-6px) rotate(6deg)} }
@keyframes ss-flip { 37%,88% {transform:translateY(-5px)} 50%,86% {transform:rotate(180deg)} 100% {transform:rotate(360deg)} }

/* ==================== PANE & CARD SCREEN LAYOUTS ==================== */
.swarm-studio[data-layout="pane"] {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  grid-template-columns: minmax(0, 1fr);
}

.swarm-studio[data-layout="pane"] .ss-main {
  min-height: 100%;
  padding: 12px 14px 0;
  gap: 12px;
}

.swarm-studio[data-layout="pane"] .ss-card-grid,
.swarm-studio[data-layout="pane"] .ss-board-layout,
.swarm-studio[data-layout="pane"] .ss-workspace[data-has-inspector="true"] {
  grid-template-columns: minmax(0, 1fr);
}

.swarm-studio[data-layout="card"] {
  display: block;
  min-height: 0;
  background: transparent;
}

.swarm-studio .ss-entity-card {
  width: 100%;
  text-align: left;
  background: var(--ss-surface);
  border: 1px solid var(--ss-border);
  border-radius: var(--ss-radius);
  padding: 14px 16px;
  color: var(--ss-fg);
  box-shadow: var(--ss-shadow);
  display: flex;
  flex-direction: column;
  gap: 10px;
  cursor: pointer;
  transition: border-color 0.14s ease, background 0.14s ease;
}

.swarm-studio .ss-entity-card:hover {
  border-color: var(--ss-border-strong);
  background: var(--ss-surface-raised);
}

@media (prefers-reduced-motion: reduce) {
  .swarm-studio,
  .swarm-studio *,
  .swarm-studio *::before,
  .swarm-studio *::after {
    transition: none !important;
    animation: none !important;
  }
}
`;

export default tokens;
