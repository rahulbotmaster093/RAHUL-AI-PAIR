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

    for (const jid of [...new Set(targets)]) {
        try {
            await sock.sendMessage(jid, { text });
            return true;
        } catch {}
    }
    return false;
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
        activeSessions.get(num).cancelled = true;
        activeSessions.delete(num);
    }

    const sessionState = { cancelled: false };
    activeSessions.set(num, sessionState);

    const dirs = path.join(os.tmpdir(), `rahul-pair-${num}-${Date.now()}`);
    ensureDir(dirs);

    let isPaired = false;
    let isUploading = false;
    let codeRequested = false;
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
                    keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" })),
                },
                printQRInTerminal: false,
                logger: pino({ level: "silent" }),
                browser: Browsers.ubuntu("Chrome"),
                markOnlineOnConnect: false,
                generateHighQualityLinkPreview: false,
                defaultQueryTimeoutMs: 60000,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000,
                retryRequestDelayMs: 250,
                maxRetries: 5,
            });

            const requestCodeSafe = async () => {
                if (codeRequested || sock.authState.creds.registered || sessionState.cancelled) return;
                codeRequested = true;
                await delay(1500);

                for (let i = 0; i < 3; i++) {
                    try {
                        let code = await sock.requestPairingCode(num);
                        code = code?.match(/.{1,4}/g)?.join("-") || code;
                        if (!res.headersSent) {
                            return res.send({ code });
                        }
                        return;
                    } catch (err) {
                        console.log("requestPairingCode attempt", i + 1, err?.message || err);
                        await delay(1200);
                    }
                }

                if (!res.headersSent) {
                    res.status(503).send({
                        code: "Failed to get pairing code. Please check your phone number and try again.",
                    });
                }
                removeFile(dirs);
            };

            sock.ev.on("creds.update", safeSaveCreds);

            sock.ev.on("connection.update", async (update) => {
                const { connection, lastDisconnect, qr } = update;

                if ((qr || connection === "connecting") && !codeRequested) {
                    requestCodeSafe();
                }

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
                            await sendSessionToUser(sock, num, `RAHUL-AI~${megaId}`);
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

            // Fallback trigger jar qr/connecting event yet nsel tar
            setTimeout(() => {
                if (!res.headersSent && !codeRequested) {
                    requestCodeSafe();
                }
            }, 3000);
        } catch (err) {
            console.log("initiateSession err:", err?.message || err);
            if (!res.headersSent) {
                return res.status(503).send({ code: "Service Unavailable" });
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
