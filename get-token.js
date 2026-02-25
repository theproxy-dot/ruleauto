/**
 * =====================================================
 * GET TOKEN - Helper untuk ambil refresh token per target
 * =====================================================
 * 
 * Cara pakai:
 *   node get-token.js
 *   → Login dengan akun TARGET di browser
 *   → Refresh token otomatis tersimpan
 *   → Copy token, paste ke Railway TARGETS env var
 * =====================================================
 */

const https = require('https');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const { exec } = require('child_process');

const CLIENT_ID = "f8594de6-618b-46bd-94c9-7e4ff7f1ddd1";
const AUTHORITY = "https://login.microsoftonline.com/consumers";
const SCOPES = "User.Read https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/MailboxSettings.ReadWrite https://graph.microsoft.com/Mail.Send offline_access";
const REDIRECT = "http://localhost:8400";
const PORT = 8400;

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

function callGraphAPI(token, endpoint) {
    return new Promise((resolve, reject) => {
        const url = new URL(`https://graph.microsoft.com/v1.0${endpoint}`);
        const req = https.request({
            hostname: url.hostname, path: url.pathname, method: 'GET',
            headers: { "Authorization": `Bearer ${token}` }
        }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve(d); } });
        });
        req.on('error', reject);
        req.end();
    });
}

async function main() {
    console.log("=============================================");
    console.log("  🔑 GET TOKEN - Login Target Account");
    console.log("=============================================\n");

    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    const emailHint = process.argv.find(a => a.includes('@')) || '';

    let authUrl = `${AUTHORITY}/oauth2/v2.0/authorize?` +
        `client_id=${CLIENT_ID}` +
        `&response_type=code` +
        `&redirect_uri=${encodeURIComponent(REDIRECT)}` +
        `&scope=${encodeURIComponent(SCOPES)}` +
        `&code_challenge=${codeChallenge}` +
        `&code_challenge_method=S256` +
        `&response_mode=query` +
        `&prompt=select_account`;

    if (emailHint) {
        authUrl += `&login_hint=${encodeURIComponent(emailHint)}`;
    }

    console.log("🌐 Membuka browser...");
    if (emailHint) console.log(`   Pre-fill: ${emailHint}`);
    console.log("⚠️  Login pakai akun TARGET (bukan akun kamu!)\n");
    try { exec(`start "" "${authUrl}"`); } catch (e) { }

    const code = await new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const url = new URL(req.url, `http://localhost:${PORT}`);
            const c = url.searchParams.get('code');
            const err = url.searchParams.get('error');
            if (err) {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<h1>❌ Error: ${err}</h1>`);
                server.close(); reject(new Error(err));
            } else if (c) {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end('<h1>✅ Login Berhasil!</h1><p>Kembali ke terminal.</p>');
                server.close(); resolve(c);
            }
        });
        server.listen(PORT, () => console.log(`   Menunggu login... (port ${PORT})\n`));
        setTimeout(() => { server.close(); reject(new Error('Timeout')); }, 300000);
    });

    console.log("🔑 Menukar kode...");
    const tokenRes = await httpsPost(`${AUTHORITY}/oauth2/v2.0/token`, {
        client_id: CLIENT_ID, grant_type: 'authorization_code',
        code, redirect_uri: REDIRECT, code_verifier: codeVerifier, scope: SCOPES
    });

    if (tokenRes.error) throw new Error(tokenRes.error_description);

    // Get user info
    const me = await callGraphAPI(tokenRes.access_token, "/me");
    const email = me.userPrincipalName || me.mail || "unknown";
    const name = me.displayName || "unknown";

    const targetEntry = {
        email: email,
        token: tokenRes.refresh_token,
        forward: "GANTI_DENGAN_EMAIL_FORWARD"
    };

    console.log(`\n✅ Login berhasil: ${name} (${email})`);
    console.log("\n" + "=".repeat(55));
    console.log("📋 COPY INI UNTUK RAILWAY TARGETS:");
    console.log("=".repeat(55));
    console.log(JSON.stringify(targetEntry));
    console.log("=".repeat(55));
    console.log("\n📝 Langkah:");
    console.log("   1. Copy JSON di atas");
    console.log("   2. Ganti GANTI_DENGAN_EMAIL_FORWARD dengan email buyer");
    console.log("   3. Tambahkan ke TARGETS array di Railway");

    // Save to file (single-line per entry, array format)
    const tokensFile = 'tokens-collected.json';
    let existing = [];
    try { existing = JSON.parse(fs.readFileSync(tokensFile, 'utf8')); } catch (e) { }
    existing.push(targetEntry);
    // Format: satu entry per baris, manjang ke samping
    const lines = existing.map(e => JSON.stringify(e));
    fs.writeFileSync(tokensFile, '[\n' + lines.join(',\n') + '\n]');
    console.log(`\n💾 Disimpan ke ${tokensFile} (${existing.length} target)`);
    console.log("   Jalankan lagi untuk tambah target berikutnya!\n");
}

main().catch(e => { console.error("💥", e.message); process.exit(1); });
