import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootKernel } from "../../core/entry.ts";
import { createKernel } from "../../core/kernel.ts";
import { RemoteConfigStore } from "./store.ts";
import { executeRemoteCommand } from "./router.ts";
import {
  discoverImChannels,
  formatFriendlyError,
  isWorkspacePaused,
  parseRemoteCommand,
  remoteCommanderPart,
  renderMobileRemoteHtml,
  resolveOptionAnswer,
  type DshImLike,
} from "./index.ts";

const tempDirs: string[] = [];

function makeTemp(prefix = "wb-remote-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    for (let i = 0; i < 4; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
  }
});

function makeRecorder() {
  const out = { statusCode: 0, body: "", headers: {} as Record<string, string> };
  return {
    out,
    res: {
      set statusCode(v: number) { out.statusCode = v; },
      get statusCode() { return out.statusCode; },
      setHeader: (k: string, v: string) => { out.headers[k.toLowerCase()] = v; },
      end: (b?: string) => { out.body = b ?? ""; },
    },
  };
}

async function invokeRoute(
  routes: Array<{ suffix: string; handler: (ctx: any) => unknown }>,
  suffix: string,
  req: Record<string, unknown>,
) {
  const hit = routes.find((r) => r.suffix === suffix);
  if (!hit) throw new Error(`Route not found: ${suffix}`);
  const rec = makeRecorder();
  await hit.handler({ req, res: rec.res, url: new URL(`http://127.0.0.1:4321/api/workbench-v2${suffix}`) });
  let json: any = null;
  try { json = rec.out.body ? JSON.parse(rec.out.body) : null; } catch { json = null; }
  return { status: rec.out.statusCode, headers: rec.out.headers, text: rec.out.body, json };
}

describe("remote-commander · parser & friendly errors", () => {
  const oneQ = [{ questionId: "Q-1", question: "按钮用什么颜色？", options: ["深蓝", "白色"] }];
  const twoQ = [
    { questionId: "Q-1", question: "按钮用什么颜色？", options: ["深蓝", "白色"] },
    { questionId: "Q-2", question: "是否开启提醒？", options: ["开启", "暂不"] },
  ];

  it("parses plain Chinese phrases, trailing punctuation, and slash aliases", () => {
    expect(parseRemoteCommand("进度")).toEqual({ kind: "status" });
    expect(parseRemoteCommand("看看进度。")).toEqual({ kind: "status" });
    expect(parseRemoteCommand("/status")).toEqual({ kind: "status" });
    expect(parseRemoteCommand("帮助！")).toEqual({ kind: "help" });
    expect(parseRemoteCommand("/help")).toEqual({ kind: "help" });
    expect(parseRemoteCommand("先停一下")).toEqual({ kind: "pause" });
    expect(parseRemoteCommand("/pause")).toEqual({ kind: "pause" });
    expect(parseRemoteCommand("继续干活")).toEqual({ kind: "resume" });
    expect(parseRemoteCommand("/resume")).toEqual({ kind: "resume" });
    expect(parseRemoteCommand("重启一下")).toEqual({ kind: "restart" });
    expect(parseRemoteCommand("/restart")).toEqual({ kind: "restart" });
    expect(parseRemoteCommand("新建：把按钮调大")).toEqual({ kind: "ticket", text: "把按钮调大" });
    expect(parseRemoteCommand("许愿: 加深色模式")).toEqual({ kind: "ticket", text: "加深色模式" });
    expect(parseRemoteCommand("/ticket fix login bug")).toEqual({ kind: "ticket", text: "fix login bug" });
    expect(parseRemoteCommand("急单：修复支付超时")).toEqual({ kind: "ticket", text: "修复支付超时", urgent: true });
    expect(parseRemoteCommand("加急: 首页白屏")).toEqual({ kind: "ticket", text: "首页白屏", urgent: true });
    expect(parseRemoteCommand("⚡马上修一下登录")).toEqual({ kind: "ticket", text: "马上修一下登录", urgent: true });
    expect(parseRemoteCommand("草稿：加一个夜间护眼模式")).toEqual({ kind: "draft", text: "加一个夜间护眼模式" });
    expect(parseRemoteCommand("灵感: 首页加快捷键提示")).toEqual({ kind: "draft", text: "首页加快捷键提示" });
    expect(parseRemoteCommand("便签：明天验证缓存")).toEqual({ kind: "draft", text: "明天验证缓存" });
  });

  it("handles bare digits and confirmation words safely depending on open questions", () => {
    expect(parseRemoteCommand("好的", [])).toEqual({ kind: "wish", text: "好的" });
    expect(parseRemoteCommand("1", [])).toEqual({ kind: "wish", text: "1" });
    expect(parseRemoteCommand("1", oneQ)).toEqual({ kind: "reply", answer: "1", explicit: false });
    expect(parseRemoteCommand("选2", oneQ)).toEqual({ kind: "reply", answer: "2", explicit: false });
    expect(parseRemoteCommand("同意", oneQ)).toEqual({ kind: "reply", answer: "同意", explicit: false });
    expect(parseRemoteCommand("2 选1", twoQ)).toEqual({ kind: "reply", index: 2, answer: "1", explicit: true });
    expect(parseRemoteCommand("/reply 1 2", twoQ)).toEqual({ kind: "reply", index: 1, answer: "2", explicit: true });
    expect(resolveOptionAnswer(oneQ[0], "1")).toBe("深蓝");
    expect(resolveOptionAnswer(oneQ[0], "选2")).toBe("白色");
    expect(resolveOptionAnswer(oneQ[0], "改成绿色")).toBe("改成绿色");
  });

  it("translates platform failures into plain actionable Chinese hints", () => {
    const wx = formatFriendlyError(new Error("ret=-2 prepare failed"), "weixin");
    expect(wx.message).toContain("微信");
    expect(wx.hint).toContain("在吗");

    const off = formatFriendlyError({ code: "bot-not-connected", message: "offline" }, "qq");
    expect(off.message).toContain("QQ");
    expect(off.message).toContain("离线");
    expect(off.hint).toContain("设置");
  });
});

describe("remote-commander · HTTP auth gate, commands, idempotency, pause/resume", () => {
  it("enforces loopback header, proxy rejection, Bearer token, loopback-only token reveal, and masked state", async () => {
    const workspaceDir = makeTemp();
    const homeDir = makeTemp();
    const sentToCoord: Array<{ sid: string; text: string }> = [];
    mkdirSync(join(workspaceDir, ".workbench"), { recursive: true });
    writeFileSync(join(workspaceDir, ".workbench", "sessions.json"), JSON.stringify({ hostSessionId: "sess-demo-coord" }), "utf8");

    const kernel = await bootKernel({
      workspaceDir,
      homeDir,
      config: {
        autoConfigureMcp: false,
        sessionRuntime: {
          id: "mock-rt",
          spawn: async () => ({ sessionId: "s-1" }),
          send: async (sid: string, text: string) => { sentToCoord.push({ sid, text }); return { accepted: true }; },
          cancel: async () => {},
        },
      },
    });
    const routes = kernel.getChassis().getRoutes?.() ?? [];
    try {
      const st = await invokeRoute(routes, "/remote/state", { method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" } });
      expect(st.status).toBe(200);
      expect(st.json.hasToken).toBe(true);
      expect(st.json.tokenHint).toMatch(/^••••[0-9a-f]{4}$/);
      expect(st.json.token).toBeUndefined();

      const cliNoHdr = await invokeRoute(routes, "/remote/command", {
        method: "POST", headers: { host: "127.0.0.1:4321" }, socket: { remoteAddress: "127.0.0.1" }, body: { text: "进度" },
      });
      expect(cliNoHdr.status).toBe(200);
      expect(cliNoHdr.json.mode).toBe("local");

      const crossOrigin = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", origin: "http://evil.example" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "进度" },
      });
      expect(crossOrigin.status).toBe(403);

      const spoofed = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-forwarded-for": "203.0.113.5" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "进度" },
      });
      expect(spoofed.status).toBe(401);

      const rev = await invokeRoute(routes, "/remote/token", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { action: "reveal" },
      });
      expect(rev.status).toBe(200);
      const token = String(rev.json.token);
      expect(token).toMatch(/^[0-9a-f]{32}$/);

      const remoteNoAuth = await invokeRoute(routes, "/remote/command", {
        method: "POST", headers: { host: "192.168.1.9:4321" }, socket: { remoteAddress: "192.168.1.88" }, body: { text: "进度" },
      });
      expect(remoteNoAuth.status).toBe(401);
      expect(remoteNoAuth.json.error).toContain("密钥");

      const remoteOk = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "192.168.1.9:4321", authorization: `Bearer ${token}` },
        socket: { remoteAddress: "192.168.1.88" },
        body: { text: "进度" },
      });
      expect(remoteOk.status).toBe(200);
      expect(remoteOk.json.mode).toBe("local");
      expect(remoteOk.json.reply).toContain("正在干活");

      const remoteRev = await invokeRoute(routes, "/remote/token", {
        method: "POST",
        headers: { host: "192.168.1.9:4321", authorization: `Bearer ${token}` },
        socket: { remoteAddress: "192.168.1.88" },
        body: { action: "reveal" },
      });
      expect(remoteRev.status).toBe(403);

      const t1 = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "新建：给首页加暗色开关", idempotencyKey: "req-100" },
      });
      expect(t1.json.ok).toBe(true);
      expect(t1.json.mode).toBe("local");
      const t2 = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "新建：给首页加暗色开关", idempotencyKey: "req-100" },
      });
      expect(t2.json.mode).toBe("duplicate");
      expect(t2.json.reply).toBe(t1.json.reply);

      const pauseRes = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "暂停" },
      });
      expect(pauseRes.json.ok).toBe(true);
      expect(isWorkspacePaused(workspaceDir)).toBe(true);
      expect(existsSync(join(workspaceDir, ".workbench", "paused"))).toBe(true);

      const resumeRes = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "继续" },
      });
      expect(resumeRes.json.ok).toBe(true);
      expect(isWorkspacePaused(workspaceDir)).toBe(false);

      const wishRes = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "把刚才那个图表字体稍微调大一号", senderId: "alice" },
      });
      expect(wishRes.json.ok).toBe(true);
      expect(wishRes.json.mode).toBe("coordinator");
      expect(sentToCoord).toHaveLength(1);
      expect(sentToCoord[0].sid).toBe("sess-demo-coord");
      expect(sentToCoord[0].text).toContain("字体稍微调大一号");

      await kernel.handleTool("wb_ticket", { action: "defer", question: "问题A？", options: ["甲", "乙"] }, { role: "coordinator" });
      await kernel.handleTool("wb_ticket", { action: "defer", question: "问题B？", options: ["丙", "丁"] }, { role: "coordinator" });
      const amb = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "1" },
      });
      expect(amb.json.ok).toBe(false);
      expect(amb.json.reply).toContain("请带题号回复");

      const exact = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "2 选1" },
      });
      expect(exact.json.ok).toBe(true);
      expect(exact.json.reply).toContain("丙");

      const single = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { text: "2" },
      });
      expect(single.json.ok).toBe(true);
      expect(single.json.reply).toContain("乙");

      const ui = await invokeRoute(routes, "/remote/ui", { method: "GET", headers: {}, socket: { remoteAddress: "192.168.1.88" } });
      expect(ui.status).toBe(200);
      expect(ui.headers["content-type"]).toContain("text/html");
      expect(ui.text).not.toContain(token);
      expect(ui.text).not.toContain("innerHTML");
      expect(ui.text).toContain("textContent");
      expect(renderMobileRemoteHtml()).toContain("手机遥控");
    } finally {
      await kernel.dispose();
    }
  });
});

describe("remote-commander · dshIm discovery, anti-spam delivery, Feishu intake & Webhook HMAC", () => {
  it("discovers bots, deduplicates bursts, gates rework alerts, signs webhooks, and round-trips Feishu intake", async () => {
    const workspaceDir = makeTemp();
    const homeDir = makeTemp();
    const sent: Array<{ botId: string; targetId: string; text: string }> = [];
    const feishuReplies: Array<{ botId: string; text: string }> = [];
    const webhooks: Array<{ url: string; sig: string; body: string; event: string }> = [];
    let feishuHandler: ((ev: Record<string, unknown>) => Promise<{ accepted: boolean }>) | null = null;
    let feishuDisposed = false;

    const mockIm: DshImLike = {
      listBots: async () => [
        { botId: "bot_demo_wx", channel: "weixin", name: "我的微信助手", connected: true },
        { botId: "bot_demo_fs", channel: "feishu", name: "飞书助手", connected: true },
      ],
      describeBot: async (botId) =>
        botId === "bot_demo_fs"
          ? {
              botId,
              channel: "feishu",
              connected: true,
              account: { fingerprint: "fp-demo-feishu", name: "飞书助手" },
              capabilities: ["exclusive-text-consumer", "reply-text-checked"],
            }
          : { botId, channel: "weixin", connected: true, capabilities: [] },
      listTargets: async (botId) =>
        botId === "bot_demo_wx"
          ? [{ targetId: "tgt_my_phone", name: "我的手机", kind: "dm" }]
          : [{ targetId: "tgt_fs_dm", name: "飞书私聊", kind: "dm" }],
      send: async (botId, targetId, text) => {
        sent.push({ botId, targetId, text });
      },
      consumeInbound: async (_botId, opts) => {
        feishuHandler = opts.onEvent;
        return () => { feishuDisposed = true; };
      },
      replyChecked: async (botId, _route, text) => {
        feishuReplies.push({ botId, text });
      },
    };

    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      webhooks.push({
        url: String(url),
        sig: headers["x-workbench-signature"] || "",
        event: headers["x-workbench-event"] || "",
        body: String(init?.body || ""),
      });
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;

    const kernel = await createKernel({
      workspaceDir,
      homeDir,
      parts: [remoteCommanderPart],
      config: { dshIm: mockIm, remoteFetch: mockFetch },
    });

    try {
      const disc = (await kernel.handleTool("wb_remote", { action: "discover" }, { role: "coordinator" })) as any;
      expect(disc.stage).toBe("ready");
      expect(disc.bots).toHaveLength(2);
      expect(disc.bots[0].channelLabel).toBe("微信");
      expect(disc.bots[1].supportsFeishuIntake).toBe(true);

      mkdirSync(join(workspaceDir, ".workbench"), { recursive: true });
      writeFileSync(join(workspaceDir, ".workbench", "sessions.json"), JSON.stringify({ hostSessionId: "sess-1" }), "utf8");
      const bindRes = (await kernel.handleTool(
        "wb_remote",
        { action: "bind_chat", botId: "bot_demo_wx", targetId: "tgt_my_phone" },
        { role: "coordinator" },
      )) as any;
      expect(bindRes.ok).toBe(false);
      expect(bindRes.message).toContain("/session");

      await kernel.handleTool(
        "wb_remote",
        {
          action: "configure",
          enabled: true,
          targets: [
            { botId: "bot_demo_wx", targetId: "tgt_my_phone", channel: "weixin", label: "我的手机" },
            { botId: "bot_demo_fs", targetId: "tgt_fs_dm", channel: "feishu", label: "飞书私聊", feishuIntake: true },
          ],
          webhookUrl: "https://example.invalid/hook",
          webhookSecret: "demo-secret",
        },
        { role: "coordinator" },
      );

      expect(feishuHandler).toBeTruthy();
      await feishuHandler!({ eventId: "ev-1", text: "帮助", senderId: "u-alice", reply: { messageId: "m-1" } });
      await feishuHandler!({ eventId: "ev-1", text: "帮助", senderId: "u-alice", reply: { messageId: "m-1" } });
      expect(feishuReplies).toHaveLength(1);
      expect(feishuReplies[0].text).toContain("工作台手机指令速查");

      const chassis = kernel.getChassis();
      chassis.emit("qa.reviewed", { ticketId: "T-0001", verdict: "pass", report: "所有测试通过" });
      chassis.emit("qa.reviewed", { ticketId: "T-0001", verdict: "pass", report: "所有测试通过" });
      chassis.emit("ticket.reworked", { ticketId: "T-0002", reason: "第一次小修" });
      chassis.emit("ticket.reworked", { ticketId: "T-0002", reason: "第二次仍未通过" });
      chassis.emit("reload.recovered", { runId: "r-1", apiBase: "http://127.0.0.1:9261/api/workbench-v2" });
      await new Promise((r) => setTimeout(r, 40));

      const wxTexts = sent.filter((s) => s.botId === "bot_demo_wx").map((s) => s.text);
      expect(wxTexts).toHaveLength(3);
      expect(wxTexts[0]).toContain("任务完成");
      expect(wxTexts[1]).toContain("多次返工提醒");
      expect(wxTexts[2]).toContain("重启完成");

      expect(webhooks.length).toBeGreaterThanOrEqual(3);
      const firstHook = webhooks[0];
      const expectedSig = `sha256=${createHmac("sha256", "demo-secret").update(firstHook.body, "utf8").digest("hex")}`;
      expect(firstHook.sig).toBe(expectedSig);
    } finally {
      await kernel.dispose();
    }
    expect(feishuDisposed).toBe(true);
  });
});

describe("remote-commander · agent-guided /remote/guide, seed_adapter & remote.notify universal socket", () => {
  it("serves live guide, seeds global drop-in teaching templates safely, and broadcasts remote.notify without dshIm", async () => {
    const workspaceDir = makeTemp();
    const homeDir = makeTemp();
    const receivedNotify: Array<{ kind: string; text: string }> = [];

    const kernel = await createKernel({
      workspaceDir,
      homeDir,
      parts: [remoteCommanderPart],
      config: {},
    });
    const routes = kernel.getChassis().getRoutes?.() ?? [];
    kernel.getChassis().on("remote.notify", (raw) => {
      const ev = (raw && typeof raw === "object" ? raw : {}) as { kind?: string; text?: string };
      receivedNotify.push({ kind: String(ev.kind || ""), text: String(ev.text || "") });
    });

    try {
      // Optional dsh-im absence stays calm and non-blocking
      const noIm = await discoverImChannels(() => null);
      expect(noIm.stage).toBe("no-plugin");
      expect(noIm.headline).toContain("不影响使用");

      // /remote/guide returns JSON & Markdown with interview script + universal socket
      const guideRes = await invokeRoute(routes, "/remote/guide", { method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" } });
      expect(guideRes.status).toBe(200);
      expect(guideRes.json.agentInterviewScript).toHaveLength(5);
      expect(guideRes.json.scenarios).toHaveLength(6);
      expect(guideRes.json.socketContract.outbound.inProcessEvent).toContain("remote.notify");
      expect(guideRes.json.environment.globalPartsDir).toBe(join(homeDir, "parts"));

      const guideViaTool = (await kernel.handleTool("wb_remote", { action: "guide" }, { role: "coordinator" })) as any;
      expect(guideViaTool.ok).toBe(true);
      expect(guideViaTool.scenarios.map((s: any) => s.id)).toContain("mobile-companion");
      expect(guideViaTool.scenarios.map((s: any) => s.id)).toContain("custom-dropin");

      // seed-adapter refuses non-loopback caller
      const badSeed = await invokeRoute(routes, "/remote/seed-adapter", {
        method: "POST", headers: { host: "192.168.1.9:4321" }, socket: { remoteAddress: "192.168.1.88" }, body: {},
      });
      expect(badSeed.status).toBe(401);

      // seed-adapter writes _example-* templates cleanly into homeDir/parts without overwriting customized copies
      const seedRes = await invokeRoute(routes, "/remote/seed-adapter", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { scope: "global", template: "all" },
      });
      expect(seedRes.status).toBe(200);
      expect(seedRes.json.written).toHaveLength(2);
      const pushFile = join(homeDir, "parts", "_example-remote-push.mjs");
      const botFile = join(homeDir, "parts", "_example-remote-bot.mjs");
      expect(readFileSync(pushFile, "utf8")).toContain("remote.notify");
      expect(readFileSync(botFile, "utf8")).toContain("wb_remote");

      writeFileSync(pushFile, "// customized\n", "utf8");
      const seedAgain = await invokeRoute(routes, "/remote/seed-adapter", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { scope: "global", template: "push", force: false },
      });
      expect(seedAgain.json.skipped).toEqual([pushFile]);
      expect(readFileSync(pushFile, "utf8")).toBe("// customized\n");

      // Normalized remote.notify broadcasts even with zero dsh-im targets & zero webhookUrl (respects 3s dedupe)
      await kernel.handleTool("wb_remote", { action: "configure", enabled: true, targets: [], webhookUrl: "" }, { role: "coordinator" });
      kernel.getChassis().emit("question.opened", { questionId: "Q-99", question: "是否发布？", options: ["好", "先不"] });
      kernel.getChassis().emit("question.opened", { questionId: "Q-99", question: "是否发布？", options: ["好", "先不"] });
      const testRes = await invokeRoute(routes, "/remote/test", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-remote": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { allowBroadcastOnly: true },
      });
      expect(testRes.json.ok).toBe(true);
      expect(testRes.json.broadcasted).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(receivedNotify).toHaveLength(2);
      expect(receivedNotify[0].kind).toBe("question.opened");
      expect(receivedNotify[0].text).toContain("需要你拍板");
      expect(receivedNotify[1].kind).toBe("test");
    } finally {
      await kernel.dispose();
    }
  });

  it("reports reload failures honestly, keeps manual holds intact on resume, and preserves mobile input on network failure", async () => {
    const workspaceDir = makeTemp("wb-remote-edge-ws-");
    const homeDir = makeTemp("wb-remote-edge-home-");
    const store = new RemoteConfigStore(homeDir);
    const heldTickets: Array<Record<string, unknown>> = [
      { ticketId: "T-0001", title: "手动暂存单", column: "backlog", held: true },
    ];
    let releaseCalled = false;
    const fakeChassis = {
      getTools: () => [
        {
          name: "wb_reload",
          execute: async () => ({ ok: false, tier: "restart", error: "unsupported-host" }),
        },
        {
          name: "wb_ticket",
          execute: async (args: Record<string, unknown>) => {
            if (args.action === "release") releaseCalled = true;
            return { ticketId: "T-0002", ...args };
          },
        },
      ],
      getStateContributions: () => ({
        tickets: () => ({ columns: { backlog: heldTickets, inProgress: [], inReview: [], done: [] } }),
        questions: () => [],
      }),
      emit: () => {},
    } as unknown as import("../../core/contracts.ts").WorkbenchChassis;

    const routerDeps = {
      workspaceDir,
      homeDir,
      store,
      chassis: fakeChassis,
      dispatcher: {} as unknown as import("./delivery.ts").RemoteDispatcher,
      feishuIntake: {} as unknown as import("./feishu-intake.ts").FeishuIntakeManager,
      getDshIm: () => null,
      getApiBase: () => "http://127.0.0.1:4321/api/workbench-v2",
      getCoordinatorSessionId: () => "",
      sendToCoordinator: async () => ({ ok: false }),
    };
    const badRestart = await executeRemoteCommand({
      channel: "mobile-web", senderId: "u1", text: "重启", idempotencyKey: "r-fail",
    }, routerDeps);
    expect(badRestart.ok).toBe(false);
    expect(badRestart.reply).toContain("unsupported-host");
    expect(store.getCachedCommand("r-fail")).toBeUndefined();

    await executeRemoteCommand({ channel: "mobile-web", senderId: "u1", text: "暂停" }, routerDeps);
    const createdWhilePaused = await executeRemoteCommand({ channel: "mobile-web", senderId: "u1", text: "新建：写总结" }, routerDeps);
    expect(createdWhilePaused.data).toMatchObject({ action: "quick" });
    expect((createdWhilePaused.data as Record<string, unknown>).hold).toBeUndefined();

    const resumed = await executeRemoteCommand({ channel: "mobile-web", senderId: "u1", text: "继续" }, routerDeps);
    expect(resumed.ok).toBe(true);
    expect(releaseCalled).toBe(false);
    expect(resumed.reply).toContain("手动暂存任务保持待确认");

    // Mobile UI preserves wishInput and renders error notice when POST /remote/command rejects
    const html = renderMobileRemoteHtml("/api/workbench-v2");
    const match = /<script>([\s\S]*)<\/script>/.exec(html);
    expect(match).not.toBeNull();
    const { runInNewContext } = await import("node:vm");
    const makeEl = () => ({ value: "", textContent: "", className: "", disabled: false, firstChild: null, onclick: null as any, appendChild: () => {}, removeChild: () => {} });
    const els: Record<string, ReturnType<typeof makeEl>> = {
      wishInput: makeEl(), sendWishBtn: makeEl(), sendTicketBtn: makeEl(), replyBox: makeEl(),
      refreshBtn: makeEl(), unlockBtn: makeEl(), restartBtn: makeEl(), tokenInput: makeEl(),
      authCard: makeEl(), mainArea: makeEl(), wsTitle: makeEl(), runTag: makeEl(),
      cProg: makeEl(), cRev: makeEl(), cBack: makeEl(), cDone: makeEl(), pauseBtn: makeEl(), questionsList: makeEl(),
    };
    runInNewContext(match![1], {
      document: { getElementById: (id: string) => (els[id] ??= makeEl()), createElement: () => makeEl() },
      localStorage: { getItem: () => "", setItem: () => {}, removeItem: () => {} },
      fetch: (url: string) => url.includes("/remote/command")
        ? Promise.reject(new Error("offline"))
        : Promise.resolve({ ok: true, status: 200, json: async () => ({ board: { questions: [] } }) }),
    });
    els.wishInput.value = "别吞掉我写的长任务";
    els.sendWishBtn.onclick();
    await new Promise((r) => setTimeout(r, 15));
    expect(els.wishInput.value).toBe("别吞掉我写的长任务");
    expect(els.replyBox.textContent).toContain("输入内容已保留");
  });

  it("auto-spawns an unbound coordinator on remote wish and supports remote reincarnate", async () => {
    const workspaceDir = makeTemp();
    const homeDir = makeTemp();
    const spawnedCalls: Array<Record<string, unknown>> = [];
    const sentToCoord: Array<{ sid: string; text: string }> = [];
    let currentSid = "";

    const kernel = await createKernel({
      workspaceDir,
      homeDir,
      parts: [remoteCommanderPart],
      config: {
        getCoordinatorSessionId: () => currentSid,
        spawnCoordinator: async (opts: Record<string, unknown>) => {
          spawnedCalls.push(opts);
          currentSid = `coord-${spawnedCalls.length}`;
          return {
            ok: true,
            sessionId: currentSid,
            previousSessionId: spawnedCalls.length > 1 ? `coord-${spawnedCalls.length - 1}` : null,
            recoverySummary: "蓝图 2 节点 · 看板 0 进行中",
          };
        },
        sessionRuntime: {
          send: async (sid: string, text: string) => {
            sentToCoord.push({ sid, text });
            return { accepted: true };
          },
        },
      },
    });

    try {
      // 1. Sending a wish when no coordinator is bound auto-spawns one and delivers the wish
      const wishRes = (await kernel.handleTool(
        "wb_remote",
        { action: "command", text: "帮我整理多态手边本蓝图" },
        { actor: "phone:alice", role: "coordinator" },
      )) as any;
      expect(wishRes.ok).toBe(true);
      expect(wishRes.mode).toBe("coordinator");
      expect(wishRes.data).toMatchObject({ sessionId: "coord-1", autoSpawned: true });
      expect(spawnedCalls).toHaveLength(1);
      expect(spawnedCalls[0]).toMatchObject({ reason: "remote-auto-start", wake: false });
      expect(sentToCoord[0]).toMatchObject({ sid: "coord-1" });
      expect(sentToCoord[0].text).toContain("帮我整理多态手边本蓝图");

      // 2. Sending "主控转生" creates coord-2 and passes handoff prompt + optional note
      const rebirthRes = (await kernel.handleTool(
        "wb_remote",
        { action: "command", text: "主控转生：继续推进验收" },
        { actor: "phone:alice", role: "coordinator" },
      )) as any;
      expect(rebirthRes.ok).toBe(true);
      expect(rebirthRes.action).toBe("reincarnate");
      expect(rebirthRes.data).toMatchObject({
        sessionId: "coord-2",
        previousSessionId: "coord-1",
        recoverySummary: "蓝图 2 节点 · 看板 0 进行中",
      });
      expect(spawnedCalls).toHaveLength(2);
      expect(spawnedCalls[1]).toMatchObject({ reason: "remote-reincarnate", wake: false });
      expect(sentToCoord[1]).toMatchObject({ sid: "coord-2" });
      expect(sentToCoord[1].text).toContain("主控转生交接");
      expect(sentToCoord[1].text).toContain("继续推进验收");
    } finally {
      await kernel.dispose();
    }
  });

  it("permits LAN/private webhook URLs, merges mobileCompanion state slice, passes structured prompts intact, dispatches quick workers, and seeds companion adapter", async () => {
    const workspaceDir = makeTemp("wb-remote-pure-ws-");
    const homeDir = makeTemp("wb-remote-pure-home-");
    const sentToCoord: Array<{ sid: string; text: string }> = [];
    const dispatchedTickets: Array<Record<string, unknown>> = [];
    mkdirSync(join(workspaceDir, ".workbench"), { recursive: true });
    writeFileSync(join(workspaceDir, ".workbench", "sessions.json"), JSON.stringify({ hostSessionId: "sess-eng-1" }), "utf8");

    const kernel = await createKernel({
      workspaceDir,
      homeDir,
      parts: [remoteCommanderPart],
      config: {
        pkgRoot: process.cwd(),
        sessionRuntime: {
          send: async (sid: string, text: string) => {
            sentToCoord.push({ sid, text });
            return { accepted: true };
          },
        },
      },
    });
    const chassis = kernel.getChassis();
    chassis.registerTool({
      name: "wb_ticket",
      description: "Mock ticket tool",
      roles: ["coordinator"],
      parameters: {},
      execute: async (args) => {
        const rec = { ticketId: `T-00${dispatchedTickets.length + 1}`, ...args };
        dispatchedTickets.push(rec);
        return rec;
      },
    });
    chassis.contributeState?.("mobileCompanion", () => ({
      contractVersion: 2,
      lanPort: 18952,
      lanListening: true,
      candidateUrls: ["http://192.168.1.20:18952/api/workbench-v2/remote"],
      mobileDevice: { online: true, deviceId: "phone-x", guardState: "normal" },
      pendingMobileActions: [{ actionId: "mob-1", op: "bg_snapshot" }],
    }));
    const routes = chassis.getRoutes?.() ?? [];

    try {
      const tokRes = await invokeRoute(routes, "/remote/token", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { action: "reveal" },
      });
      const token = String(tokRes.json.token);

      // 1) Non-loopback /remote/config rejected; private LAN webhook allowed; non-http(s) rejected
      const nonLoopConfig = await invokeRoute(routes, "/remote/config", {
        method: "POST",
        headers: { host: "192.168.1.9:4321", authorization: `Bearer ${token}` },
        socket: { remoteAddress: "192.168.1.88" },
        body: { enabled: true },
      });
      expect(nonLoopConfig.status).toBe(403);

      const badProto = await invokeRoute(routes, "/remote/config", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { enabled: true, webhookUrl: "ftp://192.168.1.10/hook" },
      });
      expect(badProto.status).toBe(400);

      const lanHookOk = await invokeRoute(routes, "/remote/config", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { enabled: true, webhookUrl: "http://192.168.1.10:8080/hook", errandRoleId: "worker.custom_runner" },
      });
      expect(lanHookOk.status).toBe(200);
      expect(lanHookOk.json.state.webhookUrl).toBe("http://192.168.1.10:8080/hook");

      // 2) GET /remote/state?sinceSeq= merges contributed mobileCompanion slice at top level
      chassis.timeline.append({ kind: "system", topic: "boot", actor: "test", summary: "probe event" });
      const stAll = await invokeRoute(
        [{
          suffix: "/remote/state",
          handler: (ctx) => routes.find((r) => r.suffix === "/remote/state")!.handler({
            ...ctx,
            url: new URL("http://127.0.0.1:4321/api/workbench-v2/remote/state?sinceSeq=0"),
          }),
        }],
        "/remote/state",
        { method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" } },
      );
      expect(stAll.status).toBe(200);
      expect(stAll.json.lanPort).toBe(18952);
      expect(stAll.json.lanListening).toBe(true);
      expect(stAll.json.mobileUiUrl).toBe("/api/workbench-v2/remote/ui");
      expect(stAll.json.lanMobileUiUrl).toBe("http://192.168.1.20:18952/api/workbench-v2/remote/ui");
      expect(stAll.json.mobileDevice).toMatchObject({ online: true, deviceId: "phone-x" });
      expect(stAll.json.pendingMobileActions).toHaveLength(1);
      expect(stAll.json.events.length).toBeGreaterThanOrEqual(1);

      // 3) POST /remote/command passes ownerQuotes, facts, and l1Draft intact without stripping or blocking
      const structuredCmd = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "192.168.1.9:4321", authorization: `Bearer ${token}` },
        socket: { remoteAddress: "192.168.1.88" },
        body: {
          channel: "mobile-companion",
          senderId: "owner-1",
          contextMode: "engineering",
          tier: "l1_web",
          escalateToMainBrain: true,
          taskId: "TASK-88",
          text: "请排查鉴权异常",
          ownerQuotes: ["登录态总在刷新后掉线"],
          facts: { endpoint: "/api/auth/session" },
          l1Draft: "端侧初步排查建议：检查 refresh cookie SameSite",
        },
      });
      expect(structuredCmd.status).toBe(200);
      expect(structuredCmd.json.ok).toBe(true);
      expect(structuredCmd.json.contractVersion).toBe(2);
      expect(sentToCoord).toHaveLength(1);
      expect(sentToCoord[0].text).toContain("【机主原话】");
      expect(sentToCoord[0].text).toContain("登录态总在刷新后掉线");
      expect(sentToCoord[0].text).toContain("【现场事实】");
      expect(sentToCoord[0].text).toContain("/api/auth/session");
      expect(sentToCoord[0].text).toContain("【端侧参考草稿】");
      expect(sentToCoord[0].text).toContain("检查 refresh cookie SameSite");

      // 4) Generic quick-worker dispatch (directWorker / tier=errand_no_qa / custom roleId)
      const errandCmd = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "192.168.1.9:4321", authorization: `Bearer ${token}` },
        socket: { remoteAddress: "192.168.1.88" },
        body: {
          channel: "mobile-companion",
          senderId: "owner-1",
          tier: "errand_no_qa",
          directWorker: true,
          text: "帮我查一下附近咖啡馆营业时间",
        },
      });
      expect(errandCmd.status).toBe(200);
      expect(errandCmd.json.ok).toBe(true);
      expect(errandCmd.json.contractVersion).toBe(2);
      expect(errandCmd.json.mode).toBe("errand");
      expect(dispatchedTickets[0]).toMatchObject({
        action: "quick",
        roleId: "worker.custom_runner",
        skipQa: true,
      });

      // 5) seed_adapter template: "companion" copies examples/parts/mobile-companion.mjs
      const seeded = (await kernel.handleTool(
        "wb_remote",
        { action: "seed_adapter", template: "companion", scope: "global" },
        { role: "coordinator" },
      )) as { ok: boolean; written: string[] };
      expect(seeded.ok).toBe(true);
      expect(seeded.written).toEqual([join(homeDir, "parts", "mobile-companion.mjs")]);
      expect(readFileSync(join(homeDir, "parts", "mobile-companion.mjs"), "utf8")).toContain("mobile-companion");

      // 6) Urgent quick tickets (急单：/⚡), draft to scratchpad (草稿：), and ?sinceSeq= filtering
      const draftedNotes: Array<Record<string, unknown>> = [];
      chassis.registerTool({
        name: "wb_plan",
        description: "Mock plan tool",
        roles: ["coordinator"],
        parameters: {},
        execute: async (args) => {
          const rec = { id: `D-${draftedNotes.length + 1}`, ...args };
          draftedNotes.push(rec);
          return rec;
        },
      });
      const urgentCmd = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "192.168.1.9:4321", authorization: `Bearer ${token}` },
        socket: { remoteAddress: "192.168.1.88" },
        body: { text: "急单：修好登录按钮" },
      });
      expect(urgentCmd.status).toBe(200);
      expect(urgentCmd.json.ok).toBe(true);
      expect(dispatchedTickets.at(-1)).toMatchObject({ action: "quick", goal: "修好登录按钮", urgent: true });

      const draftCmd = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "192.168.1.9:4321", authorization: `Bearer ${token}` },
        socket: { remoteAddress: "192.168.1.88" },
        body: { text: "草稿：给蓝图加语音输入" },
      });
      expect(draftCmd.status).toBe(200);
      expect(draftCmd.json.ok).toBe(true);
      expect(draftCmd.json.action).toBe("draft");
      expect(draftedNotes).toHaveLength(1);
      expect(draftedNotes[0]).toMatchObject({ action: "draft", text: "给蓝图加语音输入", topic: "mobile-idea" });

      const ev1 = chassis.timeline.append({ kind: "system", topic: "seq", actor: "test", summary: "first" });
      const ev2 = chassis.timeline.append({ kind: "system", topic: "seq", actor: "test", summary: "second" });
      const stDelta = await invokeRoute(
        [{
          suffix: "/remote/state",
          handler: (ctx) => routes.find((r) => r.suffix === "/remote/state")!.handler({
            ...ctx,
            url: new URL(`http://127.0.0.1:4321/api/workbench-v2/remote/state?sinceSeq=${ev1.seq}`),
          }),
        }],
        "/remote/state",
        { method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" } },
      );
      expect(stDelta.status).toBe(200);
      expect(stDelta.json.latestSeq).toBe(ev2.seq);
      expect(stDelta.json.events.map((e: { seq: number }) => e.seq)).toEqual([ev2.seq]);
    } finally {
      await kernel.dispose();
    }
  });

  it("exposes lanMobileUiUrl from active LAN Hub candidateUrls instead of 127.0.0.1, and empty when lanListening is false", async () => {
    const workspaceDir = makeTemp("wb-remote-lan-url-ws-");
    const homeDir = makeTemp("wb-remote-lan-url-home-");
    let lanListening = true;
    let candidateUrls = ["http://192.168.50.10:8955/api/workbench-v2/remote"];

    const kernel = await createKernel({
      workspaceDir,
      homeDir,
      parts: [remoteCommanderPart],
      config: {},
    });
    const chassis = kernel.getChassis();
    chassis.contributeState?.("mobileCompanion", () => ({
      lanPort: lanListening ? 8955 : 0,
      lanListening,
      candidateUrls,
    }));
    const routes = chassis.getRoutes?.() ?? [];
    try {
      const activeSt = await invokeRoute(routes, "/remote/state", {
        method: "GET",
        headers: {},
        socket: { remoteAddress: "127.0.0.1" },
      });
      expect(activeSt.status).toBe(200);
      expect(activeSt.json.mobileUiUrl).toBe("/api/workbench-v2/remote/ui");
      expect(activeSt.json.lanMobileUiUrl).toBe("http://192.168.50.10:8955/api/workbench-v2/remote/ui");
      expect(activeSt.json.lanMobileUiUrl).not.toContain("127.0.0.1");

      lanListening = false;
      candidateUrls = [];
      const downSt = await invokeRoute(routes, "/remote/state", {
        method: "GET",
        headers: {},
        socket: { remoteAddress: "127.0.0.1" },
      });
      expect(downSt.status).toBe(200);
      expect(downSt.json.lanMobileUiUrl).toBe("");
    } finally {
      await kernel.dispose();
    }
  });
});

describe("remote-commander · lazy companion mount, /remote/skill.md, /remote/mcp & orchestrator summary", () => {
  async function invokePrefixRoute(
    routes: Array<{ suffix: string; kind?: string; handler: (ctx: any) => unknown }>,
    pathname: string,
    req: Record<string, unknown>,
    query = "",
  ) {
    const fullPath = `/api/workbench-v2${pathname}`;
    const hit = routes.find((r) => r.kind !== "prefix" && r.suffix === pathname)
      ?? routes.find((r) => r.kind === "prefix" && (pathname === r.suffix || pathname.startsWith(`${r.suffix}/`)));
    if (!hit) throw new Error(`Route not found: ${pathname}`);
    const rec = makeRecorder();
    await hit.handler({ req, res: rec.res, url: new URL(`http://127.0.0.1:4321${fullPath}${query}`) });
    let json: any = null;
    try { json = rec.out.body ? JSON.parse(rec.out.body) : null; } catch { json = null; }
    return { status: rec.out.statusCode, headers: rec.out.headers, text: rec.out.body, json };
  }

  it("lazily seeds and hot-mounts mobile-companion on /remote/mobile/* after auth, respects disabled parts, and deduplicates concurrent mounts", async () => {
    const workspaceDir = makeTemp("wb-lazy-ws-");
    const homeDir = makeTemp("wb-lazy-home-");
    const kernel = await bootKernel({
      workspaceDir,
      homeDir,
      config: { autoConfigureMcp: false, disableLanServer: true, disableLanDiscovery: true, disableOutboundLoop: true },
    });
    const chassis = kernel.getChassis();
    const routes = () => chassis.getRoutes?.() ?? [];
    try {
      expect(chassis.getTools().some((t) => t.name === "wb_mobile")).toBe(false);

      // Auth gate runs BEFORE lazy mounting
      const unauth = await invokePrefixRoute(routes(), "/remote/mobile/discover", {
        method: "POST",
        headers: { host: "192.168.1.9:4321" },
        socket: { remoteAddress: "192.168.1.88" },
        body: {},
      });
      expect(unauth.status).toBe(401);
      expect(existsSync(join(homeDir, "parts", "mobile-companion.mjs"))).toBe(false);

      // Concurrent authenticated /remote/mobile/* calls mount once and delegate in the same request
      const [r1, r2] = await Promise.all([
        invokePrefixRoute(routes(), "/remote/mobile/discover", {
          method: "POST",
          headers: { host: "127.0.0.1:4321" },
          socket: { remoteAddress: "127.0.0.1" },
          body: {},
        }),
        invokePrefixRoute(routes(), "/remote/mobile/discover", {
          method: "POST",
          headers: { host: "127.0.0.1:4321" },
          socket: { remoteAddress: "127.0.0.1" },
          body: {},
        }),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(existsSync(join(homeDir, "parts", "mobile-companion.mjs"))).toBe(true);
      expect(chassis.getTools().some((t) => t.name === "wb_mobile")).toBe(true);

      // Disabled mobile-companion must not be re-enabled by lazy prefix
      const disabledWs = makeTemp("wb-lazy-dis-ws-");
      const disabledHome = makeTemp("wb-lazy-dis-home-");
      const disabledKernel = await bootKernel({
        workspaceDir: disabledWs,
        homeDir: disabledHome,
        disabledParts: ["mobile-companion"],
        config: { autoConfigureMcp: false, disableLanServer: true, disableLanDiscovery: true, disableOutboundLoop: true },
      });
      try {
        const dropin = (disabledKernel.getChassis() as unknown as Record<symbol, { list: () => Array<{ id: string; status: string }> }>)[
          Symbol.for("dsh-workbench-v2.dropin-parts")
        ];
        mkdirSync(join(disabledHome, "parts"), { recursive: true });
        writeFileSync(join(disabledHome, "parts", "mobile-companion.mjs"), "export default { id: 'mobile-companion', name: 'x', summary: 'x', mount() {} };", "utf8");
        await (dropin as unknown as { rescan: () => Promise<void> }).rescan();
        expect(dropin.list().find((p) => p.id === "mobile-companion")?.status).toBe("disabled");
        const blocked = await invokePrefixRoute(disabledKernel.getChassis().getRoutes?.() ?? [], "/remote/mobile/discover", {
          method: "POST",
          headers: { host: "127.0.0.1:4321" },
          socket: { remoteAddress: "127.0.0.1" },
          body: {},
        });
        expect(blocked.status).toBe(404);
        expect(blocked.json.error).toContain("disabled");
      } finally {
        await disabledKernel.dispose();
      }
    } finally {
      await kernel.dispose();
    }
  });

  it("serves GET /remote/skill.md, Streamable HTTP POST /remote/mcp, vendor-neutral guide, and orchestrator companionSummary", async () => {
    const workspaceDir = makeTemp("wb-mcp-ws-");
    const homeDir = makeTemp("wb-mcp-home-");
    const kernel = await bootKernel({
      workspaceDir,
      homeDir,
      config: { autoConfigureMcp: false },
    });
    const chassis = kernel.getChassis();
    const routes = () => chassis.getRoutes?.() ?? [];
    try {
      chassis.contributeState?.("mobileCompanion", () => ({
        lanListening: true,
        lanPort: 8952,
        candidateUrls: ["http://192.168.50.10:8952/api/workbench-v2/remote"],
        mobileDevice: {
          online: true,
          deviceId: "phone-1",
          manifest: {
            name: "Wireless Mobile Companion",
            summary: "UI snapshot and recipe runner",
            ops: ["bg_snapshot", "bg_tap"],
            savedRecipes: ["check_price"],
            recentApps: ["com.example.shop"],
            skillPath: "/companion/skill.md",
            mcpPath: "/companion/mcp",
          },
        },
      }));
      chassis.registerTool({
        name: "wb_mobile",
        description: "Mobile companion tool",
        roles: ["coordinator", "worker", "qa"],
        parameters: { op: { type: "string", description: "operation", required: true } },
        execute: async (args) => ({
          ok: true,
          op: args.op,
          images: [{ mimeType: "image/png", base64: "iVBORw0KGgo=" }],
        }),
      });

      const tokRes = await invokeRoute(routes(), "/remote/token", {
        method: "POST", headers: { host: "127.0.0.1:4321" }, socket: { remoteAddress: "127.0.0.1" }, body: { action: "reveal" },
      });
      const token = String(tokRes.json.token);

      // GET /remote/skill.md with ?token=
      const skillRes = await invokePrefixRoute(routes(), "/remote/skill.md", {
        method: "GET", headers: { host: "192.168.50.10:4321" }, socket: { remoteAddress: "192.168.50.99" },
      }, `?token=${token}`);
      expect(skillRes.status).toBe(200);
      expect(skillRes.headers["content-type"]).toContain("text/markdown");
      expect(skillRes.text).toContain("POST http://192.168.50.10:4321/api/workbench-v2/remote/mcp");
      expect(skillRes.text).toContain("Wireless Mobile Companion");
      expect(skillRes.text).toContain("check_price");
      expect(skillRes.text).toContain("com.example.shop");
      expect(skillRes.text).toContain("worker.errand");
      const vendorToken = new RegExp(`Shell${"Mind"}`, "i");
      expect(skillRes.text).not.toMatch(vendorToken);

      // GET /remote/mcp -> 405 Allow: POST, OPTIONS
      const mcpGet = await invokePrefixRoute(routes(), "/remote/mcp", {
        method: "GET", headers: { host: "127.0.0.1:4321" }, socket: { remoteAddress: "127.0.0.1" },
      });
      expect(mcpGet.status).toBe(405);
      expect(mcpGet.headers.allow).toBe("POST, OPTIONS");

      // notifications/initialized -> 202 empty
      const notif = await invokePrefixRoute(routes(), "/remote/mcp", {
        method: "POST", headers: { host: "127.0.0.1:4321" }, socket: { remoteAddress: "127.0.0.1" },
        body: { jsonrpc: "2.0", method: "notifications/initialized" },
      });
      expect(notif.status).toBe(202);
      expect(notif.text).toBe("");

      // tools/list?role=qa.blackbox excludes wb_ticket and includes wb_mobile
      const qaList = await invokePrefixRoute(routes(), "/remote/mcp", {
        method: "POST", headers: { host: "192.168.50.10:4321", authorization: `Bearer ${token}` }, socket: { remoteAddress: "192.168.50.99" },
        body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
      }, "?role=qa.blackbox");
      expect(qaList.status).toBe(200);
      const qaToolNames = qaList.json.result.tools.map((t: { name: string }) => t.name);
      expect(qaToolNames).toContain("wb_review");
      expect(qaToolNames).toContain("wb_mobile");
      expect(qaToolNames).not.toContain("wb_ticket");

      // tools/call converts images to MCP image content blocks
      const callRes = await invokePrefixRoute(routes(), "/remote/mcp", {
        method: "POST", headers: { host: "127.0.0.1:4321" }, socket: { remoteAddress: "127.0.0.1" },
        body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wb_mobile", arguments: { op: "bg_snapshot" } } },
      });
      expect(callRes.status).toBe(200);
      expect(callRes.json.result.content[0].type).toBe("text");
      expect(callRes.json.result.content[0].text).toContain("imagesMeta");
      expect(callRes.json.result.content[1]).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });

      // Guide is vendor-neutral and surfaces companion manifest; orchestrator status surfaces companionSummary
      const guideRes = (await kernel.handleTool("wb_remote", { action: "guide" }, { role: "coordinator" })) as {
        markdown: string;
        companionSummary?: Record<string, unknown>;
      };
      expect(guideRes.markdown).not.toMatch(new RegExp(`Shell${"Mind"}`, "i"));
      expect(guideRes.companionSummary).toMatchObject({ lanListening: true, lanPort: 8952, online: true });

      const orchStatus = (await kernel.handleTool("wb_orchestrator", { action: "status" }, { role: "coordinator" })) as {
        companionSummary?: Record<string, unknown>;
        mobileDevice?: { manifest?: Record<string, unknown> };
      };
      expect(orchStatus.companionSummary).toMatchObject({ lanListening: true, lanPort: 8952, online: true });
      expect(orchStatus.mobileDevice?.manifest).toMatchObject({ name: "Wireless Mobile Companion" });
    } finally {
      await kernel.dispose();
    }
  });
});

describe("remote-commander · isolated life session, verb priority & reply tracker", () => {
  it("routes contextMode:life to isolated mobile-life-workspace without touching coordinator, prioritizes verbs, and delivers inline + pull + push replies", async () => {
    const workspaceDir = makeTemp("wb-life-ws-");
    const homeDir = makeTemp("wb-life-home-");
    mkdirSync(join(workspaceDir, ".workbench"), { recursive: true });
    writeFileSync(join(workspaceDir, ".workbench", "sessions.json"), JSON.stringify({ hostSessionId: "coord-eng-1" }), "utf8");

    const spawned: Array<{ roleId: string; title: string; cwd: string }> = [];
    const sent: Array<{ sid: string; content: string }> = [];
    const aliveSessions = new Set<string>();
    const waitMode = new Map<string, "fast" | "slow" | "input">();
    let seqCounter = 10;

    const kernel = await createKernel({
      workspaceDir,
      homeDir,
      parts: [remoteCommanderPart],
      config: {
        sessionRuntime: {
          id: "mock-dsh",
          name: "Mock DSH",
          isAvailable: () => true,
          spawn: async (opts: { roleId: string; title: string; cwd: string }) => {
            const sid = `life-${spawned.length + 1}`;
            spawned.push(opts);
            aliveSessions.add(sid);
            return { sessionId: sid, driverId: "mock-dsh", roleId: opts.roleId };
          },
          send: async (sid: string, content: string) => {
            sent.push({ sid, content });
            return { accepted: true };
          },
          getState: async (sid: string) => {
            if (!aliveSessions.has(sid)) return null;
            return { cursor: seqCounter, active: true, running: false, queue: [], pendingInput: null };
          },
          waitForReply: async (sid: string, opts?: { afterSeq?: number }) => {
            const mode = waitMode.get(sid) ?? "fast";
            if (mode === "slow") {
              await new Promise((r) => setTimeout(r, 80));
              seqCounter += 2;
              return {
                reason: "idle",
                cursor: seqCounter,
                reply: "异步深度回答：**已完成总结**",
                model: "deepseek-reasoner",
                provider: "deepseek",
                pendingInput: null,
              };
            }
            if (mode === "input") {
              seqCounter += 1;
              return { reason: "input-required", cursor: seqCounter, reply: "", pendingInput: { tool: "write" } };
            }
            seqCounter += 2;
            return {
              reason: "idle",
              cursor: (opts?.afterSeq ?? 0) + 2,
              reply: "明天北京晴，12~22°C。",
              model: "deepseek-chat",
              provider: "deepseek",
              pendingInput: null,
            };
          },
          stop: async () => {},
        },
      },
    });
    const chassis = kernel.getChassis();
    const routes = chassis.getRoutes?.() ?? [];
    const emittedReplies: Array<Record<string, unknown>> = [];
    chassis.on("remote.reply", (rec) => {
      emittedReplies.push(rec as Record<string, unknown>);
    });

    try {
      // 1. Explicit workbench verb wins even when tier !== "auto" and channel === "shellmind"
      const verbRes = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { channel: "shellmind", contextMode: "life", tier: "l1_web", text: "进度" },
      });
      expect(verbRes.status).toBe(200);
      expect(verbRes.json.mode).toBe("local");
      expect(verbRes.json.action).toBe("status");
      expect(spawned).toHaveLength(0);

      // 2. contextMode: "life" spawns isolated session in mobile-life-workspace (NO .workbench/) and returns inline reply
      const lifeFast = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: {
          channel: "shellmind",
          contextMode: "life",
          requestId: "req-fast-1",
          mobileSessionId: "mob-chat-1",
          mobileSessionTitle: "周末出行规划",
          text: "明天北京天气如何",
        },
      });
      expect(lifeFast.status).toBe(200);
      expect(lifeFast.json).toMatchObject({
        ok: true,
        mode: "life",
        pending: false,
        requestId: "req-fast-1",
        sessionId: "life-1",
        sessionScope: "life",
        reply: "明天北京晴，12~22°C。",
        model: "deepseek-chat",
      });
      expect(spawned).toHaveLength(1);
      expect(spawned[0].roleId).toBe("");
      expect(spawned[0].title).toBe("📱 ShellMind 随身大脑");
      expect(spawned[0].cwd).toBe(join(homeDir, "mobile-life-workspace"));
      expect(existsSync(join(homeDir, "mobile-life-workspace", ".workbench"))).toBe(false);
      // Clean prompt without "[来自手机远程消息]" noise, never touched coordinator "coord-eng-1"
      expect(sent).toHaveLength(1);
      expect(sent[0].sid).toBe("life-1");
      expect(sent[0].content).toContain("[ShellMind 随身主脑]");
      expect(sent[0].content).toContain("明天北京天气如何");
      expect(sent[0].content).not.toContain("[来自手机远程消息]");

      // 3. Cached life session reused when alive; slow turn returns pending:true then emits remote.reply + pullable via GET /remote/replies
      waitMode.set("life-1", "slow");
      const lifeSlow = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: {
          channel: "shellmind",
          mobileSessionId: "mob-chat-1",
          requestId: "req-slow-2",
          waitMs: 15,
          text: "帮我深度分析下周末路线",
        },
      });
      expect(spawned).toHaveLength(1); // reused life-1
      expect(lifeSlow.status).toBe(200);
      expect(lifeSlow.json).toMatchObject({
        ok: true,
        pending: true,
        requestId: "req-slow-2",
        sessionId: "life-1",
        sessionScope: "life",
      });
      expect(lifeSlow.json.reply).toContain("深度思考");

      await new Promise((r) => setTimeout(r, 120));
      expect(emittedReplies.some((r) => r.requestId === "req-slow-2" && r.status === "done")).toBe(true);

      const repliesHandler = routes.find((r) => r.suffix === "/remote/replies")!;
      const pullRec = makeRecorder();
      await repliesHandler.handler({
        req: { method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" } },
        res: pullRec.res,
        url: new URL("http://127.0.0.1:4321/api/workbench-v2/remote/replies?requestId=req-slow-2"),
      });
      const pullJson = JSON.parse(pullRec.out.body);
      expect(pullRec.out.statusCode).toBe(200);
      expect(pullJson).toMatchObject({
        ok: true,
        status: "done",
        item: {
          requestId: "req-slow-2",
          mobileSessionId: "mob-chat-1",
          dshSessionId: "life-1",
          sessionScope: "life",
          reply: "异步深度回答：**已完成总结**",
          model: "deepseek-reasoner",
        },
      });

      const listRec = makeRecorder();
      await repliesHandler.handler({
        req: { method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" } },
        res: listRec.res,
        url: new URL("http://127.0.0.1:4321/api/workbench-v2/remote/replies?mobileSessionId=mob-chat-1"),
      });
      const listJson = JSON.parse(listRec.out.body);
      expect(listJson.ok).toBe(true);
      expect(listJson.items.map((x: { requestId: string }) => x.requestId)).toEqual(["req-fast-1", "req-slow-2"]);

      // 4. Stale life session respawns cleanly when getState returns null; input-required emits pause message
      aliveSessions.delete("life-1");
      waitMode.set("life-2", "input");
      const respawned = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: {
          channel: "shellmind",
          mobileSessionId: "mob-chat-1",
          requestId: "req-input-3",
          text: "需要确认的操作",
        },
      });
      expect(spawned).toHaveLength(2);
      expect(respawned.json.sessionId).toBe("life-2");
      expect(respawned.json.reply).toContain("等待你的确认");
      expect(emittedReplies.some((r) => r.requestId === "req-input-3" && r.status === "input_required")).toBe(true);
    } finally {
      await kernel.dispose();
    }
  });

  it("retries once when waitForReply returns idle with empty reply and getState shows newer cursor", async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), "wb-remote-race-ws-"));
    const homeDir = mkdtempSync(join(tmpdir(), "wb-remote-race-home-"));
    tempDirs.push(workspaceDir, homeDir);
    let waitCall = 0;
    const kernel = await createKernel({
      workspaceDir,
      homeDir,
      parts: [remoteCommanderPart],
      config: {
        sessionRuntime: {
          id: "mock-dsh",
          name: "Mock DSH",
          isAvailable: () => true,
          spawn: async () => ({ sessionId: "life-race-1", driverId: "mock-dsh", roleId: "" }),
          send: async () => ({ accepted: true }),
          getState: async () => ({
            cursor: waitCall === 0 ? 4 : 18,
            active: true,
            running: false,
            queue: [],
            pendingInput: null,
          }),
          waitForReply: async (_sid: string, opts?: { afterSeq?: number }) => {
            waitCall += 1;
            if (waitCall === 1) {
              return { reason: "idle", cursor: 14, reply: "", pendingInput: null };
            }
            return {
              reason: "idle",
              cursor: 18,
              reply: "浙江省",
              model: "gemini-4-neon-xhigh",
              provider: "external-agy",
              pendingInput: null,
              afterSeqSeen: opts?.afterSeq,
            };
          },
          stop: async () => {},
        },
      },
    });
    const routes = kernel.getChassis().getRoutes?.() ?? [];
    try {
      const res = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: {
          channel: "shellmind",
          contextMode: "life",
          requestId: "req-race-1",
          mobileSessionId: "mob-race-1",
          text: "杭州千岛湖在哪个省？",
        },
      });
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({
        ok: true,
        pending: false,
        requestId: "req-race-1",
        sessionId: "life-race-1",
        sessionScope: "life",
        reply: "浙江省",
      });
      expect(waitCall).toBe(2);
    } finally {
      await kernel.dispose();
    }
  });

  it("migrates legacy lifeSessions into default, keeps single session across mobileSessionId switches with topic prefix, ignores transient getState errors, strips draft boilerplate, and handles /remote/approve + /remote/life-session/cleanup", async () => {
    const workspaceDir = makeTemp("wb-single-ws-");
    const homeDir = makeTemp("wb-single-home-");
    const dshRoot = makeTemp("wb-single-dsh-");
    const lifeProjDir = join(dshRoot, "sessions", `--${homeDir.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")}-mobile-life-workspace--`);
    const keepSid = "session-23a627cb-6fad-4d2b-9c27-78d54fa9368f";
    const orphans = ["session-98816b82-abef-4993-a4db-abbf2d9eaf44", "session-cbba910a-6266-4a03-9103-d5d8b52a17af", "session-3631d898-17bc-4cf0-96f5-f646ba287cb5"];
    for (const sid of [keepSid, ...orphans]) {
      mkdirSync(join(lifeProjDir, sid), { recursive: true });
      writeFileSync(join(lifeProjDir, sid, "session.v4.jsonl.zstd"), "stub", "utf8");
    }
    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({
        version: 1,
        enabled: true,
        token: "tok-single-1",
        lifeSessions: { s_1796978216890_1: keepSid },
      }),
      "utf8",
    );

    const sent: Array<{ sid: string; content: string }> = [];
    const renamed: Array<{ sid: string; title: string }> = [];
    const deleted: string[] = [];
    let spawnCount = 0;
    let stateMode: "ok" | "transient" = "transient";
    let waitMode: "ok" | "tool-error" = "ok";

    const kernel = await createKernel({
      workspaceDir,
      homeDir,
      parts: [remoteCommanderPart],
      config: {
        sessionRuntime: {
          id: "mock-dsh",
          name: "Mock DSH",
          isAvailable: () => true,
          spawn: async () => {
            spawnCount += 1;
            return { sessionId: `unexpected-${spawnCount}`, driverId: "mock-dsh", roleId: "" };
          },
          send: async (sid: string, content: string) => {
            sent.push({ sid, content });
            return { accepted: true };
          },
          getState: async () => {
            if (stateMode === "transient") {
              return { cursor: -1, active: true, running: false, transientError: true };
            }
            return { cursor: 10, active: true, running: false, queue: [], pendingInput: null };
          },
          waitForReply: async () => {
            if (waitMode === "tool-error") {
              return {
                reason: "idle",
                cursor: 14,
                reply: "让我先帮你看下手机…",
                lastToolError: "wb_mobile: 手机后台伴侣当前未连上电脑",
                stepSummaries: ["call:wb_mobile", "error:wb_mobile:phone_offline"],
                pendingInput: null,
              };
            }
            return { reason: "idle", cursor: 12, reply: "好的，已处理。", model: "deepseek-chat", provider: "deepseek", pendingInput: null };
          },
          renameSession: async (sid: string, title: string) => {
            renamed.push({ sid, title });
            return { ok: true, title };
          },
          deleteSession: async (sid: string) => {
            deleted.push(sid);
            return { ok: true, removedDirs: 1 };
          },
          stop: async () => {},
        },
      },
    });
    const routes = kernel.getChassis().getRoutes?.() ?? [];
    try {
      // 1. Transient getState error MUST NOT respawn; keeps migrated keepSid
      const r1 = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: {
          channel: "shellmind",
          mobileSessionId: "chat-A",
          requestId: "req-mig-1",
          text: "第一题",
          l1Draft: "[前序参考草稿（供主脑审视甄别）]\n⚠️ 端侧处理超时\n实际补充事实：杭州出发",
        },
      });
      expect(r1.json.sessionId).toBe(keepSid);
      expect(spawnCount).toBe(0);
      expect(sent[0].content).not.toContain("[前序参考草稿（供主脑审视甄别）]");
      expect(sent[0].content).not.toContain("端侧处理超时");
      expect(sent[0].content).toContain("实际补充事实：杭州出发");

      // 2. Switching mobileSessionId reuses SAME keepSid and prepends topic-switch notice; skipMobileTools skips wb_mobile instruction
      stateMode = "ok";
      const r2 = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: {
          channel: "shellmind",
          mobileSessionId: "chat-B",
          requestId: "req-mig-2",
          skipMobileTools: true,
          text: "换个新话题",
        },
      });
      expect(r2.json.sessionId).toBe(keepSid);
      expect(spawnCount).toBe(0);
      expect(sent[1].content).toContain("[📱 手机切换了新对话，请独立回答以下新问题，无需延续上方旧话题]");
      expect(sent[1].content).toContain("不要再调用 wb_mobile");

      // 3. Unanswered lastToolError classifies into structured failureKind instead of emitting pre-error filler text as "done"
      waitMode = "tool-error";
      const rErr = await invokeRoute(routes, "/remote/command", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { channel: "shellmind", mobileSessionId: "chat-B", requestId: "req-err-3", text: "打开淘宝搜耳机" },
      });
      expect(rErr.json).toMatchObject({
        ok: false,
        failureKind: "phone_offline",
        stepReached: "error:wb_mobile:phone_offline",
      });
      expect(rErr.json.humanReason).toContain("未连上电脑");

      // 4. POST /remote/approve resolves approval cleanly
      const aprRes = await invokeRoute(routes, "/remote/approve", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { approvalId: "apr-demo-1", decision: "approved" },
      });
      expect(aprRes.status).toBe(200);
      expect(aprRes.json).toMatchObject({ ok: true, approvalId: "apr-demo-1", decision: "approved" });

      // 5. POST /remote/life-session/cleanup deletes the 3 orphan sessions and renames keepSid
      const cleanRes = await invokeRoute(routes, "/remote/life-session/cleanup", {
        method: "POST",
        headers: { host: "127.0.0.1:4321" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { dshRoot },
      });
      expect(cleanRes.status).toBe(200);
      expect(cleanRes.json.keepSessionId).toBe(keepSid);
      expect(cleanRes.json.renamed).toBe(true);
      expect(cleanRes.json.deletedSessionIds.sort()).toEqual([...orphans].sort());
      expect(cleanRes.json.remainingSessionIds).toEqual([keepSid]);
      expect(renamed).toEqual([{ sid: keepSid, title: "📱 ShellMind 随身大脑" }]);
      expect(deleted.sort()).toEqual([...orphans].sort());
    } finally {
      await kernel.dispose();
    }
  });
});
