import { AppError } from '../../../core/errors.js';
import type { ToolLimits } from '../tools/registry.js';
import {
  assetLookupSkill,
  capabilityLookupSkill,
  riskCluesSkill,
} from './lookupSkills.js';
import { projectProgressSkill } from './projectProgress.js';
import { weeklyMeetingSkill } from './weeklyMeeting.js';

export type QaSkill = {
  id: string;
  version: string;
  label: string;
  description: string;
  aliases: readonly string[];
  defaultQuestion?: string;
  enabled(env: NodeJS.ProcessEnv): boolean;
  tools: ReadonlySet<string>;
  toolLimits?: ToolLimits;
  systemPrompt(base: string): string;
};

// 新题只从 current 受理；retained 仅用于按版本处理在途问题。
export function createSkillRegistry(
  current: readonly QaSkill[],
  retained: readonly QaSkill[] = [],
) {
  const ids = new Map<string, QaSkill>();
  const aliases = new Map<string, QaSkill>();
  const versions = new Map<string, Map<string, QaSkill>>();
  for (const skill of [...current, ...retained]) {
    for (const name of skill.toolLimits?.keys() ?? []) {
      if (!skill.tools.has(name))
        throw new Error(`Skill 限制的工具不在白名单：${name}`);
    }
    const byVersion = versions.get(skill.id) ?? new Map<string, QaSkill>();
    if (byVersion.has(skill.version))
      throw new Error(`Skill 版本重复：${skill.id}/${skill.version}`);
    byVersion.set(skill.version, skill);
    versions.set(skill.id, byVersion);
  }
  for (const skill of current) {
    if (ids.has(skill.id)) throw new Error(`Skill ID 重复：${skill.id}`);
    ids.set(skill.id, skill);
    for (const alias of skill.aliases) {
      if (alias === '/skill' || aliases.has(alias))
        throw new Error(`Skill 别名冲突：${alias}`);
      aliases.set(alias, skill);
    }
  }
  return {
    catalog(env: NodeJS.ProcessEnv) {
      return Array.from(ids.values())
        .filter((skill) => skillEnabled(skill, env))
        .map(({ id, label, description }) => ({
          id,
          label,
          description,
          command: `/skill ${id}`,
        }));
    },
    byId: (id: string) => ids.get(id),
    byAlias: (alias: string) => aliases.get(alias),
    byVersion: (id: string, version: string) => versions.get(id)?.get(version),
    validateTools(names: ReadonlySet<string>) {
      for (const byVersion of versions.values())
        for (const skill of byVersion.values()) {
          for (const name of skill.tools)
            if (!names.has(name)) throw new Error(`Skill 工具未注册：${name}`);
        }
    },
  };
}

export const qaSkills = createSkillRegistry([
  weeklyMeetingSkill,
  projectProgressSkill,
  riskCluesSkill,
  capabilityLookupSkill,
  assetLookupSkill,
]);

export function skillEnabled(skill: QaSkill, env: NodeJS.ProcessEnv) {
  return env.AI_QA_PI_ENABLED === 'true' && skill.enabled(env);
}

/** text 已由 askInput 校验并 trim。仅在受理顶层提问时调用，不解析历史。 */
export function selectQuestionSkill(
  text: string,
  env: NodeJS.ProcessEnv,
  selectedId?: string,
) {
  let query = text;
  let commandId: string | undefined;
  let legacyAlias = false;
  if (text.startsWith('/')) {
    const command = text.split(/\s/u, 1)[0] ?? '';
    if (command === '/skill') {
      const args = text.slice(command.length).trim();
      commandId = args.split(/\s/u, 1)[0];
      if (!commandId)
        throw new AppError('VALIDATION', '用法：/skill 技能名称 问题');
      query = args.slice(commandId.length).trim();
    } else {
      commandId = qaSkills.byAlias(command)?.id;
      if (commandId) {
        legacyAlias = true;
        query = text.slice(command.length).trim();
      }
    }
  }
  if (commandId && selectedId !== undefined && selectedId !== commandId)
    throw new AppError('VALIDATION', '命令与所选技能不同，请只指定一个技能');
  const id = commandId ?? selectedId;
  if (id === undefined) return null;
  const skill = qaSkills.byId(id);
  if (!skill || !skillEnabled(skill, env)) {
    if (legacyAlias && selectedId === undefined) return null;
    throw new AppError('VALIDATION', '该技能不可用，请检查名称或改用普通问答');
  }
  const skillQuery = query || skill.defaultQuestion;
  if (!skillQuery) throw new AppError('VALIDATION', '请在技能名称后填写问题');
  return { skillId: skill.id, skillVersion: skill.version, skillQuery };
}
