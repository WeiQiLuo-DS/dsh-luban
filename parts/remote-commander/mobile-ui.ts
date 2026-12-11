/** Self-contained novice-friendly mobile web remote UI (/api/workbench-v2/remote/ui). */

export function renderMobileRemoteHtml(apiPrefix = "/api/workbench-v2"): string {
  const safePrefix = apiPrefix.replace(/["'<>\\]/g, "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
<title>DSH 外骨骼工作台 · 手机遥控</title>
<style>
  :root {
    --bg: #f5f6f8; --card: #ffffff; --text: #1f2329; --muted: #646a73;
    --border: rgba(0,0,0,.1); --primary: #3370ff; --ok: #16a34a; --warn: #d97706;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111318; --card: #1b1e26; --text: #f2f3f5; --muted: #a3a8b3;
      --border: rgba(255,255,255,.12); --primary: #5b8cff;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); padding: 14px; }
  .wrap { max-width: 560px; margin: 0 auto; display: grid; gap: 12px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 14px; display: grid; gap: 10px; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  h1 { font-size: 17px; margin: 0; }
  h2 { font-size: 15px; margin: 0; }
  .muted { color: var(--muted); font-size: 13px; line-height: 1.5; margin: 0; }
  .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
  .stat { border: 1px solid var(--border); border-radius: 10px; padding: 8px 6px; text-align: center; }
  .stat b { display: block; font-size: 18px; }
  .stat span { font-size: 12px; color: var(--muted); }
  .row { display: flex; gap: 8px; flex-wrap: wrap; }
  button { font-size: 14px; font-weight: 600; border-radius: 10px; border: 1px solid var(--border); background: var(--card); color: var(--text); padding: 10px 14px; cursor: pointer; }
  button.primary { background: var(--primary); color: #fff; border-color: transparent; }
  button.warn { color: var(--warn); }
  button:disabled { opacity: .5; }
  input, textarea { width: 100%; font-size: 15px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font-family: inherit; }
  .qbox { border: 1px solid var(--border); border-radius: 10px; padding: 10px; display: grid; gap: 8px; }
  .msg { padding: 10px 12px; border-radius: 10px; background: rgba(51,112,255,.1); font-size: 13px; white-space: pre-wrap; line-height: 1.5; }
  .hidden { display: none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <h1>📱 DSH 外骨骼 · 手机遥控</h1>
    <button id="refreshBtn" type="button">🔄 刷新</button>
  </div>

  <div id="authCard" class="card hidden">
    <h2>需要输入访问密钥</h2>
    <p class="muted">请到电脑端右下角「🦾 外骨骼 → 📱 手机遥控」复制访问密钥，或直接扫面板上的二维码打开。</p>
    <input id="tokenInput" type="password" placeholder="粘贴外骨骼工作台访问密钥…" />
    <button id="unlockBtn" type="button" class="primary">解锁并连接</button>
  </div>

  <div id="mainArea" class="wrap hidden">
    <div class="card">
      <div class="head">
        <h2 id="wsTitle">当前工作区</h2>
        <span id="runTag" class="muted"></span>
      </div>
      <div class="stats">
        <div class="stat"><b id="cProg">0</b><span>干活中</span></div>
        <div class="stat"><b id="cRev">0</b><span>等验收</span></div>
        <div class="stat"><b id="cBack">0</b><span>排队中</span></div>
        <div class="stat"><b id="cDone">0</b><span>已完成</span></div>
      </div>
      <div class="row">
        <button id="pauseBtn" type="button"></button>
        <button id="restartBtn" type="button">⚡ 安全重启</button>
      </div>
    </div>

    <div class="card">
      <h2>🔔 需要你拍板</h2>
      <div id="questionsList"></div>
    </div>

    <div class="card">
      <h2>💬 跟 AI 许愿或记待办</h2>
      <textarea id="wishInput" rows="2" placeholder="直接打字：比如「把确认按钮改成绿色」…"></textarea>
      <div class="row">
        <button id="sendWishBtn" type="button" class="primary">直接告诉总控 AI</button>
        <button id="sendTicketBtn" type="button">📝 记成待办任务</button>
      </div>
      <div id="replyBox" class="msg hidden"></div>
    </div>
  </div>
</div>

<script>
(function () {
  var API = "${safePrefix}";
  var KEY = "dsh.wb.remote.token";
  function $(id) { return document.getElementById(id); }
  function getToken() { try { return localStorage.getItem(KEY) || ""; } catch (e) { return ""; } }
  function setToken(v) { try { if (v) localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch (e) {} }
  function headers(isPost) {
    var h = { "x-workbench-remote": "1" };
    if (isPost) h["content-type"] = "application/json";
    var t = getToken();
    if (t) h["authorization"] = "Bearer " + t;
    return h;
  }
  function showReply(text) {
    var box = $("replyBox");
    box.textContent = text || "";
    box.className = text ? "msg" : "msg hidden";
  }
  function clearNode(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  function sendCmd(text, keyPrefix, exactKey) {
    var idem = exactKey || (keyPrefix ? keyPrefix + "-" + Date.now() : undefined);
    return fetch(API + "/remote/command", {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify({
        channel: "mobile-web",
        senderId: "mobile-ui",
        text: text,
        idempotencyKey: idem
      })
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        var ok = !!(r && r.ok && (!d || d.ok !== false));
        showReply((d && (d.reply || d.error)) || (ok ? "已完成" : ("请求失败 HTTP " + (r ? r.status : "?"))));
        loadState();
        return { ok: ok, data: d };
      });
    }).catch(function (err) {
      showReply("⚠️ 发送失败，请检查网络后重试（输入内容已保留）：" + String((err && err.message) || err));
      return { ok: false, error: err };
    });
  }
  function renderQuestions(qs) {
    var host = $("questionsList");
    clearNode(host);
    if (!qs || !qs.length) {
      var p = document.createElement("p");
      p.className = "muted";
      p.textContent = "✅ 目前没有卡住需要你拍板的问题。";
      host.appendChild(p);
      return;
    }
    qs.forEach(function (q, idx) {
      var box = document.createElement("div");
      box.className = "qbox";
      var title = document.createElement("div");
      title.textContent = (idx + 1) + ". " + q.question;
      box.appendChild(title);
      if (q.options && q.options.length) {
        var row = document.createElement("div");
        row.className = "row";
        q.options.forEach(function (opt, oi) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = (oi + 1) + ". " + opt;
          btn.onclick = function () { sendCmd("/reply " + q.questionId + " " + opt, "q-" + q.questionId); };
          row.appendChild(btn);
        });
        box.appendChild(row);
      } else {
        var row2 = document.createElement("div");
        row2.className = "row";
        var inp = document.createElement("input");
        inp.placeholder = "输入你的决定…";
        var okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.className = "primary";
        okBtn.textContent = "确定";
        okBtn.onclick = function () {
          if (!inp.value.trim()) return;
          sendCmd("/reply " + q.questionId + " " + inp.value.trim(), "q-" + q.questionId);
        };
        row2.appendChild(inp);
        row2.appendChild(okBtn);
        box.appendChild(row2);
      }
      host.appendChild(box);
    });
  }
  function loadState() {
    return fetch(API + "/remote/state", { headers: headers(false) }).then(function (r) {
      if (r.status === 401 || r.status === 403) {
        $("authCard").className = "card";
        $("mainArea").className = "wrap hidden";
        return null;
      }
      return r.json().then(function (d) {
        $("authCard").className = "card hidden";
        $("mainArea").className = "wrap";
        var b = (d && d.board) || {};
        $("wsTitle").textContent = b.workspaceName || "DSH 外骨骼工作台";
        $("runTag").textContent = b.paused ? "⏸ 自动派单已暂停" : "▶ 自动运行中";
        $("cProg").textContent = String(b.inProgress || 0);
        $("cRev").textContent = String(b.inReview || 0);
        $("cBack").textContent = String(b.backlog || 0);
        $("cDone").textContent = String(b.done || 0);
        var pbtn = $("pauseBtn");
        pbtn.textContent = b.paused ? "▶ 恢复派单" : "⏸ 暂停派单";
        pbtn.onclick = function () { sendCmd(b.paused ? "继续" : "暂停"); };
        renderQuestions(b.questions || []);
      });
    }).catch(function (e) { showReply("连接失败：" + String(e)); });
  }
  $("refreshBtn").onclick = loadState;
  $("unlockBtn").onclick = function () {
    setToken($("tokenInput").value.trim());
    loadState();
  };
  $("restartBtn").onclick = function () { sendCmd("重启"); };
  var draftKey = "", draftKeyText = "", draftSending = false;
  function sendDraft(prefix, cmdPrefix) {
    var inp = $("wishInput");
    var t = inp.value.trim();
    if (!t || draftSending) return;
    if (draftKeyText !== prefix + ":" + t) { draftKeyText = prefix + ":" + t; draftKey = prefix + "-" + Date.now(); }
    draftSending = true;
    $("sendWishBtn").disabled = true;
    $("sendTicketBtn").disabled = true;
    sendCmd(cmdPrefix + t, prefix, draftKey).then(function (res) {
      draftSending = false;
      $("sendWishBtn").disabled = false;
      $("sendTicketBtn").disabled = false;
      if (res && res.ok) { inp.value = ""; draftKey = ""; draftKeyText = ""; }
    });
  }
  $("sendWishBtn").onclick = function () { sendDraft("wish", ""); };
  $("sendTicketBtn").onclick = function () { sendDraft("ticket", "新建："); };
  loadState();
})();
</script>
</body>
</html>`;
}
