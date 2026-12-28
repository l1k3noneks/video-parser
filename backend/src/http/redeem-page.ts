/**
 * Self-contained member redeem page (GET /redeem). Backup path: buyers
 * normally just copy the code and run the shortcut, which redeems via
 * /api/parse. Black-red theme with a simplified honeycomb sweep background,
 * matching the admin space. No external assets.
 */
export const REDEEM_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DXI解析 会员兑换</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh; background: #0a0505; color: #f5e9e9;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    display: flex; align-items: center; justify-content: center; padding: 20px;
    overflow-x: hidden; position: relative;
  }
  /* Simplified red honeycomb: two offset radial dot grids + a sweeping glow. */
  .bg { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
  .bg::before, .bg::after {
    content: ""; position: absolute; inset: -60px;
    background-image:
      radial-gradient(circle at 50% 50%, transparent 26px, rgba(220,38,38,.16) 27px, transparent 29px);
    background-size: 62px 54px;
  }
  .bg::after { background-position: 31px 27px; opacity: .7; }
  .sweep {
    position: absolute; inset: -40%;
    background: linear-gradient(115deg, transparent 42%, rgba(248,113,113,.14) 50%, transparent 58%);
    animation: sweep 7s linear infinite;
  }
  @keyframes sweep { from { transform: translateX(-45%);} to { transform: translateX(45%);} }
  @media (prefers-reduced-motion: reduce) { .sweep { animation: none; } }
  .card {
    position: relative; width: 100%; max-width: 400px;
    background: rgba(22,10,10,.94); border: 1px solid rgba(220,38,38,.45);
    border-radius: 18px; padding: 28px 24px;
    box-shadow: 0 0 40px rgba(220,38,38,.18);
  }
  h1 { font-size: 22px; text-align: center; letter-spacing: 1px; }
  h1 .dxi { color: #f87171; }
  .sub { text-align: center; color: #c9a3a3; font-size: 13px; margin: 8px 0 22px; line-height: 1.6; }
  label { display: block; font-size: 13px; color: #e7c8c8; margin: 14px 0 6px; }
  input {
    width: 100%; padding: 12px 14px; font-size: 16px; color: #fff;
    background: #1d0d0d; border: 1px solid rgba(220,38,38,.4); border-radius: 10px;
    outline: none; text-transform: uppercase;
  }
  input:focus { border-color: #ef4444; box-shadow: 0 0 0 3px rgba(239,68,68,.2); }
  button {
    width: 100%; margin-top: 22px; padding: 13px; font-size: 16px; font-weight: 600;
    color: #fff; background: linear-gradient(135deg, #dc2626, #991b1b);
    border: none; border-radius: 10px; cursor: pointer;
  }
  button:disabled { opacity: .55; cursor: default; }
  .msg { margin-top: 16px; padding: 12px 14px; border-radius: 10px; font-size: 14px; line-height: 1.6; display: none; }
  .msg.ok { display: block; background: rgba(220,38,38,.14); border: 1px solid rgba(248,113,113,.6); color: #fecaca; }
  .msg.err { display: block; background: rgba(0,0,0,.35); border: 1px solid rgba(220,38,38,.35); color: #fca5a5; }
  .foot { margin-top: 20px; font-size: 12px; color: #a97f7f; line-height: 1.7; text-align: center; }
</style>
</head>
<body>
<div class="bg"><div class="sweep"></div></div>
<main class="card">
  <h1><span class="dxi">DXI解析</span> 会员兑换</h1>
  <p class="sub">复制兑换码后直接运行一遍快捷指令也能兑换；<br>这里是备用兑换入口。</p>
  <label for="uid">你的编号</label>
  <input id="uid" placeholder="8 位编号，如 K7QX2M9P" autocomplete="off" autocapitalize="characters">
  <label for="code">兑换码</label>
  <input id="code" placeholder="DXI-XXXX-XXXX-XXXX" autocomplete="off" autocapitalize="characters">
  <button id="btn" type="button">立即兑换</button>
  <div id="msg" class="msg"></div>
  <p class="foot">编号在快捷指令「次数已用完」弹窗里查看（你的编号：XXXXXXXX）。<br>兑换遇到问题联系作者 QQ442309942。</p>
</main>
<script>
  var btn = document.getElementById('btn');
  var msg = document.getElementById('msg');
  function show(ok, text) {
    msg.className = 'msg ' + (ok ? 'ok' : 'err');
    msg.textContent = text;
  }
  btn.addEventListener('click', function () {
    var id = document.getElementById('uid').value.trim();
    var code = document.getElementById('code').value.trim();
    if (!id) { show(false, '请输入你的编号'); return; }
    if (!code) { show(false, '请输入兑换码'); return; }
    btn.disabled = true;
    btn.textContent = '兑换中…';
    fetch('/api/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id, code: code })
    }).then(function (res) { return res.json(); }).then(function (data) {
      if (data.success) {
        var date = new Date(data.data.expiresAt);
        var text = date.getFullYear() + '-' +
          String(date.getMonth() + 1).padStart(2, '0') + '-' +
          String(date.getDate()).padStart(2, '0');
        show(true, '兑换成功！已延长 ' + data.data.days + ' 天，会员到期：' + text + '。现在运行快捷指令即可不限次数解析。');
      } else {
        show(false, (data.error && data.error.message) || '兑换失败，请稍后重试');
      }
    }).catch(function () {
      show(false, '网络异常，请稍后重试');
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = '立即兑换';
    });
  });
</script>
</body>
</html>`
