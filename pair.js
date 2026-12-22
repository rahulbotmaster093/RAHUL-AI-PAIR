import express from "express";
import fs from "fs";
import path from "path";
import os from "os";
import zlib from "zlib";
import crypto from "crypto";
import { Readable } from "stream";
import pino from "pino";
import pn from "awesome-phonenumber";
import {
    makeWASocket,
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
    Browsers,
    jidNormalizedUser,
    fetchLatestBaileysVersion,
    DisconnectReason,
} from "@whiskeysockets/baileys";
import { upload } from "./mega.js";

const router = express.Router();
const log = pino({ level: "silent" });
const inflightByNumber = new Map();

// Short session cache (TTL: 30 minutes)
const shortSessions = new Map();
const readySessionsByNumber = new Map();
const SHORT_TTL_MS = 30 * 60 * 1000;

const BROWSER_PROFILES = [
    () => Browsers.ubuntu("Chrome"),
    () => Browsers.macOS("Desktop"),
    () => Browsers.windows("Edge"),
];

function makeDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
}

function wipeDir(dir) {
    try {
        if (dir && fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    } catch {}
}

function pruneExpiredSessions() {
    const now = Date.now();
    for (const [k, v] of shortSessions.entries()) {
        if (now - v.createdAt > SHORT_TTL_MS) shortSessions.delete(k);
    }
    for (const [k, v] of readySessionsByNumber.entries()) {
        if (now - v.createdAt > SHORT_TTL_MS) readySessionsByNumber.delete(k);
    }
}

function extractMegaId(res) {
    if (!res) return null;
    if (typeof res === "object") {
        if (res.fileId && res.key) return `${res.fileId}#${res.key}`;
        res = res.url || res.link || res.downloadUrl || "";
    }
    const text = String(res).trim();
    const m = text.match(/\/file\/([^/?#]+(?:#[^/?#]+)?)/);
    if (m) return m[1];
    const i = text.indexOf("/file/");
    return i !== -1 ? text.slice(i + 6).replace(/\/+$/, "") : null;
}

async function uploadSession(credsPath, credsBuffer, fileName) {
    const makeStream = () => {
        const s = Readable.from(credsBuffer);
        s.size = credsBuffer.length;
        return s;
    };

    const strategies = [
        () => upload(credsPath, fileName),
        () => upload(makeStream(), fileName),
        () => upload({ stream: makeStream(), name: fileName, size: credsBuffer.length }),
    ];

    for (const run of strategies) {
        try {
            const out = await Promise.race([
                run(),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error("MEGA timeout")), 25000),
                ),
            ]);
            const id = extractMegaId(out);
            if (id) return id;
        } catch {}
    }
    return null;
}

function buildShortSessionId(num, megaId, credsBuffer) {
    if (megaId) {
        return `RAHUL-AI~${megaId}`;
    }
    pruneExpiredSessions();
    const token = crypto.randomBytes(5).toString("hex");
    const compressed = zlib.deflateRawSync(credsBuffer).toString("base64url");
    shortSessions.set(token, {
        num,
        data: compressed,
        createdAt: Date.now(),
    });
    return `RAHUL-AI-S~${token}`;
}

// Separate messages so the Session ID itself is clean and easy to copy
async function sendSessionMessage(sock, num, sessionId) {
    const targets = [
        sock?.user?.id ? jidNormalizedUser(sock.user.id) : null,
        jidNormalizedUser(`${num}@s.whatsapp.net`),
    ].filter(Boolean);

    for (const jid of [...new Set(targets)]) {
        try {
            await sock.sendMessage(jid, {
                text: "✅ *RAHUL-AI Session Connected*\nCopy the Session ID from the next message:",
            });
            await delay(400);
            await sock.sendMessage(jid, { text: sessionId });
            return true;
        } catch {}
    }
    return false;
}

function getDisconnectCode(lastDisconnect) {
    return (
        lastDisconnect?.error?.output?.statusCode ??
        lastDisconnect?.error?.statusCode ??
        null
    );
}

// Poll from web UI after user links phone number to show Copy Session ID button
router.get("/status/:number", (req, res) => {
    pruneExpiredSessions();
    const num = String(req.params?.number || "").replace(/\D/g, "");
    const entry = readySessionsByNumber.get(num);
    if (!entry) {
        return res.json({ ready: false });
    }
    return res.json({ ready: true, sessionId: entry.sessionId });
});

router.get("/session/:token", (req, res) => {
    pruneExpiredSessions();
    const token = String(req.params?.token || "").trim();
    const entry = shortSessions.get(token);
    if (!entry) {
        return res.status(404).json({ error: "Session expired or not found." });
    }
    return res.json({ token, data: entry.data });
});

router.get("/", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Accel-Buffering", "no");

    const rawNumber = String(req.query?.number || "");
    const digits = rawNumber.replace(/\D/g, "");
    const phone = pn(digits.startsWith("+") ? digits : `+${digits}`);

    if (!digits || !phone.isValid()) {
        return res.status(400).json({
            error: "Invalid phone number. Enter country code + number without + or spaces.",
        });
    }

    const num = phone.getNumber("e164").replace("+", "");
    const retryCount = Math.min(Number(req.query?.retry || 0) || 0, 2);
    const browserFactory = BROWSER_PROFILES[retryCount % BROWSER_PROFILES.length];

    if (inflightByNumber.has(num)) {
        inflightByNumber.get(num).cleanup("superseded");
    }

    const authDir = path.join(os.tmpdir(), `rahul-ai-v2-${num}-${Date.now()}`);
    makeDir(authDir);

    let sock = null;
    let sentCode = false;
    let requestingCode = false;
    let uploadedDone = false;
    let finished = false;
    let restartCount = 0;
    let codeTimer = null;
    let hardTimeout = null;
    let saveQueue = Promise.resolve();

    const sendOnce = (status, body) => {
        if (!res.headersSent && !res.writableEnded) {
            res.status(status).json(body);
        }
    };

    const stateRef = {
        aborted: false,
        authDir,
        cleanup: (reason = "done") => {
            if (finished) return;
            finished = true;
            stateRef.aborted = true;
            if (codeTimer) clearTimeout(codeTimer);
            if (hardTimeout) clearTimeout(hardTimeout);
            if (inflightByNumber.get(num) === stateRef) {
                inflightByNumber.delete(num);
            }
            const waitMs = reason === "superseded" ? 50 : 1200;
            setTimeout(() => {
                try { sock?.ev?.removeAllListeners?.(); } catch {}
                try { sock?.ws?.close?.(); } catch {}
                try { sock?.end?.(new Error(reason)); } catch {}
                wipeDir(authDir);
            }, waitMs);
        },
    };

    inflightByNumber.set(num, stateRef);

    const enqueueSaveCreds = (saveCreds) => {
        saveQueue = saveQueue
            .then(async () => {
                if (stateRef.aborted || uploadedDone) return;
                makeDir(authDir);
                await saveCreds();
            })
            .catch(() => {});
        return saveQueue;
    };

    const createSocket = async () => {
        const { state, saveCreds } = await useMultiFileAuthState(authDir);

        let version;
        try {
            ({ version } = await fetchLatestBaileysVersion());
        } catch {}

        const instance = makeWASocket({
            ...(version ? { version } : {}),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, log),
            },
            logger: log,
            printQRInTerminal: false,
            browser: browserFactory(),
            markOnlineOnConnect: false,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            connectTimeoutMs: 45000,
            defaultQueryTimeoutMs: 45000,
            keepAliveIntervalMs: 20000,
        });

        instance.ev.on("creds.update", () => enqueueSaveCreds(saveCreds));

        const requestCodeSafe = async () => {
            if (
                stateRef.aborted ||
                sentCode ||
                requestingCode ||
                res.headersSent ||
                instance?.authState?.creds?.registered
            ) {
                return;
            }
            requestingCode = true;

            try {
                for (let i = 0; i < 24; i++) {
                    if (stateRef.aborted || res.headersSent) break;
                    if (instance?.ws?.readyState === 1) break;
                    await delay(250);
                }

                await delay(1200);

                let lastErr = null;
                for (let attempt = 1; attempt <= 2; attempt++) {
                    if (stateRef.aborted || sentCode || res.headersSent) break;
                    try {
                        const rawCode = await instance.requestPairingCode(num);
                        const clean = String(rawCode || "")
                            .replace(/[^A-Z0-9]/gi, "")
                            .toUpperCase();
                        if (!clean) throw new Error("Empty pairing code");

                        const formatted = clean.match(/.{1,4}/g)?.join("-") || clean;
                        sentCode = true;
                        requestingCode = false;
                        sendOnce(200, { code: formatted, number: num, retryable: true });
                        return;
                    } catch (err) {
                        lastErr = err;
                        await delay(900 * attempt);
                    }
                }

                requestingCode = false;
                if (!sentCode) {
                    sendOnce(503, {
                        error: "WhatsApp rejected pairing code handshake.",
                        detail: lastErr?.output?.statusCode || lastErr?.message || "handshake_failed",
                        retryable: true,
                    });
                    stateRef.cleanup("pairing_failed");
                }
            } catch (err) {
                requestingCode = false;
                sendOnce(503, {
                    error: "Pairing request failed.",
                    detail: err?.message || "unknown_error",
                    retryable: true,
                });
                stateRef.cleanup("pairing_error");
            }
        };

        instance.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
            if (stateRef.aborted) return;

            if ((qr || connection === "connecting") && !sentCode && !requestingCode) {
                if (codeTimer) clearTimeout(codeTimer);
                codeTimer = setTimeout(requestCodeSafe, 700);
            }

            if (connection === "open") {
                if (uploadedDone) return;
                uploadedDone = true;
                if (codeTimer) clearTimeout(codeTimer);

                await delay(2000);
                await enqueueSaveCreds(saveCreds);

                const credsFile = path.join(authDir, "creds.json");
                if (fs.existsSync(credsFile)) {
                    const credsBuffer = fs.readFileSync(credsFile);
                    const fileName = `creds_${num}_${Date.now()}.json`;
                    const megaId = await uploadSession(credsFile, credsBuffer, fileName);
                    const sessionId = buildShortSessionId(num, megaId, credsBuffer);

                    pruneExpiredSessions();
                    readySessionsByNumber.set(num, {
                        sessionId,
                        createdAt: Date.now(),
                    });

                    await sendSessionMessage(instance, num, sessionId);
                }

                stateRef.cleanup("session_sent");
            }

            if (connection === "close") {
                const code = getDisconnectCode(lastDisconnect);
                const isLoggedOut = code === DisconnectReason.loggedOut || code === 401;
                const shouldRestart =
                    !uploadedDone &&
                    !isLoggedOut &&
                    restartCount < 1 &&
                    (code === DisconnectReason.restartRequired ||
                        code === 515 ||
                        code === 408 ||
                        code === 428);

                if (shouldRestart) {
                    restartCount += 1;
                    requestingCode = false;
                    try { instance.ws?.close?.(); } catch {}
                    await delay(1200);
                    if (!stateRef.aborted) {
                        sock = await createSocket();
                    }
                    return;
                }

                if (!sentCode) {
                    sendOnce(503, {
                        error: isLoggedOut
                            ? "WhatsApp logged out / blocked session (401)."
                            : "WhatsApp handshake closed before pairing code.",
                        detail: `close_${code ?? "unknown"}`,
                        retryable: !isLoggedOut,
                    });
                }

                if (!uploadedDone) {
                    stateRef.cleanup(`close_${code ?? "unknown"}`);
                }
            }
        });

        codeTimer = setTimeout(() => {
            if (!sentCode && !requestingCode) {
                requestCodeSafe();
            }
        }, 3000);

        return instance;
    };

    try {
        sock = await createSocket();

        req.on("close", () => {
            if (!uploadedDone && !sentCode) {
                stateRef.cleanup("client_disconnected");
            }
        });

        hardTimeout = setTimeout(() => {
            if (!uploadedDone) {
                sendOnce(504, {
                    error: "Handshake timed out on server.",
                    retryable: true,
                });
                stateRef.cleanup("timeout");
            }
        }, 120000);
    } catch (err) {
        stateRef.cleanup("init_error");
        sendOnce(503, {
            error: "Service unavailable.",
            detail: err?.message || "init_failed",
            retryable: true,
        });
    }
});

export default router;
