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
const log = pino({ level: "silent" });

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
    const raw = req.query?.number;
    const digits = String(raw || "").replace(/\D/g, "");
    const phone = pn("+" + digits);

    if (!digits || !phone.isValid()) {
        return res.status(400).send({
            code: "Invalid phone number. Enter full number with country code (e.g. 919356730236).",
        });
    }

    const num = phone.getNumber("e164").replace("+", "");
    const authDir = path.join(os.tmpdir(), `rahul-${num}-${Date.now()}`);
    fs.mkdirSync(authDir, { recursive: true });

    let done = false;
    let codeRequested = false;

    const finish = (sock) => {
        if (done) return;
        done = true;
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
            browser: Browsers.ubuntu("Chrome"),
            markOnlineOnConnect: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 30000,
        });

        sock.ev.on("creds.update", async () => {
            if (done) return;
            fs.mkdirSync(authDir, { recursive: true });
            try {
                await saveCreds();
            } catch {}
        });

        const askPairCode = async () => {
            if (codeRequested || res.headersSent || sock.authState.creds.registered) return;
            codeRequested = true;
            await delay(2000);

            try {
                let code = await sock.requestPairingCode(num);
                code = code?.match(/.{1,4}/g)?.join("-") || code;
                if (!res.headersSent) {
                    return res.send({ code });
                }
            } catch (err) {
                if (!res.headersSent) {
                    res.status(503).send({
                        code: "Failed to get pairing code. Please check your phone number and try again.",
                        detail: err?.message || "Pairing rejected",
                    });
                }
                finish(sock);
            }
        };

        sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
            if ((qr || connection === "connecting") && !codeRequested) {
                askPairCode();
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
                finish(sock);
            }

            if (connection === "close") {
                const status = lastDisconnect?.error?.output?.statusCode;
                if (!res.headersSent && status !== 401) {
                    res.status(503).send({
                        code: "Failed to get pairing code. Please check your phone number and try again.",
                        detail: `Closed (${status || "unknown"})`,
                    });
                }
                finish(sock);
            }
        });

        setTimeout(() => {
            if (!codeRequested && !res.headersSent) {
                askPairCode();
            }
        }, 4000);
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
