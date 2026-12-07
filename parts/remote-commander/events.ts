/** Noise-filtered milestone event subscriptions -> mobile notifications. */
import type { WorkbenchChassis } from "../../core/contracts.ts";
import { readBoardSnapshot } from "./auth.ts";
import type { RemoteDispatcher } from "./delivery.ts";
import {
  formatAlertCard,
  formatQaReviewCard,
  formatQuestionCard,
  formatRestartCard,
} from "./formatter.ts";
import type { RemoteConfigStore } from "./store.ts";
import type { OpenQuestionSummary } from "./types.ts";

export function bindMilestoneNotifications(opts: {
  chassis: WorkbenchChassis;
  workspaceDir: string;
  store: RemoteConfigStore;
  dispatcher: RemoteDispatcher;
}): () => void {
  const { chassis, workspaceDir, store, dispatcher } = opts;
  const reworkCounts = new Map<string, number>();
  const offs: Array<() => void> = [];

  offs.push(
    chassis.on("question.opened", (raw) => {
      const cfg = store.getConfig();
      if (!cfg.enabled || !cfg.notify.questions) return;
      const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const snap = readBoardSnapshot(chassis, workspaceDir);
      const q: OpenQuestionSummary = {
        questionId: String(p.questionId || p.eventId || ""),
        question: String(p.question || ""),
        options: Array.isArray(p.options) ? p.options.filter((o): o is string => typeof o === "string") : [],
        ticketId: typeof p.ticketId === "string" ? p.ticketId : undefined,
      };
      const idx = Math.max(1, snap.questions.findIndex((item) => item.questionId === q.questionId) + 1);
      void dispatcher.notify({
        kind: "question.opened",
        dedupeKey: `q:${q.questionId}`,
        text: formatQuestionCard(q, idx, Math.max(idx, snap.questions.length)),
        payload: p,
      });
    }),
  );

  offs.push(
    chassis.on("qa.reviewed", (raw) => {
      const cfg = store.getConfig();
      if (!cfg.enabled || !cfg.notify.qaReviews) return;
      const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      void dispatcher.notify({
        kind: "qa.reviewed",
        dedupeKey: `qa:${String(p.ticketId || "")}:${String(p.verdict || "")}`,
        text: formatQaReviewCard(p),
        payload: p,
      });
    }),
  );

  offs.push(
    chassis.on("ticket.reworked", (raw) => {
      const cfg = store.getConfig();
      if (!cfg.enabled || !cfg.notify.alerts) return;
      const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const tid = String(p.ticketId || "");
      const count = (reworkCounts.get(tid) ?? 0) + 1;
      if (tid) reworkCounts.set(tid, count);
      if (count < 2) return;
      void dispatcher.notify({
        kind: "ticket.reworked",
        dedupeKey: `rework:${tid}:${count}`,
        text: formatAlertCard("ticket.reworked", p),
        payload: p,
      });
    }),
  );

  for (const kind of ["session.failed", "worktree.conflict"] as const) {
    offs.push(
      chassis.on(kind, (raw) => {
        const cfg = store.getConfig();
        if (!cfg.enabled || !cfg.notify.alerts) return;
        const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        void dispatcher.notify({
          kind,
          dedupeKey: `${kind}:${String(p.ticketId || p.sessionId || "")}`,
          text: formatAlertCard(kind, p),
          payload: p,
        });
      }),
    );
  }

  offs.push(
    chassis.on("reload.recovered", (raw) => {
      const cfg = store.getConfig();
      if (!cfg.enabled || !cfg.notify.restart) return;
      const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      void dispatcher.notify({
        kind: "reload.recovered",
        dedupeKey: `restart:${String(p.runId || "")}`,
        text: formatRestartCard(p),
        payload: p,
      });
    }),
  );

  return () => {
    for (const off of offs) {
      try { off(); } catch { /* ignore */ }
    }
  };
}
