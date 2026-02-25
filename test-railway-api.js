const https = require('https');

const RAILWAY_API_TOKEN = "4e8c2bec-c3ea-483d-ad63-fd6168c21177";
const RAILWAY_PROJECT_ID = "05ab568b-06bc-4e35-b295-cfd837cb644c";
const RAILWAY_SERVICE_ID = "e451577e-c2e8-4b89-890c-c5fd7e32d04d";
const RAILWAY_ENVIRONMENT_ID = "0b19d727-9094-43d4-b082-9c08355f7112";

console.log("🔍 Testing Railway API...\n");

// Test: Read current variables
const bodyStr = JSON.stringify({
    query: `query {
        variables(projectId: "${RAILWAY_PROJECT_ID}", environmentId: "${RAILWAY_ENVIRONMENT_ID}", serviceId: "${RAILWAY_SERVICE_ID}")
    }`
});

const req = https.request({
    hostname: "backboard.railway.app",
    path: "/graphql/v2",
    method: "POST",
    headers: {
        "Authorization": `Bearer ${RAILWAY_API_TOKEN}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(bodyStr)
    }
}, res => {
    let data = "";
    res.on("data", chunk => data += chunk);
    res.on("end", () => {
        console.log(`Status: ${res.statusCode}\n`);

        if (res.statusCode === 200) {
            try {
                const parsed = JSON.parse(data);
                if (parsed.errors) {
                    console.log("❌ GAGAL:", parsed.errors[0]?.message);
                } else {
                    const vars = parsed.data?.variables || {};
                    const varNames = Object.keys(vars);
                    console.log("✅ BERHASIL! Railway API terhubung.\n");
                    console.log(`📋 Variables ditemukan (${varNames.length}):`);
                    for (const name of varNames) {
                        if (name === "TARGETS") {
                            console.log(`   ${name} = [${JSON.parse(vars[name]).length} targets]`);
                        } else if (name.includes("TOKEN") || name.includes("token")) {
                            console.log(`   ${name} = ***hidden***`);
                        } else {
                            console.log(`   ${name} = ${vars[name]}`);
                        }
                    }
                }
            } catch (e) {
                console.log("❌ Parse error:", e.message);
            }
        } else if (res.statusCode === 401) {
            console.log("❌ RAILWAY_API_TOKEN salah atau expired!");
        } else {
            console.log("❌ Error:", data.substring(0, 200));
        }
    });
});
req.on("error", e => console.log("❌ Connection error:", e.message));
req.write(bodyStr);
req.end();
