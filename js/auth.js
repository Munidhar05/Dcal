/* =========================================================
   D'Cal Auth System — Google sign-in (+ demo OTP fallback),
   profiles, cart + checkout gating.
   Client-side; sessions persist to localStorage.
   Set GOOGLE_CLIENT_ID below to enable real Google sign-in;
   while blank, the simulated phone OTP demo stays active.
   ========================================================= */
(function () {
  'use strict';

  /* =========================================================
     GOOGLE SIGN-IN CONFIG
     Paste your Google OAuth Client ID below to enable real
     "Sign in with Google". Get it from console.cloud.google.com
     (APIs & Services -> Credentials -> OAuth client ID -> Web).
     The Client ID is NOT a secret — safe to keep in client code.
     While this is left blank, the demo phone login stays active.
     NOTE: Google sign-in only works over http(s) (localhost or a
     deployed domain), NOT when opening the file directly (file://).
     ========================================================= */
  var GOOGLE_CLIENT_ID = ''; // e.g. '1234567890-abcd.apps.googleusercontent.com'
  var GOOGLE_REDIRECT = false; // server has the client secret -> use the cross-browser OAuth redirect flow
  var EMAIL_LOGIN = false;   // set from /api/config when the server has SMTP configured

  /* ---------- storage helpers ---------- */
  var LS = window.localStorage;
  function read(key, fallback) {
    try { var v = LS.getItem(key); return v ? JSON.parse(v) : fallback; }
    catch (e) { return fallback; }
  }
  function write(key, val) { try { LS.setItem(key, JSON.stringify(val)); } catch (e) {} }

  var K_USERS = 'dcal_users';
  var K_SESSION = 'dcal_session';

  function users() { return read(K_USERS, {}); }
  function saveUsers(u) { write(K_USERS, u); }
  function sessionMobile() { return read(K_SESSION, null); }
  function currentUser() { var m = sessionMobile(); return m ? (users()[m] || null) : null; }
  function isLoggedIn() { return !!currentUser(); }

  function ordKey(m) { return 'dcal_orders:' + m; }
  // cart is tied to the logged-in user; a guest has no cart (adding requires login)
  function cartKey() { var m = sessionMobile(); return m ? 'dcal_cart:' + m : null; }
  function cartGet() { var k = cartKey(); return k ? renamedLines(read(k, [])) : []; }
  // A cart filled before the Water Softener became the Water Conditioner (30 Nov 2026)
  // holds the old slug, name and photo: show and add to it as the product it is now.
  function renamedLines(list) {
    (Array.isArray(list) ? list : []).forEach(function (it) {
      if (!it || !/water[- ]softener/i.test([it.slug, it.id, it.title].join(' '))) return;
      ['slug', 'id', 'title', 'image'].forEach(function (f) {
        if (typeof it[f] === 'string') it[f] = it[f].replace(/water-softener/g, 'water-conditioner').replace(/Water Softener/g, 'Water Conditioner');
      });
    });
    return list;
  }
  function cartSave(c) { var k = cartKey(); if (k) write(k, c); }
  function cartCount() { return cartGet().reduce(function (n, i) { return n + (i.qty || 1); }, 0); }
  function orders() { var m = sessionMobile(); return m ? read(ordKey(m), []) : []; }
  function saveOrders(list) { var m = sessionMobile(); if (m) write(ordKey(m), list); }

  /* =========================================================
     CENTRAL API  (optional)
     When the site is served by the Node backend, these calls
     keep one shared database in sync so the admin can see every
     customer's orders from any device. If the server is missing
     or unreachable, every call fails quietly and the site keeps
     working purely on localStorage (so it works before deploy).
     Override the base URL with window.DCAL_API_BASE if the API
     lives on a different domain than the frontend.
     ========================================================= */
  var API_BASE = (typeof window !== 'undefined' && window.DCAL_API_BASE) || '';
  function api(method, p, body) {
    return fetch(API_BASE + p, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',   // send/receive the httpOnly session cookie
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
        return data;
      });
    });
  }

  // copy a server user record into the local cache so currentUser() works
  function cacheServerUser(su) {
    if (!su || !su.mobile) return;
    var all = users();
    all[su.mobile] = {
      mobile: su.mobile, name: su.name || '', email: su.email || '', avatar: su.avatar || '',
      provider: su.provider || 'phone', addresses: su.addresses || [],
      defaultAddressId: su.defaultAddressId || null, logins: su.logins || 0,
      lastLogin: su.lastLogin || null, createdAt: su.createdAt || Date.now()
    };
    saveUsers(all);
  }
  function registerOnServer(u) {
    if (!u) return;
    api('POST', '/api/register', { mobile: u.mobile, name: u.name, email: u.email, avatar: u.avatar, provider: u.provider || 'phone' }).catch(function () {});
  }
  function syncProfile(mobile) {
    var u = users()[mobile]; if (!u) return;
    api('PUT', '/api/users/' + encodeURIComponent(mobile), { name: u.name, email: u.email, avatar: u.avatar }).catch(function () {});
  }
  function syncAddresses(mobile) {
    var u = users()[mobile]; if (!u) return;
    api('PUT', '/api/users/' + encodeURIComponent(mobile) + '/addresses', { addresses: u.addresses || [], defaultAddressId: u.defaultAddressId || null }).catch(function () {});
  }
  function pushOrder(order, mobile) {
    return api('POST', '/api/orders', {
      orderId: order.id, mobile: mobile,
      customerName: (users()[mobile] || {}).name || (order.address || {}).name || '',
      title: order.title, total: order.total, image: order.image, items: order.items,
      address: order.address, payment: order.payment, paid: order.paid, paymentId: order.paymentId,
      razorpayOrderId: order.razorpayOrderId,
      coupon: order.coupon, discount: order.discount,
      useWallet: order.walletUsed > 0,              // only when they ticked the box
      status: order.status, date: order.date
    });
  }
  // pull this user's orders from the server so they appear on any device — and
  // so admin-side changes (status updates, deletions) show up here. The server is
  // authoritative: we REPLACE the local list with what it returns, which means a
  // status change reflects and an order the admin deleted disappears here too.
  // Returns the promise so callers can re-render once the fresh data lands.
  function pullOrders(mobile) {
    return api('GET', '/api/orders?mobile=' + encodeURIComponent(mobile)).then(function (res) {
      if (res && res.orders) {
        saveOrders(res.orders.map(function (o) {
          return { id: o.orderId, title: o.title, total: o.total, image: o.image,
            items: o.items || [], address: o.address || {}, payment: o.payment,
            paid: o.paid, paymentId: o.paymentId, date: o.date, status: o.status,
            coupon: o.coupon, discount: o.discount,
            shipping: o.shipping || 0, walletUsed: o.walletUsed || 0, walletCredit: o.walletCredit || 0,
            cancelReason: o.cancelReason, refundStatus: o.refundStatus, cancelledAt: o.cancelledAt };
        }));
      }
    }).catch(function () {});
  }
  // decide new-vs-returning using the server (with a localStorage fallback)
  function decideLogin(mobile) {
    api('POST', '/api/login', { mobile: mobile }).then(function (res) {
      if (res.isNew) {
        if (users()[mobile]) { registerOnServer(users()[mobile]); loginAs(mobile); }
        else gotoStep('profile');
      } else {
        cacheServerUser(res.user);
        loginAs(mobile);
      }
    }).catch(function () {
      // server unreachable -> original local behaviour
      if (users()[mobile]) loginAs(mobile); else gotoStep('profile');
    });
  }

  /* ---------- misc helpers ---------- */
  function el(html) { var d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstChild; }
  function initials(name) {
    if (!name) return 'U';
    var parts = name.trim().split(/\s+/);
    return ((parts[0][0] || '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  // status -> css-class-safe slug, e.g. "Out for Delivery" -> "out-for-delivery"
  function statusSlug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
  // order date + time, e.g. "10 Jul 2026, 3:45 pm" — customers see when they placed it
  function fmtDateTime(ms) { try { return new Date(ms).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }); } catch (e) { return ''; } }

  var pendingAction = null; // function to run after a successful login
  var genOtp = null;        // current demo OTP
  var lastOtpMode = 'login'; // 'login' | 'signup' — for re-showing the code popup
  var pendingMobile = null; // mobile awaiting verification

  /* ---------- toast ---------- */
  var toastEl;
  function toast(msg) {
    if (!toastEl) { toastEl = el('<div class="dcal-toast" role="status"></div>'); document.body.appendChild(toastEl); }
    toastEl.textContent = msg; toastEl.classList.add('show');
    clearTimeout(toastEl._t); toastEl._t = setTimeout(function () { toastEl.classList.remove('show'); }, 3000);
  }

  /* ====================================================
     AUTH MODAL
     ==================================================== */
  var overlay, modal;
  var ICON_X = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

  function buildModal() {
    overlay = el('<div class="dcal-overlay" id="dcal-overlay" role="dialog" aria-modal="true" aria-label="Login or sign up"></div>');
    modal = el(
      '<div class="dcal-modal">' +
        '<button class="dcal-x" data-dcal-close aria-label="Close">' + ICON_X + '</button>' +
        '<div class="dcal-banner">' +
          '<p class="dcal-banner__brand">D’Cal</p>' +
          '<p class="dcal-banner__tag">Login or sign up to continue</p>' +
        '</div>' +
        '<div class="dcal-body">' +

          /* STEP 0 — Google sign-in (shown when a Client ID is configured) */
          '<div class="dcal-step" data-step="google">' +
            '<h3 class="dcal-h">Login or Sign up</h3>' +
            '<p class="dcal-sub">Continue with your Google account to access your orders, cart and profile.</p>' +
            '<div class="dcal-gbtn" data-gbtn></div>' +
            '<div class="dcal-gmsg" data-gmsg></div>' +
            '<p class="dcal-terms">By continuing you agree to D’Cal’s Terms of Use and Privacy Policy.</p>' +
          '</div>' +

          /* STEP 1 — phone */
          '<div class="dcal-step active" data-step="phone">' +
            '<h3 class="dcal-h">Enter your mobile number</h3>' +
            '<p class="dcal-sub">Use the OTP displayed below to verify your identity</p>' +
            '<label class="dcal-label">Mobile number</label>' +
            '<div class="dcal-phone"><span class="dcal-phone__cc">+91</span>' +
              '<input type="tel" id="dcal-phone-input" inputmode="numeric" maxlength="10" placeholder="98765 43210" autocomplete="tel"></div>' +
            '<p class="dcal-phone-note">Used for your orders and delivery updates only. No spam.</p>' +
            '<div class="dcal-err" data-err="phone"></div>' +
            '<button class="dcal-btn" data-act="send-otp">Continue</button>' +
            '<p class="dcal-terms">By continuing you agree to D’Cal’s Terms of Use and Privacy Policy.</p>' +
          '</div>' +

          /* STEP 2 — otp */
          '<div class="dcal-step" data-step="otp">' +
            '<h3 class="dcal-h">Verify your number</h3>' +
            '<p class="dcal-sub">Enter the 6-digit code shown in the popup for <b data-otp-target>+91</b>. <button type="button" class="dcal-link" data-act="change-number">Change</button></p>' +
            '<div class="dcal-otp" data-otp-boxes>' +
              '<input inputmode="numeric" maxlength="1"><input inputmode="numeric" maxlength="1"><input inputmode="numeric" maxlength="1">' +
              '<input inputmode="numeric" maxlength="1"><input inputmode="numeric" maxlength="1"><input inputmode="numeric" maxlength="1">' +
            '</div>' +
            '<div class="dcal-err" data-err="otp"></div>' +
            '<button class="dcal-btn" data-act="verify-otp">Verify &amp; continue</button>' +
            '<p class="dcal-resend">Didn’t get it? <button data-act="resend" disabled>Resend in <span data-resend-timer>15</span>s</button></p>' +
          '</div>' +

          /* STEP 3 — profile (new users) */
          '<div class="dcal-step" data-step="profile">' +
            '<h3 class="dcal-h">Complete your profile</h3>' +
            '<p class="dcal-sub">Welcome to D’Cal! Tell us a bit about you.</p>' +
            '<div class="dcal-avwrap">' +
              '<div class="dcal-av" data-av-preview>U</div>' +
              '<label>Add profile photo (optional)<input type="file" accept="image/*" data-av-file></label>' +
            '</div>' +
            '<label class="dcal-label">Full name</label>' +
            '<input class="dcal-input" type="text" data-pf-name placeholder="Your full name" autocomplete="name">' +
            '<label class="dcal-label">Email address</label>' +
            '<input class="dcal-input" type="email" data-pf-email placeholder="you@example.com" autocomplete="email">' +
            '<div class="dcal-err" data-err="profile"></div>' +
            '<button class="dcal-btn" data-act="create-account">Create account</button>' +
          '</div>' +

        '</div>' +
      '</div>'
    );
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    // close handlers
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay || e.target.closest('[data-dcal-close]')) closeAuth();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && overlay.classList.contains('open')) closeAuth();
    });

    // action buttons
    modal.addEventListener('click', function (e) {
      var act = e.target.closest('[data-act]');
      if (!act) return;
      var a = act.getAttribute('data-act');
      if (a === 'send-otp') sendOtp();
      else if (a === 'change-number') gotoStep('phone');
      else if (a === 'verify-otp') verifyOtp();
      else if (a === 'resend') sendOtp(true);
      else if (a === 'create-account') createAccount();
    });

    // phone input: digits only, Enter to submit
    var phoneInput = modal.querySelector('#dcal-phone-input');
    phoneInput.addEventListener('input', function () { this.value = this.value.replace(/\D/g, '').slice(0, 10); });
    phoneInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') sendOtp(); });

    // OTP boxes: auto-advance + paste
    var boxes = [].slice.call(modal.querySelectorAll('[data-otp-boxes] input'));
    boxes.forEach(function (box, i) {
      box.addEventListener('input', function () {
        this.value = this.value.replace(/\D/g, '').slice(0, 1);
        if (this.value && boxes[i + 1]) boxes[i + 1].focus();
        if (boxes.every(function (b) { return b.value; })) verifyOtp();
      });
      box.addEventListener('keydown', function (e) {
        if (e.key === 'Backspace' && !this.value && boxes[i - 1]) boxes[i - 1].focus();
      });
      box.addEventListener('paste', function (e) {
        var d = (e.clipboardData || window.clipboardData).getData('text').replace(/\D/g, '').slice(0, 6);
        if (d) { e.preventDefault(); boxes.forEach(function (b, j) { b.value = d[j] || ''; }); (boxes[d.length] || boxes[5]).focus(); if (d.length === 6) verifyOtp(); }
      });
    });

    // profile photo preview
    var fileInput = modal.querySelector('[data-av-file]');
    fileInput.addEventListener('change', function () {
      var f = this.files[0]; if (!f) return;
      var r = new FileReader();
      r.onload = function () { tmpAvatar = r.result; modal.querySelector('[data-av-preview]').innerHTML = '<img src="' + tmpAvatar + '" alt="">'; };
      r.readAsDataURL(f);
    });
  }

  var tmpAvatar = null;
  var resendTimer = null;

  function showErr(name, msg) {
    var e = modal.querySelector('[data-err="' + name + '"]');
    if (!e) return;
    e.textContent = msg || ''; e.classList.toggle('show', !!msg);
  }

  function gotoStep(name) {
    modal.querySelectorAll('.dcal-step').forEach(function (s) { s.classList.toggle('active', s.getAttribute('data-step') === name); });
    showErr('phone', ''); showErr('otp', ''); showErr('profile', '');
    if (name === 'phone') setTimeout(function () { modal.querySelector('#dcal-phone-input').focus(); }, 60);
    if (name === 'otp') setTimeout(function () { modal.querySelector('[data-otp-boxes] input').focus(); }, 60);
  }

  /* ---------- Google Identity Services ---------- */
  var gsiLoaded = false, gsiLoading = false, gsiCbs = [], gsiReady = false;

  function loadGsi(cb) {
    if (gsiLoaded) return cb();
    gsiCbs.push(cb);
    if (gsiLoading) return;
    gsiLoading = true;
    var s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client'; s.async = true; s.defer = true;
    s.onload = function () { gsiLoaded = true; gsiCbs.forEach(function (f) { f(); }); gsiCbs = []; };
    s.onerror = function () { gsiLoading = false; showGmsg('Could not load Google sign-in — check your internet connection.'); };
    document.head.appendChild(s);
  }

  function showGmsg(msg) { var e = modal && modal.querySelector('[data-gmsg]'); if (e) e.textContent = msg || ''; }

  function initGoogle() {
    if (!GOOGLE_CLIENT_ID) return;
    // Preferred: full-page OAuth redirect — works in EVERY browser (Safari, Firefox,
    // Brave, Edge, in-app browsers), because it needs no third-party cookies / FedCM.
    // Enabled when the server has the client secret (reported via /api/config).
    if (GOOGLE_REDIRECT) { renderGoogleRedirectButton(); injectAltLogin(); return; }
    // Fallback: Google Identity Services button (reliable only in Chrome/Edge).
    showGmsg('Loading…');
    loadGsi(function () {
      if (!window.google || !google.accounts || !google.accounts.id) { showGmsg('Google sign-in is unavailable here. Run the site on http://localhost or your domain.'); return; }
      try {
        if (!gsiReady) {
          google.accounts.id.initialize({ client_id: GOOGLE_CLIENT_ID, callback: onGoogleCredential, auto_select: false });
          gsiReady = true;
        }
        var box = modal.querySelector('[data-gbtn]');
        box.style.display = '';   // restore the centered-flex layout for the button
        box.style.margin = '10px 0 6px';
        box.innerHTML = '';
        var gw = Math.min(330, Math.max(280, box.clientWidth || 320));
        google.accounts.id.renderButton(box, { theme: 'outline', size: 'large', shape: 'pill', text: 'continue_with', logo_alignment: 'center', width: gw });
        // Google's button maxes at size:'large' — scale it up for bigger logo + text
        var gbtnEl = box.firstElementChild;
        if (gbtnEl) { gbtnEl.style.transform = 'scale(1.18)'; gbtnEl.style.transformOrigin = 'center'; }
        showGmsg('');
        injectAltLogin();
      } catch (e) {
        showGmsg('Google sign-in needs to run on http(s) (localhost or a deployed site), not file://.');
      }
    });
  }

  // A plain "Continue with Google" button that navigates to the server, which then
  // redirects to Google. No GIS script, no third-party cookies -> all browsers work.
  function renderGoogleRedirectButton() {
    showGmsg('');
    var box = modal.querySelector('[data-gbtn]');
    if (!box) return;
    box.style.display = '';
    box.style.margin = '10px 0 6px';
    box.innerHTML =
      '<a href="/api/auth/google/start" role="button" style="display:flex;align-items:center;justify-content:center;gap:10px;width:100%;max-width:330px;margin:0 auto;padding:12px 18px;border:1px solid #DADCE0;border-radius:999px;background:#fff;color:#3C4043;font-size:15px;font-weight:600;text-decoration:none;box-shadow:0 1px 2px rgba(60,64,67,.08)">' +
        '<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>' +
        '<span>Continue with Google</span>' +
      '</a>';
  }

  // Shared "or continue with email / mobile" options shown beneath either Google button.
  function injectAltLogin() {
    var step = modal.querySelector('[data-step="google"]');
    if (!step || step.querySelector('[data-alt-login]')) return;
    var wrap = document.createElement('div');
    wrap.setAttribute('data-alt-login', '');
    var gmsg = step.querySelector('[data-gmsg]');
    if (EMAIL_LOGIN) {
      wrap.innerHTML =
        '<div style="display:flex;align-items:center;gap:10px;margin:16px 0 14px;color:#94A3B8;font-size:13px"><span style="flex:1;height:1px;background:#E2E8F0"></span>or<span style="flex:1;height:1px;background:#E2E8F0"></span></div>' +
        '<label class="dcal-label">Email address</label>' +
        '<input class="dcal-input" type="email" data-ge-email placeholder="you@email.com" autocomplete="email">' +
        '<div class="dcal-err" data-ge-err></div>' +
        '<button class="dcal-btn" data-ge-send>Continue with email</button>';
      if (gmsg && gmsg.after) gmsg.after(wrap); else step.appendChild(wrap);
      var gein = wrap.querySelector('[data-ge-email]');
      var geerr = wrap.querySelector('[data-ge-err]');
      var gesend = function () {
        var email = (gein.value || '').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { geerr.textContent = 'Please enter a valid email address.'; geerr.classList.add('show'); return; }
        geerr.textContent = ''; geerr.classList.remove('show');
        var b = wrap.querySelector('[data-ge-send]'); if (b) { b.disabled = true; b.textContent = 'Sending…'; }
        api('POST', '/api/auth/email/request', { email: email })
          .then(function () { ensureEmailStep(); gotoStep('email'); renderEmailVerify(email); })
          .catch(function (e) { geerr.textContent = (e && e.message) || 'Could not send the code.'; geerr.classList.add('show'); if (b) { b.disabled = false; b.textContent = 'Continue with email'; } });
      };
      wrap.querySelector('[data-ge-send]').addEventListener('click', gesend);
      gein.addEventListener('keydown', function (e) { if (e.key === 'Enter') gesend(); });
    } else {
      var link = document.createElement('button');
      link.type = 'button'; link.className = 'dcal-link';
      link.style.cssText = 'display:block;margin:14px auto 0;background:none;border:none;color:#0077B6;cursor:pointer;font-size:14px;text-decoration:underline';
      link.textContent = 'Continue with mobile number instead';
      link.addEventListener('click', function () { var pi = modal.querySelector('#dcal-phone-input'); if (pi) pi.value = ''; gotoStep('phone'); });
      wrap.appendChild(link);
      if (gmsg && gmsg.after) gmsg.after(wrap); else step.appendChild(wrap);
    }
  }

  // The Google button hands us a signed credential. We NEVER trust it in the
  // browser — we send it to the server, which verifies it with Google and then
  // either logs the user in (issuing our session cookie) or, for a first-time
  // Google user, asks us to collect a phone number to bind to the account.
  function onGoogleCredential(resp) {
    if (!resp || !resp.credential) { showGmsg('Sign-in failed. Please try again.'); return; }
    showGmsg('Verifying…');
    api('POST', '/api/auth/google', { credential: resp.credential })
      .then(function (r) {
        if (r && r.user) { cacheServerUser(r.user); loginAs(r.user.mobile); }
        else if (r && r.needPhone) { showGooglePhoneStep(resp.credential, r.profile || {}); }
        else { showGmsg('Sign-in failed. Please try again.'); }
      })
      .catch(function (e) { showGmsg((e && e.message) || 'Sign-in failed. Please try again.'); });
  }

  // first-time Google user: collect a mobile (delivery + order key) and bind it
  function showGooglePhoneStep(credential, profile) {
    showGmsg('');
    var box = modal.querySelector('[data-gbtn]');
    box.style.display = 'block';   // the container is flex (for the Google button) — stack the form instead
    var first = (profile && profile.name) ? (', ' + esc(profile.name.split(/\s+/)[0])) : '';
    box.innerHTML =
      '<p class="dcal-sub" style="margin:0 0 10px">Almost done' + first + '! Add your mobile number for order updates and delivery.</p>' +
      '<div class="dcal-phone"><span class="dcal-phone__cc">+91</span>' +
        '<input type="tel" data-gphone inputmode="numeric" maxlength="10" placeholder="98765 43210" autocomplete="tel"></div>' +
      '<div class="dcal-err" data-gphone-err></div>' +
      '<button class="dcal-btn" data-gphone-go>Continue</button>';
    var input = box.querySelector('[data-gphone]');
    var err = box.querySelector('[data-gphone-err]');
    setTimeout(function () { input.focus(); }, 40);
    input.addEventListener('input', function () { input.value = input.value.replace(/[^0-9]/g, '').slice(0, 10); });
    function go() {
      var m = input.value.replace(/[^0-9]/g, '');
      if (m.length !== 10 || !/^[6-9]/.test(m)) { err.textContent = 'Enter a valid 10-digit mobile number.'; err.classList.add('show'); return; }
      err.textContent = ''; err.classList.remove('show');
      var btn = box.querySelector('[data-gphone-go]'); if (btn) { btn.disabled = true; btn.textContent = 'Finishing…'; }
      // With a credential -> button/GIS flow; without -> redirect flow (server holds
      // the verified profile in a short-lived ticket cookie set during the callback).
      api('POST', credential ? '/api/auth/google/bind' : '/api/auth/google/bind-session',
          credential ? { credential: credential, mobile: m } : { mobile: m })
        .then(function (r) {
          if (r && r.user) { cacheServerUser(r.user); loginAs(r.user.mobile); }
          else { err.textContent = 'Could not complete sign-in.'; err.classList.add('show'); if (btn) { btn.disabled = false; btn.textContent = 'Continue'; } }
        })
        .catch(function (e) { err.textContent = (e && e.message) || 'Could not complete sign-in.'; err.classList.add('show'); if (btn) { btn.disabled = false; btn.textContent = 'Continue'; } });
    }
    box.querySelector('[data-gphone-go]').addEventListener('click', go);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
  }

  /* ---------- Email OTP (secure fallback, server-verified) ---------- */
  // create the email step lazily so we don't have to edit the modal markup
  function ensureEmailStep() {
    if (modal.querySelector('[data-step="email"]')) return;
    var body = modal.querySelector('.dcal-body');
    var step = document.createElement('div');
    step.className = 'dcal-step'; step.setAttribute('data-step', 'email');
    step.innerHTML = '<h3 class="dcal-h">Sign in with email</h3><div data-email-body></div>';
    body.appendChild(step);
  }
  function emailBody() { return modal.querySelector('[data-email-body]'); }
  function openEmailLogin() {
    if (!overlay) buildModal();
    ensureEmailStep();
    gotoStep('email');
    renderEmailRequest('');
  }
  function renderEmailRequest(prefill) {
    var box = emailBody();
    box.innerHTML =
      '<p class="dcal-sub">We\'ll email you a 6-digit code to sign in — no password needed.</p>' +
      '<label class="dcal-label">Email address</label>' +
      '<input class="dcal-input" type="email" data-em-email placeholder="you@email.com" autocomplete="email" value="' + esc(prefill || '') + '">' +
      '<div class="dcal-err" data-em-err></div>' +
      '<button class="dcal-btn" data-em-send>Send code</button>' +
      (GOOGLE_CLIENT_ID ? '<button type="button" class="dcal-link" data-em-back style="display:block;margin:12px auto 0;background:none;border:none;color:#0077B6;cursor:pointer;font-size:14px">← Back to all options</button>' : '');
    var input = box.querySelector('[data-em-email]');
    var err = box.querySelector('[data-em-err]');
    setTimeout(function () { input.focus(); }, 40);
    function send() {
      var email = (input.value || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { err.textContent = 'Please enter a valid email address.'; err.classList.add('show'); return; }
      err.textContent = ''; err.classList.remove('show');
      var btn = box.querySelector('[data-em-send]'); if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
      api('POST', '/api/auth/email/request', { email: email })
        .then(function () { renderEmailVerify(email); })
        .catch(function (e) { err.textContent = (e && e.message) || 'Could not send the code.'; err.classList.add('show'); if (btn) { btn.disabled = false; btn.textContent = 'Send code'; } });
    }
    box.querySelector('[data-em-send]').addEventListener('click', send);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') send(); });
    var back = box.querySelector('[data-em-back]'); if (back) back.addEventListener('click', function () { gotoStep('google'); });
  }
  function renderEmailVerify(email) {
    var box = emailBody();
    box.innerHTML =
      '<p class="dcal-sub">Enter the 6-digit code we sent to <b>' + esc(email) + '</b>.</p>' +
      '<input class="dcal-input" inputmode="numeric" maxlength="6" data-em-code placeholder="6-digit code" style="letter-spacing:4px;text-align:center;font-size:18px">' +
      '<div class="dcal-err" data-em-err></div>' +
      '<button class="dcal-btn" data-em-verify>Verify &amp; continue</button>' +
      '<button type="button" class="dcal-link" data-em-resend style="display:block;margin:12px auto 0;background:none;border:none;color:#0077B6;cursor:pointer;font-size:14px">Resend code</button>';
    var input = box.querySelector('[data-em-code]');
    var err = box.querySelector('[data-em-err]');
    setTimeout(function () { input.focus(); }, 40);
    input.addEventListener('input', function () { input.value = input.value.replace(/[^0-9]/g, '').slice(0, 6); });
    function verify() {
      var code = (input.value || '').replace(/[^0-9]/g, '');
      if (code.length !== 6) { err.textContent = 'Enter the 6-digit code.'; err.classList.add('show'); return; }
      err.textContent = ''; err.classList.remove('show');
      var btn = box.querySelector('[data-em-verify]'); if (btn) { btn.disabled = true; btn.textContent = 'Verifying…'; }
      api('POST', '/api/auth/email/verify', { email: email, code: code })
        .then(function (r) {
          if (r && r.user) { cacheServerUser(r.user); loginAs(r.user.mobile); }
          else if (r && r.needPhone) { renderEmailPhone(r.ticket, email); }
          else { err.textContent = 'Sign-in failed.'; err.classList.add('show'); if (btn) { btn.disabled = false; btn.textContent = 'Verify & continue'; } }
        })
        .catch(function (e) { err.textContent = (e && e.message) || 'Incorrect code.'; err.classList.add('show'); if (btn) { btn.disabled = false; btn.textContent = 'Verify & continue'; } });
    }
    box.querySelector('[data-em-verify]').addEventListener('click', verify);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') verify(); });
    box.querySelector('[data-em-resend]').addEventListener('click', function () {
      api('POST', '/api/auth/email/request', { email: email })
        .then(function () { err.textContent = 'A new code has been sent.'; err.style.color = '#0B6E4F'; err.classList.add('show'); })
        .catch(function (e) { err.textContent = (e && e.message) || 'Could not resend.'; err.style.color = ''; err.classList.add('show'); });
    });
  }
  function renderEmailPhone(ticket, email) {
    var box = emailBody();
    box.innerHTML =
      '<p class="dcal-sub">Almost done! Add your mobile number for order updates and delivery.</p>' +
      '<div class="dcal-phone"><span class="dcal-phone__cc">+91</span>' +
        '<input type="tel" data-em-phone inputmode="numeric" maxlength="10" placeholder="98765 43210" autocomplete="tel"></div>' +
      '<div class="dcal-err" data-em-err></div>' +
      '<button class="dcal-btn" data-em-bind>Continue</button>';
    var input = box.querySelector('[data-em-phone]');
    var err = box.querySelector('[data-em-err]');
    setTimeout(function () { input.focus(); }, 40);
    input.addEventListener('input', function () { input.value = input.value.replace(/[^0-9]/g, '').slice(0, 10); });
    function bind() {
      var m = (input.value || '').replace(/[^0-9]/g, '');
      if (m.length !== 10 || !/^[6-9]/.test(m)) { err.textContent = 'Enter a valid 10-digit mobile number.'; err.classList.add('show'); return; }
      err.textContent = ''; err.classList.remove('show');
      var btn = box.querySelector('[data-em-bind]'); if (btn) { btn.disabled = true; btn.textContent = 'Finishing…'; }
      api('POST', '/api/auth/email/bind', { ticket: ticket, mobile: m })
        .then(function (r) {
          if (r && r.user) { cacheServerUser(r.user); loginAs(r.user.mobile); }
          else { err.textContent = 'Could not complete sign-in.'; err.classList.add('show'); if (btn) { btn.disabled = false; btn.textContent = 'Continue'; } }
        })
        .catch(function (e) { err.textContent = (e && e.message) || 'Could not complete sign-in.'; err.classList.add('show'); if (btn) { btn.disabled = false; btn.textContent = 'Continue'; } });
    }
    box.querySelector('[data-em-bind]').addEventListener('click', bind);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') bind(); });
  }

  function openAuth() {
    if (!overlay) buildModal();
    tmpAvatar = null;
    if (GOOGLE_CLIENT_ID) {
      gotoStep('google');
      initGoogle();
    } else if (EMAIL_LOGIN) {
      openEmailLogin();
    } else {
      var pi = modal.querySelector('#dcal-phone-input'); if (pi) pi.value = '';
      gotoStep('phone');
      setTimeout(function () { var p = modal.querySelector('#dcal-phone-input'); if (p) p.focus(); }, 80);
    }
    overlay.classList.add('open');
    document.documentElement.classList.add('dcal-lock');
  }
  // open straight to the phone-binding step for a first-time Google (redirect) user
  function openAuthGooglePhone() {
    if (!overlay) buildModal();
    tmpAvatar = null;
    gotoStep('google');
    overlay.classList.add('open');
    document.documentElement.classList.add('dcal-lock');
    showGooglePhoneStep(null, {});   // null credential -> uses /bind-session (ticket cookie)
  }
  // Handle the ?login=… the server appends when it redirects back from Google.
  function handleLoginRedirect() {
    var q; try { q = new URLSearchParams(window.location.search); } catch (e) { return; }
    var login = q.get('login'); if (!login) return;
    var reason = q.get('reason') || '';
    // strip the params so a refresh doesn't repeat the action
    try {
      q.delete('login'); q.delete('reason');
      var qs = q.toString();
      history.replaceState(null, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
    } catch (e) {}
    if (login === 'success') {
      // session cookie is already set by the server — restore the client's view
      api('GET', '/api/session/me').then(function (s) {
        if (s && s.loggedIn && s.mobile) { if (s.user) cacheServerUser(s.user); loginAs(s.mobile); }
      }).catch(function () {});
    } else if (login === 'google_phone') {
      openAuthGooglePhone();
    } else if (login === 'google_error') {
      openAuth();
      setTimeout(function () {
        showGmsg(reason === 'bad_state'
          ? 'Your sign-in session expired. Please tap Continue with Google again.'
          : 'Google sign-in could not be completed. Please try again.');
      }, 80);
    }
  }
  function closeAuth() {
    if (!overlay) return;
    overlay.classList.remove('open');
    document.documentElement.classList.remove('dcal-lock');
    if (resendTimer) { clearInterval(resendTimer); resendTimer = null; }
    removeOtpPopup();
    pendingAction = null;
  }

  function sendOtp(isResend) {
    var input = modal.querySelector('#dcal-phone-input');
    var num = input.value.replace(/\D/g, '');
    if (!isResend) {
      if (num.length !== 10) { showErr('phone', 'Please enter a valid 10-digit mobile number.'); return; }
      pendingMobile = num;
    }
    genOtp = String(Math.floor(100000 + Math.random() * 900000));
    modal.querySelector('[data-otp-target]').textContent = '+91 ' + pendingMobile;
    modal.querySelectorAll('[data-otp-boxes] input').forEach(function (b) { b.value = ''; });
    gotoStep('otp');
    startResendTimer();
    try { playDing(); } catch (e) {}   // fire inside the click gesture so the browser allows the sound
    // show the code notification IMMEDIATELY (never wait on the network)
    var syncMode = users()[pendingMobile] ? 'login' : 'signup';
    lastOtpMode = syncMode;
    try { showOtpPopup(genOtp, syncMode); } catch (e) {}
    // then refine the login/sign-up wording from the server if it's reachable
    detectMode(pendingMobile).then(function (mode) {
      var msg = document.querySelector('#dcal-otp-pop .dcal-otp-pop__msg');
      if (msg) msg.textContent = 'Code to ' + (mode === 'signup' ? 'sign up' : 'log in') + ' · Don’t share your OTP with anyone';
    });
    if (isResend) toast('New code sent');
  }

  // returning user -> 'login', brand-new phone -> 'signup' (cosmetic; real decision is after OTP)
  function detectMode(mobile) {
    if (users()[mobile]) return Promise.resolve('login');
    return api('GET', '/api/users/' + encodeURIComponent(mobile))
      .then(function () { return 'login'; })
      .catch(function () { return 'signup'; });
  }

  var otpPopTimer = null;   // auto-dismiss timer for the code notification
  function removeOtpPopup() {
    if (otpPopTimer) { clearTimeout(otpPopTimer); otpPopTimer = null; }
    var p = document.getElementById('dcal-otp-pop'); if (p) p.remove();
  }

  // short two-note "ding" chime (generated in code; no audio file needed)
  function playDing() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
      var ctx = new AC();
      if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
      [[880, 0], [1320, 0.12]].forEach(function (n) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = n[0];
        o.connect(g); g.connect(ctx.destination);
        var t = ctx.currentTime + n[1];
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
        o.start(t); o.stop(t + 0.3);
      });
      setTimeout(function () { ctx.close(); }, 800);
    } catch (e) {}
  }

  // Truecaller-style notification (top-right) showing the one-time code (demo — no SMS sent)
  function showOtpPopup(code, mode) {
    removeOtpPopup();
    var action = mode === 'signup' ? 'sign up' : 'log in';
    var pop = el(
      '<div id="dcal-otp-pop" class="dcal-otp-pop" role="dialog" aria-label="Your verification code">' +
        '<button type="button" class="dcal-otp-pop__x" data-otp-pop-x aria-label="Dismiss">&times;</button>' +
        '<div class="dcal-otp-pop__head">' +
          '<span class="dcal-otp-pop__logo"><img src="' + rel('img/dcal-logo.png') + '" alt=""></span>' +
          '<span class="dcal-otp-pop__brand">D’Cal</span>' +
        '</div>' +
        '<div class="dcal-otp-pop__body">' +
          '<div class="dcal-otp-pop__code">' + esc(code) + '</div>' +
          '<p class="dcal-otp-pop__msg">Code to ' + action + ' · Don’t share your OTP with anyone</p>' +
        '</div>' +
        '<button type="button" class="dcal-otp-pop__copy" data-otp-pop-copy>Copy OTP</button>' +
      '</div>'
    );
    document.body.appendChild(pop);
    requestAnimationFrame(function () { pop.classList.add('show'); });

    pop.querySelector('[data-otp-pop-x]').addEventListener('click', removeOtpPopup);
    pop.querySelector('[data-otp-pop-copy]').addEventListener('click', function () {
      var btn = this;
      var done = function () {
        btn.textContent = 'Copied ✓'; btn.classList.add('done');
        var boxes = modal.querySelectorAll('[data-otp-boxes] input');
        code.split('').forEach(function (d, i) { if (boxes[i]) boxes[i].value = d; });
        removeOtpPopup();
        setTimeout(verifyOtp, 200);   // auto-submit after filling
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(done, done);
      } else { done(); }
    });
    // auto-dismiss after 60s (tracked, so a resend's new popup isn't killed by an old timer)
    otpPopTimer = setTimeout(removeOtpPopup, 60000);
  }

  function startResendTimer() {
    var btn = modal.querySelector('[data-act="resend"]');
    var span = modal.querySelector('[data-resend-timer]');
    if (!btn || !span) return;   // never let a missing element break the OTP flow
    var left = 15; btn.disabled = true; span.textContent = left;
    btn.innerHTML = 'Resend in <span data-resend-timer>' + left + '</span>s';
    if (resendTimer) clearInterval(resendTimer);
    resendTimer = setInterval(function () {
      left--;
      if (left <= 0) {
        clearInterval(resendTimer); resendTimer = null;
        btn.disabled = false; btn.textContent = 'Resend OTP';
      } else {
        var s = modal.querySelector('[data-resend-timer]'); if (s) s.textContent = left;
      }
    }, 1000);
  }

  function verifyOtp() {
    var entered = [].slice.call(modal.querySelectorAll('[data-otp-boxes] input')).map(function (b) { return b.value; }).join('');
    if (entered.length !== 6) { showErr('otp', 'Enter the 6-digit OTP.'); return; }
    if (entered !== genOtp) { showErr('otp', 'Incorrect OTP. Please try again.'); return; }
    showErr('otp', '');
    // ask the central server whether this phone is new or returning
    // (falls back to localStorage if the server isn't reachable)
    decideLogin(pendingMobile);
  }

  function createAccount() {
    var name = modal.querySelector('[data-pf-name]').value.trim();
    var email = modal.querySelector('[data-pf-email]').value.trim();
    if (name.length < 2) { showErr('profile', 'Please enter your full name.'); return; }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { showErr('profile', 'Please enter a valid email address.'); return; }
    var u = users();
    u[pendingMobile] = { mobile: pendingMobile, name: name, email: email, avatar: tmpAvatar || '', createdAt: Date.now() };
    saveUsers(u);
    registerOnServer(u[pendingMobile]);   // create in the central database too
    loginAs(pendingMobile);
  }

  function loginAs(mobile) {
    write(K_SESSION, mobile);
    track('CompleteRegistration', {});   // every real sign-in comes through here; a page load's resume does not
    // track login activity for the admin dashboard
    var all = users();
    if (all[mobile]) { all[mobile].logins = (all[mobile].logins || 0) + 1; all[mobile].lastLogin = Date.now(); saveUsers(all); }
    updateHeader();
    updateCartBubbles();
    pullOrders(mobile);   // bring this customer's orders from the central DB to this device
    loadWallet().then(function () { if (coVoiceStep() === 'cart') renderCartPage(); });
    var fn = pendingAction; pendingAction = null;   // capture before closeAuth() clears it
    closeAuth();
    var user = currentUser();
    toast('Welcome' + (user && user.name ? ', ' + user.name.split(' ')[0] : '') + '!');
    if (fn) setTimeout(fn, 350);
  }

  function logout() {
    api('POST', '/api/logout').catch(function () {});   // clear the server session cookie
    LS.removeItem(K_SESSION);
    walletState.balance = 0; walletState.loaded = false; walletState.asked = false;
    updateHeader();
    updateCartBubbles();   // guest -> empty cart -> bubble hidden
    closeDrawer();
    toast('Logged out');
  }

  /* ====================================================
     PROFILE DRAWER
     ==================================================== */
  var drawer, drawerBackdrop;
  var IC = {
    user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    bag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>',
    heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>',
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4Z"/></svg>',
    pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>',
    wallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/></svg>',
    logout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>',
    chev: '<svg class="dcal-chev" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
    back: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>'
  };

  function avatarMarkup(user, cls) {
    if (user && user.avatar) return '<span class="' + cls + '"><img src="' + esc(user.avatar) + '" alt=""></span>';
    return '<span class="' + cls + '">' + esc(initials(user && user.name)) + '</span>';
  }

  function buildDrawer() {
    drawerBackdrop = el('<div class="dcal-overlay" id="dcal-drawer-bd" style="background:rgba(3,4,94,.3);z-index:10000"></div>');
    drawer = el('<aside class="dcal-drawer" id="dcal-drawer" aria-label="Your account"></aside>');
    document.body.appendChild(drawerBackdrop);
    document.body.appendChild(drawer);
    drawerBackdrop.addEventListener('click', closeDrawer);
  }

  function renderDrawer() {
    var u = currentUser(); if (!u) return;
    drawer.innerHTML =
      '<div class="dcal-dhead">' +
        '<button class="dcal-x" data-dcal-dclose aria-label="Close" style="top:18px;right:18px">' + ICON_X + '</button>' +
        '<div class="dcal-dhead__av">' + (u.avatar ? '<img src="' + esc(u.avatar) + '" alt="">' : esc(initials(u.name))) + '</div>' +
        '<p class="dcal-dhead__name">' + esc(u.name) + '</p>' +
        '<p class="dcal-dhead__meta">' + (u.mobile ? '+91 ' + esc(u.mobile) : esc(u.email)) + '</p>' +
      '</div>' +
      '<div class="dcal-dbody" data-dbody>' +
        '<button class="dcal-mi" data-go="edit">' + IC.edit + ' Edit Profile ' + IC.chev + '</button>' +
        (magicOn() ? '' : '<button class="dcal-mi" data-go="addresses">' + IC.pin + ' My Addresses ' + IC.chev + '</button>') +
        '<button class="dcal-mi" data-go="orders">' + IC.bag + ' My Orders ' + IC.chev + '</button>' +
        '<button class="dcal-mi" data-act="wallet">' + IC.wallet + ' My Wallet' + walletBadge() + ' ' + IC.chev + '</button>' +
        '<button class="dcal-mi" data-act="wishlist">' + IC.heart + ' Wishlist ' + IC.chev + '</button>' +
        '<button class="dcal-mi dcal-mi--danger" data-act="logout">' + IC.logout + ' Logout</button>' +
      '</div>';
    drawer.querySelector('[data-dcal-dclose]').addEventListener('click', closeDrawer);
    drawer.querySelectorAll('[data-go]').forEach(function (b) {
      b.addEventListener('click', function () { openSub(b.getAttribute('data-go')); });
    });
    var dWallet = drawer.querySelector('[data-act="wallet"]');
    if (dWallet) dWallet.addEventListener('click', function () { location.href = '/wallet'; });
    var dWish = drawer.querySelector('[data-act="wishlist"]');
    if (dWish) dWish.addEventListener('click', function () { location.href = '/wishlist'; });
    drawer.querySelector('[data-act="logout"]').addEventListener('click', logout);
  }

  function openProfile(sub) {
    if (!drawer) buildDrawer();
    renderDrawer();
    drawerBackdrop.classList.add('open');
    drawer.classList.add('open');
    document.documentElement.classList.add('dcal-lock');
    if (sub) setTimeout(function () { openSub(sub); }, 80);
  }
  function closeDrawer() {
    if (!drawer) return;
    drawer.classList.remove('open');
    drawerBackdrop.classList.remove('open');
    document.documentElement.classList.remove('dcal-lock');
  }

  function openSub(which) {
    var body = drawer.querySelector('[data-dbody]');
    var view = el('<div class="dcal-sub-view"></div>');
    var title = which === 'edit' ? 'Edit Profile' : which === 'addresses' ? 'My Addresses' : 'My Orders';
    view.innerHTML =
      '<div class="dcal-shead"><button class="dcal-sback" aria-label="Back">' + IC.back + '</button><h3 class="dcal-stitle">' + title + '</h3></div>' +
      '<div class="dcal-sbody" data-sbody></div>';
    body.appendChild(view);
    var sbody = view.querySelector('[data-sbody]');
    if (which === 'edit') renderEdit(sbody);
    else if (which === 'addresses') renderAddresses(sbody);
    else {
      renderOrders(sbody);                 // show the cached list instantly…
      var om = sessionMobile();            // …then refresh from the server so admin
      if (om) Promise.all([pullOrders(om), loadWallet()]).then(function () {   // status changes & deletions show up
        if (sbody.isConnected) renderOrders(sbody);   // (the wallet decides whether a kit order may still be cancelled)
      });
    }
    view.querySelector('.dcal-sback').addEventListener('click', function () {
      view.classList.remove('open');
      setTimeout(function () { view.remove(); }, 380);
    });
    requestAnimationFrame(function () { view.classList.add('open'); });
  }

  function renderEdit(box) {
    var u = currentUser();
    box.innerHTML =
      '<div class="dcal-avwrap">' +
        '<div class="dcal-av" data-e-av>' + (u.avatar ? '<img src="' + esc(u.avatar) + '" alt="">' : esc(initials(u.name))) + '</div>' +
        '<label>Change photo<input type="file" accept="image/*" data-e-file></label>' +
      '</div>' +
      '<label class="dcal-label">Full name</label><input class="dcal-input" data-e-name value="' + esc(u.name) + '">' +
      '<label class="dcal-label">Email address</label><input class="dcal-input" type="email" data-e-email value="' + esc(u.email) + '"' + (u.provider === 'google' ? ' disabled style="background:#F8FAFC;color:#94A3B8"' : '') + '>' +
      (u.mobile
        ? '<label class="dcal-label">Mobile number</label><input class="dcal-input" value="+91 ' + esc(u.mobile) + '" disabled style="background:#F8FAFC;color:#94A3B8">'
        : '<label class="dcal-label">Signed in with</label><input class="dcal-input" value="Google" disabled style="background:#F8FAFC;color:#94A3B8">') +
      '<div class="dcal-err" data-err-edit></div>' +
      '<button class="dcal-btn" data-e-save>Save changes</button>';
    var newAvatar = u.avatar || '';
    box.querySelector('[data-e-file]').addEventListener('change', function () {
      var f = this.files[0]; if (!f) return;
      var r = new FileReader();
      r.onload = function () { newAvatar = r.result; box.querySelector('[data-e-av]').innerHTML = '<img src="' + newAvatar + '" alt="">'; };
      r.readAsDataURL(f);
    });
    box.querySelector('[data-e-save]').addEventListener('click', function () {
      var name = box.querySelector('[data-e-name]').value.trim();
      var email = box.querySelector('[data-e-email]').value.trim();
      var err = box.querySelector('[data-err-edit]');
      if (name.length < 2) { err.textContent = 'Please enter your name.'; err.classList.add('show'); return; }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { err.textContent = 'Please enter a valid email.'; err.classList.add('show'); return; }
      var all = users();
      all[u.mobile].name = name; all[u.mobile].email = email; all[u.mobile].avatar = newAvatar;
      saveUsers(all);
      syncProfile(u.mobile);   // mirror to the central database
      updateHeader(); renderDrawer(); toast('Profile updated');
    });
  }

  /* ---------- My Addresses (view / add / edit / delete / default) ---------- */
  function renderAddresses(box) {
    var list = getAddresses();
    if (!list.length) {
      box.innerHTML =
        '<div class="dcal-empty" style="padding-bottom:8px">' + IC.pin + '<p>No saved addresses yet.</p></div>' +
        '<button class="dcal-btn" data-addr-new style="margin-top:4px">+ Add a new address</button>';
      box.querySelector('[data-addr-new]').addEventListener('click', function () { renderAddressForm(box, null); });
      return;
    }
    box.innerHTML = list.map(function (a) {
      return '<div class="dcal-addr-row' + (isDefaultAddress(a.id) ? ' is-default' : '') + '">' +
        '<div class="dcal-addr-row__top">' +
          '<p class="dcal-addr-name" style="margin:0">' + esc(a.name) + ' · ' + esc(a.phone) +
            (isDefaultAddress(a.id) ? ' <span class="dcal-addr-tag">Default</span>' : '') + '</p>' +
        '</div>' +
        '<p class="dcal-addr-lines" style="margin:6px 0 10px">' + addressLines(a) + '</p>' +
        '<div class="dcal-addr-rowacts">' +
          (isDefaultAddress(a.id) ? '' : '<button class="dcal-link-btn" data-addr-default="' + esc(a.id) + '">Set as default</button>') +
          '<button class="dcal-link-btn" data-addr-edit="' + esc(a.id) + '">Edit</button>' +
          '<button class="dcal-link-btn dcal-link-btn--danger" data-addr-del="' + esc(a.id) + '">Delete</button>' +
        '</div>' +
      '</div>';
    }).join('') + '<button class="dcal-btn" data-addr-new style="margin-top:6px">+ Add a new address</button>';

    box.querySelector('[data-addr-new]').addEventListener('click', function () { renderAddressForm(box, null); });
    box.querySelectorAll('[data-addr-edit]').forEach(function (b) {
      b.addEventListener('click', function () { renderAddressForm(box, b.getAttribute('data-addr-edit')); });
    });
    box.querySelectorAll('[data-addr-default]').forEach(function (b) {
      b.addEventListener('click', function () { setDefaultAddress(b.getAttribute('data-addr-default')); renderAddresses(box); toast('Default address updated'); });
    });
    box.querySelectorAll('[data-addr-del]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!window.confirm('Delete this address?')) return;
        deleteAddress(b.getAttribute('data-addr-del')); renderAddresses(box); toast('Address removed');
      });
    });
  }

  function renderAddressForm(box, editId) {
    var existing = editId ? getAddressById(editId) : null;
    box.innerHTML =
      '<h4 class="dcal-co-h" style="font-size:16px;margin:0 0 14px">' + (existing ? 'Edit address' : 'Add a new address') + '</h4>' +
      addressFormHTML(existing, 'drawer') +
      '<div style="display:flex;gap:10px;margin-top:8px">' +
        '<button class="dcal-btn dcal-addr-save">Save address</button>' +
        '<button type="button" class="dcal-link-btn dcal-addr-cancel" style="white-space:nowrap">Cancel</button>' +
      '</div>';
    wireAddressForm('drawer');
    box.querySelector('.dcal-addr-cancel').addEventListener('click', function () { renderAddresses(box); });
    box.querySelector('.dcal-addr-save').addEventListener('click', function () {
      var addr = readAddressForm('drawer');
      var err = box.querySelector('[data-addr-err]');
      var msg = validateAddress(addr);
      if (msg) { err.textContent = msg; return; }
      saveAddress(addr);
      renderAddresses(box);
      toast(existing ? 'Address updated' : 'Address saved');
    });
  }

  function renderOrders(box) {
    var list = orders();
    if (!list.length) {
      box.innerHTML = '<div class="dcal-empty">' + IC.bag + '<p>You haven’t placed any orders yet.</p><a class="dcal-btn" href="' + rel('html/collection.html') + '" style="text-decoration:none">Start shopping</a></div>';
      return;
    }
    box.innerHTML = list.map(function (o, idx) {
      var st = o.status || 'Confirmed';
      return '<div class="dcal-order">' +
        '<button type="button" class="dcal-order__head" data-ord="' + idx + '">' +
          (o.image ? '<img src="' + esc(o.image) + '" alt="">' : '') +
          '<div class="dcal-order__main">' +
            '<p class="dcal-card__t">' + esc(o.title || ('Order #' + o.id)) + '</p>' +
            '<p class="dcal-card__s">Order #' + esc(o.id) + ' · ' + fmtDateTime(o.date) + '</p>' +
            '<p class="dcal-card__s">' + esc(o.total || '') + ' · <span class="dcal-order__badge dcal-order__badge--' + statusSlug(st) + '">' + esc(st) + '</span></p>' +
          '</div>' +
          '<span class="dcal-order__chev">' + IC.chev + '</span>' +
        '</button>' +
        '<div class="dcal-order__detail" data-ord-detail="' + idx + '" hidden>' + orderDetailHTML(o) + '</div>' +
      '</div>';
    }).join('');

    box.querySelectorAll('[data-ord]').forEach(function (btn) {
      var idx = btn.getAttribute('data-ord');
      var detail = box.querySelector('[data-ord-detail="' + idx + '"]');
      if (!detail) return;
      btn.addEventListener('click', function () {
        var open = !detail.hasAttribute('hidden');
        if (open) { detail.setAttribute('hidden', ''); btn.classList.remove('open'); }
        else { detail.removeAttribute('hidden'); btn.classList.add('open'); }
      });
    });

    // ---- cancel-order wiring ----
    box.querySelectorAll('[data-cancel-open]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-cancel-open');
        var panel = box.querySelector('[data-cancel-panel="' + id + '"]');
        if (panel) { panel.removeAttribute('hidden'); b.setAttribute('hidden', ''); }
      });
    });
    box.querySelectorAll('[data-cancel-close]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-cancel-close');
        var panel = box.querySelector('[data-cancel-panel="' + id + '"]');
        var opener = box.querySelector('[data-cancel-open="' + id + '"]');
        if (panel) panel.setAttribute('hidden', '');
        if (opener) opener.removeAttribute('hidden');
      });
    });
    box.querySelectorAll('[data-cancel-confirm]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-cancel-confirm');
        var sel = box.querySelector('[data-cancel-reason="' + id + '"]');
        var reason = sel ? sel.value : '';
        if (!window.confirm('Are you sure you want to cancel this order? This cannot be undone.')) return;
        doCancelOrder(id, reason, box);
      });
    });
  }

  var CANCEL_REASONS = [
    'Ordered by mistake', 'Found a better price elsewhere', 'Delivery is taking too long',
    'Want to change address or payment', 'Item no longer needed', 'Other'
  ];
  function orderCancellable(o) { var s = o.status || 'Confirmed'; return s === 'Confirmed' || s === 'Processing'; }
  // a kit order whose ₹500 the wallet no longer holds (known only once the wallet has loaded)
  function kitCreditSpent(o) { return o.walletCredit > 0 && walletState.loaded && walletState.balance < o.walletCredit; }

  function cancelLocalOrder(orderId, reason) {
    var list = orders();
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].id) === String(orderId)) {
        list[i].status = 'Cancelled';
        list[i].cancelReason = reason;
        list[i].cancelledAt = Date.now();
        list[i].refundStatus = list[i].paid ? 'Refund initiated' : 'No payment taken';
        break;
      }
    }
    saveOrders(list);
  }
  function doCancelOrder(orderId, reason, box) {
    cancelLocalOrder(orderId, reason);              // update this device immediately
    toast('Order cancelled');
    var m = sessionMobile();
    api('PUT', '/api/orders/' + encodeURIComponent(orderId) + '/cancel',
      { mobile: m, reason: reason })                // sync to the central DB
      .then(function () { loadWallet(); }, function (e) {
        // a refusal about the wallet (a kit whose ₹500 is spent): the server's
        // copy stands, so say why and show the order as it really is
        if (!(e && /wallet/i.test(e.message || ''))) return;
        toast(e.message);
        if (m) pullOrders(m).then(function () { if (box.isConnected) renderOrders(box); });
      });
    renderOrders(box);
  }

  function orderDetailHTML(o) {
    var html = '';
    if (o.items && o.items.length) {
      html += '<div class="dcal-order__sec"><h4 class="dcal-order__h4">Items</h4>' +
        o.items.map(function (it) {
          return '<div class="dcal-order__item"><span>' + esc(it.title) + ' × ' + (Number(it.qty) || 1) + '</span>' +
            '<b>' + money(priceNum(it.price) * (it.qty || 1)) + '</b></div>';
        }).join('') + '</div>';
    }
    if (o.address && o.address.line) {
      var a = o.address;
      html += '<div class="dcal-order__sec"><h4 class="dcal-order__h4">Delivery address</h4>' +
        '<p class="dcal-order__addr"><b>' + esc(a.name || '') + '</b>' + (a.phone ? ' · ' + esc(a.phone) : '') + '<br>' +
        [a.line, [a.city, a.state].filter(Boolean).join(', '), a.pincode, a.landmark ? 'Landmark: ' + a.landmark : '']
          .filter(Boolean).map(esc).join('<br>') + '</p></div>';
    }
    if (o.discount > 0) {
      html += '<div class="dcal-order__sec dcal-order__sec--row"><h4 class="dcal-order__h4" style="margin:0">Discount</h4>' +
        '<span class="dcal-order__pay" style="color:#0B6E4F">−' + money(o.discount) + (o.coupon ? ' (' + esc(o.coupon) + ')' : '') + '</span></div>';
    }
    if (o.shipping > 0) {
      html += '<div class="dcal-order__sec dcal-order__sec--row"><h4 class="dcal-order__h4" style="margin:0">Delivery</h4>' +
        '<span class="dcal-order__pay">' + money(o.shipping) + '</span></div>';
    }
    if (o.walletUsed > 0) {
      html += '<div class="dcal-order__sec dcal-order__sec--row"><h4 class="dcal-order__h4" style="margin:0">D’Cal wallet</h4>' +
        '<span class="dcal-order__pay" style="color:#0B6E4F">−' + money(o.walletUsed) + '</span></div>';
    }
    if (o.walletCredit > 0 && o.status !== 'Cancelled') {
      html += '<div class="dcal-order__sec dcal-order__sec--row"><h4 class="dcal-order__h4" style="margin:0">Wallet credit</h4>' +
        '<a class="dcal-order__pay" href="/wallet" style="color:#0B6E4F">+' + money(o.walletCredit) + ' added</a></div>';
    }
    if (o.payment) {
      html += '<div class="dcal-order__sec dcal-order__sec--row"><h4 class="dcal-order__h4" style="margin:0">Payment</h4>' +
        '<span class="dcal-order__pay">' + esc(o.payment) + (o.paid ? ' · Paid ✓' : '') + '</span></div>';
    }
    html += '<div class="dcal-order__sec">' +
      '<a class="dcal-order__track" href="' + rel('track-order') + '?order=' + encodeURIComponent(o.id) + '">' +
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h11l3 4v6h-2"/><path d="M3 7v10h2"/><circle cx="7.5" cy="17.5" r="1.8"/><circle cx="16.5" cy="17.5" r="1.8"/></svg>' +
        'Track order' +
      '</a></div>';
    if ((o.status || '') === 'Cancelled') {
      html += '<div class="dcal-order__sec dcal-cancel-info"><h4 class="dcal-order__h4">Cancellation</h4>' +
        '<p class="dcal-order__addr">Status: <b style="color:#DC2626">Cancelled</b>' +
        (o.cancelReason ? '<br>Reason: ' + esc(o.cancelReason) : '') +
        (o.refundStatus ? '<br>Refund: <b>' + esc(o.refundStatus) + '</b>' : '') + '</p></div>';
    } else if (orderCancellable(o) && kitCreditSpent(o)) {
      // server.js refuses it too: cancelling would hand the kit, and its ₹500, out again
      html += '<div class="dcal-order__sec"><p class="dcal-cancel-note" style="margin:0">The ' + rupees(o.walletCredit) +
        ' wallet credit from this Demo Kit has been used, so this order can no longer be cancelled.</p></div>';
    } else if (orderCancellable(o)) {
      html += '<div class="dcal-order__sec">' +
        '<button type="button" class="dcal-link-btn dcal-link-btn--danger" data-cancel-open="' + esc(o.id) + '">Cancel this order</button>' +
        '<div class="dcal-cancel-panel" data-cancel-panel="' + esc(o.id) + '" hidden>' +
          '<label class="dcal-label" style="margin:10px 0 6px">Why are you cancelling?</label>' +
          '<select class="dcal-input" style="margin-bottom:12px" data-cancel-reason="' + esc(o.id) + '">' +
            CANCEL_REASONS.map(function (r) { return '<option>' + esc(r) + '</option>'; }).join('') +
          '</select>' +
          '<div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">' +
            '<button type="button" class="dcal-btn dcal-btn--danger" data-cancel-confirm="' + esc(o.id) + '" style="width:auto;padding-left:22px;padding-right:22px">Confirm cancellation</button>' +
            '<button type="button" class="dcal-link-btn" data-cancel-close="' + esc(o.id) + '">Keep order</button>' +
          '</div>' +
          '<p class="dcal-cancel-note">' + (o.paid ? 'Your payment will be refunded in 5–7 business days.' : 'No payment was taken (Cash on Delivery).') +
            (o.walletUsed > 0 ? ' The ' + rupees(o.walletUsed) + ' paid from your wallet goes back into it.' : '') +
            (o.walletCredit > 0 ? ' The ' + rupees(o.walletCredit) + ' this order added to your wallet will be taken back.' : '') + '</p>' +
        '</div></div>';
    }
    return html;
  }

  /* resolve a root-relative path from the current page depth */
  function rel(rootPath) {
    // return an ABSOLUTE, clean path so links work from any URL depth
    // (/product/<slug>, /campus/, /html/… all resolve the same).
    var p = String(rootPath).replace(/^html\//, '').replace(/\.html$/, '');
    return '/' + (p === 'index' ? '' : p);
  }

  /* ====================================================
     HEADER INTEGRATION
     ==================================================== */
  var CARET = '<svg class="dcal-acct-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  var PERSON_ICON = '<svg class="icon dcal-acct-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.4"/><path d="M5.5 20a6.5 6.5 0 0 1 13 0"/></svg>';

  // wishlist lives in the account menu now (device-local; works logged-in or not)
  function wishCount() { try { return (JSON.parse(localStorage.getItem('dcal_wishlist') || '[]') || []).length; } catch (e) { return 0; } }
  // the balance beside "My Wallet", once the server has said what it is
  function walletBadge() { return walletState.balance > 0 ? '<span class="dcal-acct-badge dcal-acct-badge--wallet">' + rupees(walletState.balance) + '</span>' : ''; }
  function wishItem() {
    var n = wishCount();
    return '<button class="dcal-acct-item" data-ai="wishlist">' + IC.heart + ' Wishlist' + (n ? '<span class="dcal-acct-badge">' + n + '</span>' : '') + '</button>';
  }

  function renderAcctMenu(menu) {
    var u = currentUser();
    if (u) {
      menu.innerHTML =
        '<div class="dcal-acct-menu__greet"><b>' + esc(u.name) + '</b><span>+91 ' + esc(u.mobile) + '</span></div>' +
        '<button class="dcal-acct-item" data-ai="profile">' + IC.user + ' My Profile</button>' +
        (magicOn() ? '' : '<button class="dcal-acct-item" data-ai="addresses">' + IC.pin + ' My Addresses</button>') +
        '<button class="dcal-acct-item" data-ai="orders">' + IC.bag + ' My Orders</button>' +
        '<button class="dcal-acct-item" data-ai="wallet">' + IC.wallet + ' My Wallet' + walletBadge() + '</button>' +
        wishItem() +
        '<button class="dcal-acct-item dcal-acct-item--danger" data-ai="logout">' + IC.logout + ' Logout</button>';
    } else {
      menu.innerHTML =
        '<div class="dcal-acct-menu__signup"><span>New customer?</span><button data-ai="signup">Sign Up</button></div>' +
        '<button class="dcal-acct-item" data-ai="login">' + IC.user + ' Login</button>' +
        '<button class="dcal-acct-item" data-ai="orders">' + IC.bag + ' My Orders</button>' +
        wishItem();
    }
  }

  function updateHeader() {
    var icons = document.querySelectorAll('.header__icon--account');
    var u = currentUser();
    icons.forEach(function (a) {
      var wrap = a.closest('.dcal-acct');
      // one-time: wrap icon in a flex trigger + build the dropdown
      if (!wrap) {
        wrap = document.createElement('div'); wrap.className = 'dcal-acct';
        a.parentNode.insertBefore(wrap, a);
        var trigger = document.createElement('div'); trigger.className = 'dcal-acct-trigger';
        wrap.appendChild(trigger);
        trigger.appendChild(a);                                  // icon anchor
        var label = document.createElement('span'); label.className = 'dcal-acct-label'; trigger.appendChild(label);
        trigger.appendChild(el(CARET));                          // caret as sibling
        var menu = document.createElement('div'); menu.className = 'dcal-acct-menu'; wrap.appendChild(menu);
        a._dcalLabel = label; a._dcalMenu = menu;

        var hideTimer;
        wrap.addEventListener('mouseenter', function () {
          if (window.innerWidth < 990) return;
          clearTimeout(hideTimer); renderAcctMenu(menu); wrap.classList.add('open');
        });
        wrap.addEventListener('mouseleave', function () {
          hideTimer = setTimeout(function () { wrap.classList.remove('open'); }, 160);
        });
        trigger.addEventListener('click', function (e) {
          e.preventDefault();
          if (window.innerWidth < 990) { isLoggedIn() ? openProfile() : openAuth(); return; }
          if (isLoggedIn()) { renderAcctMenu(menu); wrap.classList.toggle('open'); }
          else openAuth();
        });
        menu.addEventListener('click', function (e) {
          var it = e.target.closest('[data-ai]'); if (!it) return;
          wrap.classList.remove('open');
          var act = it.getAttribute('data-ai');
          if (act === 'logout') logout();
          else if (act === 'profile') openProfile();
          else if (act === 'addresses') isLoggedIn() ? openProfile('addresses') : openAuth();
          else if (act === 'orders') isLoggedIn() ? openProfile('orders') : openAuth();
          else if (act === 'wishlist') location.href = '/wishlist';
          else if (act === 'wallet') location.href = '/wallet';
          else openAuth(); // login / signup
        });
      }

      // refresh visible label and icon/avatar
      var svgWrap = a.querySelector('.svg-wrapper');
      var label = a._dcalLabel;
      var vh = a.querySelector('.visually-hidden');

      if (u) {
        if (svgWrap) svgWrap.innerHTML = u.avatar ? '<span class="dcal-avatar-btn"><img src="' + esc(u.avatar) + '" alt=""></span>' : '<span class="dcal-avatar-btn">' + esc(initials(u.name)) + '</span>';
        if (label) label.textContent = (u.name || 'Account').split(' ')[0];
        if (vh) vh.textContent = 'Your account';
        a.setAttribute('title', u.name);
      } else {
        if (svgWrap) svgWrap.innerHTML = PERSON_ICON;
        if (label) label.textContent = 'Login';
        if (vh) vh.textContent = 'Login / Sign up';
        a.setAttribute('title', 'Login / Sign up');
      }
    });
    paintWalletIcon();
  }

  // The wallet in the header, between the profile and the cart, its balance on
  // the icon. Signed in only: signed out there is no wallet to show. It is put
  // in from here because every page carries its own copy of the header.
  function paintWalletIcon() {
    var on = isLoggedIn();
    document.querySelectorAll('.header__icon--cart').forEach(function (cart) {
      var w = cart.parentNode.querySelector('.dcal-wallet-ico');
      if (!on) { if (w) w.parentNode.removeChild(w); return; }
      if (!w) {
        w = el('<a href="/wallet" class="dcal-wallet-ico">' + IC.wallet + '<span class="dcal-wallet-amt" hidden></span></a>');
        cart.parentNode.insertBefore(w, cart);
      }
      var amt = w.querySelector('.dcal-wallet-amt'), known = walletState.loaded;
      amt.textContent = known ? rupees(walletState.balance) : '';
      amt.hidden = !known;                                  // no guessed ₹0 before the server has said
      w.setAttribute('aria-label', 'My wallet' + (known ? ', balance ' + rupees(walletState.balance) : ''));
      w.title = 'My wallet' + (known ? ': ' + rupees(walletState.balance) : '');
    });
  }

  // close the account dropdown when clicking elsewhere
  document.addEventListener('click', function (e) {
    if (e.target.closest('.dcal-acct')) return;
    document.querySelectorAll('.dcal-acct.open').forEach(function (w) { w.classList.remove('open'); });
  });

  /* ====================================================
     GATING — actions that require login
     ==================================================== */
  var GATES = [
    { sel: '[data-pp-atc], button[name="add"], .product-form__submit, [data-dcal-gate="cart"]', action: 'cart' },
    { sel: '[data-pp-buynow], button[name="checkout"], [name="checkout"], #checkout, .cart__checkout-button, [data-dcal-gate="checkout"]', action: 'checkout' }
  ];

  function matchGate(target) {
    for (var i = 0; i < GATES.length; i++) {
      if (target.closest(GATES[i].sel)) return GATES[i];
    }
    return null;
  }

  // capture-phase interception so we beat the page's own (dead) form submit
  document.addEventListener('click', function (e) {
    var gate = matchGate(e.target);
    if (!gate) return;
    e.preventDefault(); e.stopImmediatePropagation();
    var run = gate.action === 'checkout' ? doBuyNow : doAddToCart;
    if (slugOnThisPage() === FREE_KIT) run = gate.action === 'checkout' ? buyFreeKitNow : orderFreeKit;   // one per customer, checked first
    if (!isLoggedIn()) { pendingAction = run; openAuth(); }
    else run();
  }, true);

  /* ---------- FREE DEMO KIT (its own page, /product/demo-kit) ----------
     ₹0 in the catalog (MRP ₹100, 100% off), ordered on its own like any product,
     but ONE per customer (server.js kitProblem is the rule). Sign-in comes first,
     so the claim has a phone number to belong to. This device's own orders are
     checked too, which is all there is to go on when the server has no order
     database. */
  var FREE_KIT = 'demo-kit';
  var KIT_CLAIMED = 'You have already claimed your free Demo Kit. It is one per customer.';
  function isFreeKit(it) { return !!it && (it.slug === FREE_KIT || it.id === FREE_KIT); }
  function kitClaimedHere() {
    return orders().some(function (o) { return o.status !== 'Cancelled' && (o.items || []).some(isFreeKit); });
  }
  function kitCheck() {
    if (kitClaimedHere()) return Promise.resolve({ ok: false, reason: KIT_CLAIMED });
    return api('POST', '/api/demo-kit/check', { mobile: sessionMobile() }).catch(function () { return { ok: true }; });
  }
  // -> Promise<{ok, reason}>: the kit is in the cart, or why not. Stays on the
  // page, so the voice assistant can finish her sentence before the cart opens.
  function kitAdd() {
    if (findInCart(cartGet(), FREE_KIT) > -1) return Promise.resolve({ ok: true });   // already in
    return kitCheck().then(function (r) {
      if (!r || !r.ok) { var why = (r && r.reason) || KIT_CLAIMED; toast(why); return { ok: false, reason: why }; }
      return itemFor(FREE_KIT, 1).then(function (p) {
        if (!p) { toast('Sorry, the Demo Kit is not available right now.'); return { ok: false, reason: 'unavailable' }; }
        var cart = cartGet(); cart.push(p); cartSave(cart); updateCartBubbles();
        trackItems('AddToCart', [p]);
        toast('Free Demo Kit added ✓');
        return { ok: true };
      });
    });
  }
  function orderFreeKit() {
    if (findInCart(cartGet(), FREE_KIT) > -1) { location.href = '/cart'; return; }   // already in: just show it
    kitAdd().then(function (r) { if (r.ok) setTimeout(function () { location.href = '/cart'; }, 500); });
  }
  // its page's "Buy it now": doBuyNow's straight-to-checkout, after the same check
  function buyFreeKitNow() {
    kitAdd().then(function (r) {
      if (!r.ok) return;
      try { sessionStorage.setItem('dcal_buynow', '1'); } catch (e) {}
      location.href = '/cart';
    });
  }
  // the kit alone ships for ₹99 and is paid online (server.js shippingFor); with
  // a paid product it travels in the same box, free
  function kitOnly(cart) { cart = cart || cartGet(); return cart.length > 0 && cart.every(isFreeKit); }

  /* ---------- THE D'CAL WALLET (server.js walletOf) ----------
     For now only ordering the kit puts money in it (₹500); it comes off, whole,
     an order of ₹3,499 or more. The numbers below are the server's, repeated so
     the cart can draw before /api/wallet answers; its answer replaces them.
     Signed out, or with no database behind the site, the balance stays 0 and
     nothing changes. */
  // loaded = the server answered; asked = it was asked at least once (a site
  // with no database answers 503 every time, so the cart asks only once)
  var walletState = { balance: 0, credit: 500, minOrder: 3499, kitShipping: 99, kitClaimed: false, history: [], loaded: false, asked: false };
  // the one sentence that states the rule — said in the "Use wallet" option only
  // (walletNoteHTML), never where the ₹500 is promised or shown
  function walletRule() { return 'Minimum order of ' + rupees(walletState.minOrder) + ' to avail ' + rupees(walletState.balance || walletState.credit) + ' off.'; }
  var walletWait = null;
  function loadWallet() {
    if (!isLoggedIn()) { walletState.balance = 0; walletState.loaded = false; return Promise.resolve(walletState); }
    walletState.asked = true;
    if (walletWait) return walletWait;
    walletWait = api('GET', '/api/wallet').then(function (w) {
      walletState.balance = Number(w.balance) || 0;
      if (w.credit) walletState.credit = w.credit;
      if (w.minOrder) walletState.minOrder = w.minOrder;
      if (w.kitShipping) walletState.kitShipping = w.kitShipping;
      walletState.kitClaimed = !!w.kitClaimed;
      walletState.history = w.history || [];
      walletState.loaded = true;
      paintWalletIcon();                                  // the balance on the header icon
    }).catch(function () {}).then(function () { walletWait = null; return walletState; });
    return walletWait;
  }

  /* ---------- telling Meta about each step (js/tracking.js DcalTrack, server/meta.js) ----------
     ViewContent (a product page), AddToCart, InitiateCheckout (the address
     step), AddPaymentInfo (Razorpay opens), CompleteRegistration (signed in)
     and Purchase (the order saved). Each goes to the pixel and, with the same
     event_id, to the server, which sends Meta its own copy. Never in the way:
     no tracking script, no event, and the shop carries on. */
  function track(name, params, opts) { try { if (window.DcalTrack) window.DcalTrack.event(name, params, opts); } catch (e) {} }
  // cart lines as the server prices them: slug, qty, today's catalog price
  function metaLines(items) {
    return (items || []).map(function (it) {
      var slug = catalogSlug(it) || (it && (it.slug || it.id)) || '';
      var p = CATALOG && CATALOG[slug];
      return { slug: slug, qty: Math.max(1, Math.min(99, parseInt(it && it.qty, 10) || 1)),
               price: p && typeof p.price === 'number' ? p.price : priceNum(it && it.price) };
    }).filter(function (l) { return !!l.slug; });
  }
  // what it would cost before any coupon or wallet: the Demo Kit alone is its
  // ₹99 delivery, the same figure the server sends (server.js /api/meta/event)
  function metaValue(lines) {
    var v = lines.reduce(function (s, l) { return s + l.price * l.qty; }, 0);
    if (lines.length && lines.every(function (l) { return l.slug === FREE_KIT; })) v += walletState.kitShipping;
    return v;
  }
  function metaParams(lines, value) {
    var ids = [];
    lines.forEach(function (l) { if (ids.indexOf(l.slug) < 0) ids.push(l.slug); });
    return {
      content_ids: ids, content_type: 'product',
      contents: lines.map(function (l) { return { id: l.slug, quantity: l.qty, item_price: l.price }; }),
      num_items: lines.reduce(function (n, l) { return n + l.qty; }, 0),
      value: value, currency: 'INR'
    };
  }
  // opts.value overrides the worked-out value; opts.razorpayOrderId rides along to the server
  function trackItems(name, items, opts) {
    opts = opts || {};
    var lines = metaLines(items);
    if (!lines.length) return;
    track(name, metaParams(lines, opts.value != null ? opts.value : metaValue(lines)), {
      items: lines.map(function (l) { return { slug: l.slug, qty: l.qty }; }),
      razorpayOrderId: opts.razorpayOrderId
    });
  }
  // The browser's Purchase, its event_id the order number. The server sends its
  // own when it saves the order (server/meta.js purchase), on the same rule:
  // paid online, or Cash on Delivery placed. A payment not confirmed is not a sale yet.
  function trackPurchase(saved, items) {
    if (!saved || !saved.orderId) return;
    var kind = saved.paid ? 'online'
      : /cash on delivery|\bcod\b/i.test(saved.payment || '') ? 'cod'
      : !(Number(saved.totalNum) > 0) ? 'free' : '';
    if (!kind) return;
    var lines = metaLines(saved.items && saved.items.length ? saved.items : items);
    var p = metaParams(lines, Number(saved.totalNum) || 0);
    p.order_id = saved.orderId;
    p.kit = lines.some(function (l) { return l.slug === FREE_KIT; });
    p.wallet_used = Number(saved.walletUsed) || 0;
    p.payment = kind;
    track('Purchase', p, { id: saved.orderId, browserOnly: true });
  }

  /* ====================================================
     CART + CHECKOUT (client-side, static demo)
     ==================================================== */
  // read product details from the current product page
  function pageProduct() {
    // the catalog slug is the STABLE identity — the server prices by it, so a
    // wrong/struck scraped price can't change what's actually charged. Read it from
    // the clean path (/product/<slug>) or the legacy ?id= query.
    var slug = '';
    try {
      var m = location.pathname.match(/\/product\/([^\/?#]+)/i);
      slug = (m && m[1] ? decodeURIComponent(m[1]) : (new URLSearchParams(location.search).get('id') || '')).trim();
    } catch (e) {}
    var t = document.querySelector('[data-pp-title], #MainContent h1.h-section, #MainContent .product__title')
         || document.querySelector('#MainContent h1');
    // prefer the explicit live/sale-price hook; avoid the generic .price-item which
    // can resolve to a struck-through compare-at price on some layouts.
    var p = document.querySelector('[data-pp-price], [data-pp-atc-price]');
    var img = document.querySelector('[data-pp-main], #MainContent .product__media img, #MainContent .product-media img, #MainContent img');
    var title = t ? t.textContent.trim() : (document.title.split('—')[0].trim() || 'D’Cal product');
    // honour the quantity stepper (input[name="quantity"] inside [data-pp-qty]); the
    // server re-prices by slug × qty and caps it at 99, so this only sets how many.
    var qtyEl = document.querySelector('[data-pp-qty] input[type="number"], #MainContent input[name="quantity"]');
    var qty = qtyEl ? parseInt(qtyEl.value, 10) : 1;
    if (isNaN(qty) || qty < 1) qty = 1;
    if (qty > 99) qty = 99;
    return {
      id: slug || title,
      slug: slug || undefined,
      title: title.slice(0, 80),
      price: p ? p.textContent.trim().replace(/\s+/g, ' ') : '',
      image: img ? (img.getAttribute('src') || '') : '',
      qty: qty
    };
  }

  function doAddToCart() {
    var p = pageProduct();
    var addQty = Math.max(1, Math.min(99, parseInt(p.qty, 10) || 1));
    var cart = cartGet();
    var found = null;
    for (var i = 0; i < cart.length; i++) { if (cart[i].id === p.id) { found = cart[i]; break; } }
    if (found) found.qty = Math.min(99, (found.qty || 1) + addQty); else { p.qty = addQty; cart.push(p); }
    cartSave(cart);
    updateCartBubbles();
    trackItems('AddToCart', [{ slug: p.slug, id: p.id, title: p.title, price: p.price, qty: addQty }]);
    toast('Added to cart ✓');
    // take the user to the cart page to review their order (absolute path works
    // from any URL depth, incl. /product/<slug>)
    setTimeout(function () { location.href = '/cart'; }, 500);
  }

  // "Buy now" -> go straight to checkout, skipping the cart review. On the cart page we
  // open checkout right away; on a product page we add this item, flag express checkout,
  // then jump to /cart where init() opens checkout immediately (the checkout UI renders
  // into #dcal-cart-root, which only exists on the cart page).
  function doBuyNow() {
    if (document.getElementById('dcal-cart-root')) {
      loadPaymentConfig().then(function () { magicOn() ? openBuyOptions(cartGet(), true) : startCheckout(); });
      return;
    }
    var p = pageProduct();
    var addQty = Math.max(1, Math.min(99, parseInt(p.qty, 10) || 1));
    var cart = cartGet(), found = null;
    for (var i = 0; i < cart.length; i++) { if (cart[i].id === p.id) { found = cart[i]; break; } }
    if (found) found.qty = Math.min(99, (found.qty || 1) + addQty); else { p.qty = addQty; cart.push(p); }
    cartSave(cart); updateCartBubbles();
    trackItems('AddToCart', [{ slug: p.slug, id: p.id, title: p.title, price: p.price, qty: addQty }]);
    try { sessionStorage.setItem('dcal_buynow', '1'); } catch (e) {}
    location.href = '/cart';
  }

  function updateCartBubbles() {
    var n = cartCount();
    document.querySelectorAll('.cart-count-bubble').forEach(function (b) {
      var s = b.querySelector('span') || b;
      s.textContent = n;
      b.style.display = n > 0 ? '' : 'none';   // hide the bubble when the cart is empty / guest
    });
  }

  function priceNum(s) { var n = parseFloat(String(s).replace(/[^0-9.]/g, '')); return isNaN(n) ? 0 : n; }
  function money(n) { return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function rupees(n) { return '₹' + Math.round(n).toLocaleString('en-IN'); }   // in a sentence: ₹500, not ₹500.00

  var CART_ICON = '<svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/></svg>';

  function emptyCartHTML() {
    return '<div class="glass" style="max-width:560px;margin:0 auto;padding:48px;text-align:center;background:#fff">' +
      '<div style="color:#0077B6;display:flex;justify-content:center">' + CART_ICON + '</div>' +
      '<h2 style="font-size:24px;font-weight:700;margin:14px 0 8px">Your cart is empty</h2>' +
      '<p class="lead" style="margin:0 auto 24px">Looks like you haven’t added anything yet.</p>' +
      '<a href="/collection" class="dcal-btn" style="display:inline-flex;width:auto;text-decoration:none">Shop D’Cal →</a></div>';
  }

  function cartItemHTML(item, i) {
    var id = esc(String(item.id || item.title || ''));   // key by stable id, not array index
    // the free kit is one per order: no stepper, so there is nothing to raise
    if (isFreeKit(item)) return '<div class="dcal-cart-item">' +
      (item.image ? '<img src="' + esc(item.image) + '" alt="" style="object-fit:contain;background:#fff">' : '<div class="dcal-ci-noimg">' + CART_ICON + '</div>') +
      '<div class="dcal-ci-info"><p class="dcal-ci-title">' + esc(item.title) + '</p><p class="dcal-ci-price">Free · one per customer</p>' +
        '<p class="dcal-ci-perk">+ ' + rupees(walletState.credit) + ' in your D’Cal wallet when you order</p></div>' +
      '<div class="dcal-ci-sub" style="color:#0B6E4F">FREE</div>' +
      '<button class="dcal-ci-rm" data-rm="' + id + '" aria-label="Remove">×</button>' +
      '</div>';
    return '<div class="dcal-cart-item">' +
      (item.image ? '<img src="' + esc(item.image) + '" alt="">' : '<div class="dcal-ci-noimg">' + CART_ICON + '</div>') +
      '<div class="dcal-ci-info"><p class="dcal-ci-title">' + esc(item.title) + '</p><p class="dcal-ci-price">' + esc(item.price || '') + ' each</p></div>' +
      '<div class="dcal-qty"><button data-qm="' + id + '" aria-label="Decrease">−</button><span>' + (item.qty || 1) + '</span><button data-qp="' + id + '" aria-label="Increase">+</button></div>' +
      '<div class="dcal-ci-sub">' + money(priceNum(item.price) * (item.qty || 1)) + '</div>' +
      '<button class="dcal-ci-rm" data-rm="' + id + '" aria-label="Remove">×</button>' +
      '</div>';
  }
  function cartItemById(cart, id) { for (var i = 0; i < cart.length; i++) { if (String(cart[i].id || cart[i].title || '') === id) return i; } return -1; }

  function renderCartPage() {
    var root = document.getElementById('dcal-cart-root');
    if (!root) return;
    checkout.address = null;                              // the cart comes before the address: no delivery yet (shippingShown)
    var cart = cartGet();
    if (!cart.length) { root.innerHTML = emptyCartHTML(); return; }
    var subtotal = cart.reduce(function (s, i) { return s + priceNum(i.price) * (i.qty || 1); }, 0);
    var blocked = cart.some(soldOut);                     // the server would refuse it anyway
    if (!CATALOG) loadCatalog().then(function () { if (cartGet().some(soldOut)) renderCartPage(); });
    // the wallet changes the summary, so it is drawn again once known — unless
    // they have moved on into checkout by then
    if (isLoggedIn() && !walletState.asked && !walletWait) loadWallet().then(function () { if (walletState.loaded && coVoiceStep() === 'cart') renderCartPage(); });
    root.innerHTML =
      '<div class="dcal-cart-grid">' +
        '<div class="dcal-cart-items">' + cart.map(cartItemHTML).join('') + '</div>' +
        '<aside class="dcal-cart-summary">' +
          '<h3>Order Summary</h3>' +
          summaryBodyHTML(subtotal) +
          (blocked ? '<button class="dcal-btn dcal-cart-checkout" disabled style="opacity:.55;cursor:not-allowed">Remove out-of-stock items to continue</button>'
                   : '<button class="dcal-btn dcal-cart-checkout">Proceed to Checkout</button>') +
          '<a class="dcal-cart-continue" href="/collection">Continue shopping</a>' +
        '</aside>' +
      '</div>';
    // out-of-stock lines, flagged in place (rows are drawn in cart order), with
    // no "+" to buy more of them; − and × stay so they can be taken out
    var rows = root.querySelectorAll('.dcal-cart-items > .dcal-cart-item');
    cart.forEach(function (it, i) {
      if (!rows[i] || !soldOut(it)) return;
      rows[i].classList.add('is-oos');
      var plus = rows[i].querySelector('[data-qp]'); if (plus) plus.parentNode.removeChild(plus);
      var info = rows[i].querySelector('.dcal-ci-info');
      if (info) info.insertAdjacentHTML('beforeend', '<p class="dcal-ci-oos">Out of stock right now. Please remove it to check out.</p>');
    });

    root.querySelectorAll('[data-qp]').forEach(function (b) { b.onclick = function () { var c = cartGet(); var k = cartItemById(c, b.getAttribute('data-qp')); if (k < 0) return; c[k].qty = (c[k].qty || 1) + 1; cartSave(c); updateCartBubbles(); renderCartPage(); }; });
    root.querySelectorAll('[data-qm]').forEach(function (b) { b.onclick = function () { var c = cartGet(); var k = cartItemById(c, b.getAttribute('data-qm')); if (k < 0) return; c[k].qty = (c[k].qty || 1) - 1; if (c[k].qty < 1) c.splice(k, 1); cartSave(c); updateCartBubbles(); renderCartPage(); }; });
    root.querySelectorAll('[data-rm]').forEach(function (b) { b.onclick = function () { var c = cartGet(); var k = cartItemById(c, b.getAttribute('data-rm')); if (k < 0) return; c.splice(k, 1); cartSave(c); updateCartBubbles(); renderCartPage(); toast('Removed from cart'); }; });
    root.querySelector('.dcal-cart-checkout').addEventListener('click', function () {
      // decide the flow AFTER login (config is loaded by then) — not at render time
      window.DcalAuth.require(function () { loadPaymentConfig().then(function () { magicOn() ? openBuyOptions(cartGet(), true) : startCheckout(); }); });
    });
    wireCoupon(root, renderCartPage);
    wireWallet(root, renderCartPage);
    // the "add ₹X more" line is in the summary; it also pops up once a visit,
    // the way a shop says it at the till
    var short = walletShortBy(computeTotals(subtotal));
    if (short > 0) {
      var seen = false;
      try { seen = sessionStorage.getItem('dcal_wallet_nudge') === '1'; sessionStorage.setItem('dcal_wallet_nudge', '1'); } catch (e) {}
      if (!seen) setTimeout(function () { toast('Add ' + rupees(short) + ' more to claim your ' + rupees(walletState.balance) + ' wallet amount 🎁'); }, 600);
    }
  }

  /* ====================================================
     MULTI-STEP CHECKOUT  (Address → Order Summary → Payment)
     ==================================================== */
  var checkout = { address: null, addressId: null, payment: 'upi' };

  var PAY_METHODS = [
    { id: 'upi',     label: 'UPI',              note: 'Google Pay, PhonePe, Paytm & more' },
    { id: 'card',    label: 'Credit / Debit Card', note: 'Visa, Mastercard, RuPay' },
    { id: 'netbanking', label: 'Net Banking',   note: 'All major Indian banks' },
    { id: 'cod',     label: 'Cash on Delivery', note: 'Pay when your order arrives' }
  ];

  /* ---------- COUPONS ---------- */
  // Display + offline-fallback rules only. The SERVER is the source of truth for the
  // actual discount and once-per-user eligibility (see /api/coupon/validate).
  var COUPONS = {
    LX500: { type: 'flat', value: 500, min: 2000, oncePerUser: true, desc: '₹500 off orders over ₹2,000' },
    LX300: { type: 'flat', value: 300, min: 2000, oncePerUser: true, desc: '₹300 off orders over ₹2,000' },
    YASEEN200: { type: 'flat', value: 200, slugs: ['water-conditioner', 'shower-filter', 'tap-filter'], oncePerUser: true,
      desc: "₹200 off the Water Conditioner, Shower Head Filter or Tap Filter",
      only: "the D'Cal Independent House Water Conditioner, Shower Head Filter or Tap Filter" },
    VINAY200: { type: 'flat', value: 200, slugs: ['water-conditioner', 'shower-filter', 'tap-filter'], oncePerUser: true,
      desc: "₹200 off the Water Conditioner, Shower Head Filter or Tap Filter",
      only: "the D'Cal Independent House Water Conditioner, Shower Head Filter or Tap Filter" }
  };
  // A coupon carrying `slugs` only discounts those catalog products. A cart line
  // knows its slug when it was added from /product/<slug>; older lines carry just a
  // title, so fall back to matching that.
  var COUPON_TITLE2SLUG = {
    "d'cal independent house water conditioner": 'water-conditioner',
    "d'cal shower head filter": 'shower-filter',
    "d'cal tap filter": 'tap-filter'
  };
  function lineSlug(it) {
    if (it && it.slug) return it.slug;
    var t = String((it && it.title) || '').replace(/[’‘']/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
    return COUPON_TITLE2SLUG[t] || '';
  }
  // subtotal of the lines this coupon may discount (whole cart when unrestricted)
  function eligibleSubtotal(c) {
    if (!c || !c.slugs) return cartSubtotal();
    return cartGet().reduce(function (s, it) {
      return c.slugs.indexOf(lineSlug(it)) > -1 ? s + priceNum(it.price) * (it.qty || 1) : s;
    }, 0);
  }
  // Ask the server whether this user may use the coupon (validity + once-per-user).
  // Falls back to local rules if the server is unreachable (no per-user check offline).
  function validateCouponServer(code, subtotal) {
    return api('POST', '/api/coupon/validate', { mobile: sessionMobile(), code: code, subtotal: subtotal, items: cartGet() })
      .catch(function () {
        var c = COUPONS[code];
        if (!c) return { ok: false, reason: 'Invalid or expired coupon code.' };
        var base = eligibleSubtotal(c);
        if (c.slugs && base <= 0) return { ok: false, reason: 'This code is valid only on ' + c.only + '.' };
        if (c.min && base < c.min) return { ok: false, reason: 'Add items worth ' + money(c.min) + ' to use this code.' };
        return { ok: true, code: code, discount: c.type === 'percent' ? Math.round(base * c.value / 100) : c.value };
      });
  }
  function getCouponCode() { try { return (localStorage.getItem('dcal_coupon') || '').toUpperCase(); } catch (e) { return ''; } }
  function setCouponCode(c) { try { if (c) localStorage.setItem('dcal_coupon', c.toUpperCase()); else localStorage.removeItem('dcal_coupon'); } catch (e) {} }
  // The wallet is used only when they tick "Use … from your D'Cal wallet" (asked
  // 15 Oct 2026: reaching ₹3,499 must not take it off by itself). Kept like the
  // coupon, so the tick lasts from the cart to payment; cleared once ordered.
  function useWalletChosen() { try { return localStorage.getItem('dcal_use_wallet') === '1'; } catch (e) { return false; } }
  function setUseWallet(on) { try { if (on) localStorage.setItem('dcal_use_wallet', '1'); else localStorage.removeItem('dcal_use_wallet'); } catch (e) {} }
  // The kit's ₹99 delivery is shown only once the address is chosen (asked 16
  // Oct 2026): until then the kit is free, full stop — its card and page, the
  // cart line and the cart summary say nothing of a fee. From the review step on, the
  // summary carries "Delivery (Demo Kit) ₹99" and the Pay button its total.
  // The server charges it either way (server.js shippingFor), so what is shown
  // here decides when it is said, never whether it is paid.
  function shippingShown() { return !!checkout.address; }
  function computeTotals(subtotal) {
    var code = getCouponCode(), c = COUPONS[code], discount = 0;
    var base = c ? eligibleSubtotal(c) : 0;
    if (c && base > 0 && (!c.min || base >= c.min)) {
      discount = c.type === 'percent' ? Math.round(base * c.value / 100) : c.value;
      if (discount > base) discount = base;
    } else { code = ''; }
    // the same sum as server.js quoteOrder: goods after the coupon, the kit's own
    // delivery, and the wallet — all of it, once the goods reach the minimum AND
    // they have ticked the box
    var goods = subtotal - discount;
    var shipping = kitOnly() && shippingShown() ? walletState.kitShipping : 0;
    var canWallet = walletState.balance > 0 && goods >= walletState.minOrder;
    var wallet = canWallet && useWalletChosen() ? Math.min(walletState.balance, goods) : 0;
    return { subtotal: subtotal, code: code, discount: discount, goods: goods, shipping: shipping,
             canWallet: canWallet, wallet: wallet, total: goods + shipping - wallet };
  }
  function cartTotal() { return computeTotals(cartSubtotal()).total; }
  // -> rupees still to add before the wallet can be used, 0 when it can / is empty
  function walletShortBy(t) {
    if (!(walletState.balance > 0) || t.canWallet || kitOnly()) return 0;
    return Math.max(0, walletState.minOrder - t.goods);
  }
  // The wallet, said in the order summary. The minimum order is stated in one
  // place only, the "Use wallet" option (asked 16 Oct 2026): the kit's card, the
  // gift note, the confirmation and /wallet all just say "₹500", so the rule
  // meets them where they would spend it, not where they earn it. Below the
  // minimum the option is there but greyed, with a small "add ₹X more" line.
  function walletNoteHTML(t) {
    var W = 'D’Cal wallet', link = '<a href="/wallet">' + W + '</a>';
    if (cartGet().some(isFreeKit) && !walletState.kitClaimed) {
      return '<div class="dcal-wallet-note dcal-wallet-note--gift"><b>🎁 Get ' + rupees(walletState.credit) + ' in your ' + link + '</b>' +
        '<span>It is added the moment you place this order — ' + rupees(walletState.credit) + ' off your next purchase.</span></div>';
    }
    if (!(walletState.balance > 0)) return '';
    if (t.canWallet) {
      var on = t.wallet > 0;
      return '<div class="dcal-wallet-note dcal-wallet-note--use' + (on ? ' is-on' : '') + '">' +
        '<label class="dcal-wallet-use"><input type="checkbox" data-wallet-use' + (on ? ' checked' : '') + '>' +
          '<span><b>Use ' + rupees(Math.min(walletState.balance, t.goods)) + ' from your ' + link + '</b>' +
          '<small>' + (on ? rupees(t.wallet) + ' off this order' : walletRule() + ' Tick to use it on this order.') + '</small></span>' +
        '</label></div>';
    }
    var short = walletShortBy(t);
    if (!short) return '';
    return '<div class="dcal-wallet-note dcal-wallet-note--use is-off">' +
      '<label class="dcal-wallet-use"><input type="checkbox" disabled>' +
        '<span><b>Use ' + rupees(walletState.balance) + ' from your ' + link + '</b>' +
        '<small>' + walletRule() + '</small></span>' +
      '</label>' +
      '<p class="dcal-wallet-short" role="status">Add ' + rupees(short) + ' more to claim your wallet amount. <a href="/collection">Add products →</a></p></div>';
  }

  function couponBoxHTML(t) {
    if (t.code && t.discount > 0) {
      return '<div class="dcal-coupon"><div class="dcal-coupon-ok"><span>✓ <b>' + esc(t.code) + '</b> applied</span>' +
        '<button type="button" data-coupon-remove>Remove</button></div></div>';
    }
    return '<div class="dcal-coupon">' +
      '<p class="dcal-coupon-hint">Got a code from a friend? Apply it here.</p>' +
      '<div class="dcal-coupon-row"><input class="dcal-input" data-coupon-input placeholder="Coupon code" maxlength="20" style="margin-bottom:0"><button type="button" class="dcal-coupon-apply" data-coupon-apply>Apply</button></div>' +
      '<div class="dcal-coupon-msg" data-coupon-msg></div></div>';
  }
  function summaryBodyHTML(subtotal) {
    var t = computeTotals(subtotal), n = cartCount();
    return walletNoteHTML(t) +
      '<div class="dcal-sum-row"><span>Subtotal (' + n + ' item' + (n > 1 ? 's' : '') + ')</span><b>' + money(t.subtotal) + '</b></div>' +
      // the fee is for the kit alone (server.js shippingFor): said only where the fee is
      (t.shipping > 0 ? '<div class="dcal-sum-row"><span>Delivery (Demo Kit)</span><b>' + money(t.shipping) + '</b></div>' +
                        '<p class="dcal-sum-hint">Add any D’Cal product and the kit’s delivery is free.</p>'
       : kitOnly() ? ''                                   // the kit's delivery is said after the address (shippingShown)
       : '<div class="dcal-sum-row"><span>Shipping</span><b style="color:#0B6E4F">Free</b></div>') +
      (t.subtotal > 0 ? couponBoxHTML(t) : '') +            // nothing to discount when only the kit is in it
      (t.discount > 0 ? '<div class="dcal-sum-row"><span>Discount (' + esc(t.code) + ')</span><b style="color:#0B6E4F">−' + money(t.discount) + '</b></div>' : '') +
      (t.wallet > 0 ? '<div class="dcal-sum-row"><span>D’Cal wallet</span><b style="color:#0B6E4F">−' + money(t.wallet) + '</b></div>' : '') +
      '<div class="dcal-sum-row dcal-sum-total"><span>Total</span><b>' + (t.total > 0 ? money(t.total) : 'Free') + '</b></div>';
  }
  // the "Use wallet" box: the tick is the only thing that spends the wallet
  function wireWallet(root, rerender) {
    var box = root.querySelector('[data-wallet-use]');
    if (box) box.addEventListener('change', function () {
      setUseWallet(box.checked);
      toast(box.checked ? 'Wallet amount applied' : 'Wallet amount removed');
      rerender();
    });
  }
  function wireCoupon(root, rerender) {
    var apply = root.querySelector('[data-coupon-apply]');
    if (apply) apply.addEventListener('click', function () {
      var inp = root.querySelector('[data-coupon-input]');
      var code = (inp ? inp.value : '').trim().toUpperCase();
      var msg = root.querySelector('[data-coupon-msg]');
      if (!code) { if (msg) { msg.textContent = 'Please enter a coupon code.'; msg.className = 'dcal-coupon-msg err'; } return; }
      var c = COUPONS[code];
      if (!c) { if (msg) { msg.textContent = 'Invalid or expired coupon code.'; msg.className = 'dcal-coupon-msg err'; } return; }
      var base = eligibleSubtotal(c);
      if (c.slugs && base <= 0) { if (msg) { msg.textContent = 'This code is valid only on ' + c.only + '.'; msg.className = 'dcal-coupon-msg err'; } return; }
      if (c.min && base < c.min) { if (msg) { msg.textContent = 'Add items worth ' + money(c.min) + ' to use this code.'; msg.className = 'dcal-coupon-msg err'; } return; }
      if (apply) apply.disabled = true;
      if (msg) { msg.textContent = 'Checking…'; msg.className = 'dcal-coupon-msg'; }
      validateCouponServer(code, cartSubtotal()).then(function (r) {
        if (apply) apply.disabled = false;
        if (!r || !r.ok) { if (msg) { msg.textContent = (r && r.reason) || 'This coupon can’t be applied.'; msg.className = 'dcal-coupon-msg err'; } return; }
        setCouponCode(code); toast('Coupon ' + code + ' applied 🎉'); rerender();
      });
    });
    var rm = root.querySelector('[data-coupon-remove]');
    if (rm) rm.addEventListener('click', function () { setCouponCode(''); toast('Coupon removed'); rerender(); });
    var inp = root.querySelector('[data-coupon-input]');
    if (inp) inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); if (apply) apply.click(); } });
  }

  /* ---------- ADDRESS BOOK (multiple addresses per user) ---------- */
  function newAddrId() { return 'addr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  /* Unguessable, human-friendly order number, e.g. "DC7K9F3M2QA4" — matches the server's
     genOrderId(). A Crockford-style alphabet (no 0/O/1/I/L) + 12 crypto-random chars means
     order numbers can't be enumerated on the public /track-order page (which now takes only
     the number, no mobile). Falls back to Math.random on very old browsers. */
  function genOrderId() {
    var A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', s = '';
    var g = (window.crypto && window.crypto.getRandomValues) ? window.crypto.getRandomValues(new Uint8Array(12)) : null;
    for (var i = 0; i < 12; i++) s += A[(g ? g[i] : Math.floor(Math.random() * 256)) % A.length];
    return 'DC' + s;
  }

  // returns the user's address list, migrating any legacy single `address` field
  function getAddresses() {
    var m = sessionMobile(); if (!m) return [];
    var u = users(); var rec = u[m]; if (!rec) return [];
    if (!Array.isArray(rec.addresses)) {
      rec.addresses = [];
      if (rec.address && rec.address.line) {              // migrate old single address
        var legacy = rec.address; legacy.id = newAddrId();
        rec.addresses.push(legacy);
        rec.defaultAddressId = legacy.id;
      }
      delete rec.address;
      saveUsers(u);
    }
    return rec.addresses;
  }
  function getDefaultAddress() {
    var list = getAddresses(); if (!list.length) return null;
    var m = sessionMobile(); var rec = users()[m] || {};
    return list.filter(function (a) { return a.id === rec.defaultAddressId; })[0] || list[0];
  }
  function getAddressById(id) { return getAddresses().filter(function (a) { return a.id === id; })[0] || null; }

  function saveAddress(addr) {                            // add or update; returns id
    var m = sessionMobile(); if (!m) return null;
    var u = users(); var rec = u[m]; if (!rec) return null;
    if (!Array.isArray(rec.addresses)) rec.addresses = getAddresses();
    if (addr.id) {
      for (var i = 0; i < rec.addresses.length; i++) {
        if (rec.addresses[i].id === addr.id) { rec.addresses[i] = addr; break; }
      }
    } else {
      addr.id = newAddrId();
      rec.addresses.push(addr);
      if (!rec.defaultAddressId) rec.defaultAddressId = addr.id;
    }
    saveUsers(u);
    syncAddresses(m);
    return addr.id;
  }
  function deleteAddress(id) {
    var m = sessionMobile(); if (!m) return;
    var u = users(); var rec = u[m]; if (!rec || !Array.isArray(rec.addresses)) return;
    rec.addresses = rec.addresses.filter(function (a) { return a.id !== id; });
    if (rec.defaultAddressId === id) rec.defaultAddressId = (rec.addresses[0] || {}).id || null;
    saveUsers(u);
    syncAddresses(m);
  }
  function setDefaultAddress(id) {
    var m = sessionMobile(); if (!m) return;
    var u = users(); if (u[m]) { u[m].defaultAddressId = id; saveUsers(u); syncAddresses(m); }
  }
  function isDefaultAddress(id) {
    var m = sessionMobile(); return !!m && (users()[m] || {}).defaultAddressId === id;
  }

  // all 28 states + 8 union territories
  var INDIAN_STATES = [
    'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Goa', 'Gujarat', 'Haryana',
    'Himachal Pradesh', 'Jharkhand', 'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur',
    'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana',
    'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
    'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi',
    'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry'
  ];

  function coSelect(label, key, val, options, required) {
    var opts = options.slice();
    if (val && opts.indexOf(val) === -1) opts.unshift(val);   // keep any legacy/free-text value
    return '<div class="dcal-co-field"><label class="dcal-label">' + esc(label) + (required ? ' <span class="dcal-req">*</span>' : '') + '</label>' +
      '<select class="dcal-input" style="margin-bottom:0" data-co="' + key + '">' +
        '<option value="">Select state…</option>' +
        opts.map(function (o) { return '<option value="' + esc(o) + '"' + (o === val ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') +
      '</select></div>';
  }
  function cityOptionsHTML(list, current) {
    var html = '<option value="">' + (list.length ? 'Select your city / area…' : 'Enter pincode to load areas…') + '</option>';
    var seen = {};
    list.forEach(function (n) {
      if (!n) return; var k = n.toLowerCase(); if (seen[k]) return; seen[k] = 1;
      html += '<option value="' + esc(n) + '"' + (n === current ? ' selected' : '') + '>' + esc(n) + '</option>';
    });
    html += '<option value="__other__">✏️ Other — type manually</option>';
    return html;
  }
  function cityField(val) {
    return '<div class="dcal-co-field"><label class="dcal-label">City / Area <span class="dcal-req">*</span></label>' +
      '<select class="dcal-input" style="margin-bottom:0" data-co="city">' + cityOptionsHTML(val ? [val] : [], val) + '</select></div>';
  }
  // swap the city <select> for a free-text box (for "Other", or when offline)
  function cityToText(box, val) {
    var sel = box.querySelector('[data-co="city"]'); if (!sel) return;
    var inp = document.createElement('input');
    inp.className = 'dcal-input'; inp.type = 'text'; inp.style.marginBottom = '0';
    inp.setAttribute('data-co', 'city'); inp.setAttribute('autocomplete', 'off');
    inp.value = (val && val !== '__other__') ? val : '';
    inp.placeholder = 'Enter your city / area';
    sel.parentNode.replaceChild(inp, sel);
    inp.focus();
  }

  // shared address form fields + read/validate (used in checkout AND profile drawer)
  function addressFormHTML(a, scope) {
    a = a || {};
    return '<div data-addr-form="' + scope + '">' +
      '<div class="dcal-co-grid2">' +
        coField('Full name', 'name', a.name || '', 'text', true) +
        coField('Mobile number', 'phone', a.phone || '', 'tel', true) +
      '</div>' +
      coField('Address (House no., street, area)', 'line', a.line || '', 'text', true) +
      '<div class="dcal-co-grid2">' +
        coField('Pincode', 'pincode', a.pincode || '', 'tel', true) +
        coSelect('State', 'state', a.state || '', INDIAN_STATES, true) +
      '</div>' +
      '<div class="dcal-pin-note" data-pin-note></div>' +
      '<div class="dcal-co-grid2">' +
        cityField(a.city || '') +
        coField('Landmark (optional)', 'landmark', a.landmark || '', 'text', false) +
      '</div>' +
      (a.id ? '<input type="hidden" data-co="id" value="' + esc(a.id) + '">' : '') +
      '<div class="dcal-err" data-addr-err style="margin-top:4px"></div></div>';
  }
  function readAddressForm(scope) {
    var box = document.querySelector('[data-addr-form="' + scope + '"]'); if (!box) return null;
    var get = function (k) { var f = box.querySelector('[data-co="' + k + '"]'); return f ? f.value.trim() : ''; };
    var addr = { name: get('name'), phone: get('phone'), line: get('line'),
      city: get('city'), state: get('state'), pincode: get('pincode'), landmark: get('landmark') };
    if (addr.city === '__other__') addr.city = '';
    var id = get('id'); if (id) addr.id = id;
    return addr;
  }
  // what is still missing or wrong, in the order the form asks for it
  var ADDR_MSG = {
    name: 'Please enter your full name.', phone: 'Mobile number must be exactly 10 digits.',
    line: 'Please enter your full address.', pincode: 'Pincode must be exactly 6 digits.',
    state: 'Please select your state.', city: 'Please enter your city / district.'
  };
  function addressMissing(addr) {
    var miss = [];
    if (addr.name.length < 2) miss.push('name');
    if (!/^\d{10}$/.test(addr.phone)) miss.push('phone');
    if (addr.line.length < 5) miss.push('line');
    if (!/^\d{6}$/.test(addr.pincode)) miss.push('pincode');
    if (!addr.state) miss.push('state');
    if (!addr.city) miss.push('city');
    return miss;
  }
  function validateAddress(addr) {
    var m = addressMissing(addr)[0];
    return m ? ADDR_MSG[m] : '';
  }

  // restrict an input to digits only, with a max length
  function digitsOnly(input, max) {
    if (!input) return;
    input.setAttribute('inputmode', 'numeric');
    input.setAttribute('maxlength', String(max));
    input.addEventListener('input', function () {
      var v = input.value.replace(/\D/g, '').slice(0, max);
      if (v !== input.value) input.value = v;
    });
  }
  // wire phone/pincode rules + pincode -> city/state auto-detect (India Post API)
  function wireAddressForm(scope) {
    var box = document.querySelector('[data-addr-form="' + scope + '"]'); if (!box) return;
    digitsOnly(box.querySelector('[data-co="phone"]'), 10);
    var pin = box.querySelector('[data-co="pincode"]');
    digitsOnly(pin, 6);
    if (pin) pin.addEventListener('input', function () { if (pin.value.length === 6) lookupPincode(scope, pin.value); });
    var citySel = box.querySelector('select[data-co="city"]');
    if (citySel) citySel.addEventListener('change', function () { if (citySel.value === '__other__') cityToText(box, ''); });
  }
  function setSelectValue(sel, val) {
    if (!sel || !val) return false;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value.toLowerCase() === String(val).toLowerCase()) { sel.selectedIndex = i; return true; }
    }
    return false;
  }
  function lookupPincode(scope, pin) {
    var box = document.querySelector('[data-addr-form="' + scope + '"]'); if (!box) return;
    var note = box.querySelector('[data-pin-note]');
    if (note) { note.className = 'dcal-pin-note'; note.textContent = 'Detecting location…'; }
    return fetch('https://api.postalpincode.in/pincode/' + pin)
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var rec = data && data[0];
        if (!rec || rec.Status !== 'Success' || !rec.PostOffice || !rec.PostOffice.length) {
          if (note) { note.className = 'dcal-pin-note dcal-pin-note--warn'; note.textContent = 'Pincode not found — please fill city & state manually.'; }
          return;
        }
        var pos = rec.PostOffice;
        var state = pos[0].State, district = pos[0].District;
        setSelectValue(box.querySelector('[data-co="state"]'), state);
        var citySel = box.querySelector('select[data-co="city"]');
        if (citySel) {
          var current = (citySel.value && citySel.value !== '__other__') ? citySel.value : '';
          citySel.innerHTML = cityOptionsHTML([district].concat(pos.map(function (p) { return p.Name; })), current);
          if (!citySel.value) setSelectValue(citySel, district);
        }
        if (note) { note.className = 'dcal-pin-note dcal-pin-note--ok'; note.textContent = '✓ ' + district + ', ' + state + ' — now pick your area from the City dropdown.'; }
      })
      .catch(function () {
        if (note) { note.className = 'dcal-pin-note dcal-pin-note--warn'; note.textContent = 'Could not auto-detect — please fill city & state manually.'; }
      });
  }

  function cartSubtotal() {
    return cartGet().reduce(function (s, i) { return s + priceNum(i.price) * (i.qty || 1); }, 0);
  }

  function coStepper(active) {
    var steps = ['Address', 'Order Summary', 'Payment'];
    return '<div class="dcal-co-steps">' + steps.map(function (s, i) {
      var cls = i < active ? 'done' : (i === active ? 'active' : '');
      return '<div class="dcal-co-step ' + cls + '">' +
        '<span class="dcal-co-num">' + (i < active ? '✓' : (i + 1)) + '</span>' +
        '<span class="dcal-co-lbl">' + s + '</span></div>' +
        (i < steps.length - 1 ? '<span class="dcal-co-line"></span>' : '');
    }).join('') + '</div>';
  }

  function coShell(active, inner) {
    var root = document.getElementById('dcal-cart-root');
    if (!root) return null;
    root.innerHTML = '<div class="dcal-checkout">' + coStepper(active) + inner + '</div>';
    root.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return root;
  }

  function coField(label, key, val, type, required) {
    return '<div class="dcal-co-field"><label class="dcal-label">' + esc(label) + (required ? ' <span class="dcal-req">*</span>' : '') + '</label>' +
      '<input class="dcal-input" style="margin-bottom:0" type="' + type + '" data-co="' + key + '" value="' + esc(val) + '"></div>';
  }

  function addressLines(a) {
    return [a.line, [a.city, a.state].filter(Boolean).join(', '),
            (a.pincode || ''), a.landmark ? 'Landmark: ' + a.landmark : '']
      .filter(Boolean).map(esc).join('<br>');
  }

  function startCheckout() {
    if (!cartGet().length) return;
    trackItems('InitiateCheckout', cartGet());   // the address step opens now
    coAddress();
  }

  /* ---------- STEP 1 — Address (pick saved, or add new) ---------- */
  function coAddress() {
    var list = getAddresses();
    if (!list.length) { coAddressForm(null); return; }   // first-time: straight to the form

    var selId = checkout.addressId || (getDefaultAddress() || {}).id || list[0].id;
    var root = coShell(0,
      '<div class="dcal-co-card">' +
        '<h3 class="dcal-co-h">Select a delivery address</h3>' +
        '<div class="dcal-addr-pick">' + list.map(function (a) {
          return '<label class="dcal-addr-opt' + (a.id === selId ? ' sel' : '') + '">' +
            '<input type="radio" name="dcal-addr" value="' + esc(a.id) + '"' + (a.id === selId ? ' checked' : '') + '>' +
            '<span class="dcal-pay-radio"></span>' +
            '<span class="dcal-addr-body">' +
              '<span class="dcal-addr-name">' + esc(a.name) + ' · ' + esc(a.phone) +
                (isDefaultAddress(a.id) ? ' <span class="dcal-addr-tag">Default</span>' : '') + '</span>' +
              '<span class="dcal-addr-lines">' + addressLines(a) + '</span>' +
              '<span class="dcal-addr-actions">' +
                '<button type="button" class="dcal-link-btn" data-addr-edit="' + esc(a.id) + '">Edit</button>' +
              '</span>' +
            '</span>' +
          '</label>';
        }).join('') + '</div>' +
        '<button type="button" class="dcal-addr-add" data-addr-new>+ Add a new address</button>' +
        '<div class="dcal-co-actions">' +
          '<a class="dcal-cart-continue" href="/cart" style="margin-top:0">← Back to cart</a>' +
          '<button class="dcal-btn dcal-co-next" style="width:auto;padding-left:30px;padding-right:30px">Deliver here →</button>' +
        '</div>' +
      '</div>');
    if (!root) return;

    root.querySelectorAll('input[name="dcal-addr"]').forEach(function (r) {
      r.addEventListener('change', function () {
        checkout.addressId = r.value;
        root.querySelectorAll('.dcal-addr-opt').forEach(function (o) { o.classList.remove('sel'); });
        r.closest('.dcal-addr-opt').classList.add('sel');
      });
    });
    root.querySelectorAll('[data-addr-edit]').forEach(function (b) {
      b.addEventListener('click', function (e) { e.preventDefault(); coAddressForm(b.getAttribute('data-addr-edit')); });
    });
    root.querySelector('[data-addr-new]').addEventListener('click', function () { coAddressForm(null); });
    root.querySelector('.dcal-co-next').addEventListener('click', function () {
      var sel = (root.querySelector('input[name="dcal-addr"]:checked') || {}).value || selId;
      checkout.addressId = sel;
      checkout.address = getAddressById(sel);
      if (!checkout.address) return;
      coSummary();
    });
  }

  // add-new / edit-existing address form within checkout
  function coAddressForm(editId) {
    var existing = editId ? getAddressById(editId) : null;
    var hasList = getAddresses().length > 0;
    var root = coShell(0,
      '<div class="dcal-co-card">' +
        '<h3 class="dcal-co-h">' + (existing ? 'Edit address' : 'Add a new address') + '</h3>' +
        addressFormHTML(existing, 'checkout') +
        '<div class="dcal-co-actions">' +
          '<button type="button" class="dcal-cart-continue dcal-co-cancel" style="margin-top:0;background:none;border:none;cursor:pointer">' +
            (hasList ? '← Back' : '← Back to cart') + '</button>' +
          '<button class="dcal-btn dcal-addr-save" style="width:auto;padding-left:30px;padding-right:30px">Save & continue →</button>' +
        '</div>' +
      '</div>');
    if (!root) return;
    wireAddressForm('checkout');
    var cancel = root.querySelector('.dcal-co-cancel');
    if (hasList) cancel.addEventListener('click', coAddress);
    else cancel.addEventListener('click', function () { location.href = '/cart'; });
    root.querySelector('.dcal-addr-save').addEventListener('click', function () {
      var addr = readAddressForm('checkout');
      var err = root.querySelector('[data-addr-err]');
      var msg = validateAddress(addr);
      if (msg) { err.textContent = msg; return; }
      err.textContent = '';
      var id = saveAddress(addr);
      checkout.addressId = id;
      checkout.address = getAddressById(id);
      coAddress();   // back to picker with the new/edited address selected
    });
  }

  /* ---------- STEP 2 — Order Summary ---------- */
  function coSummary() {
    var cart = cartGet(); if (!cart.length) return;
    var subtotal = cartSubtotal();
    var a = checkout.address || {};
    var root = coShell(1,
      '<div class="dcal-co-2col">' +
        '<div class="dcal-co-card">' +
          '<h3 class="dcal-co-h">Review your order</h3>' +
          '<div class="dcal-cart-items">' + cart.map(function (it) {
            return '<div class="dcal-cart-item" style="box-shadow:none">' +
              (it.image ? '<img src="' + esc(it.image) + '" alt="">' : '<div class="dcal-ci-noimg">' + CART_ICON + '</div>') +
              '<div class="dcal-ci-info"><p class="dcal-ci-title">' + esc(it.title) + '</p>' +
                '<p class="dcal-ci-price">Qty ' + (Number(it.qty) || 1) + ' × ' + esc(it.price || '') + '</p></div>' +
              '<div class="dcal-ci-sub">' + money(priceNum(it.price) * (it.qty || 1)) + '</div></div>';
          }).join('') + '</div>' +
          '<div class="dcal-co-ship">' +
            '<div class="dcal-co-ship-head"><span>Deliver to</span>' +
              '<button type="button" class="dcal-co-edit" data-co-edit>Change</button></div>' +
            '<p class="dcal-co-name">' + esc(a.name) + ' · ' + esc(a.phone) + '</p>' +
            '<p class="dcal-co-addr">' + addressLines(a) + '</p>' +
          '</div>' +
        '</div>' +
        '<aside class="dcal-cart-summary">' +
          '<h3>Order Summary</h3>' +
          summaryBodyHTML(subtotal) +
          '<button class="dcal-btn dcal-co-next">Continue to Payment →</button>' +
          '<button type="button" class="dcal-cart-continue dcal-co-back" style="background:none;border:none;cursor:pointer;width:100%">← Back to address</button>' +
        '</aside>' +
      '</div>');
    if (!root) return;
    root.querySelector('.dcal-co-next').addEventListener('click', coPayment);
    root.querySelector('.dcal-co-back').addEventListener('click', coAddress);
    root.querySelector('[data-co-edit]').addEventListener('click', coAddress);
    wireCoupon(root, coSummary);
    wireWallet(root, coSummary);
  }

  /* ---------- STEP 3 — Payment ---------- */
  function coPayment() {
    var cart = cartGet(); if (!cart.length) return;
    var subtotal = cartSubtotal();
    if (computeTotals(subtotal).total <= 0) return coPaymentFree(subtotal);
    // the kit's ₹99 delivery is paid online only (server.js KIT_PREPAID)
    var onlineOnly = kitOnly(cart);
    var methods = PAY_METHODS.filter(function (p) { return !(onlineOnly && p.id === 'cod'); });
    if (onlineOnly && checkout.payment === 'cod') checkout.payment = 'upi';
    var root = coShell(2,
      '<div class="dcal-co-2col">' +
        '<div class="dcal-co-card">' +
          '<h3 class="dcal-co-h">Payment method</h3>' +
          (onlineOnly ? '<p class="dcal-co-addr" style="margin:0 0 12px">The Demo Kit is free — only its ' + rupees(walletState.kitShipping) + ' delivery is paid, online.</p>' : '') +
          '<div class="dcal-pay-list">' + methods.map(function (p) {
            return '<label class="dcal-pay-opt' + (checkout.payment === p.id ? ' sel' : '') + '">' +
              '<input type="radio" name="dcal-pay" value="' + p.id + '"' + (checkout.payment === p.id ? ' checked' : '') + '>' +
              '<span class="dcal-pay-radio"></span>' +
              '<span class="dcal-pay-text"><b>' + esc(p.label) + '</b><span>' + esc(p.note) + '</span></span>' +
            '</label>';
          }).join('') + '</div>' +
          '<div class="dcal-pay-fields" data-pay-fields></div>' +
          '<p class="dcal-co-secure"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg> <span data-co-secure-text>100% Secure · Razorpay Protected</span></p>' +
        '</div>' +
        '<aside class="dcal-cart-summary">' +
          '<h3>Order Summary</h3>' +
          summaryBodyHTML(subtotal) +
          '<button class="dcal-btn dcal-co-place">Place Order · ' + money(computeTotals(subtotal).total) + '</button>' +
          // true only for COD: paying online still opens Razorpay after this tap
          '<p class="dcal-co-hint" data-co-onetap hidden>One tap left to place your order.</p>' +
          '<button type="button" class="dcal-cart-continue dcal-co-back" style="background:none;border:none;cursor:pointer;width:100%">← Back to summary</button>' +
          (window.DcalVoice && window.DcalVoice.open ? '<p class="dcal-co-hint">Stuck? <button type="button" data-co-ask>Saathi can walk you through payment ›</button></p>' : '') +
        '</aside>' +
      '</div>');
    if (!root) return;
    function syncPlaceLabel() {
      var b = root.querySelector('.dcal-co-place');
      if (b) b.textContent = (checkout.payment === 'cod' ? 'Place Order · ' : 'Pay Securely · ') + money(cartTotal());
      var one = root.querySelector('[data-co-onetap]');
      if (one) one.hidden = checkout.payment !== 'cod';
    }
    var ask = root.querySelector('[data-co-ask]');
    if (ask) ask.addEventListener('click', function () { window.DcalVoice.open(); });
    root.querySelectorAll('input[name="dcal-pay"]').forEach(function (r) {
      r.addEventListener('change', function () {
        checkout.payment = r.value;
        root.querySelectorAll('.dcal-pay-opt').forEach(function (o) { o.classList.remove('sel'); });
        r.closest('.dcal-pay-opt').classList.add('sel');
        syncPlaceLabel();
        refreshPayFields();
      });
    });
    syncPlaceLabel();
    root.querySelector('.dcal-co-back').addEventListener('click', coSummary);
    root.querySelector('.dcal-co-place').addEventListener('click', handlePlaceOrder);
    wireCoupon(root, coPayment);
    wireWallet(root, coPayment);
    // load whether real Razorpay is on; if not, show the demo card/UPI/bank fields.
    // With it on, the card is typed into Razorpay's own window, never this page.
    loadPaymentConfig().then(function () {
      refreshPayFields();
      var s = root.querySelector('[data-co-secure-text]');
      if (s && razorpayOn()) s.textContent = '100% secure payment through Razorpay. Your card details never reach us.';
    });
  }
  // A ₹0 order (only the free Demo Kit): no method to choose. Razorpay can't take
  // a zero amount, and COD would ask them to "pay" nothing at the door.
  function coPaymentFree(subtotal) {
    var root = coShell(2,
      '<div class="dcal-co-2col">' +
        '<div class="dcal-co-card">' +
          '<h3 class="dcal-co-h">Nothing to pay</h3>' +
          '<p class="dcal-co-addr" style="margin:0">Your order is free. Place it and we will ship your D’Cal Demo Kit to the address you chose.</p>' +
        '</div>' +
        '<aside class="dcal-cart-summary">' +
          '<h3>Order Summary</h3>' +
          summaryBodyHTML(subtotal) +
          '<button class="dcal-btn dcal-co-place">Place Free Order</button>' +
          '<button type="button" class="dcal-cart-continue dcal-co-back" style="background:none;border:none;cursor:pointer;width:100%">← Back to summary</button>' +
        '</aside>' +
      '</div>');
    if (!root) return;
    root.querySelector('.dcal-co-back').addEventListener('click', coSummary);
    root.querySelector('.dcal-co-place').addEventListener('click', handlePlaceOrder);
  }

  /* ---------- payment-detail fields (demo until Razorpay is configured) ---------- */
  var razorpayConfig = null;   // { enabled, keyId }
  function loadPaymentConfig() {
    if (razorpayConfig) return Promise.resolve(razorpayConfig);
    return api('GET', '/api/payment/config')
      .then(function (c) { razorpayConfig = c || { enabled: false }; return razorpayConfig; })
      .catch(function () { razorpayConfig = { enabled: false }; return razorpayConfig; });
  }
  function razorpayOn() { return !!(razorpayConfig && razorpayConfig.enabled); }
  // Magic Checkout is DISABLED. The store always uses the standard 3-step checkout
  // (Address -> Order Summary -> Payment) with regular Razorpay, so this is always false.
  function magicOn() { return false; }

  var NETBANKS = ['HDFC Bank', 'State Bank of India', 'ICICI Bank', 'Axis Bank', 'Kotak Mahindra Bank',
    'Punjab National Bank', 'Bank of Baroda', 'Yes Bank', 'IDFC FIRST Bank', 'Other'];

  function payFieldsHTML(method) {
    if (method === 'card') {
      return '<div class="dcal-pay-form">' +
        '<label class="dcal-label">Card number <span class="dcal-req">*</span></label>' +
        '<input class="dcal-input" data-pf="number" inputmode="numeric" autocomplete="cc-number" placeholder="1234 5678 9012 3456">' +
        '<label class="dcal-label">Name on card <span class="dcal-req">*</span></label>' +
        '<input class="dcal-input" data-pf="name" autocomplete="cc-name" placeholder="As printed on the card">' +
        '<div class="dcal-co-grid2">' +
          '<div class="dcal-co-field"><label class="dcal-label">Expiry (MM/YY) <span class="dcal-req">*</span></label><input class="dcal-input" style="margin-bottom:0" data-pf="exp" inputmode="numeric" placeholder="MM/YY"></div>' +
          '<div class="dcal-co-field"><label class="dcal-label">CVV <span class="dcal-req">*</span></label><input class="dcal-input" style="margin-bottom:0" data-pf="cvv" inputmode="numeric" type="password" placeholder="•••"></div>' +
        '</div>' +
        '<div class="dcal-err" data-pf-err style="margin-top:8px"></div></div>';
    }
    if (method === 'upi') {
      return '<div class="dcal-pay-form">' +
        '<label class="dcal-label">Your UPI ID <span class="dcal-req">*</span></label>' +
        '<input class="dcal-input" style="margin-bottom:0" data-pf="upi" placeholder="yourname@bank">' +
        '<div class="dcal-err" data-pf-err style="margin-top:8px"></div></div>';
    }
    if (method === 'netbanking') {
      return '<div class="dcal-pay-form">' +
        '<label class="dcal-label">Select your bank <span class="dcal-req">*</span></label>' +
        '<select class="dcal-input" style="margin-bottom:0" data-pf="bank"><option value="">Choose your bank…</option>' +
          NETBANKS.map(function (b) { return '<option>' + esc(b) + '</option>'; }).join('') + '</select>' +
        '<div class="dcal-err" data-pf-err style="margin-top:8px"></div></div>';
    }
    return '';   // COD: nothing to collect
  }

  function refreshPayFields() {
    var box = document.querySelector('[data-pay-fields]'); if (!box) return;
    // Razorpay collects card/UPI/bank details inside its own modal, so we never ask
    // for them here. With no gateway configured there is no way to take money online,
    // so say so plainly rather than collect details we cannot charge.
    if (razorpayOn() || checkout.payment === 'cod') { box.innerHTML = ''; return; }
    box.innerHTML = '<div class="dcal-pay-form">' +
      '<div class="dcal-err show" data-pf-err style="margin:0">Online payment is unavailable right now — ' +
      'Razorpay is not configured on this server. Please choose Cash on Delivery.</div></div>';
  }

  function wirePayFields() {
    var box = document.querySelector('[data-pay-fields]'); if (!box) return;
    var num = box.querySelector('[data-pf="number"]');
    if (num) num.addEventListener('input', function () {
      var v = num.value.replace(/\D/g, '').slice(0, 16).replace(/(.{4})/g, '$1 ').trim();
      num.value = v;
    });
    var exp = box.querySelector('[data-pf="exp"]');
    if (exp) exp.addEventListener('input', function () {
      var d = exp.value.replace(/\D/g, '').slice(0, 4);
      exp.value = d.length > 2 ? d.slice(0, 2) + '/' + d.slice(2) : d;
    });
    var cvv = box.querySelector('[data-pf="cvv"]');
    if (cvv) cvv.addEventListener('input', function () { cvv.value = cvv.value.replace(/\D/g, '').slice(0, 4); });
  }

  function validatePayFields(method) {
    var box = document.querySelector('[data-pay-fields]'); if (!box) return '';
    function v(k) { var f = box.querySelector('[data-pf="' + k + '"]'); return f ? f.value.trim() : ''; }
    if (method === 'card') {
      if (v('number').replace(/\s/g, '').length < 12) return 'Enter a valid card number.';
      if (v('name').length < 2) return 'Enter the name on the card.';
      if (!/^\d{2}\/\d{2}$/.test(v('exp'))) return 'Enter expiry as MM/YY.';
      if (!/^\d{3,4}$/.test(v('cvv'))) return 'Enter a valid CVV.';
    } else if (method === 'upi') {
      if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(v('upi'))) return 'Enter a valid UPI ID (e.g. name@bank).';
    } else if (method === 'netbanking') {
      if (!v('bank')) return 'Please select your bank.';
    }
    return '';
  }

  /* ---------- Razorpay payment ---------- */
  function loadRazorpay() {
    return new Promise(function (resolve) {
      if (window.Razorpay) return resolve(true);
      var s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.onload = function () { resolve(true); };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
    });
  }
  function resetPlaceBtn() {
    var b = document.querySelector('.dcal-co-place');
    if (b) { b.disabled = false; b.textContent = 'Place Order · ' + money(cartTotal()); }
  }

  // decide between Cash on Delivery, real Razorpay, or the demo card/UPI/bank flow
  // Gate: re-check any applied coupon for THIS user before we charge. This stops a
  // single-use coupon being reused (e.g. from stale localStorage) and guarantees the
  // amount we send to Razorpay reflects a coupon the server still accepts.
  // The free Demo Kit is checked first, the same way: a second claim is taken out
  // of the cart here, before anything is placed or paid.
  // The wallet is read again first: the total on the button must be the one the
  // server charges, and the balance may have moved in another tab since the cart.
  function handlePlaceOrder() {
    var btn = document.querySelector('.dcal-co-place');
    if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
    var shown = cartTotal();
    loadWallet().then(function () {
      if (cartTotal() !== shown) { toast('Your total has changed — please check it and place the order again.'); coPayment(); return; }
      placeAfterWallet();
    });
  }
  function placeAfterWallet() {
    if (!cartGet().some(isFreeKit)) return checkCouponThenPlace();
    kitCheck().then(function (r) {
      if (r && r.ok) return checkCouponThenPlace();
      cartSave(cartGet().filter(function (it) { return !isFreeKit(it); }));
      updateCartBubbles();
      toast((r && r.reason) || KIT_CLAIMED);
      renderCartPage();                                   // back to the cart, without it
    });
  }
  function checkCouponThenPlace() {
    var code = getCouponCode();
    if (!code) return proceedPlaceOrder();
    var btn = document.querySelector('.dcal-co-place');
    if (btn) { btn.disabled = true; btn.textContent = 'Checking coupon…'; }
    validateCouponServer(code, cartSubtotal()).then(function (r) {
      if (r && r.ok) return proceedPlaceOrder();
      setCouponCode('');                                  // drop the now-invalid coupon
      toast((r && r.reason) || 'Coupon removed.');
      coPayment();                                        // re-render with the corrected total
    });
  }

  /* ---------- Buy-flow chooser: Pay Online (Razorpay) vs Cash on Delivery ----------
     Pay Online hands off to Razorpay (Magic). COD is MANUAL — it collects the
     delivery address here and places an unpaid order (no Razorpay). */
  var buyOverlay;
  function ensureBuyOverlay() {
    if (buyOverlay) return;
    if (!document.getElementById('dcal-buy-style')) {
      var st = document.createElement('style'); st.id = 'dcal-buy-style';
      st.textContent =
        '#dcal-buy-overlay .dcal-modal{position:relative}' +
        '.dcal-buy-x{position:absolute;top:14px;right:14px;width:34px;height:34px;display:flex;align-items:center;justify-content:center;border:none;background:#F1F5F9;border-radius:50%;color:#334155;cursor:pointer;z-index:2}' +
        '.dcal-buy-x:hover{background:#E2E8F0}' +
        '.dcal-pay-card{display:flex;align-items:flex-start;gap:12px;width:100%;text-align:left;padding:14px 16px;margin:0 0 12px;border:1.5px solid #E2E8F0;border-radius:14px;background:#fff;cursor:pointer;transition:border-color .15s,box-shadow .15s,background .15s}' +
        '.dcal-pay-card:hover{border-color:#90E0EF}' +
        '.dcal-pay-card.sel{border-color:#0077B6;background:#F0FBFF;box-shadow:0 0 0 3px rgba(0,119,182,.12)}' +
        '.dcal-pay-radio2{flex:0 0 auto;width:20px;height:20px;border-radius:50%;border:2px solid #CBD5E1;margin-top:2px;position:relative}' +
        '.dcal-pay-card.sel .dcal-pay-radio2{border-color:#0077B6}' +
        '.dcal-pay-card.sel .dcal-pay-radio2::after{content:"";position:absolute;inset:3px;border-radius:50%;background:#0077B6}' +
        '.dcal-pay-title{font-weight:700;font-size:15px;color:#0B1220;display:flex;align-items:center;gap:7px}' +
        '.dcal-pay-sub{font-size:12.5px;color:#64748B;margin-top:2px;display:block}' +
        '.dcal-pay-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px}' +
        '.dcal-pay-chip{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 7px;border:1px solid #E2E8F0;border-radius:6px;background:#fff;font-size:11px;font-weight:700;color:#334155;line-height:1}';
      document.head.appendChild(st);
    }
    buyOverlay = el('<div class="dcal-overlay" id="dcal-buy-overlay" role="dialog" aria-modal="true" aria-label="Checkout">' +
      '<div class="dcal-modal"><button class="dcal-buy-x" data-buy-close aria-label="Close">' + ICON_X + '</button>' +
      '<div class="dcal-body" data-buy-body></div></div></div>');
    document.body.appendChild(buyOverlay);
    buyOverlay.addEventListener('click', function (e) { if (e.target === buyOverlay || e.target.closest('[data-buy-close]')) closeBuyOverlay(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && buyOverlay.classList.contains('open')) closeBuyOverlay(); });
  }
  function closeBuyOverlay() { if (buyOverlay) { buyOverlay.classList.remove('open'); document.documentElement.classList.remove('dcal-lock'); } }
  function buyBody() { return buyOverlay.querySelector('[data-buy-body]'); }

  var ICO_CARD = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg>';
  var ICO_CASH = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/></svg>';
  var BR_PHONEPE = '<svg width="16" height="16" viewBox="0 0 20 20" role="img" aria-label="PhonePe"><rect width="20" height="20" rx="5" fill="#5F259F"/><text x="10" y="15" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="13" font-weight="700" fill="#fff">पे</text></svg>';
  var BR_GPAY = '<svg width="16" height="16" viewBox="0 0 48 48" role="img" aria-label="Google Pay"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
  var BR_PAYTM = '<svg width="40" height="14" viewBox="0 0 56 16" role="img" aria-label="Paytm"><text x="0" y="13" font-family="Arial,Helvetica,sans-serif" font-size="14" font-weight="800"><tspan fill="#002970">Pay</tspan><tspan fill="#00BAF2">tm</tspan></text></svg>';
  var BR_UPI = '<svg width="30" height="14" viewBox="0 0 40 16" role="img" aria-label="UPI"><text x="0" y="13" font-family="Arial,Helvetica,sans-serif" font-size="14" font-weight="800" fill="#111827">UPI</text></svg>';
  var BR_RUPAY = '<svg width="40" height="14" viewBox="0 0 56 16" role="img" aria-label="RuPay"><text x="0" y="13" font-family="Arial,Helvetica,sans-serif" font-size="14" font-weight="800" fill="#111827">RuPay</text></svg>';
  var BR_VISA = '<svg width="32" height="12" viewBox="0 0 48 16" role="img" aria-label="Visa"><text x="0" y="13" font-family="Arial,Helvetica,sans-serif" font-size="15" font-weight="800" font-style="italic" fill="#1A1F71">VISA</text></svg>';
  var BR_MC = '<svg width="26" height="16" viewBox="0 0 26 16" role="img" aria-label="Mastercard"><circle cx="10" cy="8" r="7" fill="#EB001B"/><circle cx="16" cy="8" r="7" fill="#F79E1B"/><path d="M13 2.6a7 7 0 0 0 0 10.8 7 7 0 0 0 0-10.8z" fill="#FF5F00"/></svg>';

  function openBuyOptions(items, fromCart) {
    if (!items || !items.length) { toast('Your cart is empty.'); return; }
    ensureBuyOverlay();
    var subtotal = items.reduce(function (s, i) { return s + priceNum(i.price) * (i.qty || 1); }, 0);
    buyBody().innerHTML =
      '<h3 class="dcal-h">How would you like to pay?</h3>' +
      '<p class="dcal-sub" style="margin-bottom:16px">Order total: <b>' + money(subtotal) + '</b></p>' +
      '<div data-pay-opts>' +
        '<div class="dcal-pay-card sel" data-opt="prepaid" role="button" tabindex="0" aria-pressed="true">' +
          '<span class="dcal-pay-radio2"></span>' +
          '<span style="flex:1;min-width:0">' +
            '<span class="dcal-pay-title">' + ICO_CARD + 'Pay Online</span>' +
            '<span class="dcal-pay-sub">Instant &amp; secure — pay now</span>' +
            '<span class="dcal-pay-chips">' +
              '<span class="dcal-pay-chip">' + BR_PHONEPE + '</span>' +
              '<span class="dcal-pay-chip">' + BR_GPAY + '</span>' +
              '<span class="dcal-pay-chip">' + BR_PAYTM + '</span>' +
              '<span class="dcal-pay-chip">' + BR_UPI + '</span>' +
              '<span class="dcal-pay-chip">' + BR_RUPAY + '</span>' +
              '<span class="dcal-pay-chip">' + BR_VISA + '</span>' +
              '<span class="dcal-pay-chip">' + BR_MC + '</span>' +
            '</span>' +
          '</span>' +
        '</div>' +
        '<div class="dcal-pay-card" data-opt="cod" role="button" tabindex="0" aria-pressed="false">' +
          '<span class="dcal-pay-radio2"></span>' +
          '<span style="flex:1;min-width:0">' +
            '<span class="dcal-pay-title">' + ICO_CASH + 'Cash on Delivery</span>' +
            '<span class="dcal-pay-sub">Pay in cash when your order arrives</span>' +
          '</span>' +
        '</div>' +
      '</div>' +
      '<button class="dcal-btn" data-buy-continue style="margin-top:4px">Continue</button>';
    var opts = [].slice.call(buyBody().querySelectorAll('[data-opt]'));
    var selected = 'prepaid';
    function select(v) {
      selected = v;
      opts.forEach(function (o) { var on = o.getAttribute('data-opt') === v; o.classList.toggle('sel', on); o.setAttribute('aria-pressed', on ? 'true' : 'false'); });
    }
    opts.forEach(function (o) {
      o.addEventListener('click', function () { select(o.getAttribute('data-opt')); });
      o.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(o.getAttribute('data-opt')); } });
    });
    buyBody().querySelector('[data-buy-continue]').addEventListener('click', function () {
      if (selected === 'cod') renderCodForm(items, fromCart);
      else { closeBuyOverlay(); openMagic(items, fromCart); }   // Pay Online -> Razorpay
    });
    buyOverlay.classList.add('open');
    document.documentElement.classList.add('dcal-lock');
  }

  // Cash on Delivery: collect the delivery address here, then place an unpaid order.
  function renderCodForm(items, fromCart) {
    var u = currentUser() || {};
    buyBody().innerHTML =
      '<button type="button" class="dcal-link" data-cod-back style="background:none;border:none;color:#0077B6;cursor:pointer;font-size:14px;margin-bottom:8px">&larr; Back</button>' +
      '<h3 class="dcal-h">Delivery address</h3>' +
      '<p class="dcal-sub">Where should we deliver your Cash on Delivery order?</p>' +
      addressFormHTML({ name: u.name || '', phone: u.mobile || '' }, 'magiccod') +
      '<button class="dcal-btn" data-cod-place>Place COD Order</button>';
    wireAddressForm('magiccod');
    buyBody().querySelector('[data-cod-back]').addEventListener('click', function () { openBuyOptions(items, fromCart); });
    buyBody().querySelector('[data-cod-place]').addEventListener('click', function () {
      var addr = readAddressForm('magiccod');
      var err = addr ? validateAddress(addr) : 'Please fill in the address.';
      var errBox = buyBody().querySelector('[data-addr-err]');
      if (err) { if (errBox) { errBox.textContent = err; errBox.classList.add('show'); } return; }
      var btn = buyBody().querySelector('[data-cod-place]'); if (btn) { btn.disabled = true; btn.textContent = 'Placing order…'; }
      // manual COD -> unpaid order (no Razorpay); server re-prices from the catalog
      placeMagicOrder(items, { paid: false }, addr, fromCart)
        .then(function () { closeBuyOverlay(); })
        .catch(function (e) {
          if (errBox) { errBox.textContent = (e && e.message) || 'Could not place the order. Please check your details and try again.'; errBox.classList.add('show'); }
          if (btn) { btn.disabled = false; btn.textContent = 'Place COD Order'; }
        });
    });
  }

  /* ---------- Razorpay Magic Checkout (one-click, PREPAID — "Pay Online") ----------
     Opens Razorpay's modal (address + online payment). COD is handled manually above,
     so disable Razorpay's own COD in the dashboard. The SERVER prices the order from
     the catalog, so the amount can't be tampered with. */
  function openMagic(items, fromCart) {
    if (!items || !items.length) { toast('Your cart is empty.'); return; }
    loadPaymentConfig()
      .then(function () { return api('POST', '/api/payment/create-order', { items: items, coupon: '', mobile: sessionMobile() }); })
      .then(function (order) {
        return loadRazorpay().then(function (ok) {
          if (!ok) throw new Error('Razorpay failed to load');
          var u = currentUser() || {};
          var rzp = new window.Razorpay({
            key: order.keyId, amount: order.amount, currency: order.currency,
            name: "D'Cal", description: 'Order payment',
            image: location.origin + '/img/dcal-logo.png',
            order_id: order.orderId,
            one_click_checkout: true,   // <- turns on Magic Checkout (address inside modal)
            show_coupons: false,        // coupons configured in the Razorpay Dashboard
            prefill: { name: u.name || '', email: u.email || '', contact: u.mobile || '' },
            theme: { color: '#0077B6' },
            handler: function (resp) { finishMagicOrder(items, order.orderId, resp, fromCart); }
          });
          rzp.on('payment.failed', function () { toast('Payment failed. Please try again.'); });
          rzp.open();
        });
      })
      .catch(function (e) {
        toast((e && e.message) ? ('Could not start checkout: ' + e.message) : 'Could not start checkout. Please try again.');
      });
  }

  // Magic Checkout completion — handles BOTH prepaid and COD (both chosen inside
  // Razorpay's modal). COD comes back without a captured payment id.
  function finishMagicOrder(items, orderId, resp, fromCart) {
    var paymentId = (resp && resp.razorpay_payment_id) || '';
    // Always record the order — the SERVER is the source of truth for the paid flag.
    var save = function (paid) {
      var payInfo = { paid: paid, paymentId: paymentId, razorpayOrderId: orderId };
      return api('GET', '/api/payment/magic-address/' + encodeURIComponent(orderId))
        .then(function (r) { return (r && r.address) || {}; }, function () { return {}; })
        .then(function (addr) { return placeMagicOrder(items, payInfo, addr, fromCart); })
        .catch(function () { toast('Order could not be saved — please contact support' + (paymentId ? ' with payment id ' + paymentId : '') + '.'); });
    };
    if (!paymentId) { save(false); return; }   // no payment id at all -> unpaid
    // verify tells us COD vs online — Magic COD returns a valid payment with method
    // 'cod' (no money captured), so it must stay UNPAID. Server makes the final call.
    api('POST', '/api/payment/verify', resp)
      .then(function (v) {
        if (!v || !v.valid) { toast('Payment could not be verified. Please contact support with payment id ' + paymentId + '.'); return; }
        save(!v.cod);
      }, function () { save(false); });   // verify network error -> optimistic unpaid; server reconciles
  }

  // Returns a promise. The SERVER re-prices from the catalog and decides the paid
  // flag — we AWAIT it and only report success if the server actually saved the
  // order, so a tampered/mispriced/unsaved order can never show a fake confirmation.
  function placeMagicOrder(items, payInfo, addr, fromCart) {
    payInfo = payInfo || {}; addr = addr || {};
    if (!items || !items.length) return Promise.reject(new Error('Your cart is empty.'));
    var subtotal = items.reduce(function (s, i) { return s + priceNum(i.price) * (i.qty || 1); }, 0);
    var mobile = sessionMobile();
    if (!addr.phone && mobile) addr.phone = mobile;
    var order = {
      id: genOrderId(),
      title: items[0].title + (items.length > 1 ? ' + ' + (items.length - 1) + ' more' : ''),
      total: money(subtotal), image: items[0].image, items: items.slice(),
      address: addr, payment: payInfo.paid ? 'Prepaid (Razorpay)' : 'Cash on Delivery',
      coupon: '', discount: 0,
      paid: !!payInfo.paid, paymentId: payInfo.paymentId || '',
      razorpayOrderId: payInfo.razorpayOrderId || '',
      date: Date.now(), status: 'Confirmed'
    };
    return api('POST', '/api/orders', {
      orderId: order.id, mobile: mobile,
      customerName: (users()[mobile] || {}).name || addr.name || '',
      title: order.title, image: order.image, items: order.items,
      address: order.address, payment: order.payment,
      paid: order.paid, paymentId: order.paymentId, razorpayOrderId: order.razorpayOrderId,
      coupon: '', status: order.status, date: order.date
    }).then(function (r) {
      var saved = (r && r.order) || {};
      if (saved.orderId) order.id = saved.orderId;   // server assigns the real number (DC01WS00001…)
      order.total = saved.total || order.total;      // server is authoritative for
      order.paid = !!saved.paid;                     // total, paid flag, and the
      if (saved.payment) order.payment = saved.payment;   // Prepaid/COD label
      var list = orders(); list.unshift(order); saveOrders(list);
      if (fromCart) { cartSave([]); setCouponCode(''); renderCartPage(); }   // repaint the (now empty) cart
      updateCartBubbles();
      toast(order.paid ? 'Payment successful! 🎉' : 'Order placed — pay on delivery.');
      if (mobile) pullOrders(mobile).then(function () { if (typeof openProfile === 'function') openProfile('orders'); });
      else if (typeof openProfile === 'function') openProfile('orders');
      return saved;
    });
  }

  function proceedPlaceOrder() {
    if (cartTotal() <= 0) { placeCartOrder({ paid: false }); return; }   // free order: no gateway
    if (checkout.payment === 'cod') { placeCartOrder({ paid: false }); return; }
    if (razorpayOn()) { payWithRazorpay(); return; }
    // RAZORPAY ONLY: with no gateway configured we must never record a paid order,
    // so refuse instead of simulating a successful payment.
    var errBox = document.querySelector('[data-pf-err]');
    var noCod = kitOnly();                                // the kit has no Cash on Delivery to fall back on
    if (errBox) {
      errBox.textContent = 'Online payment is unavailable right now — Razorpay is not configured.' + (noCod ? ' Please try again later.' : ' Please choose Cash on Delivery.');
      errBox.classList.add('show');
    }
    toast(noCod ? 'Online payment is unavailable right now. Please try again later.' : 'Online payment unavailable — please choose Cash on Delivery.');
    resetPlaceBtn();
  }

  function payWithRazorpay() {
    var btn = document.querySelector('.dcal-co-place');
    if (btn) { btn.disabled = true; btn.textContent = 'Starting secure payment…'; }
    // The SERVER prices the cart (items + coupon, keyed to this customer) and
    // returns the Razorpay order. We never send a client-computed amount, so the
    // charge can't be tampered with.
    api('POST', '/api/payment/create-order', {
      items: cartGet(), coupon: getCouponCode(), mobile: sessionMobile(),
      useWallet: computeTotals(cartSubtotal()).wallet > 0   // the server spends it only when told to
    })
      .then(function (order) {
        return loadRazorpay().then(function (ok) {
          if (!ok) throw new Error('Razorpay script failed to load');
          var u = currentUser() || {};
          var addr = checkout.address || {};
          var rzp = new window.Razorpay({
            key: order.keyId,
            amount: order.amount,
            currency: order.currency,
            name: "D'Cal",
            description: 'Order payment',
            image: location.origin + '/img/dcal-logo.png',
            order_id: order.orderId,
            prefill: { name: addr.name || u.name || '', email: u.email || '', contact: addr.phone || u.mobile || '' },
            theme: { color: '#0077B6' },
            handler: function (resp) {
              api('POST', '/api/payment/verify', resp).then(function (v) {
                // Pass razorpayOrderId so the order-save step can match the verified
                // payment on the server and record the order as truly paid.
                if (v && v.valid) placeCartOrder({ paid: true, paymentId: resp.razorpay_payment_id, razorpayOrderId: order.orderId });
                else { toast('Payment could not be verified. Please contact support.'); resetPlaceBtn(); }
              }).catch(function () { toast('Payment verification failed.'); resetPlaceBtn(); });
            },
            modal: { ondismiss: resetPlaceBtn }
          });
          rzp.on('payment.failed', function () { toast('Payment failed. Please try again.'); resetPlaceBtn(); });
          rzp.open();
          // for exactly what Razorpay was opened for (net of any coupon and wallet)
          trackItems('AddPaymentInfo', cartGet(), { value: order.amount / 100, razorpayOrderId: order.orderId });
        });
      })
      .catch(function (e) {
        // Could not start a real payment (server/network/pricing issue). Do NOT
        // place a silent unpaid order — surface the error and let the customer retry.
        toast((e && e.message) ? ('Could not start payment: ' + e.message) : 'Could not start payment. Please try again.');
        resetPlaceBtn();
      });
  }

  /* ---------- Place the order ---------- */
  function placeCartOrder(payInfo) {
    payInfo = payInfo || {};
    var cart = cartGet(); if (!cart.length) return;
    var t = computeTotals(cartSubtotal());
    var addr = checkout.address || getDefaultAddress() || {};
    var payLabel = t.total <= 0 ? 'Free order'          // same label the server stores
      : (PAY_METHODS.filter(function (p) { return p.id === checkout.payment; })[0] || {}).label || 'UPI';
    var wasCod = t.total > 0 && checkout.payment === 'cod';
    var newOrder = {
      id: genOrderId(),   // temporary local id — the SERVER assigns the real number (DC01WS00001…)
      title: cart[0].title + (cart.length > 1 ? ' + ' + (cart.length - 1) + ' more' : ''),
      total: money(t.total), image: cart[0].image, items: cart.slice(),
      address: addr, payment: payLabel,
      coupon: t.code, discount: t.discount, shipping: t.shipping, walletUsed: t.wallet,
      paid: !!payInfo.paid, paymentId: payInfo.paymentId || '',
      razorpayOrderId: payInfo.razorpayOrderId || '',
      date: Date.now(), status: 'Confirmed'
    };
    var list = orders(); list.unshift(newOrder); saveOrders(list);
    cartSave([]); setCouponCode(''); setUseWallet(false); updateCartBubbles();
    checkout = { address: null, addressId: null, payment: 'upi' };
    var payNote = payInfo.paid
      ? 'Paid online via <b>' + esc(payLabel) + '</b> ✓'
      : (wasCod || payLabel === 'Cash on Delivery'
          ? 'Payment: <b>Cash on Delivery</b>'
          : 'Payment: <b>' + esc(payLabel) + '</b>');

    var root = document.getElementById('dcal-cart-root');
    // brief interim state while the server confirms and assigns the order number
    if (root) root.innerHTML =
      '<div class="glass" style="max-width:560px;margin:0 auto;padding:48px;text-align:center;background:#fff">' +
        '<h2 style="font-size:22px;font-weight:700;margin:0">Placing your order…</h2>' +
        '<p class="lead" style="margin:10px auto 0">Just a moment while we confirm it.</p></div>';

    // what the order did to the wallet, from the server's saved order (it decides
    // whether this kit earned the ₹500); without one, nothing is claimed
    function walletLine(saved) {
      var credit = Number(saved && saved.walletCredit) || 0, used = Number(saved && saved.walletUsed) || 0;
      if (credit > 0) return '<div class="dcal-wallet-note dcal-wallet-note--gift" style="max-width:420px;margin:0 auto 16px;text-align:left">' +
        '<b>🎁 ' + rupees(credit) + ' added to your <a href="/wallet">D’Cal wallet</a></b>' +
        '<span>' + rupees(credit) + ' off your next D’Cal order.</span></div>';
      if (used > 0) return '<p style="color:#0B6E4F;font-weight:700;font-size:14px;margin:0 auto 8px">' + rupees(used) + ' paid from your D’Cal wallet ✓</p>';
      return '';
    }
    // what this order saved them: MRP over price on each paid line (the catalog's
    // `was`, the struck price they saw), plus the coupon. The wallet is said on its own line.
    var mrpSaved = 0;
    if (CATALOG) cart.forEach(function (it) {
      var p = CATALOG[catalogSlug(it)];
      if (p && !p.free) mrpSaved += Math.max(0, (Number(p.was) || 0) - (Number(p.price) || 0)) * (Number(it.qty) || 1);
    });
    var savedAll = mrpSaved + t.discount;
    var savedLine = savedAll > 0
      ? '<p style="color:#0B6E4F;font-weight:700;font-size:14px;margin:0 auto 8px">You saved ' + money(savedAll) + ' on this order' +
        (t.discount > 0 ? ', ' + money(t.discount) + ' of it with ' + esc(t.code) : '') + ' 🎉</p>'
      : '';
    function showConfirmation(orderId, saved) {
      if (root) root.innerHTML =
        '<div class="glass" style="max-width:560px;margin:0 auto;padding:48px;text-align:center;background:#fff">' +
          '<div style="color:#0B6E4F;display:flex;justify-content:center"><svg width="58" height="58" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.801 10A10 10 0 1 1 17 3.335"/><path d="m9 11 3 3L22 4"/></svg></div>' +
          '<h2 style="font-size:24px;font-weight:700;margin:14px 0 8px">Order placed! 🎉</h2>' +
          '<p class="lead" style="margin:0 auto 8px">Thank you, ' + esc((addr.name || '').split(' ')[0] || 'friend') + '! Your order is confirmed.</p>' +
          '<div style="display:inline-block;background:#F4FCFE;border:1px solid #CAF0F8;border-radius:12px;padding:10px 20px;margin:6px auto 16px"><span style="font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#0077B6">Order number</span><br><b style="font-size:18px;color:#0B1220;letter-spacing:.02em">#' + esc(orderId) + '</b></div>' +
          savedLine +
          walletLine(saved) +
          '<p style="color:#64748B;font-size:14px;margin:0 auto 24px">' + payNote + ' · Save your order number to track it anytime.</p>' +
          '<div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap">' +
            '<a href="/track-order?order=' + encodeURIComponent(orderId) + '" class="dcal-btn" style="display:inline-flex;width:auto;text-decoration:none">Track order →</a>' +
            '<a href="/collection" class="dcal-btn dcal-btn--ghost" style="display:inline-flex;width:auto;text-decoration:none;background:#fff;color:#0077B6;border:1.5px solid #CAF0F8">Continue shopping</a>' +
          '</div>' +
          '<p class="dcal-co-partner">Sell soft water in your city: <a href="/partner/">become a D’Cal partner ›</a></p></div>';
      toast('Order placed! 🎉');
    }

    // save to the central DB; the server is authoritative for the order number
    pushOrder(newOrder, sessionMobile()).then(function (r) {
      var saved = (r && r.order) || {};
      if (saved.orderId) {
        newOrder.id = saved.orderId;
        var l = orders(); if (l[0]) { l[0].id = saved.orderId; l[0].walletCredit = Number(saved.walletCredit) || 0; saveOrders(l); }
      }
      trackPurchase(saved, cart);
      showConfirmation(newOrder.id, saved);
      loadWallet();                                       // the ₹500 in, or out, for the next cart
    }).catch(function () {
      toast('Your order is saved on this device, but syncing to our system failed — please contact support to confirm it.');
      showConfirmation(newOrder.id);
    });
  }

  /* ====================================================
     PUBLIC API + INIT
     ==================================================== */
  /* ---- Signing in BY VOICE (js/voice-assistant.js) ----
     A customer who cannot type is stuck at a box that wants a mobile number.
     These let the voice assistant see what the open box is waiting for, type
     what the customer SAID into it, and press that step's button — the same
     button, so every check the box makes still applies. */
  function shownField(n) { return !!(n && n.offsetWidth > 0 && !n.disabled); }
  // -> {kind:'phone'|'code'|'name'|'email', input|boxes} for the open box, or null
  function voiceField() {
    if (!overlay || !overlay.classList.contains('open')) return null;
    var step = modal.querySelector('.dcal-step.active');
    if (!step) return null;
    function first(sel) {
      var a = step.querySelectorAll(sel);
      for (var i = 0; i < a.length; i++) if (shownField(a[i])) return a[i];
      return null;
    }
    var n, boxes = [].slice.call(step.querySelectorAll('[data-otp-boxes] input'));
    if ((n = first('input[type="tel"]'))) return { kind: 'phone', input: n };     // all three phone steps
    if (boxes.length && shownField(boxes[0])) return { kind: 'code', boxes: boxes };
    if ((n = first('[data-em-code]'))) return { kind: 'code', input: n };
    if ((n = first('[data-pf-name]')) && !n.value.trim()) return { kind: 'name', input: n };   // new account: name, then email
    if ((n = first('input[type="email"]'))) return { kind: 'email', input: n };    // email step, profile, or under the Google button
    return null;
  }
  // Type `value` into the field the box is waiting for. -> what is now in it, or null
  function voiceFill(value) {
    var f = voiceField();
    if (!f) return null;
    var v = String(value || '');
    if (f.kind === 'email') v = v.trim().toLowerCase();
    else if (f.kind === 'name') v = v.trim().slice(0, 60);
    else v = v.replace(/\D/g, '').slice(0, f.kind === 'code' ? 6 : 10);
    if (f.boxes) f.boxes.forEach(function (b, i) { b.value = v.charAt(i); });
    else f.input.value = v;
    // a stale "enter a valid number" under the field would contradict what is now in it
    modal.querySelectorAll('.dcal-err.show').forEach(function (e) { e.textContent = ''; e.classList.remove('show'); });
    return v;
  }
  // Press the button that belongs to that field — the first one after it.
  function voiceSubmit() {
    var f = voiceField();
    if (!f) return false;
    var field = f.input || f.boxes[0];
    var btns = modal.querySelectorAll('.dcal-step.active .dcal-btn');
    for (var i = 0; i < btns.length; i++) {
      if (shownField(btns[i]) && (field.compareDocumentPosition(btns[i]) & Node.DOCUMENT_POSITION_FOLLOWING)) { btns[i].click(); return true; }
    }
    return false;
  }
  // The new-account step asks for a name AND an email. Said in one breath
  // ("my name is … and my email is …"), each goes into its own box.
  function voiceProfile() {
    var n = overlay && overlay.classList.contains('open') && modal.querySelector('.dcal-step.active [data-pf-name]');
    return shownField(n) ? n : null;
  }
  function voiceFillProfile(f) {
    var n = voiceProfile();
    if (!n) return null;
    var e = modal.querySelector('.dcal-step.active [data-pf-email]');
    if (f && f.name) n.value = String(f.name).trim().slice(0, 60);
    if (f && f.email && e) e.value = String(f.email).trim().toLowerCase();
    modal.querySelectorAll('.dcal-err.show').forEach(function (x) { x.textContent = ''; x.classList.remove('show'); });
    return { name: n.value.trim(), email: e ? e.value.trim() : '' };
  }
  // The error the box is showing right now, if any (e.g. "Incorrect OTP").
  function voiceError() {
    var e = overlay && overlay.classList.contains('open') && modal.querySelector('.dcal-step.active .dcal-err.show');
    return e ? e.textContent : '';
  }

  window.DcalAuth = {
    open: openAuth,
    openProfile: openProfile,
    isLoggedIn: isLoggedIn,
    user: currentUser,
    logout: logout,
    require: function (cb) { if (isLoggedIn()) cb(); else { pendingAction = cb; openAuth(); } },
    // the /wallet page: -> Promise<the wallet as the server last said it>
    wallet: function () { return loadWallet().then(function (w) { return w.loaded ? w : null; }); },
    // by voice: what the open box wants, type it in, press its button, read its error
    waiting: function () { var f = voiceField(); return f ? f.kind : null; },
    fill: voiceFill,
    submit: voiceSubmit,
    error: voiceError,
    inProfile: function () { return !!voiceProfile(); },
    fillProfile: voiceFillProfile
  };

  /* ====================================================
     THE STORE BY VOICE  (window.DcalStore)
     Everything a customer can do with a finger — add to the cart, change a
     quantity, apply a coupon, start checkout, save to the wishlist — as plain
     functions, so the voice assistant (js/voice-assistant.js) can do it for a
     customer who cannot read. Each one goes through exactly the same code as
     the buttons: same cart key, same login gate, same coupon checks, same
     checkout. Nothing here touches the network except the coupon check the
     cart page already makes.
     ==================================================== */
  var CATALOG = null, catalogWait = null;
  function loadCatalog() {
    if (CATALOG) return Promise.resolve(CATALOG);
    if (catalogWait) return catalogWait;
    catalogWait = fetch('/data/catalog.json', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (c) { CATALOG = c || {}; try { repriceCart(); } catch (e) {} return CATALOG; })
      .catch(function () { CATALOG = {}; return CATALOG; });
    return catalogWait;
  }
  setTimeout(function () { loadCatalog(); }, 4000);          // warm, so the first "add" is instant
  // the catalog slug a cart line is for: by slug or id, else by title, as server.js slugOf
  function catalogSlug(it) {
    if (!CATALOG || !it) return '';
    var slug = CATALOG[it.slug] ? it.slug : (CATALOG[it.id] ? it.id : '');
    if (!slug) {
      var t = String(it.title || '').replace(/[’‘']/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
      Object.keys(CATALOG).forEach(function (s) { if (String(CATALOG[s].title || '').toLowerCase() === t) slug = s; });
    }
    return slug;
  }
  // Out of stock per data/catalog.json ("outOfStock": true), the same flag the
  // server refuses orders by. False until the catalog has loaded; the cart page
  // paints again once it has.
  function soldOut(it) {
    var slug = catalogSlug(it);
    return !!(slug && CATALOG[slug].outOfStock);
  }
  // A cart line keeps the price it was added at, but the server charges today's
  // catalog price (server.js priceCart). When prices change (21 Oct 2026: matched
  // to Amazon.in) a cart filled before would show one total and be charged
  // another, so every line takes the catalog's price as soon as it has loaded,
  // and the cart is drawn again if one moved while it is on screen.
  function repriceCart() {
    var cart = cartGet(), moved = false;
    cart.forEach(function (it) {
      var slug = catalogSlug(it), now = slug ? CATALOG[slug].price : null;
      if (typeof now !== 'number' || priceNum(it.price) === now) return;
      it.price = money(now); moved = true;
    });
    if (!moved) return;
    cartSave(cart);
    if (coVoiceStep() === 'cart') renderCartPage();
  }
  function slugOnThisPage() {
    try { var m = location.pathname.match(/\/product\/([^\/?#]+)/i); return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
  }
  // a cart item for a product, from the page when we are on it (exact price
  // hooks), else from the catalog
  function itemFor(slug, qty) {
    if (slugOnThisPage() === slug) { var p = pageProduct(); p.qty = qty; return Promise.resolve(p); }
    return loadCatalog().then(function (c) {
      var p = c && c[slug];
      if (!p) return null;
      return {
        id: slug, slug: slug,
        title: String(p.title || slug).slice(0, 80),
        price: '₹' + Number(p.price || 0).toLocaleString('en-IN'),
        image: p.img ? '/images/' + p.img : '',
        qty: qty
      };
    });
  }
  function onCartPage() { return !!document.getElementById('dcal-cart-root'); }
  function repaint() { updateCartBubbles(); if (onCartPage()) renderCartPage(); }
  function findInCart(cart, slug) { for (var i = 0; i < cart.length; i++) { if (String(cart[i].slug || cart[i].id || '') === slug) return i; } return -1; }
  function wishList() { try { return (JSON.parse(localStorage.getItem('dcal_wishlist') || '[]') || []).map(function (s) { return s === 'water-softener' ? 'water-conditioner' : s; }); } catch (e) { return []; } }
  function wishSave(a) {
    try { localStorage.setItem('dcal_wishlist', JSON.stringify(a.slice(0, 200))); } catch (e) {}
    document.querySelectorAll('[data-wish]').forEach(function (b) { b.classList.toggle('active', a.indexOf(b.getAttribute('data-wish')) > -1); });
  }

  /* ---- The checkout BY VOICE (js/voice-assistant.js) ----
     Which step is on screen; the address form typed in from what the customer
     said (pincode lookup and all); and the step's own button pressed — so every
     check the page makes (10-digit mobile, 6-digit pincode, state, city) still
     decides, exactly as if they had typed and tapped. */
  function coVoiceRoot() { return document.getElementById('dcal-cart-root'); }
  function coVoiceStep() {
    var r = coVoiceRoot();
    if (!r) return null;
    if (r.querySelector('.dcal-addr-save')) return 'form';                 // Add / Edit address
    if (r.querySelector('input[name="dcal-addr"]')) return 'pick';         // choose a saved address
    if (r.querySelector('.dcal-co-place')) return 'payment';
    if (r.querySelector('.dcal-co-next')) return 'summary';
    if (r.querySelector('.dcal-cart-checkout')) return 'cart';             // the cart, before checkout
    return null;
  }
  function voiceAddressBox() {
    var all = document.querySelectorAll('[data-addr-form]');
    for (var i = 0; i < all.length; i++) if (all[i].offsetWidth > 0) return all[i];
    return null;
  }
  // a <select> option that is, or contains, what they said ("Madhapur" in "Madhapur S.O")
  function pickOption(sel, val) {
    var v = String(val || '').toLowerCase().trim(), i, o;
    if (!v) return false;
    for (i = 0; i < sel.options.length; i++) if (sel.options[i].value.toLowerCase() === v) { sel.selectedIndex = i; return true; }
    for (i = 0; i < sel.options.length; i++) {
      o = sel.options[i].value.toLowerCase();
      if (o && o !== '__other__' && v.length >= 4 && (o.indexOf(v) !== -1 || v.indexOf(o) !== -1)) { sel.selectedIndex = i; return true; }
    }
    return false;
  }
  // -> Promise<{values, missing}> once the pincode has filled state & city, or null
  function voiceFillAddress(f) {
    var box = voiceAddressBox();
    if (!box || !f) return Promise.resolve(null);
    var scope = box.getAttribute('data-addr-form');
    function field(k) { return box.querySelector('[data-co="' + k + '"]'); }
    function set(k, v) { var el = field(k); if (el && v) el.value = v; }
    set('name', f.name); set('phone', f.phone); set('line', f.line); set('landmark', f.landmark);
    var wait = null;
    if (f.pincode && f.pincode !== (field('pincode') || {}).value) { set('pincode', f.pincode); wait = lookupPincode(scope, f.pincode); }
    return Promise.resolve(wait).catch(function () {}).then(function () {
      var st = field('state');
      if (f.state && st && !st.value) setSelectValue(st, f.state);           // the pincode's own state wins
      var city = field('city');
      if (f.city && city) {
        if (city.tagName !== 'SELECT') city.value = f.city;
        else if (!pickOption(city, f.city) && !city.value) cityToText(box, f.city);   // no pincode list to pick from
      }
      var err = box.querySelector('[data-addr-err]'); if (err) err.textContent = '';
      var a = readAddressForm(scope);
      return { values: a, missing: addressMissing(a) };
    });
  }
  // Press the step's own button: Save & continue / Deliver here / Continue to Payment / Place Order.
  function voiceCheckoutNext() {
    var r = coVoiceRoot();
    var b = r && r.querySelector('.dcal-addr-save, .dcal-co-place, .dcal-co-next');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  }

  // Same checks as the cart page's Apply button, same server validation.
  function couponTry(code) {
    code = String(code || '').trim().toUpperCase();
    var c = COUPONS[code], msg;
    function no(reason, text) { toast(text); return Promise.resolve({ ok: false, reason: reason, text: text }); }
    if (!c) return no('invalid', 'Invalid or expired coupon code');
    var base = eligibleSubtotal(c);
    if (c.slugs && base <= 0) return no('only', 'This code is valid only on ' + c.only);
    if (c.min && base < c.min) return no('min', 'Add items worth ' + money(c.min) + ' to use this code');
    return validateCouponServer(code, cartSubtotal()).then(function (r) {
      if (!r || !r.ok) { msg = (r && r.reason) || 'This coupon can’t be applied'; toast(msg); return { ok: false, reason: 'server', text: msg }; }
      setCouponCode(code); toast('Coupon ' + code + ' applied 🎉'); repaint();
      return { ok: true };
    });
  }

  window.DcalStore = {
    // the checkout, by voice
    checkoutStep: coVoiceStep,
    fillAddress: voiceFillAddress,
    checkoutNext: voiceCheckoutNext,
    checkoutError: function () { var e = document.querySelector('#dcal-cart-root [data-addr-err]'); return e ? e.textContent : ''; },
    payWith: function (id) {
      var r = coVoiceRoot(), inp = r && r.querySelector('input[name="dcal-pay"][value="' + id + '"]');
      if (!inp) return false;
      inp.checked = true;
      inp.dispatchEvent(new Event('change'));   // the page's own handler: selection, label, total
      return true;
    },
    paymentMethod: function () { return checkout.payment; },
    total: function () { return Math.round(cartTotal()); },
    loggedIn: isLoggedIn,
    login: function () { openAuth(); },
    product: function (slug) { return CATALOG ? (CATALOG[slug] || null) : null; },
    cart: function () { return cartGet().map(function (i) { return { id: i.id, slug: i.slug || i.id, title: i.title, price: i.price, qty: i.qty || 1 }; }); },
    // The free Demo Kit, as its page's Add to Cart orders it, minus the jump
    // to /cart. Not signed in: the box opens and this settles once they are
    // (typed or spoken). -> Promise<{ok, reason}>
    freeKit: function () {
      return new Promise(function (done) {
        if (isLoggedIn()) kitAdd().then(done);
        else { pendingAction = function () { kitAdd().then(done); }; openAuth(); }
      });
    },
    // Add — behind the same sign-in gate as the button. Not signed in: the
    // sign-in box opens, and the add completes by itself once they are.
    add: function (slug, qty) {
      qty = Math.max(1, Math.min(99, parseInt(qty, 10) || 1));
      var run = function () {
        // the catalog first: on the product's own page itemFor() never loads it
        loadCatalog().then(function () { return itemFor(slug, qty); }).then(function (p) {
          if (!p) { toast('Sorry, I could not find that product'); return; }
          if (soldOut(p)) { toast('Sorry, ' + p.title + ' is out of stock right now'); return; }
          var cart = cartGet(), k = findInCart(cart, slug);
          if (k > -1) cart[k].qty = Math.min(99, (cart[k].qty || 1) + qty); else cart.push(p);
          cartSave(cart); repaint();
          trackItems('AddToCart', [{ slug: slug, id: p.id, title: p.title, price: p.price, qty: qty }]);
          toast('Added to cart ✓');
        });
      };
      if (isLoggedIn()) run(); else { pendingAction = run; openAuth(); }
      return isLoggedIn();
    },
    remove: function (slug) {
      var cart = cartGet(), k = findInCart(cart, slug);
      if (k < 0) return false;
      cart.splice(k, 1); cartSave(cart); repaint(); toast('Removed from cart');
      return true;
    },
    setQty: function (slug, qty) {
      qty = parseInt(qty, 10);
      var cart = cartGet(), k = findInCart(cart, slug);
      if (k < 0) return false;
      if (!(qty >= 1)) { cart.splice(k, 1); } else cart[k].qty = Math.min(99, qty);
      cartSave(cart); repaint();
      return true;
    },
    clear: function () { cartSave([]); setCouponCode(''); setUseWallet(false); repaint(); toast('Cart cleared'); return true; },
    // Same checks as the cart page's Apply button, same server validation.
    coupon: function (code) { return couponTry(code).then(function (r) { return r.ok; }); },
    // -> Promise<{ok, reason: 'invalid'|'only'|'min'|'server', text}> — the outcome,
    // so the voice says what HAPPENED, never "applied" before the check
    couponTry: couponTry,
    couponCodes: function () { return Object.keys(COUPONS); },
    // Start buying. On the cart page it opens right here (behind the sign-in
    // gate, like the button); anywhere else it says where to go: /cart, which
    // then opens checkout on arrival — the same route as "Buy now".
    checkout: function () {
      if (!cartGet().length) { toast('Your cart is empty'); return null; }
      if (cartGet().some(soldOut)) { toast('Please remove the out-of-stock item first'); return null; }
      if (onCartPage()) {
        // Already checking out: never start over. "Proceed with payment" said on
        // the summary used to land here and throw them back to step one — a loop.
        var st = coVoiceStep();
        if (st && st !== 'cart') return null;
        window.DcalAuth.require(function () { loadPaymentConfig().then(function () { magicOn() ? openBuyOptions(cartGet(), true) : startCheckout(); }); });
        return null;
      }
      try { sessionStorage.setItem('dcal_buynow', '1'); } catch (e) {}
      return '/cart';
    },
    wish: function (slug, on) {
      var a = wishList(), i = a.indexOf(slug);
      if (on && i < 0) a.push(slug);
      if (!on && i > -1) a.splice(i, 1);
      wishSave(a);
      toast(on ? 'Saved to wishlist ♥' : 'Removed from wishlist');
      return true;
    },
    wishlist: wishList
  };

  function init() {
    updateHeader();
    updateCartBubbles();
    // a product's own page: Meta's ViewContent, priced once the catalog is in
    var viewed = slugOnThisPage();
    if (viewed) loadCatalog().then(function (c) { if (c && c[viewed]) trackItems('ViewContent', [{ slug: viewed, qty: 1 }]); });
    renderCartPage();                    // (on /cart this also asks for the wallet)
    if (isLoggedIn() && !walletState.asked) loadWallet();   // the account menu shows its balance
    // "Buy Now" from a product page lands here -> open checkout straight away, skipping
    // the cart review (the flag is set by doBuyNow before it navigates to /cart).
    if (document.getElementById('dcal-cart-root')) {
      var wantCheckout = false;
      try { if (sessionStorage.getItem('dcal_buynow') === '1') { wantCheckout = true; sessionStorage.removeItem('dcal_buynow'); } } catch (e) {}
      if (wantCheckout && cartGet().length) {
        // the catalog too: lines added before a price change are repriced (repriceCart) before any total is drawn
        window.DcalAuth.require(function () { Promise.all([loadPaymentConfig(), loadCatalog()]).then(function () { magicOn() ? openBuyOptions(cartGet(), true) : startCheckout(); }); });
      }
    }
    loadPaymentConfig();   // learn early if Magic Checkout is on (drives Buy Now + hides the address book)
    // Learn which login methods the server offers, then reconcile our local session.
    api('GET', '/api/config').then(function (c) {
      if (c && c.googleClientId) GOOGLE_CLIENT_ID = c.googleClientId;
      GOOGLE_REDIRECT = !!(c && c.googleRedirect);
      EMAIL_LOGIN = !!(c && c.emailLogin);
      handleLoginRedirect();   // process ?login=… now that we know which methods exist
      var secure = !!GOOGLE_CLIENT_ID || EMAIL_LOGIN;
      var m = sessionMobile();
      if (!m) return;
      if (secure) {
        // A real verification method is configured. The session cookie is the source
        // of truth: if the server no longer recognizes us, quietly require re-login
        // (the cookie can't be minted from a bare phone number anymore).
        api('GET', '/api/session/me').then(function (s) {
          if (!s || !s.loggedIn) { LS.removeItem(K_SESSION); updateHeader(); updateCartBubbles(); }
        }).catch(function () {});
      } else {
        // No secure method yet — keep the interim behavior: refresh the cookie from
        // the locally-remembered number so the store keeps working.
        api('POST', '/api/login', { mobile: m, resume: true }).catch(function () {});
      }
    }).catch(function () {
      handleLoginRedirect();   // still finish a Google redirect even if /api/config failed
      var m = sessionMobile();
      if (m) api('POST', '/api/login', { mobile: m, resume: true }).catch(function () {});
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
