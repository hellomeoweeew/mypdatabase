/* ================= Mô-đun ẩn =================
   Mở: hộp "Tài khoản" đang mở + giữ cùng lúc Q W 0 9.
   Dữ liệu mã hoá AES-256-GCM ngay trên trình duyệt bằng khoá sinh từ mã bảo mật (PBKDF2-SHA256).
   Máy chủ chỉ giữ chuỗi đã mã hoá; mã bảo mật không bao giờ rời khỏi trình duyệt.
================================================ */
'use strict';
(function () {
  const ITER = 310000;                 // số vòng PBKDF2
  const LOCK_MS = 3 * 60 * 1000;       // tự khoá sau 3 phút không thao tác
  const enc = new TextEncoder(), dec = new TextDecoder();
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));
  const uid = () => b64(rnd(9)).replace(/[+/=]/g, '');

  /* ---------- Mã hoá ---------- */
  async function deriveKey(pass, salt, iter) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pass.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, base,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function seal(key, obj) {
    const iv = rnd(12);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
    return { iv: b64(iv), data: b64(ct) };
  }
  async function open(key, iv, data) {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(data));
    return JSON.parse(dec.decode(pt));
  }

  /* ---------- TOTP (RFC 6238, như Google Authenticator) ---------- */
  function base32(s) {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const clean = String(s || '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
    if (!clean || /[^A-Z2-7]/.test(clean)) throw new Error('BAD_SECRET');
    let bits = 0, val = 0; const out = [];
    for (const ch of clean) { val = (val << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
    return new Uint8Array(out);
  }
  async function totp(secret, { digits = 6, period = 30, algo = 'SHA-1', now = Date.now() } = {}) {
    const counter = Math.floor(now / 1000 / period);
    const msg = new Uint8Array(8);
    let c = counter;
    for (let i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
    const key = await crypto.subtle.importKey('raw', base32(secret), { name: 'HMAC', hash: algo }, false, ['sign']);
    const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
    const o = h[h.length - 1] & 15;
    const bin = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
    return String(bin % 10 ** digits).padStart(digits, '0');
  }
  // Đọc link otpauth://totp/Nhãn?secret=...&issuer=...
  function parseOtpauth(uri) {
    const u = new URL(uri.trim());
    if (u.protocol !== 'otpauth:' || u.host !== 'totp') throw new Error('BAD_URI');
    const label = decodeURIComponent(u.pathname.replace(/^\//, ''));
    const p = u.searchParams;
    const algo = (p.get('algorithm') || 'SHA1').toUpperCase().replace('SHA', 'SHA-');
    return {
      name: (p.get('issuer') ? p.get('issuer') + (label.includes(':') ? ' · ' + label.split(':').pop() : label ? ' · ' + label : '') : label) || 'Tài khoản',
      secret: (p.get('secret') || '').toUpperCase(),
      digits: +(p.get('digits') || 6), period: +(p.get('period') || 30),
      algo: ['SHA-1', 'SHA-256', 'SHA-512'].includes(algo) ? algo : 'SHA-1',
    };
  }

  window.KetCore = { deriveKey, seal, open, totp, base32, parseOtpauth };   // để kiểm thử

  /* ================= Giao diện ================= */
  const K = { key: null, salt: null, iter: ITER, data: null, timer: null, tick: null, idle: null, fails: 0, waitUntil: 0 };

  // Phát hiện giữ cùng lúc Q W 0 9 (dùng phím vật lý, không phụ thuộc bộ gõ tiếng Việt)
  const COMBO = ['KeyQ', 'KeyW', 'Digit0', 'Digit9'];
  const down = new Set();
  // Chỉ tính khi: hộp Tài khoản đang mở + con trỏ ở ô "Nhập lại mật khẩu mới" + ô "Mật khẩu mới" để trống
  const armed = () => {
    if (typeof sheet === 'undefined' || !sheet.open || ($('#sheetBody .kicker') || {}).textContent !== 'TÀI KHOẢN') return null;
    const a = document.activeElement, f = a && a.form;
    return a && a.name === 'password2' && f && f.password && f.password.value === '' ? a : null;
  };
  window.addEventListener('keydown', (e) => {
    down.add(e.code);
    const box = COMBO.every((c) => down.has(c)) && armed();
    if (box) {
      e.preventDefault();
      down.clear();
      box.value = '';            // xoá các ký tự lỡ gõ vào ô
      box.blur();
      closeSheet();
      enter();
    }
  }, true);
  window.addEventListener('keyup', (e) => down.delete(e.code), true);
  window.addEventListener('blur', () => down.clear());

  async function loadRow() {
    const { data, error } = await sb.from('secure_vault').select('salt, iter, iv, data').maybeSingle();
    if (error) throw error;
    return data;
  }

  async function enter() {
    if (!window.crypto || !crypto.subtle) return toast('Két chỉ mở được trên trang https (trình duyệt chặn mã hoá trên http).', true);
    if (K.key) return showMain();
    let row;
    try { row = await loadRow(); } catch (e) { return fail(e, 'Không mở được'); }
    const body = showViewer('KHU VỰC ẨN', 'Két bảo mật');
    if (!row) return setupForm(body);
    unlockForm(body, row);
  }

  function setupForm(body) {
    body.innerHTML = `<div class="ket-lock hud">
      <p class="kicker">THIẾT LẬP LẦN ĐẦU</p><h3>Đặt mã bảo mật</h3>
      <p class="note">Mã này dùng để mở két và <b>mã hoá dữ liệu ngay trên máy bạn</b>. Máy chủ không biết mã.<br/>
      ⚠️ <b>Quên mã là mất dữ liệu trong két</b> — không ai khôi phục được.</p>
      <form class="form" id="ketSet">
        <label class="f">Mã bảo mật (ít nhất 6 ký tự)<input name="p1" type="password" minlength="6" required autocomplete="new-password"/></label>
        <label class="f">Nhập lại<input name="p2" type="password" minlength="6" required autocomplete="new-password"/></label>
        <button class="btn primary">Tạo két</button><p class="msg" id="ketMsg"></p>
      </form></div>`;
    const f = $('#ketSet');
    setTimeout(() => f.p1.focus(), 50);
    f.onsubmit = async (e) => {
      e.preventDefault();
      if (f.p1.value !== f.p2.value) { $('#ketMsg').textContent = '> hai mã không khớp'; return; }
      $('#ketMsg').textContent = '> đang tạo khoá...';
      K.salt = rnd(16); K.iter = ITER;
      K.key = await deriveKey(f.p1.value, K.salt, K.iter);
      K.data = { totp: [], backups: [] };
      f.reset();
      if (await save(true)) showMain();
    };
  }

  function unlockForm(body, row) {
    body.innerHTML = `<div class="ket-lock hud">
      <p class="kicker">ĐÃ KHOÁ</p><h3>Nhập mã bảo mật</h3>
      <form class="form" id="ketOpen">
        <label class="f">Mã bảo mật<input name="p" type="password" required autocomplete="current-password"/></label>
        <button class="btn primary">Mở két</button><p class="msg" id="ketMsg"></p>
      </form></div>`;
    const f = $('#ketOpen');
    setTimeout(() => f.p.focus(), 50);
    f.onsubmit = async (e) => {
      e.preventDefault();
      const wait = K.waitUntil - Date.now();
      if (wait > 0) { $('#ketMsg').textContent = `> thử lại sau ${Math.ceil(wait / 1000)} giây`; return; }
      $('#ketMsg').textContent = '> đang kiểm tra...';
      try {
        const salt = unb64(row.salt);
        const key = await deriveKey(f.p.value, salt, row.iter);
        K.data = await open(key, row.iv, row.data);
        K.key = key; K.salt = salt; K.iter = row.iter; K.fails = 0;
        f.reset();
        showMain();
      } catch (_) {
        K.fails++;
        if (K.fails >= 5) K.waitUntil = Date.now() + 30000 * (K.fails - 4);
        $('#ketMsg').textContent = '> sai mã bảo mật' + (K.fails >= 5 ? ' — tạm khoá 30 giây' : '');
        f.p.select();
      }
    };
  }

  async function save(first) {
    try {
      const box = await seal(K.key, K.data);
      const { error } = await sb.from('secure_vault').upsert({ salt: b64(K.salt), iter: K.iter, iv: box.iv, data: box.data }, { onConflict: 'user_id' });
      if (error) throw error;
      return true;
    } catch (e) {
      fail(e, first ? 'Tạo két' : 'Lưu két');
      if (/secure_vault|schema cache|does not exist/i.test(e?.message || '')) toast('Chưa có bảng secure_vault — chạy file ket-bao-mat.sql trên Supabase.', true);
      return false;
    }
  }

  function lock(msg) {
    K.key = null; K.data = null;
    clearInterval(K.tick); clearTimeout(K.idle);
    if (!viewer.hidden && $('#ketRoot')) closeViewer();
    if (msg) toast(msg);
  }
  function bumpIdle() { clearTimeout(K.idle); K.idle = setTimeout(() => lock('Két đã tự khoá'), LOCK_MS); }
  document.addEventListener('visibilitychange', () => { if (document.hidden && K.key) lock(); });
  // Đóng ngăn két = khoá luôn (xoá khoá khỏi bộ nhớ)
  new MutationObserver(() => {
    if (viewer.hidden && K.key) { K.key = null; K.data = null; clearInterval(K.tick); clearTimeout(K.idle); }
  }).observe(viewer, { attributes: true, attributeFilter: ['hidden'] });

  /* ---------- Màn chính ---------- */
  let tab = 'totp';
  function showMain() {
    const body = showViewer('KHU VỰC ẨN', 'Két bảo mật');
    $('#viewerActions').innerHTML = '<button class="btn ghost sm" data-k-pass>Đổi mã bảo mật</button><button class="btn danger sm" data-k-lock>Khoá ngay</button>';
    $('[data-k-lock]', $('#viewerActions')).onclick = () => lock('Đã khoá két');
    $('[data-k-pass]', $('#viewerActions')).onclick = changePass;
    body.innerHTML = `<div id="ketRoot">
      <div class="seg ket-tabs"><button type="button" class="seg-btn" data-t="totp">🔐 Mã 6 số</button><button type="button" class="seg-btn" data-t="backup">🧾 Mã dự phòng</button></div>
      <div id="ketPane"></div></div>`;
    $('.ket-tabs').onclick = (e) => { const b = e.target.closest('[data-t]'); if (b) { tab = b.dataset.t; drawPane(); } };
    body.onpointerdown = bumpIdle; body.onkeydown = bumpIdle;
    bumpIdle();
    drawPane();
  }

  function drawPane() {
    $$('.ket-tabs .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.t === tab));
    clearInterval(K.tick);
    if (tab === 'totp') drawTotp(); else drawBackup();
  }

  /* ----- Mã 6 số ----- */
  function drawTotp() {
    const pane = $('#ketPane');
    pane.innerHTML = `<div class="toolbar"><span class="note">Bấm vào mã để copy.</span><span class="grow"></span><button class="btn primary sm" id="kAddT">+ Thêm tài khoản</button></div>
      <div class="ket-list" id="kTotp">${K.data.totp.map((t) => `<div class="ket-otp" data-id="${t.id}">
        <div class="grow"><b>${esc(t.name)}</b><small>${t.digits} số · ${t.period}s</small></div>
        <button class="otp-code" data-copy title="Bấm để copy">······</button>
        <span class="otp-ring"><svg viewBox="0 0 36 36"><circle cx="18" cy="18" r="15"/><circle class="arc" cx="18" cy="18" r="15"/></svg><i></i></span>
        <button class="icon-btn" data-del title="Xoá">✕</button></div>`).join('') || '<div class="empty">Chưa có tài khoản nào. Bấm “+ Thêm tài khoản”.</div>'}</div>`;
    $('#kAddT').onclick = addTotp;
    $('#kTotp').onclick = async (e) => {
      const row = e.target.closest('.ket-otp'); if (!row) return;
      const t = K.data.totp.find((x) => x.id === row.dataset.id);
      if (e.target.closest('[data-copy]')) {
        const code = row.querySelector('.otp-code').textContent.replace(/\s/g, '');
        try { await navigator.clipboard.writeText(code); toast('Đã copy ' + code); } catch (_) { toast(code); }
      } else if (e.target.closest('[data-del]')) {
        if (!(await confirmBox(`Xoá "${t.name}" khỏi két?`))) return;
        K.data.totp = K.data.totp.filter((x) => x !== t);
        if (await save()) drawTotp();
      }
    };
    const refresh = async () => {
      if (!K.data) return clearInterval(K.tick);
      for (const t of [...K.data.totp]) {
        const row = $(`.ket-otp[data-id="${t.id}"]`); if (!row || !K.data) continue;
        const now = Date.now(), left = t.period - (Math.floor(now / 1000) % t.period);
        try {
          const code = await totp(t.secret, t);
          row.querySelector('.otp-code').textContent = code.length === 6 ? code.slice(0, 3) + ' ' + code.slice(3) : code;
        } catch (_) { row.querySelector('.otp-code').textContent = 'lỗi khoá'; }
        row.querySelector('.otp-ring i').textContent = left;
        row.querySelector('.arc').style.strokeDashoffset = String(94.25 * (1 - left / t.period));
        row.classList.toggle('soon', left <= 5);
      }
    };
    refresh();
    K.tick = setInterval(refresh, 1000);
  }

  function addTotp() {
    const body = openSheet(`<p class="kicker">THÊM TÀI KHOẢN</p><h3>Mã 6 số</h3>
      <form class="form" data-f>
        <label class="f">Tên (VD: Gmail cô Liên)<input name="name" maxlength="60"/></label>
        <label class="f">Khoá bí mật hoặc link otpauth://<textarea name="secret" rows="3" required placeholder="JBSW Y3DP EHPK 3PXP   hoặc   otpauth://totp/..."></textarea></label>
        <p class="note" style="font-size:12px">Khi bật xác minh 2 bước, chọn “Không quét được mã?” / “Nhập khoá thủ công” để thấy khoá bí mật.</p>
        <p class="msg" data-m></p>
        <div class="acts"><button type="button" class="btn ghost" data-close>Huỷ</button><button class="btn primary">Thêm</button></div>
      </form>`);
    const f = $('[data-f]', body);
    f.onsubmit = async (e) => {
      e.preventDefault();
      try {
        const raw = f.secret.value.trim();
        const t = raw.startsWith('otpauth://') ? parseOtpauth(raw) : { name: '', secret: raw.toUpperCase().replace(/[\s-]/g, ''), digits: 6, period: 30, algo: 'SHA-1' };
        if (f.name.value.trim()) t.name = f.name.value.trim();
        if (!t.name) t.name = 'Tài khoản ' + (K.data.totp.length + 1);
        base32(t.secret);
        const code = await totp(t.secret, t);
        K.data.totp.push({ id: uid(), ...t });
        if (await save()) { closeSheet(); toast(`Đã thêm — mã hiện tại ${code}`); drawTotp(); }
      } catch (_) { $('[data-m]', body).textContent = '> khoá không hợp lệ (chỉ gồm chữ A–Z và số 2–7)'; }
    };
  }

  /* ----- Mã dự phòng ----- */
  function drawBackup() {
    const pane = $('#ketPane');
    pane.innerHTML = `<div class="toolbar"><span class="note">Mỗi lần bấm “Lấy 1 mã”, két nhả ra 1 mã chưa dùng và gạch bỏ nó.</span><span class="grow"></span><button class="btn primary sm" id="kAddB">+ Thêm bộ mã</button></div>
      <div class="ket-list">${K.data.backups.map((s) => {
        const left = s.codes.filter((c) => !c.used).length;
        return `<div class="ket-set" data-id="${s.id}">
          <div class="ket-set-head"><div class="grow"><b>${esc(s.name)}</b><small>Còn <b class="${left <= 2 ? 'warn' : ''}">${left}</b>/${s.codes.length} mã</small></div>
            <button class="btn primary sm" data-take ${left ? '' : 'disabled'}>Lấy 1 mã</button>
            <button class="btn ghost sm" data-show>Xem đã dùng</button><button class="icon-btn" data-del title="Xoá">✕</button></div>
          <div class="ket-meter"><i style="width:${s.codes.length ? left / s.codes.length * 100 : 0}%"></i></div>
          <div class="ket-used" hidden>${s.codes.map((c) => `<span class="${c.used ? 'used' : ''}" title="${c.used ? 'Đã dùng ' + fmtDT(c.used) : 'Chưa dùng'}">${c.used ? esc(c.c) : '••••••••'}</span>`).join('')}</div>
        </div>`;
      }).join('') || '<div class="empty">Chưa có bộ mã nào. Bấm “+ Thêm bộ mã” rồi dán 10 mã dự phòng.</div>'}</div>`;
    $('#kAddB').onclick = addBackup;
    pane.querySelector('.ket-list').onclick = async (e) => {
      const box = e.target.closest('.ket-set'); if (!box) return;
      const s = K.data.backups.find((x) => x.id === box.dataset.id);
      if (e.target.closest('[data-take]')) {
        const c = s.codes.find((x) => !x.used);
        if (!c) return;
        c.used = new Date().toISOString();
        if (!(await save())) { c.used = null; return; }
        const left = s.codes.filter((x) => !x.used).length;
        const b = openSheet(`<p class="kicker">${esc(s.name)}</p><h3>Mã dự phòng của bạn</h3>
          <div class="ket-big" id="kBig">${esc(c.c)}</div>
          <p class="note" style="text-align:center">Mã này đã được gạch bỏ. Còn lại <b>${left}</b>/${s.codes.length} mã.${left <= 2 ? '<br/>⚠️ Sắp hết — nên tạo bộ mã mới trên dịch vụ đó.' : ''}</p>
          <div class="acts"><button class="btn" data-cp>Copy</button><button class="btn primary" data-close>Xong</button></div>`);
        $('[data-cp]', b).onclick = async () => { try { await navigator.clipboard.writeText(c.c); toast('Đã copy'); } catch (_) { toast(c.c); } };
        drawBackup();
      } else if (e.target.closest('[data-show]')) {
        const u = box.querySelector('.ket-used'); u.hidden = !u.hidden;
      } else if (e.target.closest('[data-del]')) {
        if (!(await confirmBox(`Xoá bộ mã "${s.name}"?`))) return;
        K.data.backups = K.data.backups.filter((x) => x !== s);
        if (await save()) drawBackup();
      }
    };
  }

  function addBackup() {
    const body = openSheet(`<p class="kicker">THÊM BỘ MÃ</p><h3>Mã dự phòng</h3>
      <form class="form" data-f>
        <label class="f">Tên (VD: Google cô Liên)<input name="name" maxlength="60" required/></label>
        <label class="f">Dán các mã (mỗi mã 1 dòng, hoặc cách nhau bằng dấu cách)<textarea name="codes" rows="6" required placeholder="1234 5678&#10;8765 4321&#10;..."></textarea></label>
        <p class="note" style="font-size:12px">Mã có dấu cách bên trong (kiểu “1234 5678”) thì mỗi mã để 1 dòng.</p>
        <p class="msg" data-m></p>
        <div class="acts"><button type="button" class="btn ghost" data-close>Huỷ</button><button class="btn primary">Lưu vào két</button></div>
      </form>`);
    const f = $('[data-f]', body);
    f.onsubmit = async (e) => {
      e.preventDefault();
      const lines = f.codes.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      let codes = lines.length > 1 ? lines : lines.join(' ').split(/[\s,;]+/).filter(Boolean);
      codes = [...new Set(codes.map((x) => x.replace(/\s+/g, ' ')))].slice(0, 50);
      if (!codes.length) { $('[data-m]', body).textContent = '> chưa có mã nào'; return; }
      K.data.backups.push({ id: uid(), name: f.name.value.trim(), codes: codes.map((c) => ({ c, used: null })) });
      if (await save()) { closeSheet(); toast(`Đã lưu ${codes.length} mã`); tab = 'backup'; drawPane(); }
    };
  }

  /* ----- Đổi mã bảo mật (mã hoá lại toàn bộ) ----- */
  function changePass() {
    const body = openSheet(`<p class="kicker">ĐỔI MÃ BẢO MẬT</p><h3>Mã mới</h3>
      <form class="form" data-f>
        <label class="f">Mã mới (ít nhất 6 ký tự)<input name="p1" type="password" minlength="6" required autocomplete="new-password"/></label>
        <label class="f">Nhập lại<input name="p2" type="password" minlength="6" required autocomplete="new-password"/></label>
        <p class="msg" data-m></p>
        <div class="acts"><button type="button" class="btn ghost" data-close>Huỷ</button><button class="btn primary">Đổi mã</button></div>
      </form>`);
    const f = $('[data-f]', body);
    f.onsubmit = async (e) => {
      e.preventDefault();
      if (f.p1.value !== f.p2.value) { $('[data-m]', body).textContent = '> hai mã không khớp'; return; }
      const old = { key: K.key, salt: K.salt };
      K.salt = rnd(16);
      K.key = await deriveKey(f.p1.value, K.salt, K.iter);
      if (await save()) { closeSheet(); toast('Đã đổi mã bảo mật'); } else { K.key = old.key; K.salt = old.salt; }
    };
  }
})();
