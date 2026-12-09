import type { HttpRouteContext } from "../../core/contracts.ts";
import { validateCustomPricingUrl, type OffPeakConfig } from "./offpeak-live.ts";
import { updateTicketMeta } from "./tickets.ts";

export interface OffPeakRouteHost {
  isStale: () => boolean;
  isOffMode: () => boolean;
  refresh: (force: boolean) => Promise<unknown>;
  getSnapshot: () => Record<string, unknown>;
  configure: (patch: Partial<OffPeakConfig> & { clearCustomPricingUrl?: boolean }) => Promise<Record<string, unknown>>;
  exemptTicket: (ticketId: string, urgent: boolean) => Promise<void>;
  ticketsRoot: string;
  workspaceDir: string;
}

export function createOffPeakRouteHandler(host: OffPeakRouteHost): (ctx: HttpRouteContext) => Promise<void> {
  return async ({ req, res }) => {
    const httpReq = req as { method?: string; body?: unknown; [Symbol.asyncIterator]?: () => AsyncIterator<unknown> };
    const httpRes = res as { statusCode?: number; setHeader?: (k: string, v: string) => void; end?: (b?: string) => void };
    const send = (status: number, data: unknown) => {
      httpRes.statusCode = status;
      httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
      httpRes.setHeader?.("cache-control", "no-store");
      httpRes.end?.(JSON.stringify(data));
    };
    if ((httpReq.method || "GET").toUpperCase() === "GET") {
      if (!host.isOffMode() && host.isStale()) void host.refresh(false).catch(() => {});
      send(200, host.getSnapshot());
      return;
    }
    let body: Record<string, unknown> = {};
    if (httpReq.body && typeof httpReq.body === "object" && !Array.isArray(httpReq.body)) {
      body = httpReq.body as Record<string, unknown>;
    } else if (typeof httpReq[Symbol.asyncIterator] === "function") {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const c of httpReq as AsyncIterable<unknown>) {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
        total += buf.length;
        if (total > 256 * 1024) { send(413, { error: "请求体超过上限" }); return; }
        chunks.push(buf);
      }
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { send(400, { error: "非法 JSON" }); return; }
    }
    const action = typeof body.action === "string" ? body.action.trim() : "configure";
    if (action === "refresh") {
      await host.refresh(true);
      send(200, { ok: true, offpeak: host.getSnapshot() });
      return;
    }
    if (action === "exempt") {
      const ticketId = typeof body.ticketId === "string" ? body.ticketId.trim() : "";
      if (!ticketId) { send(400, { error: "缺少 ticketId" }); return; }
      const urgent = body.urgent !== false;
      updateTicketMeta(host.ticketsRoot, host.workspaceDir, ticketId, { urgent });
      await host.exemptTicket(ticketId, urgent);
      send(200, { ok: true, ticketId, urgent, offpeak: host.getSnapshot() });
      return;
    }
    const patch = { ...(body as Partial<OffPeakConfig>) } as Partial<OffPeakConfig> & { clearCustomPricingUrl?: boolean };
    if ("customPricingUrl" in body) {
      if (typeof body.customPricingUrl === "string" && !body.customPricingUrl.trim()) {
        patch.clearCustomPricingUrl = true;
        delete patch.customPricingUrl;
      } else {
        try {
          patch.customPricingUrl = validateCustomPricingUrl(body.customPricingUrl);
        } catch (err) {
          send(400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
      }
    }
    const offpeak = await host.configure(patch);
    send(200, { ok: true, offpeak });
  };
}
