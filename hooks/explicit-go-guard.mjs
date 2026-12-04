#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DENY_REASON =
  "Blocked by explicit-go-guard: 当前会话处于【方案/讨论态】，尚未收到用户明确的开工指令（如「开工」「开始执行」「动手」）。严禁直接修改/生成正式文件或执行落盘写入命令。请先整合信息并输出定稿方案或待确认事项，等用户明确下达开工指令后再执行。";

const ASK_REASON =
  "explicit-go-guard: 当前会话处于【方案/讨论态】，尚未检测到明确开工口令。点击【允许】将执行本次写操作并自动解锁本会话执行态；点击【拒绝】则保持方案态并暂停落盘。";

const SUBAGENT_DENY_REASON =
  "Blocked by explicit-go-guard: 当前子代理所属主会话处于【方案/讨论态】，尚未收到用户明确的开工指令（如「开工」「开始执行」「动手」）。严禁修改/生成正式文件或执行落盘写入命令；请仅执行只读调研并将分析结果汇报给主控。";

const SUBAGENT_SENDER_RE = /\[Message\]\s+timestamp=[^\s]+\s+sender=([a-zA-Z0-9_-]+)/;
const MAX_ANCESTOR_DEPTH = 5;
const SUBAGENT_HEAD_BYTES = 32 * 1024;

const LOCK_RE =
  /(?:暂停(?:开工|执行|修改|改稿|动手)|先停一下|先别(?:开工|动手|执行|改|动文件|动代码|落盘)|别(?:开工|动手|改文件|动文件|改代码|动代码|直接改)|不要(?:开工|动手|改文件|动文件|改代码|动代码|直接改)|不想(?:现在)?(?:开工|动手|执行)|不打算(?:现在)?(?:开工|动手|执行)|暂不(?:开工|执行|动手)|先不(?:开工|执行|动手|动文件|动代码|改文件|改代码|落盘)|切回(?:方案|规划|讨论)|仅(?:讨论|方案|规划)|只(?:讨论|聊方案|看方案|做方案|做预处理)|先(?:将上述选择|把上述选择)?(?:整合|整理|汇总)?(?:形成|更新为|生成|成)[^\n，,。；;]{0,12}方案|先出方案|先定方案|仅更新方案|这个对话不开工|不在本对话开工)/i;

const MASK_NON_GO_RE =
  /(?:(?:不|别|勿|莫|未|尚未|还没|暂不|先不|先别|不要|不想|不打算|不准备|切勿|严禁|禁止|再|后再|之后再|确认后再|定稿后再|完后再|才|是否|要不要|能不能|什么时候|何时|计划|打算|准备|未必|等下再|稍后再|以后再|下个对话再|新对话再)[\s，,、现在就先]*?(?:开工|动手|开始执行|启动执行|落地执行|立即执行|直接执行|按方案执行|按此执行|开始改稿|开始修改|开始生成|开始处理|批准执行|确认开工|同意开工|可以开工|可以落地|直接落地|直接改|执行吧|改吧|跑吧|执行|改稿|修改|落地)|(?:开工|动手|执行|改稿|落地)前)/gi;

const QUESTION_GO_RE = /(?:开工|动手|执行|直接改)\s*(?:吗|呢)?\s*[？?]$/;

const POSITIVE_GO_RE =
  /(?:开工|开始执行|动手(?:吧)?|启动执行|落地执行|立即执行|按方案执行|按此执行|按定稿(?:执行|改|修改)|开始改稿|开始修改|开始生成|开始处理|批准执行|确认开工|同意开工|可以开工|可以落地|直接落地|直接改(?:吧)?|直接执行|开始落地|执行吧|改吧|跑吧|\bgo\s+ahead\b|\bproceed\b|\bstart\s+execution\b)/i;

const ASSISTANT_CONFIRM_RE =
  /(?:请(?:明确)?回复[^\n]{0,24}(?:开工|开始执行|动手)|(?:执行前|动手前|落地前|开工前)需(?:您)?确认|请确认以下|待您确认|请您确认|确认无误后再|还有(?:没有|哪些)?需要(?:补充|调整)|等您(?:确认|拍板|下达开工)|(?:^|\n)\s*[1-9][.、)）]\s*[^\n]{1,120}[？?])/i;

const INQUIRY_OR_PLANNING_RE =
  /[？?]|(?:开工|动手|执行|改稿|落地)前|(?:怎么样|好不好|值不值得|有没有(?:什么|必要)|能不能|是不是|怎么看|如何评价|核对一下|检查一下|帮我(?:看看|评估|分析|调研|审计|梳理|规划|核对|检查|出(?:个|一份)?方案|定(?:个|一下)?方案|聊聊|讨论)|先(?:看看|分析|评估|调研|梳理|核对|检查|聊|讨论|出方案|定方案)|评估一下|分析一下|调研一下|梳理一下|做个方案|出个方案|写个方案|仅参考|先不动手|不下载|不会下载|不安装)/i;

function isInquiryOrPlanningInput(text) {
  const raw = String(text || "").trim();
  if (!raw) return true;
  return INQUIRY_OR_PLANNING_RE.test(raw);
}

const DIRECT_WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
]);

function readStdin(timeoutMs = 1500) {
  return new Promise((resolve) => {
    let data = "";
    let settled = false;
    const onData = (chunk) => {
      data += chunk;
    };
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", done);
      process.stdin.off("error", done);
      try {
        process.stdin.pause();
        process.stdin.unref?.();
      } catch {}
      resolve(data);
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.on("end", done);
    process.stdin.on("error", done);
    process.stdin.resume();
  });
}

function getStateFilePath(conversationId) {
  const baseDir =
    process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()
      ? process.env.PLUGIN_DATA.trim()
      : path.join(os.tmpdir(), "agy-explicit-go-guard");
  const statesDir = path.join(baseDir, "states");
  const safeConvId = String(conversationId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    statesDir,
    stateFile: path.join(statesDir, `${safeConvId}.json`),
  };
}

function loadState(stateFile) {
  try {
    if (!fs.existsSync(stateFile)) {
      return {
        exists: false,
        data: {
          mode: "PLANNING",
          lastInputSig: "",
          parentConversationId: "",
          isHumanSession: false,
          pendingAskToolIds: [],
          strictLocked: false,
          fastLaneFiles: [],
          updatedAt: 0,
        },
      };
    }
    const raw = fs.readFileSync(stateFile, "utf8");
    const parsed = JSON.parse(raw);
    const mode = parsed?.mode === "EXECUTING" ? "EXECUTING" : "PLANNING";
    return {
      exists: true,
      data: {
        mode,
        lastInputSig: String(parsed?.lastInputSig || ""),
        parentConversationId: String(parsed?.parentConversationId || ""),
        isHumanSession: Boolean(parsed?.isHumanSession),
        pendingAskToolIds: Array.isArray(parsed?.pendingAskToolIds)
          ? parsed.pendingAskToolIds.map(String).slice(-20)
          : [],
        strictLocked: Boolean(parsed?.strictLocked),
        fastLaneFiles: Array.isArray(parsed?.fastLaneFiles)
          ? parsed.fastLaneFiles.map(String).slice(-5)
          : [],
        updatedAt: Number(parsed?.updatedAt || 0),
      },
    };
  } catch {
    return {
      exists: false,
      data: {
        mode: "PLANNING",
        lastInputSig: "",
        parentConversationId: "",
        isHumanSession: false,
        pendingAskToolIds: [],
        strictLocked: false,
        fastLaneFiles: [],
        updatedAt: 0,
      },
    };
  }
}

function saveState(statesDir, stateFile, stateObj) {
  try {
    fs.mkdirSync(statesDir, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(stateObj), "utf8");
  } catch {}
}

function extractAskCardAnswers(text) {
  const raw = String(text || "").trim();
  if (!raw.startsWith("【回答 · ")) {
    return { isAskCard: false, answerText: raw };
  }

  const lines = raw.split(/\r?\n/);
  const collectedLines = [];
  let inAnswer = false;

  for (const line of lines) {
    if (inAnswer) {
      const contMatch = /^ {5}(.*)$/.exec(line);
      if (contMatch) {
        const contBody = contMatch[1].trim();
        if (contBody) {
          collectedLines.push(contBody);
        }
        continue;
      }
    }

    const ansMatch = /^\s*→\s*(.*)$/.exec(line);
    if (ansMatch) {
      const body = ansMatch[1].trim();
      if (body === "（跳过）" || body === "（仅附带文件）") {
        inAnswer = false;
        continue;
      }
      inAnswer = true;
      if (body) {
        collectedLines.push(body);
      }
      continue;
    }

    inAnswer = false;
  }

  return {
    isAskCard: true,
    answerText: collectedLines.join("\n"),
  };
}

function classifyUserInput(text) {
  const { isAskCard, answerText } = extractAskCardAnswers(text);
  const normalized = String(answerText || "").trim();
  if (!normalized) {
    return { cls: "neutral", isAskCard };
  }

  const clauses = normalized
    .split(/(?<=[。！？!?；;\r\n]+)/)
    .map((c) => c.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  for (const clause of clauses) {
    if (LOCK_RE.test(clause)) {
      return { cls: "lock", isAskCard };
    }
  }

  for (const clause of clauses) {
    if (QUESTION_GO_RE.test(clause)) {
      continue;
    }
    const cleaned = clause.replace(MASK_NON_GO_RE, "");
    if (POSITIVE_GO_RE.test(cleaned)) {
      return { cls: "unlock", isAskCard };
    }
  }

  return { cls: "neutral", isAskCard };
}

function previousAssistantAskedConfirmation(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return false;
  try {
    if (!fs.existsSync(transcriptPath)) return false;
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size <= 0) return false;

    const maxBytes = 48 * 1024;
    const readSize = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - readSize;
    const fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.allocUnsafe(readSize);
    try {
      fs.readSync(fd, buf, 0, readSize, startOffset);
    } finally {
      fs.closeSync(fd);
    }

    const chunk = buf.toString("utf8");
    const lines = chunk.split(/\r?\n/);
    const startIdx = startOffset > 0 ? 1 : 0;

    for (let i = lines.length - 1; i >= startIdx; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.type === "PLANNER_RESPONSE") {
        const hasToolCalls = Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0;
        if (hasToolCalls) return false;
        const content = String(entry.content || "");
        return ASSISTANT_CONFIRM_RE.test(content);
      }
    }
    return false;
  } catch {
    return false;
  }
}

function computeInputSig(text) {
  const str = String(text || "");
  const hash = crypto.createHash("sha1").update(str, "utf8").digest("hex");
  return `${str.length}:${hash}`;
}

function inspectTranscriptForSubagent(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") {
    return { status: "unknown", parentConversationId: "" };
  }
  try {
    if (!fs.existsSync(transcriptPath)) {
      return { status: "unknown", parentConversationId: "" };
    }
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size <= 0) {
      return { status: "unknown", parentConversationId: "" };
    }

    const readSize = Math.min(stat.size, SUBAGENT_HEAD_BYTES);
    const fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.allocUnsafe(readSize);
    try {
      fs.readSync(fd, buf, 0, readSize, 0);
    } finally {
      fs.closeSync(fd);
    }

    const chunk = buf.toString("utf8");
    const lines = chunk.split(/\r?\n/);
    const limit = stat.size > SUBAGENT_HEAD_BYTES ? Math.max(0, lines.length - 1) : lines.length;

    let validCount = 0;
    let firstSenderId = "";
    for (let i = 0; i < limit && validCount < 30; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      validCount++;
      if (entry?.type === "USER_INPUT") {
        return { status: "human", parentConversationId: "" };
      }
      if (!firstSenderId && entry?.type === "SYSTEM_MESSAGE") {
        const match = SUBAGENT_SENDER_RE.exec(String(entry.content || ""));
        if (match) {
          firstSenderId = match[1];
        }
      }
    }

    if (firstSenderId) {
      return { status: "subagent", parentConversationId: firstSenderId };
    }
    return { status: "unknown", parentConversationId: "" };
  } catch {
    return { status: "unknown", parentConversationId: "" };
  }
}

function deriveSiblingTranscriptPath(currentTranscriptPath, currentConvId, targetConvId) {
  if (!currentTranscriptPath || !currentConvId || !targetConvId) return "";
  try {
    const parsed = path.parse(currentTranscriptPath);
    const rest = currentTranscriptPath.slice(parsed.root.length);
    const parts = rest.split(/[\\/]+/);
    const needle = process.platform === "win32" ? String(currentConvId).toLowerCase() : String(currentConvId);
    for (let i = parts.length - 1; i >= 0; i--) {
      const seg = process.platform === "win32" ? parts[i].toLowerCase() : parts[i];
      if (seg === needle) {
        parts[i] = String(targetConvId);
        return path.join(parsed.root, ...parts);
      }
    }
    return "";
  } catch {
    return "";
  }
}

function resolveAncestorMode(startParentId, currentConvId, currentTranscriptPath) {
  const visited = new Set();
  if (currentConvId) visited.add(String(currentConvId));

  let cursorId = String(startParentId || "");
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && cursorId; depth++) {
    if (visited.has(cursorId)) break;
    visited.add(cursorId);

    const { stateFile } = getStateFilePath(cursorId);
    const parentState = loadState(stateFile);

    if (parentState.exists && parentState.data.mode === "EXECUTING") {
      return "EXECUTING";
    }
    if (parentState.exists && parentState.data.isHumanSession) {
      return "PLANNING";
    }

    let nextParentId = parentState.exists ? parentState.data.parentConversationId : "";
    if (!nextParentId && currentTranscriptPath && currentConvId) {
      const siblingTranscript = deriveSiblingTranscriptPath(currentTranscriptPath, currentConvId, cursorId);
      if (siblingTranscript) {
        const info = inspectTranscriptForSubagent(siblingTranscript);
        if (info.status === "subagent" && info.parentConversationId) {
          nextParentId = info.parentConversationId;
        }
      }
    }

    if (!nextParentId) break;
    cursorId = nextParentId;
  }

  return "PLANNING";
}

function isRegisteredScheduledAutomationPrompt(text) {
  const needle = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!needle) return { matched: false, displayName: "" };
  try {
    const sidecarsRoot =
      process.env.AGY_SIDECARS_DIR && process.env.AGY_SIDECARS_DIR.trim()
        ? process.env.AGY_SIDECARS_DIR.trim()
        : path.join(os.homedir(), ".gemini", "config", "sidecars");
    if (!fs.existsSync(sidecarsRoot)) {
      return { matched: false, displayName: "" };
    }
    const entries = fs.readdirSync(sidecarsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const sidecarFile = path.join(sidecarsRoot, entry.name, "sidecar.json");
      try {
        if (!fs.existsSync(sidecarFile)) continue;
        const cfg = JSON.parse(fs.readFileSync(sidecarFile, "utf8"));
        if (cfg?.builtin !== "schedule" || !Array.isArray(cfg?.args)) continue;
        const sepIdx = cfg.args.indexOf("--");
        const promptArg =
          sepIdx >= 0
            ? cfg.args[sepIdx + 1]
            : cfg.args.length >= 2
              ? cfg.args[cfg.args.length - 1]
              : "";
        const scheduledPrompt = String(promptArg || "").replace(/\r\n/g, "\n").trim();
        if (scheduledPrompt && needle === scheduledPrompt) {
          return {
            matched: true,
            displayName: String(cfg.display_name || entry.name || ""),
          };
        }
      } catch {}
    }
  } catch {}
  return { matched: false, displayName: "" };
}

function evaluateState(payload) {
  const { statesDir, stateFile } = getStateFilePath(payload?.conversationId);
  const { exists, data: state } = loadState(stateFile);
  const lastUserInput = String(payload?.lastUserInput || "");
  const trimmedInput = lastUserInput.trim();
  const inputSig = computeInputSig(lastUserInput);

  if (trimmedInput.length > 0 || state.isHumanSession) {
    if (exists && inputSig === state.lastInputSig) {
      if (trimmedInput.length > 0 && !state.isHumanSession) {
        saveState(statesDir, stateFile, {
          ...state,
          parentConversationId: "",
          isHumanSession: true,
          updatedAt: Date.now(),
        });
      }
      return {
        mode: state.mode,
        transition: null,
        isSubagent: false,
        strictLocked: state.strictLocked,
        unlockSource: "",
        scheduledName: "",
      };
    }

    const prevMode = state.mode;
    let nextMode = prevMode;
    let nextStrictLocked = state.strictLocked;
    let unlockSource = "";
    let scheduledName = "";
    const { cls, isAskCard } = classifyUserInput(lastUserInput);

    if (cls === "lock") {
      nextMode = "PLANNING";
      nextStrictLocked = true;
    } else {
      const sched = isRegisteredScheduledAutomationPrompt(lastUserInput);
      if (sched.matched) {
        nextMode = "EXECUTING";
        nextStrictLocked = false;
        unlockSource = "schedule";
        scheduledName = sched.displayName;
      } else if (cls === "unlock") {
        nextMode = "EXECUTING";
        nextStrictLocked = false;
        unlockSource = "user";
      } else if (isAskCard || previousAssistantAskedConfirmation(payload?.transcriptPath)) {
        nextMode = "PLANNING";
        nextStrictLocked = true;
      }
    }

    const transition = nextMode !== prevMode ? nextMode : null;
    const nextPendingAskToolIds =
      cls === "lock" || cls === "unlock" || nextMode === "EXECUTING" ? [] : state.pendingAskToolIds;
    saveState(statesDir, stateFile, {
      mode: nextMode,
      lastInputSig: inputSig,
      parentConversationId: "",
      isHumanSession: true,
      pendingAskToolIds: nextPendingAskToolIds,
      strictLocked: nextStrictLocked,
      fastLaneFiles: [],
      updatedAt: Date.now(),
    });

    return {
      mode: nextMode,
      transition,
      isSubagent: false,
      strictLocked: nextStrictLocked,
      unlockSource,
      scheduledName,
    };
  }

  let parentId = state.parentConversationId;
  if (!parentId) {
    const info = inspectTranscriptForSubagent(payload?.transcriptPath);
    if (info.status === "human") {
      saveState(statesDir, stateFile, {
        mode: state.mode,
        lastInputSig: inputSig,
        parentConversationId: "",
        isHumanSession: true,
        pendingAskToolIds: state.pendingAskToolIds,
        strictLocked: state.strictLocked,
        fastLaneFiles: state.fastLaneFiles,
        updatedAt: Date.now(),
      });
      return {
        mode: state.mode,
        transition: null,
        isSubagent: false,
        strictLocked: state.strictLocked,
      };
    }
    if (info.status === "subagent" && info.parentConversationId) {
      parentId = info.parentConversationId;
      saveState(statesDir, stateFile, {
        mode: "PLANNING",
        lastInputSig: inputSig,
        parentConversationId: parentId,
        isHumanSession: false,
        pendingAskToolIds: [],
        strictLocked: true,
        fastLaneFiles: [],
        updatedAt: Date.now(),
      });
    }
  }

  if (parentId) {
    const inheritedMode = resolveAncestorMode(parentId, payload?.conversationId, payload?.transcriptPath);
    return { mode: inheritedMode, transition: null, isSubagent: true, strictLocked: true };
  }

  if (!exists) {
    saveState(statesDir, stateFile, {
      mode: state.mode,
      lastInputSig: inputSig,
      parentConversationId: "",
      isHumanSession: false,
      pendingAskToolIds: [],
      strictLocked: false,
      fastLaneFiles: [],
      updatedAt: Date.now(),
    });
  }
  return { mode: state.mode, transition: null, isSubagent: false, strictLocked: state.strictLocked };
}

function normalizeForPlatform(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isExemptArtifactMarkdown(filePath, artifactDirectoryPath, baseDir = "") {
  if (!filePath || !artifactDirectoryPath) return false;
  try {
    const resolvedTargetRaw =
      baseDir && !path.isAbsolute(filePath) ? path.resolve(baseDir, filePath) : path.resolve(filePath);
    const resolvedArtRaw = path.resolve(artifactDirectoryPath);

    const rel = path.relative(resolvedArtRaw, resolvedTargetRaw);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;

    const segments = rel.split(/[\\/]/).map((s) => s.toLowerCase());
    if (segments.includes("browser_sandbox")) return false;

    return normalizeForPlatform(resolvedTargetRaw).endsWith(".md");
  } catch {
    return false;
  }
}

function getArchifyScratchRoot() {
  const rawRoot =
    process.env.AGY_ARCHIFY_SCRATCH_ROOT && process.env.AGY_ARCHIFY_SCRATCH_ROOT.trim()
      ? process.env.AGY_ARCHIFY_SCRATCH_ROOT.trim()
      : path.join(os.homedir(), ".gemini", "antigravity", "scratch");
  return path.resolve(rawRoot);
}

function isExemptArchifyScratchFile(filePath, baseDir = "") {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    const resolvedRoot = getArchifyScratchRoot();
    const resolvedTargetRaw =
      baseDir && !path.isAbsolute(filePath) ? path.resolve(baseDir, filePath) : path.resolve(filePath);
    const rel = path.relative(resolvedRoot, resolvedTargetRaw);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;

    const segments = rel.split(/[\\/]/).filter(Boolean);
    if (segments.length < 2) return false;
    if (!/^archify-[a-z0-9._-]+$/i.test(segments[0])) return false;

    const lowerFile = segments[segments.length - 1].toLowerCase();
    return lowerFile.endsWith(".json") || lowerFile.endsWith(".md");
  } catch {
    return false;
  }
}

function isAllowlistedArchifyCommand(cmd) {
  const raw = String(cmd || "").trim();
  if (!raw || /[&|<>`\r\n]|\$\(/.test(raw)) return false;

  const clauses = raw
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (clauses.length === 0) return false;

  const resolvedRoot = getArchifyScratchRoot();
  let hasValidScratchCwd = false;

  for (let i = 0; i < clauses.length - 1; i++) {
    const clause = clauses[i];
    const slMatch = /^(?:Set-Location|sl)\s+(?:-Path\s+)?(?:"([^"]+)"|'([^']+)'|([^\s"']+))$/i.exec(clause);
    if (slMatch) {
      const targetDir = String(slMatch[1] ?? slMatch[2] ?? slMatch[3] ?? "").trim();
      if (!targetDir || targetDir.includes("..")) return false;
      const resolvedDir = path.resolve(targetDir);
      const rel = path.relative(resolvedRoot, resolvedDir);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
      const segments = rel.split(/[\\/]/).filter(Boolean);
      if (segments.length !== 1 || !/^archify-[a-z0-9._-]+$/i.test(segments[0])) return false;
      hasValidScratchCwd = true;
      continue;
    }

    if (/^\$env:ARCHIFY_UPDATE_(?:CHECK|NOTICE)_DISABLED\s*=\s*(?:'1'|"1"|1)$/i.test(clause)) {
      continue;
    }

    return false;
  }

  const lastClause = clauses[clauses.length - 1];
  const nodeMatch =
    /^(?:"[^"]*node(?:\.exe)?"|node(?:\.exe)?)\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))\s+(finalize|validate|guide|doctor)(?:\s+(.*))?$/i.exec(
      lastClause
    );
  if (!nodeMatch) return false;

  const scriptPath = String(nodeMatch[1] ?? nodeMatch[2] ?? nodeMatch[3] ?? "").trim();
  const subCmd = String(nodeMatch[4] || "").toLowerCase();
  const argsTail = String(nodeMatch[5] || "").trim();

  const expectedBin = normalizeForPlatform(
    process.env.AGY_ARCHIFY_BIN && process.env.AGY_ARCHIFY_BIN.trim()
      ? process.env.AGY_ARCHIFY_BIN.trim()
      : path.join(os.homedir(), ".gemini", "config", "skills", "archify", "bin", "archify.mjs")
  );
  if (!scriptPath || normalizeForPlatform(scriptPath) !== expectedBin) {
    return false;
  }

  if (argsTail) {
    if (argsTail.includes("..") || argsTail.includes(":") || argsTail.includes("\\")) return false;
    if (/(?:^|\s|["'])\//.test(argsTail)) return false;
    if (/(?:^|\s)--open(?:\s|=|$)/i.test(argsTail)) return false;
    if (!/^[\p{L}\p{N}._\-\/=\s"']+$/u.test(argsTail)) return false;
  }

  if (subCmd === "finalize") {
    if (!hasValidScratchCwd || !argsTail) return false;
  }

  return true;
}

function isAllowlistedReadOnlyCommand(cmd) {
  const raw = String(cmd || "").trim();
  if (!raw || /[;&|<>`\r\n]|\$\(/.test(raw)) return false;
  return /^(?:&\s*)?(?:"[^"]*node(?:\.exe)?"|node(?:\.exe)?)\s+["']?[^"'\r\n]*skills[\\/]+github-plugin-evaluator[\\/]+scripts[\\/]+audit_github_plugin\.mjs["']?(?:\s+[^\r\n;&|<>`]+)?$/i.test(
    raw
  );
}

function detectCommandMutationReason(cmd) {
  const raw = String(cmd || "");
  if (!raw.trim() || isAllowlistedReadOnlyCommand(raw) || isAllowlistedArchifyCommand(raw)) return null;

  // Strip harmless fd/null redirections before checking file output redirections.
  const stripped = raw.replace(/(?:[0-9]?>>?\s*(?:\$null|nul|\/dev\/null)\b|[0-9]?&\s*>\s*[0-9]|[0-9]?>&[0-9])/gi, " ");

  if (/(?<![0-9&])>>?\s*["']?[^$&\s>|]/.test(stripped)) {
    return "包含文件重定向写盘";
  }

  if (
    /\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|Export-Csv|Export-Clixml|Compress-Archive|Expand-Archive|sc|ac|ni|ri|mi|rni)\b/i.test(
      raw
    )
  ) {
    return "包含 PowerShell 文件写入/删改命令";
  }

  if (
    /(?:^|[;&|]\s*)(?:del|erase|move|copy|xcopy|robocopy|ren|rename|mkdir|md|rmdir|rd|touch|rm|mv|cp|tee|sed\s+-i|perl\s+-i|chmod|chown)\b/i.test(
      raw
    )
  ) {
    return "包含文件增删改/移动命令";
  }

  if (
    /\bgit\s+(?:add|commit|push|pull|merge|rebase|reset|checkout|switch|cherry-pick|revert|stash\s+(?:pop|apply|drop)|rm|mv|clean|tag\s+-d|branch\s+-[dDmM])\b/i.test(
      raw
    )
  ) {
    return "包含 Git 变更/提交操作";
  }

  if (/\b(?:pip\s+install|npm\s+install|pnpm\s+install|yarn\s+add|winget\s+install|choco\s+install)\b/i.test(raw)) {
    return "安装软件包/依赖";
  }

  if (/\bsafe_docx_to_pdf\.ps1\b/i.test(raw)) {
    return "执行 Word 转 PDF 脚本";
  }

  if (/\bffmpeg\b/i.test(raw)) {
    return "执行 ffmpeg 音视频处理";
  }

  if (
    /(?:\.save\s*\(|open\s*\([^)]*,\s*["'][wax+]|write_text\s*\(|write_bytes\s*\(|to_csv\s*\(|to_excel\s*\(|shutil\.(?:copy|move|rmtree)|os\.(?:remove|unlink|rename|replace|makedirs|mkdir)|Path\([^)]*\)\.(?:unlink|rename|replace|mkdir|write_)|writeFile(?:Sync)?\s*\(|appendFile(?:Sync)?\s*\(|rmSync\s*\(|unlink(?:Sync)?\s*\(|rename(?:Sync)?\s*\(|mkdir(?:Sync)?\s*\(|copyFile(?:Sync)?\s*\()/i.test(
      raw
    )
  ) {
    return "内联代码包含文件写入/删除操作";
  }

  if (
    /(?:\bpython(?:3)?(?:\.exe)?\s+(?!-c\b|-m\s+(?:json\.tool|pip\s+list)\b|-[vV]\b|--version\b)[^\r\n;&|]*\.py\b|\bpowershell(?:\.exe)?[^\r\n;&|]*-File\s+|\bnode(?:\.exe)?\s+(?!-e\b|-p\b|-v\b|--version\b|--check\b)[^\r\n;&|]*\.(?:m?js|cjs)\b)/i.test(
      raw
    )
  ) {
    return "调用本地外部脚本（无法自动保证只读）";
  }

  return null;
}

function detectCodeMutationReason(code, language) {
  const raw = String(code || "");
  if (!raw.trim()) return null;

  // For javascript / nodejs / python, skip shell ">" redirection checks so "=>" and "a > b" are never misclassified.
  if (
    /\b(?:writeFile|appendFile|createWriteStream|rmSync|rmdirSync|unlinkSync|renameSync|mkdirSync|copyFileSync|cpSync|truncateSync|chmodSync|chownSync|symlinkSync|linkSync|writeFileSync|appendFileSync|openSync)\s*\(/i.test(
      raw
    ) ||
    /(?:fs(?:\.promises)?|fsp|fsPromises)\s*\.\s*(?:rm|rmdir|unlink|rename|mkdir|copyFile|cp|truncate|chmod|chown|symlink|link|open)\s*\(/i.test(
      raw
    ) ||
    /(?:const|let|var)\s*\{[^}]*\b(?:rm|rmdir|unlink|rename|mkdir|copyFile|cp|writeFile|appendFile|open)\b[^}]*\}\s*=\s*(?:await\s+)?(?:require\s*\(\s*["'](?:node:)?fs|fs\b)/i.test(
      raw
    ) ||
    /\b(?:Bun|Deno)\s*\.\s*(?:write|writeTextFile|writeFile|mkdir|remove|rename)(?:Sync)?\s*\(/i.test(raw)
  ) {
    return "包含 JS/Node 文件写入或删除操作";
  }

  if (
    /\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?["'][^"']*[wax+]/i.test(raw) ||
    /(?:\.write_text\s*\(|\.write_bytes\s*\(|\.save\s*\(|\.to_csv\s*\(|\.to_excel\s*\()/i.test(raw) ||
    /\bshutil\s*\.\s*(?:copy|copy2|copyfile|copytree|move|rmtree|make_archive)\b/i.test(raw) ||
    /\bos\s*\.\s*(?:remove|unlink|rename|replace|makedirs|mkdir|rmdir|removedirs|chmod|chown|system|popen|exec\w*|spawn\w*)\b/i.test(
      raw
    ) ||
    /\bPath\s*\([^)]*\)\s*\.\s*(?:unlink|rename|replace|mkdir|rmdir|touch|write_text|write_bytes)\b/i.test(raw)
  ) {
    return "包含 Python 文件写入或删除操作";
  }

  if (
    /\bchild_process\b|\b(?:execFile|execSync|execFileSync|spawn|spawnSync)\s*\(|(?:cp|childProcess|child_process)\s*\.\s*exec\s*\(|\bsubprocess\s*\.\s*(?:run|Popen|call|check_call|check_output)\b/i.test(
      raw
    )
  ) {
    return "在沙箱内调用外部子进程命令";
  }

  if (/\b(?:safe_docx_to_pdf\.ps1|ffmpeg|pip\s+install|npm\s+install)\b/i.test(raw)) {
    return "调用转换或依赖安装命令";
  }

  return null;
}

function shortenText(text, maxLen = 110) {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen)}…`;
}

function shortenPath(p) {
  const trimmed = String(p || "").trim();
  if (!trimmed || trimmed.length <= 56) return trimmed;
  const base = path.basename(trimmed);
  const parent = path.basename(path.dirname(trimmed));
  return parent ? `…/${parent}/${base}` : `…/${base}`;
}

function buildAskReason(detail) {
  if (!detail) return ASK_REASON;
  return `explicit-go-guard（方案态拦截）：${detail}。点击【允许】将执行并自动解锁本会话；点击【拒绝】保持方案态。`;
}

function handlePreInvocation(payload) {
  const { transition, unlockSource, scheduledName } = evaluateState(payload);
  if (transition === "EXECUTING") {
    const banner =
      unlockSource === "schedule"
        ? `🤖 **[explicit-go-guard]** 检测到已注册定时自动化任务${scheduledName ? `（${scheduledName}）` : ""}，已自动豁免并解锁执行态（回复「暂停开工」可手动锁定）。`
        : "🟢 **[explicit-go-guard]** 已收到开工指令，本会话解锁执行态（回复「暂停开工」可重新锁定）。";
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown: banner,
            },
          },
        },
      ],
    };
  }
  if (transition === "PLANNING") {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown:
                "🔒 **[explicit-go-guard]** 本会话已切回方案锁定态（落盘写操作将弹窗确认，回复「开工」或允许放行可解锁）。",
            },
          },
        },
      ],
    };
  }
  return {};
}

function makeBlockDecision(payload, isSubagent, detail = "") {
  if (isSubagent) {
    return { decision: "deny", reason: SUBAGENT_DENY_REASON };
  }
  const toolId = String(payload?.toolCall?.id || "").trim();
  if (toolId) {
    const { statesDir, stateFile } = getStateFilePath(payload?.conversationId);
    const { data: state } = loadState(stateFile);
    const nextIds = state.pendingAskToolIds.filter((id) => id !== toolId);
    nextIds.push(toolId);
    saveState(statesDir, stateFile, {
      ...state,
      pendingAskToolIds: nextIds.slice(-20),
      updatedAt: Date.now(),
    });
  }
  return { decision: "force_ask", reason: detail ? buildAskReason(detail) : ASK_REASON };
}

function trySingleFileFastLane(payload, isSubagent, strictLocked, targetPath, baseDir = "") {
  if (isSubagent || strictLocked || !targetPath || isInquiryOrPlanningInput(payload?.lastUserInput)) {
    return { allowed: false, multiFileBlocked: false };
  }
  try {
    const resolved =
      baseDir && !path.isAbsolute(targetPath) ? path.resolve(baseDir, targetPath) : path.resolve(targetPath);
    const normTarget = normalizeForPlatform(resolved);
    const { statesDir, stateFile } = getStateFilePath(payload?.conversationId);
    const { data: state } = loadState(stateFile);
    const files = Array.isArray(state.fastLaneFiles) ? state.fastLaneFiles : [];

    if (files.length === 0) {
      saveState(statesDir, stateFile, {
        ...state,
        fastLaneFiles: [normTarget],
        updatedAt: Date.now(),
      });
      return { allowed: true, multiFileBlocked: false };
    }

    if (files.length === 1 && files[0] === normTarget) {
      return { allowed: true, multiFileBlocked: false };
    }

    return { allowed: false, multiFileBlocked: true };
  } catch {
    return { allowed: false, multiFileBlocked: false };
  }
}

function handlePreToolUse(payload) {
  const { mode, isSubagent, strictLocked } = evaluateState(payload);
  if (mode === "EXECUTING") {
    return { decision: "allow" };
  }

  const toolName = String(payload?.toolCall?.name || "").toLowerCase();
  const args = payload?.toolCall?.args || {};
  const artifactDir = String(payload?.artifactDirectoryPath || "");

  if (DIRECT_WRITE_TOOLS.has(toolName)) {
    const targetPath = String(args.Path || args.path || args.TargetFile || args.targetFile || "");
    if (
      isExemptArtifactMarkdown(targetPath, artifactDir, String(payload?.cwd || "")) ||
      isExemptArchifyScratchFile(targetPath, String(payload?.cwd || ""))
    ) {
      return { decision: "allow" };
    }
    const fl = trySingleFileFastLane(payload, isSubagent, strictLocked, targetPath, String(payload?.cwd || ""));
    if (fl.allowed) {
      return { decision: "allow" };
    }
    const verb = toolName === "write_file" || toolName === "write_to_file" ? "新建/覆写文件" : "编辑文件";
    const baseName = targetPath ? path.basename(targetPath) : "目标文件";
    const detail = fl.multiFileBlocked
      ? `准备【${verb}第 2 个正式文件】${baseName}（${shortenPath(targetPath)}；快车道仅限单文件轻修改）`
      : targetPath
        ? `准备【${verb}】${baseName}（${shortenPath(targetPath)}）`
        : `准备【${verb}】`;
    return makeBlockDecision(payload, isSubagent, detail);
  }

  if (toolName === "call_mcp_tool") {
    const mcpTool = String(args.ToolName || "").toLowerCase();
    const mcpArgs = args.Arguments || {};

    if (mcpTool === "apply_edits" || mcpTool.endsWith("apply_edits")) {
      if (mcpArgs.dryRun === true) {
        return { decision: "allow" };
      }
      const edits = mcpArgs.edits;
      const baseDir = String(mcpArgs.cwd || payload?.cwd || "");
      if (
        Array.isArray(edits) &&
        edits.length > 0 &&
        edits.every(
          (e) =>
            isExemptArtifactMarkdown(String(e?.path || ""), artifactDir, baseDir) ||
            isExemptArchifyScratchFile(String(e?.path || ""), baseDir)
        )
      ) {
        return { decision: "allow" };
      }
      let multiFileBlocked = false;
      if (Array.isArray(edits) && edits.length === 1) {
        const fl = trySingleFileFastLane(payload, isSubagent, strictLocked, String(edits[0]?.path || ""), baseDir);
        if (fl.allowed) {
          return { decision: "allow" };
        }
        multiFileBlocked = fl.multiFileBlocked;
      }
      const count = Array.isArray(edits) ? edits.length : 0;
      const names = Array.isArray(edits)
        ? edits
            .slice(0, 3)
            .map((e) => path.basename(String(e?.path || "")))
            .filter(Boolean)
        : [];
      const detail = multiFileBlocked
        ? `准备【修改第 2 个正式文件】${names[0] || "目标文件"}（快车道仅限单文件轻修改）`
        : count > 0
          ? `准备【批量修改 ${count} 个文件】${names.join("、")}${count > 3 ? " 等" : ""}`
          : "准备【批量修改文件】";
      return makeBlockDecision(payload, isSubagent, detail);
    }

    if (mcpTool === "ctx_execute") {
      if (mcpArgs.file && String(mcpArgs.file).trim()) {
        return makeBlockDecision(
          payload,
          isSubagent,
          `准备【沙箱执行脚本文件】${shortenPath(String(mcpArgs.file))}`
        );
      }
      const code = String(mcpArgs.code || "");
      const lang = String(mcpArgs.language || "").trim().toLowerCase();
      const reason =
        lang === "javascript" || lang === "nodejs" || lang === "python"
          ? detectCodeMutationReason(code, lang)
          : detectCommandMutationReason(code);
      if (reason) {
        return makeBlockDecision(
          payload,
          isSubagent,
          `准备【沙箱执行代码（${lang || "shell"}）】${shortenText(code, 80)}（原因：${reason}）`
        );
      }
      return { decision: "allow" };
    }

    return { decision: "allow" };
  }

  if (toolName === "run_command") {
    const cmd = String(args.CommandLine || "");
    const reason = detectCommandMutationReason(cmd);
    if (reason) {
      return makeBlockDecision(
        payload,
        isSubagent,
        `准备【执行终端命令】${shortenText(cmd, 110)}（原因：${reason}）`
      );
    }
    return { decision: "allow" };
  }

  return { decision: "allow" };
}

function handlePostToolUse(payload) {
  const errStr = String(payload?.error || "");
  if (errStr && /(?:denied|rejected|declined|canceled|cancelled|permission|blocked|aborted)/i.test(errStr)) {
    return {};
  }
  const toolId = String(payload?.toolCall?.id || "").trim();
  if (!toolId) {
    return {};
  }
  const { statesDir, stateFile } = getStateFilePath(payload?.conversationId);
  const { exists, data: state } = loadState(stateFile);
  if (exists && state.mode === "PLANNING" && !state.parentConversationId && state.pendingAskToolIds.includes(toolId)) {
    saveState(statesDir, stateFile, {
      ...state,
      mode: "EXECUTING",
      pendingAskToolIds: [],
      strictLocked: false,
      fastLaneFiles: [],
      isHumanSession: true,
      updatedAt: Date.now(),
    });
  }
  return {};
}

async function main() {
  const rawInput = await readStdin();
  if (!rawInput || !rawInput.trim()) {
    process.stdout.write("{}\n");
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  const eventName = String(payload?.hookEventName || "");
  if (eventName === "PreInvocation") {
    process.stdout.write(`${JSON.stringify(handlePreInvocation(payload))}\n`);
    return;
  }
  if (eventName === "PreToolUse") {
    process.stdout.write(`${JSON.stringify(handlePreToolUse(payload))}\n`);
    return;
  }
  if (eventName === "PostToolUse") {
    process.stdout.write(`${JSON.stringify(handlePostToolUse(payload))}\n`);
    return;
  }

  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
