const fs = require('fs');
const path = require('path');
const { initializeApp, cert, getApps, applicationDefault } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');

let credential;

if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    credential = cert(parsed);
  } catch (err) {
    throw new Error(`Invalid FIREBASE_SERVICE_ACCOUNT_JSON: ${err.message}`);
  }
} else {
  const configuredPath =
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    './firebase-service-account.json';

  const resolvedPath = path.isAbsolute(configuredPath)
    ? configuredPath
    : path.resolve(__dirname, '..', configuredPath);

  if (fs.existsSync(resolvedPath)) {
    const serviceAccount = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
    credential = cert(serviceAccount);
  } else {
    credential = applicationDefault();
  }
}

if (getApps().length === 0) {
  initializeApp({ credential });
}

const db = getFirestore();
db.settings({ ignoreUndefinedProperties: true });

function toIsoString(val) {
  if (!val) return val;
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  if (val instanceof Date) return val.toISOString();
  return val;
}

function serializeDoc(docSnap) {
  if (!docSnap || !docSnap.exists) return null;
  const data = docSnap.data() || {};
  const out = { id: docSnap.id, ...data };
  if (out.created_at) out.created_at = toIsoString(out.created_at);
  if (out.updated_at) out.updated_at = toIsoString(out.updated_at);
  if (out.reset_token_expiry) out.reset_token_expiry = toIsoString(out.reset_token_expiry);
  return out;
}

module.exports = {
  db,
  FieldValue,
  Timestamp,
  toIsoString,
  serializeDoc
};
