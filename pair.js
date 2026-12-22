import express from "express";
import fs from "fs";
import pino from "pino";
import {
    makeWASocket,
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
    Browsers,
    jidNormalizedUser,
    fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import pn from "awesome-phonenumber";
import { upload } from "./mega.js";

const router = express.Router();

function removeFile(FilePath) {
    try {
        if (!fs.existsSync(FilePath)) return false;
        fs.rmSync(FilePath, { recursive: true, force: true });
    } catch (e) {
        console.error("Error removing file:", e);
    }
}

function extractMegaId(result) {
    if (!result) return null;
    if (typeof result === "object") {
        if (result.fileId && result.key) return `${result.fileId}#${result.key}`;
        result = result.url || result.link || "";
    }
    const str = String(result).trim();
    const match = str.match(/\/file\/([^/?#]+(?:#[^/?#]+)?)/);
    if (match) return match[1];
    const idx = str.indexOf("/file/");
    return idx !== -1 ? str.slice(idx + 6).replace(/\/+$/, "") : null;
}

async function sendSessionToUser(sock, num, text) {
    const targets = [
        sock?.user?.id ? jidNormalizedUser(sock.user.id) : null,
        jidNormalizedUser(`${num}@s.whatsapp.net`),
    ].filter(Boolean);

    let lastErr = null;
    for (const jid of [...new Set(targets)]) {
        try {
            await sock.sendMessage(jid, { text });
            return true;
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error("Failed to send session message");
}

router.get("/", async (req, res) => {
    const rawNum = req.query.number;
    if (!rawNum) {
        return res.status(400).send({
            code: "Invalid phone number. Please enter your full international number (e.g., 919356730236) without + or spaces.",
        });
    }

    let num = String(rawNum).replace(/[^0-9]/g, "");
    const dirs = `./${num || "session"}`;
    removeFile(dirs);

    const phone = pn("+" + num);
    if (!phone.isValid()) {
        return res.status(400).send({
            code: "Invalid phone number. Please enter your full international number (e.g., 919356730236) without + or spaces.",
        });
    }
    num = phone.getNumber("e164").replace("+", "");

    let isPaired = false;
    let isUploading = false;
    let reconnectCount = 0;

    async function initiateSession() {
        const { state, saveCreds } = await useMultiFileAuthState(dirs);

        try {
            const { version } = await fetchLatestBaileysVersion();
            const sock = makeWASocket({
                version,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(
                        state.keys,
                        pino({ level: "fatal" }).child({ level: "fatal" }),
                    ),
                },
                printQRInTerminal: false,
                logger: pino({ level: "fatal" }).child({ level: "fatal" }),
                browser: Browsers.windows("Chrome"),
                markOnlineOnConnect: false,
                generateHighQualityLinkPreview: false,
                defaultQueryTimeoutMs: 60000,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000,
                retryRequestDelayMs: 250,
                maxRetries: 5,
            });

            sock.ev.on("creds.update", saveCreds);

            sock.ev.on("connection.update", async (update) => {
                const { connection, lastDisconnect, isNewLogin } = update;

                if (connection === "open") {
                    if (isUploading) return;
                    isUploading = true;
                    isPaired = true;
                    reconnectCount = 0;

                    console.log("✅ Connected successfully!");
                    await delay(1500);
                    await saveCreds();

                    const credsPath = `${dirs}/creds.json`;
                    if (!fs.existsSync(credsPath)) {
                        console.error("❌ creds.json not found at:", credsPath);
                        isUploading = false;
                        return;
                    }

                    const fileName = `creds_${num}_${Date.now()}.json`;
                    let megaResult = null;
                    let megaId = null;

                    for (let attempt = 1; attempt <= 2 && !megaId; attempt++) {
                        try {
                            console.log(`📱 MEGA upload attempt ${attempt}...`);
                            const payload =
                                attempt === 1
                                    ? fs.createReadStream(credsPath)
                                    : fs.readFileSync(credsPath);

                            megaResult = await Promise.race([
                                upload(payload, fileName),
                                new Promise((_, reject) =>
                                    setTimeout(() => reject(new Error("MEGA upload timeout")), 25000),
                                ),
                            ]);
                            console.log("🔗 MEGA response:", megaResult);
                            megaId = extractMegaId(megaResult);
                        } catch (megaErr) {
                            console.error(`❌ MEGA attempt ${attempt} failed:`, megaErr?.message || megaErr);
                        }
                    }

                    try {
                        if (!megaId) {
                            await sendSessionToUser(
                                sock,
                                num,
                                "❌ Short MEGA session generate jhala nahi. Render logs madhe MEGA error check kar.",
                            );
                            return;
                        }

                        const sessionId = `RAHUL-AI~${megaId}`;
                        await sendSessionToUser(sock, num, sessionId);
                        await sendSessionToUser(
                            sock,
                            num,
                            "👆 *Short RAHUL-AI SESSION_ID* — Koyeb env madhe tak.",
                        );
                        console.log("📄 Short Session ID sent:", sessionId);
                    } catch (sendErr) {
                        console.error("❌ Send session error:", sendErr?.message || sendErr);
                    } finally {
                        await delay(1500);
                        removeFile(dirs);
                        isUploading = false;
                    }
                }

                if (isNewLogin) {
                    console.log("🔐 New login via pair code");
                }

                if (connection === "close") {
                    if (isUploading) return;
                    const statusCode = lastDisconnect?.error?.output?.statusCode;

                    if (statusCode === 401) {
                        console.log("❌ Logged out from WhatsApp. Need to generate new pair code.");
                        removeFile(dirs);
                    } else if (!isPaired && reconnectCount < 2) {
                        reconnectCount += 1;
                        console.log(`🔁 Connection closed (code: ${statusCode || "unknown"}) — retrying...`);
                        await delay(1500);
                        initiateSession();
                    } else if (!isPaired) {
                        console.log("⚠️ Pairing socket closed repeatedly; stopping retry loop.");
                        removeFile(dirs);
                    }
                }
            });

            if (!sock.authState.creds.registered) {
                await delay(2500);
                const cleanNum = num.replace(/[^\d+]/g, "").replace(/^\+/, "");

                try {
                    let code = await sock.requestPairingCode(cleanNum);
                    code = code?.match(/.{1,4}/g)?.join("-") || code;
                    if (!res.headersSent) {
                        console.log({ num: cleanNum, code });
                        await res.send({ code });
                    }
                } catch (error) {
                    console.error("Error requesting pairing code:", error);
                    if (!res.headersSent) {
                        res.status(503).send({
                            code: "Failed to get pairing code. Please check your phone number and try again.",
                        });
                    }
                    removeFile(dirs);
                }
            }
        } catch (err) {
            console.error("Error initializing session:", err);
            if (!res.headersSent) {
                res.status(503).send({ code: "Service Unavailable" });
            }
            removeFile(dirs);
        }
    }

    await initiateSession();
});

process.on("SIGTERM", () => {
    console.log("⚠️ Received SIGTERM — shutting down cleanly");
    process.exit(0);
});

process.on("uncaughtException", (err) => {
    const e = String(err);
    if (
        e.includes("conflict") ||
        e.includes("not-authorized") ||
        e.includes("Socket connection timeout") ||
        e.includes("rate-overlimit") ||
        e.includes("Connection Closed") ||
        e.includes("Timed Out") ||
        e.includes("Value not found") ||
        e.includes("Stream Errored") ||
        e.includes("statusCode: 515") ||
        e.includes("statusCode: 503")
    ) {
        return;
    }
    console.log("Caught exception: ", err);
});

export default router;
