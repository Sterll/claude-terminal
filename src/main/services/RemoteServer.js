/**
 * RemoteServer
 * Serves the phone page to phones on the same Wi-Fi, and lets them in with a
 * PIN. What they say after that goes to PhoneGuests, like what the phones of
 * the account say through CloudLink.
 *
 *  1. The user starts the server in the app, which shows a 6-digit PIN
 *     (rotates every 2 min or on demand)
 *  2. The phone opens http://<ip>:<port> and trades the PIN for a session
 *     token: POST /auth { pin }
 *  3. It connects its WebSocket with ?token=<token>, and again with the same
 *     token whenever the connection drops
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { app } = require('electron');

const { settingsFile } = require('../utils/paths');

const PIN_TTL_MS = 2 * 60 * 1000; // 2 minutes
const MAX_AUTH_ATTEMPTS = 5;
const AUTH_LOCKOUT_MS = 60_000; // 1 minute lockout after max attempts
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_POST_BODY = 1024; // 1 KB
const WS_MAX_PAYLOAD = 12 * 1024 * 1024; // photos, as through the account's server
// Long enough not to wake a sleeping phone's radio for nothing, short enough
// that a half-open socket is reaped before the user notices the UI has frozen.
const HEARTBEAT_INTERVAL_MS = 25_000;

// Kept identical to the meta tag in remote-ui/index.html — see the comment
// there for why each source is allowed.
const PWA_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

// In packaged builds, remote-ui is in extraResources; in dev, relative to project root
function getPwaDir() {
  if (app && app.isPackaged) {
    return path.join(process.resourcesPath, 'remote-ui');
  }
  return path.join(__dirname, '..', '..', '..', 'remote-ui');
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
  '.svg':  'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};

let httpServer = null;
let wss = null;

// Current PIN state
let _pin = null;       // string '0000'–'9999'
let _pinExpiry = 0;    // timestamp ms
let _pinUsed = false;  // true after one successful auth (PIN stays displayed but can't be reused)

// Valid session tokens → { issuedAt } (once authenticated via PIN)
const _sessionTokens = new Map(); // Map<token, { issuedAt }>
const _connectedClients = new Map(); // Map<sessionToken, WebSocket>
const _clientMeta = new Map(); // Map<sessionToken, { connectedAt, ip, userAgent }>

// Brute-force protection — tracked PER CLIENT IP. A global counter let any host
// on the LAN lock the legitimate user out with a handful of bad PINs.
const _authAttempts = new Map(); // Map<ip, { failures, lockoutUntil, lastAttemptAt }>
const AUTH_ATTEMPT_TTL_MS = 60 * 60 * 1000; // forget idle IPs after 1 hour

// What a phone says once it is in (PhoneGuests), given by setPhones()
let phones = null;

// ─── Settings ─────────────────────────────────────────────────────────────────

let _settingsCache = null;
let _settingsCacheAt = 0;

async function _loadSettings() {
  const now = Date.now();
  if (_settingsCache && now - _settingsCacheAt < 5000) return _settingsCache;
  try {
    _settingsCache = JSON.parse(await fs.promises.readFile(settingsFile, 'utf8'));
    _settingsCacheAt = now;
    return _settingsCache;
  } catch (e) {
    return {};
  }
}

// ─── Network Interfaces ───────────────────────────────────────────────────────

function _getLocalIps() {
  const nets = os.networkInterfaces();
  const result = [];
  for (const iface of Object.values(nets)) {
    for (const net of iface) {
      if (net.family !== 'IPv4' || net.internal) continue;
      result.push(net.address);
    }
  }
  return result;
}

function _getNetworkInterfaces() {
  const nets = os.networkInterfaces();
  const result = [];
  for (const [ifaceName, iface] of Object.entries(nets)) {
    for (const net of iface) {
      if (net.family !== 'IPv4' || net.internal) continue;
      result.push({ ifaceName, address: net.address });
    }
  }
  return result;
}

/**
 * Is `origin` one of the origins this server is actually reachable on?
 * Derived from the real bound port + local interfaces — never from the
 * client-controlled Host header.
 * @param {string|undefined} origin
 * @returns {boolean} true when absent (native clients send no Origin)
 */
function _isAllowedOrigin(origin) {
  if (!origin) return true;
  let parsed;
  try { parsed = new URL(origin); } catch (e) { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const boundPort = httpServer?.address()?.port;
  if (!boundPort) return false;
  const originPort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (originPort !== Number(boundPort)) return false;

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', ..._getLocalIps()]);
  return allowedHosts.has(hostname);
}

/**
 * Same check for a Host header (`ip:port`). Unlike Origin, Host is required.
 * @param {string|undefined} host
 */
function _isAllowedHost(host) {
  if (!host) return false;
  return _isAllowedOrigin(`http://${host}`);
}

/**
 * Constant-time comparison of two secret strings.
 * Avoids leaking length/content via early-exit timing.
 */
function _secretsMatch(expected, provided) {
  const a = Buffer.from(String(expected), 'utf8');
  const b = Buffer.from(String(provided), 'utf8');
  if (a.length !== b.length) {
    // Still burn a comparison against a fixed-size buffer to reduce timing signal.
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

// ─── PIN Management ───────────────────────────────────────────────────────────

async function generatePin() {
  const settings = await _loadSettings();
  if (settings.remotePersistentPin && settings.remotePersistentPinValue) {
    const ppin = String(settings.remotePersistentPinValue).padStart(6, '0');
    if (/^\d{6}$/.test(ppin)) {
      _pin = ppin;
      _pinExpiry = Infinity;
      _pinUsed = false;
      console.debug('[Remote] Using persistent PIN');
      return _pin;
    }
  }
  _pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  _pinExpiry = Date.now() + PIN_TTL_MS;
  _pinUsed = false;
  console.debug(`[Remote] New PIN generated (valid 2 min)`);
  return _pin;
}

function _normalizeIp(ip) {
  if (!ip) return 'unknown';
  return String(ip).replace(/^::ffff:/, '');
}

function _pruneAuthAttempts(now) {
  for (const [ip, entry] of _authAttempts.entries()) {
    if (now >= entry.lockoutUntil && now - entry.lastAttemptAt > AUTH_ATTEMPT_TTL_MS) {
      _authAttempts.delete(ip);
    }
  }
}

async function _isPinValid(pin, clientIp) {
  const ip = _normalizeIp(clientIp);
  const now = Date.now();
  _pruneAuthAttempts(now);

  let entry = _authAttempts.get(ip);
  if (!entry) {
    entry = { failures: 0, lockoutUntil: 0, lastAttemptAt: 0 };
    _authAttempts.set(ip, entry);
  }
  // Lockout is scoped to the offending IP — other clients keep working.
  if (now < entry.lockoutUntil) return false;
  entry.lastAttemptAt = now;

  const settings = await _loadSettings();
  const isPersistent = settings.remotePersistentPin && !!settings.remotePersistentPinValue;
  if (_pin !== null && _secretsMatch(_pin, pin) && (isPersistent || (!_pinUsed && now < _pinExpiry))) {
    _authAttempts.delete(ip);
    return true;
  }

  // The counter is deliberately NOT reset on lockout: once an IP has burned
  // through MAX_AUTH_ATTEMPTS, every later failure re-arms the lockout at once
  // instead of handing the attacker a fresh budget of 5 guesses.
  entry.failures++;
  if (entry.failures >= MAX_AUTH_ATTEMPTS) {
    entry.lockoutUntil = now + AUTH_LOCKOUT_MS;
    if (!isPersistent) generatePin();
    console.warn(`[Remote] Too many failed PIN attempts from ${ip} — locked out for ${AUTH_LOCKOUT_MS / 1000}s`);
  }
  return false;
}

function _isTokenValid(token) {
  const entry = _sessionTokens.get(token);
  if (!entry) return false;
  if (Date.now() - entry.issuedAt > TOKEN_TTL_MS) {
    _sessionTokens.delete(token);
    return false;
  }
  return true;
}

async function getPin() {
  const settings = await _loadSettings();
  const isPersistent = settings.remotePersistentPin && !!settings.remotePersistentPinValue;
  return { pin: _pin, expiresAt: isPersistent ? Infinity : _pinExpiry, used: _pinUsed, persistent: isPersistent };
}

// ─── HTTP Handler ─────────────────────────────────────────────────────────────

function _handleHttpRequest(req, res) {
  // CORS — only allow the server's own origin. The expected origin is derived
  // from the real bound port + local interfaces, NOT from the attacker
  // controlled Host header, and a mismatch is rejected outright.
  const origin = req.headers.origin;
  if (origin) {
    if (!_isAllowedOrigin(origin)) {
      console.warn(`[Remote] Request rejected — disallowed origin: ${origin}`);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  // Defence in depth for the PWA, which renders model-authored markdown. The
  // policy also ships as a meta tag in index.html, because the account server
  // serves the same files from a server this process does not control.
  res.setHeader('Content-Security-Policy', PWA_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');

  // POST /auth — exchange PIN for session token
  if (req.method === 'POST' && req.url === '/auth') {
    let body = '';
    let bodySize = 0;
    req.on('data', chunk => {
      bodySize += chunk.length;
      if (bodySize > MAX_POST_BODY) { req.destroy(); res.writeHead(413); res.end('Payload too large'); return; }
      body += chunk;
    });
    req.on('end', async () => {
      try {
        const { pin } = JSON.parse(body);
        if (!await _isPinValid(pin, req.socket.remoteAddress)) {
          console.warn(`[Remote] Auth failed — wrong or expired PIN`);
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid or expired PIN' }));
          return;
        }
        // Generate a session token
        const token = crypto.randomBytes(24).toString('hex');
        _sessionTokens.set(token, { issuedAt: Date.now() });
        const authSettings = await _loadSettings();
        const isPersistentPin = authSettings.remotePersistentPin && !!authSettings.remotePersistentPinValue;
        if (!isPersistentPin) {
          _pinUsed = true;
          generatePin(); // Fresh PIN for next auth
        }
        console.debug(`[Remote] Auth OK — session token issued, ${_sessionTokens.size} active token(s)`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token }));
      } catch (e) {
        console.warn(`[Remote] Auth error — bad JSON body`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bad request' }));
      }
    });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Static file serving for PWA
  const pwaDir = getPwaDir();
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';

  const filePath = path.join(pwaDir, urlPath);

  // Security: prevent path traversal (use resolved paths with separator check)
  const normalizedFile = path.resolve(filePath);
  const normalizedBase = path.resolve(pwaDir);
  if (normalizedFile !== normalizedBase && !normalizedFile.startsWith(normalizedBase + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err && path.extname(filePath)) { res.writeHead(404); res.end('Not found'); return; }
    if (err) {
      // SPA fallback → index.html
      console.debug(`[Remote] Static 404 ${urlPath} → SPA fallback`);
      fs.readFile(path.join(pwaDir, 'index.html'), (err2, html) => {
        if (err2) { res.writeHead(404); res.end('Not found'); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
      });
      return;
    }
    const ext = path.extname(filePath);
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    console.debug(`[Remote] GET ${urlPath} → 200`);
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

// ─── WebSocket Auth & Message Handling ───────────────────────────────────────

function _handleWsUpgrade(request, socket, head) {
  if (!wss) { socket.destroy(); return; }

  // Origin/Host check — the WS handshake is not subject to the browser's
  // same-origin policy, so a malicious page could otherwise open a socket to
  // this server. Native clients send no Origin and stay gated by the token.
  const origin = request.headers.origin;
  if (!_isAllowedOrigin(origin) || !_isAllowedHost(request.headers.host)) {
    console.warn(`[Remote] WS upgrade rejected — origin="${origin || 'none'}" host="${request.headers.host || 'none'}"`);
    try { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch (e) {}
    socket.destroy();
    return;
  }

  const urlParams = new URLSearchParams(request.url.replace(/^.*\?/, ''));
  const token = urlParams.get('token');

  if (!token || !_isTokenValid(token)) {
    console.warn(`[Remote] WS upgrade rejected — invalid or expired token`);
    // Accepter le WS puis fermer avec code 4401 pour que le client sache que c'est un token invalide
    // (un rejet HTTP 401 sur upgrade est moins fiable sur iOS Safari)
    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.close(4401, 'Invalid or expired token');
    });
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    // Close any existing WS for this token
    const existing = _connectedClients.get(token);
    if (existing) { try { existing.close(); } catch (e) {} }

    const guest = `lan:${token}`;
    _connectedClients.set(token, ws);
    _clientMeta.set(token, {
      connectedAt: Date.now(),
      ip: request.socket.remoteAddress || 'unknown',
      userAgent: request.headers['user-agent'] || 'unknown',
    });
    console.debug(`[Remote] WS connected — ${_connectedClients.size} client(s) active`);

    // Never unregister on behalf of a socket that already replaced us. `close()`
    // above fires asynchronously, so the OLD socket's handler runs AFTER the new
    // one is in the map: deleting by token alone would drop the live client and
    // leave the phone silently connected to nothing.
    const forget = () => {
      phones?.gone(guest, ws);
      if (_connectedClients.get(token) !== ws) return;
      _connectedClients.delete(token);
      _clientMeta.delete(token);
    };

    ws.on('message', (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch (e) { return; }
      Promise.resolve(phones?.message(guest, message, ws)).catch(err => console.warn('[Remote] Phone message failed:', err.message));
    });
    ws.on('close', (code) => {
      forget();
      // The token deliberately OUTLIVES the socket. A phone drops its connection
      // constantly — screen lock, Wi-Fi to cellular, app backgrounded — and
      // invalidating the token here forced a PIN re-entry every single time.
      // It stays valid for TOKEN_TTL_MS and is revoked explicitly instead:
      // disconnectClient(), stop(), or expiry in _isTokenValid().
      console.debug(`[Remote] WS disconnected (code: ${code}) — ${_connectedClients.size} client(s) remaining`);
    });
    ws.on('error', (e) => {
      forget();
      console.warn(`[Remote] WS error: ${e.message}`);
    });

    _startHeartbeat(ws);

    Promise.resolve(phones?.connected(guest, ws)).catch(err => console.warn('[Remote] Phone greeting failed:', err.message));
  });
}

// ─── Keepalive ────────────────────────────────────────────────────────────────

/**
 * Protocol-level keepalive for one client socket.
 *
 * The common way a phone dies is not a clean close but a half-open TCP: the NAT
 * entry expires and neither side is told. Without this, `readyState` stays OPEN
 * forever on both ends and everything said is written into a black hole. The
 * browser answers a protocol ping automatically, so this needs no client code —
 * the app-level `ping`/`pong` pair exists for the opposite direction.
 */
const _heartbeatTimers = new Set();

function _startHeartbeat(ws) {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const stop = () => { clearInterval(timer); _heartbeatTimers.delete(timer); };
  const timer = setInterval(() => {
    if (ws.readyState !== 1) { stop(); return; }
    if (!ws.isAlive) {
      console.warn('[Remote] WS heartbeat timeout — terminating dead socket');
      stop();
      try { ws.terminate(); } catch (e) {}
      return;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }, HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  // Tracked as well as self-cancelling: a socket that never emits 'close' —
  // because it was force-terminated, or because the server is shutting down —
  // would otherwise leave its interval running for the life of the process.
  _heartbeatTimers.add(timer);
  ws.on('close', stop);
}

function _stopAllHeartbeats() {
  for (const timer of _heartbeatTimers) clearInterval(timer);
  _heartbeatTimers.clear();
}

// ─── Auto-Start / Stop Logic ──────────────────────────────────────────────────

async function _syncServerState() {
  const settings = await _loadSettings();
  const shouldRun = !!settings.remoteEnabled;

  if (shouldRun && !httpServer) {
    const port = settings.remotePort || 3712;
    start(port);
  } else if (!shouldRun && httpServer) {
    stop();
  }
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

function start(port = 3712) {
  if (httpServer) return;

  httpServer = http.createServer(_handleHttpRequest);
  wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD,
    perMessageDeflate: {
      zlibDeflateOptions: { level: 1 },  // fast compression
      threshold: 128,                     // only compress messages > 128 bytes
    },
  });
  httpServer.on('upgrade', _handleWsUpgrade);

  httpServer.listen(port, '0.0.0.0', () => {
    const ips = _getLocalIps();
    console.debug(`[Remote] Server started on port ${port}`);
    ips.forEach(ip => console.debug(`[Remote]   → http://${ip}:${port}`));
  });

  httpServer.on('error', (e) => {
    console.error(`[Remote] Server error: ${e.message}`);
    stop();
  });
}

async function stop() {
  _stopAllHeartbeats();
  for (const ws of _connectedClients.values()) {
    try { ws.close(); } catch (e) {}
  }
  _connectedClients.clear();
  _clientMeta.clear();
  _sessionTokens.clear();
  _pin = null;
  _authAttempts.clear();

  if (wss) {
    await new Promise(resolve => { const s = wss; wss = null; s.close(resolve); });
  }
  if (httpServer) {
    await new Promise(resolve => { const s = httpServer; httpServer = null; s.close(resolve); });
  }

  console.debug('[Remote] Server stopped');
}

/** @param {object} guests what `createPhoneGuests` returns */
function setPhones(guests) { phones = guests; }

// ─── Public API ───────────────────────────────────────────────────────────────

async function getServerInfo() {
  const settings = await _loadSettings();
  const port = settings.remotePort || 3712;
  const ifaces = _getNetworkInterfaces();
  const ips = ifaces.map(i => i.address);
  const selectedIp = settings.remoteSelectedIp || ips[0] || 'localhost';
  return {
    running: !!httpServer,
    port,
    localIps: ips,
    networkInterfaces: ifaces,
    selectedIp,
    address: httpServer ? `http://${selectedIp}:${port}` : null,
    connectedCount: _connectedClients.size,
  };
}

function getConnectedClients() {
  const clients = [];
  for (const [token] of _connectedClients.entries()) {
    const meta = _clientMeta.get(token) || {};
    clients.push({
      id: token.slice(0, 8),
      type: 'local',
      connectedAt: meta.connectedAt || 0,
      ip: meta.ip || 'unknown',
      userAgent: meta.userAgent || 'unknown',
    });
  }
  return clients;
}

function disconnectClient(clientId) {
  for (const [token, ws] of _connectedClients.entries()) {
    if (token.slice(0, 8) === clientId) {
      try { ws.close(4403, 'Disconnected by administrator'); } catch (e) {}
      _connectedClients.delete(token);
      _clientMeta.delete(token);
      _sessionTokens.delete(token);
      return true;
    }
  }
  return false;
}

module.exports = {
  start,
  stop,
  setPhones,
  getPin,
  generatePin,
  getServerInfo,
  getConnectedClients,
  disconnectClient,
  _syncServerState,
};
