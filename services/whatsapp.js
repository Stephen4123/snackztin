const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion, Browsers } = require('@whiskeysockets/baileys');
const { useFirestoreAuthState } = require('./baileys-firestore-auth');
const pino = require('pino');
const qrcode = require('qrcode');
const path = require('path');
const fs = require('fs');

const AUTH_FOLDER = path.join(__dirname, '..', 'auth_info_baileys');
const MESSAGES_COLLECTION = 'choco_messages';
const SETTINGS_COLLECTION = 'choco_store_settings';

class WhatsAppService {
  constructor() {
    this.sock = null;
    this.currentQR = null;
    this.isConnected = false;
    this.connectedPhone = null;
    this.autoNotifyEnabled = true;
    this.isInitializing = false;
    this.reconnectTimer = null;
    this.db = null;
    this.authManager = null;
    this.isProcessingQueue = false;
    this.hasPendingQueueRun = false;
    this.isRender = Boolean(process.env.RENDER || process.env.IS_RENDER || process.env.RENDER_SERVICE_ID || process.env.NODE_ENV === 'production');
    this.sessionId = process.env.WA_SESSION_ID || (this.isRender ? 'choco_default' : 'choco_local');
    this.replacedRetries = 0;
    this.disconnectRetries = 0;
    this.lastError = null;
  }

  setDb(db) {
    this.db = db;
    this.ensureMessagesTable().catch(err => {
      console.warn('[WhatsApp Queue] Collection verification warning:', err.message);
    });
    this.isAutoNotifyEnabled().catch(() => {});
  }

  async isAutoNotifyEnabled() {
    if (!this.db) return this.autoNotifyEnabled;
    try {
      const snap = await this.db.collection(SETTINGS_COLLECTION).doc('1').get();
      if (snap.exists && snap.data()?.wa_auto_notify !== undefined) {
        this.autoNotifyEnabled = Boolean(snap.data().wa_auto_notify);
      }
    } catch (_) {}
    return this.autoNotifyEnabled;
  }

  async setAutoNotify(enabled) {
    this.autoNotifyEnabled = Boolean(enabled);
    if (this.db) {
      try {
        await this.db.collection(SETTINGS_COLLECTION).doc('1').set({
          wa_auto_notify: this.autoNotifyEnabled,
          updated_at: new Date().toISOString()
        }, { merge: true });
      } catch (err) {
        console.warn('[WhatsApp] Could not persist wa_auto_notify:', err.message);
      }
    }
    return this.autoNotifyEnabled;
  }

  async ensureMessagesTable() {
    if (!this.db) return;
    console.log('[WhatsApp Queue] 📋 `choco_messages` Firestore collection ready.');
  }

  async getStoreSettingsFromDB() {
    const defaults = { brand_name: 'SnackzTin', upi_id: '', whatsapp_number: '' };
    if (!this.db) return defaults;
    try {
      const snap = await this.db.collection(SETTINGS_COLLECTION).doc('1').get();
      if (!snap.exists) return defaults;
      const d = snap.data() || {};
      return {
        ...defaults,
        ...d,
        brand_name: d.brand_name || d.brandName || 'SnackzTin',
        upi_id: d.upi_id || d.upiId || '',
        whatsapp_number: d.whatsapp_number || d.whatsappNumber || ''
      };
    } catch (err) {
      console.warn('[WhatsApp] Could not fetch store_settings:', err.message);
      return defaults;
    }
  }

  getBaseUrl() {
    return process.env.STORE_URL || process.env.SITE_URL || process.env.APP_URL || process.env.BASE_URL || 'https://snackztin.web.app';
  }

  async init() {
    if (this.sock && this.isConnected) return;
    if (this.isInitializing) return;
    this.isInitializing = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      if (!fs.existsSync(AUTH_FOLDER)) {
        fs.mkdirSync(AUTH_FOLDER, { recursive: true });
      }

      if (this.sock) {
        try {
          this.sock.ev.removeAllListeners();
          if (this.sock.ws && typeof this.sock.ws.close === 'function') {
            this.sock.ws.close();
          }
          this.sock.end(new Error('Re-initializing WhatsApp client'));
        } catch (_) {}
        this.sock = null;
        await new Promise(resolve => setTimeout(resolve, 600));
      }

      let state, saveCreds;
      if (this.db) {
        console.log(`[WhatsApp] 🔐 Using persistent Firebase Firestore session store (${this.sessionId}).`);
        // Only migrate local auth folder on production default session; keep local dev session strictly isolated
        const migrateFolder = this.sessionId === 'choco_default' ? AUTH_FOLDER : null;
        const auth = await useFirestoreAuthState(this.db, this.sessionId, migrateFolder);
        this.authManager = auth;
        state = auth.state;
        saveCreds = auth.saveCreds;
      } else {
        const auth = await useMultiFileAuthState(AUTH_FOLDER);
        this.authManager = null;
        state = auth.state;
        saveCreds = auth.saveCreds;
      }

      let waVersion = [2, 3000, 1056665813];
      try {
        const wv = await fetchLatestWaWebVersion({});
        if (wv && Array.isArray(wv.version) && wv.isLatest !== false && wv.version[2] >= 1056665813) {
          waVersion = wv.version;
          console.log('[WhatsApp] 🌐 Using live WA Web version:', waVersion);
        }
      } catch (wvErr) {
        console.warn('[WhatsApp] Using fallback WA Web version:', waVersion, wvErr.message);
      }
      this.waVersion = waVersion;

      this.sock = makeWASocket({
        version: waVersion,
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        browser: this.isRender ? Browsers.macOS('Chrome') : ['SnackzTin Local', 'Chrome', '1.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        emitOwnEvents: false,
        keepAliveIntervalMs: 20000,
        retryRequestDelayMs: 500,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000
      });

      this.sock.ev.on('creds.update', saveCreds);

      this.sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.currentQR = await qrcode.toDataURL(qr);
            console.log(`[WhatsApp] 📱 New QR code generated for session '${this.sessionId}'. Scan in Admin Portal.`);
          } catch (err) {
            console.error('[WhatsApp] QR generation error:', err);
          }
        }

        if (connection === 'close') {
          this.isConnected = false;
          this.connectedPhone = null;
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          this.lastError = lastDisconnect?.error?.message ? `${lastDisconnect.error.message} (${statusCode || 'unknown'})` : null;
          const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
          const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
          const isReplaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;
          const shouldReconnect = !isLoggedOut;

          console.log(`[WhatsApp] 🔌 Connection closed (session: ${this.sessionId}, code: ${statusCode}). Reconnect: ${shouldReconnect}, Replaced: ${isReplaced}`);

          if (isLoggedOut) {
            this.currentQR = null;
            this.replacedRetries = 0;
            this.disconnectRetries = 0;
            if (this.authManager && typeof this.authManager.clearSession === 'function') {
              await this.authManager.clearSession().catch(e => console.warn('Clear session err:', e.message));
            }
            if (fs.existsSync(AUTH_FOLDER)) {
              fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
            }
            this.isInitializing = false;
            return;
          }

          if (isRestartRequired) {
            // Baileys throws 515 stream:error right after QR pairing to switch into authenticated socket — reconnect immediately
            this.replacedRetries = 0;
            this.disconnectRetries = 0;
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => {
              this.isInitializing = false;
              this.init();
            }, 500);
          } else if (isReplaced) {
            this.replacedRetries = (this.replacedRetries || 0) + 1;
            if (this.replacedRetries > 3) {
              console.warn(`[WhatsApp] ⚠️ Replaced retry limit (3) reached for '${this.sessionId}'. Use Refresh QR in Admin Portal if needed.`);
              this.isInitializing = false;
              return;
            }
            const backoffMs = 15000 * this.replacedRetries;
            console.warn(`[WhatsApp] ⚠️ Session replaced (code: 440) on '${this.sessionId}'. Backing off ${backoffMs / 1000}s.`);
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => {
              this.isInitializing = false;
              this.init();
            }, backoffMs);
          } else if (shouldReconnect) {
            this.replacedRetries = 0;
            this.disconnectRetries = (this.disconnectRetries || 0) + 1;
            const backoffMs = Math.min(30000, 5000 * Math.pow(2, Math.min(this.disconnectRetries - 1, 3)));
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => {
              this.isInitializing = false;
              this.init();
            }, backoffMs);
          } else {
            this.isInitializing = false;
          }
        } else if (connection === 'open') {
          this.isConnected = true;
          this.currentQR = null;
          this.replacedRetries = 0;
          this.disconnectRetries = 0;
          this.lastError = null;
          const userJid = this.sock?.user?.id || '';
          this.connectedPhone = userJid.split(':')[0] || userJid.split('@')[0] || 'Connected';
          console.log(`[WhatsApp] 🚀 WhatsApp Connected successfully (${this.sessionId})! Phone: ${this.connectedPhone}`);
          this.isInitializing = false;

          this.processQueue().catch(err => {
            console.warn('[WhatsApp Queue] Startup/Reconnect processQueue err:', err.message);
          });
        }
      });
    } catch (err) {
      console.error('[WhatsApp] Init error:', err);
      this.isInitializing = false;
    }
  }

  getStatus() {
    return {
      connected: this.isConnected,
      phone: this.connectedPhone,
      qr: this.currentQR,
      autoNotify: this.autoNotifyEnabled,
      sessionId: this.sessionId,
      environment: this.isRender ? 'production' : 'local',
      lastError: this.lastError
    };
  }

  formatPhone(raw) {
    if (!raw) return null;
    const str = String(raw).trim();
    if (str.endsWith('@g.us') || str.endsWith('@newsletter') || str.endsWith('@lid')) {
      return str;
    }
    const rawDigitsSource = str.endsWith('@s.whatsapp.net') ? str.slice(0, -'@s.whatsapp.net'.length) : str;
    let digits = rawDigitsSource.replace(/[^0-9]/g, '');
    if (!digits) return null;
    // Strip leading zeros (e.g., 08078864233 -> 8078864233; 0091... -> 91...)
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (digits.startsWith('0') && digits.length >= 11) digits = digits.replace(/^0+/, '');
    if (digits.length === 10) digits = '91' + digits;
    if (digits.length < 11 || digits.length > 15) return null;
    return digits + '@s.whatsapp.net';
  }

  /**
   * Build UPI Payment link, Pay Page URL, and PNG QR Code Buffer
   */
  async buildUpiPaymentDetails(order, settings = null, customAmount = null) {
    const activeSettings = settings || (await this.getStoreSettingsFromDB());
    const upiId = String(activeSettings.upi_id || '').trim();
    const brand = String(activeSettings.brand_name || 'SnackzTin').trim();
    const baseUrl = this.getBaseUrl();
    const ordNum = order.order_number || order.orderNumber || order.id || 'ORDER';

    const totalAmount = Math.max(0, parseFloat(order.total_amount ?? order.totalAmount ?? 0) || 0);
    const payStatus = String(order.payment_status || order.paymentStatus || 'Pending').toLowerCase();
    const isPaid = payStatus === 'paid' || payStatus === 'verified';
    let paidAmount = Math.max(0, parseFloat(order.paid_amount ?? order.paidAmount ?? 0) || 0);
    if (isPaid && paidAmount <= 0) paidAmount = totalAmount;
    paidAmount = Math.min(totalAmount, paidAmount);
    const remainingAmount = isPaid ? 0 : Math.max(0, +(totalAmount - paidAmount).toFixed(2));
    const targetAmount = customAmount != null ? Math.max(0, parseFloat(customAmount) || 0) : remainingAmount;
    const fixedAmount = targetAmount.toFixed(2);

    const payPageUrl = `${baseUrl}/pay?orderId=${encodeURIComponent(ordNum)}${customAmount ? `&amount=${fixedAmount}` : ''}`;

    if (!upiId) {
      return {
        upiId: '',
        upiUrl: '',
        payPageUrl,
        qrBuffer: null,
        qrBase64: null,
        totalAmount,
        paidAmount,
        remainingAmount,
        targetAmount,
        isPaid
      };
    }

    const encodedPa = encodeURIComponent(upiId);
    const encodedPn = encodeURIComponent(brand);
    const encodedTn = encodeURIComponent(`Order #${ordNum}`);
    const upiUrl = `upi://pay?pa=${encodedPa}&pn=${encodedPn}&am=${fixedAmount}&cu=INR&tn=${encodedTn}`;
    const qrBuffer = await qrcode.toBuffer(upiUrl, {
      type: 'png',
      width: 420,
      margin: 2,
      color: { dark: '#330d1a', light: '#ffffff' }
    });

    return {
      upiId,
      upiUrl,
      payPageUrl,
      qrBuffer,
      qrBase64: qrBuffer.toString('base64'),
      totalAmount,
      paidAmount,
      remainingAmount,
      targetAmount,
      isPaid
    };
  }

  /**
   * Direct send when connected; gracefully enqueue into `choco_messages` Firestore if offline or failed.
   */
  async enqueueMessage(recipient, messageBody, messageType = 'general', extra = {}) {
    if (!recipient || !messageBody) {
      console.warn('[WhatsApp Queue] Missing recipient or messageBody');
      return { success: false, error: 'Recipient and message body required' };
    }

    const formattedJid = this.formatPhone(recipient);
    if (!formattedJid) {
      console.warn('[WhatsApp Queue] Invalid phone number skipped:', recipient);
      return { success: false, error: `Invalid phone number: ${recipient}` };
    }

    // Attempt direct delivery immediately if connected
    if (this.isConnected && this.sock) {
      const sentDirect = await this.dispatchRawMessage(formattedJid, String(messageBody).trim(), extra);
      if (sentDirect) {
        return { success: true, queued: false, directSent: true, connected: true };
      }
    }

    try {
      let messageId = null;
      if (this.db) {
        const docPayload = {
          recipient: formattedJid,
          message_body: String(messageBody).trim(),
          message_type: String(messageType).trim(),
          sent: false,
          failed: false,
          retry_count: 0,
          created_at: new Date().toISOString()
        };
        if (extra.mediaBase64) docPayload.media_base64 = extra.mediaBase64;
        if (extra.mediaType) docPayload.media_type = extra.mediaType;
        if (extra.filename) docPayload.filename = extra.filename;

        const docRef = await this.db.collection(MESSAGES_COLLECTION).add(docPayload);
        messageId = docRef.id;
        console.log(`[WhatsApp Queue] 📥 Message #${messageId} queued for ${formattedJid} [Type: ${messageType}]. Connected: ${this.isConnected}`);
      }

      if (this.isConnected && this.sock) {
        this.processQueue().catch(err => {
          console.warn('[WhatsApp Queue] processQueue trigger err:', err.message);
        });
      }

      return { success: true, queued: true, messageId, connected: this.isConnected };
    } catch (err) {
      console.error('[WhatsApp Queue] ⚠️ Error enqueueing message:', err.message);
      return { success: false, queued: false, error: err.message };
    }
  }

  async processQueue() {
    if (this.isProcessingQueue) {
      this.hasPendingQueueRun = true;
      return;
    }
    if (!this.isConnected || !this.sock || !this.db) return;

    this.isProcessingQueue = true;
    this.hasPendingQueueRun = false;
    try {
      const snap = await this.db.collection(MESSAGES_COLLECTION)
        .where('sent', '==', false)
        .get();

      if (!snap.empty) {
        const pending = snap.docs
          .map(doc => ({ id: doc.id, ...doc.data() }))
          .filter(m => m.failed !== true)
          .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));

        for (const msg of pending) {
          if (!this.isConnected || !this.sock) break;

          const validJid = this.formatPhone(msg.recipient);
          if (!validJid) {
            await this.db.collection(MESSAGES_COLLECTION).doc(msg.id).update({
              failed: true,
              error: `Invalid recipient format: ${msg.recipient}`
            }).catch(() => {});
            continue;
          }

          const sentSuccess = await this.dispatchRawMessage(validJid, msg.message_body, {
            mediaBase64: msg.media_base64,
            mediaType: msg.media_type,
            filename: msg.filename
          });

          if (sentSuccess) {
            await this.db.collection(MESSAGES_COLLECTION).doc(msg.id).update({ sent: true });
            await this.db.collection(MESSAGES_COLLECTION).doc(msg.id).delete();
            await new Promise(resolve => setTimeout(resolve, 1200));
          } else {
            const nextRetry = (Number(msg.retry_count) || 0) + 1;
            const updatePatch = { retry_count: nextRetry, last_attempt: new Date().toISOString() };
            if (nextRetry >= 3) {
              updatePatch.failed = true;
              updatePatch.error = 'Failed after 3 retries';
              console.warn(`[WhatsApp Queue] ⚠️ Skipping permanently failed message #${msg.id} (${validJid}) after 3 attempts.`);
            }
            await this.db.collection(MESSAGES_COLLECTION).doc(msg.id).update(updatePatch).catch(() => {});
            // Stop only if socket actually disconnected; otherwise continue to next queued item!
            if (!this.isConnected || !this.sock) break;
          }
        }
      }
    } catch (err) {
      console.error('[WhatsApp Queue] ❌ Error during queue processing:', err.message);
    } finally {
      this.isProcessingQueue = false;
      if (this.hasPendingQueueRun && this.isConnected && this.sock) {
        setImmediate(() => this.processQueue());
      }
    }
  }

  async dispatchRawMessage(toPhone, message, media = {}) {
    if (!this.sock || !this.isConnected) return false;
    const jid = this.formatPhone(toPhone);
    if (!jid) {
      console.warn('[WhatsApp] Invalid phone/JID:', toPhone);
      return false;
    }
    try {
      const sendWithTimeout = (payload) => Promise.race([
        this.sock.sendMessage(jid, payload),
        new Promise((_, reject) => setTimeout(() => reject(new Error('WhatsApp sendMessage timed out after 25s')), 25000))
      ]);

      if (media && media.mediaBase64) {
        const buf = Buffer.from(media.mediaBase64, 'base64');
        if (media.mediaType === 'document') {
          await sendWithTimeout({
            document: buf,
            mimetype: 'image/png',
            fileName: media.filename || 'payment-qr.png',
            caption: message
          });
        } else {
          await sendWithTimeout({
            image: buf,
            caption: message
          });
        }
      } else {
        await sendWithTimeout({ text: message });
      }
      console.log(`[WhatsApp] ✉️ Message delivered to ${jid}`);
      return true;
    } catch (err) {
      console.error(`[WhatsApp] Failed to dispatch to ${jid}:`, err.message);
      return false;
    }
  }

  async sendDirectMessage(toPhone, message, media = {}) {
    const res = await this.enqueueMessage(toPhone, message, 'direct', media);
    return res.success;
  }

  formatItemsLines(order, includePrice = true) {
    const baseUrl = this.getBaseUrl();
    let itemsArr = order.items;
    if (typeof itemsArr === 'string') {
      try { itemsArr = JSON.parse(itemsArr); } catch (_) { itemsArr = []; }
    }
    if (!Array.isArray(itemsArr) || itemsArr.length === 0) {
      return '  • Handcrafted Chocolate Selection';
    }
    return itemsArr.map(it => {
      const pid = it.id || it.product_id || it.productId;
      const link = pid ? `\n    🔗 ${baseUrl}/product/${pid}` : '';
      const qty = parseInt(it.quantity, 10) || 1;
      const priceStr = includePrice ? ` - ₹${(parseFloat(it.price || 0) * qty).toFixed(0)}` : '';
      return `  • ${it.title} (${it.variant || it.weight || 'Standard'}) × ${qty}${priceStr}${link}`;
    }).join('\n');
  }

  async notifyOrderPlaced(order, options = {}) {
    const autoEnabled = await this.isAutoNotifyEnabled();
    if (!autoEnabled && !options.force) {
      return { skipped: true, reason: 'auto_notify_disabled' };
    }
    const settings = await this.getStoreSettingsFromDB();
    const brand = settings.brand_name || 'SnackzTin';
    const baseUrl = this.getBaseUrl();
    const custPhone = order.customer?.phone;
    const custName = order.customer?.name || 'Valued Customer';
    const ordNum = order.order_number || order.orderNumber;
    const itemsList = this.formatItemsLines(order, true);
    const giftMsg = order.gift_message ? `\n🎁 *Gift Card Note:* "${order.gift_message}"\n` : '';
    const receiptLink = `${baseUrl}/?orderId=${encodeURIComponent(ordNum)}`;

    const customerMsg =
`🍫 *${brand.toUpperCase()} — ORDER CONFIRMED!*
━━━━━━━━━━━━━━━━━━━━━━
Dear *${custName}*, thank you for choosing ${brand}! We have received your order.

📦 *Order ID:* #${ordNum}
📅 *Status:* Received & In Preparation

🛒 *Your Selection:*
${itemsList}

💰 *Total Amount:* ₹${order.total_amount}
💳 *Payment:* ${order.payment_method || 'WhatsApp Order / COD'} (${order.payment_status || 'Pending'})
${giftMsg}
📍 *Delivering To:*
${order.customer?.address || ''}, ${order.customer?.city || ''} - ${order.customer?.pincode || ''}

🧾 *View Receipt:* ${receiptLink}
━━━━━━━━━━━━━━━━━━━━━━
Need help? Reply directly to this chat.
_${brand}_`;

    if (custPhone) {
      await this.enqueueMessage(custPhone, customerMsg, 'order_placed');
    }

    const adminPhone = settings.whatsapp_number;
    if (adminPhone && adminPhone !== custPhone) {
      const adminMsg =
`🚨 *NEW ORDER ALERT — ${brand.toUpperCase()}*
━━━━━━━━━━━━━━━━━━━━━━
📦 *Order:* #${ordNum}
👤 *Customer:* ${custName} (${custPhone || 'N/A'})
📍 *City:* ${order.customer?.city || 'N/A'} - ${order.customer?.pincode || ''}
${giftMsg}
🛒 *Items:*
${itemsList}

💵 *Total:* ₹${order.total_amount}
Please check the Admin Portal to manage and dispatch this order.`;
      await this.enqueueMessage(adminPhone, adminMsg, 'order_alert');
    }
    return { queued: true };
  }

  async notifyOrderStatus(order, newStatus, customNote = '', options = {}) {
    const autoEnabled = await this.isAutoNotifyEnabled();
    if (!autoEnabled && !options.force) {
      return { skipped: true, reason: 'auto_notify_disabled' };
    }
    const settings = await this.getStoreSettingsFromDB();
    const brand = settings.brand_name || 'SnackzTin';
    const custPhone = order.customer?.phone;
    if (!custPhone) return { skipped: true, reason: 'missing_phone' };

    const ordNum = order.order_number || order.orderNumber;
    const statusLower = String(newStatus || '').toLowerCase();
    let statusEmoji = '📦';
    let statusDesc = '';

    switch (statusLower) {
      case 'confirmed':
        statusEmoji = '✅';
        statusDesc = 'Your order has been confirmed and is scheduled for fresh crafting.';
        break;
      case 'packing in cold box':
      case 'preparing':
      case 'processing':
        statusEmoji = '❄️';
        statusDesc = 'Your chocolates are freshly prepared and packed in insulated thermal cold-box protection.';
        break;
      case 'shipped':
      case 'dispatched':
        statusEmoji = '🚚';
        statusDesc = 'Your package has been dispatched for express delivery!';
        break;
      case 'delivered':
        statusEmoji = '🎉';
        statusDesc = 'Your order has been delivered! We hope you enjoy your treats.';
        break;
      case 'cancelled':
        statusEmoji = '❌';
        statusDesc = 'Your order has been cancelled. If you have any questions, please reply here.';
        break;
      default:
        statusDesc = `Your order status has been updated to: ${newStatus}`;
    }

    const courierLine = order.courier_name || order.tracking_number
      ? `\n🚛 *Courier:* ${order.courier_name || 'Express'}${order.tracking_number ? ` (Tracking: \`${order.tracking_number}\`)` : ''}`
      : '';
    const itemsSection = `\n\n🛒 *Products Ordered:*\n${this.formatItemsLines(order, false)}`;
    const noteText = customNote ? `\n\n📝 *Note from Store:* ${customNote}` : '';

    // Check if Delivered & Payment Pending -> attach fixed-amount UPI QR & 1-Tap Pay Link!
    let extraMedia = {};
    let paymentSection = '';
    if (statusLower === 'delivered') {
      const payDetails = await this.buildUpiPaymentDetails(order, settings);
      if (!payDetails.isPaid && payDetails.remainingAmount > 0 && payDetails.upiId && payDetails.qrBase64) {
        extraMedia = { mediaBase64: payDetails.qrBase64, filename: `upi-qr-${ordNum}.png` };
        paymentSection =
`\n\n💳 *BALANCE PAYMENT DUE:* ₹${payDetails.remainingAmount.toFixed(2)}
📲 *1-Tap Pay via UPI App:* ${payDetails.payPageUrl}
🏷️ *UPI ID:* \`${payDetails.upiId}\`
_(Scan the attached exact-amount QR code with GPay, PhonePe, or Paytm)_`;
      }
    }

    const msg =
`${statusEmoji} *${brand.toUpperCase()} — ORDER UPDATE*
━━━━━━━━━━━━━━━━━━━━━━
Hello *${order.customer?.name || 'Customer'}*,

📦 *Order ID:* #${ordNum}
🔖 *Current Status:* *${String(newStatus).toUpperCase()}*${courierLine}

${statusDesc}${itemsSection}${paymentSection}${noteText}

━━━━━━━━━━━━━━━━━━━━━━
Thank you for shopping with *${brand}*!
_${brand}_`;

    return this.enqueueMessage(custPhone, msg, 'status_update', extraMedia);
  }

  async sendOrderStatusNotification(order, newStatus, customNote = '', options = {}) {
    return this.notifyOrderStatus(order, newStatus, customNote, options);
  }

  /**
   * Send Fixed-Amount UPI Payment Request with QR PNG to customer
   */
  async sendPaymentRequestNotification(order, options = {}) {
    const settings = await this.getStoreSettingsFromDB();
    const brand = settings.brand_name || 'SnackzTin';
    const custPhone = order.customer?.phone;
    const ordNum = order.order_number || order.orderNumber;

    if (!custPhone) return { success: false, error: 'Customer phone number is missing.' };
    if (!settings.upi_id) return { success: false, error: 'Merchant UPI ID is not configured in Store Settings.' };

    const payDetails = await this.buildUpiPaymentDetails(order, settings, options.customAmount ?? null);
    if (payDetails.targetAmount <= 0) {
      return { success: false, error: 'Order is already fully paid (₹0 remaining balance).' };
    }

    const isPartial = payDetails.paidAmount > 0 && !options.customAmount;
    const balanceLine = isPartial
      ? `💵 *Order Total:* ₹${payDetails.totalAmount.toFixed(2)}\n✅ *Paid So Far:* ₹${payDetails.paidAmount.toFixed(2)}\n⚠️ *Balance Due:* *₹${payDetails.targetAmount.toFixed(2)}*`
      : `💰 *Exact Amount Due:* *₹${payDetails.targetAmount.toFixed(2)}*`;

    const msg =
`💳 *${brand.toUpperCase()} — UPI PAYMENT REQUEST*
━━━━━━━━━━━━━━━━━━━━━━
Hello *${order.customer?.name || 'Customer'}*,

Please complete your UPI payment for *Order #${ordNum}*:
${balanceLine}

📲 *1-Tap Pay Link:*
${payDetails.payPageUrl}

🏷️ *Direct UPI ID:* \`${payDetails.upiId}\`
_(Or scan the attached QR code in GPay, PhonePe, or Paytm — exact amount ₹${payDetails.targetAmount.toFixed(2)} is pre-filled)_

━━━━━━━━━━━━━━━━━━━━━━
Once paid, please share a screenshot here so we can verify immediately!
_${brand}_`;

    const res = await this.enqueueMessage(custPhone, msg, 'payment_request', {
      mediaBase64: payDetails.qrBase64,
      filename: `pay-${ordNum}.png`
    });
    return {
      ...res,
      upiUrl: payDetails.upiUrl,
      payPageUrl: payDetails.payPageUrl,
      amount: payDetails.targetAmount
    };
  }

  /**
   * Send Official Customer Receipt via WhatsApp
   */
  async sendReceiptNotification(order) {
    const settings = await this.getStoreSettingsFromDB();
    const brand = settings.brand_name || 'SnackzTin';
    const baseUrl = this.getBaseUrl();
    const custPhone = order.customer?.phone;
    const ordNum = order.order_number || order.orderNumber;
    if (!custPhone) return { success: false, error: 'Customer phone number is missing.' };

    const payDetails = await this.buildUpiPaymentDetails(order, settings);
    const itemsList = this.formatItemsLines(order, true);

    const msg =
`🧾 *${brand.toUpperCase()} — OFFICIAL RECEIPT*
━━━━━━━━━━━━━━━━━━━━━━
👤 *Customer:* ${order.customer?.name || 'Customer'}
📦 *Order ID:* #${ordNum}
📅 *Date:* ${new Date(order.created_at || Date.now()).toLocaleDateString('en-IN')}

🛒 *Items:*
${itemsList}

💵 *Order Total:* ₹${payDetails.totalAmount.toFixed(2)}
💳 *Payment Method:* ${order.payment_method || 'UPI / COD'} (${order.payment_status || 'Pending'})
✅ *Paid:* ₹${payDetails.paidAmount.toFixed(2)}
${payDetails.remainingAmount > 0 ? `⚠️ *Balance Due:* ₹${payDetails.remainingAmount.toFixed(2)}\n📲 *Pay Online:* ${payDetails.payPageUrl}\n` : ''}
🔗 *Full Digital Invoice:* ${baseUrl}/?orderId=${encodeURIComponent(ordNum)}
━━━━━━━━━━━━━━━━━━━━━━
Thank you for shopping with *${brand}*!`;

    return this.enqueueMessage(custPhone, msg, 'receipt');
  }

  /**
   * Send PNG Photo / Document Broadcast to a Channel or Group JID
   */
  async sendMediaToJid(jid, imageBase64, caption, deliveryMode = 'photo', filename = 'broadcast.png') {
    if (!this.sock || !this.isConnected) {
      return { success: false, error: 'WhatsApp is not connected.' };
    }
    const cleanBase64 = String(imageBase64 || '').replace(/^data:image\/\w+;base64,/, '');
    const buf = Buffer.from(cleanBase64, 'base64');
    if (deliveryMode === 'document') {
      await this.sock.sendMessage(jid, {
        document: buf,
        mimetype: 'image/png',
        fileName: filename,
        caption: caption || ''
      });
    } else {
      await this.sock.sendMessage(jid, {
        image: buf,
        caption: caption || ''
      });
    }
    return { success: true };
  }

  async resolveChannelByInvite(channelUrl) {
    if (!this.sock || !this.isConnected) throw new Error('WhatsApp not connected');
    const match = String(channelUrl || '').match(/channel\/([A-Za-z0-9_-]+)/);
    const code = match ? match[1] : String(channelUrl || '').trim();
    if (!code) throw new Error('Invalid WhatsApp Channel URL or invite code');
    if (typeof this.sock.newsletterMetadata === 'function') {
      return this.sock.newsletterMetadata('invite', code);
    }
    throw new Error('Channel metadata lookup is not supported in this Baileys version');
  }

  async listParticipatingGroups() {
    if (!this.sock || !this.isConnected) throw new Error('WhatsApp not connected');
    const groupsMap = await this.sock.groupFetchAllParticipating();
    return Object.values(groupsMap || {}).map(g => ({
      id: g.id,
      subject: g.subject || g.id,
      size: Array.isArray(g.participants) ? g.participants.length : 0
    }));
  }

  async disconnect() {
    try {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.sock) {
        this.sock.ev.removeAllListeners();
        await this.sock.logout().catch(() => {});
        if (this.sock.ws && typeof this.sock.ws.close === 'function') {
          try { this.sock.ws.close(); } catch (_) {}
        }
        this.sock.end();
        this.sock = null;
      }
      this.isConnected = false;
      this.isInitializing = false;
      this.currentQR = null;
      this.connectedPhone = null;
      this.lastError = null;
      this.replacedRetries = 0;
      this.disconnectRetries = 0;
      if (this.authManager && typeof this.authManager.clearSession === 'function') {
        await this.authManager.clearSession().catch(() => {});
      }
      if (fs.existsSync(AUTH_FOLDER)) {
        fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
      }
      console.log(`[WhatsApp] Disconnected & session '${this.sessionId}' cleared.`);
    } catch (err) {
      console.error('[WhatsApp] Disconnect error:', err);
    }
  }

  async getQueueStatus() {
    if (!this.db) return { unsentCount: 0, items: [] };
    try {
      const snap = await this.db.collection(MESSAGES_COLLECTION)
        .where('sent', '==', false)
        .get();
      const items = snap.docs
        .map(doc => {
          const d = doc.data();
          return {
            id: doc.id,
            recipient: d.recipient,
            message_type: d.message_type,
            has_media: Boolean(d.media_base64),
            sent: d.sent,
            created_at: d.created_at
          };
        })
        .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
      return { unsentCount: items.length, items };
    } catch (err) {
      return { unsentCount: 0, error: err.message };
    }
  }

  async retryQueue() {
    await this.processQueue();
    return this.getQueueStatus();
  }

  async clearQueue() {
    if (!this.db) return { cleared: 0 };
    const snap = await this.db.collection(MESSAGES_COLLECTION)
      .where('sent', '==', false)
      .get();
    let cleared = 0;
    for (const doc of snap.docs) {
      await doc.ref.delete();
      cleared++;
    }
    return { cleared };
  }
}

const instance = new WhatsAppService();
module.exports = instance;
