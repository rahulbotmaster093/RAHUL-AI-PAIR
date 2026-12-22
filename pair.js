import express from "express";
import fs from "fs";
import path from "path";
import os from "os";
import zlib from "zlib";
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

async function sendSessionMessage(sock, num, sessionId) {
    const targets = [
        sock?.user?.id ? jidNormalizedUser(sock.user.id) : null,
        jidNormalizedUser(`${num}@s.whatsapp.net`),
    ].filter(Boolean);

    for (const jid of [...new Set(targets)]) {
        try {
            await sock.sendMessage(jid, {
                text: `✅ *RAHUL-AI Session Connected*\n\n\`${sessionId}\``,
            });
            return true;
        } catch {}
    }
    return false;
}

function waitForSocketOpen(sock, timeoutMs = 12000) {
    return new Promise((resolve) => {
        if (sock?.ws?.readyState === 1) return resolve(true);
        const start = Date.now();
        const timer = setInterval(() => {
            if (sock?.ws?.readyState === 1) {
                clearInterval(timer);
                resolve(true);
            } else if (Date.now() - start >= timeoutMs) {
                clearInterval(timer);
                resolve(false);
            }
        }, 250);
    });
}

router.get("/", async (req, res) => {
    const rawNumber = String(req.query?.number || "");
    const digits = rawNumber.replace(/\D/g, "");
    const phone = pn(digits.startsWith("+") ? digits : `+${digits}`);

    if (!digits || !phone.isValid()) {
        return res.status(400).send({
            code: "Invalid phone number. Enter country code + number without + or spaces.",
        });
    }

    const num = phone.getNumber("e164").replace("+", "");

    if (inflightByNumber.has(num)) {
        const prev = inflightByNumber.get(num);
        prev.cleanup("superseded");
    }

    const authDir = path.join(os.tmpdir(), `rahul-ai-${num}-${Date.now()}`);
    makeDir(authDir);

    let sock = null;
    let sentCode = false;
    let requestingCode = false;
    let uploadedDone = false;
    let finished = false;
    let codeTimer = null;
    let hardTimeout = null;
    let saveQueue = Promise.resolve();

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
            const delayMs = reason === "superseded" ? 100 : 1500;
            setTimeout(() => {
                try {
                    sock?.ev?.removeAllListeners?.();
                } catch {}
                try {
                    sock?.ws?.close?.();
                } catch {}
                try {
                    sock?.end?.(new Error(reason));
                } catch {}
                wipeDir(authDir);
            }, delayMs);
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

    try {
        const { state, saveCreds } = await useMultiFileAuthState(authDir);

        let version;
        try {
            ({ version } = await fetchLatestBaileysVersion());
        } catch {}

        sock = makeWASocket({
            ...(version ? { version } : {}),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, log),
            },
            logger: log,
            printQRInTerminal: false,
            // WhatsApp pairing codes work more reliably with desktop/MacOS browser tuple
            browser: Browsers.macOS("Safari"),
            markOnlineOnConnect: false,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 25000,
        });

        sock.ev.on("creds.update", () => {
            enqueueSaveCreds(saveCreds);
        });

        const triggerPairingCode = async () => {
            if (
                stateRef.aborted ||
                sentCode ||
                requestingCode ||
                res.headersSent ||
                sock?.authState?.creds?.registered
            ) {
                return;
            }
            requestingCode = true;

            try {
                const wsReady = await waitForSocketOpen(sock, 12000);
                if (!wsReady || stateRef.aborted || res.headersSent) {
                    requestingCode = false;
                    return;
                }

                await delay(1500);

                let lastErr = null;
                for (let attempt = 1; attempt <= 3; attempt++) {
                    if (stateRef.aborted || sentCode || res.headersSent) break;
                    try {
                        const rawCode = await sock.requestPairingCode(num);
                        const clean = String(rawCode || "").replace(/[^A-Z0-9]/gi, "").toUpperCase();
                        const formatted = clean.match(/.{1,4}/g)?.join("-") || rawCode;

                        if (!clean) throw new Error("Empty pairing code");

                        sentCode = true;
                        requestingCode = false;
                        res.status(200).send({ code: formatted, number: num });
                        return;
                    } catch (err) {
                        lastErr = err;
                        await delay(1200 * attempt);
                    }
                }

                requestingCode = false;
                if (!res.headersSent && !sentCode) {
                    res.status(503).send({
                        code: "Failed to get pairing code. Check the number and retry.",
                        detail: lastErr?.output?.statusCode || lastErr?.message || "Pairing rejected",
                    });
                }
                stateRef.cleanup("pairing_failed");
            } catch (err) {
                requestingCode = false;
                if (!res.headersSent && !sentCode) {
                    res.status(503).send({
                        code: "Pairing request error.",
                        detail: err?.message || "Unknown error",
                    });
                }
                stateRef.cleanup("pairing_error");
            }
        };

        sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
            if (stateRef.aborted) return;

            if ((qr || connection === "connecting") && !sentCode && !requestingCode) {
                if (codeTimer) clearTimeout(codeTimer);
                codeTimer = setTimeout(() => {
                    triggerPairingCode();
                }, 800);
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

                    const sessionId = megaId
                        ? `RAHUL-AI~${megaId}`
                        : `RAHUL-AI-Z~${zlib.deflateRawSync(credsBuffer).toString("base64url")}`;

                    await sendSessionMessage(sock, num, sessionId);
                }

                stateRef.cleanup("session_sent");
            }

            if (connection === "close") {
                const status = lastDisconnect?.error?.output?.statusCode;
                const isLoggedOut = status === DisconnectReason.loggedOut || status === 401;

                if (!res.headersSent && !sentCode) {
                    res.status(503).send({
                        code: isLoggedOut
                            ? "Session rejected by WhatsApp (401). Try again later."
                            : "Connection closed before pairing code was generated.",
                        detail: `Closed (${status || "unknown"})`,
                    });
                }

                if (!uploadedDone) {
                    stateRef.cleanup(`close_${status || "unknown"}`);
                }
            }
        });

        codeTimer = setTimeout(() => {
            if (!sentCode && !requestingCode && !res.headersSent) {
                triggerPairingCode();
            }
        }, 3500);

        // Prevent hung sockets from leaking temp folders on PaaS/VPS hosts
        hardTimeout = setTimeout(() => {
            if (!uploadedDone) {
                if (!res.headersSent && !sentCode) {
                    res.status(504).send({ code: "Pairing timed out. Please retry." });
                }
                stateRef.cleanup("timeout");
            }
        }, 180000);
    } catch (err) {
        stateRef.cleanup("init_error");
        if (!res.headersSent) {
            return res.status(503).send({
                code: "Service Unavailable",
                detail: err?.message || "Init failed",
            });
        }
    }
});

export default router;
