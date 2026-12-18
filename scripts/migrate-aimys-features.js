require('dotenv').config();
const { db } = require('../services/firebase');

const COLLECTIONS = {
  SETTINGS: 'choco_store_settings',
  CATEGORIES: 'choco_categories',
  PRODUCTS: 'choco_products',
  ORDERS: 'choco_orders',
  USERS: 'choco_users',
  MESSAGES: 'choco_messages'
};

async function migrateFirestore() {
  console.log('[Migration] Starting Firestore schema parity backfill...');

  // 1. Settings doc '1'
  const settingsRef = db.collection(COLLECTIONS.SETTINGS).doc('1');
  const settingsSnap = await settingsRef.get();
  const sData = settingsSnap.exists ? (settingsSnap.data() || {}) : {};
  const settingsPatch = {};
  if (sData.announcement_enabled === undefined) settingsPatch.announcement_enabled = true;
  if (sData.hero_background_enabled === undefined) settingsPatch.hero_background_enabled = true;
  if (!sData.hero_background_url) settingsPatch.hero_background_url = '/assets/hero-chocolates-bg.jpg';
  if (sData.free_delivery_for_all === undefined) settingsPatch.free_delivery_for_all = false;
  if (sData.upi_id === undefined) settingsPatch.upi_id = '';
  if (sData.whatsapp_channel_url === undefined) settingsPatch.whatsapp_channel_url = '';
  if (sData.whatsapp_channel_jid === undefined) settingsPatch.whatsapp_channel_jid = '';
  if (Object.keys(settingsPatch).length > 0) {
    await settingsRef.set(settingsPatch, { merge: true });
    console.log('[Migration] Updated choco_store_settings/1 with:', Object.keys(settingsPatch).join(', '));
  }

  // 2. Products
  const prodSnap = await db.collection(COLLECTIONS.PRODUCTS).get();
  let prodUpdated = 0;
  let idx = 1;
  for (const doc of prodSnap.docs) {
    const p = doc.data() || {};
    const patch = {};
    if (p.wholesale_price === undefined) patch.wholesale_price = 0;
    if (p.is_published === undefined) patch.is_published = true;
    if (p.supplier === undefined) patch.supplier = '';
    if (p.display_order === undefined) patch.display_order = idx;
    idx++;
    if (Object.keys(patch).length > 0) {
      await doc.ref.set(patch, { merge: true });
      prodUpdated++;
    }
  }
  console.log(`[Migration] Checked ${prodSnap.size} products, backfilled ${prodUpdated}.`);

  // 3. Orders
  const orderSnap = await db.collection(COLLECTIONS.ORDERS).get();
  let ordUpdated = 0;
  for (const doc of orderSnap.docs) {
    const o = doc.data() || {};
    const patch = {};
    const total = parseFloat(o.total_amount ?? o.totalAmount ?? 0) || 0;
    const isPaid = String(o.payment_status || o.paymentStatus || '').toLowerCase() === 'paid';
    if (o.paid_amount === undefined) patch.paid_amount = isPaid ? total : 0;
    if (!Array.isArray(o.partial_payments)) patch.partial_payments = [];
    if (o.courier_name === undefined) patch.courier_name = '';
    if (o.tracking_number === undefined) patch.tracking_number = '';
    if (o.remarks === undefined) patch.remarks = '';
    if (Object.keys(patch).length > 0) {
      await doc.ref.set(patch, { merge: true });
      ordUpdated++;
    }
  }
  console.log(`[Migration] Checked ${orderSnap.size} orders, backfilled ${ordUpdated}.`);

  // 4. Users
  const userSnap = await db.collection(COLLECTIONS.USERS).get();
  let userUpdated = 0;
  for (const doc of userSnap.docs) {
    const u = doc.data() || {};
    if (u.active === undefined) {
      await doc.ref.set({ active: true }, { merge: true });
      userUpdated++;
    }
  }
  console.log(`[Migration] Checked ${userSnap.size} users, backfilled ${userUpdated}.`);

  console.log('[Migration] ✅ Firestore backfill complete!');
}

migrateFirestore()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[Migration] ❌ Error:', err);
    process.exit(1);
  });
