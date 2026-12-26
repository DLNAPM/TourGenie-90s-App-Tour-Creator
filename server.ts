import express from "express";
import cors from "cors";
import path from "path";
import fs from "fs";
import os from "os";
import { exec } from "child_process";
import { promisify } from "util";
import multer from "multer";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type, Modality, GenerateVideosOperation } from "@google/genai";

const execAsync = promisify(exec);

function getApiKey(req: express.Request): string {
  // 1. Fetch API key from Render.com's environment variable "API_KEY", or standard GEMINI_API_KEY / GOOGLE_API_KEY
  const envKey = process.env.API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  if (envKey && envKey !== 'UNUSED_PLACEHOLDER_FOR_API_KEY' && envKey !== 'RENDER_API_KEY_PLACEHOLDER') {
    return envKey;
  }
  // 2. Client-provided header fallback
  const headerKey = req.headers['x-gemini-api-key'] as string;
  if (headerKey && headerKey !== 'UNUSED_PLACEHOLDER_FOR_API_KEY' && headerKey !== 'RENDER_API_KEY_PLACEHOLDER') {
    return headerKey;
  }
  return '';
}

function cleanNarrationText(t?: string | null): string {
  if (!t) return "";
  let res = String(t).trim();
  res = res.replace(/^[ \t\r\n]*Speak clearly[\s\S]*?(?:foreign accents?|American accent)[ \t\r\n]*[\.,]?[ \t\r\n]*(?:Text:?[ \t\r\n]*)?/i, "");
  res = res.replace(/^[ \t\r\n]*Do not speak[\s\S]*?(?:foreign accents?|American accent)[ \t\r\n]*[\.,]?[ \t\r\n]*(?:Text:?[ \t\r\n]*)?/i, "");
  res = res.replace(/^[ \t\r\n]*Text:[ \t\r\n]*/i, "");
  return res.trim();
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(cors());
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ extended: true, limit: "50mb" }));

  // File upload staging directory
  const uploadDir = path.join(os.tmpdir(), "tourgenie-uploads");
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
  const upload = multer({
    dest: uploadDir,
    limits: { fileSize: 250 * 1024 * 1024 } // 250MB per file
  });

  function getFirebaseRuntimeConfig() {
    let fileConfig: Record<string, string> = {};
    try {
      const cfgPath = path.join(process.cwd(), "firebase-applet-config.json");
      if (fs.existsSync(cfgPath)) {
        fileConfig = JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {};
      }
    } catch {}

    const pick = (envKey: string, viteKey: string, fileKey: string) => {
      const candidates = [process.env[envKey], process.env[viteKey], fileConfig[fileKey]];
      for (const c of candidates) {
        if (typeof c === "string" && c.trim().length > 0) {
          return c.trim();
        }
      }
      return "";
    };

    return {
      projectId: pick("FIREBASE_PROJECT_ID", "VITE_FIREBASE_PROJECT_ID", "projectId"),
      appId: pick("FIREBASE_APP_ID", "VITE_FIREBASE_APP_ID", "appId"),
      apiKey: pick("FIREBASE_API_KEY", "VITE_FIREBASE_API_KEY", "apiKey"),
      authDomain: pick("FIREBASE_AUTH_DOMAIN", "VITE_FIREBASE_AUTH_DOMAIN", "authDomain"),
      firestoreDatabaseId: pick("FIREBASE_FIRESTORE_DATABASE_ID", "VITE_FIREBASE_FIRESTORE_DATABASE_ID", "firestoreDatabaseId"),
      storageBucket: pick("FIREBASE_STORAGE_BUCKET", "VITE_FIREBASE_STORAGE_BUCKET", "storageBucket"),
      messagingSenderId: pick("FIREBASE_MESSAGING_SENDER_ID", "VITE_FIREBASE_MESSAGING_SENDER_ID", "messagingSenderId"),
      measurementId: pick("FIREBASE_MEASUREMENT_ID", "VITE_FIREBASE_MEASUREMENT_ID", "measurementId"),
      oAuthClientId: pick("FIREBASE_OAUTH_CLIENT_ID", "VITE_FIREBASE_OAUTH_CLIENT_ID", "oAuthClientId"),
      recaptchaSiteKey: pick("FIREBASE_RECAPTCHA_SITE_KEY", "VITE_FIREBASE_RECAPTCHA_SITE_KEY", "recaptchaSiteKey"),
    };
  }

  // --- API Routes ---
  app.get("/firebase-config.js", (_req, res) => {
    const cfg = getFirebaseRuntimeConfig();
    const safeJson = JSON.stringify(cfg).replace(/</g, "\\u003c");
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(`window.__FIREBASE_CONFIG__ = ${safeJson};`);
  });

  app.get("/api/firebase-config", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(getFirebaseRuntimeConfig());
  });

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/api/key-status", (req, res) => {
    const key = getApiKey(req);
    res.json({ hasKey: Boolean(key) });
  });

  // --- Tour Session Store (Persistent Hybrid Fallback) ---
  const SESSIONS_DIR = path.join(process.cwd(), "sessions_data");
  if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  }

  app.get("/api/sessions", (_req, res) => {
    try {
      const files = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith(".json"));
      const sessions = [];
      for (const f of files) {
        try {
          const content = fs.readFileSync(path.join(SESSIONS_DIR, f), "utf8");
          sessions.push(JSON.parse(content));
        } catch {}
      }
      res.json({ sessions });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/sessions/:id", (req, res) => {
    try {
      const sessionId = req.params.id;
      const safeId = sessionId.replace(/[^a-zA-Z0-9_\-]/g, "");
      const filePath = path.join(SESSIONS_DIR, `${safeId}.json`);
      if (fs.existsSync(filePath)) {
        const content = fs.readFileSync(filePath, "utf8");
        return res.json(JSON.parse(content));
      }
      return res.status(404).json({ error: "Session not found on server store" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/sessions", (req, res) => {
    try {
      const session = req.body;
      if (!session || !session.id) {
        return res.status(400).json({ error: "Invalid session payload" });
      }
      const safeId = String(session.id).replace(/[^a-zA-Z0-9_\-]/g, "");
      const filePath = path.join(SESSIONS_DIR, `${safeId}.json`);
      fs.writeFileSync(filePath, JSON.stringify(session, null, 2), "utf8");
      res.json({ success: true, id: session.id });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/sessions/:id", (req, res) => {
    try {
      const sessionId = req.params.id;
      const safeId = sessionId.replace(/[^a-zA-Z0-9_\-]/g, "");
      const filePath = path.join(SESSIONS_DIR, `${safeId}.json`);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 1. Generate Storyboards
  app.post("/api/generate-storyboard", async (req, res) => {
    try {
      const apiKey = getApiKey(req);
      if (!apiKey) {
        return res.status(401).json({ error: "Gemini API Key is missing or not configured." });
      }
      const ai = new GoogleGenAI({ apiKey });
      const { name, url, description, script, screenshotCount = 0 } = req.body;
      const hasScreenshots = screenshotCount > 0;
      // Requirement: Exactly 10 scenes, at least 30 seconds long each
      const targetSceneCount = 10;

      const prompt = `
        Act as a professional software video tour director.
        Create an exact 10-scene storyboard for a comprehensive 10-scene application tour video.
        
        CRITICAL REQUIREMENT - EXACTLY 10 SCENES:
        You MUST generate an array with EXACTLY 10 scene objects (Scene 1 through Scene 10).
        ${hasScreenshots ? `The user has provided ${screenshotCount} application screenshot(s). Map them sequentially across the 10 scenes (cyclically if fewer than 10).` : `Design 10 sequential walkthrough scenes covering the software's full lifecycle.`}

        App Name: ${name || "My App"}
        App URL: ${url || ""}
        Description: ${description || ""}
        Tour Script / Key Features: ${script || ""}
        Screenshots Provided: ${hasScreenshots ? `${screenshotCount} real application screenshot(s) in standard American English` : "None"}

        CRITICAL DURATION & TIMING REQUIREMENT - AT LEAST 30 SECONDS PER SCENE:
        - The duration of EACH AND EVERY scene MUST BE AT LEAST 30 SECONDS (duration >= 30, e.g. 30 to 36 seconds per scene, NEVER less than 30 seconds).
        - In the "duration" field for each scene, provide an integer of AT LEAST 30 (e.g. 30, 32, 35). NEVER return a number below 30.
        - In the "timestamp" field, provide sequential time ranges where each scene is at least 30 seconds long (for example: "0:00 - 0:30", "0:30 - 1:00", "1:00 - 1:31", "1:31 - 2:02", "2:02 - 2:33", "2:33 - 3:04", "3:04 - 3:35", "3:35 - 4:05", "4:05 - 4:35", "4:35 - 5:05").
        - The combined total duration of all 10 scenes will be at least 5 minutes (300+ seconds).

        CRITICAL SCRIPT & NARRATION REQUIREMENT:
        - For each scene, write an in-depth, rich, conversational voiceover narration in fluent standard American English that takes AT LEAST 30 SECONDS to speak naturally (~75 to 95 spoken words per scene).
        - DO NOT write short one-liners. Provide comprehensive explanations of the workflow, benefits, features, metrics, and actions visible in that scene.

        CRITICAL REQUIREMENT - 100% AMERICAN ENGLISH ONLY (NO FOREIGN LANGUAGE):
        - All text, visual prompts, narrations, descriptions, and UI terms MUST be in standard American English (US English).
        - Strictly NO foreign languages, NO non-English characters, NO Cyrillic or Asian glyphs, NO pseudo-Latin or nonsense words.
        - ${hasScreenshots 
            ? `In each "visualPrompt", describe ONLY smooth 2D camera motions across the 2D screencast (e.g. "Smooth slow push-in zoom into the dashboard analytics cards", "Gentle horizontal pan across the navigation items", "Smooth vertical glide down the data table", "Steady reveal of the full interface"). DO NOT mention physical rooms, offices, gyms, smartphones, 3D devices, or hand-held mockups. The video is a direct 2D screen tour in American English.`
            : `In each "visualPrompt", describe sleek 2D software interface presentations with crisp American English typography (e.g. 'DASHBOARD', 'ANALYTICS', 'SETTINGS', 'ACTIVITY FEED').`
          }

        For each of the 10 scenes, provide:
        1. "timestamp": Sequential time range (e.g. "0:00 - 0:30", each >= 30 seconds)
        2. "duration": Duration in seconds (integer >= 30, e.g. 30, 32, 35)
        3. "visualPrompt": Smooth 2D camera movement across the American English interface
        4. "narration": Voiceover script in 100% fluent American English (~75-95 words, taking at least 30 seconds to speak)

        Return as a JSON array of EXACTLY 10 objects.
      `;

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                timestamp: { type: Type.STRING },
                duration: { type: Type.INTEGER },
                visualPrompt: { type: Type.STRING },
                narration: { type: Type.STRING }
              },
              required: ["timestamp", "visualPrompt", "narration"],
              propertyOrdering: ["timestamp", "duration", "visualPrompt", "narration"]
            }
          }
        }
      });

      const parsed = JSON.parse(response.text || "[]");
      const baseScenes = Array.isArray(parsed) ? parsed : [];

      const defaultNarrations = [
        `Welcome to ${name || 'the platform'}, where modern workflows meet powerful productivity. In this opening scene, we introduce the core system architecture designed to streamline operations across your organization with ease, speed, and complete American English precision.`,
        `Here on the main dashboard, users gain immediate access to real-time analytics, key performance metrics, and activity monitors. Notice the clean layout and intuitive navigation menus engineered to give you instant clarity from day one.`,
        `Next, we explore the primary feature workspace. This interface empowers team members to create, edit, and organize projects with full control, robust search filters, and automated tag categorization built for seamless collaboration.`,
        `Diving deeper into daily operations, this interactive view showcases the rapid execution engine. Whether tracking progress or updating records, every action is synchronized instantly with zero lag and full audit history.`,
        `Let us take a close look at our advanced data management module. Users can filter high-volume records, configure custom data columns, and export comprehensive reports with a single click, keeping your stakeholders informed.`,
        `Collaboration is at the heart of the experience. Here in the team settings panel, administrators can assign granular permissions, review user roles, and coordinate shared workspaces effortlessly across departments.`,
        `In scene seven, we examine automated workflow triggers and notification channels. By automating repetitive tasks, your team saves valuable hours every week while maintaining consistent quality standards.`,
        `Security and compliance remain paramount. This section highlights end-to-end data encryption, multi-factor authentication controls, and enterprise-grade privacy settings configured to protect your sensitive business assets.`,
        `Here we demonstrate seamless integrations with leading external services and APIs. Connect your existing tools and synchronize data pipelines without friction, unifying your entire software ecosystem in one place.`,
        `To conclude our tour, we review the summary dashboard and next steps. Getting started is fast and straightforward, providing your team with the tools needed to scale productivity with confidence and clarity.`
      ];

      // Ensure exact scene count matching targetSceneCount (10 scenes, each >= 30 seconds)
      const scenes: any[] = [];
      let currentOffsetSec = 0;

      for (let i = 0; i < targetSceneCount; i++) {
        const item = baseScenes[i] || {};
        let sceneDuration = typeof item.duration === 'number' && item.duration >= 30
          ? Math.round(item.duration)
          : 30; // Guaranteed at least 30 seconds per scene

        const startSec = currentOffsetSec;
        const endSec = startSec + sceneDuration;
        currentOffsetSec = endSec;

        const startMinStr = `${Math.floor(startSec / 60)}:${(startSec % 60).toString().padStart(2, '0')}`;
        const endMinStr = `${Math.floor(endSec / 60)}:${(endSec % 60).toString().padStart(2, '0')}`;
        const timestamp = item.timestamp || `${startMinStr} - ${endMinStr}`;

        scenes.push({
          id: `scene-${i}`,
          timestamp,
          duration: sceneDuration,
          visualPrompt: item.visualPrompt || `Smooth 2D camera glide across American English interface screen ${i + 1}.`,
          narration: cleanNarrationText(item.narration) || defaultNarrations[i] || `In scene ${i + 1}, we explore key application features and productivity workflows designed to empower your team in fluent American English.`,
          status: 'pending',
          screenshotIndex: hasScreenshots ? (i % screenshotCount) : undefined
        });
      }

      res.json({ scenes });
    } catch (err: any) {
      console.error("Error in /api/generate-storyboard:", err);
      res.status(500).json({ error: err.message || "Failed to generate storyboard" });
    }
  });

  // 2. Start Video Generation (Veo)
  app.post("/api/generate-video", async (req, res) => {
    try {
      const apiKey = getApiKey(req);
      if (!apiKey) {
        return res.status(401).json({ error: "Gemini API Key is missing or not configured." });
      }
      const ai = new GoogleGenAI({ apiKey });
      const { visualPrompt, screenshot } = req.body;

      const config: any = {
        numberOfVideos: 1,
        resolution: '720p',
        aspectRatio: '16:9'
      };

      let finalPrompt: string;
      if (screenshot) {
        // Strip out any accidental mentions of simulated 3D phones, mockups, rooms, or device frames
        let cleanMotion = visualPrompt ? visualPrompt.trim() : "Smooth slow push-in zoom into the interface.";
        cleanMotion = cleanMotion
          .replace(/(?:sleek\s+)?smartphones?|(?:3d\s+)?mockups?|devices?|floating\s+(?:phone|device)|in[- ]hand/gi, "interface")
          .replace(/(?:ambient|studio|gym|office)\s+(?:aesthetic\s+)?background/gi, "display")
          .replace(/foreign\s+artifacts|pseudo-symbols|non-english/gi, "")
          .trim();

        finalPrompt = [
          `Commercial 2D screencast animation of the application interface.`,
          `CAMERA MOTION: ${cleanMotion}`,
          `DIRECTIVES: Flat 2D screencast video, steady smooth camera glide across the screen, razor-sharp focus on the original English text and UI elements, zero 3D perspective distortion.`,
          `STRICT LANGUAGE REQUIREMENT: All words, labels, menus, buttons, and typography must be exclusively in 100% standard American English. Absolutely no foreign language, no non-English characters, no pseudo-foreign scripts or glyphs.`
        ].join(" ");
      } else {
        finalPrompt = [
          visualPrompt ? visualPrompt.trim() : "Cinematic digital interface showcase in motion.",
          `Clean modern minimalist interface presentation with crisp typography in standard American English, smooth UI motion graphics, professional product demo.`,
          `STRICT LANGUAGE REQUIREMENT: All on-screen words, headers, and UI elements must be strictly in 100% fluent American English. Absolutely no foreign languages, no foreign scripts, and no gibberish.`
        ].join(" ");
      }

      let payloadImage: any = undefined;
      if (screenshot) {
        const mimeMatch = screenshot.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
        const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';
        const rawBase64 = screenshot.includes(',') ? screenshot.split(',')[1] : screenshot;
        payloadImage = {
          imageBytes: rawBase64,
          mimeType: mimeType
        };
      }

      let operation: any;
      try {
        // Use Gemini Omni 1.1 Flash for superior fidelity, motion, and UI text preservation
        operation = await ai.models.generateVideos({
          model: 'gemini-omni-1.1-flash',
          prompt: finalPrompt,
          config,
          ...(payloadImage ? { image: payloadImage } : {})
        });
      } catch (tierErr: any) {
        console.warn("gemini-omni-1.1-flash generation fallback:", tierErr?.message);
        operation = await ai.models.generateVideos({
          model: 'gemini-omni-1.1-flash',
          prompt: finalPrompt,
          config,
          ...(payloadImage ? { image: payloadImage } : {})
        });
      }
      if (!operation || !operation.name) {
        return res.status(500).json({ error: "Failed to initialize video generation operation" });
      }

      res.json({ operationName: operation.name });
    } catch (err: any) {
      console.error("Error in /api/generate-video:", err);
      res.status(500).json({ error: err.message || "Failed to start video generation" });
    }
  });

  // 3. Poll Video Status
  app.post("/api/video-status", async (req, res) => {
    try {
      const apiKey = getApiKey(req);
      if (!apiKey) {
        return res.status(401).json({ error: "Gemini API Key is missing or not configured." });
      }
      const ai = new GoogleGenAI({ apiKey });
      const { operationName } = req.body;

      if (!operationName) {
        return res.status(400).json({ error: "operationName is required" });
      }

      const op = new GenerateVideosOperation();
      op.name = operationName;
      const updated = await ai.operations.getVideosOperation({ operation: op });

      res.json({
        done: Boolean(updated.done),
        error: updated.error || null
      });
    } catch (err: any) {
      console.error("Error in /api/video-status:", err);
      res.status(500).json({ error: err.message || "Failed to check video status" });
    }
  });

  // Helper: Extend or trim video clip duration to match tour script and narration
  async function extendVideoBufferToDuration(
    videoBuffer: Buffer,
    targetDurationSec: number = 30,
    audioBase64?: string,
    narrationStartOffset: number = 0,
    allowShortDuration: boolean = false
  ): Promise<Buffer> {
    const sessionDir = path.join(os.tmpdir(), `fit-duration-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(sessionDir, { recursive: true });
    const rawVideoPath = path.join(sessionDir, 'raw.mp4');
    const outVideoPath = path.join(sessionDir, 'extended.mp4');

    try {
      fs.writeFileSync(rawVideoPath, videoBuffer);

      let audioPath: string | null = null;
      if (audioBase64) {
        try {
          const rawAudio = audioBase64.includes(',') ? audioBase64.split(',')[1] : audioBase64;
          const audioBuf = Buffer.from(rawAudio, 'base64');
          if (audioBuf.length > 100) {
            audioPath = path.join(sessionDir, 'audio.wav');
            fs.writeFileSync(audioPath, audioBuf);
          }
        } catch (e) {
          console.warn("[Video Extender] Could not write audio buffer:", e);
        }
      }

      let minTarget = allowShortDuration
        ? Math.max(1, Number(targetDurationSec) || 1)
        : Math.max(30, Number(targetDurationSec) || 30);
      const delayMs = Math.max(0, Math.round(Number(narrationStartOffset || 0) * 1000));

      // If audio is provided and not explicitly trimmed short, probe audio duration to ensure video fits audio + delay
      if (audioPath && !allowShortDuration) {
        try {
          const { stdout } = await execAsync(`ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${audioPath}"`);
          const probed = parseFloat(stdout.trim());
          if (!isNaN(probed) && probed > 0) {
            minTarget = Math.max(minTarget, Math.ceil(probed + (delayMs / 1000)));
          }
        } catch (probeErr) {
          console.warn("[Video Extender] Could not probe audio duration:", probeErr);
        }
      }

      // Probe raw video duration
      let rawDuration = 8;
      try {
        const { stdout } = await execAsync(`ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${rawVideoPath}"`);
        const probed = parseFloat(stdout.trim());
        if (!isNaN(probed) && probed > 0) {
          rawDuration = probed;
        }
      } catch {}

      // If video is already exact target length and no audio needs to be muxed, return original
      if (!audioPath && (allowShortDuration ? Math.abs(rawDuration - minTarget) < 0.15 : rawDuration >= minTarget)) {
        return videoBuffer;
      }

      console.log(`[Video Extender] Fitting ${rawDuration.toFixed(1)}s video to ${minTarget}s (trimmed=${allowShortDuration}) with audio: ${Boolean(audioPath)} delay: ${delayMs}ms`);

      let cmd = '';
      if (audioPath) {
        const audioFilter = delayMs > 0
          ? `adelay=delays=${delayMs}:all=1,apad=whole_dur=${minTarget}`
          : `apad=whole_dur=${minTarget}`;
        // Loop video smoothly, apply narration start offset delay, and pad with silence up to minTarget (at least 30s)
        cmd = `ffmpeg -y -stream_loop -1 -i "${rawVideoPath}" -i "${audioPath}" -filter_complex "[0:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v];[1:a]${audioFilter}[a]" -map "[v]" -map "[a]" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -ar 44100 -ac 2 -b:a 192k -t ${minTarget} "${outVideoPath}"`;
      } else {
        // Loop video smoothly to at least 30s with clean silent stereo audio track
        cmd = `ffmpeg -y -stream_loop -1 -i "${rawVideoPath}" -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=44100 -t ${minTarget} -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -b:a 192k -map 0:v:0 -map 1:a:0 "${outVideoPath}"`;
      }

      await execAsync(cmd);

      if (fs.existsSync(outVideoPath) && fs.statSync(outVideoPath).size > 1000) {
        return fs.readFileSync(outVideoPath);
      }
      return videoBuffer;
    } catch (extErr) {
      console.warn("[Video Extender] FFmpeg extension error, falling back to raw buffer:", extErr);
      return videoBuffer;
    } finally {
      try {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      } catch {}
    }
  }

  // 4. Download Video (Streams real MP4 back to browser, ensuring scene duration >= 30s)
  app.post("/api/video-download", async (req, res) => {
    try {
      const apiKey = getApiKey(req);
      if (!apiKey) {
        return res.status(401).json({ error: "Gemini API Key is missing or not configured." });
      }
      const ai = new GoogleGenAI({ apiKey });
      const { operationName, targetDuration, audioBase64 } = req.body;

      if (!operationName) {
        return res.status(400).json({ error: "operationName is required" });
      }

      const op = new GenerateVideosOperation();
      op.name = operationName;
      const updated = await ai.operations.getVideosOperation({ operation: op });

      if (!updated.done) {
        return res.status(400).json({ error: "Video generation is not completed yet" });
      }

      const hasExplicitTrim = Boolean(req.body.allowShortDuration) || (req.body.trimEnd !== undefined && Number(req.body.trimEnd) > 0);
      const desiredDuration = hasExplicitTrim
        ? Math.max(1, Number(req.body.trimEnd || targetDuration) || 1)
        : Math.max(30, Number(targetDuration) || 30);
      const reqOffset = Math.max(0, Number(req.body.narrationStartOffset) || 0);

      // 1. Check if raw videoBytes were returned in response
      const videoObj = updated.response?.generatedVideos?.[0]?.video;
      if (videoObj?.videoBytes) {
        const rawBuffer = Buffer.from(videoObj.videoBytes, "base64");
        const finalBuffer = await extendVideoBufferToDuration(rawBuffer, desiredDuration, audioBase64, reqOffset, hasExplicitTrim);
        res.setHeader("Content-Type", "video/mp4");
        res.setHeader("Content-Disposition", "inline; filename=scene.mp4");
        return res.send(finalBuffer);
      }

      const uri = videoObj?.uri;
      if (!uri) {
        return res.status(404).json({ error: "No video download URI found in completed Gemini Omni operation" });
      }

      // 2. Fetch using official Gemini API pattern (direct fetch with x-goog-api-key)
      let videoRes: Response | null = null;
      let lastErrText = "";

      // Attempt 1: Direct fetch with x-goog-api-key header (Standard Gemini API spec)
      try {
        videoRes = await fetch(uri, {
          headers: { 'x-goog-api-key': apiKey }
        });
        if (!videoRes.ok) {
          lastErrText = await videoRes.text();
        }
      } catch (fErr: any) {
        lastErrText = fErr.message;
      }

      // Attempt 2: If direct fetch failed and uri does not include key query param, try with key param
      if (!videoRes || !videoRes.ok) {
        const sep = uri.includes("?") ? "&" : "?";
        const uriWithKey = uri.includes("key=") ? uri : `${uri}${sep}key=${encodeURIComponent(apiKey)}`;
        try {
          const res2 = await fetch(uriWithKey, {
            headers: { 'x-goog-api-key': apiKey }
          });
          if (res2.ok) {
            videoRes = res2;
          } else {
            lastErrText = await res2.text();
          }
        } catch (fErr2: any) {
          lastErrText = fErr2.message;
        }
      }

      // Attempt 3: If URI is a Google Files resource without prefix, prepend base endpoint
      if ((!videoRes || !videoRes.ok) && !uri.startsWith("http")) {
        const fullUrl = `https://generativelanguage.googleapis.com/v1beta/${uri}:download?alt=media&key=${encodeURIComponent(apiKey)}`;
        try {
          const res3 = await fetch(fullUrl, {
            headers: { 'x-goog-api-key': apiKey }
          });
          if (res3.ok) {
            videoRes = res3;
          } else {
            lastErrText = await res3.text();
          }
        } catch (fErr3: any) {
          lastErrText = fErr3.message;
        }
      }

      if (!videoRes || !videoRes.ok) {
        console.error("Gemini Omni video media download failed:", videoRes?.status, lastErrText);
        return res.status(videoRes?.status || 502).json({
          error: `Gemini Omni video download failed (${videoRes?.status || 502}): ${lastErrText || "Unable to retrieve video stream from Google servers."}`
        });
      }

      const contentType = videoRes.headers.get("content-type") || "video/mp4";
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Disposition", "inline; filename=scene.mp4");

      const arrayBuffer = await videoRes.arrayBuffer();
      const rawBuffer = Buffer.from(arrayBuffer);
      const narrationStartOffset = Math.max(0, Number(req.body.narrationStartOffset) || 0);
      const finalBuffer = await extendVideoBufferToDuration(rawBuffer, desiredDuration, audioBase64, narrationStartOffset, hasExplicitTrim);
      res.send(finalBuffer);
    } catch (err: any) {
      console.error("Error in /api/video-download:", err);
      res.status(500).json({ error: err.message || "Failed to download video" });
    }
  });

  // Dedicated endpoint to extend any uploaded or existing video clip to fit tour script
  app.post("/api/extend-video", upload.single("video"), async (req, res) => {
    try {
      if (!req.file || !req.file.path) {
        return res.status(400).json({ error: "No video file provided" });
      }
      const targetDuration = Math.max(30, Number(req.body.targetDuration) || 30);
      const audioBase64 = req.body.audioBase64;
      const narrationStartOffset = Math.max(0, Number(req.body.narrationStartOffset) || 0);
      const rawBuffer = fs.readFileSync(req.file.path);
      try { fs.unlinkSync(req.file.path); } catch {}

      const extendedBuffer = await extendVideoBufferToDuration(rawBuffer, targetDuration, audioBase64, narrationStartOffset);
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Content-Disposition", "inline; filename=extended_scene.mp4");
      res.send(extendedBuffer);
    } catch (err: any) {
      console.error("Error in /api/extend-video:", err);
      res.status(500).json({ error: err.message || "Failed to extend video" });
    }
  });

  // 5. Generate Narration Speech (TTS)
  app.post("/api/generate-narration", async (req, res) => {
    try {
      const apiKey = getApiKey(req);
      if (!apiKey) {
        return res.status(401).json({ error: "Gemini API Key is missing or not configured." });
      }
      const ai = new GoogleGenAI({ apiKey });
      const { text } = req.body;
      const scriptText = cleanNarrationText(text);

      if (!scriptText) {
        return res.status(400).json({ error: "Text is required for narration" });
      }

      let response;
      try {
        response = await ai.models.generateContent({
          model: "gemini-3.8-flash-lite-tts",
          contents: [{ parts: [{ text: scriptText }] }],
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: 'Kore' },
              },
            },
          },
        });
      } catch (e1) {
        try {
          response = await ai.models.generateContent({
            model: "gemini-3.8-flash-tts",
            contents: [{ parts: [{ text: scriptText }] }],
            config: {
              responseModalities: [Modality.AUDIO],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: 'Kore' },
                },
              },
            },
          });
        } catch (e2) {
          response = await ai.models.generateContent({
            model: "gemini-2.5-flash-preview-tts",
            contents: [{ parts: [{ text: scriptText }] }],
            config: {
              responseModalities: [Modality.AUDIO],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: 'Kore' },
                },
              },
            },
          });
        }
      }

      const rawBase64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!rawBase64Audio) {
        return res.status(500).json({ error: "TTS generation failed - no audio data returned" });
      }

      // Convert raw 16-bit 24kHz linear PCM to standard RIFF WAV so browsers can play it natively
      let base64Audio = rawBase64Audio;
      try {
        const pcmBuffer = Buffer.from(rawBase64Audio, 'base64');
        // If not already starting with RIFF header, wrap with 44-byte WAV header
        if (pcmBuffer.length > 4 && pcmBuffer.slice(0, 4).toString() !== 'RIFF') {
          const sampleRate = 24000;
          const numChannels = 1;
          const wavHeader = Buffer.alloc(44);
          const totalDataLen = pcmBuffer.length;
          const byteRate = sampleRate * numChannels * 2;
          const blockAlign = numChannels * 2;

          wavHeader.write('RIFF', 0);
          wavHeader.writeUInt32LE(36 + totalDataLen, 4);
          wavHeader.write('WAVE', 8);
          wavHeader.write('fmt ', 12);
          wavHeader.writeUInt32LE(16, 16);
          wavHeader.writeUInt16LE(1, 20); // PCM
          wavHeader.writeUInt16LE(numChannels, 22);
          wavHeader.writeUInt32LE(sampleRate, 24);
          wavHeader.writeUInt32LE(byteRate, 28);
          wavHeader.writeUInt16LE(blockAlign, 32);
          wavHeader.writeUInt16LE(16, 34); // 16-bit
          wavHeader.write('data', 36);
          wavHeader.writeUInt32LE(totalDataLen, 40);

          base64Audio = Buffer.concat([wavHeader, pcmBuffer]).toString('base64');
        }
      } catch (wavErr) {
        console.warn("Could not wrap PCM in WAV header, returning raw PCM:", wavErr);
      }

      res.json({ base64Audio });
    } catch (err: any) {
      console.error("Error in /api/generate-narration:", err);
      res.status(500).json({ error: err.message || "Failed to generate narration" });
    }
  });

  // 6. Analyze Video Clip
  app.post("/api/analyze-video", async (req, res) => {
    try {
      const apiKey = getApiKey(req);
      if (!apiKey) {
        return res.status(401).json({ error: "Gemini API Key is missing or not configured." });
      }
      const ai = new GoogleGenAI({ apiKey });
      const { videoBase64, mimeType } = req.body;

      if (!videoBase64) {
        return res.status(400).json({ error: "videoBase64 is required" });
      }

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: {
          parts: [
            {
              inlineData: {
                data: videoBase64,
                mimeType: mimeType || 'video/mp4'
              }
            },
            {
              text: "Analyze this video clip. Provide a brief 1-sentence description in 100% fluent English and write a professional 10-second narration script in 100% fluent English. Ensure all output is strictly in English. Return as JSON."
            }
          ]
        },
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              analysis: { type: Type.STRING },
              narration: { type: Type.STRING }
            },
            required: ["analysis", "narration"]
          }
        }
      });

      const result = JSON.parse(response.text || "{}");
      res.json(result);
    } catch (err: any) {
      console.error("Error in /api/analyze-video:", err);
      res.status(500).json({ error: err.message || "Failed to analyze video" });
    }
  });

  // 7. YouTube Metadata
  app.post("/api/youtube-metadata", async (req, res) => {
    try {
      const apiKey = getApiKey(req);
      if (!apiKey) {
        return res.status(401).json({ error: "Gemini API Key is missing or not configured." });
      }
      const ai = new GoogleGenAI({ apiKey });
      const { summary } = req.body;

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: `Generate YouTube metadata strictly in 100% English for a video based on these scene analyses: ${summary}. Include a catchy title in English, a full description in English with timestamps, and 10 relevant English tags. All outputs must be 100% English.`,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              description: { type: Type.STRING },
              tags: { type: Type.ARRAY, items: { type: Type.STRING } }
            },
            required: ["title", "description", "tags"]
          }
        }
      });

      const metadata = JSON.parse(response.text || "{}");
      res.json(metadata);
    } catch (err: any) {
      console.error("Error in /api/youtube-metadata:", err);
      res.status(500).json({ error: err.message || "Failed to generate YouTube metadata" });
    }
  });

  // Helper: Inspect media header bytes to identify images, WebM, MP4, etc.
  function inspectMediaFile(filePath: string, mimeType?: string, originalName?: string): { isImage: boolean; isVideo: boolean; ext: string } {
    try {
      if (fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath);
        if (stat.size > 0) {
          const buf = Buffer.alloc(Math.min(64, stat.size));
          const fd = fs.openSync(filePath, 'r');
          const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
          fs.closeSync(fd);

          // PNG: 89 50 4E 47
          if (bytesRead >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
            return { isImage: true, isVideo: false, ext: '.png' };
          }
          // JPEG: FF D8 FF
          if (bytesRead >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
            return { isImage: true, isVideo: false, ext: '.jpg' };
          }
          // WebP: RIFF .... WEBP
          if (bytesRead >= 12 && buf.toString('utf8', 0, 4) === 'RIFF' && buf.toString('utf8', 8, 12) === 'WEBP') {
            return { isImage: true, isVideo: false, ext: '.webp' };
          }
          // WebM / MKV: 1A 45 DF A3
          if (bytesRead >= 4 && buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3) {
            return { isImage: false, isVideo: true, ext: '.webm' };
          }
          // MP4 / MOV: ftyp or moov
          if (bytesRead >= 12 && (buf.toString('utf8', 4, 8) === 'ftyp' || buf.toString('utf8', 4, 8) === 'moov' || buf.toString('utf8', 0, 4) === 'moov')) {
            return { isImage: false, isVideo: true, ext: '.mp4' };
          }
        }
      }
    } catch (e) {}

    if (mimeType?.startsWith('image/') || originalName?.match(/\.(png|jpe?g|webp|bmp|gif)$/i)) {
      const ext = originalName?.match(/\.(png|jpe?g|webp|bmp|gif)$/i)?.[0]?.toLowerCase() || '.png';
      return { isImage: true, isVideo: false, ext };
    }
    if (mimeType?.includes('webm') || originalName?.endsWith('.webm')) {
      return { isImage: false, isVideo: true, ext: '.webm' };
    }
    return { isImage: false, isVideo: true, ext: '.mp4' };
  }

  // 8. Stitch Master Video (All Scenes Concatenated with FFmpeg into a Single Broadcast MP4)
  app.post("/api/stitch-master-video", upload.any(), async (req, res) => {
    const allFiles = (req.files as Express.Multer.File[]) || [];
    if (!allFiles || allFiles.length === 0) {
      return res.status(400).json({ error: "No video clips received for stitching." });
    }

    // Separate clips and optional synchronized audio tracks
    const clips = allFiles.filter(f => f.fieldname === 'clips' || !f.fieldname.includes('audio'));
    const audios = allFiles.filter(f => f.fieldname === 'audios' || f.fieldname.includes('audio'));

    if (clips.length === 0) {
      return res.status(400).json({ error: "No video clips found in payload." });
    }

    // Sort clips deterministically based on originalname (e.g. scene-1.mp4, scene-2.mp4)
    clips.sort((a, b) => {
      const matchA = a.originalname.match(/scene-(\d+)/i);
      const matchB = b.originalname.match(/scene-(\d+)/i);
      if (matchA && matchB) {
        return parseInt(matchA[1], 10) - parseInt(matchB[1], 10);
      }
      return 0;
    });

    const sessionDir = path.join(os.tmpdir(), `master-stitch-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`);
    fs.mkdirSync(sessionDir, { recursive: true });

    // Parse per-scene narrator voice choices if provided
    let voiceoverConfig: Record<string, boolean> = {};
    if (req.body.voiceoverConfig) {
      try {
        const parsed = typeof req.body.voiceoverConfig === 'string'
          ? JSON.parse(req.body.voiceoverConfig)
          : req.body.voiceoverConfig;
        if (Array.isArray(parsed)) {
          parsed.forEach((val, idx) => {
            voiceoverConfig[idx.toString()] = Boolean(val);
            voiceoverConfig[`scene-${idx + 1}`] = Boolean(val);
            voiceoverConfig[(idx + 1).toString()] = Boolean(val);
          });
        } else if (typeof parsed === 'object' && parsed !== null) {
          voiceoverConfig = parsed;
        }
      } catch (e) {
        console.warn("[Stitch Engine] Could not parse voiceoverConfig:", e);
      }
    }

    // Parse per-scene durations if provided (supports trimmed durations down to 1s)
    let durationsConfig: number[] = [];
    if (req.body.durations) {
      try {
        const parsed = typeof req.body.durations === 'string'
          ? JSON.parse(req.body.durations)
          : req.body.durations;
        if (Array.isArray(parsed)) {
          durationsConfig = parsed.map(n => {
            const num = Number(n);
            return Number.isFinite(num) && num > 0 ? Math.max(1, Math.round(num * 100) / 100) : 30;
          });
        }
      } catch (e) {}
    }

    // Parse per-scene explicit end trim timestamps (seconds) so trailing dead space is cleanly cut
    let trimEndsConfig: Record<string, number> = {};
    if (req.body.trimEnds) {
      try {
        const parsed = typeof req.body.trimEnds === 'string'
          ? JSON.parse(req.body.trimEnds)
          : req.body.trimEnds;
        if (Array.isArray(parsed)) {
          parsed.forEach((val, idx) => {
            const num = Number(val);
            if (Number.isFinite(num) && num > 0) {
              const clamped = Math.max(1, Math.round(num * 100) / 100);
              trimEndsConfig[idx.toString()] = clamped;
              trimEndsConfig[`scene-${idx + 1}`] = clamped;
              trimEndsConfig[(idx + 1).toString()] = clamped;
            }
          });
        } else if (typeof parsed === 'object' && parsed !== null) {
          Object.entries(parsed).forEach(([k, v]) => {
            const num = Number(v);
            if (Number.isFinite(num) && num > 0) {
              trimEndsConfig[k] = Math.max(1, Math.round(num * 100) / 100);
            }
          });
        }
      } catch (e) {
        console.warn("[Stitch Engine] Could not parse trimEnds:", e);
      }
    }

    // Parse per-scene narrator start offsets (seconds delay before speech starts)
    let startOffsetsConfig: Record<string, number> = {};
    if (req.body.startOffsets) {
      try {
        const parsed = typeof req.body.startOffsets === 'string'
          ? JSON.parse(req.body.startOffsets)
          : req.body.startOffsets;
        if (Array.isArray(parsed)) {
          parsed.forEach((val, idx) => {
            const num = Math.max(0, Number(val) || 0);
            startOffsetsConfig[idx.toString()] = num;
            startOffsetsConfig[`scene-${idx + 1}`] = num;
            startOffsetsConfig[(idx + 1).toString()] = num;
          });
        } else if (typeof parsed === 'object' && parsed !== null) {
          startOffsetsConfig = parsed;
        }
      } catch (e) {
        console.warn("[Stitch Engine] Could not parse startOffsets:", e);
      }
    }

    try {
      console.log(`[Stitch Engine] Received ${clips.length} clips and ${audios.length} synchronized audios in ${sessionDir}. Voiceover config:`, voiceoverConfig, "Start offsets:", startOffsetsConfig, "Trim ends:", trimEndsConfig);
      const normalizedFiles: string[] = [];

      for (let i = 0; i < clips.length; i++) {
        const file = clips[i];
        const normPath = path.join(sessionDir, `norm_${i.toString().padStart(3, '0')}.mp4`);
        const mediaInfo = inspectMediaFile(file.path, file.mimetype, file.originalname);
        const typedInputPath = path.join(sessionDir, `input_${i}${mediaInfo.ext}`);

        // Provide typed file extension so FFmpeg demuxer recognizes input accurately
        try {
          fs.copyFileSync(file.path, typedInputPath);
        } catch (copyErr) {
          console.warn(`[Stitch Engine] Could not copy input to typed path for clip ${i}:`, copyErr);
        }
        const effectiveInput = fs.existsSync(typedInputPath) ? typedInputPath : file.path;

        // Check if there is an explicit audio track provided for this scene (e.g., scene-1.wav)
        const clipMatch = file.originalname.match(/scene-(\d+)/i);
        const sceneNumInt = clipMatch ? parseInt(clipMatch[1], 10) : (i + 1);
        const targetSceneNum = `${sceneNumInt}`;

        // Check user's choice: whether to use the narrator voice for this scene (default: true)
        let isVoiceoverEnabledForScene = true;
        if (voiceoverConfig[targetSceneNum] !== undefined) {
          isVoiceoverEnabledForScene = Boolean(voiceoverConfig[targetSceneNum]);
        } else if (voiceoverConfig[`scene-${targetSceneNum}`] !== undefined) {
          isVoiceoverEnabledForScene = Boolean(voiceoverConfig[`scene-${targetSceneNum}`]);
        } else if (voiceoverConfig[i.toString()] !== undefined) {
          isVoiceoverEnabledForScene = Boolean(voiceoverConfig[i.toString()]);
        }

        // Check user's choice: where narrator starts speaking per scene (default: 0s)
        let narrationOffsetSec = 0;
        if (startOffsetsConfig[targetSceneNum] !== undefined) {
          narrationOffsetSec = Math.max(0, Number(startOffsetsConfig[targetSceneNum]) || 0);
        } else if (startOffsetsConfig[`scene-${targetSceneNum}`] !== undefined) {
          narrationOffsetSec = Math.max(0, Number(startOffsetsConfig[`scene-${targetSceneNum}`]) || 0);
        } else if (startOffsetsConfig[i.toString()] !== undefined) {
          narrationOffsetSec = Math.max(0, Number(startOffsetsConfig[i.toString()]) || 0);
        }

        // Resolve exact scene end duration (honoring user end-trim to eliminate trailing dead space)
        let explicitTrimEnd: number | undefined = undefined;
        if (trimEndsConfig[targetSceneNum] !== undefined) {
          explicitTrimEnd = trimEndsConfig[targetSceneNum];
        } else if (trimEndsConfig[`scene-${targetSceneNum}`] !== undefined) {
          explicitTrimEnd = trimEndsConfig[`scene-${targetSceneNum}`];
        } else if (trimEndsConfig[i.toString()] !== undefined) {
          explicitTrimEnd = trimEndsConfig[i.toString()];
        }

        const sceneTargetDuration = explicitTrimEnd && explicitTrimEnd > 0
          ? Math.max(1, explicitTrimEnd)
          : (durationsConfig[i] && durationsConfig[i] > 0 ? Math.max(1, durationsConfig[i]) : 30);

        const delayMs = Math.round(narrationOffsetSec * 1000);
        const fadeOutStart = Math.max(0, Number((sceneTargetDuration - 0.06).toFixed(2)));
        const audioFilter = delayMs > 0
          ? `adelay=delays=${delayMs}:all=1,apad=whole_dur=${sceneTargetDuration},atrim=0:${sceneTargetDuration},afade=t=out:st=${fadeOutStart}:d=0.06`
          : `apad=whole_dur=${sceneTargetDuration},atrim=0:${sceneTargetDuration},afade=t=out:st=${fadeOutStart}:d=0.06`;

        const matchingAudio = audios.find(a => {
          const aMatch = a.originalname.match(/scene-(\d+)/i);
          return aMatch && aMatch[1] === targetSceneNum;
        }) || (audios[i] && !clipMatch ? audios[i] : null);

        let effectiveAudioPath: string | null = null;
        if (matchingAudio && isVoiceoverEnabledForScene) {
          const typedAudioPath = path.join(sessionDir, `audio_${i}.wav`);
          try {
            fs.copyFileSync(matchingAudio.path, typedAudioPath);
            if (fs.existsSync(typedAudioPath) && fs.statSync(typedAudioPath).size > 100) {
              effectiveAudioPath = typedAudioPath;
              console.log(`[Stitch Engine] Scene ${targetSceneNum}: User ENABLED narrator voiceover (starts at ${narrationOffsetSec}s / ${delayMs}ms). Muxing synchronized audio (${sceneTargetDuration}s).`);
            }
          } catch (aErr) {
            console.warn(`[Stitch Engine] Warning copying audio for scene ${i}:`, aErr);
          }
        } else if (!isVoiceoverEnabledForScene) {
          console.log(`[Stitch Engine] Scene ${targetSceneNum}: User opted NOT to use narrator voice. Outputting with clean silent audio (${sceneTargetDuration}s).`);
        }

        let normalizedSuccessfully = false;

        // Case A: Input is a static image or screenshot - convert to MP4 loop animation with matched audio or silence
        if (mediaInfo.isImage) {
          try {
            console.log(`[Stitch Engine] Clip ${i} detected as image (${mediaInfo.ext}), generating loop animation (${sceneTargetDuration}s)`);
            let imgCmd = '';
            if (effectiveAudioPath && isVoiceoverEnabledForScene) {
              imgCmd = `ffmpeg -y -loop 1 -i "${effectiveInput}" -i "${effectiveAudioPath}" -filter_complex "[0:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v];[1:a]${audioFilter}[a]" -map "[v]" -map "[a]" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -ar 44100 -ac 2 -b:a 192k -t ${sceneTargetDuration} "${normPath}"`;
            } else {
              imgCmd = `ffmpeg -y -loop 1 -t ${sceneTargetDuration} -i "${effectiveInput}" -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=44100 -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -b:a 192k -t ${sceneTargetDuration} -map 0:v:0 -map 1:a:0 "${normPath}"`;
            }
            await execAsync(imgCmd);
            normalizedSuccessfully = true;
          } catch (imgErr: any) {
            console.warn(`[Stitch Engine] Image loop conversion warning for clip ${i}:`, imgErr?.message || imgErr);
          }
        } else {
          // Case B: Video input
          let hasInternalAudio = false;
          let clipDuration = 8;
          try {
            const { stdout: durOut } = await execAsync(`ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${effectiveInput}"`);
            const parsedDur = parseFloat(durOut.trim());
            if (!isNaN(parsedDur) && parsedDur > 0) {
              clipDuration = parsedDur;
            }
          } catch {}

          if (!effectiveAudioPath && isVoiceoverEnabledForScene) {
            try {
              const { stdout } = await execAsync(`ffprobe -v error -select_streams a -show_entries stream=codec_name -of default=noprint_wrappers=1:nokey=1 "${effectiveInput}"`);
              if (stdout.trim().length > 0) {
                hasInternalAudio = true;
              }
            } catch (probeErr) {
              console.warn(`[Stitch Engine] ffprobe audio check warning for clip ${i}:`, probeErr);
            }
          }

          // Primary normalization attempt with error tolerance & exact trim/loop duration
          try {
            let normCmd = '';
            if (effectiveAudioPath && isVoiceoverEnabledForScene) {
              // Mux explicit matched narration voiceover with configured start delay, cut strictly at sceneTargetDuration
              normCmd = `ffmpeg -y -err_detect ignore_err -stream_loop -1 -i "${effectiveInput}" -i "${effectiveAudioPath}" -filter_complex "[0:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v];[1:a]${audioFilter}[a]" -map "[v]" -map "[a]" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -ar 44100 -ac 2 -b:a 192k -t ${sceneTargetDuration} "${normPath}"`;
            } else if (!isVoiceoverEnabledForScene) {
              // User explicitly chose NO narrator voice for this scene: replace any audio with silent audio track, cut at sceneTargetDuration
              normCmd = `ffmpeg -y -err_detect ignore_err -stream_loop -1 -i "${effectiveInput}" -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=44100 -t ${sceneTargetDuration} -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -b:a 192k -map 0:v:0 -map 1:a:0 "${normPath}"`;
            } else if (hasInternalAudio && clipDuration >= sceneTargetDuration) {
              // Trim both video and internal audio cleanly at sceneTargetDuration with micro fade-out
              normCmd = `ffmpeg -y -err_detect ignore_err -i "${effectiveInput}" -t ${sceneTargetDuration} -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30" -af "atrim=0:${sceneTargetDuration},afade=t=out:st=${fadeOutStart}:d=0.06" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -ar 44100 -ac 2 -b:a 192k "${normPath}"`;
            } else if (hasInternalAudio && clipDuration < sceneTargetDuration) {
              // Video has internal audio but is shorter than target: loop to target duration
              normCmd = `ffmpeg -y -err_detect ignore_err -stream_loop -1 -i "${effectiveInput}" -t ${sceneTargetDuration} -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30" -af "atrim=0:${sceneTargetDuration},afade=t=out:st=${fadeOutStart}:d=0.06" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -ar 44100 -ac 2 -b:a 192k "${normPath}"`;
            } else {
              // No audio, loop/trim video to exact sceneTargetDuration with silence track
              normCmd = `ffmpeg -y -err_detect ignore_err -stream_loop -1 -i "${effectiveInput}" -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=44100 -t ${sceneTargetDuration} -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -b:a 192k -map 0:v:0 -map 1:a:0 "${normPath}"`;
            }
            await execAsync(normCmd);
            normalizedSuccessfully = true;
          } catch (primaryErr: any) {
            console.warn(`[Stitch Engine] Primary normalization failed for clip ${i}, attempting secondary demux:`, primaryErr?.message || primaryErr);

            // Secondary fallback: Explicit Matroska/WebM demuxer with 30s minimum
            try {
              const fallbackCmd = `ffmpeg -y -err_detect ignore_err -stream_loop -1 -f matroska,webm -i "${effectiveInput}" -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=44100 -t ${sceneTargetDuration} -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30" -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -b:a 192k -map 0:v:0 -map 1:a:0 "${normPath}"`;
              await execAsync(fallbackCmd);
              normalizedSuccessfully = true;
            } catch (fallbackErr: any) {
              console.warn(`[Stitch Engine] Demux fallback also failed for clip ${i}:`, fallbackErr?.message || fallbackErr);
            }
          }
        }

        // Final safeguard: If normalization couldn't process this single clip, generate a 30-second graceful scene
        if (!normalizedSuccessfully || !fs.existsSync(normPath) || fs.statSync(normPath).size < 100) {
          console.warn(`[Stitch Engine] Generating graceful recovery scene for clip ${i} to guarantee complete master tour`);
          const recoveryCmd = `ffmpeg -y -f lavfi -i color=c=0x0b0f19:s=1280x720:r=30 -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=44100 -t ${sceneTargetDuration} -c:v libx264 -preset ultrafast -crf 22 -pix_fmt yuv420p -c:a aac -b:a 192k -shortest "${normPath}"`;
          await execAsync(recoveryCmd);
        }

        normalizedFiles.push(normPath);
      }

      // Create concat list file
      const listFilePath = path.join(sessionDir, "concat_list.txt");
      const listContent = normalizedFiles.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join("\n");
      fs.writeFileSync(listFilePath, listContent, "utf-8");

      // Concat all normalized files into master MP4
      const masterPath = path.join(sessionDir, "master.mp4");
      const concatCmd = `ffmpeg -y -f concat -safe 0 -i "${listFilePath}" -c copy -movflags +faststart "${masterPath}"`;
      await execAsync(concatCmd);

      if (!fs.existsSync(masterPath)) {
        throw new Error("Master video file was not generated by FFmpeg");
      }

      const stat = fs.statSync(masterPath);
      console.log(`[Stitch Engine] Master tour generated successfully! Size: ${stat.size} bytes (${clips.length} scenes stitched)`);

      const safeTitle = (req.body?.title ? String(req.body.title).replace(/[^a-zA-Z0-9_-]/g, '_') : 'Master_App_Tour');
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Content-Disposition", `attachment; filename="${safeTitle}.mp4"`);
      res.setHeader("Content-Length", stat.size);

      const stream = fs.createReadStream(masterPath);
      stream.pipe(res);
      stream.on("close", () => {
        try {
          fs.rmSync(sessionDir, { recursive: true, force: true });
          allFiles.forEach(f => {
            try { fs.unlinkSync(f.path); } catch (e) {}
          });
        } catch (cleanupErr) {
          console.warn("[Stitch Engine] Cleanup error:", cleanupErr);
        }
      });
    } catch (err: any) {
      console.error("[Stitch Engine] Error in /api/stitch-master-video:", err);
      try {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        allFiles.forEach(f => {
          try { fs.unlinkSync(f.path); } catch (e) {}
        });
      } catch (e) {}
      res.status(500).json({ error: `Master stitching failed: ${err.message}` });
    }
  });

  // 9. Fetch Authenticated YouTube Channel
  app.get("/api/youtube-channel", async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: "Missing Authorization header with Google OAuth Bearer token." });
    }

    try {
      const ytRes = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true", {
        headers: {
          Authorization: authHeader
        }
      });

      const data = await ytRes.json();
      if (!ytRes.ok) {
        return res.status(ytRes.status).json({
          error: data.error?.message || "Failed to fetch YouTube channel info."
        });
      }

      res.json(data);
    } catch (err: any) {
      console.error("Error in /api/youtube-channel:", err);
      res.status(500).json({ error: err.message || "Failed to contact YouTube Data API" });
    }
  });

  // 10. Real YouTube Video Upload (Resumable Upload Protocol with Chunking & Retry Engine)
  app.post("/api/youtube-upload", upload.single("video"), async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      if (req.file) {
        try { fs.unlinkSync(req.file.path); } catch (e) {}
      }
      return res.status(401).json({ error: "Missing Authorization header with Google OAuth Bearer token." });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: "No video file provided for YouTube upload." });
    }

    const cleanupTempFile = () => {
      try {
        if (fs.existsSync(file.path)) {
          fs.unlinkSync(file.path);
        }
      } catch (e) {}
    };

    try {
      const stats = fs.statSync(file.path);
      const totalSize = stats.size;

      if (totalSize === 0) {
        cleanupTempFile();
        return res.status(400).json({ error: "The provided video file is empty (0 bytes)." });
      }

      const title = String(req.body.title || "TourGenie 90s App Tour").slice(0, 100);
      const description = String(req.body.description || "Created with TourGenie App Tour Studio").slice(0, 5000);
      let tags: string[] = [];
      if (req.body.tags) {
        try {
          const parsedTags = JSON.parse(req.body.tags);
          if (Array.isArray(parsedTags)) {
            tags = parsedTags.map(t => String(t).trim()).filter(Boolean).slice(0, 30);
          }
        } catch (e) {
          if (typeof req.body.tags === 'string') {
            tags = req.body.tags.split(',').map((t: string) => t.trim()).filter(Boolean).slice(0, 30);
          }
        }
      }
      const privacyStatus = ['public', 'private', 'unlisted'].includes(req.body.privacyStatus) 
        ? req.body.privacyStatus 
        : 'unlisted';

      console.log(`[YouTube API] Initiating resumable upload session for "${title}" (${totalSize} bytes, privacy: ${privacyStatus})...`);

      // Step 1: Initiate Resumable Upload Session with retries for transient 500/502/503/504
      let initRes: Response | null = null;
      let uploadUrl: string | null = null;
      const maxInitAttempts = 3;

      for (let attempt = 1; attempt <= maxInitAttempts; attempt++) {
        try {
          initRes = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
            method: "POST",
            headers: {
              Authorization: authHeader,
              "Content-Type": "application/json; charset=UTF-8",
              "X-Upload-Content-Length": String(totalSize),
              "X-Upload-Content-Type": "video/mp4"
            },
            body: JSON.stringify({
              snippet: {
                title,
                description,
                tags,
                categoryId: "28" // Science & Technology
              },
              status: {
                privacyStatus,
                selfDeclaredMadeForKids: false
              }
            })
          });

          if (initRes.status === 401) {
            cleanupTempFile();
            return res.status(401).json({
              error: "Your Google session has expired. Please disconnect and reconnect your YouTube account."
            });
          }

          if ([500, 502, 503, 504].includes(initRes.status)) {
            console.warn(`[YouTube API] Session init received status ${initRes.status} (attempt ${attempt}/${maxInitAttempts}). Retrying in ${attempt * 1.5}s...`);
            if (attempt < maxInitAttempts) {
              await new Promise(resolve => setTimeout(resolve, attempt * 1500));
              continue;
            }
          }

          if (!initRes.ok) {
            const errData = await initRes.json().catch(() => ({}));
            cleanupTempFile();
            console.error("[YouTube API] Initiation failed:", errData);
            let userMsg = errData.error?.message || `YouTube upload initiation failed with status ${initRes.status}`;
            if (userMsg.includes("quotaExceeded")) {
              userMsg = "YouTube API daily upload quota exceeded. Please try again tomorrow or use a different Google account.";
            } else if (userMsg.includes("channelNotFound") || userMsg.includes("youtubeSignupRequired")) {
              userMsg = "No YouTube channel is associated with this Google Account. Please create a YouTube channel on youtube.com first.";
            }
            return res.status(initRes.status).json({ error: userMsg });
          }

          uploadUrl = initRes.headers.get("location");
          if (uploadUrl) break;
        } catch (fetchErr: any) {
          console.warn(`[YouTube API] Session init network error (${fetchErr.message}) on attempt ${attempt}/${maxInitAttempts}`);
          if (attempt < maxInitAttempts) {
            await new Promise(resolve => setTimeout(resolve, attempt * 1500));
          } else {
            throw fetchErr;
          }
        }
      }

      if (!uploadUrl) {
        cleanupTempFile();
        return res.status(502).json({ error: "YouTube upload gateway did not return a valid session URL. Please try again." });
      }

      console.log(`[YouTube API] Upload session obtained. Streaming video binary in resilient chunks...`);

      // Step 2: Transfer Video in Reliable 5MB Chunks (multiples of 256KB) with status query recovery
      const CHUNK_SIZE = 5 * 1024 * 1024; // 5MB chunks (20 * 256KB)
      const fd = fs.openSync(file.path, 'r');
      let offset = 0;
      let finalUploadData: any = null;

      try {
        while (offset < totalSize) {
          const chunkEnd = Math.min(offset + CHUNK_SIZE, totalSize);
          const currentChunkLength = chunkEnd - offset;
          const chunkBuffer = Buffer.alloc(currentChunkLength);
          fs.readSync(fd, chunkBuffer, 0, currentChunkLength, offset);

          const contentRange = `bytes ${offset}-${chunkEnd - 1}/${totalSize}`;
          console.log(`[YouTube API] Uploading chunk: ${contentRange} (${Math.round((chunkEnd / totalSize) * 100)}%)...`);

          let chunkSuccess = false;
          let chunkAttempts = 0;
          const maxChunkAttempts = 4;

          while (!chunkSuccess && chunkAttempts < maxChunkAttempts) {
            chunkAttempts++;
            try {
              const uploadRes = await fetch(uploadUrl, {
                method: "PUT",
                headers: {
                  "Content-Type": "video/mp4",
                  "Content-Length": String(currentChunkLength),
                  "Content-Range": contentRange
                },
                body: chunkBuffer
              });

              // Status 308: Resume Incomplete (Chunk received successfully, awaiting more chunks)
              if (uploadRes.status === 308) {
                const rangeHeader = uploadRes.headers.get("range");
                if (rangeHeader) {
                  const match = rangeHeader.match(/bytes=0-(\d+)/);
                  if (match) {
                    offset = parseInt(match[1], 10) + 1;
                  } else {
                    offset = chunkEnd;
                  }
                } else {
                  offset = chunkEnd;
                }
                chunkSuccess = true;
                break;
              }

              // Status 200 or 201: Upload Complete!
              if (uploadRes.status === 200 || uploadRes.status === 201) {
                finalUploadData = await uploadRes.json().catch(() => ({}));
                offset = totalSize;
                chunkSuccess = true;
                break;
              }

              // Status 500, 502, 503, 504: Retriable Google Gateway / Server error
              if ([500, 502, 503, 504].includes(uploadRes.status)) {
                console.warn(`[YouTube API] Chunk ${contentRange} received retriable status ${uploadRes.status} (attempt ${chunkAttempts}/${maxChunkAttempts}).`);
                await new Promise(r => setTimeout(r, chunkAttempts * 1500));

                // Query Google for actual received byte range
                try {
                  const checkRes = await fetch(uploadUrl, {
                    method: "PUT",
                    headers: {
                      "Content-Range": `bytes */${totalSize}`,
                      "Content-Length": "0"
                    }
                  });
                  if (checkRes.status === 308) {
                    const checkRange = checkRes.headers.get("range");
                    if (checkRange) {
                      const m = checkRange.match(/bytes=0-(\d+)/);
                      if (m) {
                        offset = parseInt(m[1], 10) + 1;
                        console.log(`[YouTube API] Resuming from server-acknowledged offset ${offset}...`);
                        chunkSuccess = true;
                        break;
                      }
                    }
                  } else if (checkRes.status === 200 || checkRes.status === 201) {
                    finalUploadData = await checkRes.json().catch(() => ({}));
                    offset = totalSize;
                    chunkSuccess = true;
                    break;
                  }
                } catch (checkErr) {
                  console.warn("[YouTube API] Status check query error:", checkErr);
                }
                continue;
              }

              // Non-retriable error
              const errBody = await uploadRes.json().catch(() => ({}));
              console.error("[YouTube API] Chunk upload failed with fatal status:", uploadRes.status, errBody);
              throw new Error(errBody.error?.message || `YouTube chunk upload failed with status ${uploadRes.status}`);
            } catch (networkErr: any) {
              console.warn(`[YouTube API] Network exception during chunk upload (${networkErr.message}) on attempt ${chunkAttempts}/${maxChunkAttempts}`);
              if (chunkAttempts >= maxChunkAttempts) {
                throw networkErr;
              }
              await new Promise(r => setTimeout(r, chunkAttempts * 1500));
            }
          }

          if (!chunkSuccess && offset < totalSize) {
            throw new Error("Failed to transmit video data after multiple retries due to intermittent YouTube gateway errors (502).");
          }
        }
      } finally {
        try { fs.closeSync(fd); } catch (e) {}
        cleanupTempFile();
      }

      if (!finalUploadData || !finalUploadData.id) {
        // Query status one final time if completed without response body
        try {
          const finalCheck = await fetch(uploadUrl, {
            method: "PUT",
            headers: {
              "Content-Range": `bytes */${totalSize}`,
              "Content-Length": "0"
            }
          });
          if (finalCheck.status === 200 || finalCheck.status === 201) {
            finalUploadData = await finalCheck.json().catch(() => ({}));
          }
        } catch (e) {}
      }

      if (!finalUploadData?.id) {
        throw new Error("Video upload completed but YouTube did not return the video registration ID.");
      }

      const videoId = finalUploadData.id;
      const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
      console.log(`[YouTube API] Video published successfully! ID: ${videoId} -> ${videoUrl}`);

      res.json({
        success: true,
        videoId,
        videoUrl,
        title: finalUploadData.snippet?.title || title,
        privacyStatus: finalUploadData.status?.privacyStatus || privacyStatus
      });
    } catch (err: any) {
      cleanupTempFile();
      console.error("[YouTube API] Publish failed:", err);
      res.status(500).json({ error: err.message || "Failed to upload video to YouTube" });
    }
  });

  // --- Vite Middleware for Development / Static serving for Production ---
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
