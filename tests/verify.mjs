import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(__dirname, "..", "hooks", "explicit-go-guard.mjs");
const AUDIT_SCRIPT_PATH = path.join(
  os.homedir(),
  ".gemini",
  "config",
  "skills",
  "github-plugin-evaluator",
  "scripts",
  "audit_github_plugin.mjs"
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "explicit-go-guard-test-"));
const pluginDataDir = path.join(tempRoot, "plugin_data");
const sidecarsDir = path.join(tempRoot, "sidecars");
const transcriptsDir = path.join(tempRoot, "transcripts");
fs.mkdirSync(pluginDataDir, { recursive: true });
fs.mkdirSync(sidecarsDir, { recursive: true });
fs.mkdirSync(transcriptsDir, { recursive: true });

function runHook(payload) {
  const res = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      ...process.env,
      PLUGIN_DATA: pluginDataDir,
      AGY_SIDECARS_DIR: sidecarsDir,
    },
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  const out = res.stdout.trim();
  assert.ok(out, "hook stdout should not be empty");
  return JSON.parse(out);
}

function getBanner(res) {
  return res?.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
}

function preInvocation(conversationId, lastUserInput, transcriptPath = "") {
  return runHook({
    hookEventName: "PreInvocation",
    conversationId,
    lastUserInput,
    transcriptPath,
  });
}

function preToolEdit(conversationId, lastUserInput, targetPath, toolId = "tc-edit-1", transcriptPath = "") {
  return runHook({
    hookEventName: "PreToolUse",
    conversationId,
    lastUserInput,
    transcriptPath,
    cwd: "D:\\demo",
    toolCall: {
      id: toolId,
      name: "edit_file",
      args: { Path: targetPath, Target: "a", Replacement: "b" },
    },
  });
}

function preToolRunCmd(conversationId, lastUserInput, commandLine, toolId = "tc-cmd-1") {
  return runHook({
    hookEventName: "PreToolUse",
    conversationId,
    lastUserInput,
    cwd: "D:\\demo",
    toolCall: {
      id: toolId,
      name: "run_command",
      args: { CommandLine: commandLine },
    },
  });
}

function postTool(conversationId, toolId, error = "") {
  return runHook({
    hookEventName: "PostToolUse",
    conversationId,
    toolCall: { id: toolId, name: "edit_file" },
    error,
  });
}

const results = [];

try {
  // 1. 标题含“开工前” + 选 B（含/不含“暂不开工”）
  {
    const conv1a = "case1-plan-with-suffix";
    const cardB1 = [
      "【回答 · 确认路径 A 开工前的 4 项参数】",
      "1. 试卷库根目录路径及去水印后的副本保存方式？",
      "   → （仅附带文件）",
      "   📎 附带文件：",
      "   - D:\\temp\\demo",
      "2. 确认上述选择后的下一步动作？",
      "   → 先将上述选择形成方案供审定（暂不开工）",
    ].join("\n");
    const pi1 = preInvocation(conv1a, cardB1);
    assert.ok(!getBanner(pi1).includes("🟢"), "Case 1a: PreInvocation must not output green banner");
    assert.deepEqual(pi1, {}, "Case 1a: PreInvocation in PLANNING->PLANNING should return {}");
    const pt1 = preToolEdit(conv1a, cardB1, "D:\\demo\\a.txt");
    assert.equal(pt1.decision, "force_ask", "Case 1a: edit_file must return force_ask");

    const conv1b = "case1-exec-to-plan-short";
    const goPi = preInvocation(conv1b, "开工");
    assert.ok(getBanner(goPi).includes("🟢"), "Case 1b setup: should unlock first");
    const cardB2 = [
      "【回答 · 确认路径 A 开工前的 4 项参数】",
      "1. 输出目录？",
      "   → D:\\out",
      "2. 下一步节奏？",
      "   → 先将上述选择形成方案",
    ].join("\n");
    const pi2 = preInvocation(conv1b, cardB2);
    assert.ok(getBanner(pi2).includes("🔒"), "Case 1b: EXECUTING -> PLANNING must output lock banner");
    const pt2 = preToolEdit(conv1b, cardB2, "D:\\demo\\a.txt");
    assert.equal(pt2.decision, "force_ask", "Case 1b: edit_file after switching back must return force_ask");
    results.push("用例 1（标题含“开工前”+选 B 含/不含“暂不开工”）：PASS");
  }

  // 2. 标题含“开工前” + 选 A（直接开工）
  {
    const conv2 = "case2-card-unlock";
    const cardA = [
      "【回答 · 确认路径 A 开工前的 4 项参数】",
      "1. 根目录？",
      "   → D:\\temp\\demo",
      "2. 下一步节奏？",
      "   → 确认后直接开工（按以上选择立刻执行）",
    ].join("\n");
    const pi = preInvocation(conv2, cardA);
    assert.ok(getBanner(pi).includes("🟢"), "Case 2: PreInvocation must output green banner");
    assert.equal(pi.injectSteps[0].systemMessage.systemMessage, "", "Case 2: systemMessage must be empty string");
    const ptEdit = preToolEdit(conv2, cardA, "D:\\demo\\a.txt");
    assert.equal(ptEdit.decision, "allow", "Case 2: edit_file must be allowed");
    const ptCmd = preToolRunCmd(conv2, cardA, "Set-Content -Path D:\\demo\\out.txt -Value hi");
    assert.equal(ptCmd.decision, "allow", "Case 2: write run_command must be allowed");
    results.push("用例 2（标题含“开工前”+选 A 直接开工）：PASS");
  }

  // 3. 满 5 题无末题 / 跳过末题的卡片回执
  {
    const conv3a = "case3-full-5-neutral";
    const card5 = [
      "【回答 · 确认 5 项业务参数】",
      "1. 参数一？",
      "   → 选项一",
      "2. 参数二？",
      "   → 选项二",
      "3. 参数三？",
      "   → 选项三",
      "4. 参数四？",
      "   → 选项四",
      "5. 参数五？",
      "   → 选项五",
    ].join("\n");
    const pi3a = preInvocation(conv3a, card5);
    assert.ok(!getBanner(pi3a).includes("🟢"), "Case 3a: must not unlock");
    const pt3a = preToolEdit(conv3a, card5, "D:\\demo\\single.txt");
    assert.equal(pt3a.decision, "force_ask", "Case 3a: must block single-file fast lane via strictLocked");

    const conv3b = "case3-skipped-last";
    const cardSkipped = [
      "【回答 · 确认开工前的参数】",
      "1. 参数一？",
      "   → 选项一",
      "2. 下一步节奏？",
      "   → （跳过）",
    ].join("\n");
    const pi3b = preInvocation(conv3b, cardSkipped);
    assert.ok(!getBanner(pi3b).includes("🟢"), "Case 3b: skipped last question must not unlock");
    const pt3b = preToolEdit(conv3b, cardSkipped, "D:\\demo\\single.txt");
    assert.equal(pt3b.decision, "force_ask", "Case 3b: skipped last question must strictly block fast lane");
    results.push("用例 3（满 5 题无末题 / 跳过末题强制严锁）：PASS");
  }

  // 4. 卡片末题“其他”自定义文本 & 多行缩进续行 & 附件路径防误判
  {
    const conv4a = "case4-custom-lock";
    const cardCustomLock = [
      "【回答 · 确认配置】",
      "1. 下一步节奏？",
      "   → 其他：先整理成 md 方案，先不动代码",
    ].join("\n");
    const pi4a = preInvocation(conv4a, cardCustomLock);
    assert.ok(!getBanner(pi4a).includes("🟢"), "Case 4a: custom lock text must not unlock");
    assert.equal(preToolEdit(conv4a, cardCustomLock, "D:\\demo\\a.txt").decision, "force_ask");

    const conv4b = "case4-custom-unlock";
    const cardCustomUnlock = [
      "【回答 · 确认配置】",
      "1. 下一步节奏？",
      "   → 其他：按以上参数直接开工",
    ].join("\n");
    const pi4b = preInvocation(conv4b, cardCustomUnlock);
    assert.ok(getBanner(pi4b).includes("🟢"), "Case 4b: custom unlock text must output green banner");
    assert.equal(preToolEdit(conv4b, cardCustomUnlock, "D:\\demo\\a.txt").decision, "allow");

    const conv4c = "case4-multiline-and-attachment";
    const cardAttachment = [
      "【回答 · 确认路径】",
      "1. 选择目录？",
      "   → （仅附带文件）",
      "   📎 附带文件：",
      "   - D:\\temp\\开工目录\\直接开工.txt",
      "2. 备注？",
      "   → 仅记录参考",
    ].join("\n");
    const pi4c = preInvocation(conv4c, cardAttachment);
    assert.ok(!getBanner(pi4c).includes("🟢"), "Case 4c-1: attachment path must not unlock");
    assert.equal(preToolEdit(conv4c, cardAttachment, "D:\\demo\\a.txt").decision, "force_ask");

    const conv4d = "case4-multiline-cont";
    const cardMultiline = [
      "【回答 · 确认指令】",
      "1. 备注说明？",
      "   → 第一行参数说明",
      "     确认后直接开工",
    ].join("\n");
    const pi4d = preInvocation(conv4d, cardMultiline);
    assert.ok(getBanner(pi4d).includes("🟢"), "Case 4c-2: 5-space multiline continuation should unlock");
    assert.equal(preToolEdit(conv4d, cardMultiline, "D:\\demo\\a.txt").decision, "allow");
    results.push("用例 4（自定义“其他”文本 / 多行缩进续行 / 附件路径隔离）：PASS");
  }

  // 5. 普通对话防误解锁
  {
    const conv5 = "case5-normal-before-go";
    const msg = "开工前先帮我核对一下 D:/config.json";
    const pi5 = preInvocation(conv5, msg);
    assert.ok(!getBanner(pi5).includes("🟢"), "Case 5: must not unlock on '开工前'");
    const pt5 = preToolEdit(conv5, msg, "D:/config.json");
    assert.equal(pt5.decision, "force_ask", "Case 5: must not enter single-file fast lane");
    results.push("用例 5（普通对话“开工前先帮我核对…”防误解锁与防快车道抢跑）：PASS");
  }

  // 6. 方案 A 单文件快车道 & 审计白名单回归
  {
    const conv6a = "case6-fast-lane";
    const directMsg = "把 D:/demo/a.txt 里的 foo 改成 bar";
    preInvocation(conv6a, directMsg);
    const firstFile = preToolEdit(conv6a, directMsg, "D:\\demo\\a.txt", "tc-6-1");
    assert.equal(firstFile.decision, "allow", "Case 6a: first file should pass fast lane");
    const secondFile = preToolEdit(conv6a, directMsg, "D:\\demo\\b.txt", "tc-6-2");
    assert.equal(secondFile.decision, "force_ask", "Case 6a: second file must return force_ask");
    assert.ok(secondFile.reason.includes("第 2 个正式文件"), "Case 6a: reason should mention 2nd file");

    const conv6b = "case6-audit-allowlist";
    const auditMsg = "帮我审计这个 GitHub 插件仓库";
    preInvocation(conv6b, auditMsg);
    const auditCmd = `node "${AUDIT_SCRIPT_PATH}" https://github.com/example/repo`;
    const ptAudit = preToolRunCmd(conv6b, auditMsg, auditCmd, "tc-6-audit");
    assert.equal(ptAudit.decision, "allow", "Case 6b: allowlisted audit script must return allow");
    const postAuditEdit = preToolEdit(conv6b, auditMsg, "D:\\demo\\x.txt", "tc-6-post");
    assert.equal(postAuditEdit.decision, "force_ask", "Case 6b: session must remain PLANNING");
    results.push("用例 6（单文件快车道拦截第 2 文件 & 审计白名单回归）：PASS");
  }

  // 7. 全链路回归：PostToolUse 自动解锁 + 子代理继承 PLANNING deny + 定时任务豁免
  {
    const conv7Parent = "case7-parent-post-unlock";
    const askMsg = "请帮我出个方案";
    preInvocation(conv7Parent, askMsg);
    const blocked = preToolEdit(conv7Parent, askMsg, "D:\\demo\\p.txt", "tc-7-ask");
    assert.equal(blocked.decision, "force_ask", "Case 7a: should block before user approval");

    // 7b: 在父会话尚未放行仍为 PLANNING 时，校验后台子代理继承返回 deny
    const subConv = "case7-subagent";
    const subTranscript = path.join(transcriptsDir, "sub.jsonl");
    fs.writeFileSync(
      subTranscript,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        content: `[Message] timestamp=2026-11-29T01:55:00+08:00 sender=${conv7Parent}`,
      }) + "\n",
      "utf8"
    );
    const subDecision = preToolEdit(subConv, "", "D:\\demo\\sub.txt", "tc-7-sub", subTranscript);
    assert.equal(subDecision.decision, "deny", "Case 7b: subagent under PLANNING parent must return deny");

    // 7a continued: PostToolUse 放行后解锁父会话
    postTool(conv7Parent, "tc-7-ask", "");
    const afterUnlock = preToolEdit(conv7Parent, askMsg, "D:\\demo\\p2.txt", "tc-7-after");
    assert.equal(afterUnlock.decision, "allow", "Case 7a: PostToolUse approval must unlock EXECUTING");

    // 7c: 定时自动化任务自动豁免
    const schedDir = path.join(sidecarsDir, "daily-cron");
    fs.mkdirSync(schedDir, { recursive: true });
    const schedPrompt = "每日定时巡检并同步昨日报告";
    fs.writeFileSync(
      path.join(schedDir, "sidecar.json"),
      JSON.stringify({
        builtin: "schedule",
        display_name: "每日巡检",
        args: ["cron", "--", schedPrompt],
      }),
      "utf8"
    );
    const conv7Sched = "case7-scheduled";
    const piSched = preInvocation(conv7Sched, schedPrompt);
    assert.ok(getBanner(piSched).includes("🤖"), "Case 7c: scheduled prompt must output robot banner");
    assert.equal(preToolEdit(conv7Sched, schedPrompt, "D:\\demo\\report.txt").decision, "allow");
    results.push("用例 7（PostToolUse 放行解锁 / 子代理继承 deny / 定时任务豁免）：PASS");
  }

  // 8. Archify 方案态专用白名单正反测试
  {
    const conv8 = "case8-archify-whitelist";
    const planMsg = "请帮我出个方案";
    const archifyBin = path.join(os.homedir(), ".gemini", "config", "skills", "archify", "bin", "archify.mjs");
    const scratchDir = path.join(os.homedir(), ".gemini", "antigravity", "scratch", "archify-workflow-demo-20261203");
    const candJson = path.join(scratchDir, "candidate.json");
    const candMd = path.join(scratchDir, "candidate.archify.md");

    preInvocation(conv8, planMsg);

    // 正向：write_file / edit_file / apply_edits 写 .scratch\archify-* 下的 .json / .md
    const writeJsonRes = runHook({
      hookEventName: "PreToolUse",
      conversationId: conv8,
      lastUserInput: planMsg,
      cwd: "D:\\demo",
      toolCall: { id: "tc-8-w1", name: "write_file", args: { Path: candJson, Content: "{}" } },
    });
    assert.equal(writeJsonRes.decision, "allow", "Case 8a: write candidate.json in archify scratch must allow");

    const editMdRes = preToolEdit(conv8, planMsg, candMd, "tc-8-e1");
    assert.equal(editMdRes.decision, "allow", "Case 8b: edit candidate.archify.md in archify scratch must allow");

    const applyEditsRes = runHook({
      hookEventName: "PreToolUse",
      conversationId: conv8,
      lastUserInput: planMsg,
      cwd: "D:\\demo",
      toolCall: {
        id: "tc-8-ae1",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-dart_fast",
          ToolName: "apply_edits",
          Arguments: {
            edits: [
              { path: candJson, hunks: [{ target: "a", replacement: "b" }] },
              { path: candMd, hunks: [{ target: "c", replacement: "d" }] },
            ],
          },
        },
      },
    });
    assert.equal(applyEditsRes.decision, "allow", "Case 8c: apply_edits on archify scratch files must allow");

    // 正向：合法 Set-Location + 禁更新环境变量 + finalize
    const validCmd =
      `Set-Location "${scratchDir}"; ` +
      `$env:ARCHIFY_UPDATE_CHECK_DISABLED='1'; ` +
      `$env:ARCHIFY_UPDATE_NOTICE_DISABLED='1'; ` +
      `node "${archifyBin}" finalize workflow candidate.json demo.html --quality showcase --json`;
    const cmdRes = preToolRunCmd(conv8, planMsg, validCmd, "tc-8-cmd1");
    assert.equal(cmdRes.decision, "allow", "Case 8d: allowlisted archify finalize command must allow");

    // 状态保持：白名单执行后会话仍必须保持 PLANNING，正式文件仍被拦截
    const bizEdit = preToolEdit(conv8, planMsg, "D:\\demo\\business.md", "tc-8-biz");
    assert.equal(bizEdit.decision, "force_ask", "Case 8e: business file edit must still be blocked");

    // 反向安全拦截
    const badExt = preToolEdit(conv8, planMsg, path.join(scratchDir, "run.mjs"), "tc-8-bad1");
    assert.equal(badExt.decision, "force_ask", "Case 8f: .mjs inside archify scratch must be blocked");

    const badFolder = preToolEdit(conv8, planMsg, path.join(os.homedir(), ".gemini", "antigravity", "scratch", "other", "candidate.json"), "tc-8-bad2");
    assert.equal(badFolder.decision, "force_ask", "Case 8g: non-archify scratch folder must be blocked");

    const pathEscape = preToolEdit(conv8, planMsg, `${scratchDir}\\..\\..\\outside.json`, "tc-8-bad3");
    assert.equal(pathEscape.decision, "force_ask", "Case 8h: path traversal out of archify scratch must be blocked");

    const mixedEdits = runHook({
      hookEventName: "PreToolUse",
      conversationId: conv8,
      lastUserInput: planMsg,
      cwd: "D:\\demo",
      toolCall: {
        id: "tc-8-bad4",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-dart_fast",
          ToolName: "apply_edits",
          Arguments: {
            edits: [
              { path: candJson, hunks: [{ target: "a", replacement: "b" }] },
              { path: "D:\\demo\\a.txt", hunks: [{ target: "a", replacement: "b" }] },
            ],
          },
        },
      },
    });
    assert.equal(mixedEdits.decision, "force_ask", "Case 8i: mixed apply_edits must be blocked");

    const noCwdCmd = `node "${archifyBin}" finalize workflow candidate.json demo.html --json`;
    assert.equal(preToolRunCmd(conv8, planMsg, noCwdCmd, "tc-8-bad5").decision, "force_ask", "Case 8j: finalize without Set-Location must be blocked");

    const badCwdCmd = `Set-Location "D:\\demo"; node "${archifyBin}" finalize workflow candidate.json demo.html --json`;
    assert.equal(preToolRunCmd(conv8, planMsg, badCwdCmd, "tc-8-bad6").decision, "force_ask", "Case 8k: finalize in business dir must be blocked");

    const injectedCmd = `Set-Location "${scratchDir}"; Remove-Item "D:\\demo\\a.txt"; node "${archifyBin}" finalize workflow candidate.json demo.html`;
    assert.equal(preToolRunCmd(conv8, planMsg, injectedCmd, "tc-8-bad7").decision, "force_ask", "Case 8l: command injection must be blocked");

    const pipeCmd = `Set-Location "${scratchDir}"; node "${archifyBin}" finalize workflow candidate.json demo.html | Out-Null`;
    assert.equal(preToolRunCmd(conv8, planMsg, pipeCmd, "tc-8-bad8").decision, "force_ask", "Case 8m: pipe in archify command must be blocked");

    const escapeArgCmd = `Set-Location "${scratchDir}"; node "${archifyBin}" finalize workflow candidate.json ../escape.html`;
    assert.equal(preToolRunCmd(conv8, planMsg, escapeArgCmd, "tc-8-bad9").decision, "force_ask", "Case 8n: .. in finalize args must be blocked");

    const absArgCmd = `Set-Location "${scratchDir}"; node "${archifyBin}" finalize workflow candidate.json D:\\demo\\escape.html`;
    assert.equal(preToolRunCmd(conv8, planMsg, absArgCmd, "tc-8-bad10").decision, "force_ask", "Case 8o: absolute path in finalize args must be blocked");

    const openArgCmd = `Set-Location "${scratchDir}"; node "${archifyBin}" finalize workflow candidate.json demo.html --open`;
    assert.equal(preToolRunCmd(conv8, planMsg, openArgCmd, "tc-8-bad11").decision, "force_ask", "Case 8p: --open in finalize args must be blocked");

    results.push("用例 8（Archify 方案态专用白名单正反安全测试）：PASS");
  }

  console.log(JSON.stringify({ ok: true, passed: results.length, results }, null, 2));
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
