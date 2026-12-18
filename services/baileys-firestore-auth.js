/**
 * Firebase Firestore Authentication State Provider for Baileys WhatsApp Web Client
 * Persists WhatsApp credentials and session keys directly inside Cloud Firestore.
 * Tailored for ChocoLux / SnackzTin with isolated session namespace 'choco_default'.
 */

const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');
const fs = require('fs');
const path = require('path');

const COLLECTION_NAME = 'choco_whatsapp_auth_keys';

function makeDocId(sessionId, keyId) {
  // Encode keyId safely so '/' or special characters never break Firestore document paths
  const encodedKey = Buffer.from(String(keyId), 'utf8').toString('base64url');
  return `${sessionId}__${encodedKey}`;
}

async function useFirestoreAuthState(db, sessionId = 'choco_default', localAuthFolder = null) {
  const collection = db.collection(COLLECTION_NAME);

  // 1. Optional one-time local auth migration if Firestore session does not exist yet
  if (localAuthFolder && fs.existsSync(localAuthFolder)) {
    try {
      const credsDoc = await collection.doc(makeDocId(sessionId, 'creds')).get();
      if (!credsDoc.exists) {
        const credsFile = path.join(localAuthFolder, 'creds.json');
        if (fs.existsSync(credsFile)) {
          console.log('[ChocoLux WhatsApp Firestore Auth] 🔄 Migrating existing local disk session to Firestore...');
          const files = fs.readdirSync(localAuthFolder);
          const entries = [];
          for (const file of files) {
            if (!file.endsWith('.json')) continue;
            const keyId = file.replace(/\.json$/, '');
            const filePath = path.join(localAuthFolder, file);
            try {
              const raw = fs.readFileSync(filePath, 'utf8');
              JSON.parse(raw);
              entries.push({ keyId, raw });
            } catch (_) {}
          }

          const chunkSize = 400;
          for (let i = 0; i < entries.length; i += chunkSize) {
            const batch = db.batch();
            const chunk = entries.slice(i, i + chunkSize);
            for (const entry of chunk) {
              const ref = collection.doc(makeDocId(sessionId, entry.keyId));
              batch.set(ref, {
                session_id: sessionId,
                key_id: entry.keyId,
                key_data: entry.raw,
                updated_at: new Date().toISOString()
              });
            }
            await batch.commit();
          }
          console.log(`[ChocoLux WhatsApp Firestore Auth] ✅ Migrated ${entries.length} keys to Firestore.`);
        }
      }
    } catch (migErr) {
      console.warn('[ChocoLux WhatsApp Firestore Auth] Local session migration error:', migErr.message);
    }
  }

  // 2. Load or initialize base credentials ('creds')
  let creds;
  try {
    const credsSnap = await collection.doc(makeDocId(sessionId, 'creds')).get();
    if (credsSnap.exists && credsSnap.data()?.key_data) {
      creds = JSON.parse(credsSnap.data().key_data, BufferJSON.reviver);
    }
  } catch (err) {
    console.warn('[ChocoLux WhatsApp Firestore Auth] Failed to read creds from Firestore:', err.message);
  }

  if (!creds) {
    creds = initAuthCreds();
  }

  async function saveCreds() {
    try {
      const serialized = JSON.stringify(creds, BufferJSON.replacer);
      await collection.doc(makeDocId(sessionId, 'creds')).set({
        session_id: sessionId,
        key_id: 'creds',
        key_data: serialized,
        updated_at: new Date().toISOString()
      });
    } catch (err) {
      console.error('[ChocoLux WhatsApp Firestore Auth] Error saving creds to Firestore:', err.message);
    }
  }

  // 3. In-memory read-through cache for signal keys
  const keysCache = new Map();

  async function getKeys(type, ids) {
    const data = {};
    const missingIds = [];

    for (const id of ids) {
      const cacheKey = `${type}-${id}`;
      if (keysCache.has(cacheKey)) {
        data[id] = keysCache.get(cacheKey);
      } else {
        missingIds.push(id);
      }
    }

    if (missingIds.length > 0) {
      try {
        const refs = missingIds.map(id => collection.doc(makeDocId(sessionId, `${type}-${id}`)));
        const snaps = await db.getAll(...refs);
        snaps.forEach((snap, idx) => {
          const id = missingIds[idx];
          if (!snap.exists) return;
          const rawData = snap.data()?.key_data;
          if (!rawData) return;
          let value = JSON.parse(rawData, BufferJSON.reviver);
          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }
          keysCache.set(`${type}-${id}`, value);
          data[id] = value;
        });
      } catch (err) {
        console.error('[ChocoLux WhatsApp Firestore Auth] Error fetching keys:', err.message);
      }
    }

    return data;
  }

  async function setKeys(data) {
    const toWrite = [];
    const toDelete = [];

    for (const category of Object.keys(data)) {
      for (const id of Object.keys(data[category])) {
        const value = data[category][id];
        const keyId = `${category}-${id}`;
        if (value) {
          keysCache.set(keyId, value);
          toWrite.push({
            keyId,
            serialized: JSON.stringify(value, BufferJSON.replacer)
          });
        } else {
          keysCache.delete(keyId);
          toDelete.push(keyId);
        }
      }
    }

    try {
      const allOps = [
        ...toWrite.map(item => ({ type: 'set', ...item })),
        ...toDelete.map(keyId => ({ type: 'delete', keyId }))
      ];

      const chunkSize = 400;
      for (let i = 0; i < allOps.length; i += chunkSize) {
        const batch = db.batch();
        const chunk = allOps.slice(i, i + chunkSize);
        for (const op of chunk) {
          const ref = collection.doc(makeDocId(sessionId, op.keyId));
          if (op.type === 'set') {
            batch.set(ref, {
              session_id: sessionId,
              key_id: op.keyId,
              key_data: op.serialized,
              updated_at: new Date().toISOString()
            });
          } else {
            batch.delete(ref);
          }
        }
        await batch.commit();
      }
    } catch (err) {
      console.error('[ChocoLux WhatsApp Firestore Auth] Error persisting keys:', err.message);
    }
  }

  async function clearSession() {
    keysCache.clear();
    try {
      const snap = await collection.where('session_id', '==', sessionId).get();
      if (!snap.empty) {
        const docs = snap.docs;
        const chunkSize = 400;
        for (let i = 0; i < docs.length; i += chunkSize) {
          const batch = db.batch();
          docs.slice(i, i + chunkSize).forEach(d => batch.delete(d.ref));
          await batch.commit();
        }
      }
      console.log(`[ChocoLux WhatsApp Firestore Auth] 🗑️ Cleared session '${sessionId}' from Firestore.`);
    } catch (err) {
      console.error('[ChocoLux WhatsApp Firestore Auth] Error clearing session:', err.message);
    }
  }

  return {
    state: {
      creds,
      keys: {
        get: getKeys,
        set: setKeys
      }
    },
    saveCreds,
    clearSession
  };
}

module.exports = { useFirestoreAuthState };
