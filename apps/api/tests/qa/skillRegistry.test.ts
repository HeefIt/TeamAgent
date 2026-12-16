import { expect, test } from 'vitest';
import { askInput } from '../../src/modules/qa/service.js';
import {
  createSkillRegistry,
  qaSkills,
  selectQuestionSkill,
} from '../../src/modules/qa/skills/registry.js';
import { weeklyMeetingSkill as weekly } from '../../src/modules/qa/skills/weeklyMeeting.js';
import { qaToolSpecs } from '../../src/modules/qa/tools/registry.js';

const on = {
  AI_QA_PI_ENABLED: 'true',
  AI_QA_WEEKLY_MEETING_SKILL_ENABLED: 'true',
};
const off = { ...on, AI_QA_WEEKLY_MEETING_SKILL_ENABLED: 'false' };

test('new command and existing alias select the same pinned definition and preserve multiline queries', () => {
  const query = '整理青禾项目\n只看本周';
  const snapshot = {
    skillId: weekly.id,
    skillVersion: weekly.version,
    skillQuery: query,
  };
  expect(selectQuestionSkill(`/skill\t weekly-meeting　${query}`, on)).toEqual(
    snapshot,
  );
  expect(selectQuestionSkill(`/weekly-meeting  ${query}`, on)).toEqual(
    snapshot,
  );
  for (const command of ['/weekly-meeting', '/skill weekly-meeting']) {
    expect(selectQuestionSkill(command, on)?.skillQuery).toBe(
      weekly.defaultQuestion,
    );
  }
});

test('ordinary text and other slash prefixes are not skill requests', () => {
  for (const text of [
    '用法 /skill weekly-meeting',
    '/skillful test',
    '/weekly-meeting-x',
    '/other',
    '普通问题',
  ]) {
    expect(selectQuestionSkill(text, on)).toBeNull();
  }
});

test('explicit unavailable and unknown ids fail; disabled old alias stays ordinary', () => {
  expect(selectQuestionSkill('/weekly-meeting Q', off)).toBeNull();
  for (const [text, env] of [
    ['/skill weekly-meeting', off],
    ['/skill weekly-meeting', { ...on, AI_QA_PI_ENABLED: 'false' }],
    ['/skill ../unknown Q', on],
    ['/skill', on],
  ] as const) {
    expect(() => selectQuestionSkill(text, env)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  }
});

test('selector and command resolve one snapshot; other slash prefixes are not aliases', () => {
  const env = { ...on, AI_QA_PROJECT_PROGRESS_SKILL_ENABLED: 'true' };
  for (const id of ['weekly-meeting', 'project-progress']) {
    const selected = selectQuestionSkill('查询项目\n本周进展', env, id);
    const text = `/skill ${id} 查询项目\n本周进展`;
    expect(selectQuestionSkill(text, env)).toEqual(selected);
    expect(selectQuestionSkill(text, env, id)).toEqual(selected);
  }
  expect(
    selectQuestionSkill('/weekly-meeting', env, weekly.id)?.skillQuery,
  ).toBe(weekly.defaultQuestion);
  expect(selectQuestionSkill('/project-progress Q', env)).toBeNull();
  expect(
    selectQuestionSkill('文中提及 /weekly-meeting', env, 'project-progress')
      ?.skillQuery,
  ).toBe('文中提及 /weekly-meeting');
});

test('explicit selection never falls back for conflicting, incomplete, or unavailable commands', () => {
  const env = { ...on, AI_QA_PROJECT_PROGRESS_SKILL_ENABLED: 'true' };
  for (const [text, id, flags] of [
    ['/skill weekly-meeting Q', 'project-progress', env],
    ['/weekly-meeting Q', 'project-progress', env],
    ['/weekly-meeting Q', weekly.id, off],
    ['/skill', weekly.id, env],
    ['/skill project-progress', 'project-progress', env],
    ['Q', 'unknown', env],
    ['Q', 'project-progress', on],
    ['/skill unknown Q', weekly.id, env],
  ] as const) {
    expect(() => selectQuestionSkill(text, flags, id)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  }
});

test('question length includes the command and counts Unicode code points before selection', () => {
  const prefix = '/skill weekly-meeting ';
  const text = prefix + '🌱'.repeat(2000 - prefix.length);
  expect(askInput.safeParse({ text }).success).toBe(true);
  expect(askInput.safeParse({ text: `${text}🌱` }).success).toBe(false);
});

test('pinned versions remain resolvable but are not offered for new questions', () => {
  const next = { ...weekly, version: 'test-v2' };
  const registry = createSkillRegistry([next], [weekly]);
  expect(registry.byId(weekly.id)).toBe(next);
  expect(registry.byAlias('/weekly-meeting')).toBe(next);
  expect(registry.byVersion(weekly.id, weekly.version)).toBe(weekly);
  expect(registry.byVersion(weekly.id, 'unknown')).toBeUndefined();
});

test('reject ambiguous registrations and require actual QA tools for all shipped definitions', () => {
  expect(() =>
    createSkillRegistry([weekly, { ...weekly, version: 'test-v2' }]),
  ).toThrow('ID 重复');
  expect(() => createSkillRegistry([weekly], [weekly])).toThrow('版本重复');
  expect(() =>
    createSkillRegistry([weekly, { ...weekly, id: 'other' }]),
  ).toThrow('别名冲突');
  expect(() =>
    createSkillRegistry([{ ...weekly, aliases: ['/skill'] }]),
  ).toThrow('别名冲突');
  const names = new Set(qaToolSpecs().map((s) => s.name));
  expect(() => qaSkills.validateTools(names)).not.toThrow();
  expect(() =>
    createSkillRegistry([
      { ...weekly, tools: new Set(['missing']) },
    ]).validateTools(names),
  ).toThrow('工具未注册');
});
