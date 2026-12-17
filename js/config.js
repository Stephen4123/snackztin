/**
 * SnackzTin Global Client Configuration
 * Supports local development (any Express port) and deployed production (Firebase + Render backend).
 */
const DEFAULT_REMOTE_BACKEND = 'https://snackztin.onrender.com';

function getBackendBaseUrl() {
  if (typeof window === 'undefined') return DEFAULT_REMOTE_BACKEND;

  const { protocol, hostname, port } = window.location;
  const isLocal = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '0.0.0.0' || hostname === '';

  if (isLocal) {
    // If opened via static live-preview server or file://, point to local Express backend
    if (protocol === 'file:' || ['5500', '5501', '5173', '4173', '8080'].includes(port)) {
      return 'http://localhost:4000';
    }
    // Served directly by local Express server (port 3001, 4000, 10000, etc.)
    return '';
  }

  // Same-origin when served directly from Render backend
  if (hostname.endsWith('.onrender.com')) {
    return '';
  }

  if (window.__SNACKZTIN_BACKEND__) return window.__SNACKZTIN_BACKEND__;
  return DEFAULT_REMOTE_BACKEND;
}

function apiUrl(endpoint) {
  const base = getBackendBaseUrl();
  if (!endpoint) return base;
  if (endpoint.startsWith('http://') || endpoint.startsWith('https://')) return endpoint;
  const clean = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  return `${base}${clean}`;
}

function formatMediaUrl(url, fallback = '') {
  if (!url || typeof url !== 'string' || !url.trim()) return fallback || '';
  const clean = url.trim();
  if (clean.startsWith('http://') || clean.startsWith('https://') || clean.startsWith('data:')) return clean;
  const cleanPath = clean.startsWith('/') ? clean : `/${clean}`;
  const base = getBackendBaseUrl();
  return `${base}${cleanPath}`;
}
