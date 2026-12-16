# 评测后的提示词修正 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 修正能力挖掘（以后的安排不算经验、name 必填）、资产挖掘（以后的安排不算成果）和日汇总/周汇总（看不到项目名时组名写工作主题、不能为空）的提示词，并升级各自的 `promptVersion`。

**Architecture：** 只改提示词文字和版本号，不改输出 schema、校验和页面。

**Tech Stack：** 同 MA。不引入新依赖，不加迁移。

**Spec：** `docs/superpowers/specs/2026-11-26-eval-prompt-fixes-design.md`（用户 2026-11-26 同意）。

## Global Constraints

- MA 计划的 Global Constraints 适用；AI 测试只用 `FakeLlm` 和虚构数据。
- 只改这四处提示词和 `promptVersion`：`capability-mining-v4` → `capability-mining-v5`、`asset-mining-v3` → `asset-mining-v4`、`daily-v4` → `daily-v5`、`weekly-v5` → `weekly-v6`。不改 schema（`progress[].title` 仍为非空字符串）、不改分组逻辑和可见范围。
- 新增的提示词文字照设计「做法」一节的意思写，措辞与现有提示词风格一致（简短、中文）。

## Review Focus

1. **改到的是发给模型的那段文字：** 测试用 `FakeLlm` 截取发出的 instructions，断言新句子在里面、旧的「无名称时勿推断」不在了。测试在 Task 1。
2. **版本号随之升级：** 运行记录的 `prompt_version` 是新值。测试在 Task 1。
3. **没有误改别的功能：** 下一工作日建议、承接评估、提醒员的提示词和版本不变（现有测试照过）。

---

### Task 1: 提示词修正

**Review Focus：** 只动四段提示词和版本号；新文字不能和同一提示词里的其他要求打架（例如汇总的 needsSplit 那句）。

**Files:**
- Modify: `apps/api/src/modules/inventory/capabilityMining.ts`、`apps/api/src/modules/inventory/assetMining.ts`、`apps/api/src/modules/aiSummary/shared.ts`
- Test: `apps/api/tests/inventory/inventory.test.ts`、`apps/api/tests/aiSummary/daily.test.ts`（或现有截取提示词的测试所在文件）

- [ ] **Step 1: 写失败的测试**

```ts
test('capability mining tells the model that planned items are not experience and name is required', async () => {
  /* FakeLlm 截取 instructions：含「以后的安排」「不算经验」「name 必须填写」；运行记录 prompt_version = capability-mining-v5 */
});
test('asset mining tells the model that planned items are not existing results', async () => {
  /* instructions 含「以后的安排」；prompt_version = asset-mining-v4 */
});
test('summaries give a theme title when no scope name is visible instead of leaving it empty', async () => {
  /* 日汇总、周汇总的 instructions 不再含「无名称时勿推断」，含「title 不能为空」；prompt_version 分别为 daily-v5、weekly-v6 */
});
```

- [ ] **Step 2: 确认失败** — Run: `pnpm --filter api test inventory/ aiSummary/` → FAIL。
- [ ] **Step 3: 实现** 四段提示词和版本号。
- [ ] **Step 4: 确认通过** — Run: `pnpm check; pnpm test` → PASS。
- [ ] **Step 5: 提交** — `git commit -m "fix: keep planned items out of mined experience and give summary groups a theme title"`

---

## 计划外、由 Claude 执行

1. 合入 main 后在本机评测库重跑日汇总、周汇总、能力和资产挖掘（同一份样例），预标注后交用户抽查，填标注表并跑 `--check-sheet`。
2. 杭州交接文档的升级目标改到合入后的 main。
