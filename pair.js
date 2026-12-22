import express from "express";
import fs from "fs";
import path from "path";
import os from "os";
import zlib from "zlib";
import { Readable } from "stream";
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
const activeSessions = new Map();

function ensureDir(dirPath) {
    fs.mkdirSync(dirPath, { recursive: true });
}

function removeFile(filePath) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return false;
        fs.rmSync(filePath, { recursive: true, force: true });
        return true;
    } catch (e) {
        console.error("Error removing file:", e?.message || e);
        return false;
    }
}

function getMegaFileId(result) {
    try {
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
    } catch {
        return null;
    }
}

async function uploadToMegaSafe(credsPath, credsBuffer, fileName) {
    const makeStream = () => {
        const s = Readable.from(credsBuffer);
        s.size = credsBuffer.length;
        return s;
    };

    const attempts = [
        () => upload(credsPath, fileName),
        () => upload(makeStream(), fileName),
        () => upload({ stream: makeStream(), name: fileName, size: credsBuffer.length }),
    ];

    for (const fn of attempts) {
        try {
            const res = await Promise.race([
                fn(),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error("MEGA upload timeout")), 25000),
                ),
            ]);
            const id = getMegaFileId(res);
            if (id) return id;
        } catch (err) {
            console.error("MEGA upload attempt err:", err?.message || err);
        }
    }
    return null;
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
    const rawNum = req.query?.number;
    if (!rawNum) {
        return res.status(400).send({
            code: "Invalid phone number. Please enter your full international number (e.g., 919356730236) without + or spaces.",
        });
    }

    let num = String(rawNum).replace(/[^0-9]/g, "");
    const phone = pn("+" + num);
    if (!phone.isValid()) {
        return res.status(400).send({
            code: "Invalid phone number. Please enter your full international number (e.g., 919356730236) without + or spaces.",
        });
    }
    num = phone.getNumber("e164").replace("+", "");

    if (activeSessions.has(num)) {
        const prev = activeSessions.get(num);
        prev.cancelled = true;
        removeFile(prev.dirs);
        activeSessions.delete(num);
    }

    const dirs = path.join(os.tmpdir(), `rahul-pair-${num}-${Date.now()}`);
    const sessionState = { cancelled: false, dirs };
    activeSessions.set(num, sessionState);
    ensureDir(dirs);

    let isPaired = false;
    let isUploading = false;
    let reconnectCount = 0;
    let codeSent = false;
    let pairingInFlight = false;
    let fallbackTimer = null;

    const clearFallback = () => {
        if (fallbackTimer) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
        }
    };

    async function initiateSession() {
        if (sessionState.cancelled) return;
        ensureDir(dirs);

        const { state, saveCreds } = await useMultiFileAuthState(dirs);

        const safeSaveCreds = async () => {
            if (sessionState.cancelled || isUploading) return;
            ensureDir(dirs);
            try {
                await saveCreds();
            } catch (e) {
                console.error("saveCreds err:", e?.message || e);
            }
        };

        try {
            let version;
            try {
                ({ version } = await fetchLatestBaileysVersion());
            } catch {
                version = undefined;
            }

            const sock = makeWASocket({
                ...(version ? { version } : {}),
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(
                        state.keys,
                        pino({ level: "fatal" }).child({ level: "fatal" }),
                    ),
                },
                printQRInTerminal: false,
                logger: pino({ level: "fatal" }).child({ level: "fatal" }),
                browser: Browsers.ubuntu("Chrome"),
                markOnlineOnConnect: false,
                generateHighQualityLinkPreview: false,
                defaultQueryTimeoutMs: 60000,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000,
                retryRequestDelayMs: 250,
                maxRetries: 5,
            });

            const tryRequestPairingCode = async () => {
                if (
                    sessionState.cancelled ||
                    codeSent ||
                    pairingInFlight ||
                    sock.authState.creds.registered
                ) {
                    return;
                }
                pairingInFlight = true;
                await delay(1200);

                const cleanNum = num.replace(/[^0-9]/g, "");
                let lastError = null;

                for (let attempt = 1; attempt <= 3; attempt++) {
                    if (sessionState.cancelled || codeSent) break;
                    try {
                        let code = await sock.requestPairingCode(cleanNum);
                        code = code?.match(/.{1,4}/g)?.join("-") || code;
                        codeSent = true;
                        clearFallback();
                        if (!res.headersSent) {
                            console.log({ num: cleanNum, code });
                            await res.send({ code });
                        }
                        pairingInFlight = false;
                        return;
                    } catch (err) {
                        lastError = err;
                        console.error(
                            `requestPairingCode attempt ${attempt} failed:`,
                            err?.message || err,
                        );
                        await delay(1200);
                    }
                }

                pairingInFlight = false;
                if (!res.headersSent && !codeSent) {
                    res.status(503).send({
                        code: "Failed to get pairing code. Please check your phone number and try again.",
                        detail: lastError?.message || "Pairing rejected by WhatsApp",
                    });
                }
            };

            sock.ev.on("creds.update", safeSaveCreds);

            sock.ev.on("connection.update", async (update) => {
                const { connection, lastDisconnect, qr, isNewLogin, isOnline } = update;

                if (isNewLogin) console.log("🔐 New login via pair code");
                if (isOnline) console.log("📶 Client is online");

                if ((qr || connection === "connecting") && !codeSent && !pairingInFlight) {
                    tryRequestPairingCode();
                }

                if (connection === "open") {
                    clearFallback();
                    if (isUploading || sessionState.cancelled) return;
                    isUploading = true;
                    isPaired = true;
                    reconnectCount = 0;

                    console.log("✅ Connected successfully!");
                    await delay(1500);
                    await safeSaveCreds();

                    const credsPath = path.join(dirs, "creds.json");
                    if (!fs.existsSync(credsPath)) {
                        console.error("❌ creds.json not found at:", credsPath);
                        isUploading = false;
                        return;
                    }

                    const credsBuffer = fs.readFileSync(credsPath);
                    const fileName = `creds_${num}_${Date.now()}.json`;

                    try {
                        console.log("📱 Uploading session to MEGA...");
                        const megaFileId = await uploadToMegaSafe(credsPath, credsBuffer, fileName);

                        if (megaFileId) {
                            await sendSessionToUser(sock, num, `RAHUL-AI~${megaFileId}`);
                            console.log("📄 MEGA file ID sent successfully");
                        } else {
                            const gz = zlib.deflateRawSync(credsBuffer).toString("base64url");
                            await sendSessionToUser(sock, num, `RAHUL-AI-Z~${gz}`);
                            console.log("📄 Compressed fallback session sent");
                        }
                    } catch (error) {
                        console.error("❌ Error sending session:", error?.message || error);
                    } finally {
                        sessionState.cancelled = true;
                        activeSessions.delete(num);
                        await delay(1500);
                        removeFile(dirs);
                        isUploading = false;
                        try {
                            sock.end?.();
                        } catch {}
                    }
                }

                if (connection === "close") {
                    if (isUploading || sessionState.cancelled) return;
                    const statusCode = lastDisconnect?.error?.output?.statusCode;

                    if (statusCode === 401) {
                        clearFallback();
                        console.log("❌ Logged out from WhatsApp. Need to generate new pair code.");
                        sessionState.cancelled = true;
                        activeSessions.delete(num);
                        removeFile(dirs);
                    } else if (!isPaired && reconnectCount < 2) {
                        reconnectCount += 1;
                        console.log(`🔁 Connection closed (code: ${statusCode || "unknown"}) — retrying...`);
                        await delay(1500);
                        initiateSession();
                    } else if (!isPaired) {
                        clearFallback();
                        console.log("⚠️ Pairing socket closed repeatedly; stopping retry loop.");
                        sessionState.cancelled = true;
                        activeSessions.delete(num);
                        removeFile(dirs);
                    }
                }
            });

            fallbackTimer = setTimeout(() => {
                if (!codeSent && !pairingInFlight && !res.headersSent) {
                    tryRequestPairingCode();
                }
            }, 3500);
        } catch (err) {
            clearFallback();
            console.error("Error initializing session:", err?.message || err);
            if (!res.headersSent) {
                res.status(503).send({
                    code: "Service Unavailable",
                    detail: err?.message || "Session init failed",
                });
            }
            sessionState.cancelled = true;
            activeSessions.delete(num);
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
        e.includes("ENOENT") ||
        e.includes("conflict") ||
        e.includes("not-authorized") ||
        e.includes("Socket connection timeout") ||
        e.includes("rate-overlimit") ||
        e.includes("Connection Closed") ||
        e.includes("Timed Out") ||
        e.includes("Value not found") ||
        e.includes("Stream Errored") ||
        e.includes("Stream Errored (restart required)") ||
        e.includes("statusCode: 515") ||
        e.includes("statusCode: 503")
    ) {
        return;
    }
    console.log("Caught exception:", err);
});

export default router;
