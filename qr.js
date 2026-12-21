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
import QRCode from "qrcode";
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
        const match = String(url || "").match(/\/file\/([^#]+#[^/]+)/);
        return match ? match[1] : null;
    } catch (error) {
        return null;
    }
}

router.get("/", async (req, res) => {
    const sessionId = `${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const qrBaseDir = "./qr_sessions";
    const dirs = `${qrBaseDir}/session_${sessionId}`;

    if (!fs.existsSync(qrBaseDir)) {
        fs.mkdirSync(qrBaseDir, { recursive: true });
    }

    await removeFile(dirs);

    let responseSent = false;
    let isConnected = false;
    let restartCount = 0;

    const timeoutHandle = setTimeout(() => {
        if (!responseSent && !res.headersSent) {
            responseSent = true;
            res.status(408).send({ code: "QR generation timeout" });
        }
        removeFile(dirs);
    }, 30000);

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

            sock.ev.on("connection.update", async (update) => {
                const { connection, lastDisconnect, isNewLogin, isOnline, qr } = update;

                if (qr && !responseSent && !res.headersSent) {
                    console.log("🟢 QR Code Generated! Scan it with your WhatsApp app.");

                    try {
                        const qrDataURL = await QRCode.toDataURL(qr, {
                            errorCorrectionLevel: "M",
                            type: "image/png",
                            quality: 0.92,
                            margin: 1,
                            color: {
                                dark: "#000000",
                                light: "#FFFFFF",
                            },
                        });

                        responseSent = true;
                        console.log("QR Code sent to client");
                        res.send({
                            qr: qrDataURL,
                            message: "QR Code Generated! Scan it with your WhatsApp app.",
                            instructions: [
                                "1. Open WhatsApp on your phone",
                                "2. Go to Settings > Linked Devices",
                                '3. Tap "Link a Device"',
                                "4. Scan the QR code above",
                            ],
                        });
                    } catch (qrError) {
                        console.error("Error generating QR code:", qrError);
                        responseSent = true;
                        res.status(500).send({ code: "Failed to generate QR code" });
                    }
                }

                if (connection === "open") {
                    isConnected = true;
                    clearTimeout(timeoutHandle);
                    console.log("✅ Connected successfully!");
                    console.log("📱 Uploading session to MEGA...");

                    try {
                        const credsPath = `${dirs}/creds.json`;
                        const megaUrl = await upload(credsPath, `creds_qr_${sessionId}.json`);
                        const megaFileId = getMegaFileId(megaUrl);

                        if (megaFileId) {
                            console.log("✅ Session uploaded to MEGA. File ID:", megaFileId);

                            const rawJid = sock.authState.creds.me?.id || "";
                            const userJid = rawJid ? jidNormalizedUser(rawJid) : "";
                            if (userJid) {
                                await sock.sendMessage(userJid, {
                                    text: `RAHUL-AI~${megaFileId}`,
                                });
                                console.log("📄 MEGA file ID sent successfully");
                            } else {
                                console.log("❌ Could not determine user JID");
                            }
                        } else {
                            console.log("❌ Failed to upload to MEGA");
                        }

                        console.log("🧹 Cleaning up session...");
                        await delay(1000);
                        removeFile(dirs);
                        console.log("✅ Session cleaned up successfully");
                        console.log("🎉 Process completed successfully!");

                        await delay(2000);
                        process.exit(0);
                    } catch (error) {
                        console.error("❌ Error uploading to MEGA:", error);
                        removeFile(dirs);
                        await delay(2000);
                        process.exit(1);
                    }
                }

                if (isNewLogin) {
                    console.log("🔐 New login via QR code");
                }

                if (isOnline) {
                    console.log("📶 Client is online");
                }

                if (connection === "close") {
                    const statusCode = lastDisconnect?.error?.output?.statusCode;

                    if (statusCode === 401) {
                        clearTimeout(timeoutHandle);
                        console.log("❌ Logged out from WhatsApp. Need to generate new QR code.");
                        removeFile(dirs);
                    } else if (!isConnected && restartCount < 2) {
                        restartCount += 1;
                        console.log(`🔁 Connection closed (code: ${statusCode || "unknown"}) — restarting...`);
                        await delay(2000);
                        initiateSession();
                    } else if (!isConnected) {
                        clearTimeout(timeoutHandle);
                        console.log("⚠️ QR socket closed repeatedly; stopping retry loop.");
                        removeFile(dirs);
                    }
                }
            });

            sock.ev.on("creds.update", saveCreds);
        } catch (err) {
            clearTimeout(timeoutHandle);
            console.error("Error initializing session:", err);
            if (!responseSent && !res.headersSent) {
                responseSent = true;
                res.status(503).send({ code: "Service Unavailable" });
            }
            removeFile(dirs);
        }
    }

    await initiateSession();
});

process.on("uncaughtException", (err) => {
    const e = String(err);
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
