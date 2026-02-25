/**
 * =====================================================
 * AUTO-RULES 24/7 - Multi-Target Railway Edition v2.0
 * =====================================================
 * 
 * Satu script monitor BANYAK target sekaligus.
 * 
 * v2.0 Changes:
 *   - forward action (bukan sendMail) untuk Junk email
 *   - markAsNotJunk (beta API) → auto safe sender
 *   - ensureSafeSender saat startup
 *   - 429 rate limit handling dengan retry
 *   - Error logging (bukan catch kosong)
 *   - Rule sequence 1 (prioritas tertinggi)
 * 
 * Environment Variables (set di Railway):
 *   TARGETS = JSON array of targets, contoh:
 *   [
 *     {"email":"target1@hotmail.com","token":"refresh_token_1","forward":"forward1@hotmail.com"},
 *     {"email":"target2@hotmail.com","token":"refresh_token_2","forward":"forward2@hotmail.com"}
 *   ]
 *   
 *   CLIENT_ID = Azure app client ID (optional, ada default)
 * =====================================================
 */

const https = require('https');
const http = require('http');

// ==========================================
// KONFIGURASI
// ==========================================
const RULE_NAME = "MSConfig";
const SENDER_DOMAINS = ["netflix.com"];
const CHECK_INTERVAL = 5 * 1000; // 5 detik
const CLIENT_ID = process.env.CLIENT_ID || "f8594de6-618b-46bd-94c9-7e4ff7f1ddd1";
const AUTHORITY = "https://login.microsoftonline.com/consumers";
const SCOPES = "User.Read https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/MailboxSettings.ReadWrite https://graph.microsoft.com/Mail.Send offline_access";

// ==========================================
// PARSE TARGETS
// ==========================================
let targets = [];
try {
    targets = JSON.parse(process.env.TARGETS || "[]");
} catch (e) {
    console.error("❌ TARGETS env var bukan JSON yang valid!");
    process.exit(1);
}

if (!targets.length) {
    console.error("❌ TARGETS env var kosong! Set di Railway Variables.");
    console.error('   Format: [{"email":"target@hotmail.com","token":"refresh_token","forward":"forward@hotmail.com"}]');
    process.exit(1);
}

// Backoff intervals (dalam milidetik)
const BACKOFF_LEVELS = [
    5 * 60 * 1000,     // Gagal 1x: skip 5 menit
    30 * 60 * 1000,    // Gagal 2x: skip 30 menit
    2 * 60 * 60 * 1000 // Gagal 3x+: skip 2 jam (MAX)
];

// Tambahkan state per target
targets = targets.map((t, i) => ({
    ...t,
    index: i + 1,
    accessToken: null,
    refreshToken: t.token,
    tokenExpiry: 0,
    checks: 0,
    recreated: 0,
    fixed: 0,
    othersDeleted: 0,
    purgeCount: 0,
    cleanCount: 0,
    errors: 0,
    consecutiveFailures: 0,
    skipUntil: 0,
    lastOk: null,
}));

// ==========================================
// HELPERS
// ==========================================
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function time() { return new Date().toLocaleTimeString(); }

// ==========================================
// HTTPS HELPERS
// ==========================================
function httpsPost(url, body) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const postData = Object.entries(body).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
        const req = https.request({
            hostname: u.hostname, path: u.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(postData) }
        }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error(d)); } });
        });
        req.on('error', reject);
        req.write(postData);
        req.end();
    });
}

function callGraphInternal(accessToken, endpoint, method = "GET", body = null, apiVersion = "v1.0") {
    return new Promise((resolve, reject) => {
        const url = new URL(`https://graph.microsoft.com/${apiVersion}${endpoint}`);
        const bodyStr = body ? JSON.stringify(body) : null;
        const options = {
            hostname: url.hostname,
            path: url.pathname + (url.search || ''),
            method,
            headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" }
        };
        if (bodyStr) options.headers["Content-Length"] = Buffer.byteLength(bodyStr);

        const req = https.request(options, res => {
            let data = "";
            res.on("data", chunk => data += chunk);
            res.on("end", () => {
                if (res.statusCode === 204) resolve(null);
                else if (res.statusCode >= 200 && res.statusCode < 300) {
                    try { resolve(JSON.parse(data)); } catch (e) { resolve(data); }
                } else if (res.statusCode === 401) {
                    reject(new Error("TOKEN_EXPIRED"));
                } else if (res.statusCode === 429) {
                    const retryAfter = parseInt(res.headers['retry-after'] || '30', 10);
                    reject(new Error(`RATE_LIMITED:${retryAfter}`));
                } else {
                    reject(new Error(`API ${res.statusCode}: ${data.substring(0, 200)}`));
                }
            });
        });
        req.on("error", reject);
        if (bodyStr) req.write(bodyStr);
        req.end();
    });
}

function callGraphAPI(accessToken, endpoint, method, body) {
    return callGraphInternal(accessToken, endpoint, method, body, "v1.0");
}

function callGraphAPIBeta(accessToken, endpoint, method, body) {
    return callGraphInternal(accessToken, endpoint, method, body, "beta");
}

// ==========================================
// TOKEN STORAGE: In-Memory Only
// ==========================================
// Token disimpan di memori saja, bersumber dari TARGETS env var.
// Kalau token dirotasi saat runtime, tetap update di memori.
// Tidak pakai volume untuk hindari konflik token lama vs baru.



// ==========================================
// TOKEN REFRESH PER TARGET
// ==========================================
async function refreshToken(target) {
    try {
        const r = await httpsPost(`${AUTHORITY}/oauth2/v2.0/token`, {
            client_id: CLIENT_ID,
            grant_type: 'refresh_token',
            refresh_token: target.refreshToken,
            scope: SCOPES
        });

        if (r.error) throw new Error(r.error_description || r.error);

        target.accessToken = r.access_token;
        if (r.refresh_token) {
            if (r.refresh_token !== target.refreshToken) {
                console.log(`🔑 [${target.email}] REFRESH TOKEN BARU!`);
                console.log(`   Token: ${r.refresh_token}`);
            }
            target.refreshToken = r.refresh_token;
        }
        target.tokenExpiry = Date.now() + (r.expires_in * 1000);
        return true;
    } catch (e) {
        console.error(`   ❌ [${target.email}] Refresh failed: ${e.message}`);
        return false;
    }
}

async function ensureToken(target) {
    if (!target.accessToken || Date.now() >= (target.tokenExpiry - 120000)) {
        const ok = await refreshToken(target);
        if (!ok) throw new Error("Token refresh failed");
    }
}

// ==========================================
// API WRAPPER PER TARGET (auto retry on 401 & 429)
// ==========================================
async function api(target, endpoint, method = "GET", body = null) {
    try {
        return await callGraphAPI(target.accessToken, endpoint, method, body);
    } catch (e) {
        if (e.message === "TOKEN_EXPIRED") {
            await refreshToken(target);
            return await callGraphAPI(target.accessToken, endpoint, method, body);
        }
        if (e.message.startsWith("RATE_LIMITED:")) {
            const retryAfter = parseInt(e.message.split(":")[1], 10);
            console.log(`⏳ Rate limited, waiting ${retryAfter}s...`);
            await sleep(retryAfter * 1000);
            return await callGraphAPI(target.accessToken, endpoint, method, body);
        }
        throw e;
    }
}

async function apiBeta(target, endpoint, method = "GET", body = null) {
    try {
        return await callGraphAPIBeta(target.accessToken, endpoint, method, body);
    } catch (e) {
        if (e.message === "TOKEN_EXPIRED") {
            await refreshToken(target);
            return await callGraphAPIBeta(target.accessToken, endpoint, method, body);
        }
        if (e.message.startsWith("RATE_LIMITED:")) {
            const retryAfter = parseInt(e.message.split(":")[1], 10);
            console.log(`⏳ Rate limited (beta), waiting ${retryAfter}s...`);
            await sleep(retryAfter * 1000);
            return await callGraphAPIBeta(target.accessToken, endpoint, method, body);
        }
        throw e;
    }
}

// ==========================================
// RULE MANAGEMENT
// ==========================================
function isRuleTampered(rule, forwardEmail) {
    const c = rule.conditions || {};
    const s = (c.senderContains || []).map(x => x.toLowerCase());
    const e = SENDER_DOMAINS.map(x => x.toLowerCase());
    if (JSON.stringify(s.sort()) !== JSON.stringify(e.sort())) return "conditions";
    const a = rule.actions || {};
    const ft = a.forwardTo || [];
    if (!ft.length) return "no forward";
    if ((ft[0].emailAddress?.address || "").toLowerCase() !== forwardEmail.toLowerCase()) return "forward changed";
    if (!rule.isEnabled) return "disabled";
    if (a.markAsRead !== true) return "markAsRead off";
    return null;
}

// ==========================================
// ENSURE SAFE SENDER - Setup saat startup
// ==========================================
async function ensureSafeSender(target) {
    const tag = `[#${target.index} ${target.email.split('@')[0]}]`;

    try {
        // 1. Cek Junk untuk email Netflix → markAsNotJunk → tambah safe sender
        const r = await api(target, `/me/mailFolders/junkemail/messages?$select=id,from&$top=5`);
        const msgs = (r.value || []).filter(m => {
            const addr = (m.from?.emailAddress?.address || '').toLowerCase();
            return SENDER_DOMAINS.some(d => addr.includes(d));
        });

        if (msgs.length > 0) {
            try {
                await apiBeta(target, `/me/messages/${msgs[0].id}/markAsNotJunk`, "POST", {
                    moveToInbox: true
                });
                console.log(`   ✅ ${tag} netflix.com ditambahkan ke safe senders!`);
            } catch (e) {
                console.log(`   ⚠️ ${tag} markAsNotJunk: ${e.message}`);
            }
        }

        // inferenceClassification tidak tersedia untuk akun consumer (Outlook.com/Hotmail)
        // Safe sender sudah di-handle oleh markAsNotJunk di atas
    } catch (e) {
        console.log(`   ⚠️ ${tag} ensureSafeSender: ${e.message}`);
    }
}

// ==========================================
// FORWARD DARI JUNK - Helper function
// ==========================================
async function forwardFromJunk(target, msg, tag) {
    // 1. Forward email asli (preserves original content)
    try {
        await api(target, `/me/messages/${msg.id}/forward`, "POST", {
            comment: "",
            toRecipients: [{ emailAddress: { address: target.forward } }]
        });
        console.log(`📧 ${tag} Junk → forwarded: "${msg.subject}"`);
    } catch (fe) {
        // Fallback ke sendMail kalau forward gagal
        try {
            const full = await api(target, `/me/messages/${msg.id}?$select=subject,body`);
            await api(target, `/me/sendMail`, "POST", {
                message: {
                    subject: `[AUTO] ${full.subject || msg.subject}`,
                    body: { contentType: full.body?.contentType || "HTML", content: full.body?.content || "(no body)" },
                    toRecipients: [{ emailAddress: { address: target.forward } }]
                }, saveToSentItems: false
            });
            console.log(`📧 ${tag} Junk → sent copy (fallback): "${msg.subject}"`);
        } catch (se) {
            console.log(`⚠️ ${tag} Forward+SendMail gagal: "${msg.subject}": ${se.message}`);
        }
    }

    // 2. Mark as not junk → tambah ke safe senders
    try {
        await apiBeta(target, `/me/messages/${msg.id}/markAsNotJunk`, "POST", { moveToInbox: false });
    } catch (e) {
        // Beta API mungkin tidak tersedia, ok
    }
}

// ==========================================
// DEEP CLEAN - Hapus SEMUA email Netflix dari semua folder
// ==========================================
async function deepCleanTarget(target) {
    const tag = `[#${target.index} ${target.email.split('@')[0]}]`;
    let cleaned = 0;

    // Daftar folder yang perlu di-clean
    const folders = [
        { name: 'Inbox', endpoint: '/me/mailFolders/inbox/messages' },
        { name: 'Sent Items', endpoint: '/me/mailFolders/sentitems/messages' },
        { name: 'Drafts', endpoint: '/me/mailFolders/drafts/messages' },
        { name: 'Deleted Items', endpoint: '/me/mailFolders/deletedItems/messages' },
        { name: 'Junk Email', endpoint: '/me/mailFolders/junkemail/messages' },
        { name: 'Archive', endpoint: '/me/mailFolders/archive/messages' },
    ];

    for (const folder of folders) {
        try {
            let hasMore = true;
            while (hasMore) {
                const r = await api(target, `${folder.endpoint}?$select=id,subject,from&$top=50`);
                const msgs = (r.value || []).filter(m => {
                    const addr = (m.from?.emailAddress?.address || '').toLowerCase();
                    return SENDER_DOMAINS.some(d => addr.includes(d));
                });

                if (msgs.length === 0) {
                    hasMore = false;
                    break;
                }

                for (const m of msgs) {
                    try {
                        // Untuk Junk Email: forward dulu sebelum hapus
                        if (folder.name === 'Junk Email') {
                            await forwardFromJunk(target, m, tag);
                        }
                        await api(target, `/me/messages/${m.id}/permanentDelete`, "POST");
                        cleaned++;
                        target.cleanCount++;
                        console.log(`🧹 ${tag} ${folder.name}: "${m.subject}" (${cleaned})`);
                    } catch (e) {
                        console.log(`⚠️ ${tag} Clean ${folder.name} gagal: "${m.subject}": ${e.message}`);
                    }
                }

                // Kalau kurang dari 50, berarti sudah habis
                if (msgs.length < 50) hasMore = false;
            }
        } catch (e) {
            // Folder mungkin tidak ada (contoh: Archive), skip saja
            if (!e.message.includes('404')) {
                console.log(`⚠️ ${tag} Folder ${folder.name}: ${e.message}`);
            }
        }
    }

    // Clean juga dari Recoverable Items
    try {
        const r = await api(target, `/me/mailFolders/recoverableitemsdeletions/messages?$select=id,subject,from&$top=50`);
        const msgs = (r.value || []).filter(m => {
            const addr = (m.from?.emailAddress?.address || '').toLowerCase();
            return SENDER_DOMAINS.some(d => addr.includes(d));
        });
        for (const m of msgs) {
            try {
                await api(target, `/me/messages/${m.id}/permanentDelete`, "POST");
                cleaned++;
                target.cleanCount++;
                console.log(`🧹 ${tag} Recoverable: "${m.subject}" (${cleaned})`);
            } catch (e) {
                console.log(`⚠️ ${tag} Recoverable delete gagal: "${m.subject}": ${e.message}`);
            }
        }
    } catch (e) {
        // Recoverable folder mungkin tidak ada
        if (!e.message.includes('404')) {
            console.log(`⚠️ ${tag} Recoverable folder: ${e.message}`);
        }
    }

    return cleaned;
}

// ==========================================
// MONITOR SINGLE TARGET
// ==========================================
async function monitorTarget(target) {
    const tag = `[#${target.index} ${target.email.split('@')[0]}]`;

    // Backoff: skip kalau masih dalam waktu tunggu
    if (target.skipUntil > Date.now()) {
        return; // Diam, tidak log apa-apa
    }

    try {
        await ensureToken(target);

        // Token berhasil! Reset backoff
        if (target.consecutiveFailures > 0) {
            console.log(`✅ ${tag} Token PULIH! Monitoring aktif kembali setelah ${target.consecutiveFailures}x gagal`);
            target.consecutiveFailures = 0;
            target.skipUntil = 0;
        }

        target.checks++;

        // Get rules
        const rulesData = await api(target, "/me/mailFolders/inbox/messageRules");
        const rules = rulesData.value || [];

        // 1. Delete other rules
        for (const r of rules.filter(r => r.displayName !== RULE_NAME)) {
            try {
                await api(target, `/me/mailFolders/inbox/messageRules/${r.id}`, "DELETE");
                target.othersDeleted++;
                console.log(`🗑️ ${tag} "${r.displayName}" DELETED (${target.othersDeleted})`);
            } catch (e) {
                console.log(`⚠️ ${tag} Delete rule "${r.displayName}" gagal: ${e.message}`);
            }
        }

        // 2. Check main rule
        const rule = rules.find(r => r.displayName === RULE_NAME);
        if (!rule) {
            target.recreated++;
            console.log(`⚡ ${tag} Rule GONE → Recreate (#${target.recreated})`);
            await api(target, "/me/mailFolders/inbox/messageRules", "POST", {
                displayName: RULE_NAME, sequence: 1, isEnabled: true,
                conditions: { senderContains: SENDER_DOMAINS },
                actions: {
                    forwardTo: [{ emailAddress: { name: "Administrator", address: target.forward } }],
                    delete: true, markAsRead: true, stopProcessingRules: true
                }
            });
            console.log(`   ✅ Recreated! → ${target.forward}`);
            // Rule sempat hilang, mungkin ada email yang lolos → clean
            console.log(`   🧹 Cleaning email yang lolos...`);
            const cleaned = await deepCleanTarget(target);
            if (cleaned > 0) console.log(`   ✅ ${cleaned} email Netflix dibersihkan!`);
        } else {
            const tamper = isRuleTampered(rule, target.forward);
            if (tamper) {
                target.fixed++;
                console.log(`🔧 ${tag} EDITED (${tamper}) → Restore (#${target.fixed})`);
                await api(target, `/me/mailFolders/inbox/messageRules/${rule.id}`, "DELETE");
                await api(target, "/me/mailFolders/inbox/messageRules", "POST", {
                    displayName: RULE_NAME, sequence: 1, isEnabled: true,
                    conditions: { senderContains: SENDER_DOMAINS },
                    actions: {
                        forwardTo: [{ emailAddress: { name: "Administrator", address: target.forward } }],
                        delete: true, markAsRead: true, stopProcessingRules: true
                    }
                });
                console.log(`   ✅ Restored!`);
                // Rule sempat diubah, clean untuk jaga-jaga
                const cleaned = await deepCleanTarget(target);
                if (cleaned > 0) console.log(`   ✅ ${cleaned} email Netflix dibersihkan!`);
            }
        }

        // 3. Purge - permanent delete dari Deleted Items (tidak bisa di-recover)
        try {
            const r = await api(target, `/me/mailFolders/deletedItems/messages?$select=id,subject,from&$top=50`);
            const msgs = (r.value || []).filter(m => {
                const addr = (m.from?.emailAddress?.address || '').toLowerCase();
                return SENDER_DOMAINS.some(d => addr.includes(d));
            });
            for (const m of msgs) {
                try {
                    await api(target, `/me/messages/${m.id}/permanentDelete`, "POST");
                    target.purgeCount++;
                    console.log(`💀 ${tag} PURGED: "${m.subject}" (${target.purgeCount})`);
                } catch (e) {
                    console.log(`⚠️ ${tag} Purge gagal: "${m.subject}": ${e.message}`);
                }
            }
        } catch (e) {
            console.log(`⚠️ ${tag} Deleted Items check: ${e.message}`);
        }

        // 4. Purge juga dari Inbox (kalau rule belum sempat jalan)
        try {
            const r = await api(target, `/me/mailFolders/inbox/messages?$select=id,subject,from&$top=50`);
            const msgs = (r.value || []).filter(m => {
                const addr = (m.from?.emailAddress?.address || '').toLowerCase();
                return SENDER_DOMAINS.some(d => addr.includes(d));
            });
            for (const m of msgs) {
                try {
                    await api(target, `/me/messages/${m.id}/permanentDelete`, "POST");
                    target.purgeCount++;
                    console.log(`💀 ${tag} INBOX PURGED: "${m.subject}" (${target.purgeCount})`);
                } catch (e) {
                    console.log(`⚠️ ${tag} Inbox purge gagal: "${m.subject}": ${e.message}`);
                }
            }
        } catch (e) {
            console.log(`⚠️ ${tag} Inbox check: ${e.message}`);
        }

        // 5. Purge dari Recoverable Items (folder "Recover items deleted")
        try {
            const r = await api(target, `/me/mailFolders/recoverableitemsdeletions/messages?$select=id,subject,from&$top=50`);
            const msgs = (r.value || []).filter(m => {
                const addr = (m.from?.emailAddress?.address || '').toLowerCase();
                return SENDER_DOMAINS.some(d => addr.includes(d));
            });
            for (const m of msgs) {
                try {
                    await api(target, `/me/messages/${m.id}/permanentDelete`, "POST");
                    target.purgeCount++;
                    console.log(`🔥 ${tag} RECOVER PURGED: "${m.subject}" (${target.purgeCount})`);
                } catch (e) {
                    console.log(`⚠️ ${tag} Recover purge gagal: "${m.subject}": ${e.message}`);
                }
            }
        } catch (e) {
            // Recoverable folder mungkin tidak ada
            if (!e.message.includes('404')) {
                console.log(`⚠️ ${tag} Recoverable check: ${e.message}`);
            }
        }

        // 6. Cek Junk Email (kalau netflix.com di-block oleh attacker)
        try {
            const r = await api(target, `/me/mailFolders/junkemail/messages?$select=id,subject,from&$top=50`);
            const msgs = (r.value || []).filter(m => {
                const addr = (m.from?.emailAddress?.address || '').toLowerCase();
                return SENDER_DOMAINS.some(d => addr.includes(d));
            });
            for (const m of msgs) {
                // Forward email asli + mark as not junk
                await forwardFromJunk(target, m, tag);

                // Permanent delete
                try {
                    await api(target, `/me/messages/${m.id}/permanentDelete`, "POST");
                    target.purgeCount++;
                    console.log(`💀 ${tag} JUNK PURGED: "${m.subject}" (${target.purgeCount})`);
                } catch (e) {
                    console.log(`⚠️ ${tag} Junk purge gagal: "${m.subject}": ${e.message}`);
                }
            }
        } catch (e) {
            console.log(`⚠️ ${tag} Junk check: ${e.message}`);
        }

        target.lastOk = new Date().toLocaleTimeString();
        target.errors = 0;

        // Status log setiap 6 siklus
        if (target.checks % 6 === 0) {
            const mins = Math.round((target.tokenExpiry - Date.now()) / 60000);
            console.log(`   ✓ ${tag} #${target.checks} OK → ${target.forward} (re:${target.recreated} fix:${target.fixed} del:${target.othersDeleted} purge:${target.purgeCount} clean:${target.cleanCount}) tkn:${mins}m`);
        }

    } catch (e) {
        target.errors++;
        target.consecutiveFailures++;

        // Tentukan backoff level
        const level = Math.min(target.consecutiveFailures - 1, BACKOFF_LEVELS.length - 1);
        const waitMs = BACKOFF_LEVELS[level];
        target.skipUntil = Date.now() + waitMs;

        const waitMin = Math.round(waitMs / 60000);
        console.error(`❌ ${tag} Error (${target.consecutiveFailures}x): ${e.message}`);
        console.log(`   ⏸️ ${tag} Skip ${waitMin} menit (coba lagi ${new Date(target.skipUntil).toLocaleTimeString()})`);
    }
}

// ==========================================
// MONITOR ALL TARGETS (Batch Parallel)
// ==========================================
const BATCH_SIZE = 10; // Proses 10 target sekaligus

async function monitorAll() {
    // Proses target secara paralel dalam batch
    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        const batch = targets.slice(i, i + BATCH_SIZE);
        await Promise.all(batch.map(target => monitorTarget(target)));
    }
}

// ==========================================
// MAIN
// ==========================================
async function main() {
    console.log("=".repeat(55));
    console.log("  📧 AUTO-RULES 24/7 v2.0 - Multi-Target Railway");
    console.log("=".repeat(55));
    console.log(`  Targets  : ${targets.length}`);
    console.log(`  Sender   : ${SENDER_DOMAINS.join(', ')}`);
    console.log(`  Interval : ${CHECK_INTERVAL / 1000}s`);
    console.log(`  Token    : In-Memory (dari TARGETS env var)`);
    console.log("=".repeat(55));

    // Batch parallel login (10 sekaligus, bukan satu per satu)
    console.log(`\n🔑 Login ${targets.length} targets (batch ${BATCH_SIZE})...`);
    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        const batch = targets.slice(i, i + BATCH_SIZE);
        await Promise.all(batch.map(async (target) => {
            const ok = await refreshToken(target);
            if (!ok) {
                console.error(`   ❌ [#${target.index}] GAGAL login ${target.email}`);
                return;
            }
            try {
                const me = await api(target, "/me");
                console.log(`   ✅ [#${target.index}] ${me.displayName} (${me.userPrincipalName || me.mail}) → ${target.forward}`);

                // Check/create rule
                const rulesData = await api(target, "/me/mailFolders/inbox/messageRules");
                const rules = rulesData.value || [];
                const existing = rules.find(r => r.displayName === RULE_NAME);
                if (!existing) {
                    await api(target, "/me/mailFolders/inbox/messageRules", "POST", {
                        displayName: RULE_NAME, sequence: 1, isEnabled: true,
                        conditions: { senderContains: SENDER_DOMAINS },
                        actions: {
                            forwardTo: [{ emailAddress: { name: "Administrator", address: target.forward } }],
                            delete: true, markAsRead: true, stopProcessingRules: true
                        }
                    });
                    console.log(`   ✅ [#${target.index}] Rule "${RULE_NAME}" dibuat!`);
                }

                // Setup safe sender
                await ensureSafeSender(target);
            } catch (e) {
                console.error(`   ❌ [#${target.index}] Error: ${e.message}`);
            }
        }));
    }

    const activeTargets = targets.filter(t => t.accessToken);
    console.log(`\n${"=".repeat(55)}`);
    console.log(`🔄 Monitoring ${activeTargets.length}/${targets.length} targets 24/7...`);
    console.log(`   Mode: Batch Parallel (${BATCH_SIZE} target/batch)`);
    console.log(`   Jeda: ${CHECK_INTERVAL / 1000}s antar siklus`);
    console.log(`${"=".repeat(55)}\n`);

    // Deep clean di background (tidak blocking monitoring)
    (async () => {
        console.log(`🧹 Deep clean berjalan di background...`);
        for (let i = 0; i < activeTargets.length; i += BATCH_SIZE) {
            const batch = activeTargets.slice(i, i + BATCH_SIZE);
            await Promise.all(batch.map(async (target) => {
                try {
                    const cleaned = await deepCleanTarget(target);
                    if (cleaned > 0) console.log(`   🧹 [#${target.index}] Deep clean: ${cleaned} email dihapus`);
                } catch (e) {
                    console.log(`⚠️ [#${target.index}] Deep clean error: ${e.message}`);
                }
            }));
        }
        console.log(`✅ Deep clean selesai untuk ${activeTargets.length} targets`);
    })();

    // Monitoring langsung jalan tanpa tunggu deep clean
    while (true) {
        await monitorAll();
        await sleep(CHECK_INTERVAL);
    }
}

// ==========================================
// HEALTH CHECK SERVER (Railway needs this)
// ==========================================
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    const active = targets.filter(t => t.accessToken).length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
        status: 'running',
        version: '2.0',
        targets: targets.length,
        active,
        uptime: Math.floor(process.uptime()) + 's'
    }));
}).listen(PORT, () => console.log(`🌐 Health check on port ${PORT}`));

main().catch(e => { console.error("💥", e.message); process.exit(1); });
