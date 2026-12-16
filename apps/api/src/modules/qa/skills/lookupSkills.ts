import {getSystemMessageText} from '@earendil-works/pi-ai/utils/text';
import {assetLookup, capabilitySearch} from '../tools/knowledgeArgs.js';
import type {QaSkill} from './registry.js';

function lookupPrompt(instructions: string) {
    return (base: string) =>
        getSystemMessageText({
            role: 'system',
            timestamp: 0,
            content: base,
            sections: {
                skills: `${instructions}
遵守原问答权限和引用规则。只根据本次工具返回的可用资料回答，每项事实引用对应记录的 id 别名。翻页保持原筛选条件。未查全在 unknowns 说明；无依据返回 cannot_determine，不用历史回答补齐，不把没有查到说成不存在。`,
            },
        });
}

export const riskCluesSkill: QaSkill = {
    id: 'risk-clues',
    version: 'risk-clues-v1',
    label: '风险线索汇总',
    description: '区分日报中的待核实阻碍和已登记事项，不登记风险或触发告警',
    aliases: [],
    enabled: (env) => env.AI_QA_RISK_CLUES_SKILL_ENABLED === 'true',
    tools: new Set(['scope', 'records', 'risks']),
    systemPrompt:
        lookupPrompt(`【风险线索汇总】用问题指定的项目或提问页面线索定位，必要时用 scope.list（kind=project）。以上海业务日期和周日为周首解析期间。项目或期间不明确时请用户补充，不扩大范围。
用 records.list 限定 scopeId、dateFrom、dateTo，提取日报明确写出的阻碍、缺口或待协助事项。用 risks.list 按同一 scopeId 对照当前登记资料。分别写「待核实线索」和「已登记事项」，前者引用日报，后者引用对应风险、问题或阻塞。没有明确关联不得认定为同一事项，不将当前状态当作期间新增。不要推测责任、等级或时限，不登记、不修改风险，不触发告警或发通知。`),
};

export const capabilityLookupSkill: QaSkill = {
    id: 'capability-lookup',
    version: 'capability-lookup-v1',
    label: '能力反查',
    description: '按关键词查找有已确认能力记录的成员和适用范围',
    aliases: [],
    enabled: (env) => env.AI_QA_CAPABILITY_LOOKUP_SKILL_ENABLED === 'true',
    tools: new Set(['knowledge']),
    toolLimits: new Map([
        [
            'knowledge',
            {
                args: capabilitySearch,
                requireCitableRow: true,
                description:
                    '按能力关键词 q 使用 search，返回可引用的已确认能力和成员。',
            },
        ],
    ]),
    systemPrompt: lookupPrompt(
        `【能力反查】只用 knowledge.search 按明确的能力关键词查找；缺关键词时请补充。只陈述已有确认记录中的成员、能力和可见限制，引用 capability 别名，不引用人员别名。不排名、不评价表现、不推断可用工时，不推荐或审批候选。`,
    ),
};

export const assetLookupSkill: QaSkill = {
    id: 'asset-lookup',
    version: 'asset-lookup-v1',
    label: '资产查找',
    description: '查找可复用资产、适用场景和使用限制',
    aliases: [],
    enabled: (env) => env.AI_QA_ASSET_LOOKUP_SKILL_ENABLED === 'true',
    tools: new Set(['knowledge']),
    toolLimits: new Map([
        [
            'knowledge',
            {
                args: assetLookup,
                description:
                    '用 list 按 q、productId 或 status 筛选资产；用 get 和资产别名 id 查看详情及评审记录。',
            },
        ],
    ]),
    systemPrompt: lookupPrompt(
        `【资产查找】用 knowledge.list 按关键词和指定条件查找，必要时用 knowledge.get 核实资产详情。说明用途、场景、状态、限制和复用注意事项，引用资产别名。不编造下载链接，不把未经验证的资料说成已验证，不修改状态或提交评审。`,
    ),
};
