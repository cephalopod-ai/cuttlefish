import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage as HttpRequest, ServerResponse } from "node:http";
import * as yaml from "js-yaml";
import { ENGINE_NAMES, getModelRegistry, isKnownEngine, invalidateModelRegistry, refreshAiderModels, refreshAntigravityModels, refreshCodexModels, refreshGrokModels, refreshHermesModels, refreshMuseModels, refreshOllamaModels, refreshPiModels } from "../../../shared/models.js";
import { collectEngineLimits } from "../../../shared/engine-limits.js";
import { CONFIG_PATH, CUTTLEFISH_HOME, LOGS_DIR, TMP_DIR } from "../../../shared/paths.js";
import { saveConfigAtomic, validateConfigShape } from "../../../shared/config.js";
import { logger } from "../../../shared/logger.js";
import { redactText } from "../../../shared/redact.js";
import { downloadModel, getSttStatus, resolveLanguages, transcribe as sttTranscribe, WHISPER_LANGUAGES } from "../../../stt/stt.js";
import { onboardingNeeded, applyEngineChoice } from "../../onboarding-policy.js";
import { readJsonBody, readBodyRaw, BodyTooLargeError } from "../../http-helpers.js";
import { safeWriteFile } from "../../../shared/safe-write.js";
import type { ApiContext } from "../context.js";
import { badRequest, json, serverError } from "../responses.js";
import { sanitizeConfigForApi } from "../../config-sanitize.js";
import { updateConfigFromApi } from "../../config-update-service.js";
import { CONFIG_REVISION_HEADER, checkConfigRevision, currentConfigRevision } from "../../config-revision.js";
import { ttsStatus, validateTtsText, streamTtsSentences } from "../../../talk/tts-stream.js";

export async function handleSystemRoutes(
  method: string,
  pathname: string,
  req: HttpRequest,
  url: URL,
  res: ServerResponse,
  context: ApiContext,
): Promise<boolean> {
  if (method === "GET" && pathname === "/api/engines") {
    const config = context.getConfig();
    json(res, { default: config.engines.default, engines: getModelRegistry(config) });
    return true;
  }

  if (method === "POST" && pathname === "/api/engines/refresh") {
    const config = context.getConfig();
    await refreshCodexModels(config);
    await refreshAntigravityModels(config);
    await refreshPiModels(config);
    await refreshGrokModels(config);
    await refreshHermesModels(config);
    await refreshMuseModels(config);
    await refreshOllamaModels(config);
    await refreshAiderModels(config);
    context.emit("engines:updated", {});
    json(res, { default: config.engines.default, engines: getModelRegistry(config) });
    return true;
  }

  if (method === "GET" && pathname === "/api/engine-limits") {
    const engine = url.searchParams.get("engine") || undefined;
    json(res, await collectEngineLimits(context.getConfig(), { engine }));
    return true;
  }

  if (method === "POST" && pathname === "/api/engine-limits/refresh") {
    const engine = url.searchParams.get("engine") || undefined;
    json(res, await collectEngineLimits(context.getConfig(), { engine, refresh: true }));
    return true;
  }

  if (method === "GET" && pathname === "/api/config") {
    // Stamp the revision the caller is about to edit against (UPS-A7).
    res.setHeader(CONFIG_REVISION_HEADER, currentConfigRevision());
    json(res, sanitizeConfigForApi(context.getConfig()));
    return true;
  }

  if (method === "PUT" && pathname === "/api/config") {
    const parsed = await readJsonBody(req, res);
    if (!parsed.ok) return true;
    const body = parsed.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      badRequest(res, "Config must be a JSON object");
      return true;
    }
    // UPS-A7: refuse a save built on a view older than the file, BEFORE the
    // merge and before the write, so an edit made at a terminal survives a
    // Settings page that has been open since before it. A request that sends no
    // revision is unchanged — that is the opt-out for a partial write into a
    // document the caller never read.
    // The guard narrows the conflict window from "however long the page has been
    // open" to the few syscalls between this check and the write below; it is
    // optimistic concurrency, not a lock, and does not claim to be one.
    const revision = checkConfigRevision(req.headers);
    if (revision.conflict) {
      res.setHeader(CONFIG_REVISION_HEADER, revision.current);
      json(res, {
        error: "config.yaml changed since this page loaded it; reload before saving.",
        code: "CONFIG_CONFLICT",
        revision: revision.current,
      }, 409);
      return true;
    }
    const updated = updateConfigFromApi(body);
    if (!updated.ok) {
      if (updated.status === 400) badRequest(res, updated.error);
      else json(res, { error: updated.error, code: updated.code }, updated.status);
      return true;
    }
    context.reloadConfig?.();
    invalidateModelRegistry();
    logger.info("Config updated via API");
    // Hand back the revision this write produced, so the page that just saved
    // is not stale against its own change.
    const next = currentConfigRevision();
    res.setHeader(CONFIG_REVISION_HEADER, next);
    json(res, { status: "ok", revision: next });
    return true;
  }

  if (method === "GET" && pathname === "/api/logs") {
    const logFile = path.join(LOGS_DIR, "gateway.log");
    if (!fs.existsSync(logFile)) {
      json(res, { lines: [] });
      return true;
    }
    const n = parseInt(url.searchParams.get("n") || "100", 10);
    const maxBytes = 64 * 1024;
    const stat = fs.statSync(logFile);
    const readSize = Math.min(stat.size, maxBytes);
    const fd = fs.openSync(logFile, "r");
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      const allLines = redactText(buf.toString("utf-8")).split("\n").filter(Boolean);
      json(res, { lines: allLines.slice(-n) });
      return true;
    } finally {
      fs.closeSync(fd);
    }
  }

  if (method === "GET" && pathname === "/api/onboarding") {
    const sessions = (await import("../../../sessions/registry.js")).listSessions();
    const hasEmployees = fs.existsSync(path.join(CUTTLEFISH_HOME, "org")) &&
      fs.readdirSync(path.join(CUTTLEFISH_HOME, "org"), { recursive: true }).some(
        (entry) => String(entry).endsWith(".yaml") && !String(entry).endsWith("department.yaml"),
      );
    const config = context.getConfig();
    const onboarded = config.portal?.onboarded === true;
    const setupComplete = config.portal?.setupComplete === true || onboarded;
    json(res, {
      needed: onboardingNeeded(onboarded),
      onboarded,
      setupComplete,
      conversationNeeded: !setupComplete,
      sessionsCount: sessions.length,
      hasEmployees,
      portalName: config.portal?.portalName ?? null,
      operatorName: config.portal?.operatorName ?? null,
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/onboarding") {
    const parsed = await readJsonBody(req, res);
    if (!parsed.ok) return true;
    const body = parsed.body as Record<string, unknown>;
    const portalName = typeof body.portalName === "string" ? body.portalName : undefined;
    const operatorName = typeof body.operatorName === "string" ? body.operatorName : undefined;
    const language = typeof body.language === "string" ? body.language : undefined;
    const engine = typeof body.engine === "string" ? body.engine : undefined;
    const model = typeof body.model === "string" ? body.model : undefined;
    const effortLevel = typeof body.effortLevel === "string" ? body.effortLevel : undefined;

    // DFI-005: PUT /api/config and POST /api/talk/engine both validate the
    // engine before persisting it; this route didn't, so an unknown engine
    // from the onboarding wizard could be written straight into
    // engines.default with no sibling engine config, unlike every other
    // config-writing path.
    if (engine !== undefined && !isKnownEngine(engine)) {
      badRequest(res, `Unknown engine "${engine}" (expected one of: ${ENGINE_NAMES.join(", ")})`);
      return true;
    }

    const config = context.getConfig();
    const updated = {
      ...applyEngineChoice(config, { engine, model, effortLevel }),
      portal: {
        ...config.portal,
        onboarded: true,
        setupComplete: true,
        ...(portalName !== undefined && { portalName: portalName || undefined }),
        ...(operatorName !== undefined && { operatorName: operatorName || undefined }),
        ...(language !== undefined && { language: language || undefined }),
      },
    };
    const configProblems = validateConfigShape(updated);
    if (configProblems.length > 0) {
      badRequest(res, `Invalid config:\n- ${configProblems.join("\n- ")}`);
      return true;
    }

    saveConfigAtomic(updated, { lineWidth: -1 });
    context.reloadConfig?.();
    logger.info(`Onboarding: portal name="${portalName}", operator="${operatorName}", language="${language}"`);

    const effectiveName = String(portalName || "Cuttlefish");
    const languageSection = language && language !== "English"
      ? `\n\n## Language\nAlways respond in ${language}. All communication with the user must be in ${language}.`
      : "";

    const personalizeManual = (filePath: string) => {
      let md = fs.readFileSync(filePath, "utf-8");
      // A function, because "$&" and "$1" in a replacement string are patterns.
      md = md.replace(/^You are \*\*[^*]+\*\*/m, () => `You are **${effectiveName}**`);
      md = md.replace(/\n\n## Language\nAlways respond in .+\. All communication with the user must be in .+\./m, "");
      if (languageSection) md = md.trimEnd() + languageSection + "\n";
      safeWriteFile(filePath, md);
    };

    const claudeMdPath = path.join(CUTTLEFISH_HOME, "CLAUDE.md");
    if (fs.existsSync(claudeMdPath)) personalizeManual(claudeMdPath);
    const agentsMdPath = path.join(CUTTLEFISH_HOME, "AGENTS.md");
    if (fs.existsSync(agentsMdPath) && !fs.lstatSync(agentsMdPath).isSymbolicLink()) {
      personalizeManual(agentsMdPath);
    }

    context.emit("config:updated", { portal: updated.portal });
    json(res, { status: "ok", portal: updated.portal });
    return true;
  }

  if (method === "GET" && pathname === "/api/stt/status") {
    const config = context.getConfig();
    const languages = resolveLanguages(config.stt);
    json(res, getSttStatus(config.stt?.model, languages));
    return true;
  }

  if (method === "POST" && pathname === "/api/stt/download") {
    const config = context.getConfig();
    const model = config.stt?.model || "small";

    downloadModel(model, (progress) => {
      context.emit("stt:download:progress", { progress });
    }).then(() => {
      try {
        const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
        const cfg = yaml.load(raw) as Record<string, unknown>;
        if (!cfg.stt || typeof cfg.stt !== "object") cfg.stt = {};
        const sttCfg = cfg.stt as Record<string, unknown>;
        sttCfg.enabled = true;
        sttCfg.model = model;
        if (!sttCfg.languages) sttCfg.languages = ["en"];
        saveConfigAtomic(cfg, { lineWidth: -1 });
      } catch (err) {
        logger.error(`Failed to update config after STT download: ${err}`);
      }
      context.emit("stt:download:complete", { model });
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`STT download failed: ${msg}`);
      context.emit("stt:download:error", { error: msg });
    });

    json(res, { status: "downloading", model });
    return true;
  }

  if (method === "POST" && pathname === "/api/stt/transcribe") {
    const config = context.getConfig();
    const model = config.stt?.model || "small";
    const languages = resolveLanguages(config.stt);
    const requestedLang = url.searchParams.get("language");
    const language = requestedLang && languages.includes(requestedLang) ? requestedLang : languages[0];

    // Cap the raw audio while streaming so an oversized upload is rejected before
    // the whole buffer is held in memory, not after (AR-07).
    const STT_MAX_AUDIO_BYTES = 100 * 1024 * 1024;
    let audioBuffer: Buffer;
    try {
      audioBuffer = await readBodyRaw(req, { maxBytes: STT_MAX_AUDIO_BYTES });
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        badRequest(res, "Audio too large (100MB max)");
        return true;
      }
      throw err;
    }
    if (audioBuffer.length === 0) {
      badRequest(res, "No audio data");
      return true;
    }

    const contentType = req.headers["content-type"] || "audio/webm";
    const ext = contentType.includes("wav") ? ".wav"
      : contentType.includes("mp4") || contentType.includes("m4a") ? ".m4a"
      : contentType.includes("ogg") ? ".ogg"
      : ".webm";

    const tmpFile = path.join(TMP_DIR, `stt-${crypto.randomUUID()}${ext}`);
    fs.mkdirSync(TMP_DIR, { recursive: true });
    fs.writeFileSync(tmpFile, audioBuffer);

    try {
      json(res, { text: await sttTranscribe(tmpFile, model, language) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`STT transcription failed: ${msg}`);
      serverError(res, `Transcription failed: ${msg}`);
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
    return true;
  }

  if (method === "PUT" && pathname === "/api/stt/config") {
    const parsed = await readJsonBody(req, res);
    if (!parsed.ok) return true;
    const body = parsed.body as { languages?: unknown[] };
    const langs = body.languages;
    if (!Array.isArray(langs) || langs.length === 0) {
      badRequest(res, "languages must be a non-empty array");
      return true;
    }
    const invalid = langs.filter((lang) => typeof lang !== "string" || !WHISPER_LANGUAGES[lang]);
    if (invalid.length > 0) {
      badRequest(res, `Invalid language codes: ${invalid.join(", ")}`);
      return true;
    }
    try {
      const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
      const cfg = yaml.load(raw) as Record<string, unknown>;
      if (!cfg.stt || typeof cfg.stt !== "object") cfg.stt = {};
      const sttCfg = cfg.stt as Record<string, unknown>;
      sttCfg.languages = langs;
      delete sttCfg.language;
      saveConfigAtomic(cfg, { lineWidth: -1 });
      json(res, { status: "ok", languages: langs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      serverError(res, `Failed to update STT config: ${msg}`);
    }
    return true;
  }

  if (method === "GET" && pathname === "/api/tts") {
    const { available, voice } = ttsStatus(context.getConfig().talk?.kokoro);
    json(res, { available, voice });
    return true;
  }

  if (method === "POST" && pathname === "/api/tts") {
    const kokoroOpts = context.getConfig().talk?.kokoro;
    if (!ttsStatus(kokoroOpts).available) {
      json(res, { available: false }, 503);
      return true;
    }
    const parsed = await readJsonBody(req, res);
    if (!parsed.ok) return true;
    const valid = validateTtsText((parsed.body as { text?: unknown } | null)?.text);
    if (!valid.ok) {
      badRequest(res, valid.error);
      return true;
    }

    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    let cancelled = false;
    req.on("close", () => {
      cancelled = true;
    });
    try {
      await streamTtsSentences(
        valid.text,
        kokoroOpts,
        (wav) => {
          const header = Buffer.allocUnsafe(4);
          header.writeUInt32BE(wav.length, 0);
          res.write(header);
          res.write(wav);
        },
        () => cancelled || res.writableEnded,
      );
    } catch (err) {
      logger.warn(`TTS stream failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.writableEnded) res.end();
    return true;
  }

  return false;
}
