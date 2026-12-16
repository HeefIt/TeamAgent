import {getSystemMessageText} from '@earendil-works/pi-ai/utils/text';
import type {QaSkill} from './registry.js';

export const projectProgressSkill: QaSkill = {
    id: 'project-progress',
    version: 'project-progress-v1',
    label: '项目进展回顾',
    description: '回顾指定期间的日报进展，区分当期变化与当前交付记录',
    aliases: [],
    enabled: (env) => env.AI_QA_PROJECT_PROGRESS_SKILL_ENABLED === 'true',
    tools: new Set(['scope', 'records', 'delivery']),
    systemPrompt(base) {
        return getSystemMessageText({
            role: 'system',
            timestamp: 0,
            content: base,
            sections: {
                skills: `【项目进展回顾】仅整理可核实的进展和交付依据，不改变业务状态。遵守上面的问答、权限和引用规则。
先确定一个项目和期间。可用提问页面线索或 scope.list（kind=project）定位；按上海业务日期、周日为周首解释「本周」「上周」。项目或期间不明确时，请在 unknowns 中请求补充，不自行扩大查询。
用 records.list 指定同一 scopeId、dateFrom、dateTo 获取期间内的日报；用 delivery.listForProject 和同一项目的 projectId 查看交付依据。翻页保持过滤条件。分开写「期间内的进展」和「当前可核实的交付」。没有明确发生日期或日期不在所选期间的状态，只能标为当前参考或省略；提交、交付不等于验收完成，不根据单个快照推算状态变化。
每项事实引用本次工具返回的来源别名。交付依据仅返回项目引用时引用该项目，不虚构独立交付记录链接。无充分依据时返回 cannot_determine；查到部分资料时说明缺口，不以历史回答或猜测补齐。`,
            },
        });
    },
};
