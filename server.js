const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
require('dotenv').config();

const { db, serializeDoc } = require('./services/firebase');
const whatsappService = require('./services/whatsapp');

const app = express();
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || 'chocolux-secure-jwt-key-2026-artisanal-chocolates';
const COOKIE_NAME = 'chocolux_auth_token';

const COLLECTIONS = {
  SETTINGS: 'choco_store_settings',
  CATEGORIES: 'choco_categories',
  PRODUCTS: 'choco_products',
  ORDERS: 'choco_orders',
  USERS: 'choco_users'
};

// Verify Firestore connection on startup
db.collection(COLLECTIONS.SETTINGS).limit(1).get()
  .then(() => {
    console.log('[ChocoLux DB] ✅ Connected to Firebase Firestore database successfully.');
  })
  .catch((err) => {
    console.error('[ChocoLux DB] ❌ Firestore connection error:', err.message);
  });

// Pass Firestore instance to WhatsApp service
whatsappService.setDb(db);
whatsappService.init().catch(err => console.warn('[WhatsApp] Init warning:', err.message));

// ----------------------------------------------------
// FILE UPLOADS (MULTER)
// ----------------------------------------------------
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname) || '.jpg';
    const unique = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, 'choco-' + unique + ext);
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB
});

// ----------------------------------------------------
// MIDDLEWARES
// ----------------------------------------------------
app.use(cors({
  origin: true,
  credentials: true
}));
app.use(cookieParser());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Serve dynamic product Open Graph route before static files so stale pre-rendered product/*/index.html never shadows live index.html
app.get('/product/:id', async (req, res) => {
  try {
    const prodId = req.params.id;
    const [prodSnap, settingsSnap] = await Promise.all([
      db.collection(COLLECTIONS.PRODUCTS).doc(prodId).get(),
      db.collection(COLLECTIONS.SETTINGS).doc('1').get()
    ]);
    if (!prodSnap.exists) {
      return res.sendFile(path.join(__dirname, 'index.html'));
    }
    const product = serializeDoc(prodSnap);
    const brand = (settingsSnap.exists && settingsSnap.data()?.brand_name) || 'SnackzTin';

    let html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    const rawImg = (Array.isArray(product.images) && product.images[0]) || '';
    const imgUrl = rawImg.startsWith('http') ? rawImg : `https://snackztin.web.app${rawImg.startsWith('/') ? '' : '/'}${rawImg}`;
    const pageTitle = `${product.title} — ₹${product.price} | ${brand}`;
    const pageDesc = product.description ? product.description.substring(0, 150) : `Order ${product.title} at ₹${product.price} on ${brand}. Fresh handcrafted delivery.`;
    const prodUrl = `https://snackztin.web.app/product/${product.id}`;

    html = html.replace(/<title id="page-title">.*?<\/title>/i, `<title id="page-title">${pageTitle}</title>`);
    html = html.replace(/<meta name="title" content=".*?">/i, `<meta name="title" content="${pageTitle}">`);
    html = html.replace(/<meta name="description" content=".*?">/i, `<meta name="description" content="${pageDesc}">`);
    html = html.replace(/<meta property="og:title" id="og-title" content=".*?">/i, `<meta property="og:title" id="og-title" content="${pageTitle}">`);
    html = html.replace(/<meta property="og:description" id="og-desc" content=".*?">/i, `<meta property="og:description" id="og-desc" content="${pageDesc}">`);
    html = html.replace(/<meta property="og:image" id="og-image" content=".*?">/i, `<meta property="og:image" id="og-image" content="${imgUrl}">`);
    html = html.replace(/<meta property="og:url" content=".*?">/i, `<meta property="og:url" content="${prodUrl}">`);
    html = html.replace(/<meta name="twitter:title" content=".*?">/i, `<meta name="twitter:title" content="${pageTitle}">`);
    html = html.replace(/<meta name="twitter:description" content=".*?">/i, `<meta name="twitter:description" content="${pageDesc}">`);
    html = html.replace(/<meta name="twitter:image" content=".*?">/i, `<meta name="twitter:image" content="${imgUrl}">`);

    res.send(html);
  } catch (err) {
    res.sendFile(path.join(__dirname, 'index.html'));
  }
});

// Serve static assets and uploads
app.use('/uploads', express.static(uploadDir));
app.use(express.static(__dirname));

// ----------------------------------------------------
// AUTH UTILITIES
// ----------------------------------------------------
function hashPassword(password) {
  return bcrypt.hashSync(password, 10);
}

function verifyPassword(password, hash) {
  if (!password || !hash) return false;
  return bcrypt.compareSync(password, hash);
}

function generateToken(user) {
  return jwt.sign(
    { 
      id: user.id, 
      username: user.username || null,
      email: user.email || null, 
      phone: user.phone || '',
      role: user.role || 'customer', 
      name: user.name || user.display_name || 'Customer' 
    },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

function getAuthCookieOptions(req) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    maxAge: 30 * 24 * 3600 * 1000,
    sameSite: isHttps ? 'none' : 'lax',
    secure: isHttps
  };
}

function getUserFromRequest(req) {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : (authHeader || '');
  const token = bearerToken || req.cookies[COOKIE_NAME];
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (_) {
    return null;
  }
}

function requireAuth(req, res, next) {
  const user = getUserFromRequest(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  req.user = user;
  next();
}

function requireAdminAuth(req, res, next) {
  const user = getUserFromRequest(req);
  if (!user || user.role !== 'admin') {
    return res.status(401).json({ error: 'Unauthorized: Admin privileges required.' });
  }
  req.user = user;
  next();
}

// ----------------------------------------------------
// FIRESTORE QUERY HELPERS
// ----------------------------------------------------
function normalizePhone(raw) {
  let digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length >= 11) digits = digits.replace(/^0+/, '');
  if (digits.length === 10) digits = '91' + digits;
  return digits;
}

async function findUserByIdentifier(identifier) {
  const trimmed = String(identifier || '').trim();
  if (!trimmed) return null;
  const cleanInput = trimmed.toLowerCase();
  const cleanPhone = normalizePhone(trimmed);
  const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : '';

  const usersRef = db.collection(COLLECTIONS.USERS);

  const byUsername = await usersRef.where('username_lower', '==', cleanInput).limit(1).get();
  if (!byUsername.empty) return serializeDoc(byUsername.docs[0]);

  const byEmail = await usersRef.where('email_lower', '==', cleanInput).limit(1).get();
  if (!byEmail.empty) return serializeDoc(byEmail.docs[0]);

  if (cleanPhone) {
    const byPhone = await usersRef.where('phone', '==', cleanPhone).limit(1).get();
    if (!byPhone.empty) return serializeDoc(byPhone.docs[0]);
  }

  if (last10) {
    const byLast10 = await usersRef.where('phone_last10', '==', last10).limit(1).get();
    if (!byLast10.empty) return serializeDoc(byLast10.docs[0]);
  }

  // Fallback scan for legacy docs without email_lower/username_lower/phone_last10
  const allSnap = await usersRef.get();
  for (const docSnap of allSnap.docs) {
    const u = serializeDoc(docSnap);
    if (u.username && String(u.username).trim().toLowerCase() === cleanInput) return u;
    if (u.email && String(u.email).trim().toLowerCase() === cleanInput) return u;
    const uPhone = normalizePhone(u.phone);
    if (cleanPhone && uPhone === cleanPhone) return u;
    if (last10 && uPhone.endsWith(last10)) return u;
  }
  return null;
}

async function findExistingUser(cleanPhone, cleanEmail) {
  const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : '';
  const usersRef = db.collection(COLLECTIONS.USERS);

  if (cleanPhone) {
    const byPhone = await usersRef.where('phone', '==', cleanPhone).limit(1).get();
    if (!byPhone.empty) return serializeDoc(byPhone.docs[0]);
  }
  if (last10) {
    const byLast10 = await usersRef.where('phone_last10', '==', last10).limit(1).get();
    if (!byLast10.empty) return serializeDoc(byLast10.docs[0]);
  }
  if (cleanEmail) {
    const byEmail = await usersRef.where('email_lower', '==', cleanEmail).limit(1).get();
    if (!byEmail.empty) return serializeDoc(byEmail.docs[0]);
  }
  return null;
}

function formatUserResponse(user) {
  return {
    id: user.id,
    uid: user.id,
    name: user.name || user.display_name,
    displayName: user.name || user.display_name,
    username: user.username || null,
    email: user.email || null,
    phone: user.phone || '',
    role: user.role || 'customer',
    address: user.address || '',
    city: user.city || '',
    state: user.state || '',
    pincode: user.pincode || ''
  };
}

// ----------------------------------------------------
// REST APIS: 1. STORE SETTINGS (DYNAMIC BRANDING)
// ----------------------------------------------------
app.get('/api/settings', async (req, res) => {
  try {
    const snap = await db.collection(COLLECTIONS.SETTINGS).doc('1').get();
    if (!snap.exists) {
      return res.json({
        id: 1,
        brandName: 'SnackzTin',
        brand_name: 'SnackzTin',
        tagline: 'Artisanal Chocolates & Luxury Confections',
        logoUrl: '/uploads/choco-1795357882540-491298133.png',
        logo_url: '/uploads/choco-1795357882540-491298133.png',
        whatsappNumber: process.env.WHATSAPP_NUMBER || '918078864233',
        whatsapp_number: process.env.WHATSAPP_NUMBER || '918078864233',
        contactEmail: 'orders@snackztin.com',
        contactPhone: '+91 80788 64233',
        currencySymbol: '₹',
        announcementText: '🍫 Free Insulated Cold-Box Delivery on orders above ₹799 | 100% Pure Cocoa Butter',
        announcement_text: '🍫 Free Insulated Cold-Box Delivery on orders above ₹799 | 100% Pure Cocoa Butter',
        announcementEnabled: true,
        announcement_enabled: true,
        heroBackgroundUrl: '/assets/hero-chocolates-bg.jpg',
        hero_background_url: '/assets/hero-chocolates-bg.jpg',
        heroBackgroundEnabled: true,
        hero_background_enabled: true,
        minFreeShipping: 799,
        min_free_shipping: 799,
        freeDeliveryThreshold: 799,
        deliveryCharge: 60,
        delivery_charge: 60,
        deliveryFee: 60,
        freeDeliveryForAll: false,
        free_delivery_for_all: false,
        upiId: '',
        upi_id: '',
        whatsappChannelUrl: '',
        whatsapp_channel_url: '',
        whatsappChannelJid: '',
        whatsapp_channel_jid: ''
      });
    }

    const row = serializeDoc(snap);
    const minFree = row.min_free_shipping !== undefined ? Number(row.min_free_shipping) : 799;
    const delivFee = row.delivery_charge !== undefined ? Number(row.delivery_charge) : 60;
    const annEnabled = row.announcement_enabled !== false;
    const heroBgEnabled = row.hero_background_enabled !== false;
    const heroBgUrl = row.hero_background_url !== undefined ? row.hero_background_url : '/assets/hero-chocolates-bg.jpg';

    res.json({
      id: 1,
      brandName: row.brand_name || 'SnackzTin',
      brand_name: row.brand_name || 'SnackzTin',
      tagline: row.tagline || '',
      logoUrl: row.logo_url || '/uploads/choco-1795357882540-491298133.png',
      logo_url: row.logo_url || '/uploads/choco-1795357882540-491298133.png',
      whatsappNumber: row.whatsapp_number || process.env.WHATSAPP_NUMBER || '918078864233',
      whatsapp_number: row.whatsapp_number || process.env.WHATSAPP_NUMBER || '918078864233',
      contactEmail: row.contact_email || 'orders@snackztin.com',
      contact_email: row.contact_email || 'orders@snackztin.com',
      contactPhone: row.contact_phone || '+91 80788 64233',
      contact_phone: row.contact_phone || '+91 80788 64233',
      currencySymbol: row.currency_symbol || '₹',
      currency_symbol: row.currency_symbol || '₹',
      announcementText: row.announcement_text || '🍫 Free Insulated Cold-Box Delivery on orders above ₹799 | 100% Pure Cocoa Butter',
      announcement_text: row.announcement_text || '🍫 Free Insulated Cold-Box Delivery on orders above ₹799 | 100% Pure Cocoa Butter',
      announcementEnabled: annEnabled,
      announcement_enabled: annEnabled,
      heroBackgroundUrl: heroBgUrl,
      hero_background_url: heroBgUrl,
      heroBackgroundEnabled: heroBgEnabled,
      hero_background_enabled: heroBgEnabled,
      minFreeShipping: minFree,
      min_free_shipping: minFree,
      freeDeliveryThreshold: minFree,
      deliveryCharge: delivFee,
      delivery_charge: delivFee,
      deliveryFee: delivFee,
      freeDeliveryForAll: Boolean(row.free_delivery_for_all),
      free_delivery_for_all: Boolean(row.free_delivery_for_all),
      upiId: row.upi_id || '',
      upi_id: row.upi_id || '',
      whatsappChannelUrl: row.whatsapp_channel_url || '',
      whatsapp_channel_url: row.whatsapp_channel_url || '',
      whatsappChannelJid: row.whatsapp_channel_jid || '',
      whatsapp_channel_jid: row.whatsapp_channel_jid || '',
      googleDriveScriptUrl: row.google_drive_script_url || 'https://script.google.com/macros/s/AKfycbyZjoVjWL7fyROZ-q8aL1nv7UKcHj5NXYPd7TQ41_vkqXmU6tc9ZQlZA3Nt1L5HXYjK/exec',
      google_drive_script_url: row.google_drive_script_url || 'https://script.google.com/macros/s/AKfycbyZjoVjWL7fyROZ-q8aL1nv7UKcHj5NXYPd7TQ41_vkqXmU6tc9ZQlZA3Nt1L5HXYjK/exec',
      updatedAt: row.updated_at
    });
  } catch (err) {
    console.error('Error fetching settings:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/settings', requireAdminAuth, async (req, res) => {
  try {
    const existingSnap = await db.collection(COLLECTIONS.SETTINGS).doc('1').get();
    const cur = existingSnap.exists ? (existingSnap.data() || {}) : {};

    const brandName = req.body.brandName ?? req.body.brand_name ?? cur.brand_name ?? 'SnackzTin';
    const tagline = req.body.tagline ?? cur.tagline ?? '';
    const logoUrl = req.body.logoUrl ?? req.body.logo_url ?? cur.logo_url ?? '';
    const rawPhone = req.body.whatsappNumber ?? req.body.whatsapp_number ?? cur.whatsapp_number ?? '';
    const cleanedPhone = normalizePhone(rawPhone);
    const contactEmail = req.body.contactEmail ?? req.body.contact_email ?? cur.contact_email ?? '';
    const contactPhone = req.body.contactPhone ?? req.body.contact_phone ?? cur.contact_phone ?? '';
    const announcementText = req.body.announcementText ?? req.body.announcement_text ?? cur.announcement_text ?? '';
    const announcementEnabled = req.body.announcementEnabled !== undefined
      ? Boolean(req.body.announcementEnabled)
      : (req.body.announcement_enabled !== undefined ? Boolean(req.body.announcement_enabled) : (cur.announcement_enabled !== false));

    const heroBackgroundUrl = req.body.heroBackgroundUrl ?? req.body.hero_background_url ?? cur.hero_background_url ?? '/assets/hero-chocolates-bg.jpg';
    const heroBackgroundEnabled = req.body.heroBackgroundEnabled !== undefined
      ? Boolean(req.body.heroBackgroundEnabled)
      : (req.body.hero_background_enabled !== undefined ? Boolean(req.body.hero_background_enabled) : (cur.hero_background_enabled !== false));

    const rawMinFree = req.body.minFreeShipping ?? req.body.min_free_shipping ?? req.body.freeDeliveryThreshold ?? cur.min_free_shipping ?? 799;
    const rawDelivery = req.body.deliveryCharge ?? req.body.delivery_charge ?? req.body.deliveryFee ?? cur.delivery_charge ?? 60;
    const minFreeShipping = Number(rawMinFree);
    const deliveryCharge = Number(rawDelivery);
    const freeDeliveryForAll = req.body.freeDeliveryForAll !== undefined
      ? Boolean(req.body.freeDeliveryForAll)
      : (req.body.free_delivery_for_all !== undefined ? Boolean(req.body.free_delivery_for_all) : Boolean(cur.free_delivery_for_all));

    const upiId = String(req.body.upiId ?? req.body.upi_id ?? cur.upi_id ?? '').trim();
    const whatsappChannelUrl = String(req.body.whatsappChannelUrl ?? req.body.whatsapp_channel_url ?? cur.whatsapp_channel_url ?? '').trim();
    const whatsappChannelJid = String(req.body.whatsappChannelJid ?? req.body.whatsapp_channel_jid ?? cur.whatsapp_channel_jid ?? '').trim();
    const googleDriveScriptUrl = String(
      req.body.googleDriveScriptUrl ?? req.body.google_drive_script_url ?? cur.google_drive_script_url ?? 'https://script.google.com/macros/s/AKfycbyZjoVjWL7fyROZ-q8aL1nv7UKcHj5NXYPd7TQ41_vkqXmU6tc9ZQlZA3Nt1L5HXYjK/exec'
    ).trim();
    const now = new Date().toISOString();

    const payload = {
      id: 1,
      brand_name: brandName,
      tagline,
      logo_url: logoUrl,
      whatsapp_number: cleanedPhone,
      contact_email: contactEmail,
      contact_phone: contactPhone,
      currency_symbol: '₹',
      announcement_text: announcementText,
      announcement_enabled: announcementEnabled,
      hero_background_url: heroBackgroundUrl,
      hero_background_enabled: heroBackgroundEnabled,
      min_free_shipping: isNaN(minFreeShipping) ? 799 : minFreeShipping,
      delivery_charge: isNaN(deliveryCharge) ? 60 : deliveryCharge,
      free_delivery_for_all: freeDeliveryForAll,
      upi_id: upiId,
      whatsapp_channel_url: whatsappChannelUrl,
      whatsapp_channel_jid: whatsappChannelJid,
      google_drive_script_url: googleDriveScriptUrl,
      updated_at: now
    };

    await db.collection(COLLECTIONS.SETTINGS).doc('1').set(payload, { merge: true });

    res.json({
      success: true,
      message: 'Store settings updated successfully',
      settings: payload
    });
  } catch (err) {
    console.error('Error updating settings:', err);
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// REST APIS: 2. AUTHENTICATION (FIRESTORE DRIVEN)
// ----------------------------------------------------
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, phone, email, password, address, city, state, pincode } = req.body;
    if (!name || !phone || !password) {
      return res.status(400).json({ error: 'Name, phone number, and password are required.' });
    }

    const cleanName = (name || '').trim();
    const cleanPhone = normalizePhone(phone);
    const cleanEmail = (email || '').trim().toLowerCase();

    if (cleanPhone.length < 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    const existing = await findExistingUser(cleanPhone, cleanEmail);
    if (existing) {
      return res.status(409).json({ error: 'An account with this mobile number or email already exists. Please sign in.' });
    }

    const userId = 'usr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const pwdHash = hashPassword(password);
    const now = new Date().toISOString();

    const userDoc = {
      id: userId,
      name: cleanName,
      display_name: cleanName,
      phone: cleanPhone,
      phone_last10: cleanPhone.slice(-10),
      email: cleanEmail || null,
      email_lower: cleanEmail || null,
      password_hash: pwdHash,
      role: 'customer',
      address: (address || '').trim(),
      city: (city || '').trim(),
      state: (state || '').trim(),
      pincode: (pincode || '').trim(),
      created_at: now,
      updated_at: now
    };

    await db.collection(COLLECTIONS.USERS).doc(userId).set(userDoc);

    const token = generateToken(userDoc);
    res.cookie(COOKIE_NAME, token, getAuthCookieOptions(req));

    res.status(201).json({
      success: true,
      token,
      user: formatUserResponse(userDoc)
    });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, email, phoneOrEmail, password } = req.body;
    const identifier = (username || email || phoneOrEmail || '').trim();

    if (!identifier || !password) {
      return res.status(400).json({ error: 'Username, email, or mobile number and password are required.' });
    }

    const user = await findUserByIdentifier(identifier);
    if (!user) {
      return res.status(401).json({ error: 'Invalid mobile/email or password.' });
    }
    if (user.active === false) {
      return res.status(403).json({ error: 'Your account has been deactivated. Contact the administrator.' });
    }

    const valid = verifyPassword(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid mobile/email or password.' });
    }

    const token = generateToken(user);
    res.cookie(COOKIE_NAME, token, getAuthCookieOptions(req));

    res.json({
      success: true,
      token,
      user: formatUserResponse(user)
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', async (req, res) => {
  const userPayload = getUserFromRequest(req);
  if (!userPayload) return res.status(401).json({ authenticated: false, user: null });

  try {
    const snap = await db.collection(COLLECTIONS.USERS).doc(userPayload.id).get();
    if (!snap.exists) {
      return res.status(401).json({ authenticated: false, user: null });
    }

    const u = serializeDoc(snap);
    res.json({
      authenticated: true,
      user: formatUserResponse(u)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie(COOKIE_NAME, getAuthCookieOptions(req));
  res.json({ success: true, message: 'Logged out successfully' });
});

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email, phoneOrEmail } = req.body;
    const identifier = (email || phoneOrEmail || '').trim();
    if (!identifier) return res.status(400).json({ error: 'Email or mobile number is required.' });

    const user = await findUserByIdentifier(identifier);
    if (!user) {
      return res.status(404).json({ error: 'No account found matching this mobile number or email.' });
    }

    const resetToken = crypto.randomBytes(16).toString('hex');
    const expiry = new Date(Date.now() + 3600 * 1000).toISOString();
    await db.collection(COLLECTIONS.USERS).doc(user.id).update({
      reset_token: resetToken,
      reset_token_expiry: expiry,
      updated_at: new Date().toISOString()
    });

    res.json({
      success: true,
      message: 'Reset code generated successfully.',
      resetToken
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { email, phoneOrEmail, newPassword } = req.body;
    const identifier = (email || phoneOrEmail || '').trim();

    if (!identifier || !newPassword) {
      return res.status(400).json({ error: 'Identifier and new password are required.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    const user = await findUserByIdentifier(identifier);
    if (!user) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const pwdHash = hashPassword(newPassword);
    await db.collection(COLLECTIONS.USERS).doc(user.id).update({
      password_hash: pwdHash,
      reset_token: null,
      reset_token_expiry: null,
      updated_at: new Date().toISOString()
    });

    res.json({ success: true, message: 'Password has been updated successfully. You can now sign in.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// REST APIS: 3. CATEGORIES
// ----------------------------------------------------
app.get('/api/categories', async (req, res) => {
  try {
    const snap = await db.collection(COLLECTIONS.CATEGORIES).get();
    const rows = snap.docs
      .map(serializeDoc)
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/categories', requireAdminAuth, async (req, res) => {
  try {
    const { name, icon, subcategories } = req.body;
    if (!name) return res.status(400).json({ error: 'Category name is required' });
    const id = 'cat_' + Date.now();
    const now = new Date().toISOString();
    const docData = {
      id,
      name: name.trim(),
      icon: icon || '🍫',
      subcategories: Array.isArray(subcategories) ? subcategories : [],
      created_at: now,
      updated_at: now
    };
    await db.collection(COLLECTIONS.CATEGORIES).doc(id).set(docData);
    res.status(201).json(docData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/categories/:id', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.CATEGORIES).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Category not found' });
    const { name, icon, subcategories } = req.body;
    const updates = { updated_at: new Date().toISOString() };
    if (name !== undefined) updates.name = String(name).trim();
    if (icon !== undefined) updates.icon = icon;
    if (subcategories !== undefined) updates.subcategories = Array.isArray(subcategories) ? subcategories : [];
    await docRef.update(updates);
    res.json(serializeDoc(await docRef.get()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/categories/:id', requireAdminAuth, async (req, res) => {
  try {
    await db.collection(COLLECTIONS.CATEGORIES).doc(req.params.id).delete();
    res.json({ success: true, message: 'Category deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// REST APIS: 4. PRODUCTS (CRUD & RESTOCK)
// ----------------------------------------------------
app.get('/api/products', async (req, res) => {
  try {
    const { category, search, featured, sort, includeUnpublished } = req.query;
    const snap = await db.collection(COLLECTIONS.PRODUCTS).get();
    let rows = snap.docs.map(serializeDoc);

    if (includeUnpublished !== '1' && includeUnpublished !== 'true') {
      rows = rows.filter(p => p.is_published !== false);
    }

    if (category && category !== 'All') {
      rows = rows.filter(p => p.category === category);
    }

    if (featured === 'true') {
      rows = rows.filter(p => Boolean(p.featured));
    }

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      rows = rows.filter(p =>
        String(p.title || '').toLowerCase().includes(q) ||
        String(p.description || '').toLowerCase().includes(q) ||
        String(p.category || '').toLowerCase().includes(q) ||
        String(p.sub_category || '').toLowerCase().includes(q) ||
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
        const ao = Number(a.display_order || 0);
        const bo = Number(b.display_order || 0);
        if (ao > 0 && bo > 0 && ao !== bo) return ao - bo;
        if (ao > 0 && bo <= 0) return -1;
        if (bo > 0 && ao <= 0) return 1;
        const fDiff = Number(Boolean(b.featured)) - Number(Boolean(a.featured));
        if (fDiff !== 0) return fDiff;
        return String(b.created_at || '').localeCompare(String(a.created_at || ''));
      });
    }

    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const snap = await db.collection(COLLECTIONS.PRODUCTS).doc(req.params.id).get();
    if (!snap.exists) return res.status(404).json({ error: 'Product not found' });
    res.json(serializeDoc(snap));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/products', requireAdminAuth, async (req, res) => {
  try {
    const {
      title, category, subCategory, cocoaPercentage,
      mrp, price, wholesalePrice, featured, bestSeller, newArrival,
      isPublished, supplier, displayOrder,
      dietary, shelfLife, ingredients, description, storageInstructions,
      images, variants
    } = req.body;

    if (!title || !price || !category) {
      return res.status(400).json({ error: 'Title, category, and price are required' });
    }

    const id = 'choco_' + Date.now();
    const now = new Date().toISOString();
    const productData = {
      id,
      title,
      category,
      sub_category: subCategory || '',
      cocoa_percentage: cocoaPercentage || '70% Cocoa',
      mrp: Number(mrp || price),
      price: Number(price),
      wholesale_price: Number(wholesalePrice || 0),
      rating: 4.9,
      review_count: 24,
      featured: Boolean(featured),
      best_seller: Boolean(bestSeller),
      new_arrival: Boolean(newArrival),
      is_published: isPublished !== false,
      supplier: supplier || '',
      display_order: Number(displayOrder || 0),
      dietary: dietary || '100% Vegetarian (Eggless)',
      shelf_life: shelfLife || '6 Months',
      ingredients: ingredients || '',
      description: description || '',
      storage_instructions: storageInstructions || 'Store in a cool, dry place between 15°C - 20°C',
      images: Array.isArray(images) ? images : [],
      variants: variants && typeof variants === 'object' ? variants : { '100g': 20, '250g': 15 },
      created_at: now,
      updated_at: now
    };

    await db.collection(COLLECTIONS.PRODUCTS).doc(id).set(productData);
    res.status(201).json(productData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/products/:id', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.PRODUCTS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Product not found' });

    const {
      title, category, subCategory, cocoaPercentage,
      mrp, price, wholesalePrice, featured, bestSeller, newArrival,
      isPublished, supplier, displayOrder,
      dietary, shelfLife, ingredients, description, storageInstructions,
      images, variants
    } = req.body;

    const updates = { updated_at: new Date().toISOString() };
    if (title !== undefined) updates.title = title;
    if (category !== undefined) updates.category = category;
    if (subCategory !== undefined) updates.sub_category = subCategory;
    if (cocoaPercentage !== undefined) updates.cocoa_percentage = cocoaPercentage;
    if (mrp !== undefined) updates.mrp = Number(mrp);
    if (price !== undefined) updates.price = Number(price);
    if (wholesalePrice !== undefined) updates.wholesale_price = Number(wholesalePrice);
    if (featured !== undefined) updates.featured = Boolean(featured);
    if (bestSeller !== undefined) updates.best_seller = Boolean(bestSeller);
    if (newArrival !== undefined) updates.new_arrival = Boolean(newArrival);
    if (isPublished !== undefined) updates.is_published = Boolean(isPublished);
    if (supplier !== undefined) updates.supplier = supplier;
    if (displayOrder !== undefined) updates.display_order = Number(displayOrder);
    if (dietary !== undefined) updates.dietary = dietary;
    if (shelfLife !== undefined) updates.shelf_life = shelfLife;
    if (ingredients !== undefined) updates.ingredients = ingredients;
    if (description !== undefined) updates.description = description;
    if (storageInstructions !== undefined) updates.storage_instructions = storageInstructions;
    if (images !== undefined) updates.images = Array.isArray(images) ? images : [];
    if (variants !== undefined) updates.variants = variants;

    await docRef.update(updates);
    const updatedSnap = await docRef.get();
    res.json(serializeDoc(updatedSnap));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/products/:id/variants-stock', requireAdminAuth, async (req, res) => {
  try {
    const { variants } = req.body;
    if (!variants || typeof variants !== 'object') return res.status(400).json({ error: 'Variants object required' });
    const docRef = db.collection(COLLECTIONS.PRODUCTS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Product not found' });
    const cleaned = {};
    for (const [k, v] of Object.entries(variants)) {
      cleaned[k] = Math.max(0, Number(v) || 0);
    }
    await docRef.update({ variants: cleaned, updated_at: new Date().toISOString() });
    res.json(serializeDoc(await docRef.get()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/products/:id/publish', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.PRODUCTS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Product not found' });
    const isPublished = req.body.isPublished !== undefined ? Boolean(req.body.isPublished) : !(snap.data().is_published !== false);
    await docRef.update({ is_published: isPublished, updated_at: new Date().toISOString() });
    res.json(serializeDoc(await docRef.get()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/products/:id/wholesale', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.PRODUCTS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Product not found' });
    const updates = { updated_at: new Date().toISOString() };
    if (req.body.wholesalePrice !== undefined) updates.wholesale_price = Math.max(0, Number(req.body.wholesalePrice) || 0);
    if (req.body.supplier !== undefined) updates.supplier = String(req.body.supplier || '').trim();
    await docRef.update(updates);
    res.json(serializeDoc(await docRef.get()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/products/reorder/batch', requireAdminAuth, async (req, res) => {
  try {
    const orderIds = Array.isArray(req.body.order) ? req.body.order : [];
    const now = new Date().toISOString();
    let idx = 1;
    for (const id of orderIds) {
      await db.collection(COLLECTIONS.PRODUCTS).doc(String(id)).update({
        display_order: idx++,
        updated_at: now
      }).catch(() => {});
    }
    res.json({ success: true, count: orderIds.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/products/:id', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.PRODUCTS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Product not found' });
    await docRef.delete();
    res.json({ success: true, message: 'Product deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/products/:id/stock', requireAdminAuth, async (req, res) => {
  try {
    const { variantKey, newStock } = req.body;
    const docRef = db.collection(COLLECTIONS.PRODUCTS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Product not found' });

    const currentVariants = { ...(snap.data().variants || {}) };
    currentVariants[variantKey] = Number(newStock) || 0;

    await docRef.update({
      variants: currentVariants,
      updated_at: new Date().toISOString()
    });

    const updatedSnap = await docRef.get();
    res.json(serializeDoc(updatedSnap));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// REST APIS: 5. ORDERS & CHECKOUT (WITH USER ACCOUNT & WHATSAPP DISPATCH)
// ----------------------------------------------------
app.post('/api/orders', async (req, res) => {
  try {
    const { customer, items, subtotal, discount, deliveryCharge, totalAmount, couponCode, giftMessage } = req.body;

    if (!customer || !customer.name || !customer.phone) {
      return res.status(400).json({ error: 'Customer name and phone number are required' });
    }
    if (!items || !items.length) {
      return res.status(400).json({ error: 'Cart cannot be empty' });
    }

    const isGuest = Boolean(req.body.isGuest);
    const authUser = getUserFromRequest(req);
    let finalUserUid = isGuest ? null : (authUser ? authUser.id : (req.body.userUid || null));

    // If customer is signed in (and not ordering as guest), link order and update saved address
    if (!isGuest && finalUserUid && (customer.address || customer.city || customer.pincode)) {
      try {
        const userRef = db.collection(COLLECTIONS.USERS).doc(finalUserUid);
        const userSnap = await userRef.get();
        if (userSnap.exists) {
          const addressUpdates = { updated_at: new Date().toISOString() };
          if (customer.address) addressUpdates.address = customer.address;
          if (customer.city) addressUpdates.city = customer.city;
          if (customer.state) addressUpdates.state = customer.state;
          if (customer.pincode) addressUpdates.pincode = customer.pincode;
          await userRef.update(addressUpdates);
        }
      } catch (_) {}
    } else if (!isGuest && !finalUserUid && customer.phone) {
      try {
        const cleanP = normalizePhone(customer.phone);
        if (cleanP.length >= 10) {
          const matchedUser = await findUserByIdentifier(cleanP);
          if (matchedUser) {
            finalUserUid = matchedUser.id;
          }
        }
      } catch (_) {}
    }

    const normalizedItems = items.map(it => ({
      ...it,
      id: it.id || it.productId || it.product_id || null,
      quantity: Math.max(1, Number(it.quantity) || 1),
      price: Number(it.price) || 0
    }));

    const orderId = 'ord_' + Date.now();
    const orderNumber = 'CHOC-' + Math.floor(100000 + Math.random() * 900000);
    const now = new Date().toISOString();

    const createdOrder = {
      id: orderId,
      order_number: orderNumber,
      customer,
      items: normalizedItems,
      subtotal: Number(subtotal) || 0,
      discount: Number(discount) || 0,
      delivery_charge: Number(deliveryCharge) || 0,
      total_amount: Number(totalAmount),
      paid_amount: Number(req.body.paidAmount) || 0,
      partial_payments: [],
      coupon_code: couponCode || '',
      gift_message: giftMessage || '',
      payment_method: req.body.paymentMethod || 'WhatsApp Order',
      payment_status: req.body.paymentStatus || 'Pending',
      order_status: req.body.orderStatus || 'Pending',
      is_guest: isGuest || !finalUserUid,
      courier_name: '',
      tracking_number: '',
      remarks: req.body.remarks || '',
      user_uid: finalUserUid,
      created_at: now,
      updated_at: now
    };

    await db.collection(COLLECTIONS.ORDERS).doc(orderId).set(createdOrder);

    // Deduct stock for ordered variants
    for (const item of items) {
      if (item.id && item.variant) {
        try {
          const prodRef = db.collection(COLLECTIONS.PRODUCTS).doc(item.id);
          const prodSnap = await prodRef.get();
          if (prodSnap.exists) {
            const vars = { ...(prodSnap.data().variants || {}) };
            if (vars[item.variant] !== undefined) {
              vars[item.variant] = Math.max(0, Number(vars[item.variant]) - (item.quantity || 1));
              await prodRef.update({ variants: vars, updated_at: new Date().toISOString() });
            }
          }
        } catch (stockErr) {
          console.warn('Stock update non-fatal error:', stockErr.message);
        }
      }
    }

    // Trigger Automated WhatsApp Notification (if connected)
    whatsappService.notifyOrderPlaced(createdOrder).catch(err => {
      console.warn('[WhatsApp] Automated notification background err:', err.message);
    });

    res.status(201).json({
      success: true,
      message: 'Order created successfully',
      order: createdOrder
    });
  } catch (err) {
    console.error('Error creating order:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders', requireAuth, async (req, res) => {
  try {
    const { status, search, my } = req.query;
    const snap = await db.collection(COLLECTIONS.ORDERS).get();
    let rows = snap.docs.map(serializeDoc);

    // Role-based scoping:
    // Administrators can view all orders; customers can ONLY view their own orders!
    if (req.user.role !== 'admin' || my === 'true') {
      const cleanP = normalizePhone(req.user.phone);
      const last10 = cleanP.length >= 6 ? cleanP.slice(-10) : '';
      rows = rows.filter(o => {
        if (o.user_uid === req.user.id) return true;
        if (last10 && normalizePhone(o.customer?.phone).includes(last10)) return true;
        return false;
      });
    }

    if (status && status !== 'All') {
      rows = rows.filter(o => o.order_status === status);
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
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders/:identifier', async (req, res) => {
  try {
    const id = req.params.identifier;
    const byId = await db.collection(COLLECTIONS.ORDERS).doc(id).get();
    if (byId.exists) return res.json(serializeDoc(byId));

    const byNumber = await db.collection(COLLECTIONS.ORDERS)
      .where('order_number', '==', id)
      .limit(1)
      .get();

    if (byNumber.empty) return res.status(404).json({ error: 'Order not found' });
    res.json(serializeDoc(byNumber.docs[0]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/orders/:id/status', requireAdminAuth, async (req, res) => {
  try {
    const { status, note, courierName, trackingNumber, silent } = req.body;
    if (!status) return res.status(400).json({ error: 'Status is required' });

    const docRef = db.collection(COLLECTIONS.ORDERS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });

    const prevOrder = serializeDoc(snap);
    const prevStatus = String(prevOrder.order_status || 'Pending');
    const now = new Date().toISOString();

    const updates = { order_status: status, updated_at: now };
    if (courierName !== undefined) updates.courier_name = courierName;
    if (trackingNumber !== undefined) updates.tracking_number = trackingNumber;
    if (note !== undefined && note !== '') updates.remarks = note;

    // Auto-restock on Cancellation (or re-deduct when restoring from Cancelled)
    const items = Array.isArray(prevOrder.items) ? prevOrder.items : [];
    const wasCancelled = prevStatus.toLowerCase() === 'cancelled';
    const isNowCancelled = String(status).toLowerCase() === 'cancelled';
    if (!wasCancelled && isNowCancelled) {
      for (const item of items) {
        if (item.id && item.variant) {
          try {
            const prodRef = db.collection(COLLECTIONS.PRODUCTS).doc(item.id);
            const pSnap = await prodRef.get();
            if (pSnap.exists) {
              const vars = { ...(pSnap.data().variants || {}) };
              if (vars[item.variant] !== undefined) {
                vars[item.variant] = Math.max(0, Number(vars[item.variant]) + (Number(item.quantity) || 1));
                await prodRef.update({ variants: vars, updated_at: now });
              }
            }
          } catch (_) {}
        }
      }
    } else if (wasCancelled && !isNowCancelled) {
      for (const item of items) {
        if (item.id && item.variant) {
          try {
            const prodRef = db.collection(COLLECTIONS.PRODUCTS).doc(item.id);
            const pSnap = await prodRef.get();
            if (pSnap.exists) {
              const vars = { ...(pSnap.data().variants || {}) };
              if (vars[item.variant] !== undefined) {
                vars[item.variant] = Math.max(0, Number(vars[item.variant]) - (Number(item.quantity) || 1));
                await prodRef.update({ variants: vars, updated_at: now });
              }
            }
          } catch (_) {}
        }
      }
    }

    await docRef.update(updates);
    const updatedSnap = await docRef.get();
    const order = serializeDoc(updatedSnap);

    if (!silent) {
      whatsappService.notifyOrderStatus(order, status, note || '').catch(err => {
        console.warn('[WhatsApp] Status notification background err:', err.message);
      });
    }

    res.json({
      success: true,
      message: `Order status updated to ${status}`,
      order
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/orders/:id/payment', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.ORDERS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });

    const cur = serializeDoc(snap);
    const total = Number(cur.total_amount) || 0;
    let { paymentStatus, paymentMethod, paidAmount, addPaymentAmount, paymentNote } = req.body;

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
        recordedBy: req.user?.email || 'admin'
      });
      if (!paymentStatus) {
        paymentStatus = nextPaid >= total ? 'Paid' : 'Partial';
      }
    } else if (paidAmount !== undefined) {
      nextPaid = Math.max(0, Math.min(total, Number(paidAmount) || 0));
    } else if (String(paymentStatus || '').toLowerCase() === 'paid') {
      nextPaid = total;
    } else if (String(paymentStatus || '').toLowerCase() === 'pending') {
      nextPaid = 0;
    }

    const updates = {
      paid_amount: nextPaid,
      partial_payments: partials,
      updated_at: new Date().toISOString()
    };
    if (paymentStatus !== undefined) updates.payment_status = paymentStatus;
    if (paymentMethod !== undefined) updates.payment_method = paymentMethod;

    await docRef.update(updates);
    const updatedOrder = serializeDoc(await docRef.get());
    res.json({ success: true, order: updatedOrder });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/orders/:id', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.ORDERS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const cur = serializeDoc(snap);
    const {
      customer, items, deliveryCharge, discount, remarks,
      courierName, trackingNumber, createdAt, paymentMethod, paymentStatus
    } = req.body;

    const nextItems = Array.isArray(items) ? items : (cur.items || []);
    const nextSubtotal = nextItems.reduce((sum, it) => sum + ((Number(it.price) || 0) * (Number(it.quantity) || 1)), 0);
    const nextDelivery = deliveryCharge !== undefined ? Number(deliveryCharge) : Number(cur.delivery_charge || 0);
    const nextDiscount = discount !== undefined ? Number(discount) : Number(cur.discount || 0);
    const nextTotal = Math.max(0, +(nextSubtotal - nextDiscount + nextDelivery).toFixed(2));

    const updates = {
      customer: customer || cur.customer,
      items: nextItems,
      subtotal: nextSubtotal,
      delivery_charge: nextDelivery,
      discount: nextDiscount,
      total_amount: nextTotal,
      updated_at: new Date().toISOString()
    };
    if (remarks !== undefined) updates.remarks = remarks;
    if (courierName !== undefined) updates.courier_name = courierName;
    if (trackingNumber !== undefined) updates.tracking_number = trackingNumber;
    if (createdAt !== undefined) updates.created_at = createdAt;
    if (paymentMethod !== undefined) updates.payment_method = paymentMethod;
    if (paymentStatus !== undefined) updates.payment_status = paymentStatus;

    await docRef.update(updates);
    res.json({ success: true, order: serializeDoc(await docRef.get()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/orders/:id', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.ORDERS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const order = serializeDoc(snap);
    if (req.query.restock === '1' && String(order.order_status || '').toLowerCase() !== 'cancelled') {
      const now = new Date().toISOString();
      for (const item of (order.items || [])) {
        if (item.id && item.variant) {
          try {
            const pRef = db.collection(COLLECTIONS.PRODUCTS).doc(item.id);
            const pSnap = await pRef.get();
            if (pSnap.exists) {
              const vars = { ...(pSnap.data().variants || {}) };
              if (vars[item.variant] !== undefined) {
                vars[item.variant] = Math.max(0, Number(vars[item.variant]) + (Number(item.quantity) || 1));
                await pRef.update({ variants: vars, updated_at: now });
              }
            }
          } catch (_) {}
        }
      }
    }
    await docRef.delete();
    res.json({ success: true, message: 'Order deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/orders/:id/notify-whatsapp', async (req, res) => {
  try {
    const caller = getUserFromRequest(req);
    const isAdmin = Boolean(caller && caller.role === 'admin');
    const eventType = req.body.event || '';

    if (!isAdmin && eventType !== 'order_placed') {
      return res.status(401).json({ error: 'Unauthorized: Admin privileges required.' });
    }

    const docRef = db.collection(COLLECTIONS.ORDERS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const order = serializeDoc(snap);

    if (eventType === 'order_placed') {
      if (!isAdmin) {
        const createdMs = new Date(order.created_at || 0).getTime();
        if (!createdMs || (Date.now() - createdMs) > 5 * 60 * 1000) {
          return res.status(403).json({ error: 'Order notification window expired.' });
        }
        if (order.wa_placed_notified) {
          return res.json({ success: true, result: { skipped: true, reason: 'already_notified' } });
        }
        await docRef.update({ wa_placed_notified: true }).catch(() => {});
      }
      const result = await whatsappService.notifyOrderPlaced(order, { force: Boolean(isAdmin && req.body.force) });
      return res.json({ success: true, result });
    }

    const targetStatus = req.body.status || order.order_status || 'Pending';
    const note = req.body.note || '';
    const result = await whatsappService.notifyOrderStatus(order, targetStatus, note, { force: Boolean(req.body.force) });
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/orders/:id/send-payment-request', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.ORDERS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const order = serializeDoc(snap);
    const customAmount = req.body.amount !== undefined && req.body.amount !== '' ? Number(req.body.amount) : null;
    const result = await whatsappService.sendPaymentRequestNotification(order, { customAmount });
    if (!result.success) {
      return res.status(400).json({ error: result.error || 'Could not send payment request' });
    }
    res.json({
      success: true,
      message: result.connected ? 'UPI Payment Request + QR sent via WhatsApp' : 'WhatsApp offline: Payment Request + QR queued for delivery',
      ...result
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/pay/qr', async (req, res) => {
  try {
    const orderId = String(req.query.orderId || '').trim();
    const customAmount = req.query.amount ? Number(req.query.amount) : null;
    if (!orderId && !customAmount) return res.status(400).send('orderId or amount required');

    let order = { order_number: orderId || 'PAY', total_amount: customAmount || 0, payment_status: 'Pending', paid_amount: 0 };
    if (orderId) {
      const byId = await db.collection(COLLECTIONS.ORDERS).doc(orderId).get();
      if (byId.exists) {
        order = serializeDoc(byId);
      } else {
        const byNum = await db.collection(COLLECTIONS.ORDERS).where('order_number', '==', orderId).limit(1).get();
        if (!byNum.empty) order = serializeDoc(byNum.docs[0]);
      }
    }
    const details = await whatsappService.buildUpiPaymentDetails(order, null, customAmount);
    if (!details.qrBuffer) return res.status(400).send('Merchant UPI ID not configured');
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(details.qrBuffer);
  } catch (err) {
    res.status(500).send('QR error');
  }
});

app.get('/api/orders/:id/upi-qr', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.ORDERS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const order = serializeDoc(snap);
    const customAmount = req.query.amount ? Number(req.query.amount) : null;
    const details = await whatsappService.buildUpiPaymentDetails(order, null, customAmount);
    res.json({
      success: true,
      upiId: details.upiId,
      upiUrl: details.upiUrl,
      payPageUrl: details.payPageUrl,
      qrDataUrl: details.qrBase64 ? `data:image/png;base64,${details.qrBase64}` : '',
      totalAmount: details.totalAmount,
      paidAmount: details.paidAmount,
      remainingAmount: details.remainingAmount
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/orders/:id/send-receipt', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.ORDERS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Order not found' });
    const order = serializeDoc(snap);
    const result = await whatsappService.sendReceiptNotification(order);
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json({ success: true, message: 'Receipt queued/sent via WhatsApp' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// REST APIS: 6. WHATSAPP BAILEYS CLIENT MANAGEMENT
// ----------------------------------------------------
app.get('/api/whatsapp/status', requireAdminAuth, async (req, res) => {
  await whatsappService.isAutoNotifyEnabled().catch(() => {});
  res.json(whatsappService.getStatus());
});

app.post('/api/whatsapp/restart', requireAdminAuth, async (req, res) => {
  try {
    if (whatsappService.reconnectTimer) {
      clearTimeout(whatsappService.reconnectTimer);
      whatsappService.reconnectTimer = null;
    }
    whatsappService.isInitializing = false;
    whatsappService.currentQR = null;
    whatsappService.lastError = null;
    whatsappService.replacedRetries = 0;
    whatsappService.disconnectRetries = 0;
    await whatsappService.init();
    res.json({ success: true, message: 'WhatsApp client reinitialized' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/disconnect', requireAdminAuth, async (req, res) => {
  try {
    await whatsappService.disconnect();
    res.json({ success: true, message: 'WhatsApp logged out and session cleared' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/whatsapp/queue', requireAdminAuth, async (req, res) => {
  try {
    const queue = await whatsappService.getQueueStatus();
    res.json(queue);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/test', requireAdminAuth, async (req, res) => {
  try {
    const { phone, message } = req.body;
    if (!phone) return res.status(400).json({ error: 'Phone number is required' });
    const result = await whatsappService.enqueueMessage(
      phone,
      message || '🍫 Greetings from your store! This is a test WhatsApp message from your Admin Portal.',
      'test'
    );
    if (result.success) {
      if (result.connected) {
        res.json({ success: true, message: 'Test message queued and dispatched via WhatsApp' });
      } else {
        res.json({ success: true, message: 'WhatsApp is currently offline. Test message has been queued in database and will be delivered automatically upon reconnection.', queued: true });
      }
    } else {
      res.status(500).json({ success: false, error: result.error || 'Could not queue message' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/auto-notify', requireAdminAuth, async (req, res) => {
  const enabled = await whatsappService.setAutoNotify(req.body.enabled);
  res.json({ success: true, autoNotify: enabled });
});

app.post('/api/whatsapp/queue/retry', requireAdminAuth, async (req, res) => {
  try {
    const status = await whatsappService.retryQueue();
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/whatsapp/queue', requireAdminAuth, async (req, res) => {
  try {
    const result = await whatsappService.clearQueue();
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/channel/resolve', requireAdminAuth, async (req, res) => {
  try {
    const info = await whatsappService.resolveChannelByInvite(req.body.url);
    res.json({ success: true, info });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/whatsapp/channel/send', requireAdminAuth, async (req, res) => {
  try {
    const { jid, imageBase64, caption, deliveryMode, filename } = req.body;
    if (!jid) return res.status(400).json({ error: 'Channel JID is required' });
    await whatsappService.sendMediaToJid(jid, imageBase64, caption, deliveryMode, filename || 'channel-post.png');
    res.json({ success: true, message: 'Sent to WhatsApp Channel!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/whatsapp/groups', requireAdminAuth, async (req, res) => {
  try {
    const groups = await whatsappService.listParticipatingGroups();
    res.json({ success: true, groups });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/whatsapp/group/send', requireAdminAuth, async (req, res) => {
  try {
    const { jid, imageBase64, caption, deliveryMode, filename } = req.body;
    if (!jid) return res.status(400).json({ error: 'Group JID is required' });
    await whatsappService.sendMediaToJid(jid, imageBase64, caption, deliveryMode, filename || 'group-post.png');
    res.json({ success: true, message: 'Sent to WhatsApp Group!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// REST APIS: 7. IMAGE UPLOAD HANDLER (GOOGLE DRIVE + LOCAL FALLBACK)
// ----------------------------------------------------
app.post('/api/upload-drive', async (req, res) => {
  try {
    const { base64, filename, mimeType, scriptUrl } = req.body || {};
    const targetUrl = String(
      scriptUrl ||
      'https://script.google.com/macros/s/AKfycbyZjoVjWL7fyROZ-q8aL1nv7UKcHj5NXYPd7TQ41_vkqXmU6tc9ZQlZA3Nt1L5HXYjK/exec'
    ).trim();

    if (!base64) {
      return res.status(400).json({ error: 'base64 image payload is required' });
    }
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        base64,
        filename: filename || `photo_${Date.now()}.jpg`,
        mimeType: mimeType || 'image/jpeg'
      })
    });
    const text = await response.text();
    let json = {};
    try { json = JSON.parse(text); } catch (_) { json = { raw: text }; }
    if (!response.ok) {
      return res.status(response.status).json(json);
    }
    return res.json(json);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/drive-img/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id) return res.status(400).send('Invalid Drive file ID');
    const driveUrl = `https://lh3.googleusercontent.com/d/${id}`;
    const imgRes = await fetch(driveUrl);
    if (!imgRes.ok) {
      return res.redirect(`https://drive.google.com/uc?export=view&id=${id}`);
    }
    const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await imgRes.arrayBuffer());
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(buf);
  } catch (err) {
    res.status(500).send('Image proxy error');
  }
});

app.post('/api/upload', requireAdminAuth, upload.array('images', 5), (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files were uploaded' });
    }
    const urls = req.files.map(file => `/uploads/${file.filename}`);
    res.json({
      success: true,
      urls,
      url: urls[0] // convenient alias for single image
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// REST APIS: 8. ADMIN DASHBOARD STATS
// ----------------------------------------------------
app.get('/api/admin/stats', requireAdminAuth, async (req, res) => {
  try {
    const [ordersSnap, prodsSnap] = await Promise.all([
      db.collection(COLLECTIONS.ORDERS).get(),
      db.collection(COLLECTIONS.PRODUCTS).get()
    ]);

    const allOrders = ordersSnap.docs
      .map(serializeDoc)
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));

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

    const allProds = prodsSnap.docs.map(serializeDoc);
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

    res.json({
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
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// REST APIS: 9. ADMIN USERS MANAGEMENT
// ----------------------------------------------------
app.get('/api/admin/users', requireAdminAuth, async (req, res) => {
  try {
    const snap = await db.collection(COLLECTIONS.USERS).get();
    const users = snap.docs
      .map(doc => formatUserResponse({ ...serializeDoc(doc), active: doc.data()?.active !== false }))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    // Ensure active flag & created_at preserved nicely
    const enriched = snap.docs.map(doc => {
      const d = doc.data() || {};
      return {
        id: doc.id,
        name: d.name || d.display_name || 'User',
        username: d.username || '',
        email: d.email || '',
        phone: d.phone || '',
        role: d.role || 'customer',
        active: d.active !== false,
        createdAt: d.created_at || ''
      };
    }).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    res.json({ success: true, users: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users', requireAdminAuth, async (req, res) => {
  try {
    const { name, username, email, phone, password, role } = req.body;
    const cleanUsername = String(username || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    if ((!cleanUsername && !cleanEmail) || !password) {
      return res.status(400).json({ error: 'Username or email and password are required' });
    }
    if (cleanUsername && (await findUserByIdentifier(cleanUsername))) {
      return res.status(409).json({ error: 'An account with this username already exists.' });
    }
    if (cleanEmail && (await findUserByIdentifier(cleanEmail))) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }
    const id = 'usr_' + Date.now();
    const now = new Date().toISOString();
    const newUser = {
      id,
      name: (name || cleanUsername || 'Admin User').trim(),
      username: cleanUsername || null,
      username_lower: cleanUsername ? cleanUsername.toLowerCase() : null,
      email: cleanEmail || null,
      email_lower: cleanEmail || null,
      phone: normalizePhone(phone || ''),
      password_hash: hashPassword(password),
      role: role === 'customer' ? 'customer' : 'admin',
      active: true,
      created_at: now,
      updated_at: now
    };
    await db.collection(COLLECTIONS.USERS).doc(id).set(newUser);
    res.status(201).json({
      success: true,
      user: {
        id,
        name: newUser.name,
        username: newUser.username,
        email: newUser.email,
        phone: newUser.phone,
        role: newUser.role,
        active: true,
        createdAt: now
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/users/:id', requireAdminAuth, async (req, res) => {
  try {
    const docRef = db.collection(COLLECTIONS.USERS).doc(req.params.id);
    const snap = await docRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'User not found' });
    const updates = { updated_at: new Date().toISOString() };
    if (req.body.active !== undefined) updates.active = Boolean(req.body.active);
    if (req.body.role !== undefined) updates.role = req.body.role === 'admin' ? 'admin' : 'customer';
    if (req.body.name !== undefined) updates.name = String(req.body.name).trim();
    if (req.body.password) updates.password_hash = hashPassword(req.body.password);
    await docRef.update(updates);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/users/:id', requireAdminAuth, async (req, res) => {
  try {
    if (req.user.id === req.params.id) {
      return res.status(400).json({ error: 'You cannot delete your own active session account.' });
    }
    await db.collection(COLLECTIONS.USERS).doc(req.params.id).delete();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fallback route for SPA (Express v5 compatible)
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) return next();
  if (req.path.startsWith('/admin')) {
    return res.sendFile(path.join(__dirname, 'admin.html'));
  }
  if (req.path === '/pay' || req.path === '/pay.html') {
    return res.sendFile(path.join(__dirname, 'pay.html'));
  }
  return res.sendFile(path.join(__dirname, 'index.html'));
});

// ----------------------------------------------------
// START SERVER
// ----------------------------------------------------
const server = app.listen(PORT, () => {
  console.log(`🍫 [ChocoLux Server] Running with passion on http://localhost:${PORT}`);
  console.log(`👑 [Admin Portal]   Available at http://localhost:${PORT}/admin.html`);
});

const cleanup = () => {
  console.log('[Server] Gracefully shutting down...');
  if (whatsappService && whatsappService.sock) {
    try { whatsappService.sock.end(); } catch (_) {}
  }
  server.close(() => {
    process.exit(0);
  });
};

process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);
