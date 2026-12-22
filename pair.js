import express from "express";
import fs from "fs";
import path from "path";
import os from "os";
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
const log = pino({ level: "error" });

function cleanDir(dir) {
    try {
        if (dir && fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    } catch {}
}

function getMegaId(data) {
    if (!data) return null;
    const raw = typeof data === "string" ? data : data.url || data.link || "";
    const match = raw.match(/\/file\/([^/?#]+(?:#[^/?#]+)?)/);
    return match ? match[1] : null;
}

router.get("/", async (req, res) => {
    const digits = String(req.query?.number || "").replace(/\D/g, "");
    const phone = pn("+" + digits);

    if (!digits || !phone.isValid()) {
        return res.status(400).send({
            code: "Invalid phone number. Enter full number with country code (e.g. 919356730236).",
        });
    }

    const num = phone.getNumber("e164").replace("+", "");
    const authDir = path.join(os.tmpdir(), `rahul-ai-${num}-${Date.now()}`);
    fs.mkdirSync(authDir, { recursive: true });

    let responded = false;
    let pairingDone = false;
    let closed = false;

    const cleanup = (sock) => {
        if (closed) return;
        closed = true;
        setTimeout(() => {
            try {
                sock?.end?.();
            } catch {}
            cleanDir(authDir);
        }, 1500);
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
            browser: Browsers.macOS("Safari"),
            markOnlineOnConnect: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 30000,
        });

        sock.ev.on("creds.update", async () => {
            if (closed) return;
            fs.mkdirSync(authDir, { recursive: true });
            try {
                await saveCreds();
            } catch {}
        });

        const requestCodeOnce = async () => {
            if (pairingDone || responded || sock.authState.creds.registered) return;
            pairingDone = true;

            for (let i = 0; i < 15; i++) {
                if (sock.ws?.readyState === 1) break;
                await delay(300);
            }

            try {
                await delay(1500);
                let code = await sock.requestPairingCode(num);
                code = code?.match(/.{1,4}/g)?.join("-") || code;
                if (!res.headersSent) {
                    responded = true;
                    return res.send({ code });
                }
            } catch (err) {
                pairingDone = false;
                if (!res.headersSent) {
                    responded = true;
                    res.status(503).send({
                        code: "Failed to get pairing code. Please check your phone number and try again.",
                        detail: err?.output?.statusCode || err?.message || "Pairing failed",
                    });
                }
                cleanup(sock);
            }
        };

        sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
            if ((qr || connection === "connecting") && !pairingDone && !responded) {
                requestCodeOnce();
            }

            if (connection === "open") {
                await delay(1500);
                try {
                    await saveCreds();
                } catch {}

                const credsFile = path.join(authDir, "creds.json");
                if (fs.existsSync(credsFile)) {
                    try {
                        const uploaded = await upload(credsFile, `creds_${num}_${Date.now()}.json`);
                        const fileId = getMegaId(uploaded);
                        const jid = jidNormalizedUser(`${num}@s.whatsapp.net`);
                        if (fileId) {
                            await sock.sendMessage(jid, { text: `RAHUL-AI~${fileId}` });
                        }
                    } catch (err) {
                        console.error("MEGA upload error:", err?.message || err);
                    }
                }
                cleanup(sock);
            }

            if (connection === "close") {
                const status = lastDisconnect?.error?.output?.statusCode;
                if (!responded && status !== 401) {
                    responded = true;
                    res.status(503).send({
                        code: "Failed to get pairing code. Please check your phone number and try again.",
                        detail: `Closed (${status || "unknown"})`,
                    });
                }
                cleanup(sock);
            }
        });

        setTimeout(() => {
            if (!pairingDone && !responded && !res.headersSent) {
                requestCodeOnce();
            }
        }, 4500);
    } catch (err) {
        cleanDir(authDir);
        if (!res.headersSent) {
            return res.status(503).send({
                code: "Service Unavailable",
                detail: err?.message || "Init failed",
            });
        }
    }
});

export default router;
