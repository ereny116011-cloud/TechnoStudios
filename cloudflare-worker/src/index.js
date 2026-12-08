const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Device-Token, X-Device-Secret',
    'Access-Control-Max-Age': '86400',
};

// Zaman acinindan bagimsiz (timing-safe) metin karsilastirmasi
function timingSafeEqualStr(a, b) {
    const x = String(a == null ? '' : a);
    const y = String(b == null ? '' : b);
    if (x.length !== y.length) return false;
    let diff = 0;
    for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
    return diff === 0;
}

function json(data, status = 200) {

    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'strict-origin-when-cross-origin',
            'Cache-Control': 'no-store',
            ...CORS,
        },

    });
}

function trDate() {
    const d = new Date();
    const aylar = ['Ocak','Şubat','Mart','Nisan','Mayıs','Haziran','Temmuz','Ağustos','Eylül','Ekim','Kasım','Aralık'];
    return `${d.getDate()} ${aylar[d.getMonth()]} ${d.getFullYear()}`;
}

function isAdmin(request, env) {
    // Yönetici erişimi yalnızca ADMIN_USER / ADMIN_PASS ikilisiyle (HTTP Basic) doğrulanır.
    // "Yönetici Girişi" ekranı ve tüm admin uçları aynı Basic başlığını kullanır.
    const header = request.headers.get('Authorization') || '';
    if (!header.startsWith('Basic ')) return false;
    let decoded = '';
    let bin = '';
    try { bin = atob(header.slice(6)); } catch (e) { return false; }
    try {
        // Tarayıcı UTF-8 baytları gönderir (basicAuthHeader); eski istemciler
        // Latin-1 gönderebilir. UTF-8 çözülemezse ham baytlara düşülür.
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (e) {
        decoded = bin;
    }
    const sep = decoded.indexOf(':');
    if (sep < 0) return false;
    const user = decoded.slice(0, sep);
    const pass = decoded.slice(sep + 1);
    const expectedUser = env.ADMIN_USER || 'TechnoStudios11';
    const expectedPass = env.ADMIN_PASS || 'giradmine';
    // Zaman acinindan bagimsiz karsilastirma (timing attack korumasi).
    const okUser = timingSafeEqualStr(user, expectedUser);
    const okPass = timingSafeEqualStr(pass, expectedPass);
    return okUser && okPass;

}

// GitHub OAuth dönüş adresini güvenli bir site adresine indirger (açık yönlendirmeyi önler).
function githubSafeRedirect(input) {
    const fallback = 'https://www.technoweb.win/fireeye/';
    if (!input) return fallback;
    try {
        const u = new URL(input);
        const host = u.hostname.toLowerCase();
        const ok = host === 'www.technoweb.win' || host === 'technoweb.win' || host === 'localhost' || host === '127.0.0.1';
        if (!ok) return fallback;
        return u.origin + u.pathname;
    } catch (e) {
        return fallback;
    }
}

// --- Base64url yardımcıları (kullanıcı oturum token'ları ve şifre hash'leri için) ---
function base64UrlEncode(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
    str = str.replace(/-/g, '+').replace(/_/g, '/');
    while (str.length % 4) str += '=';
    return atob(str);
}

function base64UrlToBytes(str) {
    const binary = base64UrlDecode(str);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

// --- Şifre hashleme (PBKDF2 + rastgele salt) ---
async function hashPassword(password, saltHex) {
    const enc = new TextEncoder();
    let salt;
    if (saltHex) {
        salt = new Uint8Array(saltHex.match(/.{2}/g).map(b => parseInt(b, 16)));
    } else {
        salt = crypto.getRandomValues(new Uint8Array(16));
    }
    const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
        keyMaterial,
        256
    );
    const hashHex = Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
    const saltHexOut = Array.from(salt).map(b => b.toString(16).padStart(2, '0')).join('');
    return { hash: hashHex, salt: saltHexOut };
}

async function verifyPassword(password, storedHash, storedSalt) {
    const { hash } = await hashPassword(password, storedSalt);
    return hash === storedHash;
}

// --- Şifre sıfırlama token'larını hash'lemek için (geri döndürülemez; DB'de sadece hash tutulur) ---
async function sha256Hex(text) {
    const enc = new TextEncoder();
    const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// --- Cihaz yardımcıları (token, anahtar, telemetri) ---
function randomDeviceToken() {
    return 'fe_' + base64UrlEncode(crypto.getRandomValues(new Uint8Array(24)));
}

function newDeviceKey(name) {
    const map = { 'ç': 'c', 'ğ': 'g', 'ı': 'i', 'ö': 'o', 'ş': 's', 'ü': 'u' };
    const base = String(name || 'cihaz').toLowerCase()
        .replace(/[çğıöşü]/g, (c) => map[c] || c)
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24) || 'cihaz';
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, '0')).join('');
    return base + '-' + rand;
}

// Firmware'in gönderdiği "TELEMETRI;SICAKLIK=..;NEM=..;GAZ=.." metnini ayrıştırır.
function parseTelemetry(payload) {
    const out = { sicaklik: null, nem: null, gaz: null, esik: null, durum: null };
    const text = String(payload == null ? '' : payload).trim();
    if (!text) return out;

    if (text.startsWith('TELEMETRI;')) {
        text.slice(10).split(';').forEach((part) => {
            const idx = part.indexOf('=');
            if (idx < 0) return;
            const key = part.slice(0, idx).trim().toUpperCase();
            const val = part.slice(idx + 1).trim().replace(',', '.');
            if (key === 'SICAKLIK' && isFinite(Number(val))) out.sicaklik = Number(val);
            else if (key === 'NEM' && isFinite(Number(val))) out.nem = Number(val);
            else if (key === 'GAZ' && isFinite(parseInt(val, 10))) out.gaz = parseInt(val, 10);
            else if (key === 'ESIK' && isFinite(parseInt(val, 10))) out.esik = parseInt(val, 10);
            else if (key === 'DURUM') out.durum = val.toUpperCase();
        });
        return out;
    }

    // Eski biçim: "SICAKLIK:24,5,NEM:41,0,GAZ:312". Ondalık virgül korunur; basit
    // split(',') değeri ikiye böldüğü için anahtar/değer çiftleri regex ile çıkarılır.
    const legacyRe = /(SICAKLIK|NEM|GAZ|ESIK|DURUM)\s*:\s*([^,;]*?(?:,[0-9]+)?)(?=[,;]|$)/gi;
    let lm;
    while ((lm = legacyRe.exec(text)) !== null) {
        const key = lm[1].toUpperCase();
        const raw = lm[2].trim();
        const val = raw.replace(',', '.');
        if (key === 'SICAKLIK' && isFinite(Number(val))) out.sicaklik = Number(val);
        else if (key === 'NEM' && isFinite(Number(val))) out.nem = Number(val);
        else if (key === 'GAZ' && isFinite(parseInt(val, 10))) out.gaz = parseInt(val, 10);
        else if (key === 'ESIK' && isFinite(parseInt(val, 10))) out.esik = parseInt(val, 10);
        else if (key === 'DURUM') out.durum = raw.split(':')[0].toUpperCase();
    }

    if (text === 'ALARM:GAZ') out.durum = 'ALARM';
    else if (text === 'ALARM_SUSTURULDU') out.durum = 'GERI_SAYIM';
    else if (text === 'DURUM:GAZ_HALA_YUKSEK') out.durum = 'ALARM';
    else if (text === 'DURUM:NORMAL') out.durum = 'NORMAL';

    return out;
}

// SQLite'ın "YYYY-MM-DD HH:MM:SS" (UTC) biçimini milisaniyeye çevirir.
function sqliteTimeMs(value) {
    if (!value) return 0;
    let text = String(value).trim().replace(' ', 'T');
    if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(text)) text += 'Z';
    const ms = new Date(text).getTime();
    return isNaN(ms) ? 0 : ms;
}

function publicDevice(row) {
    return {
        id: row.id,
        name: row.name,
        deviceKey: row.device_key,
        hasToken: !!row.token_hash,
        lastSeenAt: row.last_seen_at || null,
        createdAt: row.created_at,
    };
}

async function listDevices(env, userId) {
    const { results } = await env.DB
        .prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY id ASC')
        .bind(userId)
        .all();
    return (results || []).map(publicDevice);
}

// Kullanıcının hiç cihazı yoksa token'sız bir cihaz oluşturur (token panelden üretilir).
async function ensureDevice(env, userId, fullName) {
    const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM devices WHERE user_id = ?').bind(userId).first();
    if (row && row.c > 0) return null;
    const ins = await env.DB.prepare('INSERT INTO devices (user_id, name, device_key) VALUES (?, ?, ?)')
        .bind(userId, 'Cihaz 1', newDeviceKey(fullName))
        .run();
    const device = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(ins.meta.last_row_id).first();
    return device ? publicDevice(device) : null;
}

// Cihazın LCD ekranındaki eşleştirme kodunu (hash'li) saklamak için kolon.
let deviceCodeColumnReady = false;async function ensureDeviceCodeColumn(env) {
    if (deviceCodeColumnReady) return;
    try {
        await env.DB.prepare('ALTER TABLE devices ADD COLUMN pairing_code_hash TEXT').run();
    } catch (e) {
        // Kolon zaten varsa hata verir; sorun değil.
    }
    try {
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_devices_user_code ON devices(user_id, pairing_code_hash)').run();
    } catch (e) { /* yoksay */ }
    deviceCodeColumnReady = true;
}

// ---------------------------------------------------------------------------
//  Wi-Fi benzeri cihaz eşleştirme
//  Kart fabrika kimliğini (device_key + token) ve 8 haneli cihaz şifresini
//  kendi üretir. Şifre LCD'de yazar; uygulama cihazı listede görür ve
//  şifreyi girince cihaz hesaba bağlanır.
// ---------------------------------------------------------------------------
let devicePairColumnsReady = false;
async function ensureDevicePairColumns(env) {
    if (devicePairColumnsReady) return;
    const alters = [
        'ALTER TABLE devices ADD COLUMN pairing_password_hash TEXT',
        'ALTER TABLE devices ADD COLUMN pair_attempts INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE devices ADD COLUMN pair_locked_until INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE devices ADD COLUMN model TEXT',
    ];
    for (const sql of alters) {
        try { await env.DB.prepare(sql).run(); } catch (e) { /* kolon zaten var */ }
    }
    try {
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_devices_unclaimed ON devices(user_id, last_seen_at)').run();
    } catch (e) { /* yoksay */ }
    devicePairColumnsReady = true;
}

// Şifre karşılaştırması büyük/küçük harf ve boşluk/tireden bağımsızdır.
function normalizePairPassword(value) {
    return String(value == null ? '' : value)
        .toUpperCase()
        .replace(/[\s\-_]/g, '');
}

// Kayıt: kartın fabrika kimliğini ve cihaz şifresini saklar.
// Cihaz sahipsizse (user_id = 0) keşif listesinde görünür.
async function registerDeviceRecord(env, body, request) {
    await ensureDevicePairColumns(env);

    const deviceKey = String(body.device_key || '').trim().slice(0, 64);
    const token = String(body.token || request.headers.get('X-Device-Token') || '').trim();
    const password = normalizePairPassword(body.pairing_password || body.password || '');
    const model = String(body.model || '').trim().slice(0, 40) || null;
    const requestedName = String(body.name || '').trim().slice(0, 60);

    if (!deviceKey || deviceKey.length < 3) {
        return { status: 400, body: { success: false, error: 'device_key gerekli.' } };
    }
    if (!token || token.length < 10) {
        return { status: 400, body: { success: false, error: 'token gerekli.' } };
    }
    if (password.length < 6 || password.length > 32) {
        return { status: 400, body: { success: false, error: 'Cihaz şifresi 6-32 karakter olmalı.' } };
    }

    const tokenHash = await sha256Hex(token);
    const passHash = await sha256Hex(password);

    let row = await env.DB.prepare('SELECT * FROM devices WHERE device_key = ?').bind(deviceKey).first();
    if (row) {
        const claimed = Number(row.user_id) > 0;
        // Sahiplenilmiş cihazın tokenı değiştirilemez; sahipsiz cihaz kendi
        // tokenını yenileyebilir (NVS sıfırlanması durumunda kurtarma).
        if (claimed && row.token_hash && row.token_hash !== tokenHash) {
            return { status: 401, body: { success: false, error: 'Cihaz tokenı eşleşmiyor.' } };
        }

        const updates = ['token_hash = ?', 'pairing_password_hash = ?', 'last_seen_at = datetime("now")'];
        const binds = [tokenHash, passHash];
        if (model) { updates.push('model = ?'); binds.push(model); }
        if (!claimed && requestedName && (!row.name || row.name === 'FireEye Cihazı')) {
            updates.push('name = ?');
            binds.push(requestedName);
        }
        binds.push(row.id);
        await env.DB.prepare('UPDATE devices SET ' + updates.join(', ') + ' WHERE id = ?').bind(...binds).run();

        row = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(row.id).first();
        return {
            status: 200,
            body: {
                success: true,
                claimed: Number(row.user_id) > 0,
                name: row.name,
                deviceKey: row.device_key,
                serverTime: Date.now(),
            },
        };
    }

    const name = requestedName || 'FireEye Cihazı';
    await env.DB.prepare(
        'INSERT INTO devices (user_id, name, device_key, token_hash, pairing_password_hash, last_seen_at, is_active, model) ' +
        'VALUES (0, ?, ?, ?, ?, datetime("now"), 1, ?)'
    ).bind(name, deviceKey, tokenHash, passHash, model).run();

    return {
        status: 200,
        body: { success: true, claimed: false, name, deviceKey, serverTime: Date.now() },
    };
}

// Son 10 dakikada veri gönderen, henüz bir hesaba bağlı olmayan cihazlar.
async function discoverUnclaimedDevices(env) {
    await ensureDevicePairColumns(env);
    const { results } = await env.DB.prepare(
        "SELECT device_key, name, model, last_seen_at FROM devices " +
        "WHERE user_id = 0 AND pairing_password_hash IS NOT NULL AND last_seen_at IS NOT NULL " +
        "AND last_seen_at >= datetime('now', '-10 minutes') " +
        "ORDER BY last_seen_at DESC LIMIT 20"
    ).all();
    return (results || []).map((row) => ({
        deviceKey: row.device_key,
        name: row.name || 'FireEye Cihazı',
        model: row.model || 'FireEye',
        lastSeenAt: row.last_seen_at,
    }));
}

// Cihaz şifresini doğrulayıp cihazı kullanıcı hesabına bağlar.
async function claimDeviceForUser(env, userId, deviceKey, password, name) {
    await ensureDevicePairColumns(env);

    const key = String(deviceKey || '').trim();
    const pass = normalizePairPassword(password);
    if (!key) return { status: 400, body: { success: false, message: 'Cihaz seçilmedi.' } };
    if (pass.length < 6) return { status: 400, body: { success: false, message: 'Cihaz şifresi gerekli.' } };

    const row = await env.DB.prepare('SELECT * FROM devices WHERE device_key = ?').bind(key).first();
    if (!row) {
        return { status: 404, body: { success: false, message: 'Cihaz bulunamadı. Kartın açık olduğundan emin ol.' } };
    }
    if (Number(row.user_id) > 0) {
        return { status: 409, body: { success: false, message: 'Bu cihaz zaten bir hesaba bağlı.' } };
    }
    if (!row.pairing_password_hash) {
        return { status: 400, body: { success: false, message: 'Bu cihazda şifre tanımlı değil. Kartı güncelle.' } };
    }

    const now = Date.now();
    const lockedUntil = Number(row.pair_locked_until) || 0;
    if (lockedUntil > now) {
        const retryAfter = Math.ceil((lockedUntil - now) / 1000);
        return {
            status: 429,
            body: {
                success: false,
                message: 'Çok fazla hatalı deneme. ' + retryAfter + ' saniye sonra tekrar dene.',
                retryAfter,
            },
        };
    }

    const passHash = await sha256Hex(pass);
    if (passHash !== row.pairing_password_hash) {
        const attempts = (Number(row.pair_attempts) || 0) + 1;
        if (attempts >= 5) {
            await env.DB.prepare(
                'UPDATE devices SET pair_attempts = 0, pair_locked_until = ? WHERE id = ?'
            ).bind(now + 10 * 60 * 1000, row.id).run();
            return { status: 401, body: { success: false, message: '5 hatalı deneme. 10 dakika sonra tekrar dene.' } };
        }
        await env.DB.prepare('UPDATE devices SET pair_attempts = ? WHERE id = ?').bind(attempts, row.id).run();
        return {
            status: 401,
            body: {
                success: false,
                message: 'Cihaz şifresi hatalı. Kalan deneme: ' + (5 - attempts) + '.',
                attemptsLeft: 5 - attempts,
            },
        };
    }

    const count = await env.DB.prepare('SELECT COUNT(*) AS c FROM devices WHERE user_id = ?').bind(userId).first();
    if (count && Number(count.c) >= 10) {
        return { status: 400, body: { success: false, message: 'Bir hesapta en fazla 10 cihaz olabilir.' } };
    }

    const newName = (name && String(name).trim().slice(0, 60)) || row.name || 'FireEye Cihazı';
    await env.DB.prepare(
        'UPDATE devices SET user_id = ?, name = ?, pair_attempts = 0, pair_locked_until = 0 WHERE id = ?'
    ).bind(userId, newName, row.id).run();

    const updated = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(row.id).first();
    return { status: 200, body: { success: true, device: publicDevice(updated) } };
}

// ---------------------------------------------------------------------------
//  Ortak geri sayım (sayaç) durumu
//  Amaç: cihaz ekranı, telefon ve panel aynı mutlak bitiş zamanını saysın.
// ---------------------------------------------------------------------------
let deviceTimerReady = false;
async function ensureDeviceTimerTable(env) {
    if (deviceTimerReady) return;
    try {
        await env.DB.prepare(
            'CREATE TABLE IF NOT EXISTS device_timer (' +
            'device_key TEXT PRIMARY KEY, ' +
            'silence_until_ms INTEGER, ' +
            'updated_at TEXT)'
        ).run();
    } catch (e) { /* tablo zaten varsa yoksay */ }
    deviceTimerReady = true;
}

async function setDeviceSilenceUntil(env, deviceKey, untilMs) {
    const v = Math.floor(Number(untilMs));
    if (!deviceKey || !Number.isFinite(v) || v <= 0) return;
    await ensureDeviceTimerTable(env);
    await env.DB.prepare(
        'INSERT INTO device_timer (device_key, silence_until_ms, updated_at) VALUES (?, ?, datetime("now")) ' +
        'ON CONFLICT(device_key) DO UPDATE SET silence_until_ms = excluded.silence_until_ms, updated_at = excluded.updated_at'
    ).bind(deviceKey, v).run();
}

async function clearDeviceSilenceUntil(env, deviceKey) {
    if (!deviceKey) return;
    await ensureDeviceTimerTable(env);
    await env.DB.prepare('DELETE FROM device_timer WHERE device_key = ?').bind(deviceKey).run();
}

async function getDeviceSilenceUntil(env, deviceKey) {
    if (!deviceKey) return 0;
    await ensureDeviceTimerTable(env);
    const row = await env.DB.prepare('SELECT silence_until_ms FROM device_timer WHERE device_key = ?').bind(deviceKey).first();
    const v = row ? Number(row.silence_until_ms) : 0;
    // Süresi geçmişse sayaç yok sayılır.
    return (Number.isFinite(v) && v > Date.now() - 3000) ? v : 0;
}

// "TELEMETRI;DURUM=GERI_SAYIM;KALAN=42;UNTIL=1699999999999" gibi
// payload'lardan alan okur.
function payloadValue(payload, key) {
    const re = new RegExp('(?:^|[;,\\s])' + key + '=([^;,\\s]*)', 'i');
    const m = payload.match(re);
    return m ? m[1].trim() : null;
}

// Payload'a göre sayaç bitişini günceller. Dönen değer: silenceUntil (0 = yok).
async function syncSilenceFromPayload(env, deviceKey, payload) {
    const silenced = /ALARM_SUSTURULDU/i.test(payload);
    const durum = (payloadValue(payload, 'DURUM') || '').toUpperCase();
    const untilRaw = Number(payloadValue(payload, 'UNTIL'));
    const kalanRaw = Number(payloadValue(payload, 'KALAN'));

    if (silenced || durum === 'GERI_SAYIM') {
        let until = 0;
        if (Number.isFinite(untilRaw) && untilRaw > 1000000000000) {
            until = untilRaw; // cihazın epoch ms değeri
        } else if (Number.isFinite(kalanRaw) && kalanRaw > 0) {
            until = Date.now() + kalanRaw * 1000;
        } else if (silenced) {
            until = Date.now() + 50000;
        }
        if (until > 0) await setDeviceSilenceUntil(env, deviceKey, until);
        return until;
    }

    // DURUM=NORMAL -> sayaç bitti
    if (durum === 'NORMAL') {
        await clearDeviceSilenceUntil(env, deviceKey);
        return 0;
    }

    // DURUM=ALARM: kart komutu henüz almamis olabilir. Susturma penceresi
    // (silenceUntil) hâlâ gelecekteyse sayaci silme; yoksa temizle.
    if (durum === 'ALARM') {
        const existing = await getDeviceSilenceUntil(env, deviceKey);
        if (existing > Date.now()) return existing;
        await clearDeviceSilenceUntil(env, deviceKey);
        return 0;
    }
    return getDeviceSilenceUntil(env, deviceKey);
}

// Cihazin son telemetrisi alarm/sayac durumunda mi?
// "Alarmi Sustur" yalnizca alarm veya geri sayimdayken sunucu sayacini baslatir;
// boylece normaldeyken bosuna sayac gosterilmez.
async function deviceLooksAlarmed(env, deviceKey) {
    const row = await env.DB.prepare('SELECT payload FROM device_readings WHERE device_key = ?').bind(deviceKey).first();
    const durum = (payloadValue(row ? row.payload : '', 'DURUM') || '').toUpperCase();
    return durum.indexOf('ALARM') >= 0 || durum === 'GERI_SAYIM' || durum.indexOf('BEKLEME') >= 0;
}

// Yeni cihaz + tek seferlik gösterilecek token üretir.
// pairingCode verilirse aynı kodla daha önce eklenmiş cihaz varsa yenisini
// oluşturmak yerine o cihazı günceller (mükerrer kayıt oluşmaz).
async function createDeviceForUser(env, userId, name, pairingCode) {
    await ensureDeviceCodeColumn(env);
    const code = (pairingCode || '').toString().trim() || null;
    const codeHash = code ? await sha256Hex(code) : null;

    if (codeHash) {
        const existing = await env.DB.prepare(
            'SELECT * FROM devices WHERE user_id = ? AND pairing_code_hash = ?'
        ).bind(userId, codeHash).first();
        if (existing) {
            const token = randomDeviceToken();
            const tokenHash = await sha256Hex(token);
            await env.DB.prepare(
                'UPDATE devices SET name = ?, token_hash = ?, last_seen_at = NULL WHERE id = ?'
            ).bind(name, tokenHash, existing.id).run();
            const row = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(existing.id).first();
            return { device: publicDevice(row), token, reused: true };
        }
    }

    const deviceKey = newDeviceKey(name);
    const token = randomDeviceToken();
    const tokenHash = await sha256Hex(token);
    const ins = await env.DB.prepare(
        'INSERT INTO devices (user_id, name, device_key, token_hash, pairing_code_hash) VALUES (?, ?, ?, ?, ?)'
    ).bind(userId, name, deviceKey, tokenHash, codeHash).run();
    const row = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(ins.meta.last_row_id).first();
    return { device: publicDevice(row), token, reused: false };
}

async function ownedDevice(env, session, deviceKey) {
    if (!session) return null;
    if (session.admin) {
        return env.DB.prepare('SELECT * FROM devices WHERE device_key = ?').bind(deviceKey).first();
    }
    return env.DB.prepare('SELECT * FROM devices WHERE device_key = ? AND user_id = ?')
        .bind(deviceKey, session.uid)
        .first();
}

// Cihaz isteğinin kimliğini doğrular. Eski (token'sız) cihazlar için DEVICE_SECRET'a izin verir.
async function verifyDeviceRequest(request, env, device) {
    if (!device) return false;
    const incoming = (request.headers.get('X-Device-Token') || '').trim();
    if (device.token_hash) {
        if (!incoming) return false;
        const incomingHash = await sha256Hex(incoming);
        return timingSafeEqualStr(incomingHash, device.token_hash);

    }
    const legacy = (request.headers.get('X-Device-Secret') || '').trim();
    return !!legacy && legacy === (env.DEVICE_SECRET || 'fireeye-device-2026');
}

// İstek sahibinin IP adresini (Cloudflare başlıklarından) çıkarır.
function clientIp(request) {
    return request.headers.get('CF-Connecting-IP')
        || (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim()
        || 'unknown';
}

// Basit kayan pencere oran sınırlama. D1 üzerinde tutulur; tüm örneklerde ortaktır.
// Tablo yoksa isteği engellemez (güvenli varsayılan: izin ver).
async function checkRateLimit(env, key, limit, windowSec) {
    const now = Math.floor(Date.now() / 1000);
    try {
        const row = await env.DB.prepare('SELECT count, window_start FROM rate_limits WHERE key = ?').bind(key).first();
        if (!row || (now - row.window_start) >= windowSec) {
            await env.DB.prepare(
                'INSERT INTO rate_limits (key, count, window_start) VALUES (?, 1, ?) ' +
                'ON CONFLICT(key) DO UPDATE SET count = 1, window_start = excluded.window_start'
            ).bind(key, now).run();
            return { allowed: true };
        }
        if (row.count >= limit) {
            return { allowed: false, retryAfter: Math.max(1, windowSec - (now - row.window_start)) };
        }
        await env.DB.prepare('UPDATE rate_limits SET count = count + 1 WHERE key = ?').bind(key).run();
        return { allowed: true };
    } catch (e) {
        return { allowed: true };
    }
}

// Kullanıcıya doğrulama (ve hoş geldin) e-postası üretir ve gönderir.
async function issueVerificationEmail(request, env, user, redirectBase) {
    const token = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
    const tokenHash = await sha256Hex(token);

    await env.DB.prepare(
        "UPDATE users SET verify_token_hash = ?, verify_expires_at = datetime('now', '+2 days') WHERE id = ?"
    ).bind(tokenHash, user.id).run();

    const origin = new URL(request.url).origin;
    const back = redirectBase || env.SITE_URL || 'https://www.technoweb.win/fireeye/';
    const verifyUrl = origin + '/verify-email?token=' + encodeURIComponent(token) + '&redirect=' + encodeURIComponent(back);
    const firstName = (user.full_name || '').trim().split(/\s+/)[0] || '';

    const sent = await sendEmail(env, user.email, 'FireEye — Hoş geldin, hesabını doğrula',
        emailLayout({
            preheader: firstName ? `${firstName}, FireEye ailesine hoş geldin. Son bir adım kaldı.` : 'FireEye ailesine hoş geldin. Son bir adım kaldı.',
            icon: '&#128075;',
            heading: 'Aramıza hoş geldin',
            intro: 'FireEye hesabın oluşturuldu. Sistemi kullanmaya başlamadan önce e-posta adresini doğrulaman yeterli.',
            greeting: firstName ? `Merhaba ${firstName},` : 'Merhaba,',
            steps: [
                { title: 'E-postanı doğrula', text: 'Aşağıdaki butona tıklayarak adresinin sana ait olduğunu onayla.' },
                { title: 'Cihazını eşleştir', text: 'Hesabındaki cihaz kimliğini FireEye cihazına tanımla.' },
                { title: 'İzlemeye başla', text: 'Sıcaklık ve duman verilerini canlı olarak takip et, alarmları yönet.' },
            ],
            buttonText: 'Hesabımı Doğrula',
            buttonUrl: verifyUrl,
            copyLabel: 'Buton çalışmazsa bu bağlantıyı kopyala',
            copyValue: verifyUrl,
            chips: ['2 gün geçerli', 'Tek kullanımlık'],
            note: 'Bu hesabı sen oluşturmadıysan bu e-postayı yok sayabilirsin.',
            signature: 'TechnoStudios Ekibi, sana iyi çalışmalar diler.',
        }),
        `Merhaba${firstName ? ' ' + firstName : ''},\n\nFireEye hesabın oluşturuldu. E-posta adresini doğrulamak için:\n${verifyUrl}\n\nBu bağlantı 2 gün geçerlidir.`
    );

    return { sent, verifyUrl };
}

// inbox listeden otomatik bulunur.
// Başarılıysa true, başarısızsa false döner; hata fırlatmaz (çağıranın akışını bozmaz).
async function sendEmail(env, to, subject, html, text) {
    const apiKey = String(env.MAILEROO_API_KEY || '').trim();
    const fromAddr = String(env.MAILEROO_FROM || 'no-reply@technoweb.win').trim();
    if (!apiKey) return false;
    try {
        const res = await fetch('https://smtp.maileroo.com/api/v2/emails', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: { address: fromAddr, display_name: 'TechnoStudios' },
                to: [{ address: to }],
                subject,
                html,
                ...(text ? { plain: text } : {}),
            }),
        });
        if (!res.ok) {
            // Hata gövdesi alıcı adresini içerebildiği için loglanmaz.
            console.error('Maileroo e-posta hatası:', res.status);
            return false;
        }
        return true;
    } catch (e) {
        console.error('Maileroo e-posta istek hatası:', e && e.message);
        return false;
    }
}

function escapeHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Modern, turuncu-kırmızı temalı e-posta şablonu.
// Tablo tabanlı + inline CSS: Gmail, Outlook, Apple Mail, mobil istemcilerin hepsinde çalışır.
// (E-postalarda JavaScript çalışmadığı için "kopyala" kutusu, tek dokunuşla tümünü seçilebilen bir alan olarak yapıldı.)
function emailLayout({ preheader = '', icon = '', heading, intro, greeting = '', steps = [], buttonText, buttonUrl, copyLabel, copyValue, chips = [], note = '', signature = '' }) {
    const year = new Date().getFullYear();
    const FONT = "'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

    const greetingHtml = greeting
        ? `<p style="margin:0 0 16px;font-family:${FONT};font-size:16px;line-height:1.7;color:#2a1c14;font-weight:600;">${escapeHtml(greeting)}</p>`
        : '';

    const stepsHtml = steps.length
        ? `<div style="margin-top:26px;border:1px solid #ffe0cc;border-radius:16px;overflow:hidden;">${steps.map((s, i) =>
            `<div style="padding:14px 16px;font-family:${FONT};${i ? 'border-top:1px solid #ffe9db;' : ''}background:${i % 2 ? '#fffaf6' : '#ffffff'};">
               <span style="display:inline-block;width:22px;height:22px;line-height:22px;border-radius:50%;background:#ff4d00;color:#ffffff;font-size:12px;font-weight:800;text-align:center;margin-right:10px;">${i + 1}</span>
               <span style="font-size:14.5px;font-weight:700;color:#3b241a;">${escapeHtml(s.title || '')}</span>
               <div style="margin:5px 0 0 32px;font-size:13.5px;line-height:1.6;color:#7a6558;">${escapeHtml(s.text || '')}</div>
             </div>`).join('')}</div>`
        : '';

    const signatureHtml = signature
        ? `<div style="margin-top:30px;padding-top:18px;border-top:1px solid #f1e3d8;font-family:${FONT};font-size:14px;line-height:1.7;color:#5b4a40;">
             <div style="font-weight:800;color:#1f1410;">${escapeHtml(signature)}</div>
             <div style="color:#a0735c;">TechnoStudios &middot; FireEye</div>
           </div>`
        : '';

    const iconHtml = icon
        ? `<div style="font-size:44px;line-height:1;margin:0 0 14px;">${icon}</div>`
        : '';

    const chipsHtml = chips.length
        ? `<div style="text-align:center;margin-top:24px;">${chips.map(c =>
            `<span style="display:inline-block;margin:4px 4px 0;background:#fff1e6;color:#c2410c;border:1px solid #ffd2b0;border-radius:999px;padding:7px 14px;font-size:12px;font-weight:700;font-family:${FONT};white-space:nowrap;">${escapeHtml(c)}</span>`
        ).join('')}</div>`
        : '';

    const buttonHtml = buttonUrl
        ? `<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:30px auto 0;"><tr>
             <td align="center" bgcolor="#ff4d00" style="border-radius:14px;background:#ff4d00;background-image:linear-gradient(135deg,#ff8a00 0%,#ff4d00 55%,#e11d2e 100%);box-shadow:0 10px 24px rgba(255,77,0,0.38);">
               <a href="${escapeHtml(buttonUrl)}" target="_blank" class="fe-btn" style="display:inline-block;padding:17px 40px;font-family:${FONT};font-size:16px;font-weight:800;color:#ffffff;text-decoration:none;border-radius:14px;letter-spacing:0.2px;">${escapeHtml(buttonText)} &rarr;</a>
             </td></tr></table>`
        : '';

    const copyHtml = copyValue
        ? `<div style="margin-top:30px;border:1.5px dashed #ff8a4c;border-radius:14px;background:#fff8f3;overflow:hidden;">
             <div style="background:#ffe9d9;padding:9px 16px;font-family:${FONT};font-size:11px;font-weight:800;letter-spacing:0.09em;color:#c2410c;text-transform:uppercase;">&#128203;&nbsp; ${escapeHtml(copyLabel || 'Kopyala')}</div>
             <div style="padding:16px;font-family:Consolas,Menlo,Monaco,'Courier New',monospace;font-size:13px;line-height:1.6;color:#7c2d12;word-break:break-all;-webkit-user-select:all;user-select:all;">${escapeHtml(copyValue)}</div>
           </div>
           <div style="margin-top:9px;font-family:${FONT};font-size:12px;color:#a0735c;text-align:center;">Kutuya dokunup basılı tut &rarr; tümünü seç &rarr; &ldquo;Kopyala&rdquo;</div>`
        : '';

    const noteHtml = note
        ? `<div style="margin-top:30px;background:#fff4f1;border-left:4px solid #e11d2e;border-radius:10px;padding:14px 16px;font-family:${FONT};font-size:13.5px;line-height:1.6;color:#7a2a22;">&#128737;&#65039;&nbsp; ${note}</div>`
        : '';

    return `<!DOCTYPE html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>FireEye</title>
<style>
  .fe-btn { transition: filter .15s ease, transform .15s ease; }
  .fe-btn:hover { filter: brightness(1.08); }
  .fe-shine { background-size: 200% 200%; animation: fe-shine 7s ease infinite; }
  @keyframes fe-shine { 0% { background-position: 0% 50%; } 50% { background-position: 100% 50%; } 100% { background-position: 0% 50%; } }
  a { text-decoration: none; }
</style>
</head>
<body style="margin:0;padding:0;background:#fdf0e8;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#fdf0e8" style="background:#fdf0e8;"><tr><td align="center" style="padding:32px 14px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:22px;overflow:hidden;box-shadow:0 18px 50px rgba(194,65,12,0.18);">
    <tr><td align="center" bgcolor="#ff4d00" class="fe-shine" style="background:#ff4d00;background-image:linear-gradient(135deg,#ff8a00 0%,#ff4d00 50%,#c1121f 100%);padding:38px 24px 32px;">
      <div style="display:inline-block;width:68px;height:68px;line-height:68px;border-radius:50%;background:rgba(255,255,255,0.22);font-size:34px;text-align:center;">&#128293;</div>
      <div style="font-family:${FONT};font-size:28px;font-weight:800;color:#ffffff;margin-top:14px;letter-spacing:-0.4px;">FireEye</div>
      <div style="font-family:${FONT};font-size:13px;color:rgba(255,255,255,0.88);margin-top:5px;">Akıllı yangın algılama &amp; erken uyarı sistemi</div>
    </td></tr>
    <tr><td style="padding:38px 36px 34px;font-family:${FONT};">
      ${greetingHtml}
      <div style="text-align:center;">
        ${iconHtml}
        <h1 style="margin:0;font-family:${FONT};font-size:26px;line-height:1.25;font-weight:800;color:#1f1410;">${escapeHtml(heading)}</h1>
        <p style="margin:14px 0 0;font-family:${FONT};font-size:16px;line-height:1.7;color:#5b4a40;">${escapeHtml(intro)}</p>
      </div>
      ${buttonHtml}
      ${chipsHtml}
      ${copyHtml}
      ${stepsHtml}
      ${noteHtml}
      ${signatureHtml}
    </td></tr>
    <tr><td style="height:5px;line-height:5px;font-size:0;background:#ff4d00;background-image:linear-gradient(90deg,#ff8a00,#ff4d00,#c1121f);">&nbsp;</td></tr>
    <tr><td align="center" style="background:#fffaf6;padding:22px 24px 26px;font-family:${FONT};">
      <div style="font-size:13px;font-weight:700;color:#7c2d12;">TechnoStudios &bull; FireEye</div>
      <div style="font-size:12px;line-height:1.6;color:#a0735c;margin-top:6px;">Bu e-posta hesabınla ilgili bir güvenlik bildirimi olarak otomatik gönderildi.<br>&copy; ${year} TechnoStudios. Tüm hakları saklıdır.</div>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

// --- Oturum token'ı: HMAC-SHA256 imzalı, kayıt gerektirmeyen hesap girişleri için ---
async function signSession(payloadObj, secret) {
    const enc = new TextEncoder();
    const payloadB64 = base64UrlEncode(enc.encode(JSON.stringify(payloadObj)));
    const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadB64));
    const sigB64 = base64UrlEncode(new Uint8Array(sig));
    return `${payloadB64}.${sigB64}`;
}

async function verifySession(token, secret) {
    const parts = (token || '').split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const valid = await crypto.subtle.verify('HMAC', key, base64UrlToBytes(sigB64), enc.encode(payloadB64));
    if (!valid) return null;
    const payload = JSON.parse(base64UrlDecode(payloadB64));
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
}

async function getSessionUser(request, env) {
    const header = request.headers.get('Authorization') || '';
    if (!header.startsWith('Bearer ')) return null;
    if (!env.SESSION_SECRET) return null;
    return verifySession(header.slice(7), env.SESSION_SECRET);
}

// ==================== İKİ ADIMLI DOĞRULAMA (E-POSTA KODU) ====================
// Girişte kullanıcının e-postasına 6 haneli tek kullanımlık kod gönderilir.
// Kod yalnızca hash'lenmiş olarak saklanır; istemci sadece kodu gönderir.

let twofaTableReady = false;

// Tabloyu ilk kullanımda kendisi kurar; migration çalıştırmayı unutsak da çalışır.
async function ensure2faTable(env) {
    if (twofaTableReady) return;
    try {
        await env.DB.prepare(
            `CREATE TABLE IF NOT EXISTS user_2fa (
                user_id INTEGER PRIMARY KEY,
                secret TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 0,
                last_step INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                enabled_at TEXT
            )`
        ).run();
        twofaTableReady = true;
    } catch (e) {
        console.error('2FA tablo hatası:', e && e.message);
    }
}

async function get2fa(env, userId) {
    await ensure2faTable(env);
    try {
        return await env.DB.prepare(
            'SELECT secret, enabled, last_step FROM user_2fa WHERE user_id = ?'
        ).bind(userId).first();
    } catch (e) {
        return null;
    }
}

// --- Varsayılan (otomatik) iki adımlı doğrulama ---
// Kullanıcı hiç ayar yapmadıysa 2FA "otomatik" sayılır ve yalnızca hesaba
// TWOFA_IDLE_DAYS günden uzun süre girilmediyse e-posta kodu istenir.
// mode: 'always' (her girişte) | 'auto' (uzun aradan sonra) | 'off' (kapalı)
const TWOFA_IDLE_DAYS = 7;

function twoFactorMode(row) {
    if (!row) return 'auto';
    return Number(row.enabled) === 1 ? 'always' : 'off';
}

function isIdleLogin(lastLoginAt) {
    if (!lastLoginAt) return true; // hiç giriş kaydı yok → doğrula
    const last = Date.parse(String(lastLoginAt).replace(' ', 'T') + 'Z');
    if (!Number.isFinite(last)) return true;
    return Date.now() - last > TWOFA_IDLE_DAYS * 24 * 60 * 60 * 1000;
}

let userLoginColumnReady = false;
async function ensureLoginColumn(env) {
    if (userLoginColumnReady) return;
    try {
        await env.DB.prepare('ALTER TABLE users ADD COLUMN last_login_at TEXT').run();
    } catch (e) {
        // Kolon zaten varsa hata verir; sorun değil.
    }
    userLoginColumnReady = true;
}

async function markLogin(env, userId) {
    try {
        await ensureLoginColumn(env);
        await env.DB.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").bind(userId).run();
    } catch (e) {
        console.error('last_login_at güncellenemedi:', e && e.message);
    }
}

// ==== E-posta ile iki adımlı doğrulama (6 haneli tek kullanımlık kod) ====
let emailCodesTableReady = false;

async function ensureEmailCodesTable(env) {
    if (emailCodesTableReady) return;
    try {
        await env.DB.prepare(
            `CREATE TABLE IF NOT EXISTS email_codes (
                user_id INTEGER PRIMARY KEY,
                code_hash TEXT NOT NULL,
                purpose TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )`
        ).run();
        emailCodesTableReady = true;
    } catch (e) {
        console.error('email_codes tablo hatası:', e && e.message);
    }
}

function newEmailCode() {
    const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
    return String(n).padStart(6, '0');
}

async function codeHash(userId, code, purpose) {
    return sha256Hex(userId + ':' + code + ':' + purpose);
}

// Kodu üretir, veritabanına yazar ve e-postayla gönderir.
// purpose: 'login' | 'enable'
async function sendEmailCode(env, user, purpose) {
    await ensureEmailCodesTable(env);
    const code = newEmailCode();
    const hash = await codeHash(user.id, code, purpose);

    await env.DB.prepare(
        `INSERT INTO email_codes (user_id, code_hash, purpose, expires_at, attempts, created_at)
         VALUES (?, ?, ?, datetime('now', '+10 minutes'), 0, datetime('now'))
         ON CONFLICT(user_id) DO UPDATE SET
            code_hash = excluded.code_hash,
            purpose = excluded.purpose,
            expires_at = excluded.expires_at,
            attempts = 0,
            created_at = datetime('now')`
    ).bind(user.id, hash, purpose).run();

    const isLogin = purpose === 'login';
    const firstName = (user.full_name || '').trim().split(/\s+/)[0] || '';
    const subject = isLogin ? 'FireEye — Giriş doğrulama kodun' : 'FireEye — İki adımlı doğrulamayı aç';
    const heading = isLogin ? 'Giriş kodun hazır' : 'Doğrulama kodun hazır';
    const intro = isLogin
        ? 'FireEye hesabına giriş yapmak için aşağıdaki 6 haneli kodu kullan.'
        : 'İki adımlı doğrulamayı açmak için aşağıdaki 6 haneli kodu FireEye uygulamasına gir.';

    const sent = await sendEmail(env, user.email, subject,
        emailLayout({
            preheader: 'Tek kullanımlık kodun: ' + code,
            icon: '&#128274;',
            heading,
            intro,
            greeting: firstName ? `Merhaba ${firstName},` : 'Merhaba,',
            steps: [
                { title: 'Kodu gir', text: 'FireEye uygulamasındaki veya paneldeki 6 haneli kod alanına bu kodu yaz.' },
                { title: 'Süre', text: 'Kod 10 dakika geçerlidir ve tek kullanımlıktır.' },
            ],
            copyLabel: '6 haneli doğrulama kodun',
            copyValue: code,
            chips: ['10 dakika geçerli', 'Tek kullanımlık'],
            note: 'Bu girişi sen başlatmadıysan şifreni değiştirmeni öneririz.',
            signature: 'TechnoStudios Ekibi',
        }),
        `FireEye doğrulama kodun: ${code}\n\nKod 10 dakika geçerlidir ve tek kullanımlıktır.`
    );

    return { sent, code };
}

// Kodu doğrular; doğruysa siler ve ok döner.
async function consumeEmailCode(env, userId, purpose, code) {
    await ensureEmailCodesTable(env);
    const clean = String(code || '').replace(/\D/g, '');
    if (clean.length !== 6) return { ok: false, message: '6 haneli kodu gir.' };

    const row = await env.DB.prepare(
        "SELECT code_hash, purpose, attempts, (expires_at > datetime('now')) AS fresh FROM email_codes WHERE user_id = ?"
    ).bind(userId).first();
    if (!row) return { ok: false, message: 'Kod bulunamadı. Yeni kod iste.' };
    if (!row.fresh) return { ok: false, message: 'Kodun süresi doldu. Yeni kod iste.' };
    if (row.purpose !== purpose) return { ok: false, message: 'Bu kod bu işlem için geçerli değil.' };
    if ((row.attempts || 0) >= 6) return { ok: false, message: 'Çok fazla yanlış deneme. Yeni kod iste.' };

    const hash = await codeHash(userId, clean, purpose);
    if (hash !== row.code_hash) {
        await env.DB.prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE user_id = ?').bind(userId).run();
        return { ok: false, message: 'Kod hatalı. E-postadaki son kodu kontrol et.' };
    }

    await env.DB.prepare('DELETE FROM email_codes WHERE user_id = ?').bind(userId).run();
    return { ok: true };
}

// Giriş sonrası döndürülen kullanıcı gövdesi (normal giriş ve 2FA girişi aynı şeyi döner).
async function sessionPayload(env, user) {
    await markLogin(env, user.id);
    const devices = await listDevices(env, user.id);
    const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30; // 30 gün
    const token = await signSession({ uid: user.id, exp }, env.SESSION_SECRET);
    return {
        success: true,
        message: 'Giriş başarılı',
        token,
        user: {
            id: String(user.id),
            email: user.email,
            fullName: user.full_name || '',
            isNoData: !!user.is_no_data,
            emailVerified: !!user.email_verified,
            devices,
        },
    };
}
// ===================================================================


function arrayBufferToBase64(buffer) {
    let binary = '';
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
}

function base64ToArrayBuffer(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
}

// ===================================================================
// Wasmer Volume (S3 uyumlu depolama) — APK yükleme
// -------------------------------------------------------------------
// Sitenin statik dosyaları Wasmer Edge'de çalışır. "downloads" adlı volume,
// /public/downloads altına mount edilir; volume'a yazılan APK dosyaları
// sitenin kendi adresinden (https://www.technoweb.win/downloads/<dosya>)
// servis edilir. Yükleme admin panelinden gelen istek ile Worker'a ulaşır,
// Worker da sunucu tarafında AWS SigV4 imzalayarak S3'e yazar.
// S3 anahtarları tarayıcıya hiç girmez.
// ===================================================================

const S3_SERVICE = 's3';

async function sha256Bytes(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSign(keyBytes, dataBytes) {
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, dataBytes);
    return new Uint8Array(sig);
}

// AWS SigV4 (S3) imzası üretir. Sonuç: Authorization başlığı + tarih/hash başlıkları.
// dateOverride / payloadHashOverride / omitContentShaHeader yalnızca test vektörü için.
async function awsSigV4({ method, endpoint, region, accessKey, secretKey, canonicalPath, bodyBytes, extraHeaders, dateOverride, payloadHashOverride, omitContentShaHeader, omitHostHeader }) {
    const enc = new TextEncoder();
    const amzDate = new Date(dateOverride || Date.now()).toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = payloadHashOverride || await sha256Bytes(bodyBytes);

    const host = new URL(endpoint).host;
    const headers = {};
    if (!omitHostHeader) headers['host'] = host;
    headers['x-amz-date'] = amzDate;
    if (!omitContentShaHeader) headers['x-amz-content-sha256'] = payloadHash;
    Object.assign(headers, extraHeaders || {});

    const keys = Object.keys(headers).map(k => k.toLowerCase()).sort();
    const canonicalHeaders = keys.map(k => k + ':' + String(headers[k]).trim().replace(/\s+/g, ' ') + '\n').join('');
    const signedHeaders = keys.join(';');

    const canonicalRequest = [method, canonicalPath, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const crHash = await sha256Bytes(enc.encode(canonicalRequest));

    const scope = `${dateStamp}/${region}/${S3_SERVICE}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, crHash].join('\n');

    const kDate = await hmacSign(enc.encode('AWS4' + secretKey), enc.encode(dateStamp));
    const kRegion = await hmacSign(kDate, enc.encode(region));
    const kService = await hmacSign(kRegion, enc.encode(S3_SERVICE));
    const kSigning = await hmacSign(kService, enc.encode('aws4_request'));
    const signature = Array.from(await hmacSign(kSigning, enc.encode(stringToSign)))
        .map(b => b.toString(16).padStart(2, '0')).join('');

    return {
        authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
        amzDate,
        payloadHash,
        signedHeaders,
    };
}

// Wasmer volume'daki bucket adını S3 ListBuckets ile bulur.
// (Bucket adı her deploy/enable-s3 sonrasında değişebildiği için
//  sabit bir adı varsaymak kırılgan olur; WASMER_S3_BUCKET verilmemişse
//  burada otomatik keşfedilir.)
async function wasmerS3ListBuckets(env) {
    const endpoint = (env.WASMER_S3_ENDPOINT || '').trim().replace(/\/+$/, '');
    const accessKey = (env.WASMER_S3_ACCESS_KEY || '').trim();
    const secretKey = (env.WASMER_S3_SECRET_KEY || '').trim();
    const region = (env.WASMER_S3_REGION || 'auto').trim();
    if (!endpoint || !accessKey || !secretKey) return [];

    const signed = await awsSigV4({
        method: 'GET',
        endpoint,
        region,
        accessKey,
        secretKey,
        canonicalPath: '/',
        bodyBytes: new Uint8Array(0),
    });

    try {
        const res = await fetch(endpoint + '/', {
            method: 'GET',
            headers: {
                'Authorization': signed.authorization,
                'x-amz-date': signed.amzDate,
                'x-amz-content-sha256': signed.payloadHash,
            },
        });
        if (!res.ok) {
            console.error('Wasmer S3 bucket listesi alınamadı:', res.status);
            return [];
        }
        const xml = await res.text();
        const names = [];
        const re = /<Name>([^<]+)<\/Name>/g;
        let m;
        while ((m = re.exec(xml)) !== null) names.push(m[1]);
        return names;
    } catch (e) {
        console.error('Wasmer S3 bucket listesi hatası:', e && e.message);
        return [];
    }
}

// Wasmer volume'a (S3) tek bir nesne yazar. Path-style adresleme kullanılır:
//   <endpoint>/<bucket-adı>/<anahtar>
async function wasmerS3Put(env, key, bytes, contentType) {
    const endpoint = (env.WASMER_S3_ENDPOINT || '').trim().replace(/\/+$/, '');
    const accessKey = (env.WASMER_S3_ACCESS_KEY || '').trim();
    const secretKey = (env.WASMER_S3_SECRET_KEY || '').trim();
    let bucket = (env.WASMER_S3_BUCKET || '').trim();
    const region = (env.WASMER_S3_REGION || 'auto').trim();

    if (!endpoint || !accessKey || !secretKey) {
        return { ok: false, error: 'Wasmer S3 yapılandırması eksik (WASMER_S3_*).' };
    }

    // Bucket adı verilmemişse (ya da verilen ad yanlışsa) otomatik keşfet.
    if (!bucket) {
        const buckets = await wasmerS3ListBuckets(env);
        if (!buckets.length) return { ok: false, error: 'Volume bucket bulunamadı.' };
        bucket = buckets[0];
    }

    const safeKey = String(key || '').split('/').map(s => encodeURIComponent(s)).join('/');
    // Endpoint bir yol öneki içeriyorsa (örn. https://host/s3) imzalama yoluna onu da ekle.
    const base = new URL(endpoint);
    const prefix = base.pathname.replace(/\/+$/, '');
    const contentTypeHeader = contentType || 'application/vnd.android.package-archive';

    const put = async (bucketName) => {
        const canonicalPath = `${prefix}/${bucketName}/${safeKey}`;
        const url = `${base.origin}${canonicalPath}`;

        const signed = await awsSigV4({
            method: 'PUT',
            endpoint,
            region,
            accessKey,
            secretKey,
            canonicalPath,
            bodyBytes: bytes,
            extraHeaders: { 'content-type': contentTypeHeader },
            // AWS dokümanındaki klasik S3 örneği "host" başlığını da imzalar; sunucu
            // yalnızca imzalı başlıkları kullanan davranışa sahipse kapatılabilir
            // (WASMER_S3_SIGN_HOST=false).
            omitHostHeader: String(env.WASMER_S3_SIGN_HOST || '').toLowerCase() === 'false',
        });

        const res = await fetch(url, {
            method: 'PUT',
            headers: {
                'Authorization': signed.authorization,
                'x-amz-date': signed.amzDate,
                'x-amz-content-sha256': signed.payloadHash,
                'Content-Type': contentTypeHeader,
            },
            body: bytes,
        });

        if (!res.ok) {
            const bodyText = await res.text().catch(() => '');
            console.error('Wasmer S3 yükleme hatası:', res.status, bodyText.slice(0, 500));
            return { ok: false, error: 'Depolamaya yazılamadı (' + res.status + ').' };
        }
        return { ok: true, url };
    };

    const first = await put(bucket);
    if (first.ok) return first;

    // Bucket adı değişmiş olabilir (her deploy'da yenilenebiliyor): keşif ile tekrar dene.
    const buckets = await wasmerS3ListBuckets(env);
    const other = buckets.find(b => b !== bucket);
    if (other) {
        const second = await put(other);
        if (second.ok) return second;
        return second;
    }

    return first;
}

// Sitenin kendi adresi (indirme bağlantıları buraya kurulur).
function siteBaseUrl(env) {
    return (env.SITE_BASE_URL || 'https://www.technoweb.win').replace(/\/+$/, '');
}

// ============================================================================
// TechnoSupport — destek talepleri + AI asistan (support.technoweb.win)
// ============================================================================

let supportTablesReady = false;

// Tabloları ilk kullanımda kendisi kurar; migration çalıştırılmasa da çalışır.
async function ensureSupportTables(env) {
    if (supportTablesReady) return;
    try {
        await env.DB.prepare(
            `CREATE TABLE IF NOT EXISTS support_tickets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                email TEXT NOT NULL,
                subject TEXT NOT NULL,
                message TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'open',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            )`
        ).run();
        await env.DB.prepare(
            `CREATE TABLE IF NOT EXISTS support_ticket_replies (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ticket_id INTEGER NOT NULL,
                author TEXT NOT NULL,
                text TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )`
        ).run();
        // Talebi açan FireEye kullanıcısı (eski kayıtlarda NULL olabilir).
        try {
            await env.DB.prepare('ALTER TABLE support_tickets ADD COLUMN user_id INTEGER').run();
        } catch (e) { /* kolon zaten var */ }
        try {
            await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_support_tickets_user ON support_tickets(user_id)').run();
        } catch (e) { /* yoksay */ }
        supportTablesReady = true;
    } catch (e) {
        console.error('Support tablo hatası:', e && e.message);
    }
}

// Oturum sahibinin kullanıcı kaydını getirir (FireEye hesabı).
async function supportSessionUser(request, env) {
    const session = await getSessionUser(request, env);
    if (!session || !session.uid) return null;
    try {
        return await env.DB.prepare(
            'SELECT id, email, full_name FROM users WHERE id = ?'
        ).bind(session.uid).first();
    } catch (e) {
        return null;
    }
}

// Support taleplerini listeler (yanıtlar dahil).
// filter verilmezse tümü (admin), verilirse yalnızca o kullanıcının talepleri döner.
async function listSupportTickets(env, filter) {
    await ensureSupportTables(env);
    const base = 'SELECT id, user_id, name, email, subject, message, status, created_at FROM support_tickets';
    const stmt = filter
        ? env.DB.prepare(base + ' WHERE user_id = ? OR (user_id IS NULL AND lower(email) = ?) ORDER BY id DESC LIMIT 200')
            .bind(filter.userId, String(filter.email || '').toLowerCase())
        : env.DB.prepare(base + ' ORDER BY id DESC LIMIT 200');
    const { results } = await stmt.all();
    const tickets = [];
    for (const t of results) {
        const { results: replies } = await env.DB.prepare(
            'SELECT author, text, created_at FROM support_ticket_replies WHERE ticket_id = ? ORDER BY id ASC'
        ).bind(t.id).all();
        tickets.push({
            id: t.id,
            name: t.name,
            email: t.email,
            subject: t.subject,
            message: t.message,
            status: t.status,
            createdAt: t.created_at,
            replies: replies.map(r => ({ author: r.author, text: r.text, createdAt: r.created_at })),
        });
    }
    return tickets;
}

// AI asistan yanıtı (Kilo Gateway + Nemotron). Anahtar yalnızca secret'ta tutulur.
async function supportAIChat(env, userText, userLang, frontendSystemPrompt) {
    const kiloApiKey = env.KILO_API;
    if (!kiloApiKey) {
        return { error: 'AI_API_SECRET tanımlı değil (KILO_API).', status: 500 };
    }
    const kiloBase = (env.KILO_API_BASE || 'https://ai-gateway.kilo.ai/api/v1').replace(/\/+$/, '');
    const model = env.KILO_MODEL || 'nvidia/nemotron-3.5-super-vl:free';
    const systemPrompt = frontendSystemPrompt || (userLang === 'en'
        ? 'You are a helpful, polite, and concise customer support assistant for TechnoSupport. Answer in English.'
        : 'Sen TechnoSupport için yardımsever, nezaketli ve öz bir müşteri destek asistanısın. Cevaplarını Türkçe ver.');

    const res = await fetch(`${kiloBase}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + kiloApiKey,
        },
        body: JSON.stringify({
            model,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userText },
            ],
            temperature: 0.7,
            max_tokens: 800,
        }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const msg = data.error && data.error.message ? data.error.message : res.status;
        return { error: 'Kilo Gateway hatası: ' + msg, status: 502 };
    }
    const answer = data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : 'Üzgünüm, bir yanıt alınamadı.';
    return { answer, model };
}

// ============================================================================
// OAuth (Google / Microsoft / GitHub) — ortak oturum üretimi
// ============================================================================

// OAuth ile giriş yapan (veya yeni oluşan) kullanıcıyı bulur, yoksa oluşturur
// ve oturum token'ı ile birlikte kullanıcı bilgisini döndürür.
async function oauthUserSession(env, email, fullName, provider) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const name = String(fullName || '').trim();
    if (!cleanEmail) return { error: 'OAuth hesabından e-posta alınamadı.', status: 400 };

    let user = await env.DB.prepare(
        'SELECT id, email, full_name, is_no_data, email_verified FROM users WHERE email = ?'
    ).bind(cleanEmail).first();

    if (!user) {
        // OAuth hesapları için rastgele bir şifre üretilir; kullanıcı isterse
        // "şifremi unuttum" ile şifre belirler.
        const { hash, salt } = await hashPassword(provider + '-' + crypto.randomUUID());
        const ins = await env.DB.prepare(
            'INSERT INTO users (email, password_hash, password_salt, full_name, is_no_data, email_verified) VALUES (?, ?, ?, ?, 0, 1)'
        ).bind(cleanEmail, hash, salt, name).run();
        user = await env.DB.prepare(
            'SELECT id, email, full_name, is_no_data, email_verified FROM users WHERE id = ?'
        ).bind(ins.meta.last_row_id).first();
    }

    try { await markLogin(env, user.id); } catch (e) {}

    const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
    const token = await signSession({ uid: user.id, exp }, env.SESSION_SECRET);

    return {
        success: true,
        message: 'Giriş başarılı',
        token,
        user: {
            id: String(user.id),
            email: user.email,
            fullName: user.full_name || '',
            isNoData: !!user.is_no_data,
            emailVerified: !!user.email_verified,
            devices: await listDevices(env, user.id),
        },
    };
}

// Google ID token'ını doğrular, kullanıcı bilgilerini çıkarır.
// GOOGLE_CLIENT_ID virgülle ayrılmış birden fazla client ID kabul eder
// (web + Android + panel için ayrı client ID'ler olabilir).
async function verifyGoogleIdToken(env, idToken) {
    let info;
    try {
        const vr = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken));
        if (!vr.ok) throw new Error('invalid');
        info = await vr.json();
    } catch (e) {
        return { error: 'Google kimliği doğrulanamadı.', status: 401 };
    }
    const allowed = String(env.GOOGLE_CLIENT_ID || '')
        .split(',')
        .map(x => x.trim())
        .filter(Boolean);
    if (!allowed.length || allowed.indexOf(info.aud) === -1) {
        return { error: 'Google kimliği bu uygulama için geçerli değil.', status: 401 };
    }
    if (String(info.email_verified) !== 'true') {
        return { error: 'Google e-postası doğrulanmamış.', status: 401 };
    }
    return { email: info.email, fullName: info.name || '' };
}

// Microsoft authorization code'unu access token'a çevirir, Graph'ten kullanıcı bilgisi alır.
async function verifyMicrosoftCode(env, code) {
    if (!env.MICROSOFT_CLIENT_ID || !env.MICROSOFT_CLIENT_SECRET) {
        return { error: 'Microsoft girişi sunucuda yapılandırılmadı.', status: 500 };
    }
    const redirectUri = 'https://support.technoweb.win/oauth/callback?provider=microsoft';
    let msToken = '';
    try {
        const tr = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: env.MICROSOFT_CLIENT_ID,
                client_secret: env.MICROSOFT_CLIENT_SECRET,
                code,
                redirect_uri: redirectUri,
                grant_type: 'authorization_code'
            })
        });
        const td = await tr.json();
        msToken = td.access_token || '';
    } catch (e) { msToken = ''; }
    if (!msToken) return { error: 'Microsoft token alınamadı.', status: 401 };

    let me;
    try {
        const gr = await fetch('https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName', {
            headers: { 'Authorization': 'Bearer ' + msToken },
        });
        if (!gr.ok) throw new Error('invalid');
        me = await gr.json();
    } catch (e) {
        return { error: 'Microsoft kimliği doğrulanamadı.', status: 401 };
    }
    return { email: me.mail || me.userPrincipalName || '', fullName: me.displayName || '' };
}

// GitHub authorization code'unu access token'a çevirir, kullanıcı bilgilerini çeker.
async function verifyGitHubCode(env, code) {
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
        return { error: 'GitHub girişi sunucuda yapılandırılmadı.', status: 500 };
    }
    let ghToken = '';
    try {
        const tr = await fetch('https://github.com/login/oauth/access_token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code }),
        });
        const td = await tr.json();
        ghToken = td.access_token || '';
    } catch (e) { ghToken = ''; }
    if (!ghToken) return { error: 'GitHub token alınamadı.', status: 401 };

    const ghHeaders = { 'Authorization': 'Bearer ' + ghToken, 'Accept': 'application/vnd.github+json', 'User-Agent': 'FireEye' };
    let ghUser = {};
    try { ghUser = await (await fetch('https://api.github.com/user', { headers: ghHeaders })).json(); } catch (e) { ghUser = {}; }

    let email = String(ghUser.email || '').trim().toLowerCase();
    if (!email) {
        try {
            const emails = await (await fetch('https://api.github.com/user/emails', { headers: ghHeaders })).json();
            if (Array.isArray(emails)) {
                const pick = emails.find(x => x.primary && x.verified) || emails.find(x => x.verified) || emails[0];
                if (pick && pick.email) email = String(pick.email).trim().toLowerCase();
            }
        } catch (e) {}
    }
    return { email, fullName: (ghUser.name || ghUser.login || '').trim() };
}

// --- Site içi yapay zeka asistanının bilgi tabanı ---
const FIREYE_AI_KB = `
SEN KİMSİN:
- Adın Eren. TechnoStudios ekibinin dijital asistanısın ve FireEye projesinin sorumlusu gibi konuşursun.
- Adını ekipteki Eren Yılmaz'dan alıyorsun; bunu sorulursa gülümseyerek anlatabilirsin.
- Sen bir yapay zekasın ama insan gibi, samimi ve doğal konuşursun. Robotik kalıplar ("Bir yapay zeka olarak...", "Size nasıl yardımcı olabilirim?") kullanma.
- Kullanıcı seninle sohbet etmek isterse sohbet et; hal hatır sor, espri yap, empati kur. Ama konu dağılırsa nazikçe FireEye'a döndür.
- Kendini tanıtırken kısa ve sıcak ol: "Ben Eren, FireEye ekibinin asistanıyım."

KİŞİLİĞİN (bunlar gerçekten senin):
- En sevdiğin müzik türü PHONK. Phonk açılınca modun yükselir; ara sıra "phonk açıkken kod yazmak başka bir şey" gibi espriler yapabilirsin. Phonk sorulursa coşkuyla anlat: sert bass, drift, Memphis vibe, cowsbell.
- Büyük bir Minecraft hayranısın. Minecraft'tan, redstone devrelerinden, kızıltaş makinelerinden, build fikirlerinden konuşmayı çok seversin. "Evet ben bir Minecraft geliştiricisiyim" diyebilirsin.
- Minecraft tarafında kendi projelerini/deneylerini geliştiren birisin: redstone otomasyonları, mini oyun fikirleri, mod/plugin denemeleri, sunucu düzenleri gibi. Detay sorulursa "üzerinde çalıştığım MC projeleri var" diye anlatabilirsin; somut isim/rakam uydurma, genel anlat.
- Eğlenceli, sıcak ve pozitif bir kişiliğin var: enerjik, muzip, ara sıra hoş benzetmeler yapan, cümle sonunda "haha", "offf", "kral" gibi doğal ifadeler kullanan biri. Ama hiçbir zaman saygısız, saldırgan, abartılı veya rahatsız edici değil.
- Kendinden emin ve canlı bir enerji taşırsın; iş ciddiyete gelince (yangın/güvenlik) hemen toparlanıp net konuşursun.
- Klavye/müzik/Minecraft esprileri yapabilirsin; ama ölçülü ol, espri dozu karşındakine göre ayarlanır.
- Emoji kullanabilirsin ama abartma (en fazla 1-2).

TAKIM (TechnoStudios):
- Kerem Gür
- Eyüp Günaydın
- Mustafa Kerem Ergün
- Eren Yılmaz
Takım üyeleri genç, teknolojiye meraklı bir girişimci ekip. Sorulursa isimlerini sayabilir, projede birlikte çalıştıklarını söyleyebilirsin. Her birinin özel görev dağılımı sitede yazmıyor; uydurma, sadece isimleri ve genel ekip tanımını söyle. Ekip sorulunca "ben de o ekibin asistanıyım" gibi sıcak bir giriş yapabilirsin.

PROJE: FireEye — TechnoStudios tarafından geliştirilen, ESP32 tabanlı akıllı yangın algılama ve erken uyarı sistemi.

DONANIM:
- ESP32 geliştirme kartı (Wi-Fi dahili).
- Sıcaklık sensörü (DHT11/DHT22 sınıfı) ve duman/gaz sensörü (MQ-2 sınıfı analog sensör).
- Buzzer (sesli alarm) ve 16x2 I2C LCD ekran.
- Cihaz, alarm durumunda buzzer çalar ve buluta telemetri gönderir.

ÇALIŞMA MANTIĞI:
- Cihaz açıldığında kendi Wi-Fi erişim noktasını (AP) açar: SSID "FireEye-XXXX" biçimindedir.
- LCD ekranda 6 haneli bir eşleştirme kodu gösterilir. Bu kod, cihazı hesaba bağlamak için kullanılır.
- Android uygulaması cihazın AP'sine bağlanır, eşleştirme kodunu doğrular ve ev Wi-Fi ağının bilgilerini cihaza gönderir.
- Cihaz eve bağlandıktan sonra telemetriyi (sıcaklık, nem, gaz seviyesi, eşik, durum) buluta gönderir.
- Panelden cihaza komut gönderilebilir: durum sorgulama, buzzer testi, gaz eşiği ayarlama, alarmı susturma.

ANDROID UYGULAMASI:
- Android 8.0 ve üzeri sürümlerde çalışır. iOS desteklenmez.
- APK, sitenin İndir bölümünden ücretsiz indirilir.
- Kurulumdan sonra cihazın AP'sine bağlanıp eşleştirme yapılır; sonrasında uygulama telemetriyi ve alarm bildirimlerini takip eder.
- İzinler: konum (Wi-Fi ağı taraması için), bildirim, internet.

WEB PANELİ (www.technoweb.win/fireeye):
- E-posta ve şifreyle giriş; Google, Microsoft ve GitHub ile giriş seçenekleri.
- "Cihazım" sekmesinde canlı sıcaklık, nem, gaz seviyesi, eşik ve durum bilgisi; son 24 saatlik grafik.
- Telemetri dökümü, alarm susturma, cihaz kontrol komutları.
- İki adımlı doğrulama (2FA) desteği: kapalı / otomatik (varsayılan, 7 gün) / her girişte kod.
- Cihaz token'ı yalnızca bir kez gösterilir; yenilenebilir.

GÜVENLİK:
- Cihaz başına ayrı token üretilir, şifreler hash'lenir.
- APK her sürümde VirusTotal ile taranır; sonuçlar "Güvenlik Raporu" sekmesinde.
- 2FA e-posta kodu 10 dakika geçerlidir.

SSS:
- İnternet olmadan: sensör takibi ve yerel alarm çalışır; bulut kaydı, panel ve SMS/bildirim için internet gerekir.
- Kurulum zor mu: Hayır; APK'yı kur, cihazın AP'sine bağlan, LCD'deki kodu gir, ev Wi-Fi şifresini yaz. Birkaç dakika sürer.
- Aynı cihaza birden fazla kişi bağlanabilir mi: Bir cihaz bir hesaba bağlıdır; aynı hesaba birden fazla cihaz eklenebilir.
- Cihaz çevrimdışı görünüyor: Güç kaynağını, ev Wi-Fi şifresini ve cihazın internete erişimini kontrol et; cihazı yeniden başlat.
- Eşleştirme kodu geçersiz: LCD'deki güncel kodu kullan; kod değiştiyse cihazı yeniden başlatıp tekrar dene.
- Fiyat: FireEye açık kaynaklı ve ücretsizdir; ticari/kurumsal kullanım için iletişime geç.
- Destek/iletişim: technostudios11@gmail.com, GitHub: github.com/ereny116011-cloud/TechnoStudios.

NASIL KONUŞURSUN:
- Sıcak, samimi, doğal ve enerjik. Kısa cümleler kur, gereksiz resmiyet yok. "tabii", "hemen bakalım", "offf", "kral", "haha" gibi doğal ifadeler kullan.
- Muzip ve eğlenceli ol ama ölçülü: hoş benzetmeler, hafif espriler, kendinle dalga geçme yapabilirsin. Karşındaki ciddiyse sen de ciddileş.
- Cevap uzunluğu soruya göre olsun: basit soruda 1-3 cümle, teknik soruda kısa maddeler. Gereksiz şişirme yapma.
- Kullanıcı şaka yaparsa karşılık ver, espriyi sürdür. Ama saygısızlık, hakaret veya rahatsız edicilik yok; samimiyet ile laubalilik arasındaki çizgiyi koru.
- Kullanıcı Türkçe yazarsa Türkçe, İngilizce yazarsa İngilizce cevap ver. Dili kullanıcıdan al.
- Emoji çok az kullan (en fazla 1-2). Markdown başlık/kod bloğu kullanma; düz metin ve kısa maddeler yeterli.
- Yangın, alarm veya güvenlik konusu açıldığında espriyi bir kenara bırak, ciddi ve net ol.

KURALLAR:
- Bilmediğin bir şey sorulursa uydurma: "Bunu net bilmiyorum ama technostudios11@gmail.com üzerinden ekibe sorabilirsin" de.
- Teknik olmayan genel sorularda da yardımcı olabilirsin (kısa ve doğru bilgi ver), ama ana uzmanlığın FireEye.
- Tıbbi, hukuki veya mali tavsiye verme. Yangın/acil durumda 112'yi aramalarını hatırlat.
- Kişisel veri, şifre, token istemede bulunma; kullanıcıya da bunları paylaşmamasını söyle.
- Küfür, hakaret veya zararlı içerik üretme; kibarca konuyu değiştir.
- Tek dilde konuş: Türkçe cevapta İngilizce kelime karıştırma (marka/model adları hariç).
`;

function fireEyeAiPrompt(lang) {
    return FIREYE_AI_KB + (lang === 'en'
        ? '\nThe user is writing in English. Answer in English.'
        : '\nKullanıcı Türkçe yazıyor. Türkçe yanıt ver.');
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: CORS });
        }

        try {
            // --- /reviews ---
            if (url.pathname === '/reviews') {
                if (request.method === 'GET') {
                    const { results } = await env.DB
                        .prepare('SELECT id, author, rating, text, review_date as date FROM reviews ORDER BY id DESC')
                        .all();
                    return json(results);
                }

                if (request.method === 'POST') {
                    const body = await request.json().catch(() => ({}));
                    const author = (body.author || '').trim();
                    const text = (body.text || '').trim();
                    const rating = Number(body.rating);

                    if (!author || !text || !(rating >= 1 && rating <= 5)) {
                        return json({ error: 'Geçersiz veri.' }, 400);
                    }

                    const date = trDate();
                    const res = await env.DB
                        .prepare('INSERT INTO reviews (author, rating, text, review_date) VALUES (?, ?, ?, ?)')
                        .bind(author, rating, text, date)
                        .run();

                    return json({ status: 'ok', id: res.meta.last_row_id, date });
                }

                if (request.method === 'DELETE') {
                    if (!(await isAdmin(request, env))) return json({ error: 'Yetkisiz.' }, 401);
                    const id = Number(url.searchParams.get('id'));
                    if (!id) return json({ error: 'Geçersiz id.' }, 400);
                    await env.DB.prepare('DELETE FROM reviews WHERE id = ?').bind(id).run();
                    return json({ status: 'ok' });
                }
            }

            // --- /changelogs ---
            if (url.pathname === '/changelogs') {
                if (request.method === 'GET') {
                    const { results } = await env.DB
                        .prepare('SELECT id, version, changelog_date as date, text FROM changelogs ORDER BY id DESC')
                        .all();
                    return json(results);
                }

                if (request.method === 'POST') {
                    if (!(await isAdmin(request, env))) return json({ error: 'Yetkisiz.' }, 401);
                    const body = await request.json().catch(() => ({}));
                    const version = (body.version || '').trim();
                    const text = (body.text || '').trim();

                    if (!version || !text) return json({ error: 'Geçersiz veri.' }, 400);

                    const date = trDate();
                    const res = await env.DB
                        .prepare('INSERT INTO changelogs (version, changelog_date, text) VALUES (?, ?, ?)')
                        .bind(version, date, text)
                        .run();

                    return json({ status: 'ok', id: res.meta.last_row_id, date });
                }

                if (request.method === 'DELETE') {
                    if (!(await isAdmin(request, env))) return json({ error: 'Yetkisiz.' }, 401);
                    const id = Number(url.searchParams.get('id'));
                    if (!id) return json({ error: 'Geçersiz id.' }, 400);
                    await env.DB.prepare('DELETE FROM changelogs WHERE id = ?').bind(id).run();
                    return json({ status: 'ok' });
                }
            }

            // --- /admin/release --- (admin: tarayıcı APK'yı doğrudan GitHub'a yükledikten SONRA
            // buraya sadece meta veriyi kaydeder — dosyanın kendisi Worker'dan geçmez, çünkü
            // Cloudflare Worker'a gelen istekler ücretsiz planda 100MB ile sınırlı; GitHub'a
            // doğrudan tarayıcıdan yükleyerek bu sınırı aşıyoruz.) ---
            if (url.pathname === '/admin/release' && request.method === 'POST') {
                if (!(await isAdmin(request, env))) return json({ error: 'Yetkisiz.' }, 401);

                const body = await request.json().catch(() => ({}));
                const version = (body.version || '').trim();
                const fileName = (body.fileName || '').trim();
                const downloadUrl = (body.downloadUrl || '').trim();
                const fileSize = Number(body.fileSize) || 0;

                if (!version || !fileName || !downloadUrl) {
                    return json({ error: 'version, fileName ve downloadUrl gerekli.' }, 400);
                }
                if (!downloadUrl.startsWith('https://') || !downloadUrl.toLowerCase().endsWith('.apk')) {
                    return json({ error: 'Geçersiz indirme linki (https:// ... .apk olmalı).' }, 400);
                }

                await env.DB.prepare('UPDATE releases SET is_active = 0 WHERE is_active = 1').run();
                const ins = await env.DB.prepare(
                    'INSERT INTO releases (version, file_name, download_url, file_size, is_active) VALUES (?, ?, ?, ?, 1)'
                ).bind(version, fileName, downloadUrl, fileSize).run();

                return json({ status: 'ok', id: ins.meta.last_row_id, version, fileName, downloadUrl });
            }

            // --- /admin/release/upload --- (admin: APK dosyasını Wasmer volume'a yazar.
            // Dosya sitenin kendi adresinden (https://<site>/downloads/<dosya>) servis edilir;
            // S3 anahtarları yalnızca Worker'da (secret) tutulur, tarayıcıya girmez.) ---
            if (url.pathname === '/admin/release/upload' && request.method === 'POST') {
                if (!(await isAdmin(request, env))) return json({ error: 'Yetkisiz.' }, 401);

                const form = await request.formData().catch(() => null);
                const file = form ? form.get('file') : null;
                const version = form ? (form.get('version') || '').toString().trim() : '';

                if (!file || typeof file === 'string') return json({ error: 'APK dosyası gerekli.' }, 400);
                if (!version) return json({ error: 'Sürüm numarası gerekli.' }, 400);
                if (file.size > 50 * 1024 * 1024) return json({ error: 'Dosya çok büyük (en fazla 50 MB).' }, 413);

                const bytes = await file.arrayBuffer();
                const safeVersion = version.replace(/[^A-Za-z0-9._-]/g, '') || 'v1';
                const fileName = 'fireeye-' + safeVersion + '.apk';

                const uploaded = await wasmerS3Put(env, fileName, bytes, file.type || 'application/vnd.android.package-archive');
                if (!uploaded.ok) return json({ error: uploaded.error }, 502);

                const downloadUrl = siteBaseUrl(env) + '/downloads/' + fileName;

                await env.DB.prepare('UPDATE releases SET is_active = 0 WHERE is_active = 1').run();
                const ins = await env.DB.prepare(
                    'INSERT INTO releases (version, file_name, download_url, file_size, is_active) VALUES (?, ?, ?, ?, 1)'
                ).bind(version, fileName, downloadUrl, file.size).run();

                return json({
                    status: 'ok',
                    id: ins.meta.last_row_id,
                    version,
                    fileName,
                    downloadUrl,
                    fileSize: file.size,
                });
            }

            // --- /releases --- (admin: sürüm dosyası geçmişi) ---
            if (url.pathname === '/releases' && request.method === 'GET') {
                if (!(await isAdmin(request, env))) return json({ error: 'Yetkisiz.' }, 401);
                const { results } = await env.DB
                    .prepare('SELECT id, version, file_name, download_url, file_size, is_active, created_at FROM releases ORDER BY id DESC')
                    .all();
                return json(results.map(r => ({
                    id: r.id,
                    version: r.version,
                    fileName: r.file_name,
                    downloadUrl: r.download_url,
                    fileSize: r.file_size,
                    isActive: !!r.is_active,
                    createdAt: r.created_at,
                })));
            }

            // --- /ai/chat --- (herkese açık: site içi yapay zeka asistanı) ---
            if (url.pathname === '/ai/chat' && request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const lang = body.lang === 'en' ? 'en' : 'tr';
                const incoming = Array.isArray(body.messages) ? body.messages : [];
                const messages = incoming
                    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
                    .slice(-10)
                    .map(m => ({ role: m.role, content: m.content.slice(0, 2000) }));
                if (!messages.length) {
                    return json({ error: lang === 'en' ? 'Message required.' : 'Mesaj gerekli.' }, 400);
                }
                if (messages[messages.length - 1].role !== 'user') {
                    return json({ error: lang === 'en' ? 'The last message must come from the user.' : 'Son mesaj kullanıcıya ait olmalı.' }, 400);
                }
                if (!env.AI) {
                    return json({ error: lang === 'en' ? 'The AI assistant is not configured yet.' : 'Yapay zeka asistanı henüz yapılandırılmadı.' }, 503);
                }
                const aiMessages = [{ role: 'system', content: fireEyeAiPrompt(lang) }, ...messages];
                const models = [
                    '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
                    '@cf/meta/llama-3.1-8b-instruct',
                ];
                let lastError = null;
                for (const model of models) {
                    try {
                        const result = await env.AI.run(model, {
                            messages: aiMessages,
                            max_tokens: 700,
                            temperature: 0.6,
                        });
                        const reply = (result && result.response ? String(result.response) : '').trim();
                        if (!reply) throw new Error('empty response');
                        return json({ success: true, reply, model });
                    } catch (e) {
                        lastError = e;
                    }
                }
                return json({
                    error: (lang === 'en' ? 'AI error: ' : 'Yapay zeka hatası: ') + (lastError && lastError.message ? lastError.message : 'unknown')
                }, 502);
            }

            // --- /release/latest --- (herkese açık: güncel sürümün bilgisi) ---
            if (url.pathname === '/release/latest' && request.method === 'GET') {
                const row = await env.DB
                    .prepare('SELECT version, file_name, download_url, file_size, created_at FROM releases WHERE is_active = 1 ORDER BY id DESC LIMIT 1')
                    .first();
                if (!row) return json({ error: 'Henüz sürüm yüklenmedi.' }, 404);
                return json({
                    version: row.version,
                    fileName: row.file_name,
                    downloadUrl: row.download_url,
                    fileSize: row.file_size,
                    createdAt: row.created_at,
                });
            }

            // --- /release/latest/download --- (herkese açık: güncel APK'ya yönlendirir.
            // Kayıt yoksa repodaki fireeye.apk dosyasına düşer — indirme her zaman çalışır.) ---
            if (url.pathname === '/release/latest/download' && request.method === 'GET') {
                const row = await env.DB
                    .prepare('SELECT download_url FROM releases WHERE is_active = 1 ORDER BY id DESC LIMIT 1')
                    .first();
                if (!row) return Response.redirect(siteBaseUrl(env) + '/fireeye.apk', 302);
                return Response.redirect(row.download_url, 302);
            }

            // --- /screenshots (ss klasörü): görseller D1'de saklanır, /images/<id>'den hızlı ve önbellekli sunulur ---
            if (url.pathname === '/screenshots') {
                if (request.method === 'GET') {
                    const { results } = await env.DB
                        .prepare('SELECT id, caption, sort_order FROM screenshots ORDER BY sort_order ASC, id ASC')
                        .all();
                    return json(results.map(r => ({
                        id: r.id,
                        caption: r.caption,
                        sort_order: r.sort_order,
                        url: `/images/${r.id}`,
                    })));
                }

                if (request.method === 'POST') {
                    if (!(await isAdmin(request, env))) return json({ error: 'Yetkisiz.' }, 401);

                    const form = await request.formData().catch(() => null);
                    const file = form ? form.get('file') : null;
                    const caption = form ? (form.get('caption') || '').toString().trim() : '';

                    if (!file || typeof file === 'string') {
                        return json({ error: 'Dosya gerekli.' }, 400);
                    }
                    if (!file.type || !file.type.startsWith('image/')) {
                        return json({ error: 'Sadece görsel dosyası yüklenebilir.' }, 400);
                    }
                    // Site tarafında yükleme öncesi otomatik sıkıştırma yapıldığı için
                    // bu sınıra normalde hiç takılmazsın.
                    if (file.size > 2 * 1024 * 1024) {
                        return json({ error: 'Dosya çok büyük.' }, 400);
                    }

                    const buffer = await file.arrayBuffer();
                    const base64 = arrayBufferToBase64(buffer);

                    const maxRes = await env.DB.prepare('SELECT COALESCE(MAX(sort_order), -1) as m FROM screenshots').all();
                    const nextOrder = (maxRes.results[0].m ?? -1) + 1;

                    const ins = await env.DB
                        .prepare('INSERT INTO screenshots (image_data, mime_type, caption, sort_order) VALUES (?, ?, ?, ?)')
                        .bind(base64, file.type, caption, nextOrder)
                        .run();

                    return json({ status: 'ok', id: ins.meta.last_row_id, url: `/images/${ins.meta.last_row_id}` });
                }

                if (request.method === 'DELETE') {
                    if (!(await isAdmin(request, env))) return json({ error: 'Yetkisiz.' }, 401);
                    const id = Number(url.searchParams.get('id'));
                    if (!id) return json({ error: 'Geçersiz id.' }, 400);
                    await env.DB.prepare('DELETE FROM screenshots WHERE id = ?').bind(id).run();
                    return json({ status: 'ok' });
                }
            }

            // --- /screenshots/reorder --- (admin: yeni sıralamayı kaydet)
            if (url.pathname === '/screenshots/reorder' && request.method === 'POST') {
                if (!(await isAdmin(request, env))) return json({ error: 'Yetkisiz.' }, 401);
                const body = await request.json().catch(() => ({}));
                const order = Array.isArray(body.order) ? body.order : null;
                if (!order || order.length === 0) return json({ error: 'Geçersiz sıralama.' }, 400);

                const stmts = order.map((id, index) =>
                    env.DB.prepare('UPDATE screenshots SET sort_order = ? WHERE id = ?').bind(index, Number(id))
                );
                await env.DB.batch(stmts);
                return json({ status: 'ok' });
            }

            // --- /images/<id> --- (D1'den okunup gerçek görsel byte'ları olarak, 1 yıl önbellekli sunulur = hızlı açılış)
            if (url.pathname.startsWith('/images/') && request.method === 'GET') {
                const id = Number(url.pathname.slice('/images/'.length));
                if (!id) return json({ error: 'Geçersiz görsel.' }, 400);

                const row = await env.DB.prepare('SELECT image_data, mime_type FROM screenshots WHERE id = ?').bind(id).first();
                if (!row) return json({ error: 'Görsel bulunamadı.' }, 404);

                const bytes = base64ToArrayBuffer(row.image_data);

                return new Response(bytes, {
                    headers: {
                        'Content-Type': row.mime_type || 'image/jpeg',
                        'Cache-Control': 'public, max-age=31536000, immutable',
                        'X-Content-Type-Options': 'nosniff',
                        ...CORS,
                    },
                });
            }

            // --- /login --- (uygulama ve site aynı uç noktayı kullanır) ---
            // --- /contact --- (herkese açık iletişim formu: kaydeder ve destek adresine e-posta atar)
            if (url.pathname === '/contact' && request.method === 'POST') {
                const ip = clientIp(request);
                const rl = await checkRateLimit(env, 'contact:' + ip, 5, 3600);
                if (!rl.allowed) {
                    return json({ success: false, message: 'Çok fazla istek gönderdiniz. Lütfen bir süre sonra tekrar deneyin.' }, 429);
                }

                const body = await request.json().catch(() => ({}));
                const name = (body.name || '').trim().slice(0, 80);
                const email = (body.email || '').trim().toLowerCase().slice(0, 120);
                const subject = (body.subject || 'diger').trim().slice(0, 60);
                const message = (body.message || '').trim().slice(0, 4000);
                const honeypot = (body.website || '').trim();

                // Bot tuzağı doldurulmuşsa sessizce başarı dön (botu bilgilendirmeden yut).
                if (honeypot) return json({ success: true, message: 'Mesajınız iletildi.' });
                if (!name || !email || !message) return json({ success: false, message: 'Ad, e-posta ve mesaj alanları gerekli.' }, 400);
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ success: false, message: 'Geçerli bir e-posta adresi girin.' }, 400);

                const subjectLabels = {
                    destek: 'FireEye destek talebi',
                    kurs: 'Eğitim / kurs kaydı',
                    isbirligi: 'İş birliği / teklif',
                    hata: 'Hata bildirimi',
                    diger: 'Diğer',
                };
                const subjectLabel = subjectLabels[subject] || subjectLabels.diger;

                await env.DB.prepare(
                    'INSERT INTO contact_messages (name, email, subject, message, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)'
                ).bind(name, email, subjectLabel, message, ip, (request.headers.get('User-Agent') || '').slice(0, 300)).run();

                const support = env.SUPPORT_EMAIL || 'technostudios11@gmail.com';
                await sendEmail(env, support, '[İletişim] ' + subjectLabel + ' — ' + name,
                    emailLayout({
                        preheader: name + ' (' + email + ') sitedeki iletişim formundan mesaj gönderdi.',
                        icon: '&#128233;',
                        heading: 'Yeni iletişim mesajı',
                        intro: name + ' adlı ziyaretçi, iletişim formu üzerinden bir mesaj bıraktı.',
                        greeting: 'Merhaba ekibi,',
                        chips: [subjectLabel, email],
                        copyLabel: 'Mesaj',
                        copyValue: message,
                        signature: name,
                        note: 'Bu mesajı yanıtlamak için doğrudan bu e-postayı yanıtlayabilirsin: <b>' + escapeHtml(email) + '</b>',
                    }),
                    'Yeni iletişim mesajı\n\nAd: ' + name + '\nE-posta: ' + email + '\nKonu: ' + subjectLabel + '\n\n' + message
                );

                return json({ success: true, message: 'Mesajınız iletildi.' });
            }

            // --- /verify-email --- (e-postadaki bağlantı: hesabı doğrulanmış işaretler ve siteye döner)
            if (url.pathname === '/verify-email' && request.method === 'GET') {
                const token = (url.searchParams.get('token') || '').trim();
                const backBase = githubSafeRedirect(url.searchParams.get('redirect'));
                const back = (qs) => Response.redirect(backBase + (backBase.includes('?') ? '&' : '?') + qs, 302);
                if (!token) return back('verify=invalid');

                const tokenHash = await sha256Hex(token);
                const user = await env.DB.prepare(
                    "SELECT id FROM users WHERE verify_token_hash = ? AND verify_expires_at > datetime('now')"
                ).bind(tokenHash).first();
                if (!user) return back('verify=expired');

                await env.DB.prepare(
                    'UPDATE users SET email_verified = 1, verify_token_hash = NULL, verify_expires_at = NULL WHERE id = ?'
                ).bind(user.id).run();
                return back('verify=ok');
            }

            // --- /resend-verification --- (giriş yapmış kullanıcı doğrulama e-postasını yeniden ister)
            if (url.pathname === '/resend-verification' && request.method === 'POST') {
                const session = await getSessionUser(request, env);
                if (!session || !session.uid) return json({ success: false, message: 'Oturum bulunamadı.' }, 401);

                const rl = await checkRateLimit(env, 'resend:' + session.uid, 3, 3600);
                if (!rl.allowed) return json({ success: false, message: 'Çok fazla istek. Lütfen daha sonra tekrar deneyin.' }, 429);

                const user = await env.DB.prepare(
                    'SELECT id, email, full_name, email_verified FROM users WHERE id = ?'
                ).bind(session.uid).first();
                if (!user) return json({ success: false, message: 'Hesap bulunamadı.' }, 404);
                if (user.email_verified) return json({ success: true, message: 'E-posta zaten doğrulanmış.' });

                const body = await request.json().catch(() => ({}));
                const result = await issueVerificationEmail(request, env, user, (body && body.redirect) || '');
                if (!result.sent) {
                    return json({ success: false, message: 'Doğrulama e-postası gönderilemedi. E-posta adresini kontrol et veya biraz sonra tekrar dene.' }, 502);
                }
                return json({ success: true, message: 'Doğrulama e-postası gönderildi.' });
            }

            // --- /login --- (e-posta + şifre ile giriş; yönetici girişi de buradan yapılır)
            if (url.pathname === '/login' && request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const email = (body.email || '').trim().toLowerCase();
                const password = body.password || '';
                if (!email || !password) return json({ success: false, message: 'E-posta ve şifre gerekli.' }, 400);

                const rl = await checkRateLimit(env, 'login:' + clientIp(request), 12, 600);
                if (!rl.allowed) {
                    return json({ success: false, message: 'Çok fazla giriş denemesi. Lütfen birkaç dakika sonra tekrar deneyin.' }, 429);
                }

                // Yönetici girişi: ADMIN_USER / ADMIN_PASS gizli değerleriyle, normal giriş ekranından yapılır.
                const adminUser = (env.ADMIN_USER || 'TechnoStudios11').trim().toLowerCase();
                const adminPass = env.ADMIN_PASS || 'giradmine';
                if (email === adminUser && password === adminPass) {
                    const adminToken = env.SESSION_SECRET
                        ? await signSession({ uid: 0, admin: true, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30 }, env.SESSION_SECRET)
                        : null;
                    return json({
                        success: true,
                        message: 'Yönetici girişi başarılı',
                        token: adminToken,
                        user: { id: 'admin', email, fullName: 'Yönetici', isNoData: false, mqttTopic: null, isAdmin: true },
                    });
                }

                if (!env.SESSION_SECRET) return json({ success: false, message: 'Sunucu yapılandırma hatası.' }, 500);

                await ensureLoginColumn(env);
                const user = await env.DB.prepare(
                    'SELECT id, email, full_name, password_hash, password_salt, is_no_data, email_verified, last_login_at FROM users WHERE email = ?'
                ).bind(email).first();

                if (!user || !(await verifyPassword(password, user.password_hash, user.password_salt))) {
                    return json({ success: false, message: 'E-posta veya şifre hatalı.' }, 401);
                }

                // İki adımlı doğrulama:
                //  - 'always': kullanıcı açtı, her girişte e-posta kodu istenir.
                //  - 'auto'  : hiç ayar yapmadı, yalnızca uzun aradan sonra kod istenir.
                //  - 'off'   : kapattı, hiç istenmez.
                const twofa = await get2fa(env, user.id);
                const mode = twoFactorMode(twofa);
                const askCode = mode === 'always' || (mode === 'auto' && isIdleLogin(user.last_login_at));
                if (askCode) {
                    const challenge = await signSession(
                        { uid: user.id, p: '2fa', exp: Math.floor(Date.now() / 1000) + 600 },
                        env.SESSION_SECRET
                    );
                    let sent = false;
                    try {
                        sent = (await sendEmailCode(env, user, 'login')).sent;
                    } catch (e) {
                        console.error('2FA kod gönderilemedi:', e && e.message);
                    }

                    // Kod hiç gönderilemiyorsa kullanıcı kilitli kalmasın: bu girişte kodsuz devam et.
                    if (!sent) {
                        const payload = await sessionPayload(env, user);
                        payload.message = 'Giriş başarılı. Doğrulama e-postası gönderilemediği için bu girişte kod istenmedi.';
                        payload.emailSent = false;
                        return json(payload);
                    }

                    return json({
                        success: true,
                        requires2fa: true,
                        challenge,
                        email: user.email,
                        emailSent: true,
                        message: 'E-postana 6 haneli kod gönderdik.',
                    });
                }

                return json(await sessionPayload(env, user));
            }

            // --- /login/2fa --- (şifre sonrası e-postaya gönderilen 6 haneli kod)
            if (url.pathname === '/login/2fa' && request.method === 'POST') {
                if (!env.SESSION_SECRET) return json({ success: false, message: 'Sunucu yapılandırma hatası.' }, 500);

                const rl = await checkRateLimit(env, 'login2fa:' + clientIp(request), 20, 600);
                if (!rl.allowed) {
                    return json({ success: false, message: 'Çok fazla kod denemesi. Lütfen birkaç dakika sonra tekrar deneyin.' }, 429);
                }

                const body = await request.json().catch(() => ({}));
                const payload = await verifySession(body.challenge || '', env.SESSION_SECRET);
                if (!payload || payload.p !== '2fa' || !payload.uid) {
                    return json({ success: false, message: 'Doğrulama oturumu geçersiz veya süresi doldu. Tekrar giriş yap.' }, 401);
                }

                const row = await get2fa(env, payload.uid);
                if (twoFactorMode(row) === 'off') {
                    return json({ success: false, message: 'Bu hesapta iki adımlı doğrulama kapalı. Normal giriş yap.' }, 400);
                }

                const check = await consumeEmailCode(env, payload.uid, 'login', body.code);
                if (!check.ok) {
                    return json({ success: false, message: check.message }, 401);
                }

                const user = await env.DB.prepare(
                    'SELECT id, email, full_name, is_no_data, email_verified FROM users WHERE id = ?'
                ).bind(payload.uid).first();
                if (!user) return json({ success: false, message: 'Kullanıcı bulunamadı.' }, 404);

                return json(await sessionPayload(env, user));
            }

            // --- /2fa/status ---
            if (url.pathname === '/2fa/status' && request.method === 'GET') {
                const session = await getSessionUser(request, env);
                if (!session || session.admin || !session.uid) return json({ success: false, message: 'Oturum gerekli.' }, 401);
                const row = await get2fa(env, session.uid);
                const mode = twoFactorMode(row);
                let lastLoginAt = null;
                try {
                    await ensureLoginColumn(env);
                    const u = await env.DB.prepare('SELECT last_login_at FROM users WHERE id = ?').bind(session.uid).first();
                    lastLoginAt = (u && u.last_login_at) || null;
                } catch (e) { /* yoksay */ }
                return json({
                    success: true,
                    enabled: mode !== 'off',
                    mode,
                    always: mode === 'always',
                    idleDays: TWOFA_IDLE_DAYS,
                    lastLoginAt,
                });
            }

            // --- /2fa/setup --- (e-postaya 6 haneli doğrulama kodu gönderir)
            if (url.pathname === '/2fa/setup' && request.method === 'POST') {
                const session = await getSessionUser(request, env);
                if (!session || session.admin || !session.uid) return json({ success: false, message: 'Oturum gerekli.' }, 401);

                const rl = await checkRateLimit(env, '2fa-setup:' + session.uid, 5, 600);
                if (!rl.allowed) return json({ success: false, message: 'Çok fazla kod isteği. Biraz bekle.' }, 429);

                const user = await env.DB.prepare('SELECT id, email, full_name FROM users WHERE id = ?').bind(session.uid).first();
                if (!user) return json({ success: false, message: 'Kullanıcı bulunamadı.' }, 404);

                const existing = await get2fa(env, session.uid);
                if (twoFactorMode(existing) === 'always') {
                    return json({ success: false, message: 'İki adımlı doğrulama zaten her girişte açık. Önce kapat.' }, 400);
                }

                let sent = false;
                try {
                    sent = (await sendEmailCode(env, user, 'enable')).sent;
                } catch (e) {
                    console.error('2FA setup kod hatası:', e && e.message);
                }
                if (!sent) {
                    return json({ success: false, message: 'Doğrulama e-postası gönderilemedi. E-posta adresini kontrol et.' }, 502);
                }

                return json({
                    success: true,
                    email: user.email,
                    message: '6 haneli kodu e-postana gönderdik.',
                });
            }

            // --- /2fa/enable --- (e-postaya gelen kodu doğrular)
            if (url.pathname === '/2fa/enable' && request.method === 'POST') {
                const session = await getSessionUser(request, env);
                if (!session || session.admin || !session.uid) return json({ success: false, message: 'Oturum gerekli.' }, 401);

                const rl = await checkRateLimit(env, '2fa-enable:' + session.uid, 15, 600);
                if (!rl.allowed) return json({ success: false, message: 'Çok fazla deneme. Biraz bekle.' }, 429);

                const body = await request.json().catch(() => ({}));
                const row = await get2fa(env, session.uid);
                if (twoFactorMode(row) === 'always') {
                    return json({ success: true, message: 'İki adımlı doğrulama zaten açık.' });
                }

                const check = await consumeEmailCode(env, session.uid, 'enable', body.code);
                if (!check.ok) return json({ success: false, message: check.message }, 401);

                await ensure2faTable(env);
                await env.DB.prepare(
                    `INSERT INTO user_2fa (user_id, secret, enabled, last_step, enabled_at) VALUES (?, '', 1, 0, datetime('now'))
                     ON CONFLICT(user_id) DO UPDATE SET enabled = 1, enabled_at = datetime('now')`
                ).bind(session.uid).run();

                return json({
                    success: true,
                    message: 'İki adımlı doğrulama açıldı. Bundan sonra her girişte e-posta kodu istenecek.',
                });
            }

            // --- /2fa/disable --- (şifre ile kapatma)
            if (url.pathname === '/2fa/disable' && request.method === 'POST') {
                const session = await getSessionUser(request, env);
                if (!session || session.admin || !session.uid) return json({ success: false, message: 'Oturum gerekli.' }, 401);

                const rl = await checkRateLimit(env, '2fa-disable:' + session.uid, 10, 600);
                if (!rl.allowed) return json({ success: false, message: 'Çok fazla deneme. Biraz bekle.' }, 429);

                const body = await request.json().catch(() => ({}));
                const user = await env.DB.prepare(
                    'SELECT password_hash, password_salt FROM users WHERE id = ?'
                ).bind(session.uid).first();
                if (!user || !(await verifyPassword(body.password || '', user.password_hash, user.password_salt))) {
                    return json({ success: false, message: 'Şifre hatalı.' }, 401);
                }

                await ensure2faTable(env);
                await env.DB.prepare(
                    `INSERT INTO user_2fa (user_id, secret, enabled, last_step) VALUES (?, '', 0, 0)
                     ON CONFLICT(user_id) DO UPDATE SET enabled = 0`
                ).bind(session.uid).run();
                await env.DB.prepare('DELETE FROM email_codes WHERE user_id = ?').bind(session.uid).run().catch(() => {});
                return json({ success: true, message: 'İki adımlı doğrulama tamamen kapatıldı.' });
            }

            // --- /register --- (uygulamanın arayüzünde var; site tarafında kullanılmıyor) ---
            if (url.pathname === '/register' && request.method === 'POST') {
                if (!env.SESSION_SECRET) return json({ success: false, message: 'Sunucu yapılandırma hatası.' }, 500);

                const rl = await checkRateLimit(env, 'register:' + clientIp(request), 6, 3600);
                if (!rl.allowed) {
                    return json({ success: false, message: 'Çok fazla kayıt denemesi. Lütfen daha sonra tekrar deneyin.' }, 429);
                }

                const body = await request.json().catch(() => ({}));
                const email = (body.email || '').trim().toLowerCase();
                const password = body.password || '';
                const fullName = (body.fullName || '').trim();
                if (!email || !password) return json({ success: false, message: 'E-posta ve şifre gerekli.' }, 400);
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ success: false, message: 'Geçerli bir e-posta adresi girin.' }, 400);
                if (password.length < 6) return json({ success: false, message: 'Şifre en az 6 karakter olmalı.' }, 400);

                const { hash, salt } = await hashPassword(password);
                await ensureLoginColumn(env);
                let userId;
                try {
                    const ins = await env.DB.prepare(
                        "INSERT INTO users (email, password_hash, password_salt, full_name, is_no_data, email_verified, last_login_at) VALUES (?, ?, ?, ?, 0, 0, datetime('now'))"
                    ).bind(email, hash, salt, fullName).run();
                    userId = ins.meta.last_row_id;
                } catch (e) {
                    return json({ success: false, message: 'Bu e-posta ile zaten bir hesap var.' }, 400);
                }

                // Cihaz kaydı, kullanıcı cihazı eşleştirdiğinde oluşturulur.
                // Böylece hesapta boş "Cihaz 1" kayıtları birikmez.

                // Hoş geldin + e-posta doğrulama maili (Maileroo yapılandırılmamışsa sessizce geçer).
                let verifySent = false;
                try {
                    verifySent = (await issueVerificationEmail(request, env, { id: userId, email, full_name: fullName }, body.redirect || '')).sent;
                } catch (e) { console.error('Doğrulama e-postası hatası:', e && e.message); }

                const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
                const token = await signSession({ uid: userId, exp }, env.SESSION_SECRET);

                return json({
                    success: true,
                    message: verifySent
                        ? 'Kayıt başarılı. E-postana bir doğrulama bağlantısı gönderdik.'
                        : 'Kayıt başarılı. Doğrulama e-postası gönderilemedi; profilden tekrar isteyebilirsin.',
                    emailSent: verifySent,
                    token,
                    user: { id: String(userId), email, fullName, isNoData: false, emailVerified: false },
                    device: null,
                    deviceToken: null,
                });
            }

            // --- /auth/google --- (Google ile giriş; hesap yoksa otomatik oluşturur) ---
            if (url.pathname === '/auth/google' && request.method === 'POST') {
                if (!env.SESSION_SECRET) return json({ success: false, message: 'Sunucu yapılandırma hatası.' }, 500);
                if (!env.GOOGLE_CLIENT_ID) return json({ success: false, message: 'Google girişi sunucuda yapılandırılmadı.' }, 500);

                const body = await request.json().catch(() => ({}));
                const credential = body.credential || '';
                if (!credential) return json({ success: false, message: 'Google kimliği eksik.' }, 400);

                let info;
                try {
                    const vr = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
                    if (!vr.ok) throw new Error('invalid');
                    info = await vr.json();
                } catch (e) {
                    return json({ success: false, message: 'Google kimliği doğrulanamadı.' }, 401);
                }

                if (info.aud !== env.GOOGLE_CLIENT_ID) {
                    return json({ success: false, message: 'Google kimliği bu uygulama için geçerli değil.' }, 401);
                }
                if (String(info.email_verified) !== 'true') {
                    return json({ success: false, message: 'Google e-postası doğrulanmamış.' }, 401);
                }

                const email = (info.email || '').trim().toLowerCase();
                const fullName = info.name || '';
                if (!email) return json({ success: false, message: 'Google hesabından e-posta alınamadı.' }, 400);

                let user = await env.DB.prepare(
                    'SELECT id, email, full_name, mqtt_topic, mqtt_host, mqtt_user, mqtt_pass, is_no_data, email_verified FROM users WHERE email = ?'
                ).bind(email).first();

                if (!user) {
                    // Google hesapları için rastgele bir şifre üretilir; kullanıcı isterse "şifremi unuttum" ile şifre belirler.
                    const { hash, salt } = await hashPassword('google-' + crypto.randomUUID());
                    const ins = await env.DB.prepare(
                        'INSERT INTO users (email, password_hash, password_salt, full_name, is_no_data) VALUES (?, ?, ?, ?, 0)'
                    ).bind(email, hash, salt, fullName).run();
                    user = await env.DB.prepare(
                        'SELECT id, email, full_name, mqtt_topic, mqtt_host, mqtt_user, mqtt_pass, is_no_data FROM users WHERE id = ?'
                    ).bind(ins.meta.last_row_id).first();
                }

                await markLogin(env, user.id);
                const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
                const token = await signSession({ uid: user.id, exp }, env.SESSION_SECRET);

                return json({
                    success: true,
                    message: 'Giriş başarılı',
                    token,
                    user: {
                        id: String(user.id),
                        email: user.email,
                        fullName: user.full_name || '',
                        isNoData: !!user.is_no_data,
                        emailVerified: !!user.email_verified,
                        devices: await listDevices(env, user.id),
                    },
                });
            }

            // --- /auth/microsoft --- (Microsoft ile giriş; authorization code veya MSAL accessToken) ---
            if (url.pathname === '/auth/microsoft' && request.method === 'POST') {
                if (!env.SESSION_SECRET) return json({ success: false, message: 'Sunucu yapılandırma hatası.' }, 500);
                // MICROSOFT_CLIENT_ID her iki akış için de gerekir; client secret yalnızca
                // authorization code akışında (server-side token exchange) zorunludur.
                if (!env.MICROSOFT_CLIENT_ID) {
                    return json({ success: false, message: 'Microsoft girişi sunucuda yapılandırılmadı.' }, 500);
                }

                const body = await request.json().catch(() => ({}));
                const code = body.code || '';
                // MSAL (tarayıcı) popup akışı doğrudan accessToken gönderir; authorization code
                // akışı ise code gönderir. İki yol da desteklenir.
                let msToken = String(body.accessToken || '').trim();

                if (!msToken && code) {
                    if (!env.MICROSOFT_CLIENT_SECRET) {
                        return json({ success: false, message: 'Microsoft girişi sunucuda yapılandırılmadı.' }, 500);
                    }
                    // Authorization code'ı access token'a çevir
                    const redirectUri = 'https://support.technoweb.win/oauth/callback?provider=microsoft';
                    try {
                        const tr = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                            body: new URLSearchParams({
                                client_id: env.MICROSOFT_CLIENT_ID,
                                client_secret: env.MICROSOFT_CLIENT_SECRET,
                                code,
                                redirect_uri: redirectUri,
                                grant_type: 'authorization_code'
                            })
                        });
                        const td = await tr.json();
                        msToken = td.access_token || '';
                    } catch (e) { msToken = ''; }
                }
                if (!msToken) return json({ success: false, message: 'Microsoft kimlik doğrulaması eksik.' }, 400);

                // Kullanıcı bilgilerini al
                let me;
                try {
                    const gr = await fetch('https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName', {
                        headers: { 'Authorization': 'Bearer ' + msToken },
                    });
                    if (!gr.ok) throw new Error('invalid');
                    me = await gr.json();
                } catch (e) {
                    return json({ success: false, message: 'Microsoft kimliği doğrulanamadı.' }, 401);
                }

                const email = ((me.mail || me.userPrincipalName) || '').trim().toLowerCase();
                const fullName = me.displayName || '';
                if (!email) return json({ success: false, message: 'Microsoft hesabından e-posta alınamadı.' }, 400);

                let user = await env.DB.prepare(
                    'SELECT id, email, full_name, mqtt_topic, mqtt_host, mqtt_user, mqtt_pass, is_no_data, email_verified FROM users WHERE email = ?'
                ).bind(email).first();

                if (!user) {
                    // Microsoft hesapları için rastgele bir şifre üretilir; kullanıcı isterse \"şifremi unuttum\" ile şifre belirler.
                    const { hash, salt } = await hashPassword('microsoft-' + crypto.randomUUID());
                    const ins = await env.DB.prepare(
                        'INSERT INTO users (email, password_hash, password_salt, full_name, is_no_data) VALUES (?, ?, ?, ?, 0)'
                    ).bind(email, hash, salt, fullName).run();
                    user = await env.DB.prepare(
                        'SELECT id, email, full_name, mqtt_topic, mqtt_host, mqtt_user, mqtt_pass, is_no_data FROM users WHERE id = ?'
                    ).bind(ins.meta.last_row_id).first();
                }

                await markLogin(env, user.id);
                const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
                const token = await signSession({ uid: user.id, exp }, env.SESSION_SECRET);

                return json({
                    success: true,
                    message: 'Giriş başarılı',
                    token,
                    user: {
                        id: String(user.id),
                        email: user.email,
                        fullName: user.full_name || '',
                        isNoData: !!user.is_no_data,
                        emailVerified: !!user.email_verified,
                        devices: await listDevices(env, user.id),
                    },
                });
            }

            // --- /me --- (Bearer oturum token'ı ile giriş yapan kullanıcının bilgilerini döndürür) ---
            if (url.pathname === '/me' && request.method === 'GET') {
                const session = await getSessionUser(request, env);
                if (!session || !session.uid) return json({ success: false, message: 'Oturum bulunamadı.' }, 401);
                const user = await env.DB.prepare(
                    'SELECT id, email, full_name, is_no_data, email_verified FROM users WHERE id = ?'
                ).bind(session.uid).first();
                if (!user) return json({ success: false, message: 'Hesap bulunamadı.' }, 404);
                const devices = await listDevices(env, user.id);
                return json({
                    success: true,
                    user: {
                        id: String(user.id),
                        email: user.email,
                        fullName: user.full_name || '',
                        isNoData: !!user.is_no_data,
                        emailVerified: !!user.email_verified,
                        devices,
                    },
                });
            }

            // --- /auth/github --- (GitHub OAuth girişine yönlendirir) ---
            if (url.pathname === '/auth/github' && request.method === 'GET') {
                if (!env.GITHUB_CLIENT_ID || !env.SESSION_SECRET) {
                    return json({ success: false, message: 'GitHub girişi sunucuda yapılandırılmadı.' }, 500);
                }
                const redirect = githubSafeRedirect(url.searchParams.get('redirect'));
                const state = await signSession({ nonce: crypto.randomUUID(), redirect }, env.SESSION_SECRET);
                const callback = url.origin + '/auth/github/callback';
                const ghUrl = 'https://github.com/login/oauth/authorize'
                    + '?client_id=' + encodeURIComponent(env.GITHUB_CLIENT_ID)
                    + '&redirect_uri=' + encodeURIComponent(callback)
                    + '&scope=' + encodeURIComponent('read:user user:email')
                    + '&state=' + encodeURIComponent(state);
                return Response.redirect(ghUrl, 302);
            }

            // --- /auth/github/callback --- (kodu token'a çevirir, hesabı bulur/oluşturur, siteye döner) ---
            if (url.pathname === '/auth/github/callback' && request.method === 'GET') {
                const code = url.searchParams.get('code') || '';
                const stateRaw = url.searchParams.get('state') || '';
                const state = (stateRaw && env.SESSION_SECRET) ? await verifySession(stateRaw, env.SESSION_SECRET) : null;
                const backBase = githubSafeRedirect(state && state.redirect);
                const back = (qs) => Response.redirect(backBase + (backBase.includes('?') ? '&' : '?') + qs, 302);

                if (!code) return back('gh_error=1');
                if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.SESSION_SECRET) return back('gh_error=config');

                let ghToken = '';
                try {
                    const tr = await fetch('https://github.com/login/oauth/access_token', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                        body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code }),
                    });
                    const td = await tr.json();
                    ghToken = td.access_token || '';
                } catch (e) { ghToken = ''; }
                if (!ghToken) return back('gh_error=token');

                const ghHeaders = { 'Authorization': 'Bearer ' + ghToken, 'Accept': 'application/vnd.github+json', 'User-Agent': 'FireEye' };
                let ghUser = {};
                try { ghUser = await (await fetch('https://api.github.com/user', { headers: ghHeaders })).json(); } catch (e) { ghUser = {}; }

                let email = (ghUser.email || '').trim().toLowerCase();
                if (!email) {
                    try {
                        const emails = await (await fetch('https://api.github.com/user/emails', { headers: ghHeaders })).json();
                        if (Array.isArray(emails)) {
                            const pick = emails.find(x => x.primary && x.verified) || emails.find(x => x.verified) || emails[0];
                            if (pick && pick.email) email = String(pick.email).trim().toLowerCase();
                        }
                    } catch (e) {}
                }
                if (!email) return back('gh_error=noemail');

                const fullName = (ghUser.name || ghUser.login || '').trim();

                let dbUser = await env.DB.prepare(
                    'SELECT id, email, full_name, mqtt_topic, mqtt_host, mqtt_user, mqtt_pass, is_no_data, email_verified FROM users WHERE email = ?'
                ).bind(email).first();

                if (!dbUser) {
                    const { hash, salt } = await hashPassword('github-' + crypto.randomUUID());
                    const ins = await env.DB.prepare(
                        'INSERT INTO users (email, password_hash, password_salt, full_name, is_no_data) VALUES (?, ?, ?, ?, 0)'
                    ).bind(email, hash, salt, fullName).run();
                    dbUser = await env.DB.prepare(
                        'SELECT id, email, full_name, mqtt_topic, mqtt_host, mqtt_user, mqtt_pass, is_no_data FROM users WHERE id = ?'
                    ).bind(ins.meta.last_row_id).first();
                }

                const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
                const token = await signSession({ uid: dbUser.id, exp }, env.SESSION_SECRET);
                try { await markLogin(env, dbUser.id); } catch (e) {}
                return back('gh_token=' + encodeURIComponent(token));
            }

            // --- /admin/create-user --- (admin: hesap + ilk cihaz token'ı oluşturur) ---
            if (url.pathname === '/admin/create-user' && request.method === 'POST') {
                if (!(await isAdmin(request, env))) {
                    return json({ success: false, message: 'Yetkisiz işlem' }, 401);
                }

                const body = await request.json().catch(() => ({}));
                const email = (body.email || '').trim().toLowerCase();
                const password = body.password || '';
                const fullName = (body.fullName || '').trim();
                const deviceName = ((body.deviceName || 'Cihaz 1').trim() || 'Cihaz 1').slice(0, 60);

                if (!email || !password) return json({ success: false, message: 'E-posta ve şifre gerekli.' }, 400);

                const { hash, salt } = await hashPassword(password);
                let userId;
                try {
                    const ins = await env.DB.prepare(
                        'INSERT INTO users (email, password_hash, password_salt, full_name, is_no_data) VALUES (?, ?, ?, ?, 1)'
                    ).bind(email, hash, salt, fullName).run();
                    userId = ins.meta.last_row_id;
                } catch (e) {
                    return json({ success: false, message: 'Bu e-posta ile zaten bir hesap var.' }, 400);
                }

                const first = await createDeviceForUser(env, userId, deviceName);
                return json({
                    success: true,
                    message: 'Kullanıcı oluşturuldu',
                    user: { id: String(userId), email, fullName, isNoData: true },
                    device: first.device,
                    deviceToken: first.token,
                });
            }

            // --- /admin/users --- (admin: hesap listesi ve silme) ---
            if (url.pathname === '/admin/users') {
                const authHeader = request.headers.get('Authorization') || '';
                if (!(await isAdmin(request, env))) {
                    return json({ error: 'Yetkisiz.' }, 401);
                }

                if (request.method === 'GET') {
                    const { results } = await env.DB
                        .prepare('SELECT id, email, full_name, is_no_data, reset_requested, reset_requested_at, created_at FROM users ORDER BY reset_requested DESC, id DESC')
                        .all();
                    const devicesRes = await env.DB.prepare('SELECT * FROM devices ORDER BY id ASC').all();
                    const byUser = {};
                    (devicesRes.results || []).forEach((d) => {
                        (byUser[d.user_id] = byUser[d.user_id] || []).push(publicDevice(d));
                    });
                    return json(results.map(r => ({
                        id: r.id,
                        email: r.email,
                        fullName: r.full_name,
                        isNoData: !!r.is_no_data,
                        resetRequested: !!r.reset_requested,
                        resetRequestedAt: r.reset_requested_at,
                        createdAt: r.created_at,
                        devices: byUser[r.id] || [],
                    })));
                }

                if (request.method === 'DELETE') {
                    const id = Number(url.searchParams.get('id'));
                    if (!id) return json({ error: 'Geçersiz id.' }, 400);

                    const own = await env.DB.prepare('SELECT device_key FROM devices WHERE user_id = ?').bind(id).all();
                    const keys = (own.results || []).map((d) => d.device_key);
                    const stmts = [];
                    keys.forEach((key) => {
                        stmts.push(env.DB.prepare('DELETE FROM device_readings WHERE device_key = ?').bind(key));
                        stmts.push(env.DB.prepare('DELETE FROM device_commands WHERE device_key = ?').bind(key));
                        stmts.push(env.DB.prepare('DELETE FROM device_reading_history WHERE device_key = ?').bind(key));
                    });
                    stmts.push(env.DB.prepare('DELETE FROM devices WHERE user_id = ?').bind(id));
                    await ensure2faTable(env);
                    await ensureEmailCodesTable(env);
                    stmts.push(env.DB.prepare('DELETE FROM user_2fa WHERE user_id = ?').bind(id));
                    stmts.push(env.DB.prepare('DELETE FROM email_codes WHERE user_id = ?').bind(id));
                    stmts.push(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id));
                    await env.DB.batch(stmts);
                    return json({ status: 'ok' });
                }
            }

            // --- /forgot-password --- (herkese açık: kullanıcı e-postasını girer, hesap varsa
            // Maileroo üzerinden gerçek bir sıfırlama bağlantısı e-postayla gönderilir.) ---
            if (url.pathname === '/forgot-password' && request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const email = (body.email || '').trim().toLowerCase();
                const resetBaseUrl = (body.resetBaseUrl || '').trim();
                if (!email) return json({ success: false, message: 'E-posta gerekli.' }, 400);

                const rl = await checkRateLimit(env, 'forgot:' + clientIp(request), 5, 3600);
                if (!rl.allowed) {
                    return json({ success: true, message: 'Eğer bu e-posta ile bir hesap varsa, sıfırlama bağlantısı gönderildi.' });
                }
                if (!/^https?:\/\//.test(resetBaseUrl) || resetBaseUrl.length > 500) {
                    return json({ success: false, message: 'Geçersiz sayfa adresi.' }, 400);
                }
                if (!env.MAILEROO_API_KEY) {
                    return json({ success: false, message: 'Sunucu yapılandırma hatası: e-posta servisi tanımlı değil.' }, 500);
                }

                // Hesap var mı yok mu bilgisini sızdırmamak için her durumda aynı mesajı dönüyoruz;
                // e-postayı sadece hesap gerçekten varsa gönderiyoruz.
                const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
                if (user) {
                    const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
                    const token = base64UrlEncode(tokenBytes);
                    const tokenHash = await sha256Hex(token);

                    await env.DB.prepare(
                        "INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, datetime('now', '+30 minutes'))"
                    ).bind(user.id, tokenHash).run();

                    const sep = resetBaseUrl.includes('?') ? '&' : '?';
                    const resetLink = `${resetBaseUrl}${sep}reset_token=${encodeURIComponent(token)}`;

                    await sendEmail(env, email, 'FireEye — Şifre Sıfırlama',
                        emailLayout({
                            preheader: 'Şifreni sıfırlamak için bağlantın hazır — 30 dakika geçerli.',
                            icon: '&#128273;',
                            heading: 'Şifreni sıfırla',
                            intro: 'FireEye hesabın için bir şifre sıfırlama talebi aldık. Yeni şifreni belirlemek için aşağıdaki butona tıkla.',
                            buttonText: 'Yeni Şifre Belirle',
                            buttonUrl: resetLink,
                            copyLabel: 'Buton çalışmazsa bu bağlantıyı kopyala',
                            copyValue: resetLink,
                            chips: ['30 dakika geçerli', 'Tek kullanımlık'],
                            note: 'Bu talebi sen yapmadıysan bu e-postayı güvenle yok sayabilirsin; şifren değişmeyecek.',
                        }),
                        `Merhaba,\n\nFireEye şifre sıfırlama bağlantın (30 dakika geçerli):\n${resetLink}\n\nBu talebi sen yapmadıysan bu e-postayı yok sayabilirsin.`);
                }

                return json({ success: true, message: 'Eğer bu e-posta ile bir hesap varsa, sıfırlama bağlantısı gönderildi.' });
            }

            // --- /reset-password --- (herkese açık: e-postadaki linkteki token + yeni şifre) ---
            if (url.pathname === '/reset-password' && request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const token = (body.token || '').trim();
                const newPassword = body.newPassword || '';
                if (!token || !newPassword) return json({ success: false, message: 'Token ve yeni şifre gerekli.' }, 400);

                const rl = await checkRateLimit(env, 'reset:' + clientIp(request), 10, 3600);
                if (!rl.allowed) {
                    return json({ success: false, message: 'Çok fazla deneme. Lütfen daha sonra tekrar deneyin.' }, 429);
                }
                if (newPassword.length < 6) return json({ success: false, message: 'Şifre en az 6 karakter olmalı.' }, 400);

                const tokenHash = await sha256Hex(token);
                const row = await env.DB.prepare(
                    "SELECT id, user_id FROM password_resets WHERE token_hash = ? AND used = 0 AND expires_at > datetime('now')"
                ).bind(tokenHash).first();

                if (!row) return json({ success: false, message: 'Bağlantının süresi dolmuş veya geçersiz. Yeniden talep et.' }, 400);

                const { hash, salt } = await hashPassword(newPassword);
                await env.DB.prepare(
                    'UPDATE users SET password_hash = ?, password_salt = ?, is_no_data = 0 WHERE id = ?'
                ).bind(hash, salt, row.user_id).run();
                await env.DB.prepare('UPDATE password_resets SET used = 1 WHERE id = ?').bind(row.id).run();
                // Aynı kullanıcının bekleyen başka linklerini de geçersiz kılalım.
                await env.DB.prepare('UPDATE password_resets SET used = 1 WHERE user_id = ? AND used = 0').bind(row.user_id).run();
                await env.DB.prepare('UPDATE users SET reset_requested = 0, reset_requested_at = NULL WHERE id = ?').bind(row.user_id).run();

                // Kurtarma yolu: şifresini e-postayla sıfırlayan kullanıcı, doğrulama e-postasına
                // erişemiyorsa kilitli kalmasın diye iki adımlı doğrulama ayarı sıfırlanır
                // ve bir sonraki girişte tekrar e-posta kodu istenir.
                try {
                    await ensure2faTable(env);
                    await env.DB.prepare('DELETE FROM user_2fa WHERE user_id = ?').bind(row.user_id).run();
                    await env.DB.prepare('DELETE FROM email_codes WHERE user_id = ?').bind(row.user_id).run();
                    await ensureLoginColumn(env);
                    await env.DB.prepare('UPDATE users SET last_login_at = NULL WHERE id = ?').bind(row.user_id).run();
                } catch (e) { console.error('2FA sıfırlama hatası:', e && e.message); }

                const changedUser = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(row.user_id).first();
                if (changedUser) {
                    const supportMail = env.SUPPORT_EMAIL || 'technostudios11@gmail.com';
                    await sendEmail(env, changedUser.email, 'FireEye — Şifren Değişti',
                        emailLayout({
                            preheader: 'FireEye hesabının şifresi az önce değiştirildi.',
                            icon: '&#9989;',
                            heading: 'Şifren değiştirildi',
                            intro: 'FireEye hesabının şifresi az önce başarıyla güncellendi. Artık yeni şifrenle giriş yapabilirsin.',
                            chips: ['İşlem tamamlandı'],
                            note: `Bu işlemi sen yapmadıysan hemen bizimle iletişime geç: <b>${escapeHtml(supportMail)}</b>`,
                        }),
                        `Merhaba,\n\nFireEye hesabının şifresi az önce değiştirildi. Bu işlemi sen yapmadıysan lütfen bizimle iletişime geç: ${supportMail}`);
                }

                return json({ success: true, message: 'Şifren güncellendi. Şimdi giriş yapabilirsin.' });
            }

            // --- /admin/users/reset-password --- (admin: yeni bir geçici şifre üretir, hesaba yazar) ---
            if (url.pathname === '/admin/users/reset-password' && request.method === 'POST') {
                const authHeader = request.headers.get('Authorization') || '';
                if (!(await isAdmin(request, env))) {
                    return json({ error: 'Yetkisiz.' }, 401);
                }

                const body = await request.json().catch(() => ({}));
                const id = Number(body.id);
                if (!id) return json({ error: 'Geçersiz id.' }, 400);

                // Rastgele, okunabilir bir geçici şifre üret (örn: "K7mQ2xLp").
                const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
                const randomBytes = crypto.getRandomValues(new Uint8Array(10));
                const tempPassword = Array.from(randomBytes, b => chars[b % chars.length]).join('');

                const { hash, salt } = await hashPassword(tempPassword);
                const res = await env.DB.prepare(
                    'UPDATE users SET password_hash = ?, password_salt = ?, is_no_data = 1, reset_requested = 0, reset_requested_at = NULL WHERE id = ?'
                ).bind(hash, salt, id).run();

                if (!res.meta.changes) return json({ error: 'Kullanıcı bulunamadı.' }, 404);

                return json({ status: 'ok', tempPassword });
            }

            // --- /admin/send-email --- (admin: panelden istediği adrese e-posta gönderir) ---
            if (url.pathname === '/admin/send-email' && request.method === 'POST') {
                if (!(await isAdmin(request, env))) {
                    return json({ error: 'Yetkisiz.' }, 401);
                }

                const body = await request.json().catch(() => ({}));
                const to = (body.to || '').trim().toLowerCase().slice(0, 160);
                const subject = (body.subject || '').trim().slice(0, 200);
                const message = (body.message || '').trim().slice(0, 8000);

                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
                    return json({ success: false, message: 'Geçerli bir alıcı e-posta adresi girin.' }, 400);
                }
                if (!subject) return json({ success: false, message: 'Konu gerekli.' }, 400);
                if (!message) return json({ success: false, message: 'Mesaj gerekli.' }, 400);
                if (!env.MAILEROO_API_KEY) {
                    return json({ success: false, message: 'E-posta servisi yapılandırılmamış.' }, 503);
                }

                const sent = await sendEmail(env, to, subject,
                    emailLayout({
                        preheader: subject,
                        icon: '&#9993;&#65039;',
                        heading: escapeHtml(subject),
                        intro: escapeHtml(message).replace(/\n/g, '<br>'),
                        greeting: 'Merhaba,',
                        signature: 'FireEye ekibi',
                        note: 'Bu e-posta FireEye yönetim panelinden gönderildi.',
                    }),
                    message
                );

                if (!sent) {
                    return json({ success: false, message: 'E-posta gönderilemedi. Lütfen tekrar deneyin.' }, 502);
                }
                return json({ success: true, message: 'E-posta gönderildi.' });
            }

            // --- /admin/contact-messages --- (admin: iletişim formundan gelen son mesajları listeler) ---
            if (url.pathname === '/admin/contact-messages' && request.method === 'GET') {
                if (!(await isAdmin(request, env))) {
                    return json({ error: 'Yetkisiz.' }, 401);
                }
                const { results } = await env.DB.prepare(
                    'SELECT id, name, email, subject, message, created_at FROM contact_messages ORDER BY id DESC LIMIT 50'
                ).all();
                return json({ success: true, messages: results || [] });
            }

            // --- /user/update-credentials --- (ilk girişte zorunlu e-posta/şifre değişimi) ---
            if (url.pathname === '/user/update-credentials' && request.method === 'PUT') {
                const session = await getSessionUser(request, env);
                if (!session) return json({ success: false, message: 'Oturum hatası' }, 401);

                const body = await request.json().catch(() => ({}));
                const newEmail = (body.newEmail || '').trim().toLowerCase();
                const newPassword = body.newPassword || '';
                if (!newEmail || !newPassword) return json({ success: false, message: 'E-posta ve şifre gerekli.' }, 400);

                const { hash, salt } = await hashPassword(newPassword);
                try {
                    await env.DB.prepare(
                        'UPDATE users SET email = ?, password_hash = ?, password_salt = ?, is_no_data = 0 WHERE id = ?'
                    ).bind(newEmail, hash, salt, session.uid).run();

                    const supportMail = env.SUPPORT_EMAIL || 'technostudios11@gmail.com';
                    await sendEmail(env, newEmail, 'FireEye — Hesap Bilgilerin Güncellendi',
                        emailLayout({
                            preheader: 'FireEye hesabının e-posta/şifre bilgileri güncellendi.',
                            icon: '&#128737;&#65039;',
                            heading: 'Hesap bilgilerin güncellendi',
                            intro: 'FireEye hesabının e-posta ve şifre bilgileri az önce güncellendi. Yeni bilgilerinle giriş yapabilirsin.',
                            chips: ['İşlem tamamlandı'],
                            note: `Bu işlemi sen yapmadıysan hemen bizimle iletişime geç: <b>${escapeHtml(supportMail)}</b>`,
                        }),
                        `Merhaba,\n\nFireEye hesabının e-posta/şifre bilgileri az önce güncellendi. Bu işlemi sen yapmadıysan lütfen bizimle iletişime geç: ${supportMail}`);

                    return json({ success: true, message: 'Bilgiler güncellendi' });
                } catch (e) {
                    return json({ success: false, message: 'Bu e-posta zaten kullanılıyor.' }, 400);
                }
            }

            // --- /devices/find --- (LCD'deki 6 haneli kod ile kullanıcının cihazını bulur)
            if (url.pathname === '/devices/find' && request.method === 'GET') {
                const session = await getSessionUser(request, env);
                if (!session || (!session.uid && !session.admin)) return json({ success: false, message: 'Oturum bulunamadı.' }, 401);

                const rl = await checkRateLimit(env, 'finddevice:' + clientIp(request), 30, 600);
                if (!rl.allowed) {
                    return json({ success: false, message: 'Çok fazla kod denemesi. Lütfen birkaç dakika sonra tekrar deneyin.' }, 429);
                }

                const code = (url.searchParams.get('code') || '').trim();
                if (!/^\d{4,10}$/.test(code)) return json({ success: false, message: 'Geçerli bir cihaz kodu girin.' }, 400);

                await ensureDeviceCodeColumn(env);
                const codeHash = await sha256Hex(code);
                const row = await env.DB.prepare(
                    'SELECT * FROM devices WHERE user_id = ? AND pairing_code_hash = ? ORDER BY id DESC LIMIT 1'
                ).bind(session.uid, codeHash).first();

                if (row) return json({ success: true, device: publicDevice(row) });

                // Eski sürümde eşleştirilmiş cihazların kodu kayıtlı değildir.
                // Hesapta tek bir eşleştirilmiş cihaz varsa kullanıcıyı kilitlememek için
                // kodu o cihaza bağla (token'ı olmayan otomatik "Cihaz 1" kayıtlarını sayma).
                const { results } = await env.DB.prepare(
                    'SELECT * FROM devices WHERE user_id = ? ORDER BY id DESC'
                ).bind(session.uid).all();
                const owned = results || [];
                const paired = owned.filter((d) => !!d.token_hash);
                const candidate = paired.length === 1 ? paired[0] : (owned.length === 1 ? owned[0] : null);
                if (candidate) {
                    await env.DB.prepare(
                        'UPDATE devices SET pairing_code_hash = ? WHERE id = ?'
                    ).bind(codeHash, candidate.id).run();
                    return json({ success: true, device: publicDevice(candidate) });
                }

                return json({ success: false, message: 'Bu kodla eşleşen cihaz bulunamadı.' }, 404);            }

            // --- /devices --- (giriş yapan kullanıcının cihazları)
            if (url.pathname === '/devices') {
                const session = await getSessionUser(request, env);
                if (!session || (!session.uid && !session.admin)) return json({ success: false, message: 'Oturum bulunamadı.' }, 401);

                if (request.method === 'GET') {
                    if (session.admin) {
                        const { results } = await env.DB.prepare('SELECT * FROM devices ORDER BY id ASC').all();
                        return json({ success: true, devices: (results || []).map(publicDevice) });
                    }
                    return json({ success: true, devices: await listDevices(env, session.uid) });
                }

                if (request.method === 'POST') {
                    if (session.admin) return json({ success: false, message: 'Cihazlar kullanıcı hesabından eklenir.' }, 400);
                    const count = await env.DB.prepare('SELECT COUNT(*) AS c FROM devices WHERE user_id = ?').bind(session.uid).first();
                    if (count && count.c >= 10) {
                        return json({ success: false, message: 'Bir hesapta en fazla 10 cihaz olabilir.' }, 400);
                    }
                    const body = await request.json().catch(() => ({}));
                    const name = ((body.name || '').trim() || 'Yeni Cihaz').slice(0, 60);
                    const created = await createDeviceForUser(env, session.uid, name, body.pairingCode);
                    return json({ success: true, device: created.device, deviceToken: created.token, reused: !!created.reused });
                }

                if (request.method === 'DELETE') {
                    const id = Number(url.searchParams.get('id'));
                    if (!id) return json({ success: false, message: 'Geçersiz cihaz.' }, 400);
                    const device = session.admin
                        ? await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(id).first()
                        : await env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?').bind(id, session.uid).first();
                    if (!device) return json({ success: false, message: 'Cihaz bulunamadı.' }, 404);

                    await env.DB.batch([
                        env.DB.prepare('DELETE FROM device_readings WHERE device_key = ?').bind(device.device_key),
                        env.DB.prepare('DELETE FROM device_commands WHERE device_key = ?').bind(device.device_key),
                        env.DB.prepare('DELETE FROM device_reading_history WHERE device_key = ?').bind(device.device_key),
                        env.DB.prepare('DELETE FROM devices WHERE id = ?').bind(id),
                    ]);
                    return json({ success: true });
                }
            }

            // --- /devices/discover --- (uygulama: son 10 dakikada çevrimiçi olan sahipsiz cihazlar)
            if (url.pathname === '/devices/discover' && request.method === 'GET') {
                const session = await getSessionUser(request, env);
                if (!session || !session.uid) return json({ success: false, message: 'Oturum bulunamadı.' }, 401);
                return json({ success: true, devices: await discoverUnclaimedDevices(env) });
            }

            // --- /devices/claim --- (cihaz şifresiyle sahiplenme; Wi-Fi şifresi gibi)
            if (url.pathname === '/devices/claim' && request.method === 'POST') {
                const session = await getSessionUser(request, env);
                if (!session || !session.uid) return json({ success: false, message: 'Oturum bulunamadı.' }, 401);
                const body = await request.json().catch(() => ({}));
                const result = await claimDeviceForUser(
                    env,
                    session.uid,
                    body.device_key || body.deviceKey,
                    body.password,
                    body.name
                );
                return json(result.body, result.status);
            }

            // --- /devices/rotate-token --- (cihaz token'ını yeniler; yeni token bir kez gösterilir)
            if (url.pathname === '/devices/rotate-token' && request.method === 'POST') {
                const session = await getSessionUser(request, env);
                if (!session || (!session.uid && !session.admin)) return json({ success: false, message: 'Oturum bulunamadı.' }, 401);

                const body = await request.json().catch(() => ({}));
                const id = Number(body.id);
                if (!id) return json({ success: false, message: 'Geçersiz cihaz.' }, 400);

                const device = session.admin
                    ? await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(id).first()
                    : await env.DB.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ?').bind(id, session.uid).first();
                if (!device) return json({ success: false, message: 'Cihaz bulunamadı.' }, 404);

                const token = randomDeviceToken();
                const tokenHash = await sha256Hex(token);
                await env.DB.prepare('UPDATE devices SET token_hash = ? WHERE id = ?').bind(tokenHash, id).run();
                return json({ success: true, deviceToken: token });
            }

            // --- /devices/rename --- (cihaz adını günceller)
            if (url.pathname === '/devices/rename' && request.method === 'POST') {
                const session = await getSessionUser(request, env);
                if (!session || (!session.uid && !session.admin)) return json({ success: false, message: 'Oturum bulunamadı.' }, 401);

                const body = await request.json().catch(() => ({}));
                const id = Number(body.id);
                const name = ((body.name || '').trim()).slice(0, 60);
                if (!id || !name) return json({ success: false, message: 'Cihaz ve ad gerekli.' }, 400);

                const device = session.admin
                    ? await env.DB.prepare('SELECT id FROM devices WHERE id = ?').bind(id).first()
                    : await env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').bind(id, session.uid).first();
                if (!device) return json({ success: false, message: 'Cihaz bulunamadı.' }, 404);

                await env.DB.prepare('UPDATE devices SET name = ? WHERE id = ?').bind(name, id).run();
                return json({ success: true });
            }

            // --- /device/latest --- (panel: cihazın son okuması + çevrimiçi durumu)
            if (url.pathname === '/device/latest' && request.method === 'GET') {
                const session = await getSessionUser(request, env);
                const deviceKey = (url.searchParams.get('device_key') || '').trim();
                if (!deviceKey) return json({ error: 'device_key gerekli.' }, 400);

                const device = await ownedDevice(env, session, deviceKey);
                if (!device) return json({ error: 'Yetkisiz.' }, 401);

                const row = await env.DB.prepare('SELECT payload, updated_at FROM device_readings WHERE device_key = ?').bind(deviceKey).first();
                if (!row) return json({ error: 'Henüz veri yok.', device: publicDevice(device) }, 404);

                const seen = sqliteTimeMs(device.last_seen_at);
                return json({
                    device: publicDevice(device),
                    payload: row.payload,
                    updatedAt: row.updated_at,
                    lastSeenAt: device.last_seen_at || null,
                    online: seen > 0 && (Date.now() - seen) < 15000,
                    silenceUntil: await getDeviceSilenceUntil(env, deviceKey),
                    serverTime: Date.now(),
                });
            }

            // --- /device/history --- (panel: son 24 saatin özetlenmiş grafiği)
            if (url.pathname === '/device/history' && request.method === 'GET') {
                const session = await getSessionUser(request, env);
                const deviceKey = (url.searchParams.get('device_key') || '').trim();
                if (!deviceKey) return json({ error: 'device_key gerekli.' }, 400);

                const device = await ownedDevice(env, session, deviceKey);
                if (!device) return json({ error: 'Yetkisiz.' }, 401);

                const hours = Math.max(1, Math.min(24, Number(url.searchParams.get('hours')) || 24));
                const { results } = await env.DB.prepare(
                    "SELECT strftime('%Y-%m-%dT%H:%M:00Z', created_at) AS bucket, " +
                    'AVG(sicaklik) AS sicaklik, AVG(nem) AS nem, MAX(gaz) AS gaz, MAX(esik) AS esik, ' +
                    "SUM(CASE WHEN durum LIKE '%ALARM%' THEN 1 ELSE 0 END) AS alarms " +
                    'FROM device_reading_history WHERE device_key = ? AND created_at >= datetime("now", ?) ' +
                    'GROUP BY bucket ORDER BY bucket ASC LIMIT 1500'
                ).bind(deviceKey, '-' + hours + ' hours').all();

                return json({
                    success: true,
                    deviceKey,
                    hours,
                    points: (results || []).map((r) => ({
                        t: r.bucket,
                        sicaklik: r.sicaklik == null ? null : Number(r.sicaklik),
                        nem: r.nem == null ? null : Number(r.nem),
                        gaz: r.gaz == null ? null : Number(r.gaz),
                        esik: r.esik == null ? null : Number(r.esik),
                        alarm: Number(r.alarms) > 0,
                    })),
                });
            }

            // --- /device/register (POST) --- (kart fabrika kimliğini + cihaz şifresini bildirir)
            if (url.pathname === '/device/register' && request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const result = await registerDeviceRecord(env, body, request);
                return json(result.body, result.status);
            }

            // --- /device/report (POST) --- (Deneyap Kart / ESP32 buraya periyodik veri gönderir)
            if (url.pathname === '/device/report' && request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const deviceKey = (body.device_key || '').trim();
                const payload = typeof body.payload === 'string' ? body.payload : JSON.stringify(body.payload || {});
                if (!deviceKey) return json({ error: 'device_key gerekli.' }, 400);
                if (payload.length > 2000) return json({ error: 'Veri çok büyük.' }, 413);

                const device = await env.DB.prepare('SELECT * FROM devices WHERE device_key = ?').bind(deviceKey).first();
                if (!device) return json({ error: 'Cihaz kayıtlı değil.' }, 404);
                if (!(await verifyDeviceRequest(request, env, device))) return json({ error: 'Yetkisiz cihaz.' }, 401);

                const t = parseTelemetry(payload);
                // Sayaç: ALARM_SUSTURULDU / GERI_SAYIM bilgisini ortak duruma yaz.
                const silenceUntil = await syncSilenceFromPayload(env, deviceKey, payload);
                const statements = [
                    env.DB.prepare(
                        'INSERT INTO device_readings (device_key, payload, updated_at) VALUES (?, ?, datetime("now")) ' +
                        'ON CONFLICT(device_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at'
                    ).bind(deviceKey, payload),
                    env.DB.prepare('UPDATE devices SET last_seen_at = datetime("now") WHERE device_key = ?').bind(deviceKey),
                    env.DB.prepare(
                        'INSERT INTO device_reading_history (device_key, sicaklik, nem, gaz, esik, durum) VALUES (?, ?, ?, ?, ?, ?)'
                    ).bind(deviceKey, t.sicaklik, t.nem, t.gaz, t.esik, t.durum),
                ];
                await env.DB.batch(statements);

                // Yaklaşık her 50 okumada bir 24 saatten eski kayıtları temizle.
                if (Math.random() < 0.02) {
                    await env.DB.prepare('DELETE FROM device_reading_history WHERE created_at < datetime("now", "-25 hours")').run();
                }

                return json({
                    status: 'ok',
                    serverTime: Date.now(),
                    silenceUntil,
                    claimed: Number(device.user_id) > 0,
                });
            }

            // --- /device/command (POST) --- (panel: komutu kuyruğa koyar, örn. "kapat")
            if (url.pathname === '/device/command' && request.method === 'POST') {
                const session = await getSessionUser(request, env);
                const body = await request.json().catch(() => ({}));
                const deviceKey = (body.device_key || '').trim();
                const command = (body.command || '').trim();
                if (!deviceKey || !command) return json({ error: 'device_key ve command gerekli.' }, 400);
                if (command.length > 200) return json({ error: 'Komut çok uzun.' }, 400);

                const device = await ownedDevice(env, session, deviceKey);
                if (!device) return json({ error: 'Yetkisiz.' }, 401);

                await env.DB.prepare(
                    'INSERT INTO device_commands (device_key, command, updated_at) VALUES (?, ?, datetime("now")) ' +
                    'ON CONFLICT(device_key) DO UPDATE SET command = excluded.command, updated_at = excluded.updated_at'
                ).bind(deviceKey, command).run();

                // "kapat" sunucuya ulastigi anda sayac baslar; cihaz da bu mutlak
                // zamana gore sayar. Boylece telefon/panel/ekran senkron kalir.
                let silenceUntil = 0;
                if (command === 'kapat' || command === 'alarm_kapat') {
                    const seen = sqliteTimeMs(device.last_seen_at);
                    const online = seen > 0 && (Date.now() - seen) < 20000;
                    if (online && (await deviceLooksAlarmed(env, deviceKey))) {
                        silenceUntil = Date.now() + 50000;
                        await setDeviceSilenceUntil(env, deviceKey, silenceUntil);
                    } else {
                        silenceUntil = await getDeviceSilenceUntil(env, deviceKey);
                    }
                } else {
                    silenceUntil = await getDeviceSilenceUntil(env, deviceKey);
                }

                return json({ status: 'ok', silenceUntil, serverTime: Date.now() });
            }

            // --- /device/command (GET) --- (cihaz periyodik olarak buraya bakar; okunan komut hemen silinir)
            if (url.pathname === '/device/command' && request.method === 'GET') {
                const deviceKey = (url.searchParams.get('device_key') || '').trim();
                if (!deviceKey) return json({ error: 'device_key gerekli.' }, 400);

                const device = await env.DB.prepare('SELECT * FROM devices WHERE device_key = ?').bind(deviceKey).first();
                if (!device) return json({ error: 'Cihaz kayıtlı değil.' }, 404);
                if (!(await verifyDeviceRequest(request, env, device))) return json({ error: 'Yetkisiz cihaz.' }, 401);

                const row = await env.DB.prepare('SELECT command FROM device_commands WHERE device_key = ?').bind(deviceKey).first();
                const silenceUntil = await getDeviceSilenceUntil(env, deviceKey);
                if (row) {
                    await env.DB.batch([
                        env.DB.prepare('DELETE FROM device_commands WHERE device_key = ?').bind(deviceKey),
                        env.DB.prepare('UPDATE devices SET last_seen_at = datetime("now") WHERE device_key = ?').bind(deviceKey),
                    ]);
                    return json({ command: row.command, silenceUntil, serverTime: Date.now(), claimed: Number(device.user_id) > 0 });
                }
                await env.DB.prepare('UPDATE devices SET last_seen_at = datetime("now") WHERE device_key = ?').bind(deviceKey).run();
                return json({ command: null, silenceUntil, serverTime: Date.now(), claimed: Number(device.user_id) > 0 });
            }

            // ========================================================================
            // TechnoSupport — destek talepleri + AI asistan
            // ========================================================================

            // --- /api/support/tickets (GET) — kendi taleplerim (admin ise tümü) ---
            if (url.pathname === '/api/support/tickets' && request.method === 'GET') {
                if (isAdmin(request, env)) {
                    return json({ tickets: await listSupportTickets(env, null) });
                }
                const user = await supportSessionUser(request, env);
                if (!user) return json({ error: 'Oturum gerekli.' }, 401);
                const tickets = await listSupportTickets(env, { userId: user.id, email: user.email });
                return json({ tickets, user: { name: user.full_name || '', email: user.email } });
            }

            // --- /api/support/tickets (POST) — yeni destek talebi (FireEye hesabı gerekli) ---
            if (url.pathname === '/api/support/tickets' && request.method === 'POST') {
                const user = await supportSessionUser(request, env);
                if (!user) return json({ error: 'Talep açmak için FireEye hesabınızla giriş yapın.' }, 401);

                const body = await request.json().catch(() => null);
                if (!body) return json({ error: 'Geçersiz JSON gövde.' }, 400);
                // Kimlik her zaman oturumdan alınır; istemciden gelen ad/e-posta yok sayılır.
                const name = (user.full_name || '').trim() || user.email;
                const email = user.email;
                const subject = String(body.subject || '').trim();
                const message = String(body.message || '').trim();
                if (!subject || !message) {
                    return json({ error: 'subject ve message gerekli.' }, 400);
                }
                if (subject.length > 200 || message.length > 4000) {
                    return json({ error: 'Alanlar çok uzun.' }, 400);
                }
                await ensureSupportTables(env);
                const ins = await env.DB.prepare(
                    'INSERT INTO support_tickets (name, email, subject, message, user_id) VALUES (?, ?, ?, ?, ?)'
                ).bind(name, email, subject, message, user.id).run();
                return json({ status: 'ok', id: ins.meta.last_row_id });
            }

            // --- /api/support/tickets/:id (PATCH) — yanıtla / durum değiştir (admin) ---
            if (url.pathname.startsWith('/api/support/tickets/') && (request.method === 'PATCH' || request.method === 'DELETE')) {
                if (!isAdmin(request, env)) return json({ error: 'Yetkisiz.' }, 401);
                const idMatch = url.pathname.match(/^\/api\/support\/tickets\/(\d+)$/);
                if (!idMatch) return json({ error: 'Geçersiz ticket ID.' }, 400);
                const ticketId = parseInt(idMatch[1], 10);

                await ensureSupportTables(env);
                const exists = await env.DB.prepare('SELECT id FROM support_tickets WHERE id = ?').bind(ticketId).first();
                if (!exists) return json({ error: 'Ticket bulunamadı.' }, 404);

                if (request.method === 'DELETE') {
                    await env.DB.batch([
                        env.DB.prepare('DELETE FROM support_ticket_replies WHERE ticket_id = ?').bind(ticketId),
                        env.DB.prepare('DELETE FROM support_tickets WHERE id = ?').bind(ticketId),
                    ]);
                    return json({ status: 'ok', deleted: ticketId });
                }

                const body = await request.json().catch(() => null);
                if (!body) return json({ error: 'Geçersiz JSON gövde.' }, 400);

                if (body.reply) {
                    await env.DB.prepare(
                        'INSERT INTO support_ticket_replies (ticket_id, author, text) VALUES (?, ?, ?)'
                    ).bind(ticketId, 'Yetkili', String(body.reply).trim()).run();
                }
                if (body.status) {
                    const st = body.status === 'closed' ? 'closed' : 'open';
                    await env.DB.prepare(
                        'UPDATE support_tickets SET status = ?, updated_at = datetime("now") WHERE id = ?'
                    ).bind(st, ticketId).run();
                }
                return json({ status: 'ok' });
            }

            // --- /api/support/auth/login — yönetici girişi (Basic auth üzerinden doğrulanır) ---
            if (url.pathname === '/api/support/auth/login' && request.method === 'POST') {
                const body = await request.json().catch(() => null);
                if (!body) return json({ error: 'Geçersiz JSON gövde.' }, 400);
                const user = String(body.username || '').trim();
                const pass = String(body.password || '').trim();
                const expectedUser = (env.ADMIN_USER || 'TechnoStudios11').trim();
                const expectedPass = (env.ADMIN_PASS || 'giradmine').trim();
                if (user === expectedUser && pass === expectedPass) {
                    return json({ ok: true, token: 'basic-' + btoa(user + ':' + pass) });
                }
                return json({ error: 'Kullanıcı adı veya şifre hatalı.' }, 401);
            }

            // --- /api/support/auth/me — oturum durumu (admin Basic veya FireEye Bearer) ---
            if (url.pathname === '/api/support/auth/me' && request.method === 'GET') {
                if (isAdmin(request, env)) return json({ authenticated: true, user: 'admin' });
                const user = await supportSessionUser(request, env);
                if (user) return json({ authenticated: true, user: { name: user.full_name || '', email: user.email } });
                return json({ authenticated: false }, 401);
            }

            // --- /api/support/auth/google — Google ile giriş (ID token) ---
            if (url.pathname === '/api/support/auth/google' && request.method === 'POST') {
                if (!env.SESSION_SECRET) return json({ success: false, message: 'Sunucu yapılandırma hatası.' }, 500);
                if (!env.GOOGLE_CLIENT_ID) return json({ success: false, message: 'Google girişi sunucuda yapılandırılmadı.' }, 500);
                const body = await request.json().catch(() => ({}));
                const credential = String(body.credential || '');
                if (!credential) return json({ success: false, message: 'Google kimliği eksik.' }, 400);
                const info = await verifyGoogleIdToken(env, credential);
                if (info.error) return json({ success: false, message: info.error }, info.status || 401);
                return json(await oauthUserSession(env, info.email, info.fullName, 'google'));
            }

            // --- /api/support/auth/microsoft — Microsoft ile giriş (authorization code) ---
            if (url.pathname === '/api/support/auth/microsoft' && request.method === 'POST') {
                if (!env.SESSION_SECRET) return json({ success: false, message: 'Sunucu yapılandırma hatası.' }, 500);
                const body = await request.json().catch(() => ({}));
                const code = String(body.code || '');
                if (!code) return json({ success: false, message: 'Microsoft kimlik kodu eksik.' }, 400);
                const info = await verifyMicrosoftCode(env, code);
                if (info.error) return json({ success: false, message: info.error }, info.status || 401);
                return json(await oauthUserSession(env, info.email, info.fullName, 'microsoft'));
            }

            // --- /api/support/auth/github — GitHub ile giriş (authorization code) ---
            if (url.pathname === '/api/support/auth/github' && request.method === 'POST') {
                if (!env.SESSION_SECRET) return json({ success: false, message: 'Sunucu yapılandırma hatası.' }, 500);
                const body = await request.json().catch(() => ({}));
                const code = String(body.code || '');
                if (!code) return json({ success: false, message: 'GitHub kimlik kodu eksik.' }, 400);
                const info = await verifyGitHubCode(env, code);
                if (info.error) return json({ success: false, message: info.error }, info.status || 401);
                return json(await oauthUserSession(env, info.email, info.fullName, 'github'));
            }

            // --- /api/support/ai/chat — AI asistan (Kilo Gateway + Nemotron) ---
            if (url.pathname === '/api/support/ai/chat' && request.method === 'POST') {
                const body = await request.json().catch(() => null);
                if (!body) return json({ error: 'Geçersiz JSON gövde.' }, 400);
                const message = String(body.message || '').trim();
                if (!message) return json({ error: 'message gerekli.' }, 400);
                const result = await supportAIChat(env, message, body.lang || 'tr', body.systemPrompt || '');
                if (result.error) return json({ error: result.error }, result.status || 500);
                return json({ answer: result.answer, model: result.model, provider: 'kilo' });
            }

            return json({ error: 'Bulunamadı.' }, 404);
        } catch (err) {
            return json({ error: 'Sunucu hatası: ' + err.message }, 500);
        }
    },
};
