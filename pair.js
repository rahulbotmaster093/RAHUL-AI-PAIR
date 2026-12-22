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
        if (!fs.existsSync(filePath)) return false;
        fs.rmSync(filePath, { recursive: true, force: true });
    } catch {}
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
            const id = extractMegaId(res);
            if (id) return id;
        } catch {}
    }
    return null;
}

router.get("/", async (req, res) => {
    const rawNum = req.query.number;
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
        activeSessions.delete(num);
    }

    const sessionState = { cancelled: false };
    activeSessions.set(num, sessionState);

    const dirs = path.join(os.tmpdir(), `rahul-pair-${num}-${Date.now()}`);
    ensureDir(dirs);

    let isPaired = false;
    let isUploading = false;
    let reconnectCount = 0;

    async function initiateSession() {
        if (sessionState.cancelled) return;
        ensureDir(dirs);

        const { state, saveCreds } = await useMultiFileAuthState(dirs);

        const safeSaveCreds = async () => {
            if (sessionState.cancelled || isUploading) return;
            ensureDir(dirs);
            try {
                await saveCreds();
            } catch {}
        };

        try {
            const { version } = await fetchLatestBaileysVersion();
            const sock = makeWASocket({
                version,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(
                        state.keys,
                        pino({ level: "silent" }),
                    ),
                },
                printQRInTerminal: false,
                logger: pino({ level: "silent" }),
                browser: Browsers.windows("Chrome"),
                markOnlineOnConnect: false,
                generateHighQualityLinkPreview: false,
                defaultQueryTimeoutMs: 60000,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000,
                retryRequestDelayMs: 250,
                maxRetries: 5,
            });

            sock.ev.on("creds.update", safeSaveCreds);

            sock.ev.on("connection.update", async (update) => {
                const { connection, lastDisconnect, isNewLogin } = update;

                if (connection === "open") {
                    if (isUploading || sessionState.cancelled) return;
                    isUploading = true;
                    isPaired = true;
                    reconnectCount = 0;

                    await delay(1500);
                    await safeSaveCreds();

                    const credsPath = path.join(dirs, "creds.json");
                    if (!fs.existsSync(credsPath)) {
                        isUploading = false;
                        return;
                    }

                    const credsBuffer = fs.readFileSync(credsPath);
                    const fileName = `creds_${num}_${Date.now()}.json`;

                    try {
                        const megaId = await uploadToMegaSafe(credsPath, credsBuffer, fileName);

                        if (megaId) {
                            const sessionId = `RAHUL-AI~${megaId}`;
                            await sendSessionToUser(sock, num, sessionId);
                        } else {
                            const gz = zlib.deflateRawSync(credsBuffer).toString("base64url");
                            await sendSessionToUser(sock, num, `RAHUL-AI-Z~${gz}`);
                        }
                    } finally {
                        sessionState.cancelled = true;
                        activeSessions.delete(num);
                        await delay(1500);
                        removeFile(dirs);
                        isUploading = false;
                    }
                }

                if (isNewLogin) {
                    console.log("🔐 New login via pair code");
                }

                if (connection === "close") {
                    if (isUploading || sessionState.cancelled) return;
                    const statusCode = lastDisconnect?.error?.output?.statusCode;

                    if (statusCode === 401) {
                        removeFile(dirs);
                    } else if (!isPaired && reconnectCount < 2) {
                        reconnectCount += 1;
                        await delay(1500);
                        initiateSession();
                    } else if (!isPaired) {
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
                        await res.send({ code });
                    }
                } catch {
                    if (!res.headersSent) {
                        res.status(503).send({
                            code: "Failed to get pairing code. Please check your phone number and try again.",
                        });
                    }
                    removeFile(dirs);
                }
            }
        } catch {
            if (!res.headersSent) {
                res.status(503).send({ code: "Service Unavailable" });
            }
            removeFile(dirs);
        }
    }

    await initiateSession();
});

process.on("SIGTERM", () => {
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
        e.includes("statusCode: 515") ||
        e.includes("statusCode: 503")
    ) {
        return;
    }
    console.log("Caught exception:", err);
});

export default router;
