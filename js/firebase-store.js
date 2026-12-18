/**
 * SnackzTin 100% Firebase Cloud Firestore Data Layer + Google Drive (Apps Script) Image Uploader
 * Handles Settings, Auth, Categories, Products, Orders, Users, Stats, and UPI QR purely in Firebase.
 */
(function (global) {
  const cfg = global.SNACKZTIN_FIREBASE_CONFIG || {};
  const COLS = global.CHOCO_COLLECTIONS || {
    SETTINGS: 'choco_store_settings',
    CATEGORIES: 'choco_categories',
    PRODUCTS: 'choco_products',
    ORDERS: 'choco_orders',
    USERS: 'choco_users',
    MESSAGES: 'choco_messages'
  };
  const DEFAULT_GDRIVE_URL =
    global.DEFAULT_GDRIVE_SCRIPT_URL ||
    'https://script.google.com/macros/s/AKfycbyZjoVjWL7fyROZ-q8aL1nv7UKcHj5NXYPd7TQ41_vkqXmU6tc9ZQlZA3Nt1L5HXYjK/exec';

  const REST_BASE = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents`;
  const API_KEY = cfg.apiKey || '';
  const SESSION_STORAGE_KEY = 'snackztin_fb_session';

  /* ----------------------------------------------------
   * FIRESTORE REST SERIALIZATION HELPERS
   * ---------------------------------------------------- */
  function toFirestoreValue(val) {
    if (val === null || val === undefined) return { nullValue: null };
    if (typeof val === 'boolean') return { booleanValue: val };
    if (typeof val === 'number') {
      if (Number.isInteger(val)) return { integerValue: String(val) };
      return { doubleValue: val };
    }
    if (typeof val === 'string') return { stringValue: val };
    if (Array.isArray(val)) {
      return { arrayValue: { values: val.map(toFirestoreValue) } };
    }
    if (typeof val === 'object') {
      const fields = {};
      for (const [k, v] of Object.entries(val)) {
        if (v !== undefined) fields[k] = toFirestoreValue(v);
      }
      return { mapValue: { fields } };
    }
    return { stringValue: String(val) };
  }

  function fromFirestoreValue(v) {
    if (!v || typeof v !== 'object') return null;
    if ('nullValue' in v) return null;
    if ('booleanValue' in v) return Boolean(v.booleanValue);
    if ('integerValue' in v) return Number(v.integerValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('stringValue' in v) return v.stringValue;
    if ('timestampValue' in v) return v.timestampValue;
    if ('arrayValue' in v) {
      const vals = v.arrayValue?.values || [];
      return vals.map(fromFirestoreValue);
    }
    if ('mapValue' in v) {
      const obj = {};
      const fields = v.mapValue?.fields || {};
      for (const [k, fv] of Object.entries(fields)) {
        obj[k] = fromFirestoreValue(fv);
      }
      return obj;
    }
    return null;
  }

  function fromFirestoreDoc(doc) {
    if (!doc || !doc.name) return null;
    const id = doc.name.split('/').pop();
    const out = { id };
    const fields = doc.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = fromFirestoreValue(v);
    }
    if (!out.id) out.id = id;
    return out;
  }

  function toFirestoreFields(obj) {
    const fields = {};
    for (const [k, v] of Object.entries(obj || {})) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return fields;
  }

  async function restGetCollection(collectionName, pageSize = 300) {
    let allDocs = [];
    let pageToken = '';
    let pages = 0;
    do {
      let url = `${REST_BASE}/${collectionName}?pageSize=${pageSize}&key=${API_KEY}`;
      if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
      const res = await fetch(url);
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody?.error?.message || `Firestore GET ${collectionName} failed (${res.status})`);
      }
      const data = await res.json();
      if (Array.isArray(data.documents)) {
        allDocs.push(...data.documents);
      }
      pageToken = data.nextPageToken || '';
      pages++;
    } while (pageToken && pages < 20);
    return allDocs.map(fromFirestoreDoc).filter(Boolean);
  }

  async function restGetDoc(collectionName, docId) {
    const url = `${REST_BASE}/${collectionName}/${encodeURIComponent(docId)}?key=${API_KEY}`;
    const res = await fetch(url);
    if (res.status === 404) return null;
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody?.error?.message || `Firestore GET doc failed (${res.status})`);
    }
    return fromFirestoreDoc(await res.json());
  }

  function emitLiveSync(collectionName) {
    if (collectionName !== COLS.PRODUCTS && collectionName !== COLS.CATEGORIES && collectionName !== COLS.SETTINGS) {
      return;
    }
    const payload = { type: 'sync', collection: collectionName, ts: Date.now() };
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        const ch = new BroadcastChannel('snackztin_live_sync');
        ch.postMessage(payload);
        ch.close();
      }
    } catch (_) {}
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('snackztin_live_sync_evt', JSON.stringify(payload));
      }
    } catch (_) {}
  }

  async function restSetDoc(collectionName, docId, data) {
    const url = `${REST_BASE}/${collectionName}/${encodeURIComponent(docId)}?key=${API_KEY}`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: toFirestoreFields(data) })
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody?.error?.message || `Firestore SET doc failed (${res.status})`);
    }
    const doc = fromFirestoreDoc(await res.json());
    emitLiveSync(collectionName);
    return doc;
  }

  async function restPatchDoc(collectionName, docId, partialData) {
    const keys = Object.keys(partialData).filter(k => partialData[k] !== undefined);
    if (keys.length === 0) return restGetDoc(collectionName, docId);
    const mask = keys.map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
    const url = `${REST_BASE}/${collectionName}/${encodeURIComponent(docId)}?${mask}&key=${API_KEY}`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: toFirestoreFields(partialData) })
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody?.error?.message || `Firestore PATCH doc failed (${res.status})`);
    }
    const doc = fromFirestoreDoc(await res.json());
    emitLiveSync(collectionName);
    return doc;
  }

  async function restDeleteDoc(collectionName, docId) {
    const url = `${REST_BASE}/${collectionName}/${encodeURIComponent(docId)}?key=${API_KEY}`;
    const res = await fetch(url, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody?.error?.message || `Firestore DELETE doc failed (${res.status})`);
    }
    emitLiveSync(collectionName);
    return true;
  }

  /* ----------------------------------------------------
   * BCRYPT & CLIENT SESSION HELPERS
   * ---------------------------------------------------- */
  function getBcrypt() {
    return (global.dcodeIO && global.dcodeIO.bcrypt) || global.bcrypt || null;
  }

  function hashPasswordClient(password) {
    const bc = getBcrypt();
    if (!bc) throw new Error('Password encryption library not loaded. Please refresh.');
    return bc.hashSync(String(password), 10);
  }

  function verifyPasswordClient(password, hash) {
    if (!password || !hash) return false;
    const bc = getBcrypt();
    if (!bc) throw new Error('Password verification library not loaded. Please refresh.');
    return bc.compareSync(String(password), String(hash));
  }

  function encodeSessionToken(user) {
    const payload = {
      id: user.id,
      username: user.username || '',
      email: user.email || '',
      phone: user.phone || '',
      role: user.role || 'customer',
      name: user.name || user.display_name || 'Customer',
      exp: Date.now() + 30 * 24 * 3600 * 1000
    };
    const json = JSON.stringify(payload);
    const b64 = btoa(unescape(encodeURIComponent(json)));
    return `fb.${b64}.sig`;
  }

  function decodeSessionToken(token) {
    if (!token || typeof token !== 'string') return null;
    try {
      if (token.startsWith('fb.')) {
        const b64 = token.split('.')[1];
        const json = decodeURIComponent(escape(atob(b64)));
        const payload = JSON.parse(json);
        if (payload.exp && payload.exp < Date.now()) return null;
        return payload;
      }
      // Also support standard JWT payload decoding when migrated from local Express
      const parts = token.split('.');
      if (parts.length === 3) {
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const json = decodeURIComponent(escape(atob(b64)));
        const payload = JSON.parse(json);
        if (payload.exp && payload.exp * 1000 < Date.now()) return null;
        return payload;
      }
    } catch (_) {}
    return null;
  }

  function getActiveToken(reqHeaders) {
    let authHeader = '';
    if (reqHeaders instanceof Headers) {
      authHeader = reqHeaders.get('Authorization') || reqHeaders.get('authorization') || '';
    } else if (reqHeaders && typeof reqHeaders === 'object') {
      authHeader = reqHeaders.Authorization || reqHeaders.authorization || '';
    }
    if (authHeader.startsWith('Bearer ')) return authHeader.slice(7).trim();
    if (authHeader) return authHeader.trim();
    return (
      localStorage.getItem('chocolux_admin_token') ||
      localStorage.getItem('snackztin_token') ||
      localStorage.getItem(SESSION_STORAGE_KEY) ||
      null
    );
  }

  function normalizePhone(raw) {
    let digits = String(raw || '').replace(/[^0-9]/g, '');
    if (!digits) return '';
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (digits.startsWith('0') && digits.length >= 11) digits = digits.replace(/^0+/, '');
    if (digits.length === 10) digits = '91' + digits;
    return digits;
  }

  function formatUserResponse(user) {
    return {
      id: user.id,
      uid: user.id,
      name: user.name || user.display_name || '',
      displayName: user.name || user.display_name || '',
      username: user.username || null,
      email: user.email || null,
      phone: user.phone || '',
      role: user.role || 'customer',
      active: user.active !== false,
      address: user.address || '',
      city: user.city || '',
      state: user.state || '',
      pincode: user.pincode || '',
      createdAt: user.created_at || null
    };
  }

  /* ----------------------------------------------------
   * IMAGE COMPRESSION & GOOGLE DRIVE APPS SCRIPT UPLOAD
   * (Exact AMIS Fashion Pattern)
   * ---------------------------------------------------- */
  function compressImageFile(file, maxWidth = 900, maxHeight = 1125, quality = 0.72) {
    return new Promise((resolve, reject) => {
      if (!file || !file.type || !file.type.startsWith('image/')) {
        return reject(new Error('Selected file is not an image'));
      }
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          let width = img.width;
          let height = img.height;
          if (width > maxWidth || height > maxHeight) {
            const ratio = Math.min(maxWidth / width, maxHeight / height);
            width = Math.round(width * ratio);
            height = Math.round(height * ratio);
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);

          let curQuality = quality;
          let dataUrl = canvas.toDataURL('image/jpeg', curQuality);
          let attempts = 0;
          while (dataUrl.length > 350000 && attempts < 4 && curQuality > 0.4) {
            curQuality -= 0.08;
            dataUrl = canvas.toDataURL('image/jpeg', curQuality);
            attempts++;
          }
          resolve(dataUrl);
        };
        img.onerror = () => reject(new Error('Could not parse image'));
        img.src = e.target.result;
      };
      reader.onerror = () => reject(new Error('Could not read image file'));
      reader.readAsDataURL(file);
    });
  }

  function getConfiguredGdriveScriptUrl() {
    return (
      localStorage.getItem('google_drive_script_url') ||
      cachedSettings?.google_drive_script_url ||
      DEFAULT_GDRIVE_URL
    ).trim();
  }

  async function uploadImageToDrive(file) {
    const dataUrl = await compressImageFile(file, 900, 1125, 0.72);
    const scriptUrl = getConfiguredGdriveScriptUrl();

    if (!scriptUrl || !scriptUrl.startsWith('https://script.google.com/macros/s/')) {
      throw new Error('Google Apps Script URL is not configured.');
    }

    const base64Data = dataUrl.split(';base64,').pop();
    const payload = {
      base64: base64Data,
      filename: file.name || `photo_${Date.now()}.jpg`,
      mimeType: 'image/jpeg',
      scriptUrl
    };

    // Strategy A: Direct browser upload to Google Apps Script (works 100% standalone on Firebase Hosting)
    let directError = null;
    try {
      const res = await fetch(scriptUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        signal: AbortSignal.timeout(25000),
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        if (json && (json.fileId || json.id)) {
          const driveId = json.fileId || json.id;
          return `gdrive:${driveId}`;
        }
        if (json && json.url) return json.url;
        if (json && json.error) directError = new Error(json.error);
      } else {
        directError = new Error(`Apps Script returned HTTP ${res.status}`);
      }
    } catch (err) {
      directError = err;
    }

    // Strategy B: Fallback through local server proxy (/api/upload-drive) when running locally
    if (isLocalExpressServer()) {
      try {
        const proxyRes = await fetch('/api/upload-drive', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(25000),
          body: JSON.stringify(payload)
        });
        if (proxyRes.ok) {
          const json = await proxyRes.json();
          if (json && (json.fileId || json.id)) {
            return `gdrive:${json.fileId || json.id}`;
          }
          if (json && json.url) return json.url;
        }
      } catch (_) {}
    }

    throw directError || new Error('Google Drive upload failed.');
  }

  /* ----------------------------------------------------
   * CLIENT-SIDE UPI QR & SETTINGS HELPERS
   * ---------------------------------------------------- */
  let cachedSettings = null;

  function formatSettingsResponse(row) {
    const r = row || {};
    const gdriveUrl = r.google_drive_script_url || DEFAULT_GDRIVE_URL;
    if (gdriveUrl) {
      try { localStorage.setItem('google_drive_script_url', gdriveUrl); } catch (_) {}
    }
    const formatted = {
      id: 1,
      brandName: r.brand_name || 'SnackzTin',
      brand_name: r.brand_name || 'SnackzTin',
      tagline: r.tagline || '',
      logoUrl: r.logo_url || '/uploads/choco-1795357882540-491298133.png',
      logo_url: r.logo_url || '/uploads/choco-1795357882540-491298133.png',
      whatsappNumber: r.whatsapp_number || '918078864233',
      whatsapp_number: r.whatsapp_number || '918078864233',
      contactEmail: r.contact_email || 'orders@snackztin.com',
      contact_email: r.contact_email || 'orders@snackztin.com',
      contactPhone: r.contact_phone || '+91 80788 64233',
      contact_phone: r.contact_phone || '+91 80788 64233',
      currencySymbol: r.currency_symbol || '₹',
      currency_symbol: r.currency_symbol || '₹',
      announcementText: r.announcement_text || '',
      announcement_text: r.announcement_text || '',
      announcementEnabled: r.announcement_enabled === true,
      announcement_enabled: r.announcement_enabled === true,
      heroBackgroundUrl: r.hero_background_url || '/assets/hero-chocolates-bg.jpg',
      hero_background_url: r.hero_background_url || '/assets/hero-chocolates-bg.jpg',
      heroBackgroundEnabled: r.hero_background_enabled !== false,
      hero_background_enabled: r.hero_background_enabled !== false,
      minFreeShipping: r.min_free_shipping !== undefined ? Number(r.min_free_shipping) : 799,
      min_free_shipping: r.min_free_shipping !== undefined ? Number(r.min_free_shipping) : 799,
      deliveryCharge: r.delivery_charge !== undefined ? Number(r.delivery_charge) : 60,
      delivery_charge: r.delivery_charge !== undefined ? Number(r.delivery_charge) : 60,
      freeDeliveryForAll: Boolean(r.free_delivery_for_all),
      free_delivery_for_all: Boolean(r.free_delivery_for_all),
      upiId: r.upi_id || '',
      upi_id: r.upi_id || '',
      whatsappChannelUrl: r.whatsapp_channel_url || '',
      whatsapp_channel_url: r.whatsapp_channel_url || '',
      whatsappChannelJid: r.whatsapp_channel_jid || '',
      whatsapp_channel_jid: r.whatsapp_channel_jid || '',
      waAutoNotify: r.wa_auto_notify !== false,
      wa_auto_notify: r.wa_auto_notify !== false,
      googleDriveScriptUrl: gdriveUrl,
      google_drive_script_url: gdriveUrl,
      updatedAt: r.updated_at || null
    };
    cachedSettings = formatted;
    return formatted;
  }

  async function getPersistedAutoNotify() {
    if (cachedSettings && cachedSettings.waAutoNotify !== undefined) {
      return Boolean(cachedSettings.waAutoNotify);
    }
    try {
      const snap = await restGetDoc(COLS.SETTINGS, '1');
      if (snap) formatSettingsResponse(snap);
      return snap ? snap.wa_auto_notify !== false : true;
    } catch (_) {
      return true;
    }
  }

  function isLocalExpressServer() {
    if (typeof window === 'undefined') return false;
    const { protocol, hostname, port } = window.location;
    const isLocal = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '0.0.0.0';
    return isLocal && protocol.startsWith('http') && port && !['5500', '5501', '5173', '4173', '8080'].includes(port);
  }

  function getExpressBackendUrl(endpoint) {
    const clean = String(endpoint || '').startsWith('/') ? endpoint : `/${endpoint}`;
    if (isLocalExpressServer()) return clean;
    if (global.__SNACKZTIN_BACKEND__) return String(global.__SNACKZTIN_BACKEND__).replace(/\/$/, '') + clean;
    return `https://snackztin.onrender.com${clean}`;
  }

  function isJsonResponse(res) {
    const ct = (res && res.headers && res.headers.get('content-type')) || '';
    return ct.toLowerCase().includes('application/json');
  }

  async function generateQrDataUrl(text) {
    if (global.QRCode && typeof global.QRCode.toDataURL === 'function') {
      return await global.QRCode.toDataURL(text, { width: 420, margin: 2 });
    }
    return `https://api.qrserver.com/v1/create-qr-code/?size=420x420&data=${encodeURIComponent(text)}`;
  }

  function makeResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  async function requireAuthUser(reqHeaders, requireAdmin = false) {
    const token = getActiveToken(reqHeaders);
    const payload = decodeSessionToken(token);
    if (!payload || !payload.id) {
      return { error: makeResponse({ error: 'Authentication required. Please sign in.' }, 401) };
    }
    const userDoc = await restGetDoc(COLS.USERS, payload.id);
    if (!userDoc || userDoc.active === false) {
      return { error: makeResponse({ error: 'Session invalid or account disabled.' }, 401) };
    }
    if (requireAdmin && userDoc.role !== 'admin') {
      return { error: makeResponse({ error: 'Unauthorized: Admin privileges required.' }, 401) };
    }
    return { user: userDoc };
  }

  async function findUserByIdentifier(identifier) {
    const trimmed = String(identifier || '').trim();
    if (!trimmed) return null;
    const cleanInput = trimmed.toLowerCase();
    const cleanPhone = normalizePhone(trimmed);
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : '';
    const users = await restGetCollection(COLS.USERS);
    return (
      users.find(u => {
        if (u.username && String(u.username).trim().toLowerCase() === cleanInput) return true;
        if (u.email && String(u.email).trim().toLowerCase() === cleanInput) return true;
        const uPhone = normalizePhone(u.phone);
        if (cleanPhone && uPhone === cleanPhone) return true;
        if (last10 && uPhone.endsWith(last10)) return true;
        return false;
      }) || null
    );
  }

  /* ----------------------------------------------------
   * FULL FIRESTORE API ROUTER (ZERO RENDER NEEDED)
   * ---------------------------------------------------- */
  async function firebaseFetch(endpoint, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const [rawPath, queryStr = ''] = String(endpoint || '').split('?');
    const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const query = new URLSearchParams(queryStr);

    let body = {};
    if (typeof options.body === 'string' && options.body.trim()) {
      try { body = JSON.parse(options.body); } catch (_) { body = {}; }
    } else if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
      body = options.body;
    }

    try {
      // 1. STORE SETTINGS
      if (path === '/api/settings' && method === 'GET') {
        const snap = await restGetDoc(COLS.SETTINGS, '1');
        return makeResponse(formatSettingsResponse(snap));
      }
      if (path === '/api/settings' && method === 'PUT') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        const existing = (await restGetDoc(COLS.SETTINGS, '1')) || {};
        const now = new Date().toISOString();
        const gdriveUrl =
          body.googleDriveScriptUrl !== undefined
            ? String(body.googleDriveScriptUrl || '').trim()
            : body.google_drive_script_url !== undefined
              ? String(body.google_drive_script_url || '').trim()
              : existing.google_drive_script_url || DEFAULT_GDRIVE_URL;

        const payload = {
          id: 1,
          brand_name: body.brandName || body.brand_name || existing.brand_name || 'SnackzTin',
          tagline: body.tagline !== undefined ? body.tagline : (existing.tagline || ''),
          logo_url: body.logoUrl !== undefined ? body.logoUrl : (body.logo_url !== undefined ? body.logo_url : (existing.logo_url || '')),
          whatsapp_number: normalizePhone(body.whatsappNumber || body.whatsapp_number || existing.whatsapp_number || ''),
          contact_email: body.contactEmail !== undefined ? body.contactEmail : (body.contact_email !== undefined ? body.contact_email : (existing.contact_email || '')),
          contact_phone: body.contactPhone !== undefined ? body.contactPhone : (body.contact_phone !== undefined ? body.contact_phone : (existing.contact_phone || '')),
          currency_symbol: '₹',
          announcement_text: body.announcementText !== undefined ? body.announcementText : (body.announcement_text !== undefined ? body.announcement_text : (existing.announcement_text || '')),
          announcement_enabled: body.announcementEnabled !== undefined ? Boolean(body.announcementEnabled) : Boolean(existing.announcement_enabled),
          hero_background_url: body.heroBackgroundUrl !== undefined ? body.heroBackgroundUrl : (body.hero_background_url !== undefined ? body.hero_background_url : (existing.hero_background_url || '/assets/hero-chocolates-bg.jpg')),
          hero_background_enabled: body.heroBackgroundEnabled !== undefined ? Boolean(body.heroBackgroundEnabled) : (existing.hero_background_enabled !== false),
          min_free_shipping: Number(body.minFreeShipping ?? body.min_free_shipping ?? existing.min_free_shipping ?? 799),
          delivery_charge: Number(body.deliveryCharge ?? body.delivery_charge ?? existing.delivery_charge ?? 60),
          free_delivery_for_all: body.freeDeliveryForAll !== undefined ? Boolean(body.freeDeliveryForAll) : Boolean(existing.free_delivery_for_all),
          upi_id: body.upiId !== undefined ? String(body.upiId).trim() : (body.upi_id !== undefined ? String(body.upi_id).trim() : (existing.upi_id || '')),
          whatsapp_channel_url: body.whatsappChannelUrl !== undefined ? String(body.whatsappChannelUrl).trim() : (existing.whatsapp_channel_url || ''),
          whatsapp_channel_jid: body.whatsappChannelJid !== undefined ? String(body.whatsappChannelJid).trim() : (existing.whatsapp_channel_jid || ''),
          wa_auto_notify: body.waAutoNotify !== undefined ? Boolean(body.waAutoNotify) : (body.wa_auto_notify !== undefined ? Boolean(body.wa_auto_notify) : (existing.wa_auto_notify !== false)),
          google_drive_script_url: gdriveUrl,
          updated_at: now
        };
        await restSetDoc(COLS.SETTINGS, '1', payload);
        return makeResponse({
          success: true,
          message: 'Store settings updated successfully',
          settings: formatSettingsResponse(payload)
        });
      }

      // 2. AUTHENTICATION (Try Express backend JWT first locally or on Render; fall back cleanly to Firestore REST if offline/500/HTML)
      if (path === '/api/auth/login' || path === '/api/auth/me' || path === '/api/auth/logout') {
        try {
          const timeoutMs = path === '/api/auth/login' && !isLocalExpressServer() ? 15000 : 4500;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          const backendRes = await fetch(getExpressBackendUrl(path + (queryStr ? `?${queryStr}` : '')), {
            ...options,
            signal: controller.signal
          });
          clearTimeout(timer);
          if (backendRes.status < 500 && isJsonResponse(backendRes)) {
            return backendRes;
          }
        } catch (_) {}
      }

      if (path === '/api/auth/login' && method === 'POST') {
        const identifier = String(body.username || body.email || body.phoneOrEmail || '').trim();
        const password = String(body.password || '');
        if (!identifier || !password) {
          return makeResponse({ error: 'Username, email, or mobile number and password are required.' }, 400);
        }
        const user = await findUserByIdentifier(identifier);
        if (!user || !verifyPasswordClient(password, user.password_hash)) {
          return makeResponse({ error: 'Invalid mobile/email or password.' }, 401);
        }
        if (user.active === false) {
          return makeResponse({ error: 'This account has been deactivated.' }, 403);
        }
        const token = encodeSessionToken(user);
        localStorage.setItem(SESSION_STORAGE_KEY, token);
        return makeResponse({
          success: true,
          token,
          user: formatUserResponse(user)
        });
      }

      if (path === '/api/auth/register' && method === 'POST') {
        const { name, phone, email, password, address, city, state, pincode } = body;
        if (!name || !phone || !password) {
          return makeResponse({ error: 'Name, phone number, and password are required.' }, 400);
        }
        const cleanName = String(name).trim();
        const cleanPhone = normalizePhone(phone);
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (cleanPhone.length < 10) {
          return makeResponse({ error: 'Please enter a valid 10-digit mobile number.' }, 400);
        }
        if (String(password).length < 6) {
          return makeResponse({ error: 'Password must be at least 6 characters long.' }, 400);
        }
        const existingPhone = await findUserByIdentifier(cleanPhone);
        const existingEmail = cleanEmail ? await findUserByIdentifier(cleanEmail) : null;
        if (existingPhone || existingEmail) {
          return makeResponse({ error: 'An account with this mobile number or email already exists. Please sign in.' }, 409);
        }
        const userId = 'usr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const now = new Date().toISOString();
        const userDoc = {
          id: userId,
          name: cleanName,
          display_name: cleanName,
          phone: cleanPhone,
          phone_last10: cleanPhone.slice(-10),
          email: cleanEmail || null,
          email_lower: cleanEmail || null,
          password_hash: hashPasswordClient(password),
          role: 'customer',
          active: true,
          address: String(address || '').trim(),
          city: String(city || '').trim(),
          state: String(state || '').trim(),
          pincode: String(pincode || '').trim(),
          created_at: now,
          updated_at: now
        };
        await restSetDoc(COLS.USERS, userId, userDoc);
        const token = encodeSessionToken(userDoc);
        localStorage.setItem(SESSION_STORAGE_KEY, token);
        return makeResponse({ success: true, token, user: formatUserResponse(userDoc) }, 201);
      }

      if (path === '/api/auth/me' && method === 'GET') {
        const token = getActiveToken(options.headers);
        const payload = decodeSessionToken(token);
        if (!payload || !payload.id) {
          return makeResponse({ authenticated: false, user: null }, 401);
        }
        const user = await restGetDoc(COLS.USERS, payload.id);
        if (!user || user.active === false) {
          return makeResponse({ authenticated: false, user: null }, 401);
        }
        return makeResponse({ authenticated: true, user: formatUserResponse(user) });
      }

      if (path === '/api/auth/logout' && method === 'POST') {
        localStorage.removeItem(SESSION_STORAGE_KEY);
        return makeResponse({ success: true, message: 'Logged out successfully' });
      }

      if (path === '/api/auth/forgot-password' && method === 'POST') {
        const identifier = String(body.email || body.phoneOrEmail || '').trim();
        if (!identifier) return makeResponse({ error: 'Email or mobile number is required.' }, 400);
        const user = await findUserByIdentifier(identifier);
        if (!user) return makeResponse({ error: 'No account found matching this mobile number or email.' }, 404);
        const resetToken = Math.random().toString(36).slice(2) + Date.now().toString(36);
        await restPatchDoc(COLS.USERS, user.id, {
          reset_token: resetToken,
          reset_token_expiry: new Date(Date.now() + 3600 * 1000).toISOString(),
          updated_at: new Date().toISOString()
        });
        return makeResponse({ success: true, message: 'Reset code generated successfully.', resetToken });
      }

      if (path === '/api/auth/reset-password' && method === 'POST') {
        const identifier = String(body.email || body.phoneOrEmail || '').trim();
        const newPassword = String(body.newPassword || '');
        if (!identifier || !newPassword) return makeResponse({ error: 'Identifier and new password are required.' }, 400);
        if (newPassword.length < 6) return makeResponse({ error: 'Password must be at least 6 characters long.' }, 400);
        const user = await findUserByIdentifier(identifier);
        if (!user) return makeResponse({ error: 'Account not found.' }, 404);
        await restPatchDoc(COLS.USERS, user.id, {
          password_hash: hashPasswordClient(newPassword),
          reset_token: null,
          reset_token_expiry: null,
          updated_at: new Date().toISOString()
        });
        return makeResponse({ success: true, message: 'Password has been updated successfully. You can now sign in.' });
      }

      // 3. CATEGORIES
      if (path === '/api/categories' && method === 'GET') {
        const rows = await restGetCollection(COLS.CATEGORIES);
        rows.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
        return makeResponse(rows);
      }
      if (path === '/api/categories' && method === 'POST') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        if (!body.name) return makeResponse({ error: 'Category name is required' }, 400);
        const id = 'cat_' + Date.now();
        const now = new Date().toISOString();
        const docData = {
          id,
          name: String(body.name).trim(),
          icon: body.icon || '🍫',
          subcategories: Array.isArray(body.subcategories) ? body.subcategories : [],
          created_at: now,
          updated_at: now
        };
        await restSetDoc(COLS.CATEGORIES, id, docData);
        return makeResponse(docData, 201);
      }
      if (path.startsWith('/api/categories/') && method === 'PUT') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        const catId = decodeURIComponent(path.replace('/api/categories/', ''));
        const existing = await restGetDoc(COLS.CATEGORIES, catId);
        if (!existing) return makeResponse({ error: 'Category not found' }, 404);
        const updates = { updated_at: new Date().toISOString() };
        if (body.name !== undefined) updates.name = String(body.name).trim();
        if (body.icon !== undefined) updates.icon = body.icon;
        if (body.subcategories !== undefined) updates.subcategories = Array.isArray(body.subcategories) ? body.subcategories : [];
        const updated = await restPatchDoc(COLS.CATEGORIES, catId, updates);
        return makeResponse(updated);
      }
      if (path.startsWith('/api/categories/') && method === 'DELETE') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        const catId = decodeURIComponent(path.replace('/api/categories/', ''));
        await restDeleteDoc(COLS.CATEGORIES, catId);
        return makeResponse({ success: true, message: 'Category deleted successfully' });
      }

      // 4. PRODUCTS
      if (path === '/api/products' && method === 'GET') {
        let rows = await restGetCollection(COLS.PRODUCTS);
        const includeUnpublished = query.get('includeUnpublished') === '1';
        const category = query.get('category');
        const featured = query.get('featured');
        const search = query.get('search');
        const sort = query.get('sort');

        if (!includeUnpublished) rows = rows.filter(p => p.is_published !== false);
        if (category && category !== 'All') rows = rows.filter(p => p.category === category);
        if (featured === 'true') rows = rows.filter(p => Boolean(p.featured));
        if (search && search.trim()) {
          const q = search.trim().toLowerCase();
          rows = rows.filter(p =>
            String(p.title || '').toLowerCase().includes(q) ||
            String(p.description || '').toLowerCase().includes(q) ||
            String(p.category || '').toLowerCase().includes(q) ||
            String(p.cocoa_percentage || '').toLowerCase().includes(q)
          );
        }

        if (sort === 'price_asc') {
          rows.sort((a, b) => Number(a.price) - Number(b.price));
        } else if (sort === 'price_desc') {
          rows.sort((a, b) => Number(b.price) - Number(a.price));
        } else if (sort === 'rating') {
          rows.sort((a, b) => Number(b.rating) - Number(a.rating));
        } else {
          rows.sort((a, b) => {
            const ao = a.sort_order !== undefined && a.sort_order !== null ? Number(a.sort_order) : 999999;
            const bo = b.sort_order !== undefined && b.sort_order !== null ? Number(b.sort_order) : 999999;
            if (ao !== bo) return ao - bo;
            const fDiff = Number(Boolean(b.featured)) - Number(Boolean(a.featured));
            if (fDiff !== 0) return fDiff;
            return String(b.created_at || '').localeCompare(String(a.created_at || ''));
          });
        }
        return makeResponse(rows);
      }

      if (path === '/api/products/reorder/batch' && method === 'PATCH') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        const order = Array.isArray(body.order) ? body.order : [];
        const now = new Date().toISOString();
        await Promise.all(
          order.map(item =>
            restPatchDoc(COLS.PRODUCTS, item.id, { sort_order: Number(item.sortOrder), updated_at: now }).catch(() => null)
          )
        );
        return makeResponse({ success: true });
      }

      if (path === '/api/products' && method === 'POST') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        if (!body.title || body.price === undefined || !body.category) {
          return makeResponse({ error: 'Title, category, and price are required' }, 400);
        }
        const id = 'choco_' + Date.now();
        const now = new Date().toISOString();
        const productData = {
          id,
          title: body.title,
          category: body.category,
          sub_category: body.subCategory || '',
          cocoa_percentage: body.cocoaPercentage || '70% Cocoa',
          mrp: Number(body.mrp || body.price),
          price: Number(body.price),
          wholesale_price: Number(body.wholesalePrice || 0),
          supplier: body.supplier || '',
          is_published: body.isPublished !== false,
          sort_order: body.sortOrder !== undefined ? Number(body.sortOrder) : null,
          rating: 4.9,
          review_count: 24,
          featured: Boolean(body.featured),
          best_seller: Boolean(body.bestSeller),
          new_arrival: Boolean(body.newArrival),
          dietary: body.dietary || '100% Vegetarian (Eggless)',
          shelf_life: body.shelfLife || '6 Months',
          ingredients: body.ingredients || '',
          description: body.description || '',
          storage_instructions: body.storageInstructions || '',
          images: Array.isArray(body.images) ? body.images : [],
          variants: body.variants && typeof body.variants === 'object' ? body.variants : { '100g': 20, '250g': 15 },
          created_at: now,
          updated_at: now
        };
        await restSetDoc(COLS.PRODUCTS, id, productData);
        return makeResponse(productData, 201);
      }

      if (path.startsWith('/api/products/')) {
        const parts = path.split('/').filter(Boolean); // ['api','products', id, sub?]
        const prodId = decodeURIComponent(parts[2] || '');
        const sub = parts[3] || '';

        if (!sub && method === 'GET') {
          const prod = await restGetDoc(COLS.PRODUCTS, prodId);
          if (!prod) return makeResponse({ error: 'Product not found' }, 404);
          return makeResponse(prod);
        }
        if (!sub && method === 'PUT') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const existing = await restGetDoc(COLS.PRODUCTS, prodId);
          if (!existing) return makeResponse({ error: 'Product not found' }, 404);
          const updates = { updated_at: new Date().toISOString() };
          if (body.title !== undefined) updates.title = body.title;
          if (body.category !== undefined) updates.category = body.category;
          if (body.subCategory !== undefined) updates.sub_category = body.subCategory;
          if (body.cocoaPercentage !== undefined) updates.cocoa_percentage = body.cocoaPercentage;
          if (body.mrp !== undefined) updates.mrp = Number(body.mrp);
          if (body.price !== undefined) updates.price = Number(body.price);
          if (body.wholesalePrice !== undefined) updates.wholesale_price = Number(body.wholesalePrice);
          if (body.supplier !== undefined) updates.supplier = body.supplier;
          if (body.isPublished !== undefined) updates.is_published = Boolean(body.isPublished);
          if (body.featured !== undefined) updates.featured = Boolean(body.featured);
          if (body.bestSeller !== undefined) updates.best_seller = Boolean(body.bestSeller);
          if (body.newArrival !== undefined) updates.new_arrival = Boolean(body.newArrival);
          if (body.dietary !== undefined) updates.dietary = body.dietary;
          if (body.shelfLife !== undefined) updates.shelf_life = body.shelfLife;
          if (body.ingredients !== undefined) updates.ingredients = body.ingredients;
          if (body.description !== undefined) updates.description = body.description;
          if (body.storageInstructions !== undefined) updates.storage_instructions = body.storageInstructions;
          if (body.images !== undefined) updates.images = Array.isArray(body.images) ? body.images : [];
          if (body.variants !== undefined) updates.variants = body.variants;
          const updated = await restPatchDoc(COLS.PRODUCTS, prodId, updates);
          return makeResponse(updated);
        }
        if (!sub && method === 'DELETE') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          await restDeleteDoc(COLS.PRODUCTS, prodId);
          return makeResponse({ success: true, message: 'Product deleted successfully' });
        }
        if (sub === 'stock' && method === 'PATCH') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const existing = await restGetDoc(COLS.PRODUCTS, prodId);
          if (!existing) return makeResponse({ error: 'Product not found' }, 404);
          const vars = { ...(existing.variants || {}) };
          vars[body.variantKey] = Number(body.newStock) || 0;
          const updated = await restPatchDoc(COLS.PRODUCTS, prodId, { variants: vars, updated_at: new Date().toISOString() });
          return makeResponse(updated);
        }
        if (sub === 'variants-stock' && method === 'PATCH') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const existing = await restGetDoc(COLS.PRODUCTS, prodId);
          if (!existing) return makeResponse({ error: 'Product not found' }, 404);
          const updated = await restPatchDoc(COLS.PRODUCTS, prodId, {
            variants: body.variants || existing.variants || {},
            updated_at: new Date().toISOString()
          });
          return makeResponse(updated);
        }
        if (sub === 'publish' && method === 'PATCH') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const updated = await restPatchDoc(COLS.PRODUCTS, prodId, {
            is_published: Boolean(body.isPublished),
            updated_at: new Date().toISOString()
          });
          return makeResponse(updated);
        }
        if (sub === 'wholesale' && method === 'PATCH') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const updates = { updated_at: new Date().toISOString() };
          if (body.wholesalePrice !== undefined) updates.wholesale_price = Number(body.wholesalePrice) || 0;
          if (body.supplier !== undefined) updates.supplier = String(body.supplier || '').trim();
          const updated = await restPatchDoc(COLS.PRODUCTS, prodId, updates);
          return makeResponse(updated);
        }
      }

      // 5. ORDERS
      if (path === '/api/orders' && method === 'POST') {
        const { customer, items, subtotal, discount, deliveryCharge, totalAmount, couponCode, giftMessage } = body;
        if (!customer || !customer.name || !customer.phone) {
          return makeResponse({ error: 'Customer name and phone number are required' }, 400);
        }
        if (!items || !items.length) {
          return makeResponse({ error: 'Cart cannot be empty' }, 400);
        }

        const token = getActiveToken(options.headers);
        const tokenPayload = decodeSessionToken(token);
        let finalUserUid = tokenPayload?.id || body.userUid || null;
        const now = new Date().toISOString();

        if (finalUserUid && (customer.address || customer.city || customer.pincode)) {
          const addrPatch = { updated_at: now };
          if (customer.address) addrPatch.address = customer.address;
          if (customer.city) addrPatch.city = customer.city;
          if (customer.state) addrPatch.state = customer.state;
          if (customer.pincode) addrPatch.pincode = customer.pincode;
          await restPatchDoc(COLS.USERS, finalUserUid, addrPatch).catch(() => null);
        } else if (!finalUserUid && customer.phone) {
          const matched = await findUserByIdentifier(customer.phone).catch(() => null);
          if (matched) finalUserUid = matched.id;
        }

        const orderId = 'ord_' + Date.now();
        const orderNumber = 'CHOC-' + Math.floor(100000 + Math.random() * 900000);
        const createdOrder = {
          id: orderId,
          order_number: orderNumber,
          customer,
          items,
          subtotal: Number(subtotal) || 0,
          discount: Number(discount) || 0,
          delivery_charge: Number(deliveryCharge) || 0,
          total_amount: Number(totalAmount),
          coupon_code: couponCode || '',
          gift_message: giftMessage || '',
          payment_method: 'WhatsApp Order',
          payment_status: 'Pending',
          order_status: 'Pending',
          user_uid: finalUserUid,
          created_at: now,
          updated_at: now
        };
        await restSetDoc(COLS.ORDERS, orderId, createdOrder);

        // Deduct variant stock
        for (const item of items) {
          if (item.id && item.variant) {
            try {
              const p = await restGetDoc(COLS.PRODUCTS, item.id);
              if (p && p.variants && p.variants[item.variant] !== undefined) {
                const vars = { ...p.variants };
                vars[item.variant] = Math.max(0, Number(vars[item.variant]) - (Number(item.quantity) || 1));
                await restPatchDoc(COLS.PRODUCTS, item.id, { variants: vars, updated_at: now });
              }
            } catch (_) {}
          }
        }

        // Fire non-blocking WhatsApp notification on Express backend (local or Render)
        fetch(getExpressBackendUrl(`/api/orders/${encodeURIComponent(orderId)}/notify-whatsapp`), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(getActiveToken(options.headers) ? { Authorization: `Bearer ${getActiveToken(options.headers)}` } : {})
          },
          body: JSON.stringify({ event: 'order_placed', status: 'Pending' })
        }).catch(() => {});

        return makeResponse({ success: true, message: 'Order created successfully', order: createdOrder }, 201);
      }

      if (path === '/api/orders' && method === 'GET') {
        const auth = await requireAuthUser(options.headers, false);
        if (auth.error) return auth.error;
        let rows = await restGetCollection(COLS.ORDERS);
        const statusFilter = query.get('status');
        const search = query.get('search');
        const my = query.get('my');

        if (auth.user.role !== 'admin' || my === 'true') {
          const cleanP = normalizePhone(auth.user.phone);
          const last10 = cleanP.length >= 6 ? cleanP.slice(-10) : '';
          rows = rows.filter(o => {
            if (o.user_uid === auth.user.id) return true;
            if (last10 && normalizePhone(o.customer?.phone).includes(last10)) return true;
            return false;
          });
        }
        if (statusFilter && statusFilter !== 'All') {
          rows = rows.filter(o => o.order_status === statusFilter);
        }
        if (search && search.trim()) {
          const q = search.trim().toLowerCase();
          rows = rows.filter(o =>
            String(o.order_number || '').toLowerCase().includes(q) ||
            String(o.customer?.name || '').toLowerCase().includes(q) ||
            String(o.customer?.phone || '').toLowerCase().includes(q)
          );
        }
        rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        return makeResponse(rows);
      }

      if (path.startsWith('/api/orders/')) {
        const parts = path.split('/').filter(Boolean); // ['api','orders', id, sub?]
        const ordId = decodeURIComponent(parts[2] || '');
        const sub = parts[3] || '';

        if (!sub && method === 'GET') {
          const byId = await restGetDoc(COLS.ORDERS, ordId);
          if (byId) return makeResponse(byId);
          const all = await restGetCollection(COLS.ORDERS);
          const byNum = all.find(o => o.order_number === ordId);
          if (!byNum) return makeResponse({ error: 'Order not found' }, 404);
          return makeResponse(byNum);
        }

        if (sub === 'status' && method === 'PATCH') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const prevOrder = await restGetDoc(COLS.ORDERS, ordId);
          if (!prevOrder) return makeResponse({ error: 'Order not found' }, 404);
          const { status, note, courierName, trackingNumber, silent } = body;
          if (!status) return makeResponse({ error: 'Status is required' }, 400);
          const now = new Date().toISOString();

          const wasCancelled = String(prevOrder.order_status || '').toLowerCase() === 'cancelled';
          const isNowCancelled = String(status).toLowerCase() === 'cancelled';
          const items = Array.isArray(prevOrder.items) ? prevOrder.items : [];
          if (!wasCancelled && isNowCancelled) {
            for (const item of items) {
              if (item.id && item.variant) {
                const p = await restGetDoc(COLS.PRODUCTS, item.id).catch(() => null);
                if (p && p.variants && p.variants[item.variant] !== undefined) {
                  const vars = { ...p.variants };
                  vars[item.variant] = Math.max(0, Number(vars[item.variant]) + (Number(item.quantity) || 1));
                  await restPatchDoc(COLS.PRODUCTS, item.id, { variants: vars, updated_at: now }).catch(() => null);
                }
              }
            }
          } else if (wasCancelled && !isNowCancelled) {
            for (const item of items) {
              if (item.id && item.variant) {
                const p = await restGetDoc(COLS.PRODUCTS, item.id).catch(() => null);
                if (p && p.variants && p.variants[item.variant] !== undefined) {
                  const vars = { ...p.variants };
                  vars[item.variant] = Math.max(0, Number(vars[item.variant]) - (Number(item.quantity) || 1));
                  await restPatchDoc(COLS.PRODUCTS, item.id, { variants: vars, updated_at: now }).catch(() => null);
                }
              }
            }
          }

          const updates = { order_status: status, updated_at: now };
          if (courierName !== undefined) updates.courier_name = courierName;
          if (trackingNumber !== undefined) updates.tracking_number = trackingNumber;
          if (note !== undefined && note !== '') updates.remarks = note;
          const updated = await restPatchDoc(COLS.ORDERS, ordId, updates);

          if (!silent) {
            fetch(getExpressBackendUrl(`/api/orders/${encodeURIComponent(ordId)}/notify-whatsapp`), {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${getActiveToken(options.headers)}`
              },
              body: JSON.stringify({ event: 'status_update', status, note: note || '' })
            }).catch(() => {});
          }

          return makeResponse({ success: true, message: `Order status updated to ${status}`, order: updated });
        }

        if (sub === 'payment' && method === 'PATCH') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const cur = await restGetDoc(COLS.ORDERS, ordId);
          if (!cur) return makeResponse({ error: 'Order not found' }, 404);
          const total = Number(cur.total_amount) || 0;
          let { paymentStatus, paymentMethod, paidAmount, addPaymentAmount, paymentNote } = body;
          const partials = Array.isArray(cur.partial_payments) ? [...cur.partial_payments] : [];
          let nextPaid = cur.paid_amount !== undefined ? Number(cur.paid_amount) : (String(cur.payment_status || '').toLowerCase() === 'paid' ? total : 0);

          if (addPaymentAmount !== undefined && Number(addPaymentAmount) > 0) {
            const added = Number(addPaymentAmount);
            nextPaid = Math.min(total, +(nextPaid + added).toFixed(2));
            partials.push({
              amount: added,
              method: paymentMethod || cur.payment_method || 'UPI',
              note: paymentNote || '',
              timestamp: new Date().toISOString(),
              recordedBy: auth.user.email || 'admin'
            });
            if (!paymentStatus) paymentStatus = nextPaid >= total ? 'Paid' : 'Partial';
          } else if (paidAmount !== undefined) {
            nextPaid = Math.max(0, Math.min(total, Number(paidAmount) || 0));
          } else if (String(paymentStatus || '').toLowerCase() === 'paid') {
            nextPaid = total;
          } else if (String(paymentStatus || '').toLowerCase() === 'pending') {
            nextPaid = 0;
          }

          const updates = { paid_amount: nextPaid, partial_payments: partials, updated_at: new Date().toISOString() };
          if (paymentStatus !== undefined) updates.payment_status = paymentStatus;
          if (paymentMethod !== undefined) updates.payment_method = paymentMethod;
          const updated = await restPatchDoc(COLS.ORDERS, ordId, updates);
          return makeResponse({ success: true, order: updated });
        }

        if (!sub && method === 'PUT') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const cur = await restGetDoc(COLS.ORDERS, ordId);
          if (!cur) return makeResponse({ error: 'Order not found' }, 404);
          const nextItems = Array.isArray(body.items) ? body.items : (cur.items || []);
          const nextSubtotal = nextItems.reduce((sum, it) => sum + ((Number(it.price) || 0) * (Number(it.quantity) || 1)), 0);
          const nextDelivery = body.deliveryCharge !== undefined ? Number(body.deliveryCharge) : Number(cur.delivery_charge || 0);
          const nextDiscount = body.discount !== undefined ? Number(body.discount) : Number(cur.discount || 0);
          const nextTotal = Math.max(0, +(nextSubtotal - nextDiscount + nextDelivery).toFixed(2));
          const updates = {
            customer: body.customer || cur.customer,
            items: nextItems,
            subtotal: nextSubtotal,
            delivery_charge: nextDelivery,
            discount: nextDiscount,
            total_amount: nextTotal,
            updated_at: new Date().toISOString()
          };
          if (body.remarks !== undefined) updates.remarks = body.remarks;
          if (body.courierName !== undefined) updates.courier_name = body.courierName;
          if (body.trackingNumber !== undefined) updates.tracking_number = body.trackingNumber;
          if (body.createdAt !== undefined) updates.created_at = body.createdAt;
          if (body.paymentMethod !== undefined) updates.payment_method = body.paymentMethod;
          if (body.paymentStatus !== undefined) updates.payment_status = body.paymentStatus;
          const updated = await restPatchDoc(COLS.ORDERS, ordId, updates);
          return makeResponse({ success: true, order: updated });
        }

        if (!sub && method === 'DELETE') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const order = await restGetDoc(COLS.ORDERS, ordId);
          if (!order) return makeResponse({ error: 'Order not found' }, 404);
          if (query.get('restock') === '1' && String(order.order_status || '').toLowerCase() !== 'cancelled') {
            const now = new Date().toISOString();
            for (const item of (order.items || [])) {
              if (item.id && item.variant) {
                const p = await restGetDoc(COLS.PRODUCTS, item.id).catch(() => null);
                if (p && p.variants && p.variants[item.variant] !== undefined) {
                  const vars = { ...p.variants };
                  vars[item.variant] = Math.max(0, Number(vars[item.variant]) + (Number(item.quantity) || 1));
                  await restPatchDoc(COLS.PRODUCTS, item.id, { variants: vars, updated_at: now }).catch(() => null);
                }
              }
            }
          }
          await restDeleteDoc(COLS.ORDERS, ordId);
          return makeResponse({ success: true, message: 'Order deleted successfully' });
        }

        if (sub === 'upi-qr' && method === 'GET') {
          const auth = await requireAuthUser(options.headers, true);
          if (auth.error) return auth.error;
          const [order, settingsRaw] = await Promise.all([
            restGetDoc(COLS.ORDERS, ordId),
            restGetDoc(COLS.SETTINGS, '1')
          ]);
          if (!order) return makeResponse({ error: 'Order not found' }, 404);
          const settings = formatSettingsResponse(settingsRaw);
          const upiId = (settings.upiId || '').trim();
          const totalAmount = Number(order.total_amount) || 0;
          const paidAmount = String(order.payment_status || '').toLowerCase() === 'paid'
            ? totalAmount
            : Math.min(totalAmount, Number(order.paid_amount) || 0);
          const customAmount = query.get('amount') ? Number(query.get('amount')) : null;
          const remainingAmount = customAmount !== null ? customAmount : Math.max(0, +(totalAmount - paidAmount).toFixed(2));
          const upiUrl = upiId
            ? `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(settings.brandName || 'SnackzTin')}&am=${remainingAmount.toFixed(2)}&cu=INR&tn=${encodeURIComponent(`Order ${order.order_number}`)}`
            : '';
          const payPageUrl = `${window.location.origin}/pay.html?orderId=${encodeURIComponent(order.id)}`;
          const qrDataUrl = upiUrl ? await generateQrDataUrl(upiUrl) : '';
          return makeResponse({
            success: true,
            upiId,
            upiUrl,
            payPageUrl,
            qrDataUrl,
            totalAmount,
            paidAmount,
            remainingAmount
          });
        }

        if (sub === 'notify-whatsapp' || sub === 'send-payment-request' || sub === 'send-receipt') {
          const extRes = await fetch(getExpressBackendUrl(path + (queryStr ? `?${queryStr}` : '')), options);
          if (!isJsonResponse(extRes)) {
            return makeResponse({ error: 'WhatsApp service endpoint unavailable right now.' }, 503);
          }
          return extRes;
        }
      }

      // 6. ADMIN STATS
      if (path === '/api/admin/stats' && method === 'GET') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        const [allOrdersRaw, allProds] = await Promise.all([
          restGetCollection(COLS.ORDERS),
          restGetCollection(COLS.PRODUCTS)
        ]);
        const allOrders = allOrdersRaw.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        const nonCancelledOrders = allOrders.filter(o => String(o.order_status || '').toLowerCase() !== 'cancelled');
        const activeOrders = nonCancelledOrders.filter(o => String(o.order_status || '').toLowerCase() !== 'delivered');
        const revenue = nonCancelledOrders.reduce((sum, o) => sum + (Number(o.total_amount) || 0), 0);

        const statusCounts = {
          Pending: 0, Confirmed: 0, Processing: 0,
          'Packing in Cold Box': 0, Shipped: 0, Delivered: 0, Cancelled: 0
        };
        let pendingPayCount = 0, pendingPayAmount = 0;
        let paidCount = 0, paidTotalAmount = 0;
        let partialCount = 0, partialDueAmount = 0;
        const paymentMethodBreakdown = {
          Cash: { count: 0, amount: 0 },
          UPI: { count: 0, amount: 0 },
          'Bank Transfer': { count: 0, amount: 0 },
          'WhatsApp Order': { count: 0, amount: 0 },
          Other: { count: 0, amount: 0 }
        };

        const soldQtyByProduct = {};
        for (const o of allOrders) {
          const st = o.order_status || 'Pending';
          statusCounts[st] = (statusCounts[st] || 0) + 1;
          if (String(st).toLowerCase() === 'cancelled') continue;

          const total = Number(o.total_amount) || 0;
          const pStat = String(o.payment_status || 'Pending').toLowerCase();
          const paidAmt = pStat === 'paid' ? total : Math.min(total, Number(o.paid_amount) || 0);
          const due = Math.max(0, +(total - paidAmt).toFixed(2));

          if (pStat === 'paid' || due === 0) {
            paidCount++;
            paidTotalAmount += total;
          } else if (pStat === 'partial' || paidAmt > 0) {
            partialCount++;
            partialDueAmount += due;
            paidTotalAmount += paidAmt;
          } else {
            pendingPayCount++;
            pendingPayAmount += due;
          }

          const pm = o.payment_method || 'WhatsApp Order';
          const bucket = paymentMethodBreakdown[pm] ? pm : 'Other';
          paymentMethodBreakdown[bucket].count++;
          paymentMethodBreakdown[bucket].amount += total;

          for (const it of (Array.isArray(o.items) ? o.items : [])) {
            const pid = it.id || it.product_id || it.productId;
            if (pid) soldQtyByProduct[pid] = (soldQtyByProduct[pid] || 0) + (Number(it.quantity) || 1);
          }
        }

        let lowStockCount = 0;
        const lowStockItems = [];
        let publishedProducts = 0, hiddenProducts = 0;
        let remainingPieces = 0, hiddenPieces = 0, soldPieces = 0;
        let realizedRevenue = 0, realizedCost = 0, potentialProfit = 0, missingCostCount = 0;

        for (const row of allProds) {
          const isPub = row.is_published !== false;
          if (isPub) publishedProducts++; else hiddenProducts++;

          const vars = row.variants || {};
          let prodStock = 0;
          for (const [key, qty] of Object.entries(vars)) {
            const q = Number(qty) || 0;
            prodStock += q;
            if (q < 5) {
              lowStockCount++;
              lowStockItems.push({ id: row.id, title: row.title, variant: key, stock: q });
            }
          }
          remainingPieces += prodStock;
          if (!isPub) hiddenPieces += prodStock;

          const sold = soldQtyByProduct[row.id] || 0;
          soldPieces += sold;
          const sp = Number(row.price) || 0;
          const cp = Number(row.wholesale_price) || 0;
          if (cp <= 0) missingCostCount++;
          if (cp > 0) {
            realizedRevenue += sold * sp;
            realizedCost += sold * cp;
            potentialProfit += prodStock * (sp - cp);
          }
        }

        return makeResponse({
          revenue,
          totalOrders: nonCancelledOrders.length,
          activeOrders: activeOrders.length,
          allOrdersCount: allOrders.length,
          totalProducts: allProds.length,
          lowStockCount,
          lowStockItems: lowStockItems.slice(0, 10),
          statusCounts,
          paymentSummary: {
            pendingCount: pendingPayCount + partialCount,
            pendingAmount: +(pendingPayAmount + partialDueAmount).toFixed(2),
            paidCount,
            paidAmount: +paidTotalAmount.toFixed(2),
            partialCount,
            partialDueAmount: +partialDueAmount.toFixed(2)
          },
          paymentMethodBreakdown,
          inventorySummary: {
            publishedProducts,
            hiddenProducts,
            remainingPieces,
            hiddenPieces,
            soldPieces,
            totalPieces: remainingPieces + soldPieces
          },
          wholesaleSummary: {
            realizedRevenue: +realizedRevenue.toFixed(2),
            realizedCost: +realizedCost.toFixed(2),
            realizedProfit: +(realizedRevenue - realizedCost).toFixed(2),
            potentialProfit: +potentialProfit.toFixed(2),
            missingCostCount
          },
          recentOrders: allOrders.slice(0, 6)
        });
      }

      // 7. ADMIN USERS MANAGEMENT
      if (path === '/api/admin/users' && method === 'GET') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        const users = (await restGetCollection(COLS.USERS))
          .map(formatUserResponse)
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        return makeResponse({ success: true, users });
      }

      if (path === '/api/admin/users' && method === 'POST') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        const { name, username, email, phone, password, role } = body;
        const cleanUsername = String(username || '').trim();
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!name || !password || (!cleanUsername && !cleanEmail && !phone)) {
          return makeResponse({ error: 'Name, password, and username, email, or phone are required.' }, 400);
        }
        const cleanPhone = normalizePhone(phone);
        if (cleanUsername && (await findUserByIdentifier(cleanUsername))) {
          return makeResponse({ error: 'User with this username already exists.' }, 409);
        }
        if (cleanEmail && (await findUserByIdentifier(cleanEmail))) {
          return makeResponse({ error: 'User with this email already exists.' }, 409);
        }
        const id = 'usr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const now = new Date().toISOString();
        const docData = {
          id,
          name: String(name).trim(),
          display_name: String(name).trim(),
          username: cleanUsername || null,
          username_lower: cleanUsername ? cleanUsername.toLowerCase() : null,
          email: cleanEmail || null,
          email_lower: cleanEmail || null,
          phone: cleanPhone || '',
          phone_last10: cleanPhone.slice(-10),
          password_hash: hashPasswordClient(password),
          role: role === 'admin' ? 'admin' : 'customer',
          active: true,
          address: '',
          city: '',
          state: '',
          pincode: '',
          created_at: now,
          updated_at: now
        };
        await restSetDoc(COLS.USERS, id, docData);
        return makeResponse({ success: true, user: formatUserResponse(docData) }, 201);
      }

      if (path.startsWith('/api/admin/users/')) {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        const userId = decodeURIComponent(path.replace('/api/admin/users/', ''));
        if (method === 'PATCH') {
          const updates = { updated_at: new Date().toISOString() };
          if (body.active !== undefined) updates.active = Boolean(body.active);
          if (body.role !== undefined) updates.role = body.role === 'admin' ? 'admin' : 'customer';
          if (body.password) updates.password_hash = hashPasswordClient(body.password);
          const updated = await restPatchDoc(COLS.USERS, userId, updates);
          return makeResponse({ success: true, user: formatUserResponse(updated) });
        }
        if (method === 'DELETE') {
          if (auth.user.id === userId) {
            return makeResponse({ error: 'You cannot delete your own active session account.' }, 400);
          }
          await restDeleteDoc(COLS.USERS, userId);
          return makeResponse({ success: true });
        }
      }

      // 8. WHATSAPP ENDPOINTS (Persist Auto-Notify in Firestore + route live socket ops to Express/Render)
      if (path === '/api/whatsapp/auto-notify' && method === 'POST') {
        const auth = await requireAuthUser(options.headers, true);
        if (auth.error) return auth.error;
        const enabled = body.enabled !== false;
        try {
          await restPatchDoc(COLS.SETTINGS, '1', {
            wa_auto_notify: enabled,
            updated_at: new Date().toISOString()
          });
        } catch (_) {
          const existingSettings = (await restGetDoc(COLS.SETTINGS, '1').catch(() => null)) || { id: 1 };
          await restSetDoc(COLS.SETTINGS, '1', {
            ...existingSettings,
            id: 1,
            wa_auto_notify: enabled,
            updated_at: new Date().toISOString()
          });
        }
        if (cachedSettings) {
          cachedSettings.waAutoNotify = enabled;
          cachedSettings.wa_auto_notify = enabled;
        }
        // Best-effort sync to live Express WhatsApp worker (local or Render)
        try {
          const syncHeaders = new Headers(options.headers || {});
          if (!syncHeaders.has('Content-Type')) syncHeaders.set('Content-Type', 'application/json');
          fetch(getExpressBackendUrl('/api/whatsapp/auto-notify'), {
            method: 'POST',
            headers: syncHeaders,
            credentials: 'include',
            signal: AbortSignal.timeout(8000),
            body: JSON.stringify({ enabled })
          }).catch(() => {});
        } catch (_) {}
        return makeResponse({ success: true, autoNotify: enabled });
      }

      if (path.startsWith('/api/whatsapp')) {
        const savedAutoNotify = await getPersistedAutoNotify();
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 18000);
          const waRes = await fetch(getExpressBackendUrl(path + (queryStr ? `?${queryStr}` : '')), {
            ...options,
            signal: controller.signal
          });
          clearTimeout(timer);
          if (!isJsonResponse(waRes) || waRes.status >= 500) {
            throw new Error(`WhatsApp backend unavailable (${waRes.status})`);
          }
          if (waRes.status === 401) {
            if (path === '/api/whatsapp/status') {
              return makeResponse({
                connected: false,
                phone: null,
                qr: null,
                autoNotify: savedAutoNotify,
                authRequired: true,
                error: 'Session token expired for live WhatsApp backend. Please sign out and sign back in.'
              }, 200);
            }
            if (path === '/api/whatsapp/queue') {
              const qDocs = await restGetCollection(COLS.MESSAGES).catch(() => []);
              const unsent = qDocs.filter(m => !m.sent);
              return makeResponse({ unsentCount: unsent.length, items: unsent });
            }
            // Return 403 instead of 401 so adminFetch displays an error toast without kicking Admin out
            return makeResponse({
              success: false,
              authRequired: true,
              error: 'Live WhatsApp backend requires a fresh Admin sign-in. Click "Sign Out & Refresh Session" in the WhatsApp card.'
            }, 403);
          }
          if (path === '/api/whatsapp/status' && waRes.ok) {
            const waJson = await waRes.json().catch(() => ({}));
            return makeResponse({
              ...waJson,
              autoNotify: waJson.autoNotify !== undefined ? waJson.autoNotify : savedAutoNotify
            }, 200);
          }
          return waRes;
        } catch (waErr) {
          if (path === '/api/whatsapp/queue') {
            const qDocs = await restGetCollection(COLS.MESSAGES).catch(() => []);
            const unsent = qDocs.filter(m => !m.sent);
            return makeResponse({ unsentCount: unsent.length, items: unsent });
          }
          if (path === '/api/whatsapp/status') {
            return makeResponse({
              connected: false,
              phone: null,
              qr: null,
              autoNotify: savedAutoNotify,
              backendWaking: true,
              error: waErr.message || 'Connecting to WhatsApp backend server...'
            }, 200);
          }
          return makeResponse({
            success: false,
            backendWaking: true,
            error: 'WhatsApp server is waking up or unavailable. Please wait a few seconds and retry.'
          }, 503);
        }
      }
    } catch (err) {
      console.error('[FirebaseStore] Error:', err);
      return makeResponse({ error: err.message || 'Firebase request failed' }, 500);
    }
  }

  global.firebaseStore = {
    fetch: firebaseFetch,
    uploadImageToDrive,
    compressImageFile,
    getConfiguredGdriveScriptUrl,
    generateQrDataUrl,
    isLocalExpressServer
  };
  global.uploadImageToDrive = uploadImageToDrive;
})(typeof window !== 'undefined' ? window : globalThis);
