/**
 * Cockpit module for `@niwa-labs/apps`:
 * - Navigation & `/apps` gallery page (with `app.publish` page command)
 * - `/apps/$appId` full-height embedded app frame with bidirectional bridge sync
 * - `"app"` entity registration so app chips become clickable links across Cockpit
 * - `"record.view"` journal rows for `app.published`, `app.activated`, and `app.reported`
 * - `"shell.status"` live `app.opened` auto-open listener
 * - `"home.tile"` quick-launch pinned/recent apps grid on the Home screen
 */

import { definePlugin } from "@niwa-labs/cockpit-sdk";

import { FramePage } from "./frame.tsx";
import { GalleryPage } from "./gallery.tsx";
import { appCockpitHref } from "./protocol.ts";
import {
  AppActivatedRecordView,
  AppPublishedRecordView,
  AppReportedRecordView,
} from "./records-view.tsx";
import { AppAutoOpenListener, PinnedAppsTile, PinnedShortcuts } from "./shell-hooks.tsx";

function AppsNavIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect x="2" y="2" width="5" height="5" rx="1" />
      <rect x="9" y="2" width="5" height="5" rx="1" />
      <rect x="2" y="9" width="5" height="5" rx="1" />
      <rect x="9" y="9" width="5" height="5" rx="1" />
    </svg>
  );
}

export default definePlugin({
  id: "apps",
  setup(ctx) {
    ctx.pages.add({
      path: "/apps",
      title: "Приложения",
      commandHeading: true,
      nav: {
        group: "workspace", label: "Приложения", order: 42, icon: AppsNavIcon,
        shortcuts: ctx.viewer.can("app.list") ? PinnedShortcuts : undefined,
      },
      commands: [{ action: "app.publish", label: "Опубликовать приложение" }],
      component: GalleryPage,
    });

    ctx.pages.add({
      path: "/apps/$appId",
      title: "Приложение",
      component: FramePage,
    });

    ctx.entities.register("app", {
      label: "Приложение",
      href: (id) => appCockpitHref(id),
    });

    ctx.slots.register("record.view", {
      key: "app.published",
      component: AppPublishedRecordView,
    });
    ctx.slots.register("record.view", {
      key: "app.activated",
      component: AppActivatedRecordView,
    });
    ctx.slots.register("record.view", {
      key: "app.reported",
      component: AppReportedRecordView,
    });

    ctx.slots.register("shell.status", {
      key: "apps-auto-open",
      order: 100,
      component: AppAutoOpenListener,
    });

    if (ctx.viewer.can("app.list")) {
      ctx.slots.register("home.tile", {
        key: "apps",
        order: 20,
        component: PinnedAppsTile,
      });
    }
  },
});
