/** The cockpit module of the watch plugin: what every session and run is doing, and what was flagged as stuck. */

import { definePlugin } from "@niwa-labs/cockpit-sdk";

import { WatchPage } from "./page.tsx";

export default definePlugin({
  id: "watch",
  setup(ctx) {
    ctx.pages.add({
      path: "/watch",
      title: "Наблюдение",
      commandHeading: true,
      nav: { group: "system", order: 50 },
      commands: [{ action: "watch.get", label: "Проверить объект" }],
      component: WatchPage,
    });
  },
});
