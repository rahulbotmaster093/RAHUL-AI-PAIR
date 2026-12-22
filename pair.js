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
        res = res.url || res.link || "";
    }
    const text = String(res).trim();
    const m = text.match(/\/file\/([^/?#]+(?:#[^/?#]+)?)/);
    if (m) return m[1];
    const i = text.indexOf("/file/");
    return i !== -1 ? text.slice(i + 6).replace(/\/+$/, "") : null;
}

async function uploadSession(credsPath, credsBuffer, fileName) {
    const streamFactory = () => {
        const s = Readable.from(credsBuffer);
        s.size = credsBuffer.length;
        return s;
    };

    const strategies = [
        () => upload(credsPath, fileName),
        () => upload(streamFactory(), fileName),
        () => upload({ stream: streamFactory(), name: fileName, size: credsBuffer.length }),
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

async function sendSessionMessage(sock, num, payload) {
    const targets = [
        sock?.user?.id ? jidNormalizedUser(sock.user.id) : null,
        jidNormalizedUser(`${num}@s.whatsapp.net`),
    ].filter(Boolean);

    for (const jid of [...new Set(targets)]) {
        try {
            await sock.sendMessage(jid, { text: payload });
            return true;
        } catch {}
    }
    return false;
}

router.get("/", async (req, res) => {
    const digits = String(req.query?.number || "").replace(/\D/g, "");
    const phone = pn("+" + digits);

    if (!digits || !phone.isValid()) {
        return res.status(400).send({
            code: "Invalid phone number. Enter country code + number without + or spaces.",
        });
    }

    const num = phone.getNumber("e164").replace("+", "");

    if (inflightByNumber.has(num)) {
        const prev = inflightByNumber.get(num);
        prev.aborted = true;
        wipeDir(prev.authDir);
        inflightByNumber.delete(num);
    }

    const authDir = path.join(os.tmpdir(), `rahul-ai-${num}-${Date.now()}`);
    const stateRef = { aborted: false, authDir };
    inflightByNumber.set(num, stateRef);
    makeDir(authDir);

    let sentCode = false;
    let requestingCode = false;
    let uploadedDone = false;
    let closed = false;

    const teardown = (sock) => {
        if (closed) return;
        closed = true;
        stateRef.aborted = true;
        if (inflightByNumber.get(num) === stateRef) {
            inflightByNumber.delete(num);
        }
        setTimeout(() => {
            try {
                sock?.end?.();
            } catch {}
            wipeDir(authDir);
        }, 1200);
    };

    try {
        const { state, saveCreds } = await useMultiFileAuthState(authDir);

        let version;
        try {
            ({ version } = await fetchLatestBaileysVersion());
        } catch {}

        const sock = makeWASocket({
            ...(version ? { version } : {}),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, log),
            },
            logger: log,
            printQRInTerminal: false,
            browser: Browsers.ubuntu("Chrome"),
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 30000,
        });

        sock.ev.on("creds.update", async () => {
            if (stateRef.aborted || uploadedDone) return;
            makeDir(authDir);
            try {
                await saveCreds();
            } catch {}
        });

        const triggerPairingCode = async () => {
            if (
                stateRef.aborted ||
                sentCode ||
                requestingCode ||
                res.headersSent ||
                sock.authState.creds.registered
            ) {
                return;
            }
            requestingCode = true;

            for (let i = 0; i < 12; i++) {
                if (sock.ws?.readyState === 1) break;
                await delay(250);
            }

            await delay(1400);

            let lastErr = null;
            for (let attempt = 1; attempt <= 2; attempt++) {
                if (stateRef.aborted || sentCode || res.headersSent) break;
                try {
                    let rawCode = await sock.requestPairingCode(num);
                    const formatted = rawCode?.match(/.{1,4}/g)?.join("-") || rawCode;
                    sentCode = true;
                    requestingCode = false;
                    return res.send({ code: formatted });
                } catch (err) {
                    lastErr = err;
                    await delay(1000);
                }
            }

            requestingCode = false;
            if (!res.headersSent && !sentCode) {
                res.status(503).send({
                    code: "Failed to get pairing code. Please check your phone number and try again.",
                    detail: lastErr?.output?.statusCode || lastErr?.message || "Pairing rejected",
                });
            }
            teardown(sock);
        };

        sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
            if (stateRef.aborted) return;

            if ((qr || connection === "connecting") && !sentCode && !requestingCode) {
                triggerPairingCode();
            }

            if (connection === "open") {
                if (uploadedDone) return;
                uploadedDone = true;

                await delay(1500);
                try {
                    await saveCreds();
                } catch {}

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

                teardown(sock);
            }

            if (connection === "close") {
                const status = lastDisconnect?.error?.output?.statusCode;
                if (!res.headersSent && !sentCode && status !== 401) {
                    res.status(503).send({
                        code: "Failed to get pairing code. Please check your phone number and try again.",
                        detail: `Closed (${status || "unknown"})`,
                    });
                }
                if (!uploadedDone) {
                    teardown(sock);
                }
            }
        });

        setTimeout(() => {
            if (!sentCode && !requestingCode && !res.headersSent) {
                triggerPairingCode();
            }
        }, 3800);
    } catch (err) {
        wipeDir(authDir);
        if (inflightByNumber.get(num) === stateRef) {
            inflightByNumber.delete(num);
        }
        if (!res.headersSent) {
            return res.status(503).send({
                code: "Service Unavailable",
                detail: err?.message || "Init failed",
            });
        }
    }
});

export default router;
