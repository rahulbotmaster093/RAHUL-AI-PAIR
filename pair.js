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

function getMegaFileId(url) {
    try {
        const str = String(url || "").trim();
        if (!str) return null;
        if (!str.includes("http")) return str.replace(/^\/+/, "");
        const match = str.match(/\/file\/([^/?#]+(?:#[^/?#]+)?)/);
        if (match) return match[1];
        const idx = str.indexOf("/file/");
        return idx !== -1 ? str.slice(idx + 6) : null;
    } catch (error) {
        return null;
    }
}

router.get("/", async (req, res) => {
    let rawNum = req.query.number;
    if (!rawNum) {
        return res.status(400).send({
            code: "Invalid phone number. Please enter your full international number (e.g., 919356730236) without + or spaces.",
        });
    }

    let num = String(rawNum).replace(/[^0-9]/g, "");
    let dirs = "./" + (num || "session");

    removeFile(dirs);

    const phone = pn("+" + num);
    if (!phone.isValid()) {
        if (!res.headersSent) {
            return res.status(400).send({
                code: "Invalid phone number. Please enter your full international number (e.g., 919356730236) without + or spaces.",
            });
        }
        return;
    }
    num = phone.getNumber("e164").replace("+", "");

    let isPaired = false;
    let isUploading = false;
    let reconnectCount = 0;

    async function initiateSession() {
        const { state, saveCreds } = await useMultiFileAuthState(dirs);

        try {
            const { version } = await fetchLatestBaileysVersion();
            let sock = makeWASocket({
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
                const { connection, lastDisconnect, isNewLogin, isOnline } = update;

                if (connection === "open") {
                    if (isUploading) return;
                    isUploading = true;
                    isPaired = true;
                    reconnectCount = 0;

                    console.log("✅ Connected successfully!");
                    await delay(2000);
                    await saveCreds();

                    const credsPath = dirs + "/creds.json";
                    if (!fs.existsSync(credsPath)) {
                        console.error("❌ creds.json not found at:", credsPath);
                        isUploading = false;
                        return;
                    }

                    console.log("📱 Uploading session to MEGA...");
                    try {
                        const megaUrl = await upload(
                            fs.createReadStream(credsPath),
                            `creds_${num}_${Date.now()}.json`,
                        );
                        console.log("🔗 MEGA raw response:", megaUrl);

                        const megaFileId = getMegaFileId(megaUrl);
                        if (!megaFileId) {
                            throw new Error(`Could not extract MEGA file ID from: ${megaUrl}`);
                        }

                        const sessionId = `RAHUL-AI~${megaFileId}`;
                        console.log("✅ Session ID:", sessionId);

                        const userJid = jidNormalizedUser(num + "@s.whatsapp.net");
                        await sock.sendMessage(userJid, { text: sessionId });
                        await sock.sendMessage(userJid, {
                            text: "👆 *RAHUL-AI SESSION_ID* — copy karun Koyeb env madhe tak.",
                        });
                        console.log("📄 Session ID sent to WhatsApp");

                        await delay(2500);
                        removeFile(dirs);
                        console.log("✅ Session cleaned up successfully");
                    } catch (error) {
                        console.error("❌ Error uploading/sending session:", error);
                        const userJid = jidNormalizedUser(num + "@s.whatsapp.net");
                        await sock.sendMessage(userJid, {
                            text: `❌ MEGA upload fail jhala: ${error?.message || error}`,
                        }).catch(() => {});
                    } finally {
                        isUploading = false;
                    }
                }

                if (isNewLogin) {
                    console.log("🔐 New login via pair code");
                }

                if (isOnline) {
                    console.log("📶 Client is online");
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
                        await delay(2000);
                        initiateSession();
                    } else if (!isPaired) {
                        console.log("⚠️ Pairing socket closed repeatedly; stopping retry loop.");
                        removeFile(dirs);
                    }
                }
            });

            if (!sock.authState.creds.registered) {
                await delay(3000);
                let cleanNum = num.replace(/[^\d+]/g, "");
                if (cleanNum.startsWith("+")) cleanNum = cleanNum.substring(1);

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

process.on("uncaughtException", (err) => {
    let e = String(err);
    if (e.includes("conflict")) return;
    if (e.includes("not-authorized")) return;
    if (e.includes("Socket connection timeout")) return;
    if (e.includes("rate-overlimit")) return;
    if (e.includes("Connection Closed")) return;
    if (e.includes("Timed Out")) return;
    if (e.includes("Value not found")) return;
    if (e.includes("Stream Errored") || e.includes("Stream Errored (restart required)")) return;
    if (e.includes("statusCode: 515") || e.includes("statusCode: 503")) return;
    console.log("Caught exception: ", err);
});

export default router;
