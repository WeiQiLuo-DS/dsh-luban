/** State schema, model normalization, and JSON parsing for SessionStateStore. */
import type { RoleProvider } from "../../core/contracts.ts";
import type { SessionRecord } from "./types.ts";

export type RoleModel = NonNullable<RoleProvider["runtime"]["model"]>;

export interface SessionBinding {
  roleId: string;
  model: RoleModel | null;
  boundAt: string;
  driverId?: string;
  slotId?: string;
  slotDir?: string;
  status?: "busy" | "idle";
  activeTicketId?: string;
  completedTickets?: string[];
  pendingQueue?: string[];
  lastCompletedAt?: string;
  lastTitle?: string;
}

export interface SessionState {
  schemaVersion: 1;
  hostSessionId?: string;
  hostAttached?: boolean;
  lastDreamAt?: string;
  sessions: Record<string, SessionBinding>;
}

export function toSessionRecord(
  binding: SessionBinding,
  sessionId: string,
  driverId?: string,
): SessionRecord {
  return {
    roleId: binding.roleId,
    sessionId,
    ...(driverId ?? binding.driverId ? { driverId: driverId ?? binding.driverId } : {}),
    model: binding.model ? { ...binding.model } : null,
    ...(binding.slotId ? { slotId: binding.slotId } : {}),
    ...(binding.slotDir ? { slotDir: binding.slotDir } : {}),
    ...(binding.status ? { status: binding.status } : {}),
    ...(binding.activeTicketId ? { activeTicketId: binding.activeTicketId } : {}),
    ...(binding.completedTickets ? { completedTickets: [...binding.completedTickets] } : {}),
    ...(binding.pendingQueue ? { pendingQueue: [...binding.pendingQueue] } : {}),
  };
}

export function normalizeModel(value: unknown): RoleModel | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.model !== "string" || !raw.model.trim()) return undefined;
  const model: RoleModel = { model: raw.model.trim() };
  if (typeof raw.provider === "string" && raw.provider.trim()) model.provider = raw.provider.trim();
  if (typeof raw.reasoningEffort === "string" && raw.reasoningEffort.trim()) {
    model.reasoningEffort = raw.reasoningEffort.trim();
  }
  return model;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function parseBinding(record: Record<string, unknown>): SessionBinding | undefined {
  if (typeof record.roleId !== "string" || !record.roleId.trim()) return undefined;
  if (typeof record.boundAt !== "string" || !record.boundAt.trim()) return undefined;
  const binding: SessionBinding = {
    roleId: record.roleId.trim(),
    model: normalizeModel(record.model) ?? null,
    boundAt: record.boundAt,
  };
  if (typeof record.driverId === "string" && record.driverId.trim()) binding.driverId = record.driverId.trim();
  if (typeof record.slotId === "string" && record.slotId.trim()) binding.slotId = record.slotId.trim();
  if (typeof record.slotDir === "string" && record.slotDir.trim()) binding.slotDir = record.slotDir.trim();
  if (record.status === "busy" || record.status === "idle") binding.status = record.status;
  if (typeof record.activeTicketId === "string" && record.activeTicketId.trim()) {
    binding.activeTicketId = record.activeTicketId.trim();
  }
  const completed = stringArray(record.completedTickets);
  if (completed) binding.completedTickets = completed;
  const queue = stringArray(record.pendingQueue);
  if (queue) binding.pendingQueue = queue;
  if (typeof record.lastCompletedAt === "string" && record.lastCompletedAt.trim()) {
    binding.lastCompletedAt = record.lastCompletedAt.trim();
  }
  if (typeof record.lastTitle === "string" && record.lastTitle.trim()) binding.lastTitle = record.lastTitle.trim();
  return binding;
}

export function parseSessionState(raw: unknown): SessionState {
  const sessions: Record<string, SessionBinding> = {};
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const source = obj?.sessions;
  if (source && typeof source === "object" && !Array.isArray(source)) {
    for (const [sessionId, entry] of Object.entries(source as Record<string, unknown>)) {
      if (!sessionId.trim() || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const parsed = parseBinding(entry as Record<string, unknown>);
      if (parsed) sessions[sessionId] = parsed;
    }
  }
  const hostSessionId = typeof obj?.hostSessionId === "string" && obj.hostSessionId.trim() ? obj.hostSessionId.trim() : undefined;
  const hostAttached = obj?.hostAttached === true || Boolean(hostSessionId && sessions[hostSessionId]);
  const lastDreamAt = typeof obj?.lastDreamAt === "string" && obj.lastDreamAt.trim() ? obj.lastDreamAt.trim() : undefined;
  return {
    schemaVersion: 1,
    ...(hostSessionId ? { hostSessionId } : {}),
    ...(hostAttached ? { hostAttached: true } : {}),
    ...(lastDreamAt ? { lastDreamAt } : {}),
    sessions,
  };
}

export function timeOf(binding: SessionBinding): number {
  const value = Date.parse(binding.boundAt);
  return Number.isFinite(value) ? value : 0;
}
